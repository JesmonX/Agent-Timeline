import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  ObjectStore,
  SnapshotEngine,
  SqliteStateRepository,
  ensureStateLayout,
  maintainStoredObjects,
  runProcess,
  stateLayout,
  withDirectoryLock,
} from "../packages/storage/dist/index.js";

const exec = promisify(execFile);

test("content objects detect corruption and unreachable objects pass through quarantine", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-objects-"));
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);

  const corrupt = await objects.putJson({ important: true });
  await writeFile(objects.path(corrupt), "corrupt");
  await assert.rejects(objects.getJson(corrupt), /content hash verification/);

  const orphan = await objects.putJson({ orphan: true });
  const first = await maintainStoredObjects(
    repository,
    objects,
    layout,
    true,
    Date.now() + 2 * 24 * 60 * 60 * 1000,
  );
  assert.ok(first.quarantinedObjects.includes(orphan));
  const second = await maintainStoredObjects(
    repository,
    objects,
    layout,
    true,
    Date.now() + 10 * 24 * 60 * 60 * 1000,
  );
  assert.ok(second.deletedObjects.includes(orphan));
});

test("directory locks serialize contenders and release only their own token", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "project.lock");
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = withDirectoryLock(lock, async () => {
    order.push("first-start");
    await gate;
    order.push("first-end");
  });
  while (!order.includes("first-start")) await new Promise((resolve) => setTimeout(resolve, 5));
  const second = withDirectoryLock(lock, async () => {
    order.push("second");
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(order, ["first-start"]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
  await assert.rejects(readFile(join(lock, "owner.json")), { code: "ENOENT" });
});

test("a live same-host lock owner is not stale even when its heartbeat is old", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-lock-live-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "project.lock");
  await mkdir(lock);
  await writeFile(join(lock, "owner.json"), JSON.stringify({
    token: "live-owner",
    pid: process.pid,
    host: hostname(),
    createdAt: 1,
    heartbeatAt: 1,
  }));
  await assert.rejects(
    withDirectoryLock(lock, async () => undefined, 20),
    /Timed out waiting for lock/,
  );
});

test("maintenance promotes a durable prepared snapshot after a database commit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-prepared-ref-"));
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const snapshots = new SnapshotEngine(objects);
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "state.txt"), "durable\n");
  const project = await repository.createProject({
    id: "prj_prepared",
    rootPath: source,
    sourceKind: "directory",
    snapshotRepoPath: join(layout.snapshots, "prj_prepared.git"),
    createdAt: 1,
  });
  const timeline = await repository.createTimeline({
    id: "tl_prepared",
    projectId: project.id,
    title: null,
    createdAt: 1,
  });
  const execution = await repository.createExecution({
    id: "exec_prepared",
    projectId: project.id,
    timelineId: timeline.id,
    agentId: "fake",
    agentVersion: "1",
    startedFromMomentId: null,
    startedAt: 1,
  });
  const snapshot = await snapshots.capture(project, source, "mom_prepared", null);
  await repository.createMoment({
    id: "mom_prepared",
    timelineId: timeline.id,
    parentId: null,
    executionId: execution.id,
    snapshotRef: snapshot,
    conversationRef: { manifestRef: null, eventCount: 0 },
    nativeCheckpointRef: null,
    trigger: "root",
    createdAt: 1,
  });
  await exec("git", ["--git-dir", project.snapshotRepoPath, "show-ref", "--verify", "refs/agent-replay/prepared/mom_prepared"]);
  const staleKey = "0".repeat(64);
  const shadowRoot = join(project.snapshotRepoPath, "agent-replay", "indexes");
  const restoreRoot = join(project.snapshotRepoPath, "agent-replay", "restore-indexes");
  const staleShadow = join(shadowRoot, staleKey);
  const staleRestore = join(restoreRoot, "1".repeat(64));
  await mkdir(shadowRoot, { recursive: true });
  await mkdir(restoreRoot, { recursive: true });
  await writeFile(staleShadow, "stale");
  await writeFile(staleRestore, "stale");
  const activeIndex = join(
    shadowRoot,
    createHash("sha256").update(resolve(source)).digest("hex"),
  );
  const staleActiveLock = `${activeIndex}.lock`;
  await writeFile(staleActiveLock, "stale lock");
  const report = await maintainStoredObjects(
    repository,
    objects,
    layout,
    true,
    Date.now() + 2 * 24 * 60 * 60 * 1000,
  );
  assert.deepEqual(report.recoveredPreparedRefs, ["refs/agent-replay/prepared/mom_prepared"]);
  assert.ok(report.staleIndexFiles.includes(staleShadow));
  assert.ok(report.staleIndexFiles.includes(staleRestore));
  assert.ok(report.staleIndexFiles.includes(staleActiveLock));
  await assert.rejects(lstat(staleShadow), { code: "ENOENT" });
  await assert.rejects(lstat(staleRestore), { code: "ENOENT" });
  await assert.rejects(lstat(staleActiveLock), { code: "ENOENT" });
  assert.ok((await lstat(activeIndex)).isFile());
  await exec("git", ["--git-dir", project.snapshotRepoPath, "show-ref", "--verify", "refs/agent-replay/moments/mom_prepared"]);
  await assert.rejects(
    exec("git", ["--git-dir", project.snapshotRepoPath, "show-ref", "--verify", "refs/agent-replay/prepared/mom_prepared"]),
  );
});

test("managed subprocess timeouts terminate a stuck command", async () => {
  const started = Date.now();
  await assert.rejects(
    runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 50 }),
    /timed out after 50ms/,
  );
  assert.ok(Date.now() - started < 2_000);
});
