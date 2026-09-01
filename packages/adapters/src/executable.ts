import { access, realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { constants } from "node:fs";
import { AgentReplayError } from "@agent-replay/core";

export async function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const override = env[`AGENT_REPLAY_${name.toUpperCase().replaceAll("-", "_")}_BIN`];
  if (override) return realpath(override).catch(() => override);
  const directories = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").map((value) => value.toLowerCase())
      : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, process.platform === "win32" ? `${name}${extension}` : name);
      try {
        await access(candidate, constants.X_OK);
        return realpath(candidate).catch(() => candidate);
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return null;
}

export function shellCommand(
  executable: string,
  args: string[],
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  return [executable, ...args].map((value) => quoteShell(value, targetPlatform)).join(" ");
}

export function validatePassthroughArgs(agentId: string, args: string[]): void {
  const forbidden: Record<string, string[]> = {
    codex: ["resume", "fork", "-C", "--cd", "--add-dir"],
    claude: ["-c", "--continue", "-r", "--resume", "--fork-session", "--session-id", "-w", "--worktree", "--add-dir"],
    pi: ["-c", "--continue", "-r", "--resume", "--session", "--session-id", "--fork", "--session-dir", "--no-session"],
  };
  const blocked = forbidden[agentId] ?? [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    const match = blocked.find((flag) => value === flag || value.startsWith(`${flag}=`));
    const overridesHooks =
      agentId === "codex" &&
      (value === "-c" || value === "--config") &&
      typeof args[index + 1] === "string" &&
      args[index + 1]!.startsWith("hooks.");
    if (match || overridesHooks) {
      throw new AgentReplayError(
        "unsafe_agent_argument",
        `Native argument ${JSON.stringify(overridesHooks ? args[index + 1] : value)} would override Agent Replay session, workspace, or capture ownership.`,
      );
    }
  }
}

function quoteShell(value: string, targetPlatform: NodeJS.Platform): string {
  if (targetPlatform === "win32") return quoteWindowsArgument(value);
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function quoteWindowsArgument(value: string): string {
  let result = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      result += `${"\\".repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
      continue;
    }
    result += `${"\\".repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  return `${result}${"\\".repeat(backslashes * 2)}"`;
}
