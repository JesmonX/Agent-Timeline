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
import { createServices, type Services } from "./services.js";

const AGENTS = ["codex", "claude", "pi"] as const;
const entrypoint = process.argv[1]
  ? resolve(process.argv[1])
  : fileURLToPath(import.meta.url);

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const command = parsed.positionals[0];
  if (command === "help" || parsed.options.has("help")) {
    printHelp();
    return;
  }
  const services = await createServices();
  if (command === "__capture") return captureHook(services, parsed);
  if (!command) return interactive(services, parsed);
  if (AGENTS.includes(command as (typeof AGENTS)[number])) {
    return launch(services, command, parsed, entrypoint);
  }
  switch (command) {
    case "agents": return listAgents(services, parsed);
    case "doctor": return doctor(services, parsed);
    case "sessions": return sessions(services, parsed);
    case "history": return history(services, parsed);
    case "inspect": return inspectMoment(services, parsed);
    case "restart": return restart(services, parsed, entrypoint);
    case "switch": return switchMoment(services, parsed);
    case "checkpoint": return checkpoint(services, parsed);
    case "config": return config(services, parsed);
    case "gc": return garbageCollect(services, parsed);
    default: throw new AgentReplayError("unknown_command", `Unknown command: ${command}`);
  }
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
  await runTui(services, entrypoint);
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
  agr agents | doctor | sessions | history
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

main().catch((error: unknown) => {
  if (process.argv[2] === "__capture") {
    process.stdout.write(JSON.stringify({ continue: true }));
    process.exitCode = 0;
    return;
  }
  const code = error instanceof AgentReplayError ? error.code : "unexpected_error";
  console.error(`agr: ${formatError(error)} [${code}]`);
  process.exitCode = 1;
});
