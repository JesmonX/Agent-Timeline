import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { conversationEventIdentity, suffixPrefixOverlap } from "../packages/core/dist/index.js";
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

test("conversation manifests retain raw transcript deltas independently of normalized events", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-conversation-raw-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, "native.jsonl");
  const bytes = Buffer.from('{"type":"reasoning","payload":"native-only"}\n');
  await writeFile(transcript, bytes);
  const metadata = await stat(transcript);
  const objects = new ObjectStore(join(root, "objects"));
  const store = new ConversationStore(objects);
  const captured = await store.append(store.empty(), [], {
    adapterId: "codex",
    transcriptPath: transcript,
    fileIdentity: `${metadata.dev}:${metadata.ino}`,
    startOffset: 0,
    endOffset: bytes.length,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
  });

  assert.equal(captured.eventCount, 0);
  assert.notEqual(captured.manifestRef, null);
  const manifest = await objects.getJson(captured.manifestRef);
  assert.equal(manifest.version, 2);
  assert.deepEqual(await objects.getBytes(manifest.rawTranscript.contentRef), bytes);
  assert.deepEqual(await store.read(captured), []);
  assert.equal((await readFile(objects.path(manifest.rawTranscript.contentRef))).length, bytes.length);
});

test("conversation overlap identity intentionally ignores adapter timestamps", () => {
  const prior = [
    { type: "user.message", text: "same", createdAt: 1 },
    { type: "assistant.message", text: "answer", createdAt: 2 },
  ];
  const captured = [
    { type: "assistant.message", text: "answer", createdAt: 999 },
    { type: "user.message", text: "new", createdAt: 1000 },
  ];
  assert.equal(
    suffixPrefixOverlap(prior.map(conversationEventIdentity), captured.map(conversationEventIdentity)),
    1,
  );
});
