import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { SqliteStateRepository } from "../packages/storage/dist/index.js";

test("v3 databases are backed up and migrated to indexed Moment short ids", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-migration-"));
  const path = join(root, "state.db");
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
    INSERT INTO schema_migrations VALUES (1, 1), (2, 2), (3, 3);
    CREATE TABLE projects(id TEXT PRIMARY KEY);
    CREATE TABLE moments(
      id TEXT PRIMARY KEY,
      timeline_id TEXT NOT NULL,
      parent_id TEXT,
      execution_id TEXT NOT NULL,
      snapshot_ref TEXT NOT NULL,
      conversation_ref TEXT NOT NULL,
      native_checkpoint_ref TEXT,
      trigger TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TRIGGER moments_are_immutable_update
    BEFORE UPDATE ON moments
    BEGIN
      SELECT RAISE(ABORT, 'moments are immutable');
    END;
    CREATE TRIGGER moments_are_immutable_delete
    BEFORE DELETE ON moments
    BEGIN
      SELECT RAISE(ABORT, 'moments are immutable');
    END;
    CREATE TABLE capture_attempts(
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      error_code TEXT,
      error_message TEXT
    );
  `);
  legacy.prepare(
    `INSERT INTO moments(
      id, timeline_id, parent_id, execution_id, snapshot_ref, conversation_ref,
      native_checkpoint_ref, trigger, created_at
    ) VALUES (?, ?, NULL, ?, ?, ?, NULL, 'root', 1)`,
  ).run(
    "mom_abc123",
    "tl_legacy",
    "exec_legacy",
    JSON.stringify({
      commitOid: "a".repeat(40),
      treeOid: "b".repeat(40),
      manifestRef: `sha256:${"c".repeat(64)}`,
      sourceState: { kind: "directory" },
    }),
    JSON.stringify({ manifestRef: null, eventCount: 0 }),
  );
  legacy.close();

  const repository = new SqliteStateRepository(path);
  t.after(async () => { await repository.close(); await rm(root, { recursive: true, force: true }); });
  await repository.initialize();
  assert.equal((await repository.resolveMoment("abc", "tl_legacy")).id, "mom_abc123");
  assert.ok((await readdir(root)).some((name) => name.startsWith("state.db.backup-v3-")));

  await repository.close();
  const migrated = new Database(path, { readonly: true });
  assert.equal(migrated.prepare("SELECT short_id FROM moments WHERE id = ?").pluck().get("mom_abc123"), "abc123");
  assert.ok(migrated.prepare("PRAGMA index_list(moments)").all().some((row) => row.name === "moments_by_short_id"));
  migrated.close();

  const immutable = new Database(path);
  assert.throws(
    () => immutable.prepare("UPDATE moments SET short_id = ? WHERE id = ?").run("changed", "mom_abc123"),
    /moments are immutable/,
  );
  immutable.close();
});
