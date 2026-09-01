import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeAdapter, CodexAdapter, PiAdapter, shellCommand } from "../packages/adapters/dist/index.js";

const snapshot = {
  commitOid: "a".repeat(40),
  treeOid: "b".repeat(40),
  manifestRef: `sha256:${"c".repeat(64)}`,
  sourceState: { kind: "directory" },
};
const moment = {
  id: "mom_test",
  timelineId: "tl_test",
  parentId: null,
  executionId: "exec_test",
  snapshotRef: snapshot,
  conversationRef: { manifestRef: null, eventCount: 0 },
  nativeCheckpointRef: null,
  trigger: "root",
  createdAt: 1,
};

test("Windows hook command quoting preserves embedded quotes and trailing backslashes", () => {
  assert.equal(
    shellCommand(
      "C:\\Program Files\\node.exe",
      ["C:\\Agent Replay\\", 'say "hello"'],
      "win32",
    ),
    '"C:\\Program Files\\node.exe" "C:\\Agent Replay\\\\" "say \\"hello\\""',
  );
});

test("adapter launch specs preserve native TUIs and install invocation-scoped observers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-adapters-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = {
    codex: process.env.AGENT_REPLAY_CODEX_BIN,
    claude: process.env.AGENT_REPLAY_CLAUDE_BIN,
    pi: process.env.AGENT_REPLAY_PI_BIN,
  };
  t.after(() => {
    setOrDelete("AGENT_REPLAY_CODEX_BIN", prior.codex);
    setOrDelete("AGENT_REPLAY_CLAUDE_BIN", prior.claude);
    setOrDelete("AGENT_REPLAY_PI_BIN", prior.pi);
  });
  process.env.AGENT_REPLAY_CODEX_BIN = process.execPath;
  process.env.AGENT_REPLAY_CLAUDE_BIN = process.execPath;
  process.env.AGENT_REPLAY_PI_BIN = process.execPath;
  const request = {
    cwd: root,
    executionId: "exec_observer",
    captureCommand: "agr __capture --execution exec_observer",
    recovery: null,
    passthroughArgs: [],
    stateDir: root,
  };

  const codex = new CodexAdapter();
  await codex.probe();
  const codexLaunch = await codex.buildLaunch({
    ...request,
    recovery: {
      kind: "rehydrated",
      packetPath: join(root, "handoff", "bootstrap.md"),
      report: { fidelity: "rehydrated", workspace: "exact", reason: "test" },
    },
  });
  assert.equal(codexLaunch.terminal, "inherit");
  assert.deepEqual(codexLaunch.args.slice(0, 2), ["-C", root]);
  assert.ok(codexLaunch.args.includes(join(root, "handoff")));
  assert.match(codexLaunch.args.join(" "), /hooks\.Stop/);

  const claude = new ClaudeAdapter();
  await claude.probe();
  const claudeLaunch = await claude.buildLaunch(request);
  const pluginRoot = claudeLaunch.args[claudeLaunch.args.indexOf("--plugin-dir") + 1];
  const manifest = JSON.parse(await readFile(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"));
  const hooks = JSON.parse(await readFile(join(pluginRoot, "hooks", "hooks.json"), "utf8"));
  assert.match(manifest.name, /^agent-replay-/);
  assert.equal(hooks.hooks.Stop[0].hooks[0].command, request.captureCommand);
  assert.equal(claudeLaunch.terminal, "inherit");

  const pi = new PiAdapter();
  await pi.probe();
  const piLaunch = await pi.buildLaunch(request);
  const extensionPath = piLaunch.args[piLaunch.args.indexOf("--extension") + 1];
  const extension = await readFile(extensionPath, "utf8");
  assert.match(extension, /before_agent_start/);
  assert.match(extension, /agent_settled/);
  assert.match(extension, /session_shutdown/);
  assert.equal(piLaunch.terminal, "inherit");

  await assert.rejects(
    claude.buildLaunch({ ...request, passthroughArgs: ["--resume", "foreign-session"] }),
    /would override Agent Replay/,
  );
  await assert.rejects(
    codex.buildLaunch({ ...request, passthroughArgs: ["-c", "hooks.Stop=[]"] }),
    /would override Agent Replay/,
  );
});

