import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TimelineService } from "../packages/core/dist/index.js";
import { SqliteStateRepository } from "../packages/storage/dist/index.js";

const snapshot = {
  commitOid: "a".repeat(40),
  treeOid: "b".repeat(40),
  manifestRef: `sha256:${"c".repeat(64)}`,
  sourceState: { kind: "directory" },
};
const conversation = { manifestRef: null, eventCount: 0 };

test("restarting from history creates a new child and preserves old descendants", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-timeline-"));
  const repository = new SqliteStateRepository(join(root, "state.db"));
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const project = await repository.createProject({
    id: "prj_test",
    rootPath: join(root, "source"),
    sourceKind: "directory",
    snapshotRepoPath: join(root, "snapshots.git"),
    createdAt: 1,
  });
  const timeline = await repository.createTimeline({
    id: "tl_test",
    projectId: project.id,
    title: "tree contract",
    createdAt: 2,
  });
  const first = await repository.createExecution({
    id: "exec_first",
    projectId: project.id,
    timelineId: timeline.id,
    agentId: "fake",
    agentVersion: "1",
    startedFromMomentId: null,
    startedAt: 3,
  });
  const create = (id, parentId, executionId, createdAt) => repository.createMoment({
    id,
    timelineId: timeline.id,
    parentId,
    executionId,
    snapshotRef: snapshot,
    conversationRef: conversation,
    nativeCheckpointRef: null,
    trigger: parentId ? "turn-completed" : "root",
    createdAt,
  });
  const a = await create("mom_A", null, first.id, 4);
  const b = await create("mom_B", a.id, first.id, 5);
  const c = await create("mom_C", b.id, first.id, 6);
  await repository.updateExecution(first.id, { status: "exited", exitCode: 0, endedAt: 7 });

  const second = await repository.createExecution({
    id: "exec_second",
    projectId: project.id,
    timelineId: timeline.id,
    agentId: "fake",
    agentVersion: "1",
    startedFromMomentId: a.id,
    startedAt: 8,
  });
  const d = await create("mom_D", a.id, second.id, 9);
  await repository.updateExecution(second.id, { status: "exited", exitCode: 0, endedAt: 10 });

  assert.deepEqual((await repository.listMoments(timeline.id)).map((moment) => moment.id), [a.id, b.id, c.id, d.id]);
  assert.equal((await repository.getTimeline(timeline.id)).activeMomentId, d.id);
  assert.equal((await repository.resolveMoment("C", timeline.id)).id, c.id);
  const tree = await new TimelineService(repository).tree(timeline.id);
  assert.deepEqual(tree.children.map((node) => node.moment.id), [b.id, d.id]);
  assert.equal(tree.children[0].children[0].moment.id, c.id);

  await new TimelineService(repository).switchActive(timeline.id, c.id);
  assert.equal((await repository.getTimeline(timeline.id)).activeMomentId, c.id);
});

test("a Timeline rejects two simultaneous executions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-running-"));
  const repository = new SqliteStateRepository(join(root, "state.db"));
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const project = await repository.createProject({ id: "prj", rootPath: root, sourceKind: "directory", snapshotRepoPath: join(root, "s.git"), createdAt: 1 });
  const timeline = await repository.createTimeline({ id: "tl", projectId: project.id, title: null, createdAt: 2 });
  const input = { projectId: project.id, timelineId: timeline.id, agentId: "fake", agentVersion: "1", startedFromMomentId: null, startedAt: 3 };
  await repository.createExecution({ ...input, id: "exec_one" });
  await assert.rejects(repository.createExecution({ ...input, id: "exec_two" }), /UNIQUE constraint failed/);
});

test("timeline titles, preferences, and native import identities persist", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-preferences-"));
  const repository = new SqliteStateRepository(join(root, "state.db"));
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  const project = await repository.createProject({
    id: "prj_preferences",
    rootPath: root,
    sourceKind: "directory",
    snapshotRepoPath: join(root, "snapshots.git"),
    createdAt: 1,
  });
  const timeline = await repository.createTimeline({
    id: "tl_preferences",
    projectId: project.id,
    title: "New conversation",
    titleKind: "temporary",
    createdAt: 2,
  });
  assert.equal((await repository.updateTimelineTitle(timeline.id, "Parser refactor", "derived")).titleKind, "derived");
  await repository.setPreference("global", "ui.language", "zh-CN");
  assert.equal(await repository.getPreference("global", "ui.language"), "zh-CN");
  await repository.createNativeSessionImport({
    agentId: "codex",
    sourceSessionId: "thread-1",
    timelineId: timeline.id,
    adoptedAt: 3,
  });
  assert.equal((await repository.findNativeSessionImport("codex", "thread-1")).timelineId, timeline.id);
  await assert.rejects(
    repository.createNativeSessionImport({
      agentId: "codex",
      sourceSessionId: "thread-1",
      timelineId: timeline.id,
      adoptedAt: 4,
    }),
    /UNIQUE constraint failed/,
  );
});
