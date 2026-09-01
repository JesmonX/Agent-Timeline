#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentReplayError } from "@agent-replay/core";
import { optionString, parseArgs } from "./args.js";
import {
  checkpoint,
  config,
  doctor,
  garbageCollect,
  history,
  inspectMoment,
  launch,
  listAgents,
  restart,
  sessions,
  switchMoment,
} from "./commands.js";
import { createServices, withServicesLifetime, type Services } from "./services.js";

const AGENTS = ["codex", "claude", "pi"] as const;
const entrypoint = process.argv[1]
  ? resolve(process.argv[1])
  : fileURLToPath(import.meta.url);
const captureEntrypoint = fileURLToPath(new URL("./capture-client.js", import.meta.url));

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const command = parsed.positionals[0];
  if (command === "help" || parsed.options.has("help")) {
    printHelp();
    return;
  }
  const services = await createServices();
  await withServicesLifetime(services, async () => {
    if (command === "__capture") {
      await captureHook(services, parsed);
      return;
    }
    if (!command) {
      await interactive(services, parsed);
      return;
    }
    if (AGENTS.includes(command as (typeof AGENTS)[number])) {
      await launch(services, command, parsed, entrypoint, captureEntrypoint);
      return;
    }
    switch (command) {
      case "agents": await listAgents(services, parsed); break;
      case "doctor": await doctor(services, parsed); break;
      case "sessions": await sessions(services, parsed); break;
      case "history": await history(services, parsed); break;
      case "inspect": await inspectMoment(services, parsed); break;
      case "restart": await restart(services, parsed, entrypoint, captureEntrypoint); break;
      case "switch": await switchMoment(services, parsed); break;
      case "checkpoint": await checkpoint(services, parsed); break;
      case "config": config(services, parsed); break;
      case "gc": await garbageCollect(services, parsed); break;
      default: throw new AgentReplayError("unknown_command", `Unknown command: ${command}`);
    }
  });
}

async function interactive(
  services: Services,
  parsed: ReturnType<typeof parseArgs>,
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    printHelp();
    return;
  }
  const { runTui } = await import("./tui/run.js");
  await runTui(services, entrypoint, captureEntrypoint);
}

async function captureHook(
  services: Services,
  parsed: ReturnType<typeof parseArgs>,
): Promise<void> {
  const executionId = optionString(parsed, "execution");
  const adapterId = optionString(parsed, "adapter");
  if (!executionId || !adapterId) return;
  const raw = await readStdin();
  let payload: unknown = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) as unknown : {};
  } catch {
    payload = { raw };
  }
  try {
    const moment = await services.runtime.captureService.capture(executionId, adapterId, payload);
    process.stdout.write(JSON.stringify({ continue: true, momentId: moment.id }));
  } catch (error) {
    await appendFile(
      join(services.layout.logs, `capture-${executionId}.log`),
      `${new Date().toISOString()} ${formatError(error)}\n`,
      { mode: 0o600 },
    );
    process.stdout.write(JSON.stringify({ continue: true }));
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => { value += chunk; });
    process.stdin.on("end", () => resolve(value));
    process.stdin.on("error", reject);
  });
}

function formatError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function printHelp(): void {
  console.log(`Agent Replay (agr)

Usage:
  agr                           Open the interactive conversation dashboard
  agr [codex|claude|pi] [--prompt TEXT]
  agr agents | doctor [--deep] | sessions | history
  agr inspect <moment>
  agr restart <moment> [--agent NAME]
  agr switch <moment>
  agr checkpoint
  agr config
  agr gc [--apply]

Common options:
  --json              Machine-readable output
  --timeline ID       Select a Timeline
  --cwd PATH          Project directory for launch
  --title TEXT        Create and title a new Timeline
  -- ARGS...          Pass remaining arguments to the native agent
`);
}

try {
  await main();
} catch (error: unknown) {
  if (process.argv[2] === "__capture") {
    process.stdout.write(JSON.stringify({ continue: true }));
    process.exitCode = 0;
  } else {
    const code = error instanceof AgentReplayError ? error.code : "unexpected_error";
    console.error(`agr: ${formatError(error)} [${code}]`);
    process.exitCode = 1;
  }
} finally {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}

function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || stream.writableEnded) return Promise.resolve();
  return new Promise((resolve, reject) => stream.write("", (error) => error ? reject(error) : resolve()));
}
