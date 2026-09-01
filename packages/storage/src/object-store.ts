import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ObjectRef } from "@agent-replay/core";
import { AgentReplayError } from "@agent-replay/core";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const child = source[key];
      if (child !== undefined) result[key] = canonicalize(child);
    }
    return result;
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export class ObjectStore {
  constructor(readonly root: string) {}

  private pathFor(ref: ObjectRef): string {
    if (!/^sha256:[0-9a-f]{64}$/.test(ref)) {
      throw new AgentReplayError("invalid_object_ref", `Invalid content object reference: ${ref}`);
    }
    const hash = ref.slice("sha256:".length);
    return join(this.root, "sha256", hash.slice(0, 2), hash.slice(2));
  }

  async putBytes(bytes: Uint8Array): Promise<ObjectRef> {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const ref = `sha256:${hash}` as ObjectRef;
    const destination = this.pathFor(ref);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, destination).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await syncDirectory(dirname(destination));
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    return ref;
  }

  async putFileRange(
    sourcePath: string,
    startOffset: number,
    endOffset: number,
    expectedFileIdentity?: string,
    expectedContentSha256?: string,
  ): Promise<ObjectRef> {
    if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) || startOffset < 0 || endOffset < startOffset) {
      throw new AgentReplayError("invalid_object_range", `Invalid object range ${startOffset}:${endOffset}.`);
    }
    const temporaryDirectory = join(this.root, "sha256");
    await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
    const temporary = join(temporaryDirectory, `range.${process.pid}.${randomUUID()}.tmp`);
    const source = await open(sourcePath, "r");
    try {
      const metadata = await source.stat();
      const actualIdentity = `${metadata.dev}:${metadata.ino}`;
      if (expectedFileIdentity && actualIdentity !== expectedFileIdentity) {
        throw new AgentReplayError(
          "transcript_replaced_during_archive",
          `Transcript ${sourcePath} was replaced before its raw records could be archived.`,
        );
      }
      if (metadata.size < endOffset) {
        throw new AgentReplayError(
          "transcript_truncated_during_archive",
          `Transcript ${sourcePath} was truncated before its raw records could be archived.`,
        );
      }
      const destinationFile = await open(temporary, "wx", 0o600);
      const hash = createHash("sha256");
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let position = startOffset;
        while (position < endOffset) {
          const requested = Math.min(buffer.length, endOffset - position);
          const { bytesRead } = await source.read(buffer, 0, requested, position);
          if (bytesRead === 0) {
            throw new AgentReplayError(
              "transcript_truncated_during_archive",
              `Transcript ${sourcePath} changed while its raw records were being archived.`,
            );
          }
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          await destinationFile.write(chunk);
          position += bytesRead;
        }
        await destinationFile.sync();
      } finally {
        await destinationFile.close();
      }
      const ref = `sha256:${hash.digest("hex")}` as ObjectRef;
      if (expectedContentSha256 && ref !== `sha256:${expectedContentSha256}`) {
        throw new AgentReplayError(
          "transcript_changed_during_archive",
          `Transcript ${sourcePath} changed before its raw records could be archived.`,
        );
      }
      const destination = this.pathFor(ref);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await rename(temporary, destination).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await syncDirectory(dirname(destination));
      return ref;
    } finally {
      await source.close();
      await unlink(temporary).catch(() => undefined);
    }
  }

  async putJson(value: unknown): Promise<ObjectRef> {
    return this.putBytes(Buffer.from(stableJson(value), "utf8"));
  }

  async getBytes(ref: ObjectRef): Promise<Buffer> {
    const bytes = await readFile(this.pathFor(ref));
    const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (actual !== ref) {
      throw new AgentReplayError(
        "object_hash_mismatch",
        `Object ${ref} failed its content hash verification.`,
      );
    }
    return bytes;
  }

  async getJson<T>(ref: ObjectRef): Promise<T> {
    return JSON.parse((await this.getBytes(ref)).toString("utf8")) as T;
  }

  path(ref: ObjectRef): string {
    return this.pathFor(ref);
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP") throw error;
  } finally {
    await directory.close();
  }
}