test("recovery capability reports distinguish exact checkpoints from historical fallback", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, "session.jsonl");
  await writeFile(transcript, '{"type":"user","message":{"role":"user","content":"hello"}}\n');

  const codex = new CodexAdapter();
  const codexPlan = await codex.planRecovery(moment, {
    adapterId: "codex",
    nativeSessionId: "thread-1",
    cursor: { transcriptPath: transcript, lineCount: 1, turnId: "turn-1" },
    capturedAt: 1,
  });
  assert.equal(codexPlan.kind, "native");

  const claude = new ClaudeAdapter();
  const claudeCheckpoint = {
    adapterId: "claude",
    nativeSessionId: "session-1",
    cursor: { transcriptPath: transcript, lineCount: 1 },
    capturedAt: 1,
  };
  assert.equal((await claude.planRecovery(moment, claudeCheckpoint)).kind, "native");
  await writeFile(transcript, '{"type":"user"}\n{"type":"assistant"}\n');
  assert.equal((await claude.planRecovery(moment, claudeCheckpoint)).kind, "workspace-only");

  const pi = new PiAdapter();
  assert.equal((await pi.planRecovery(moment, {
    adapterId: "pi",
    nativeSessionId: "session-2",
    cursor: { transcriptPath: transcript, lineCount: 2, entryId: "entry-2" },
    capturedAt: 1,
  })).kind, "native");
});

test("Codex transcript capture advances a cursor and exit capture preserves it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-transcript-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, "codex.jsonl");
  await writeFile(
    transcript,
    [
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "question" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] } }),
    ].join("\n") + "\n",
  );
  const adapter = new CodexAdapter();
  const first = await adapter.ingestCaptureEvent({ transcript_path: transcript, session_id: "thread", turn_id: "turn" }, null);
  assert.deepEqual(first.events, [
    { type: "user.message", text: "question" },
    { type: "assistant.message", text: "answer" },
  ]);
  assert.equal(first.checkpoint.cursor.byteOffset, (await readFile(transcript)).byteLength);
  await writeFile(
    transcript,
    `${await readFile(transcript, "utf8")}${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "follow-up" }] } })}\n`,
  );
  const incremental = await adapter.ingestCaptureEvent(
    { transcript_path: transcript, session_id: "thread", turn_id: "turn-2" },
    first.checkpoint,
  );
  assert.deepEqual(incremental.events, [{ type: "assistant.message", text: "follow-up" }]);
  assert.equal(incremental.checkpoint.cursor.lineCount, 3);
  const exit = await adapter.ingestCaptureEvent({ hook_event_name: "exit" }, incremental.checkpoint);
  assert.deepEqual(exit.events, []);
  assert.deepEqual(exit.checkpoint, incremental.checkpoint);
});

test("Codex app-server fixture correlates dynamic JSON-RPC ids and ignores notifications", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-codex-rpc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "codex-fixture.sh");
  await writeFile(executable, `#!/bin/sh
case "$*" in
  *--version*) echo "codex-fixture 1" ;;
  *--help*) echo "app-server fixture" ;;
  *)
    IFS= read -r initialize
    initialize_id=$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).id))' "$initialize")
    echo '{"method":"server/ready","params":{"before":true}}'
    printf '{"id":%s,"result":{"serverInfo":{"version":"fixture"}}}\n' "$initialize_id"
    IFS= read -r initialized
    IFS= read -r request
    request_id=$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).id))' "$request")
    request_cwd=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).params.cwd)' "$request")
    echo '{"method":"thread/status","params":{"id":"notice"}}'
    printf '{"id":%s,"result":{"data":[{"id":"thread-1","cwd":"%s","name":"Fixture","updatedAt":10}]}}\n' "$request_id" "$request_cwd"
    ;;
esac
`);
  await chmod(executable, 0o755);
  const previous = process.env.AGENT_REPLAY_CODEX_BIN;
  t.after(() => setOrDelete("AGENT_REPLAY_CODEX_BIN", previous));
  process.env.AGENT_REPLAY_CODEX_BIN = executable;

  const adapter = new CodexAdapter();
  const probe = await adapter.probe();
  assert.equal(probe.executable, executable);
  assert.equal(probe.ready, true);
  const sessions = await adapter.sessions.discover({ cwd: root, limit: 10 });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].nativeSessionId, "thread-1");
});

test("Claude help fixture detects the safe fork contract", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-claude-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "claude-fixture.sh");
  await writeFile(executable, `#!/bin/sh
case "$*" in
  *--version*) echo "claude-fixture 1" ;;
  *--help*) echo "--fork-session --plugin-dir" ;;
esac
`);
  await chmod(executable, 0o755);
  const previous = process.env.AGENT_REPLAY_CLAUDE_BIN;
  t.after(() => setOrDelete("AGENT_REPLAY_CLAUDE_BIN", previous));
  process.env.AGENT_REPLAY_CLAUDE_BIN = executable;
  const adapter = new ClaudeAdapter();
  const probe = await adapter.probe();
  assert.equal(probe.executable, executable);
  assert.ok(
    probe.diagnostics.some((item) => item.code === "tip_fork_ready" && item.level === "ok"),
    JSON.stringify(probe.diagnostics),
  );
});

