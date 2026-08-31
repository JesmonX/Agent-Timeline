import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ObjectRef } from "@agent-replay/core";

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
      await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
      await rename(temporary, destination).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    return ref;
  }

  async putJson(value: unknown): Promise<ObjectRef> {
    return this.putBytes(Buffer.from(stableJson(value), "utf8"));
  }

  async getBytes(ref: ObjectRef): Promise<Buffer> {
    return readFile(this.pathFor(ref));
  }

  async getJson<T>(ref: ObjectRef): Promise<T> {
    return JSON.parse((await this.getBytes(ref)).toString("utf8")) as T;
  }

  path(ref: ObjectRef): string {
    return this.pathFor(ref);
  }
}
