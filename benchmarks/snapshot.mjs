import { performance } from "node:perf_hooks";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ObjectStore, SnapshotEngine } from "../packages/storage/dist/index.js";

const exec = promisify(execFile);
const sourceKind = process.argv.slice(2).find((value) => value === "git" || value === "directory") ?? "git";
const numericArguments = process.argv.slice(2).filter((value) => /^\d+$/.test(value));
const fileCount = Number(numericArguments[0] ?? 50_000);
const rounds = Number(numericArguments[1] ?? 5);
const root = await mkdtemp(join(tmpdir(), "agr-benchmark-"));
const source = join(root, "source");
await mkdir(source);
try {
  if (sourceKind === "git") {
    await exec("git", ["init"], { cwd: source });
    await exec("git", ["config", "user.name", "Agent Replay Benchmark"], { cwd: source });
    await exec("git", ["config", "user.email", "benchmark@example.invalid"], { cwd: source });
  }
  for (let start = 0; start < fileCount; start += 256) {
    await Promise.all(
      Array.from({ length: Math.min(256, fileCount - start) }, (_, offset) => {
        const index = start + offset;
        return writeFile(join(source, `file-${String(index).padStart(6, "0")}.txt`), `value ${index}\n`);
      }),
    );
  }
  if (sourceKind === "git") {
    await exec("git", ["add", "."], { cwd: source, maxBuffer: 128 * 1024 * 1024 });
    await exec("git", ["commit", "-m", "benchmark base"], { cwd: source, maxBuffer: 128 * 1024 * 1024 });
  }
  const engine = new SnapshotEngine(new ObjectStore(join(root, "objects")));
  const project = {
    id: `prj_benchmark_${sourceKind}`,
    rootPath: source,
    sourceKind,
    snapshotRepoPath: join(root, "snapshots.git"),
    createdAt: Date.now(),
  };
  let snapshot = await engine.capture(project, source, "mom_initial", null);
  const samples = [];
  for (let round = 0; round < rounds; round += 1) {
    const workspace = join(root, "workspaces", `execution-${round}`);
    await engine.restore(project, snapshot, workspace);
    await writeFile(join(workspace, "file-000000.txt"), `changed ${round}\n`);
    const started = performance.now();
    snapshot = await engine.capture(project, workspace, `mom_${round}`, snapshot);
    samples.push(performance.now() - started);
    await engine.removeWorkspace(project, workspace);
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  console.log(JSON.stringify({
    scenario: "new-execution-first-capture",
    sourceKind,
    fileCount,
    rounds,
    samplesMs: samples,
    p95Ms: p95,
  }, null, 2));
  if (p95 > 5_000) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
