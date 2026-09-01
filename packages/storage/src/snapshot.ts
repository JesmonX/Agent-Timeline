import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  opendir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore, { type Ignore } from "ignore";
import { minimatch } from "minimatch";
import {
  AgentReplayError,
  invariant,
  type GitIndexEntry,
  type GitSnapshotState,
  type Project,
  type SnapshotRef,
  type SourceKind,
} from "@agent-replay/core";
import { ObjectStore } from "./object-store.js";
import { pipeProcesses, readProcessRecords, runProcess, splitNull } from "./process.js";

export interface SnapshotPolicy {
  includeIgnored: string[];
  exclude: string[];
}

export interface SnapshotManifestEntry {
  path: string;
  kind: "file" | "symlink";
  mode: "100644" | "100755" | "120000";
  size: number;
  sha256?: string;
  blobOid: string;
  tracked: boolean;
}

export interface SnapshotManifest {
  version: 1 | 2;
  sourceKind: SourceKind;
  entries: SnapshotManifestEntry[];
  sourceState: SnapshotRef["sourceState"];
}

interface Candidate {
  path: string;
  tracked: boolean;
}

interface DirectoryInventory {
  candidates: Candidate[];
  nestedGitMetadata: boolean;
  specialPath: string | null;
}

interface WorkspaceInventory {
  paths: string[];
  nestedGitMetadata: boolean;
  nestedGitRoots: string[];
  specialPaths: Set<string>;
}

interface IgnoreScope {
  base: string;
  matcher: Ignore;
}

interface LegacyEntrySource {
  entry: Omit<SnapshotManifestEntry, "blobOid">;
  absolutePath: string;
}

interface TreeNode {
  files: Map<string, SnapshotManifestEntry>;
  directories: Map<string, TreeNode>;
}

const defaultPolicy: SnapshotPolicy = { includeIgnored: [], exclude: [] };

export class SnapshotEngine {
  constructor(private readonly objects: ObjectStore) {}

  async initializeSnapshotRepo(project: Project): Promise<void> {
    const exists = await lstat(project.snapshotRepoPath).then(() => true).catch(() => false);
    if (exists) return;
    await mkdir(dirname(project.snapshotRepoPath), { recursive: true, mode: 0o700 });
    let objectFormat: "sha1" | "sha256" = "sha1";
    if (project.sourceKind === "git") {
      const result = await runProcess("git", ["rev-parse", "--show-object-format"], {
        cwd: project.rootPath,
        allowFailure: true,
      });
      if (result.exitCode === 0 && result.stdout.toString("utf8").trim() === "sha256") {
        objectFormat = "sha256";
      }
    }
    await runProcess("git", ["init", "--bare", `--object-format=${objectFormat}`, project.snapshotRepoPath]);
  }

  async capture(
    project: Project,
    workspacePath: string,
    momentId: string,
    parent: SnapshotRef | null,
    policy: SnapshotPolicy = defaultPolicy,
  ): Promise<SnapshotRef> {
    await this.initializeSnapshotRepo(project);
    if (project.sourceKind === "git") {
      return this.captureGit(project, workspacePath, momentId, parent, policy);
    }
    return this.captureDirectory(project, workspacePath, momentId, parent, policy);
  }

  private async captureDirectoryLegacy(
    project: Project,
    workspacePath: string,
    momentId: string,
    parent: SnapshotRef | null,
    policy: SnapshotPolicy,
    candidates: Candidate[],
  ): Promise<SnapshotRef> {
    const sourceState = { kind: "directory" } as const;
    const sources: LegacyEntrySource[] = [];
    for (const candidate of candidates.sort((a, b) => a.path.localeCompare(b.path))) {
      const entry = await this.prepareLegacyEntry(
        workspacePath,
        candidate.path,
        candidate.tracked,
      );
      if (entry) sources.push(entry);
    }
    const entries = await this.importLegacyEntries(project.snapshotRepoPath, sources);
    await this.assertWorkspaceStable(
      project,
      workspacePath,
      sourceState,
      candidates,
      entries,
      policy,
    );
    const manifest: SnapshotManifest = {
      version: 1,
      sourceKind: project.sourceKind,
      entries,
      sourceState,
    };
    const manifestRef = await this.objects.putJson(manifest);
    if (parent?.manifestRef === manifestRef) return parent;

    const treeOid = await this.writeTree(project.snapshotRepoPath, entries);
    return this.commitSnapshot(
      project.snapshotRepoPath,
      momentId,
      treeOid,
      manifestRef,
      sourceState,
      parent,
    );
  }

