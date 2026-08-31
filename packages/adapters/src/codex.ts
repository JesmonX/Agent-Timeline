import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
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
import { TranscriptAdapterBase, asRecord } from "./base.js";
import { validatePassthroughArgs } from "./executable.js";

export class CodexAdapter extends TranscriptAdapterBase {
  readonly id = "codex" as const;
  readonly displayName = "Codex";
  private safeForkReady = false;
  readonly sessions: NativeSessionAdapter = {
    discover: async ({ cwd, limit }) => this.discoverSessions(cwd, limit),
    planSafeAdoption: async (ref, cwd) => this.planSessionAdoption(ref, cwd),
  };

  capabilities(): AgentCapabilities {
    return {
      nativeResume: "checkpoint",
      nativeFork: "checkpoint",
      observation: "hook",
      conversationExport: "structured",
      sessionDiscovery: "rpc",
    };
  }

  protected versionArgs(): string[] {
    return ["--version"];
  }

  override async probe(): Promise<AgentProbe> {
    const probe = await super.probe();
    if (!probe.ready) return probe;
    const appServer = await runProcess(this.requireExecutable(), ["app-server", "--help"], {
      allowFailure: true,
    });
    this.safeForkReady = appServer.exitCode === 0;
    probe.diagnostics.push(
      appServer.exitCode === 0
        ? { level: "ok", code: "native_fork_ready", message: "app-server thread forking is available." }
        : { level: "warning", code: "native_fork_unavailable", message: "app-server is unavailable; historical recovery will use rehydration." },
    );
    return probe;
  }

  private async discoverSessions(cwd: string, limit: number): Promise<NativeSessionSummary[]> {
    const result = await codexAppServerRequest(
      this.requireExecutable(),
      "thread/list",
      { cwd, limit },
    );
    const data = Array.isArray(result.data) ? result.data : [];
    return data.flatMap((value): NativeSessionSummary[] => {
      const thread = asRecord(value);
      if (typeof thread.id !== "string" || typeof thread.cwd !== "string") return [];
      const updatedAt = Number(thread.updatedAt ?? 0);
      return [{
        ref: thread.id,
        nativeSessionId: thread.id,
        agentId: this.id,
        title: typeof thread.name === "string" && thread.name.trim() ? thread.name.trim() : null,
        preview: typeof thread.preview === "string" && thread.preview.trim()
          ? oneLine(thread.preview)
          : null,
        cwd: thread.cwd,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt * 1000 : 0,
        adoptable: this.safeForkReady,
        ...(!this.safeForkReady
          ? { unavailableReason: "Codex app-server thread forking is unavailable." }
          : {}),
      }];
    });
  }

  private async planSessionAdoption(ref: string, cwd: string) {
    if (!this.safeForkReady) throw new Error("Codex app-server thread forking is unavailable.");
    const result = await codexAppServerRequest(
      this.requireExecutable(),
      "thread/read",
      { threadId: ref, includeTurns: true },
    );
    const thread = asRecord(result.thread);
    if (typeof thread.id !== "string" || typeof thread.cwd !== "string") {
      throw new Error(`Codex thread ${ref} could not be read.`);
    }
    if (thread.cwd !== cwd) throw new Error("Codex thread belongs to another project.");
    const turns = Array.isArray(thread.turns) ? thread.turns.map(asRecord) : [];
    const completed = turns.filter(
      (turn) => typeof turn.id === "string" && (turn.status === "completed" || turn.status === undefined),
    );
    const turnId = completed.at(-1)?.id;
    if (typeof turnId !== "string") throw new Error("Codex thread has no completed turn to fork.");
    const transcriptPath = typeof thread.path === "string" ? thread.path : "";
    const checkpoint: NativeCheckpointEnvelope = {
      adapterId: this.id,
      nativeSessionId: thread.id,
      cursor: {
        turnId,
        transcriptPath,
        lineCount: transcriptPath ? await countTranscriptLines(transcriptPath) : 0,
      },
      capturedAt: Date.now(),
    };
    return {
      checkpoint,
      report: {
        fidelity: "native" as const,
        workspace: "exact" as const,
        reason: "Codex will fork the selected native thread at its latest completed turn.",
      },
    };
  }

