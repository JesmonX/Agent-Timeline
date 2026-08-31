import { createHash } from "node:crypto";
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
import { runProcess, splitNull } from "./process.js";

export interface SnapshotPolicy {
  includeIgnored: string[];
  exclude: string[];
}

export interface SnapshotManifestEntry {
  path: string;
  kind: "file" | "symlink";
  mode: "100644" | "100755" | "120000";
  size: number;
  sha256: string;
  blobOid: string;
  tracked: boolean;
}

export interface SnapshotManifest {
  version: 1;
  sourceKind: SourceKind;
  entries: SnapshotManifestEntry[];
  sourceState: SnapshotRef["sourceState"];
}

interface Candidate {
  path: string;
  tracked: boolean;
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
    const sourceState =
      project.sourceKind === "git"
        ? await this.readGitState(workspacePath, project.snapshotRepoPath)
        : ({ kind: "directory" } as const);
    const candidates =
      project.sourceKind === "git"
        ? await this.gitCandidates(workspacePath, policy)
        : await this.directoryCandidates(workspacePath, policy);
    const entries: SnapshotManifestEntry[] = [];
    for (const candidate of candidates.sort((a, b) => a.path.localeCompare(b.path))) {
      const entry = await this.captureEntry(
        project.snapshotRepoPath,
        workspacePath,
        candidate.path,
        candidate.tracked,
      );
      if (entry) entries.push(entry);
    }
    await this.assertWorkspaceStable(
      project,
      workspacePath,
      sourceState,
      candidates,
      entries,
      policy,
    );
    if (sourceState.kind === "git" && sourceState.headOid) {
      await this.retainSourceCommit(project.snapshotRepoPath, workspacePath, sourceState.headOid);
    }
    const manifest: SnapshotManifest = {
      version: 1,
      sourceKind: project.sourceKind,
      entries,
      sourceState,
    };
    const manifestRef = await this.objects.putJson(manifest);
    if (parent?.manifestRef === manifestRef) return parent;