  async restore(project: Project, snapshot: SnapshotRef, destination: string): Promise<void> {
    const manifest = await this.objects.getJson<SnapshotManifest>(snapshot.manifestRef);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const destinationExists = await lstat(destination).then(() => true).catch(() => false);
    invariant(!destinationExists, "workspace_exists", `Workspace path already exists: ${destination}`);

    if (manifest.sourceState.kind === "git") {
      await this.createGitWorkspace(project, manifest.sourceState, destination);
      if (manifest.version === 2 && manifest.sourceState.headOid) {
        try {
          await runProcess("git", ["read-tree", "--reset", "-u", snapshot.treeOid], {
            cwd: destination,
          });
          const differs = await runProcess("git", ["diff-files", "--quiet"], {
            cwd: destination,
            allowFailure: true,
          });
          invariant(
            differs.exitCode === 0,
            "restore_hash_mismatch",
            "Git reported a content mismatch while materializing the snapshot tree.",
          );
          await this.restoreGitIndex(
            project.snapshotRepoPath,
            destination,
            manifest.sourceState.indexEntries,
          );
          await this.verifyPaths(destination, manifest.entries);
          await this.seedShadowIndex(project.snapshotRepoPath, destination, snapshot.treeOid);
          return;
        } catch (error) {
          await this.removeWorkspace(project, destination).catch(() => undefined);
          throw error;
        }
      }
      await this.clearWorkspace(destination, new Set([".git"]));
    } else {
      await mkdir(destination, { recursive: false, mode: 0o700 });
      if (manifest.version === 2) {
        try {
          await this.restoreDirectoryTree(project.snapshotRepoPath, snapshot.treeOid, destination);
          await this.verifyPaths(destination, manifest.entries);
          return;
        } catch (error) {
          await this.removeWorkspace(project, destination).catch(() => undefined);
          throw error;
        }
      }
    }

    try {
      await this.materialize(project.snapshotRepoPath, destination, manifest.entries);
      if (manifest.sourceState.kind === "git") {
        await this.restoreGitIndex(project.snapshotRepoPath, destination, manifest.sourceState.indexEntries);
      }
      await this.verify(destination, manifest);
      await this.seedShadowIndex(project.snapshotRepoPath, destination, snapshot.treeOid);
    } catch (error) {
      await this.removeWorkspace(project, destination).catch(() => undefined);
      throw error;
    }
  }

  async verify(root: string, manifest: SnapshotManifest): Promise<void> {
    const expected = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    for (const entry of manifest.entries) {
      const absolute = safeJoin(root, entry.path);
      const stats = await lstat(absolute).catch(() => null);
      invariant(stats, "restore_missing_file", `Restored workspace is missing ${entry.path}.`);
      if (entry.kind === "symlink") {
        invariant(stats.isSymbolicLink(), "restore_type_mismatch", `${entry.path} is not a symlink.`);
        const target = Buffer.from(await readlink(absolute), "utf8");
        if (entry.sha256) {
          invariant(sha256(target) === entry.sha256, "restore_hash_mismatch", `${entry.path} differs.`);
        }
      } else {
        invariant(stats.isFile(), "restore_type_mismatch", `${entry.path} is not a regular file.`);
        const bytes = await readFile(absolute);
        if (entry.sha256) {
          invariant(sha256(bytes) === entry.sha256, "restore_hash_mismatch", `${entry.path} differs.`);
        }
      }
    }
    const actual = await walkAll(root, new Set([".git"]));
    const unexpected = actual.filter((path) => !expected.has(path));
    invariant(
      unexpected.length === 0,
      "restore_unexpected_files",
      `Restored workspace contains unexpected files: ${unexpected.slice(0, 5).join(", ")}`,
    );
  }

  async removeWorkspace(project: Project, workspacePath: string): Promise<void> {
    if (project.sourceKind === "git") {
      const result = await runProcess(
        "git",
        ["--git-dir", project.snapshotRepoPath, "worktree", "remove", "--force", workspacePath],
        { allowFailure: true },
      );
      if (result.exitCode === 0) return;
    }
    await rm(workspacePath, { recursive: true, force: true });
  }

  async readManifest(ref: SnapshotRef): Promise<SnapshotManifest> {
    return this.objects.getJson<SnapshotManifest>(ref.manifestRef);
  }

  async finalizeSnapshot(project: Project, momentId: string, snapshot: SnapshotRef): Promise<void> {
    await runProcess("git", [
      "--git-dir",
      project.snapshotRepoPath,
      "update-ref",
      `refs/agent-replay/moments/${momentId}`,
      snapshot.commitOid,
    ]);
    await runProcess(
      "git",
      ["--git-dir", project.snapshotRepoPath, "update-ref", "-d", `refs/agent-replay/prepared/${momentId}`],
      { allowFailure: true },
    );
  }

  private async captureGit(
    project: Project,
    workspace: string,
    momentId: string,
    parent: SnapshotRef | null,
    policy: SnapshotPolicy,
  ): Promise<SnapshotRef> {
    const sourceState = await this.readGitState(workspace, project.snapshotRepoPath, false);
    if (sourceState.headOid) {
      await this.retainSourceCommit(project.snapshotRepoPath, workspace, sourceState.headOid);
    }
    await this.importGitObjects(
      workspace,
      project.snapshotRepoPath,
      [...new Set(sourceState.indexEntries.map((entry) => entry.blobOid))],
    );
    const candidates = await this.gitCandidates(workspace, policy);
    return this.captureIndexedTree(
      project,
      workspace,
      momentId,
      parent,
      policy,
      sourceState,
      candidates,
    );
  }