test("transcript capture retains an incomplete tail until its newline arrives", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-transcript-tail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, "codex.jsonl");
  const complete = JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "complete" }] },
  });
  const partial = JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "deferred" }] },
  });
  const splitAt = Math.floor(partial.length / 2);
  await writeFile(transcript, `${complete}\n${partial.slice(0, splitAt)}`);

  const adapter = new CodexAdapter();
  const first = await adapter.ingestCaptureEvent({ transcript_path: transcript }, null);
  assert.deepEqual(first.events, [{ type: "user.message", text: "complete" }]);
  assert.equal(first.checkpoint.cursor.byteOffset, Buffer.byteLength(`${complete}\n`));
  assert.equal(first.checkpoint.cursor.lineCount, 1);

  await writeFile(transcript, `${complete}\n${partial}\n`);
  const second = await adapter.ingestCaptureEvent({ transcript_path: transcript }, first.checkpoint);
  assert.deepEqual(second.events, [{ type: "assistant.message", text: "deferred" }]);
  assert.equal(second.checkpoint.cursor.lineCount, 2);
  const third = await adapter.ingestCaptureEvent({ transcript_path: transcript }, second.checkpoint);
  assert.deepEqual(third.events, []);
});

test("native adoption drops inherited transcript events and captures only the new continuation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-adoption-delta-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source.jsonl");
  const fork = join(root, "fork.jsonl");
  const message = (role, text) => JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  });
  await writeFile(source, `${message("user", "old question")}\n${message("assistant", "old answer")}\n`);
  await writeFile(
    fork,
    [
      message("user", "old question"),
      message("assistant", "old answer"),
      message("user", "new question"),
      message("assistant", "new answer"),
    ].join("\n") + "\n",
  );
  const adapter = new CodexAdapter();
  const captured = await adapter.ingestCaptureEvent(
    { transcript_path: fork, session_id: "forked-thread", turn_id: "new-turn" },
    {
      adapterId: "codex",
      nativeSessionId: "source-thread",
      cursor: { transcriptPath: source, lineCount: 2, turnId: "old-turn", adoptionBoundary: true },
      capturedAt: 1,
    },
  );
  assert.deepEqual(captured.events, [
    { type: "user.message", text: "new question" },
    { type: "assistant.message", text: "new answer" },
  ]);
  assert.equal(captured.checkpoint.cursor.adoptionBoundary, undefined);
  assert.equal(captured.checkpoint.cursor.lineCount, 4);
});

test("Pi native branching rewrites the session cwd to the isolated workspace", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-pi-sdk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dist = join(root, "dist");
  await mkdir(dist);
  await writeFile(join(root, "package.json"), '{"type":"module"}\n');
  const executable = join(dist, "cli.js");
  await writeFile(executable, '#!/usr/bin/env node\nconsole.log("test-pi")\n');
  await chmod(executable, 0o755);
  const branchPath = join(root, "branched.jsonl");
  await writeFile(
    join(dist, "index.js"),
    `import { writeFileSync } from "node:fs";
export const SessionManager = {
  open(_path, _sessionDir, cwdOverride) {
    return {
      createBranchedSession(entryId) {
        writeFileSync(${JSON.stringify(branchPath)}, JSON.stringify({ type: "session", cwd: cwdOverride, entryId }) + "\\n");
        return ${JSON.stringify(branchPath)};
      }
    };
  }
};
`,
  );
  const previous = process.env.AGENT_REPLAY_PI_BIN;
  t.after(() => setOrDelete("AGENT_REPLAY_PI_BIN", previous));
  process.env.AGENT_REPLAY_PI_BIN = executable;
  const adapter = new PiAdapter();
  await adapter.probe();
  const native = await adapter.planRecovery(moment, {
    adapterId: "pi",
    nativeSessionId: "old-session",
    cursor: { transcriptPath: join(root, "old.jsonl"), lineCount: 3, entryId: "entry-3" },
    capturedAt: 1,
  });
  const managedWorkspace = join(root, "managed-workspace");
  const prepared = await adapter.prepareNativeRecovery(native, managedWorkspace);
  assert.equal(prepared.kind, "native");
  assert.equal(prepared.checkpoint.cursor.transcriptPath, branchPath);
  assert.equal(prepared.checkpoint.cursor.lineCount, 1);
  assert.deepEqual(JSON.parse(await readFile(branchPath, "utf8")), {
    type: "session",
    cwd: managedWorkspace,
    entryId: "entry-3",
  });
});

function setOrDelete(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
