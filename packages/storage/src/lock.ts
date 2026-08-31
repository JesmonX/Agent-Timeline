import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export async function withDirectoryLock<T>(
  path: string,
  work: () => Promise<T>,
  timeoutMs = 30_000,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const started = Date.now();
  while (true) {
    try {
      await mkdir(path);
      await writeFile(
        `${path}/owner.json`,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        { mode: 0o600 },
      );
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      const owner = await readFile(`${path}/owner.json`, "utf8")
        .then((text) => JSON.parse(text) as { pid: number; createdAt: number })
        .catch(() => null);
      const stale = owner
        ? !processAlive(owner.pid)
        : await stat(path)
            .then((value) => Date.now() - value.mtimeMs > 30_000)
            .catch(() => false);
      if (stale) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for lock ${path}`);
      await delay(50);
    }
  }
  try {
    return await work();
  } finally {
    await rm(path, { recursive: true, force: true });
  }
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