  private async captureDirectory(
    project: Project,
    workspace: string,
    momentId: string,
    parent: SnapshotRef | null,
    policy: SnapshotPolicy,
  ): Promise<SnapshotRef> {
    const inventory = await this.directoryInventory(workspace, policy);
    if (inventory.specialPath) {
      throw new AgentReplayError(
        "unsupported_file_type",
        `Cannot snapshot non-file workspace entry ${inventory.specialPath}.`,
      );
    }
    if (inventory.nestedGitMetadata) {
      return this.captureDirectoryLegacy(
        project,
        workspace,
        momentId,
        parent,
        policy,
        inventory.candidates,
      );
    }
    return this.captureIndexedTree(
      project,
      workspace,
      momentId,
      parent,
      policy,
      { kind: "directory" },
      inventory.candidates,
    );
  }

  private async captureIndexedTree(
    project: Project,
    workspace: string,
    momentId: string,
    parent: SnapshotRef | null,
    policy: SnapshotPolicy,
    sourceState: SnapshotRef["sourceState"],
    candidates: Candidate[],
  ): Promise<SnapshotRef> {
    const before = candidateKeys(candidates);
    const indexPath = await this.prepareShadowIndex(
      project.snapshotRepoPath,
      workspace,
      parent?.treeOid ?? null,
    );
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    const gitArgs = ["--git-dir", project.snapshotRepoPath, "--work-tree", workspace];
    const desired = new Set(candidates.map((candidate) => candidate.path));
    await runProcess("git", [...gitArgs, "add", "-A", "--", "."], {
      env,
      timeoutMs: 120_000,
    });
    const indexed = (await readProcessRecords("git", [...gitArgs, "ls-files", "-z"], "\0", { env }))
      .map(normalizeRelative);
    const removed = indexed.filter((path) => !desired.has(path));
    if (removed.length > 0) {
      await runProcess("git", [...gitArgs, "update-index", "--force-remove", "-z", "--stdin"], {
        env,
        input: nulPaths(removed),
      });
    }
    const indexedSet = new Set(indexed.filter((path) => desired.has(path)));
    const missing = candidates
      .map((candidate) => candidate.path)
      .filter((path) => !indexedSet.has(path));
    if (missing.length > 0) {
      await runProcess(
        "git",
        [...gitArgs, "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { env, input: nulPaths(missing), timeoutMs: 120_000 },
      );
    }
    const stageRecords = await readProcessRecords(
      "git",
      [...gitArgs, "ls-files", "--stage", "-z"],
      "\0",
      { env },
    );
    const tracked = new Map(candidates.map((candidate) => [candidate.path, candidate.tracked]));
    const objectSizes = await this.gitObjectSizes(
      project.snapshotRepoPath,
      stageRecords.flatMap((record) => {
        const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
        return match ? [match[2]!] : [];
      }),
    );
    const entries: SnapshotManifestEntry[] = [];
    for (const record of stageRecords) {
      const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
      invariant(match, "git_index_parse_failed", "Could not parse shadow Git index entry.");
      const path = normalizeRelative(match[4]!);
      const rawMode = match[1]!;
      invariant(
        rawMode === "100644" || rawMode === "100755" || rawMode === "120000",
        "unsupported_git_mode",
        `Cannot snapshot Git mode ${rawMode} at ${path}.`,
      );
      const mode = rawMode;
      entries.push({
        path,
        kind: mode === "120000" ? "symlink" : "file",
        mode,
        size: objectSizes.get(match[2]!) ?? 0,
        blobOid: match[2]!,
        tracked: tracked.get(path) ?? false,
      });
    }
    const stagedPaths = entries.map((entry) => entry.path).sort();
    const desiredPaths = [...desired].sort();
    invariant(
      JSON.stringify(stagedPaths) === JSON.stringify(desiredPaths),
      "workspace_changed_during_snapshot",
      "Workspace paths changed while Agent Replay was recording a Moment; retry the capture.",
    );
    const treeOid = (
      await runProcess("git", [...gitArgs, "write-tree"], { env })
    ).stdout.toString("utf8").trim();
    await this.assertIndexedWorkspaceStable(
      project.snapshotRepoPath,
      workspace,
      indexPath,
      policy,
      before,
      sourceState,
    );
    const manifest: SnapshotManifest = {
      version: 2,
      sourceKind: project.sourceKind,
      entries,
      sourceState,
    };
    const manifestRef = await this.objects.putJson(manifest);
    if (parent?.manifestRef === manifestRef) return parent;
    return this.commitSnapshot(project.snapshotRepoPath, momentId, treeOid, manifestRef, sourceState, parent);
  }

  private async commitSnapshot(
    snapshotRepo: string,
    momentId: string,
    treeOid: string,
    manifestRef: SnapshotRef["manifestRef"],
    sourceState: SnapshotRef["sourceState"],
    parent: SnapshotRef | null,
  ): Promise<SnapshotRef> {
    const commitArgs = ["--git-dir", snapshotRepo, "commit-tree", treeOid];
    if (parent) commitArgs.push("-p", parent.commitOid);
    const timestamp = Math.floor(Date.now() / 1000);
    const commit = await runProcess("git", commitArgs, {
      input: `Agent Replay Moment ${momentId}\n`,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Agent Replay",
        GIT_AUTHOR_EMAIL: "agent-replay@localhost",
        GIT_COMMITTER_NAME: "Agent Replay",
        GIT_COMMITTER_EMAIL: "agent-replay@localhost",
        GIT_AUTHOR_DATE: `${timestamp} +0000`,
        GIT_COMMITTER_DATE: `${timestamp} +0000`,
      },
    });
    const commitOid = commit.stdout.toString("utf8").trim();
    await runProcess("git", [
      "--git-dir",
      snapshotRepo,
      "update-ref",
      `refs/agent-replay/prepared/${momentId}`,
      commitOid,
    ]);
    return { commitOid, treeOid, manifestRef, sourceState };
  }

