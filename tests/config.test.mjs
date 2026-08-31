import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../packages/cli/dist/config-file.js";

test("snapshot allowlists load from the local TOML config", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "config.toml");
  await writeFile(path, "[snapshot] # standard TOML comments and single quotes are accepted\ninclude_ignored = ['.env.example', 'fixtures/**']\nexclude = ['dist/**']\n");
  assert.deepEqual(await loadConfig(path), {
    snapshot: { includeIgnored: [".env.example", "fixtures/**"], exclude: ["dist/**"] },
  });
});

test("unknown config keys fail closed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-config-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "config.toml");
  await writeFile(path, "[snapshot]\ninclude_everything = true\n");
  await assert.rejects(loadConfig(path), /unsupported snapshot key/);
});
