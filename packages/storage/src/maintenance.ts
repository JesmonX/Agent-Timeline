import { createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ObjectRef, StateRepository } from "@agent-replay/core";
import { ObjectStore } from "./object-store.js";
import { runProcess } from "./process.js";
import type { StateLayout } from "./paths.js";

const OBJECT_GRACE_MS = 24 * 60 * 60 * 1000;
const QUARANTINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const LOOSE_OBJECT_REPACK_THRESHOLD = 10_000;

export interface MaintenanceReport {
  reachableObjects: number;
  unreachableObjects: string[];
  quarantinedObjects: string[];
  deletedObjects: string[];
  repackedSnapshotRepos: string[];
  staleIndexFiles: string[];
  recoveredPreparedRefs: string[];
  removedPreparedRefs: string[];
}

export async function reconcilePreparedSnapshotRefs(
  repository: StateRepository,
  apply: boolean,
  now = Date.now(),
): Promise<{ recoveredPreparedRefs: string[]; removedPreparedRefs: string[] }> {
  const recoveredPreparedRefs: string[] = [];
  const removedPreparedRefs: string[] = [];
  for (const project of await repository.listProjects()) {
    const prepared = await runProcess(
      "git",
      [
        "--git-dir",
        project.snapshotRepoPath,
        "for-each-ref",
        "--format=%(refname)\t%(objectname)\t%(creatordate:unix)",
        "refs/agent-replay/prepared",
      ],
      { allowFailure: true },
    );
    const preparedLines = prepared.stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
    if (preparedLines.length === 0) continue;
    const validMoments = new Map<string, string>();
    for (const timeline of await repository.listTimelines(project.id)) {
      for (const moment of await repository.listMoments(timeline.id)) {
        validMoments.set(moment.id, moment.snapshotRef.commitOid);
      }
    }
    const refCommands: string[] = [];
    for (const line of preparedLines) {
      const [ref, oid, created] = line.split("\t");
      if (!ref || !oid) continue;
      const momentId = ref.slice("refs/agent-replay/prepared/".length);
      const committedOid = validMoments.get(momentId);
      if (committedOid) {
        recoveredPreparedRefs.push(ref);
        refCommands.push(`update refs/agent-replay/moments/${momentId} ${committedOid}`);
        refCommands.push(`delete ${ref} ${oid}`);
      } else if (now - Number(created ?? 0) * 1000 >= OBJECT_GRACE_MS) {
        removedPreparedRefs.push(ref);
        refCommands.push(`delete ${ref} ${oid}`);
      }
    }
    if (apply && refCommands.length > 0) {
      await runProcess("git", ["--git-dir", project.snapshotRepoPath, "update-ref", "--stdin"], {
        input: `start\n${refCommands.join("\n")}\nprepare\ncommit\n`,
      });
    }
  }
  return { recoveredPreparedRefs, removedPreparedRefs };
}

export async function maintainStoredObjects(
  repository: StateRepository,
  objects: ObjectStore,
  layout: StateLayout,
  apply: boolean,
  now = Date.now(),
): Promise<MaintenanceReport> {
  const reachable = await collectReachableObjectRefs(repository, objects);
  const unreachableObjects: string[] = [];
  const quarantinedObjects: string[] = [];
  const deletedObjects: string[] = [];
  const objectRoot = join(layout.objects, "sha256");
  const quarantineRoot = join(layout.objects, "quarantine");

  for (const prefix of await readdir(objectRoot).catch(() => [])) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    const directory = join(objectRoot, prefix);
    for (const suffix of await readdir(directory).catch(() => [])) {
      if (!/^[0-9a-f]{62}$/.test(suffix)) continue;
      const hash = `${prefix}${suffix}`;
      const ref = `sha256:${hash}` as ObjectRef;
      if (reachable.has(ref)) continue;
      const path = join(directory, suffix);
      const metadata = await stat(path).catch(() => null);
      if (!metadata || now - metadata.mtimeMs < OBJECT_GRACE_MS) continue;
      unreachableObjects.push(ref);
      if (apply) {
        await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
        const destination = join(quarantineRoot, hash);
        await rename(path, destination).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
        });
        quarantinedObjects.push(ref);
      }
    }
  }

  for (const hash of await readdir(quarantineRoot).catch(() => [])) {
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    const ref = `sha256:${hash}` as ObjectRef;
    if (reachable.has(ref)) {
      if (apply) {
        const destination = join(objectRoot, hash.slice(0, 2), hash.slice(2));
        await mkdir(join(objectRoot, hash.slice(0, 2)), { recursive: true, mode: 0o700 });
        await rename(join(quarantineRoot, hash), destination);
      }
      continue;
    }
    const path = join(quarantineRoot, hash);
    const metadata = await stat(path).catch(() => null);
    if (!metadata || now - metadata.mtimeMs < QUARANTINE_GRACE_MS) continue;
    if (apply) await rm(path, { force: true });
    deletedObjects.push(ref);
  }

  const repackedSnapshotRepos: string[] = [];
  const staleIndexFiles: string[] = [];
  const { recoveredPreparedRefs, removedPreparedRefs } =
    await reconcilePreparedSnapshotRefs(repository, apply, now);
  for (const project of await repository.listProjects()) {
    const workspaces = await repository.listWorkspaces(project.id);
    const activeIndexKeys = new Set(
      [
        project.rootPath,
        ...workspaces
          .filter((workspace) => workspace.status !== "removed")
          .map((workspace) => workspace.path),
      ].map(workspaceIndexKey),
    );
    staleIndexFiles.push(
      ...await findStaleIndexFiles(project.snapshotRepoPath, activeIndexKeys, apply, now),
    );
    const looseCount = await countLooseGitObjects(project.snapshotRepoPath);
    if (looseCount <= LOOSE_OBJECT_REPACK_THRESHOLD) continue;
    repackedSnapshotRepos.push(project.snapshotRepoPath);
    if (apply) {
      await runProcess("git", ["--git-dir", project.snapshotRepoPath, "gc", "--prune=24.hours.ago"], {
        timeoutMs: 10 * 60_000,
      });
    }
  }

  return {
    reachableObjects: reachable.size,
    unreachableObjects,
    quarantinedObjects,
    deletedObjects,
    repackedSnapshotRepos,
    staleIndexFiles,
    recoveredPreparedRefs,
    removedPreparedRefs,
  };
}