    const treeOid = await this.writeTree(project.snapshotRepoPath, entries);
    const commitArgs = ["--git-dir", project.snapshotRepoPath, "commit-tree", treeOid];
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
      project.snapshotRepoPath,
      "update-ref",
      `refs/agent-replay/moments/${momentId}`,
      commitOid,
    ]);
    return { commitOid, treeOid, manifestRef, sourceState };
  }

  async restore(project: Project, snapshot: SnapshotRef, destination: string): Promise<void> {
    const manifest = await this.objects.getJson<SnapshotManifest>(snapshot.manifestRef);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const destinationExists = await lstat(destination).then(() => true).catch(() => false);
    invariant(!destinationExists, "workspace_exists", `Workspace path already exists: ${destination}`);

    if (manifest.sourceState.kind === "git") {
      await this.createGitWorkspace(project, manifest.sourceState, destination);
      await this.clearWorkspace(destination, new Set([".git"]));
    } else {
      await mkdir(destination, { recursive: false, mode: 0o700 });
    }

    try {
      await this.materialize(project.snapshotRepoPath, destination, manifest.entries);
      if (manifest.sourceState.kind === "git") {
        await this.restoreGitIndex(project.snapshotRepoPath, destination, manifest.sourceState.indexEntries);
      }
      await this.verify(destination, manifest);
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
        invariant(sha256(target) === entry.sha256, "restore_hash_mismatch", `${entry.path} differs.`);
      } else {
        invariant(stats.isFile(), "restore_type_mismatch", `${entry.path} is not a regular file.`);
        const bytes = await readFile(absolute);
        invariant(sha256(bytes) === entry.sha256, "restore_hash_mismatch", `${entry.path} differs.`);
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

  private async gitCandidates(root: string, policy: SnapshotPolicy): Promise<Candidate[]> {
    const [trackedResult, untrackedResult] = await Promise.all([
      runProcess("git", ["ls-files", "-z", "--cached"], { cwd: root }),
      runProcess("git", ["ls-files", "-z", "--others", "--exclude-standard"], { cwd: root }),
    ]);
    const tracked = new Set(splitNull(trackedResult.stdout).map(normalizeRelative));
    const candidates = new Map<string, Candidate>();
    for (const path of tracked) {
      if (matchesAny(path, policy.exclude)) continue;
      const stats = await lstat(safeJoin(root, path)).catch(() => null);
      if (stats) candidates.set(path, { path, tracked: true });
    }
    for (const raw of splitNull(untrackedResult.stdout)) {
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
    const matcher = await loadIgnore(root, policy.exclude);
    const paths = await walkAll(root, new Set([".git"]));
    return paths
      .filter((path) => {
        if (matchesAny(path, policy.exclude)) return false;
        if (matchesAny(path, policy.includeIgnored)) return true;
        return !matcher.ignores(path);
      })
      .map((path) => ({ path, tracked: false }));
  }

  private async captureEntry(
    snapshotRepo: string,
    root: string,
    path: string,
    tracked: boolean,
  ): Promise<SnapshotManifestEntry | null> {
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
    const result = await runProcess(
      "git",
      ["--git-dir", snapshotRepo, "hash-object", "-w", "--stdin"],
      { input: bytes },
    );
    return {
      path,
      kind,
      mode,
      size: bytes.byteLength,
      sha256: sha256(bytes),
      blobOid: result.stdout.toString("utf8").trim(),
      tracked,
    };
  }

  private async readGitState(root: string, snapshotRepo: string): Promise<GitSnapshotState> {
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
      runProcess("git", ["ls-files", "-s", "-z"], { cwd: root }),
    ]);
    const indexEntries: GitIndexEntry[] = [];
    for (const record of splitNull(index.stdout)) {
      const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
      invariant(match, "git_index_parse_failed", "Could not parse Git index entry.");
      invariant(match[3] === "0", "unmerged_index_unsupported", "Unmerged Git index is unsupported.");
      invariant(!/^0+$/.test(match[2]!), "intent_to_add_unsupported", "Intent-to-add entries are unsupported.");
      const bytes = await runProcess("git", ["cat-file", "blob", match[2]!], { cwd: root });
      const stored = await runProcess(
        "git",
        ["--git-dir", snapshotRepo, "hash-object", "-w", "--stdin"],
        { input: bytes.stdout },
      );
      indexEntries.push({
        path: normalizeRelative(match[4]!),
        mode: match[1]!,
        blobOid: stored.stdout.toString("utf8").trim(),
      });
    }
    const format = objectFormat.stdout.toString("utf8").trim();
    invariant(format === "sha1" || format === "sha256", "git_object_format", `Unsupported ${format}.`);
    return {
      kind: "git",
      headOid: head.exitCode === 0 ? head.stdout.toString("utf8").trim() : null,
      branch: branch.exitCode === 0 ? branch.stdout.toString("utf8").trim() : null,
      objectFormat: format,
      indexEntries,
    };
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

  private async restoreGitIndex(
    snapshotRepo: string,
    workspace: string,
    entries: GitIndexEntry[],
  ): Promise<void> {
    await runProcess("git", ["read-tree", "--empty"], { cwd: workspace });
    const indexRecords: Buffer[] = [];
    for (const entry of entries) {
      const blob = await runProcess("git", ["--git-dir", snapshotRepo, "cat-file", "blob", entry.blobOid]);
      const imported = await runProcess("git", ["hash-object", "-w", "--stdin"], {
        cwd: workspace,
        input: blob.stdout,
      });
      const oid = imported.stdout.toString("utf8").trim();
      indexRecords.push(Buffer.from(`${entry.mode} blob ${oid}\t${entry.path}\0`, "utf8"));
    }
    if (indexRecords.length > 0) {
      await runProcess("git", ["update-index", "-z", "--index-info"], {
        cwd: workspace,
        input: Buffer.concat(indexRecords),
      });
    }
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
      const afterState = await this.readGitState(workspace, project.snapshotRepoPath);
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

async function loadIgnore(root: string, extra: string[]): Promise<Ignore> {
  const matcher = ignore();
  const contents = await readFile(join(root, ".gitignore"), "utf8").catch(() => "");
  if (contents) matcher.add(contents);
  if (extra.length > 0) matcher.add(extra);
  matcher.add([".git/", ".agent-replay/"]);
  return matcher;
}

async function walkAll(root: string, topLevelExcludes: Set<string>): Promise<string[]> {
  const results: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (prefix === "" && topLevelExcludes.has(entry.name)) continue;
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, relativePath);
      else results.push(normalizeRelative(relativePath));
    }
  };
  await walk(root, "");
  return results;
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

function matchesAny(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => minimatch(path, pattern, { dot: true, matchBase: false }));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
