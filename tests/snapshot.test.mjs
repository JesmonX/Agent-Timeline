import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { ObjectStore, SnapshotEngine } from "../packages/storage/dist/index.js";

const exec = promisify(execFile);
const git = (cwd, args) => exec("git", args, { cwd, encoding: "utf8" });

test("Git snapshots restore bytes, untracked policy, and the ordinary index", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await git(source, ["init"]);
  await git(source, ["config", "user.name", "Agent Replay Test"]);
  await git(source, ["config", "user.email", "test@example.invalid"]);
  await writeFile(join(source, ".gitignore"), "ignored.env\n");
  await writeFile(join(source, "tracked.txt"), "committed\n");
  await git(source, ["add", ".gitignore", "tracked.txt"]);
  await git(source, ["commit", "-m", "base"]);

  await writeFile(join(source, "tracked.txt"), "staged\n");
  await git(source, ["add", "tracked.txt"]);
  await writeFile(join(source, "tracked.txt"), "working\n");
  await writeFile(join(source, "new.txt"), "untracked\n");
  await writeFile(join(source, "ignored.env"), "secret\n");
  const before = (await git(source, ["status", "--porcelain=v1"])).stdout;
  const sourceRefsBefore = (await git(source, ["for-each-ref", "--format=%(refname) %(objectname)"])).stdout;
  const sourceWorktreesBefore = (await git(source, ["worktree", "list", "--porcelain"])).stdout;

  const objects = new ObjectStore(join(root, "objects"));
  const engine = new SnapshotEngine(objects);
  const project = {
    id: "prj_git",
    rootPath: source,
    sourceKind: "git",
    snapshotRepoPath: join(root, "snapshots", "prj_git.git"),
    createdAt: Date.now(),
  };
  const first = await engine.capture(project, source, "mom_first", null);
  assert.equal((await git(source, ["status", "--porcelain=v1"])).stdout, before);

  const restored = join(root, "restored");
  await engine.restore(project, first, restored);
  assert.equal((await git(source, ["for-each-ref", "--format=%(refname) %(objectname)"])).stdout, sourceRefsBefore);
  assert.equal((await git(source, ["worktree", "list", "--porcelain"])).stdout, sourceWorktreesBefore);
  assert.equal(await readFile(join(restored, "tracked.txt"), "utf8"), "working\n");
  assert.equal(await readFile(join(restored, "new.txt"), "utf8"), "untracked\n");
  await assert.rejects(lstat(join(restored, "ignored.env")), { code: "ENOENT" });
  assert.equal((await git(restored, ["show", ":tracked.txt"])).stdout, "staged\n");
  assert.match((await git(restored, ["diff", "--name-only"])).stdout, /tracked\.txt/);
  assert.match((await git(restored, ["diff", "--cached", "--name-only"])).stdout, /tracked\.txt/);

  await writeFile(join(source, "tracked.txt"), "later future\n");
  const second = await engine.capture(project, source, "mom_second", first);
  assert.notEqual(second.manifestRef, first.manifestRef);
  const replay = join(root, "replay-first");
  await engine.restore(project, first, replay);
  assert.equal(await readFile(join(replay, "tracked.txt"), "utf8"), "working\n");
  await engine.removeWorkspace(project, restored);
  await engine.removeWorkspace(project, replay);
});

test("directory snapshots honor .gitignore and restore into a new directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-directory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, ".gitignore"), "cache/\n");
  await writeFile(join(source, "keep.txt"), "keep\n");
  await mkdir(join(source, "cache"));
  await writeFile(join(source, "cache", "ignored.txt"), "ignored\n");
  const objects = new ObjectStore(join(root, "objects"));
  const engine = new SnapshotEngine(objects);
  const project = { id: "prj_dir", rootPath: source, sourceKind: "directory", snapshotRepoPath: join(root, "snapshots.git"), createdAt: 1 };
  const snapshot = await engine.capture(project, source, "mom_dir", null);
  const destination = join(root, "restored");
  await engine.restore(project, snapshot, destination);
  assert.equal(await readFile(join(destination, "keep.txt"), "utf8"), "keep\n");
  await assert.rejects(lstat(join(destination, "cache", "ignored.txt")), { code: "ENOENT" });

  await mkdir(join(source, "cache", "private"));
  await writeFile(join(source, "cache", "private", "excluded.txt"), "excluded\n");
  const allowlisted = await engine.capture(
    project,
    source,
    "mom_allowlisted",
    snapshot,
    { includeIgnored: ["cache/**"], exclude: ["cache/private/**"] },
  );
  const allowlistedDestination = join(root, "allowlisted");
  await engine.restore(project, allowlisted, allowlistedDestination);
  assert.equal(await readFile(join(allowlistedDestination, "cache", "ignored.txt"), "utf8"), "ignored\n");
  await assert.rejects(lstat(join(allowlistedDestination, "cache", "private", "excluded.txt")), { code: "ENOENT" });
});

test("snapshot-owned Git objects survive deletion of the source commit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-retained-head-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await git(source, ["init"]);
  await git(source, ["config", "user.name", "Agent Replay Test"]);
  await git(source, ["config", "user.email", "test@example.invalid"]);
  await writeFile(join(source, "state.txt"), "base\n");
  await git(source, ["add", "state.txt"]);
  await git(source, ["commit", "-m", "base"]);
  const base = (await git(source, ["rev-parse", "HEAD"])).stdout.trim();
  await writeFile(join(source, "state.txt"), "ephemeral commit\n");
  await git(source, ["commit", "-am", "ephemeral"]);
  const ephemeral = (await git(source, ["rev-parse", "HEAD"])).stdout.trim();

  const engine = new SnapshotEngine(new ObjectStore(join(root, "objects")));
  const project = { id: "prj_retained", rootPath: source, sourceKind: "git", snapshotRepoPath: join(root, "snapshots.git"), createdAt: 1 };
  const snapshot = await engine.capture(project, source, "mom_ephemeral", null);
  await git(source, ["reset", "--hard", base]);
  await git(source, ["reflog", "expire", "--expire=now", "--all"]);
  await git(source, ["gc", "--prune=now"]);
  await assert.rejects(git(source, ["cat-file", "-e", `${ephemeral}^{commit}`]));

  const destination = join(root, "restored");
  await engine.restore(project, snapshot, destination);
  assert.equal(await readFile(join(destination, "state.txt"), "utf8"), "ephemeral commit\n");
  assert.equal((await git(destination, ["rev-parse", "HEAD"])).stdout.trim(), ephemeral);
  await engine.removeWorkspace(project, destination);
});