async function findStaleIndexFiles(
  snapshotRepo: string,
  activeIndexKeys: Set<string>,
  apply: boolean,
  now: number,
): Promise<string[]> {
  const stale: string[] = [];
  const roots = [
    { path: join(snapshotRepo, "agent-replay", "indexes"), persistent: true },
    { path: join(snapshotRepo, "agent-replay", "restore-indexes"), persistent: false },
  ];
  for (const root of roots) {
    for (const name of await readdir(root.path).catch(() => [])) {
      const lockFile = name.endsWith(".lock");
      const key = lockFile ? name.slice(0, -".lock".length) : name;
      if (!/^[0-9a-f]{64}$/.test(key)) continue;
      if (root.persistent && !lockFile && activeIndexKeys.has(key)) continue;
      const path = join(root.path, name);
      const metadata = await stat(path).catch(() => null);
      if (!metadata?.isFile() || now - metadata.mtimeMs < OBJECT_GRACE_MS) continue;
      stale.push(path);
      if (apply) await rm(path, { force: true });
    }
  }
  return stale;
}

function workspaceIndexKey(path: string): string {
  return createHash("sha256").update(resolve(path)).digest("hex");
}

async function collectReachableObjectRefs(
  repository: StateRepository,
  objects: ObjectStore,
): Promise<Set<ObjectRef>> {
  const reachable = new Set<ObjectRef>();
  const pending: ObjectRef[] = [];
  for (const project of await repository.listProjects()) {
    for (const timeline of await repository.listTimelines(project.id)) {
      for (const moment of await repository.listMoments(timeline.id)) {
        pending.push(moment.snapshotRef.manifestRef);
        if (moment.conversationRef.manifestRef) pending.push(moment.conversationRef.manifestRef);
        if (moment.nativeCheckpointRef) pending.push(moment.nativeCheckpointRef);
      }
    }
  }
  while (pending.length > 0) {
    const ref = pending.pop()!;
    if (reachable.has(ref)) continue;
    reachable.add(ref);
    const value = await objects.getJson<unknown>(ref).catch(() => null);
    for (const nested of findObjectRefs(value)) {
      if (!reachable.has(nested)) pending.push(nested);
    }
  }
  return reachable;
}

function findObjectRefs(value: unknown): ObjectRef[] {
  if (typeof value === "string") {
    return /^sha256:[0-9a-f]{64}$/.test(value) ? [value as ObjectRef] : [];
  }
  if (Array.isArray(value)) return value.flatMap(findObjectRefs);
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).flatMap(findObjectRefs);
  }
  return [];
}

async function countLooseGitObjects(repository: string): Promise<number> {
  const root = join(repository, "objects");
  let count = 0;
  for (const prefix of await readdir(root).catch(() => [])) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    count += (await readdir(join(root, prefix)).catch(() => [])).length;
    if (count > LOOSE_OBJECT_REPACK_THRESHOLD) return count;
  }
  return count;
}
