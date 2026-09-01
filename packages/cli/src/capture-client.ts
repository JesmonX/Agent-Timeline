#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { optionString, parseArgs } from "./args.js";

const MAX_STDIN_BYTES = 16 * 1024 * 1024;

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const executionId = optionString(parsed, "execution");
  const adapterId = optionString(parsed, "adapter");
  const endpoint = process.env.AGENT_REPLAY_CAPTURE_ENDPOINT;
  const token = process.env.AGENT_REPLAY_CAPTURE_TOKEN;
  if (!executionId || !adapterId || !endpoint || !token) throw new Error("Capture IPC environment is incomplete.");
  const raw = await readStdin();
  let payload: unknown = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) as unknown : {};
  } catch {
    payload = { raw };
  }
  const response = await request(endpoint, { token, executionId, adapterId, payload });
  if (!response.ok) throw new Error(`${response.code ?? "capture_failed"}: ${response.message ?? "Capture failed."}`);
  process.stdout.write(JSON.stringify({ continue: true, ...(response.momentId ? { momentId: response.momentId } : {}) }));
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    let bytes = 0;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_STDIN_BYTES) reject(new Error("Capture payload exceeded 16 MiB."));
      else value += chunk;
    });
    process.stdin.on("end", () => resolve(value));
    process.stdin.on("error", reject);
  });
}

function request(endpoint: string, value: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    if (url.protocol !== "tcp:" || !url.port) {
      reject(new Error(`Unsupported capture IPC endpoint: ${endpoint}`));
      return;
    }
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    let response = "";
    socket.setEncoding("utf8");
    socket.setTimeout(15 * 60_000, () => socket.destroy(new Error("Capture IPC timed out.")));
    socket.on("connect", () => socket.write(`${JSON.stringify(value)}\n`));
    socket.on("data", (chunk: string) => {
      response += chunk;
      const newline = response.indexOf("\n");
      if (newline < 0) return;
      socket.end();
      try {
        resolve(JSON.parse(response.slice(0, newline)) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", reject);
  });
}

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const log = process.env.AGENT_REPLAY_CAPTURE_LOG;
  if (log) await appendFile(log, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 }).catch(() => undefined);
  process.stdout.write(JSON.stringify({ continue: true }));
  process.exitCode = 0;
});