  private async gitCandidates(root: string, policy: SnapshotPolicy): Promise<Candidate[]> {
    const [trackedRecords, untrackedRecords, deletedRecords] = await Promise.all([
      readProcessRecords("git", ["ls-files", "-z", "--cached"], "\0", { cwd: root }),
      readProcessRecords("git", ["ls-files", "-z", "--others", "--exclude-standard"], "\0", { cwd: root }),
      readProcessRecords("git", ["ls-files", "-z", "--deleted"], "\0", { cwd: root }),
    ]);
    const tracked = new Set(trackedRecords.map(normalizeRelative));
    const deleted = new Set(deletedRecords.map(normalizeRelative));
    const candidates = new Map<string, Candidate>();
    for (const path of tracked) {
      if (matchesAny(path, policy.exclude) || deleted.has(path)) continue;
      candidates.set(path, { path, tracked: true });
    }
    for (const raw of untrackedRecords) {
      const path = normalizeRelative(raw);
      if (!matchesAny(path, policy.exclude)) candidates.set(path, { path, tracked: false });
    }
    if (policy.includeIgnored.length > 0) {
      for (const path of await walkAll(root, new Set([".git"]))) {
        if (
          matchesAny(path, policy.includeIgnored) &&
          !matchesAny(path, policy.exclude) &&
          !candidates.has(path)
        ) {
          candidates.set(path, { path, tracked: tracked.has(path) });
        }
      }
    }
    return [...candidates.values()];
  }

  private async directoryCandidates(root: string, policy: SnapshotPolicy): Promise<Candidate[]> {
    return (await this.directoryInventory(root, policy)).candidates;
  }

  private async directoryInventory(root: string, policy: SnapshotPolicy): Promise<DirectoryInventory> {
    const inventory = await inspectWorkspace(root, new Set([".git"]));
    const matcher = await loadIgnore(root, inventory);
    const included = inventory.paths.filter((path) => {
      if (matchesAny(path, policy.exclude)) return false;
      if (matchesAny(path, policy.includeIgnored)) return true;
      return !matcher.ignores(path);
    });
    return {
      candidates: included.map((path) => ({ path, tracked: false })),
      nestedGitMetadata: inventory.nestedGitMetadata,
      specialPath: included.find((path) => inventory.specialPaths.has(path)) ?? null,
    };
  }

  private async prepareLegacyEntry(
    root: string,
    path: string,
    tracked: boolean,
  ): Promise<LegacyEntrySource | null> {
    const absolute = safeJoin(root, path);
    const stats = await lstat(absolute).catch(() => null);
    if (!stats) return null;
    let kind: SnapshotManifestEntry["kind"];
    let mode: SnapshotManifestEntry["mode"];
    let bytes: Buffer;
    if (stats.isSymbolicLink()) {
      kind = "symlink";
      mode = "120000";
      bytes = Buffer.from(await readlink(absolute), "utf8");
    } else if (stats.isFile()) {
      kind = "file";
      mode = process.platform !== "win32" && (stats.mode & 0o111) !== 0 ? "100755" : "100644";
      bytes = await readFile(absolute);
    } else {
      throw new AgentReplayError(
        "unsupported_file_type",
        `Cannot snapshot non-file workspace entry ${path}.`,
      );
    }
    return {
      absolutePath: absolute,
      entry: {
        path,
        kind,
        mode,
        size: bytes.byteLength,
        sha256: sha256(bytes),
        tracked,
      },
    };
  }

  private async importLegacyEntries(
    snapshotRepo: string,
    sources: LegacyEntrySource[],
  ): Promise<SnapshotManifestEntry[]> {
    if (sources.length === 0) return [];
    const child = spawn("git", ["--git-dir", snapshotRepo, "fast-import", "--quiet"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const error = once(child, "error").then(([value]) => { throw value; });
    const write = async (bytes: Uint8Array | string): Promise<void> => {
      if (!child.stdin.write(bytes)) await once(child.stdin, "drain");
    };
    const input = (async () => {
      for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index]!;
        const bytes = source.entry.kind === "symlink"
          ? Buffer.from(await readlink(source.absolutePath), "utf8")
          : await readFile(source.absolutePath);
        const mark = index + 1;
        await write(`blob\nmark :${mark}\ndata ${bytes.length}\n`);
        await write(bytes);
        await write(`\nget-mark :${mark}\n`);
      }
      child.stdin.end("done\n");
    })();
    const [code] = await Promise.race([
      Promise.all([input, once(child, "close")]).then(([, closed]) => closed),
      error,
    ]);
    if (code !== 0) {
      throw new AgentReplayError(
        "git_fast_import_failed",
        `git fast-import exited with ${String(code)}: ${Buffer.concat(stderr).toString("utf8").trim()}`,
      );
    }
    const objectIds = Buffer.concat(stdout).toString("utf8").trim().split(/\r?\n/).filter(Boolean);
    invariant(
      objectIds.length === sources.length,
      "git_fast_import_output",
      `git fast-import returned ${objectIds.length} object ids for ${sources.length} files.`,
    );
    return sources.map((source, index) => ({ ...source.entry, blobOid: objectIds[index]! }));
  }

