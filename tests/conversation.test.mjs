import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConversationStore, ObjectStore } from "../packages/storage/dist/index.js";

test("conversation chunks are immutable and reconstruct in parent order", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-conversation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ConversationStore(new ObjectStore(root));
  const empty = store.empty();
  const first = await store.append(empty, [{ type: "user.message", text: "one" }]);
  const second = await store.append(first, [{ type: "assistant.message", text: "two" }]);
  assert.equal(first.eventCount, 1);
  assert.equal(second.eventCount, 2);
  assert.deepEqual(await store.read(first), [{ type: "user.message", text: "one" }]);
  assert.deepEqual(await store.read(second), [
    { type: "user.message", text: "one" },
    { type: "assistant.message", text: "two" },
  ]);
});
