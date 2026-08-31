import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { StateLayout } from "@agent-replay/storage";

interface ExecutionLease {
  pid: number;
  executionId: string;
  createdAt: number;
}

export type ExecutionLeaseStatus = "alive" | "stale" | "missing";

export function executionLeasePath(layout: StateLayout, executionId: string): string {
  return join(layout.locks, "executions", `${executionId}.json`);
}

export async function writeExecutionLease(
  layout: StateLayout,
  executionId: string,
): Promise<void> {
  const path = executionLeasePath(layout, executionId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(
    path,
    JSON.stringify({ pid: process.pid, executionId, createdAt: Date.now() } satisfies ExecutionLease),
    { mode: 0o600, flag: "wx" },
  );
}

export async function removeExecutionLease(
  layout: StateLayout,
  executionId: string,
): Promise<void> {
  await rm(executionLeasePath(layout, executionId), { force: true });
}

export async function executionLeaseStatus(
  layout: StateLayout,
  executionId: string,
): Promise<ExecutionLeaseStatus> {
  const lease = await readFile(executionLeasePath(layout, executionId), "utf8")
    .then((value) => JSON.parse(value) as ExecutionLease)
    .catch(() => null);
  if (!lease || lease.executionId !== executionId || !Number.isSafeInteger(lease.pid)) {
    return "missing";
  }
  try {
    process.kill(lease.pid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "stale" : "alive";
  }
}