  private async readGitState(
    root: string,
    snapshotRepo: string,
    importObjects: boolean,
  ): Promise<GitSnapshotState> {
    const unmerged = await runProcess("git", ["ls-files", "-u"], { cwd: root });
    invariant(
      unmerged.stdout.length === 0,
      "unmerged_index_unsupported",
      "Git workspaces with unmerged index entries are not supported in V1.",
    );
    const sparse = await runProcess("git", ["config", "--bool", "core.sparseCheckout"], {
      cwd: root,
      allowFailure: true,
    });
    invariant(
      sparse.stdout.toString("utf8").trim() !== "true",
      "sparse_checkout_unsupported",
      "Sparse Git workspaces are not supported in V1.",
    );
    const [head, branch, objectFormat, index] = await Promise.all([
      runProcess("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, allowFailure: true }),
      runProcess("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
        cwd: root,
        allowFailure: true,
      }),
      runProcess("git", ["rev-parse", "--show-object-format"], { cwd: root }),
      readProcessRecords("git", ["ls-files", "-s", "-z"], "\0", { cwd: root }),
    ]);
    const indexEntries: GitIndexEntry[] = [];
    for (const record of index) {
      const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
      invariant(match, "git_index_parse_failed", "Could not parse Git index entry.");
      invariant(match[3] === "0", "unmerged_index_unsupported", "Unmerged Git index is unsupported.");
      invariant(!/^0+$/.test(match[2]!), "intent_to_add_unsupported", "Intent-to-add entries are unsupported.");
      indexEntries.push({
        path: normalizeRelative(match[4]!),
        mode: match[1]!,
        blobOid: match[2]!,
      });
    }
    const format = objectFormat.stdout.toString("utf8").trim();
    invariant(format === "sha1" || format === "sha256", "git_object_format", `Unsupported ${format}.`);
    if (importObjects && indexEntries.length > 0) {
      await this.importGitObjects(
        root,
        snapshotRepo,
        [...new Set(indexEntries.map((entry) => entry.blobOid))],
      );
    }
    return {
      kind: "git",
      headOid: head.exitCode === 0 ? head.stdout.toString("utf8").trim() : null,
      branch: branch.exitCode === 0 ? branch.stdout.toString("utf8").trim() : null,
      objectFormat: format,
      indexEntries,
    };
  }

