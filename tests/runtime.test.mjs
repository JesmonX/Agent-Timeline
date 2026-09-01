import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterRegistry } from "../packages/adapters/dist/index.js";
import { ProcessRuntime, RuntimeManager } from "../packages/runtime/dist/index.js";
import {
  ConversationStore,
  ObjectStore,
  SnapshotEngine,
  SqliteStateRepository,
  ensureStateLayout,
  stateLayout,
} from "../packages/storage/dist/index.js";
import { FakeAdapter } from "../packages/testkit/dist/index.js";

test("runtime launches in an isolated workspace and records a durable root Moment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-runtime-"));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "app.txt"), "source remains here\n");
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const conversations = new ConversationStore(objects);
  const snapshots = new SnapshotEngine(objects);
  const primary = new FakeAdapter();
  const other = new FakeAdapter();
  other.id = "other";
  other.displayName = "Other Fake Agent";
  const runtime = new RuntimeManager(repository, objects, conversations, snapshots, new AdapterRegistry([primary, other]), new ProcessRuntime(), layout);

  const result = await runtime.startAgent({ rootPath: source, agentId: "fake", cliEntrypoint: "unused.js", title: "smoke" });
  assert.equal(result.exitCode, 0);
  assert.notEqual(result.workspacePath, source);
  assert.equal(await readFile(join(result.workspacePath, "app.txt"), "utf8"), "source remains here\n");
  assert.equal(await readFile(join(source, "app.txt"), "utf8"), "source remains here\n");
  const executions = await repository.listExecutions(result.timeline.id);
  assert.equal(executions.length, 1);
  assert.equal(executions[0].status, "exited");
  const moments = await repository.listMoments(result.timeline.id);
  assert.equal(moments.length, 1);
  assert.equal(moments[0].trigger, "root");
  assert.equal((await repository.getTimeline(result.timeline.id)).activeMomentId, moments[0].id);
  assert.match(
    await readFile(join(layout.logs, `execution-${result.executionId}.jsonl`), "utf8"),
    /execution\.ended/,
  );

  const handedOff = await runtime.startAgent({ rootPath: source, timelineId: result.timeline.id, fromMomentId: moments[0].id, agentId: "other", cliEntrypoint: "unused.js" });
  assert.equal(handedOff.recovery.report.fidelity, "workspace-only");
  const branched = await repository.listMoments(result.timeline.id);
  assert.equal(branched.length, 2);
  assert.equal(branched[1].parentId, moments[0].id);
  assert.deepEqual(await conversations.read(branched[1].conversationRef), [{
    type: "handoff.boundary",
    sourceAgent: "fake",
    targetAgent: "other",
    sourceMomentId: moments[0].id,
    createdAt: (await conversations.read(branched[1].conversationRef))[0].createdAt,
  }]);
  const workspaces = await repository.listWorkspaces(result.project.id);
  assert.equal(workspaces.find((workspace) => workspace.executionId === result.executionId).status, "removed");
  await assert.rejects(lstat(result.workspacePath), { code: "ENOENT" });
  assert.equal(workspaces.find((workspace) => workspace.executionId === handedOff.executionId).status, "ready");
});

test("a failed final capture is audited and never creates a partial Moment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-capture-failure-"));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "app.txt"), "content\n");
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const conversations = new ConversationStore(objects);
  const snapshots = new SnapshotEngine(objects);
  const adapter = new FakeAdapter();
  adapter.ingestCaptureEvent = async () => {
    throw new Error("synthetic transcript failure");
  };
  const runtime = new RuntimeManager(
    repository,
    objects,
    conversations,
    snapshots,
    new AdapterRegistry([adapter]),
    new ProcessRuntime(),
    layout,
  );
  const result = await runtime.startAgent({
    rootPath: source,
    agentId: "fake",
    cliEntrypoint: "unused.js",
  });
  assert.equal((await repository.listMoments(result.timeline.id)).length, 1);
  const [attempt] = await repository.listCaptureAttempts(result.executionId);
  assert.equal(attempt.status, "failed");
  assert.match(attempt.errorMessage, /synthetic transcript failure/);
  assert.equal((await repository.listWorkspaces(result.project.id))[0].status, "ready");
  assert.equal((await repository.listTimelineSummaries(result.project.id))[0].failedCaptureCount, 1);
});

