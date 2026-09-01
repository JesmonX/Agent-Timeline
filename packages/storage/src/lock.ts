import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const HEARTBEAT_MS = 5_000;
const STALE_AFTER_MS = 2 * 60_000;
const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

interface LockOwner {
  token: string;
  pid: number;
  host: string;
  createdAt: number;
  heartbeatAt: number;
}

export async function withDirectoryLock<T>(
  path: string,
  work: () => Promise<T>,
  timeoutMs = 5 * 60_000,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const owner: LockOwner = {
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    createdAt: Date.now(),
    heartbeatAt: Date.now(),
  };
  const started = Date.now();
  while (true) {
    try {
      await mkdir(path);
      await writeOwner(path, owner);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      const current = await readOwner(path);
      const stale = current
        ? isOwnerStale(current)
        : await stat(path)
            .then((value) => Date.now() - value.mtimeMs > STALE_AFTER_MS)
            .catch(() => false);
      if (stale) {
        const quarantine = `${path}.stale.${owner.token}`;
        try {
          await rename(path, quarantine);
          await rm(quarantine, { recursive: true, force: true });
        } catch (takeoverError) {
          const takeoverCode = (takeoverError as NodeJS.ErrnoException).code;
          if (takeoverCode !== "ENOENT" && takeoverCode !== "EEXIST") throw takeoverError;
        }
        continue;
      }
      if (Date.now() - started >= timeoutMs) {
        const detail = current
          ? `owner pid=${current.pid} host=${current.host} heartbeat=${new Date(current.heartbeatAt).toISOString()}`
          : "owner metadata unavailable";
        throw new Error(`Timed out waiting for lock ${path} (${detail})`);
      }
      await delay(50);
    }
  }
  const heartbeat = setInterval(() => {
    owner.heartbeatAt = Date.now();
    void refreshOwner(path, owner).catch(() => undefined);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    await releaseOwnedLock(path, owner.token);
  }
}

async function writeOwner(path: string, owner: LockOwner): Promise<void> {
  await writeFile(`${path}/owner.json`, JSON.stringify(owner), { mode: 0o600 });
}

async function refreshOwner(path: string, owner: LockOwner): Promise<void> {
  const current = await readOwner(path);
  if (current?.token !== owner.token) return;
  const temporary = `${path}/owner.${owner.token}.tmp`;
  await writeFile(temporary, JSON.stringify(owner), { mode: 0o600 });
  await rename(temporary, `${path}/owner.json`).catch(() => undefined);
  await rm(temporary, { force: true }).catch(() => undefined);
}

async function releaseOwnedLock(path: string, token: string): Promise<void> {
  const current = await readOwner(path);
  if (current?.token !== token) return;
  const released = `${path}.released.${token}`;
  try {
    await rename(path, released);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  await rm(released, { recursive: true, force: true });
}

async function readOwner(path: string): Promise<LockOwner | null> {
  return readFile(`${path}/owner.json`, "utf8")
    .then((text) => JSON.parse(text) as LockOwner)
    .catch(() => null);
}

function isOwnerStale(owner: LockOwner): boolean {
  if (owner.host === hostname()) return !processAlive(owner.pid);
  return Date.now() - owner.heartbeatAt > STALE_AFTER_MS;
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