  private async importGitObjects(
    sourceRepository: string,
    snapshotRepo: string,
    objectIds: string[],
  ): Promise<void> {
    if (objectIds.length === 0) return;
    const check = await runProcess(
      "git",
      ["--git-dir", snapshotRepo, "cat-file", "--batch-check=%(objectname) %(objecttype)"],
      { input: `${objectIds.join("\n")}\n`, timeoutMs: 120_000 },
    );
    const missing = check.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.endsWith(" missing"))
      .map((line) => line.slice(0, -" missing".length));
    if (missing.length === 0) return;
    await pipeProcesses(
      {
        executable: "git",
        args: ["pack-objects", "--stdout"],
        cwd: sourceRepository,
      },
      {
        executable: "git",
        args: ["--git-dir", snapshotRepo, "index-pack", "--stdin"],
      },
      `${missing.join("\n")}\n`,
    );
  }

  private async gitObjectSizes(snapshotRepo: string, objectIds: string[]): Promise<Map<string, number>> {
    const unique = [...new Set(objectIds)];
    if (unique.length === 0) return new Map();
    const result = await runProcess(
      "git",
      ["--git-dir", snapshotRepo, "cat-file", "--batch-check=%(objectname) %(objectsize)"],
      { input: `${unique.join("\n")}\n`, timeoutMs: 120_000 },
    );
    const sizes = new Map<string, number>();
    for (const line of result.stdout.toString("utf8").split(/\r?\n/)) {
      const match = /^([0-9a-f]+) (\d+)$/.exec(line);
      if (match) sizes.set(match[1]!, Number(match[2]));
    }
    return sizes;
  }

  private async prepareShadowIndex(
    snapshotRepo: string,
    workspace: string,
    expectedTree: string | null,
  ): Promise<string> {
    const key = createHash("sha256").update(resolve(workspace)).digest("hex");
    const indexPath = join(snapshotRepo, "agent-replay", "indexes", key);
    await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 });
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    const args = ["--git-dir", snapshotRepo, "--work-tree", workspace];
    const exists = await lstat(indexPath).then(() => true).catch(() => false);
    if (exists) {
      const current = await runProcess("git", [...args, "write-tree"], {
        env,
        allowFailure: true,
      });
      const currentTree = current.exitCode === 0 ? current.stdout.toString("utf8").trim() : null;
      if (currentTree !== expectedTree) await unlink(indexPath).catch(() => undefined);
    }
    const ready = await lstat(indexPath).then(() => true).catch(() => false);
    if (!ready) {
      await runProcess(
        "git",
        expectedTree ? [...args, "read-tree", expectedTree] : [...args, "read-tree", "--empty"],
        { env },
      );
    }
    return indexPath;
  }

  private async assertIndexedWorkspaceStable(
    snapshotRepo: string,
    workspace: string,
    indexPath: string,
    policy: SnapshotPolicy,
    before: string[],
    sourceState: SnapshotRef["sourceState"],
  ): Promise<void> {
    const directoryInventory = sourceState.kind === "directory"
      ? await this.directoryInventory(workspace, policy)
      : null;
    invariant(
      !directoryInventory?.nestedGitMetadata && !directoryInventory?.specialPath,
      "workspace_changed_during_snapshot",
      "Workspace entry types changed while Agent Replay was recording a Moment; retry the capture.",
    );
    const afterCandidates = sourceState.kind === "git"
      ? await this.gitCandidates(workspace, policy)
      : directoryInventory!.candidates;
    const after = candidateKeys(afterCandidates);
    invariant(
      JSON.stringify(before) === JSON.stringify(after),
      "workspace_changed_during_snapshot",
      "Workspace paths or file metadata changed while Agent Replay was recording a Moment; retry the capture.",
    );
    const differs = await runProcess(
      "git",
      ["--git-dir", snapshotRepo, "--work-tree", workspace, "diff-files", "--quiet"],
      {
        env: { ...process.env, GIT_INDEX_FILE: indexPath },
        allowFailure: true,
      },
    );
    invariant(
      differs.exitCode === 0,
      "workspace_changed_during_snapshot",
      "Workspace content changed while Agent Replay was recording a Moment; retry the capture.",
    );
    if (sourceState.kind === "git") {
      const afterState = await this.readGitState(workspace, snapshotRepo, false);
      invariant(
        JSON.stringify(afterState) === JSON.stringify(sourceState),
        "workspace_changed_during_snapshot",
        "Git HEAD or index changed while Agent Replay was recording a Moment; retry the capture.",
      );
    }
  }

  private async writeTree(snapshotRepo: string, entries: SnapshotManifestEntry[]): Promise<string> {
    const root: TreeNode = { files: new Map(), directories: new Map() };
    for (const entry of entries) {
      const parts = entry.path.split("/");
      const fileName = parts.pop();
      invariant(fileName, "invalid_snapshot_path", `Invalid snapshot path ${entry.path}.`);
      let cursor = root;
      for (const part of parts) {
        let child = cursor.directories.get(part);
        if (!child) {
          child = { files: new Map(), directories: new Map() };
          cursor.directories.set(part, child);
        }
        cursor = child;
      }
      cursor.files.set(fileName, entry);
    }
    const persist = async (node: TreeNode): Promise<string> => {
      const records: Buffer[] = [];
      for (const [name, child] of [...node.directories.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const oid = await persist(child);
        records.push(Buffer.from(`040000 tree ${oid}\t${name}\0`, "utf8"));
      }
      for (const [name, entry] of [...node.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        records.push(Buffer.from(`${entry.mode} blob ${entry.blobOid}\t${name}\0`, "utf8"));
      }
      const result = await runProcess(
        "git",
        ["--git-dir", snapshotRepo, "mktree", "-z"],
        { input: Buffer.concat(records) },
      );
      return result.stdout.toString("utf8").trim();
    };
    return persist(root);
  }

  private async createGitWorkspace(
    project: Project,
    state: GitSnapshotState,
    destination: string,
  ): Promise<void> {
    if (state.headOid) {
      const result = await runProcess(
        "git",
        ["--git-dir", project.snapshotRepoPath, "worktree", "add", "--detach", destination, state.headOid],
        { allowFailure: true },
      );
      if (result.exitCode !== 0) {
        throw new AgentReplayError(
          "git_head_unavailable",
          `Cannot create worktree at historical HEAD ${state.headOid}: ${result.stderr
            .toString("utf8")
            .trim()}`,
        );
      }
    } else {
      await mkdir(destination, { recursive: false, mode: 0o700 });
      await runProcess("git", ["init"], { cwd: destination });
    }
  }

  private async clearWorkspace(root: string, preserve: Set<string>): Promise<void> {
    const directory = await opendir(root);
    for await (const entry of directory) {
      if (preserve.has(entry.name)) continue;
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }

  private async materialize(
    snapshotRepo: string,
    root: string,
    entries: SnapshotManifestEntry[],
  ): Promise<void> {
    for (const entry of entries) {
      const path = safeJoin(root, entry.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const blob = await runProcess("git", ["--git-dir", snapshotRepo, "cat-file", "blob", entry.blobOid]);
      if (entry.kind === "symlink") {
        await symlink(blob.stdout.toString("utf8"), path);
      } else {
        await writeFile(path, blob.stdout, { mode: entry.mode === "100755" ? 0o755 : 0o644 });
        if (process.platform !== "win32") await chmod(path, entry.mode === "100755" ? 0o755 : 0o644);
      }
    }
  }

  private async restoreDirectoryTree(
    snapshotRepo: string,
    treeOid: string,
    destination: string,
  ): Promise<void> {
    const indexPath = await this.prepareShadowIndex(snapshotRepo, destination, treeOid);
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    const args = ["--git-dir", snapshotRepo, "--work-tree", destination];
    await runProcess("git", [...args, "checkout-index", "--all", "--force"], {
      env,
      timeoutMs: 120_000,
    });
    await runProcess("git", [...args, "update-index", "--refresh"], { env });
    const differs = await runProcess("git", [...args, "diff-files", "--quiet"], {
      env,
      allowFailure: true,
    });
    invariant(
      differs.exitCode === 0,
      "restore_hash_mismatch",
      "Git reported a content mismatch while materializing the snapshot tree.",
    );
  }

  private async seedShadowIndex(snapshotRepo: string, workspace: string, treeOid: string): Promise<void> {
    const indexPath = await this.prepareShadowIndex(snapshotRepo, workspace, treeOid);
    await runProcess(
      "git",
      ["--git-dir", snapshotRepo, "--work-tree", workspace, "update-index", "--refresh"],
      { env: { ...process.env, GIT_INDEX_FILE: indexPath } },
    );
  }

  private async restoreGitIndex(
    snapshotRepo: string,
    workspace: string,
    entries: GitIndexEntry[],
  ): Promise<void> {
    await runProcess("git", ["read-tree", "--empty"], { cwd: workspace });
    const indexRecords: Buffer[] = [];
    for (const entry of entries) {
      indexRecords.push(Buffer.from(`${entry.mode} blob ${entry.blobOid}\t${entry.path}\0`, "utf8"));
    }
    if (indexRecords.length > 0) {
      await runProcess("git", ["update-index", "-z", "--index-info"], {
        cwd: workspace,
        input: Buffer.concat(indexRecords),
      });
    }
  }

  private async verifyPaths(root: string, entries: SnapshotManifestEntry[]): Promise<void> {
    const expected = new Set(entries.map((entry) => entry.path));
    const actual = await walkAll(root, new Set([".git"]));
    invariant(
      actual.length === expected.size && actual.every((path) => expected.has(path)),
      "restore_unexpected_files",
      "Restored workspace paths differ from the recorded snapshot.",
    );
  }

  private async retainSourceCommit(
    snapshotRepo: string,
    workspace: string,
    headOid: string,
  ): Promise<void> {
    const exists = await runProcess(
      "git",
      ["--git-dir", snapshotRepo, "cat-file", "-e", `${headOid}^{commit}`],
      { allowFailure: true },
    );
    if (exists.exitCode !== 0) {
      await runProcess("git", ["--git-dir", snapshotRepo, "fetch", "--no-tags", workspace, headOid]);
    }
    await runProcess("git", [
      "--git-dir",
      snapshotRepo,
      "update-ref",
      `refs/agent-replay/source-heads/${headOid}`,
      headOid,
    ]);
  }

  private async assertWorkspaceStable(
    project: Project,
    workspace: string,
    sourceState: SnapshotRef["sourceState"],
    candidates: Candidate[],
    entries: SnapshotManifestEntry[],
    policy: SnapshotPolicy,
  ): Promise<void> {
    const afterCandidates = project.sourceKind === "git"
      ? await this.gitCandidates(workspace, policy)
      : await this.directoryCandidates(workspace, policy);
    const candidateKey = (candidate: Candidate) => `${candidate.path}\0${candidate.tracked ? "1" : "0"}`;
    const beforeKeys = candidates.map(candidateKey).sort();
    const afterKeys = afterCandidates.map(candidateKey).sort();
    invariant(
      JSON.stringify(beforeKeys) === JSON.stringify(afterKeys),
      "workspace_changed_during_snapshot",
      "Workspace paths changed while Agent Replay was recording a Moment; retry the capture.",
    );
    for (const entry of entries) {
      const absolute = safeJoin(workspace, entry.path);
      const stats = await lstat(absolute).catch(() => null);
      invariant(
        stats,
        "workspace_changed_during_snapshot",
        `${entry.path} disappeared while Agent Replay was recording a Moment.`,
      );
      const bytes = entry.kind === "symlink"
        ? Buffer.from(await readlink(absolute), "utf8")
        : await readFile(absolute);
      const actualMode = entry.kind === "symlink"
        ? "120000"
        : process.platform !== "win32" && (stats.mode & 0o111) !== 0
          ? "100755"
          : "100644";
      invariant(
        sha256(bytes) === entry.sha256 && actualMode === entry.mode,
        "workspace_changed_during_snapshot",
        `${entry.path} changed while Agent Replay was recording a Moment; retry the capture.`,
      );
    }
    if (sourceState.kind === "git") {
      const afterState = await this.readGitState(workspace, project.snapshotRepoPath, false);
      invariant(
        JSON.stringify(afterState) === JSON.stringify(sourceState),
        "workspace_changed_during_snapshot",
        "Git HEAD or index changed while Agent Replay was recording a Moment; retry the capture.",
      );
    }
  }
}

export async function detectSource(path: string): Promise<{ rootPath: string; sourceKind: SourceKind }> {
  const absolute = await realpath(resolve(path));
  const result = await runProcess("git", ["rev-parse", "--show-toplevel"], {
    cwd: absolute,
    allowFailure: true,
  });
  if (result.exitCode === 0) {
    return { rootPath: await realpath(result.stdout.toString("utf8").trim()), sourceKind: "git" };
  }
  return { rootPath: absolute, sourceKind: "directory" };
}

async function loadIgnore(
  root: string,
  inventory: WorkspaceInventory,
): Promise<{ ignores(path: string): boolean }> {
  const scopes: IgnoreScope[] = [];
  const addScope = (base: string, contents: string): void => {
    if (!contents) return;
    scopes.push({ base, matcher: ignore().add(contents) });
  };

  const globalExclude = await runProcess("git", ["config", "--global", "--path", "--get", "core.excludesFile"], {
    allowFailure: true,
  });
  if (globalExclude.exitCode === 0) {
    const path = globalExclude.stdout.toString("utf8").trim();
    if (path) addScope("", await readFile(path, "utf8").catch(() => ""));
  }
  addScope("", await readFile(join(root, ".git", "info", "exclude"), "utf8").catch(() => ""));
  addScope("", await readFile(join(root, ".gitignore"), "utf8").catch(() => ""));

  const nestedExcludes = await Promise.all(inventory.nestedGitRoots.map(async (base) => ({
    base,
    contents: await readFile(join(root, base, ".git", "info", "exclude"), "utf8").catch(() => ""),
  })));
  for (const value of nestedExcludes.sort((left, right) => pathDepth(left.base) - pathDepth(right.base))) {
    if (!ignoredByScopes(scopes, `${value.base}/.git`)) addScope(value.base, value.contents);
  }

  const nestedIgnoreFiles = inventory.paths
    .filter((path) => path.endsWith("/.gitignore"))
    .sort((left, right) => pathDepth(left) - pathDepth(right));
  for (const path of nestedIgnoreFiles) {
    if (ignoredByScopes(scopes, path)) continue;
    addScope(dirname(path).replaceAll("\\", "/"), await readFile(safeJoin(root, path), "utf8").catch(() => ""));
  }
  addScope("", ".git/\n.agent-replay/\n");
  return { ignores: (path) => ignoredByScopes(scopes, path) };
}

async function walkAll(root: string, topLevelExcludes: Set<string>): Promise<string[]> {
  return (await inspectWorkspace(root, topLevelExcludes)).paths;
}

async function inspectWorkspace(
  root: string,
  topLevelExcludes: Set<string>,
): Promise<WorkspaceInventory> {
  const results: string[] = [];
  const specialPaths = new Set<string>();
  const nestedGitRoots: string[] = [];
  let nestedGitMetadata = false;
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (prefix === "" && topLevelExcludes.has(entry.name)) continue;
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (prefix !== "" && entry.name === ".git") {
        nestedGitMetadata = true;
        nestedGitRoots.push(prefix);
        continue;
      }
      if (entry.isDirectory()) await walk(absolute, relativePath);
      else {
        const normalized = normalizeRelative(relativePath);
        results.push(normalized);
        if (!entry.isFile() && !entry.isSymbolicLink()) specialPaths.add(normalized);
      }
    }
  };
  await walk(root, "");
  return { paths: results, nestedGitMetadata, nestedGitRoots, specialPaths };
}

function ignoredByScopes(scopes: IgnoreScope[], path: string): boolean {
  let ignored = false;
  for (const scope of scopes) {
    const local = scope.base === ""
      ? path
      : path.startsWith(`${scope.base}/`)
        ? path.slice(scope.base.length + 1)
        : null;
    if (local === null || local === "") continue;
    const result = scope.matcher.test(local);
    if (result.ignored) ignored = true;
    if (result.unignored) ignored = false;
  }
  return ignored;
}

function pathDepth(path: string): number {
  return path.split("/").length;
}

function safeJoin(root: string, path: string): string {
  invariant(!isAbsolute(path), "unsafe_snapshot_path", `Snapshot path is absolute: ${path}`);
  const normalized = normalizeRelative(path);
  invariant(
    normalized !== ".." && !normalized.startsWith("../"),
    "unsafe_snapshot_path",
    `Snapshot path escapes its root: ${path}`,
  );
  const joined = resolve(root, ...normalized.split("/"));
  const relativePath = relative(resolve(root), joined);
  invariant(
    relativePath !== ".." && !relativePath.startsWith(`..${sep}`),
    "unsafe_snapshot_path",
    `Snapshot path escapes its root: ${path}`,
  );
  return joined;
}

function normalizeRelative(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function nulPaths(paths: string[]): Buffer {
  return Buffer.from(`${paths.join("\0")}\0`, "utf8");
}

function candidateKeys(candidates: Candidate[]): string[] {
  return candidates
    .map((candidate) => `${candidate.path}\0${candidate.tracked ? "1" : "0"}`)
    .sort();
}

function matchesAny(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => minimatch(path, pattern, { dot: true, matchBase: false }));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
