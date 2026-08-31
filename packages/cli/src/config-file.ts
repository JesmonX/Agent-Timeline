import { readFile } from "node:fs/promises";
import { AgentReplayError } from "@agent-replay/core";
import type { SnapshotPolicy } from "@agent-replay/storage";
import { parse } from "smol-toml";

export interface AgentReplayConfig {
  snapshot: SnapshotPolicy;
}

export const defaultConfig: AgentReplayConfig = {
  snapshot: { includeIgnored: [], exclude: [] },
};

export async function loadConfig(path: string): Promise<AgentReplayConfig> {
  const contents = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!contents.trim()) return defaultConfig;
  let parsed: Record<string, unknown>;
  try {
    parsed = parse(contents) as Record<string, unknown>;
  } catch (error) {
    throw new AgentReplayError("invalid_config", `Invalid Agent Replay config ${path}.`, {
      cause: error,
    });
  }
  const rootKeys = Object.keys(parsed);
  if (rootKeys.some((key) => key !== "snapshot")) {
    invalid(path, `unsupported root key ${rootKeys.find((key) => key !== "snapshot")}`);
  }
  const section = asRecord(parsed.snapshot);
  if (!section && parsed.snapshot !== undefined) invalid(path, "[snapshot] must be a table");
  if (!section) return defaultConfig;
  const keys = Object.keys(section);
  if (keys.some((key) => key !== "include_ignored" && key !== "exclude")) {
    invalid(
      path,
      `unsupported snapshot key ${keys.find((key) => key !== "include_ignored" && key !== "exclude")}`,
    );
  }
  const snapshot: SnapshotPolicy = { includeIgnored: [], exclude: [] };
  for (const [key, value] of Object.entries(section)) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
      invalid(path, `${key} must be an array of strings`);
    }
    if (key === "include_ignored") snapshot.includeIgnored = value as string[];
    else snapshot.exclude = value as string[];
  }
  return { snapshot };
}

function invalid(path: string, reason: string): never {
  throw new AgentReplayError(
    "invalid_config",
    `Invalid Agent Replay config ${path}: ${reason}.`,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
