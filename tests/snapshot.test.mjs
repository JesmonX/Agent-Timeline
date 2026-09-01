import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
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
  await writeFile(join(source, "remove.txt"), "remove me\n");
  await writeFile(join(source, "rename-old.txt"), "renamed\n");
  await writeFile(join(source, "tool.sh"), "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") {
    await chmod(join(source, "tool.sh"), 0o755);
    await symlink("keep.txt", join(source, "keep-link"));
  }
  await mkdir(join(source, "cache"));
  await writeFile(join(source, "cache", "ignored.txt"), "ignored\n");
  await mkdir(join(source, "feature", "generated"), { recursive: true });
  await writeFile(join(source, "feature", ".gitignore"), "generated/*.tmp\n!generated/keep.tmp\n");
  await writeFile(join(source, "feature", "generated", "drop.tmp"), "drop\n");
  await writeFile(join(source, "feature", "generated", "keep.tmp"), "keep nested\n");
  const objects = new ObjectStore(join(root, "objects"));
  const engine = new SnapshotEngine(objects);
  const project = { id: "prj_dir", rootPath: source, sourceKind: "directory", snapshotRepoPath: join(root, "snapshots.git"), createdAt: 1 };
  const snapshot = await engine.capture(project, source, "mom_dir", null);
  const firstManifest = await engine.readManifest(snapshot);
  assert.equal(firstManifest.version, 2);
  assert.equal(firstManifest.sourceState.kind, "directory");
  await assert.rejects(lstat(join(source, ".git")), { code: "ENOENT" });
  const destination = join(root, "restored");
  await engine.restore(project, snapshot, destination);
  assert.equal(await readFile(join(destination, "keep.txt"), "utf8"), "keep\n");
  await assert.rejects(lstat(join(destination, "cache", "ignored.txt")), { code: "ENOENT" });
  await assert.rejects(lstat(join(destination, "feature", "generated", "drop.tmp")), { code: "ENOENT" });
  assert.equal(await readFile(join(destination, "feature", "generated", "keep.tmp"), "utf8"), "keep nested\n");
  await assert.rejects(lstat(join(destination, ".git")), { code: "ENOENT" });
  if (process.platform !== "win32") {
    assert.notEqual((await lstat(join(destination, "tool.sh"))).mode & 0o111, 0);
    assert.equal(await readlink(join(destination, "keep-link")), "keep.txt");
  }

  await writeFile(join(source, "keep.txt"), "changed\n");
  await rm(join(source, "remove.txt"));
  await rename(join(source, "rename-old.txt"), join(source, "rename-new.txt"));
  const changed = await engine.capture(project, source, "mom_changed", snapshot);
  const changedManifest = await engine.readManifest(changed);
  const firstIgnore = firstManifest.entries.find((entry) => entry.path === ".gitignore");
  const changedIgnore = changedManifest.entries.find((entry) => entry.path === ".gitignore");
  assert.equal(changedIgnore?.blobOid, firstIgnore?.blobOid);
  const changedDestination = join(root, "changed");
  await engine.restore(project, changed, changedDestination);
  assert.equal(await readFile(join(changedDestination, "keep.txt"), "utf8"), "changed\n");
  assert.equal(await readFile(join(changedDestination, "rename-new.txt"), "utf8"), "renamed\n");
  await assert.rejects(lstat(join(changedDestination, "remove.txt")), { code: "ENOENT" });
  await assert.rejects(lstat(join(changedDestination, "rename-old.txt")), { code: "ENOENT" });

  await mkdir(join(source, "cache", "private"));
  await writeFile(join(source, "cache", "private", "excluded.txt"), "excluded\n");
  const allowlisted = await engine.capture(
    project,
    source,
    "mom_allowlisted",
    changed,
    { includeIgnored: ["cache/**"], exclude: ["cache/private/**"] },
  );
  const allowlistedDestination = join(root, "allowlisted");
  await engine.restore(project, allowlisted, allowlistedDestination);
  assert.equal(await readFile(join(allowlistedDestination, "cache", "ignored.txt"), "utf8"), "ignored\n");
  await assert.rejects(lstat(join(allowlistedDestination, "cache", "private", "excluded.txt")), { code: "ENOENT" });
});

test("directory snapshots fall back safely for nested Git metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-directory-nested-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const nested = join(source, "nested");
  await mkdir(nested, { recursive: true });
  await git(nested, ["init"]);
  await writeFile(join(nested, "work.txt"), "nested work\n");
  await writeFile(join(nested, ".git", "info", "exclude"), "local.tmp\n");
  await writeFile(join(nested, "local.tmp"), "nested ignored\n");
  const engine = new SnapshotEngine(new ObjectStore(join(root, "objects")));
  const project = { id: "prj_nested", rootPath: source, sourceKind: "directory", snapshotRepoPath: join(root, "snapshots.git"), createdAt: 1 };

  const snapshot = await engine.capture(project, source, "mom_nested", null);
  assert.equal((await engine.readManifest(snapshot)).version, 1);
  const destination = join(root, "restored");
  await engine.restore(project, snapshot, destination);
  assert.equal(await readFile(join(destination, "nested", "work.txt"), "utf8"), "nested work\n");
  await assert.rejects(lstat(join(destination, "nested", "local.tmp")), { code: "ENOENT" });
  await assert.rejects(lstat(join(destination, ".git")), { code: "ENOENT" });
  await assert.rejects(lstat(join(destination, "nested", ".git")), { code: "ENOENT" });
});

test("directory snapshots reject special filesystem nodes", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agr-directory-special-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await exec("mkfifo", [join(source, "events.pipe")]);
  const engine = new SnapshotEngine(new ObjectStore(join(root, "objects")));
  const project = { id: "prj_special", rootPath: source, sourceKind: "directory", snapshotRepoPath: join(root, "snapshots.git"), createdAt: 1 };
  await assert.rejects(engine.capture(project, source, "mom_special", null), /non-file workspace entry/);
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
