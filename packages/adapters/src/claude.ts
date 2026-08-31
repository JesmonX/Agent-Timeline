import { createReadStream } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type {
  AgentCapabilities,
  AgentProbe,
  LaunchRequest,
  LaunchSpec,
  Moment,
  NativeCheckpointEnvelope,
  NativeSessionAdapter,
  NativeSessionSummary,
  RecoveryPlan,
} from "@agent-replay/core";
import { runProcess } from "@agent-replay/storage";
import { TranscriptAdapterBase } from "./base.js";
import { validatePassthroughArgs } from "./executable.js";

export class ClaudeAdapter extends TranscriptAdapterBase {
  readonly id = "claude" as const;
  readonly displayName = "Claude Code";
  private safeForkReady = false;
  readonly sessions: NativeSessionAdapter = {
    discover: async ({ cwd, limit }) => this.discoverSessions(cwd, limit),
    planSafeAdoption: async (ref, cwd) => this.planSessionAdoption(ref, cwd),
  };

  capabilities(): AgentCapabilities {
    return {
      nativeResume: "latest",
      nativeFork: "latest",
      observation: "hook",
      conversationExport: "normalized",
      sessionDiscovery: "local-index",
    };
  }

  protected versionArgs(): string[] {
    return ["--version"];
  }

  override async probe(): Promise<AgentProbe> {
    const probe = await super.probe();
    if (!probe.ready) return probe;
    const help = await runProcess(this.requireExecutable(), ["--help"], { allowFailure: true });
    const text = help.stdout.toString("utf8");
    const supported = help.exitCode === 0 && text.includes("--fork-session") && text.includes("--plugin-dir");
    this.safeForkReady = supported;
    probe.diagnostics.push(
      supported
        ? { level: "ok", code: "tip_fork_ready", message: "session tip forking and invocation plugins are available." }
        : { level: "warning", code: "tip_fork_unavailable", message: "required resume/plugin flags were not detected; recovery may be workspace-only." },
    );
    return probe;
  }

  private async discoverSessions(cwd: string, limit: number): Promise<NativeSessionSummary[]> {
    const projectRoot = resolve(cwd);
    const claudeRoot = join(homedir(), ".claude");
    const history = new Map<string, { display: string; updatedAt: number }>();
    await visitJsonLines(join(claudeRoot, "history.jsonl"), (record) => {
      if (typeof record.sessionId !== "string" || typeof record.project !== "string") return;
      if (resolve(record.project) !== projectRoot) return;
      const timestamp = Number(record.timestamp ?? 0);
      const current = history.get(record.sessionId);
      if (!current || timestamp >= current.updatedAt) {
        history.set(record.sessionId, {
          display: typeof record.display === "string" ? oneLine(record.display) : "",
          updatedAt: Number.isFinite(timestamp) ? timestamp : 0,
        });
      }
    }).catch(() => undefined);

    const directory = join(claudeRoot, "projects", projectRoot.replaceAll("/", "-"));
    const files = (await readdir(directory, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"));
    const candidates = await Promise.all(files.map(async (entry): Promise<NativeSessionSummary | null> => {
      const path = join(directory, entry.name);
      const sessionId = basename(entry.name, ".jsonl");
      const metadata = history.get(sessionId);
      const fileStat = await stat(path).catch(() => null);
      if (!fileStat) return null;
      const preview = metadata?.display || null;
      return {
        ref: path,
        nativeSessionId: sessionId,
        agentId: this.id,
        title: preview ? preview.slice(0, 80) : null,
        preview,
        cwd: projectRoot,
        updatedAt: Math.max(metadata?.updatedAt ?? 0, fileStat.mtimeMs),
        adoptable: this.safeForkReady,
        ...(!this.safeForkReady
          ? { unavailableReason: "Claude Code safe session forking is unavailable." }
          : {}),
      };
    }));
    return candidates
      .filter((candidate): candidate is NativeSessionSummary => candidate !== null)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, limit);
  }

  private async planSessionAdoption(ref: string, cwd: string) {
    if (!this.safeForkReady) throw new Error("Claude Code safe session forking is unavailable.");
    let lineCount = 0;
    let sessionId: string | null = null;
    let transcriptCwd: string | null = null;
    await visitJsonLines(ref, (record) => {
      lineCount += 1;
      if (typeof record.sessionId === "string") sessionId = record.sessionId;
      if (typeof record.cwd === "string") transcriptCwd = record.cwd;
    });
    if (!sessionId) throw new Error("Claude Code transcript has no session id.");
    if (!transcriptCwd || resolve(transcriptCwd) !== resolve(cwd)) {
      throw new Error("Claude Code session belongs to another project.");
    }
    return {
      checkpoint: {
        adapterId: this.id,
        nativeSessionId: sessionId,
        cursor: { transcriptPath: ref, lineCount },
        capturedAt: Date.now(),
      },
      report: {
        fidelity: "native" as const,
        workspace: "exact" as const,
        reason: "Claude Code will fork the selected session at its durable tip.",
      },
    };
  }

  async planRecovery(
    moment: Moment,
    checkpoint: NativeCheckpointEnvelope | null,
  ): Promise<RecoveryPlan> {
    if (checkpoint?.nativeSessionId && (await this.checkpointIsTranscriptTip(checkpoint))) {
      return this.nativePlan(
        moment,
        checkpoint,
        "The selected Moment is still the latest durable point in its Claude session.",
      );
    }
    return this.workspaceOnly(
      "Claude Code does not expose a stable external selector for an arbitrary historical turn.",
    );
  }

  async buildLaunch(request: LaunchRequest): Promise<LaunchSpec> {
    validatePassthroughArgs(this.id, request.passthroughArgs);
    const plugin = await createObserverPlugin(
      request.stateDir,
      request.executionId,
      request.captureCommand,
    );
    const args = ["--plugin-dir", plugin];
    if (request.recovery?.kind === "native" && request.recovery.checkpoint.nativeSessionId) {
      args.push("--resume", request.recovery.checkpoint.nativeSessionId, "--fork-session");
    } else if (request.recovery?.kind === "rehydrated") {
      args.push("--append-system-prompt-file", request.recovery.packetPath);
    }
    args.push(...request.passthroughArgs);
    if (request.initialPrompt) args.push(request.initialPrompt);
    return {
      executable: this.requireExecutable(),
      args,
      cwd: request.cwd,
      envPatch: { AGENT_REPLAY_EXECUTION_ID: request.executionId },
      terminal: "inherit",
    };
  }
}

async function createObserverPlugin(
  stateDir: string,
  executionId: string,
  captureCommand: string,
): Promise<string> {
  const root = join(stateDir, "integrations", "claude", executionId);
  await mkdir(join(root, ".claude-plugin"), { recursive: true, mode: 0o700 });
  await mkdir(join(root, "hooks"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(root, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: `agent-replay-${executionId.slice(-8)}`,
      version: "0.1.0",
      description: "Invocation-scoped Agent Replay capture hooks",
      author: { name: "Agent Replay" },
    }),
    { mode: 0o600 },
  );
  const handler = { type: "command", command: captureCommand, timeout: 120 };
  await writeFile(
    join(root, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        Stop: [{ hooks: [handler] }],
        SessionEnd: [{ hooks: [handler] }],
      },
    }),
    { mode: 0o600 },
  );
  return root;
}

async function visitJsonLines(
  path: string,
  visitor: (record: Record<string, unknown>) => void,
): Promise<void> {
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        visitor(value as Record<string, unknown>);
      }
    } catch {
      // A malformed native line makes that line undiscoverable, not the whole AGR history.
    }
  }
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 240);
}
