import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";

export interface StateLayout {
  root: string;
  database: string;
  objects: string;
  snapshots: string;
  workspaces: string;
  logs: string;
  integrations: string;
  locks: string;
  config: string;
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_REPLAY_STATE_DIR) return resolve(env.AGENT_REPLAY_STATE_DIR);
  if (platform() === "win32") {
    return join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "AgentReplay");
  }
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Application Support", "AgentReplay");
  }
  return join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "agent-replay");
}

export function stateLayout(root = defaultStateDir()): StateLayout {
  const absolute = resolve(root);
  return {
    root: absolute,
    database: join(absolute, "state.db"),
    objects: join(absolute, "objects"),
    snapshots: join(absolute, "snapshots"),
    workspaces: join(absolute, "workspaces"),
    logs: join(absolute, "logs"),
    integrations: join(absolute, "integrations"),
    locks: join(absolute, "locks"),
    config: join(absolute, "config.toml"),
  };
}

export async function ensureStateLayout(layout: StateLayout): Promise<void> {
  await Promise.all(
    [
      layout.root,
      layout.objects,
      layout.snapshots,
      layout.workspaces,
      layout.logs,
      layout.integrations,
      layout.locks,
    ].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })),
  );
}