  async planRecovery(
    _moment: Moment,
    checkpoint: NativeCheckpointEnvelope | null,
  ): Promise<RecoveryPlan> {
    const cursor = asRecord(checkpoint?.cursor);
    if (checkpoint?.nativeSessionId && typeof cursor.turnId === "string") {
      return this.nativePlan(
        _moment,
        checkpoint,
        "Codex can fork the stored thread through this completed turn.",
      );
    }
    return this.workspaceOnly("The Moment has no usable Codex thread/turn checkpoint.");
  }

  async prepareNativeRecovery(plan: RecoveryPlan, cwd: string): Promise<RecoveryPlan> {
    if (plan.kind !== "native") return plan;
    const cursor = asRecord(plan.checkpoint.cursor);
    const turnId = typeof cursor.turnId === "string" ? cursor.turnId : null;
    if (!plan.checkpoint.nativeSessionId || !turnId) return plan;
    const forked = await forkCodexThread(
      this.requireExecutable(),
      plan.checkpoint.nativeSessionId,
      turnId,
      cwd,
    );
    return {
      ...plan,
      checkpoint: {
        ...plan.checkpoint,
        nativeSessionId: forked.id,
        cursor: {
          ...cursor,
          ...(forked.path
            ? { transcriptPath: forked.path, lineCount: await countTranscriptLines(forked.path) }
            : {}),
          forkedFromSessionId: plan.checkpoint.nativeSessionId,
        },
      },
    };
  }

  async buildLaunch(request: LaunchRequest): Promise<LaunchSpec> {
    validatePassthroughArgs(this.id, request.passthroughArgs);
    const executable = this.requireExecutable();
    const args: string[] = [];
    if (request.recovery?.kind === "native" && request.recovery.checkpoint.nativeSessionId) {
      args.push("resume", request.recovery.checkpoint.nativeSessionId);
    }
    args.push("-C", request.cwd);
    const hook = request.captureCommand;
    const handler = `{type="command",command=${JSON.stringify(hook)},timeout=120}`;
    args.push("-c", `hooks.Stop=[{hooks=[${handler}]}]`);
    args.push("-c", `hooks.SessionEnd=[{hooks=[${handler}]}]`);
    args.push(...request.passthroughArgs);
    if (request.recovery?.kind === "rehydrated") {
      args.push("--add-dir", dirname(request.recovery.packetPath));
      args.push(
        request.initialPrompt ??
          `Continue from an Agent Replay Moment. Read the handoff context at ${request.recovery.packetPath} before acting.`,
      );
    } else if (request.initialPrompt) {
      args.push(request.initialPrompt);
    }
    return {
      executable,
      args,
      cwd: request.cwd,
      envPatch: { AGENT_REPLAY_EXECUTION_ID: request.executionId },
      terminal: "inherit",
    };
  }
}

async function forkCodexThread(
  executable: string,
  threadId: string,
  lastTurnId: string,
  cwd: string,
): Promise<{ id: string; path: string | null }> {
  const result = await codexAppServerRequest(executable, "thread/fork", {
    threadId,
    lastTurnId,
    cwd,
    excludeTurns: true,
  });
  const thread = asRecord(result.thread);
  if (typeof thread.id !== "string") throw new Error(`Codex thread/fork failed for ${threadId}.`);
  return { id: thread.id, path: typeof thread.path === "string" ? thread.path : null };
}

function codexAppServerRequest(
  executable: string,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(value ?? {});
    };
    const timer = setTimeout(
      () => finish(new Error(`Timed out calling Codex ${method}. ${stderr}`)),
      15_000,
    );
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      while (stdout.includes("\n")) {
        const index = stdout.indexOf("\n");
        const line = stdout.slice(0, index).trim();
        stdout = stdout.slice(index + 1);
        if (!line) continue;
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; }
        catch { continue; }
        if (message.id !== 2) continue;
        if (message.error) finish(new Error(`Codex ${method} failed: ${JSON.stringify(message.error)}`));
        else finish(null, asRecord(message.result));
      }
    });
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => {
      if (!settled) finish(new Error(`Codex app-server exited with ${code}. ${stderr}`));
    });
    const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`);
    send({
      method: "initialize",
      id: 1,
      params: { clientInfo: { name: "agent_replay", title: "Agent Replay", version: "0.1.0" } },
    });
    send({ method: "initialized", params: {} });
    send({ method, id: 2, params });
  });
}

async function countTranscriptLines(path: string): Promise<number> {
  return readFile(path, "utf8")
    .then((value) => value.split(/\r?\n/).filter((line) => line.trim()).length)
    .catch(() => 0);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 240);
}
