import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCaptureIpcServer } from "../packages/runtime/dist/index.js";
import { ensureStateLayout, stateLayout } from "../packages/storage/dist/index.js";

test("the lightweight capture client forwards hook payloads to the manager-owned IPC server", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-capture-ipc-"));
  const layout = stateLayout(join(root, "state"));
  await ensureStateLayout(layout);
  let received = null;
  let server;
  try {
    server = await startCaptureIpcServer(layout, "exec_ipc", "fake", async (payload) => {
      received = payload;
      return { id: "mom_ipc" };
    });
  } catch (error) {
    if (error?.code === "EPERM") {
      t.skip("sandbox forbids local IPC listeners");
      return;
    }
    throw error;
  }
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });

  const result = await runClient(
    [join(process.cwd(), "dist", "capture-client.js"), "--execution", "exec_ipc", "--adapter", "fake"],
    { ...process.env, AGENT_REPLAY_CAPTURE_ENDPOINT: server.endpoint, AGENT_REPLAY_CAPTURE_TOKEN: server.token },
    JSON.stringify({ text: "captured" }),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { continue: true, momentId: "mom_ipc" });
  assert.deepEqual(received, { text: "captured" });
});

function runClient(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}