test("preparation or launch failure does not leave a Timeline locked", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-runtime-failure-"));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "app.txt"), "content\n");
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const conversations = new ConversationStore(objects);
  const snapshots = new SnapshotEngine(objects);
  const registry = new AdapterRegistry([new FakeAdapter()]);
  const failingRuntime = new RuntimeManager(repository, objects, conversations, snapshots, registry, { launch: async () => { throw new Error("synthetic spawn failure"); } }, layout);

  await assert.rejects(
    failingRuntime.startAgent({ rootPath: source, agentId: "fake", cliEntrypoint: "unused.js" }),
    /synthetic spawn failure/,
  );
  const project = (await repository.listProjects())[0];
  const timeline = (await repository.listTimelines(project.id))[0];
  assert.equal(await repository.findRunningExecution(timeline.id), null);
  assert.equal((await repository.listExecutions(timeline.id))[0].status, "crashed");
  assert.equal((await repository.listWorkspaces(project.id))[0].status, "orphaned");

  const workingRuntime = new RuntimeManager(repository, objects, conversations, snapshots, registry, new ProcessRuntime(), layout);
  const retried = await workingRuntime.startAgent({ rootPath: source, timelineId: timeline.id, agentId: "fake", cliEntrypoint: "unused.js" });
  assert.equal(retried.exitCode, 0);
});

test("an old starting Execution without a live lease is recovered as crashed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-stale-lease-"));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "app.txt"), "content\n");
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const conversations = new ConversationStore(objects);
  const snapshots = new SnapshotEngine(objects);
  const runtime = new RuntimeManager(repository, objects, conversations, snapshots, new AdapterRegistry([new FakeAdapter()]), new ProcessRuntime(), layout);
  const project = await runtime.ensureProject(source);
  const timeline = await repository.createTimeline({ id: "tl_stale", projectId: project.id, title: null, createdAt: 1 });
  await repository.createExecution({
    id: "exec_stale",
    projectId: project.id,
    timelineId: timeline.id,
    agentId: "fake",
    agentVersion: "1",
    startedFromMomentId: null,
    startedAt: Date.now() - 60_000,
  });

  const result = await runtime.startAgent({ rootPath: source, timelineId: timeline.id, agentId: "fake", cliEntrypoint: "unused.js" });
  assert.equal(result.exitCode, 0);
  assert.equal((await repository.getExecution("exec_stale")).status, "crashed");
  assert.equal(await repository.findRunningExecution(timeline.id), null);
});

test("native session adoption creates an immutable boundary and rejects duplicate imports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-native-adopt-"));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "app.txt"), "original\n");
  const transcript = join(root, "native.jsonl");
  await writeFile(transcript, '{"type":"message"}\n');
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  const repository = new SqliteStateRepository(layout.database);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const conversations = new ConversationStore(objects);
  const snapshots = new SnapshotEngine(objects);
  const adapter = new FakeAdapter();
  adapter.sessions = {
    discover: async () => [],
    planSafeAdoption: async () => ({
      checkpoint: {
        adapterId: "fake",
        nativeSessionId: "native-1",
        cursor: { transcriptPath: transcript, lineCount: 1 },
        capturedAt: 1,
      },
      report: { fidelity: "native", workspace: "exact", reason: "test safe fork" },
    }),
  };
  const runtime = new RuntimeManager(
    repository,
    objects,
    conversations,
    snapshots,
    new AdapterRegistry([adapter]),
    new ProcessRuntime(),
    layout,
  );
  const result = await runtime.adoptNativeSession({
    rootPath: source,
    agentId: "fake",
    nativeSessionRef: transcript,
    sourceSessionId: "native-1",
    title: "Imported work",
    cliEntrypoint: "unused.js",
  });
  const timeline = await repository.getTimeline(result.timeline.id);
  const [boundary] = await repository.listMoments(result.timeline.id);
  assert.equal(timeline.titleKind, "native");
  assert.equal(boundary.trigger, "adopted");
  assert.equal(boundary.conversationRef.eventCount, 0);
  const checkpoint = await objects.getJson(boundary.nativeCheckpointRef);
  assert.equal(checkpoint.cursor.adoptionBoundary, true);
  const imported = await repository.findNativeSessionImport("fake", "native-1");
  assert.deepEqual(imported, {
    agentId: "fake",
    sourceSessionId: "native-1",
    timelineId: timeline.id,
    adoptedAt: imported.adoptedAt,
  });
  await assert.rejects(
    runtime.adoptNativeSession({
      rootPath: source,
      agentId: "fake",
      nativeSessionRef: transcript,
      sourceSessionId: "native-1",
      title: "Duplicate",
      cliEntrypoint: "unused.js",
    }),
    /already managed/,
  );
});
