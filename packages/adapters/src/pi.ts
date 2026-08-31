import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
import { TranscriptAdapterBase, asRecord } from "./base.js";
import { validatePassthroughArgs } from "./executable.js";

export class PiAdapter extends TranscriptAdapterBase {
  readonly id = "pi" as const;
  readonly displayName = "Pi";
  private safeForkReady = false;
  readonly sessions: NativeSessionAdapter = {
    discover: async ({ cwd, limit }) => this.discoverSessions(cwd, limit),
    planSafeAdoption: async (ref, cwd) => this.planSessionAdoption(ref, cwd),
  };

  capabilities(): AgentCapabilities {
    return {
      nativeResume: "checkpoint",
      nativeFork: "checkpoint",
      observation: "extension",
      conversationExport: "structured",
      sessionDiscovery: "sdk",
    };
  }

  protected versionArgs(): string[] {
    return ["--version"];
  }

  override async probe(): Promise<AgentProbe> {
    const probe = await super.probe();
    if (!probe.ready) return probe;
    let sdkReady = false;
    try {
      const module = await import(pathToFileURL(await piModulePath(this.requireExecutable())).href) as {
        SessionManager?: { open?: unknown; prototype?: { createBranchedSession?: unknown } };
      };
      sdkReady =
        typeof module.SessionManager?.open === "function" &&
        typeof module.SessionManager.prototype?.createBranchedSession === "function";
    } catch {
      sdkReady = false;
    }
    this.safeForkReady = sdkReady;
    probe.diagnostics.push(
      sdkReady
        ? { level: "ok", code: "entry_fork_ready", message: "SessionManager entry branching is available." }
        : { level: "warning", code: "entry_fork_unavailable", message: "Pi SDK branching was not found; historical recovery will use rehydration." },
    );
    return probe;
  }

  private async discoverSessions(cwd: string, limit: number): Promise<NativeSessionSummary[]> {
    const module = await import(pathToFileURL(await piModulePath(this.requireExecutable())).href) as {
      SessionManager?: {
        listAll(): Promise<Array<{
          path: string;
          id: string;
          cwd: string;
          name?: string;
          modified: Date;
          firstMessage: string;
        }>>;
      };
    };
    if (!module.SessionManager?.listAll) return [];
    const sessions = (await module.SessionManager.listAll())
      .filter((session) => resolve(session.cwd) === resolve(cwd))
      .slice(0, limit);
    return sessions.map((session) => ({
      ref: session.path,
      nativeSessionId: session.id,
      agentId: this.id,
      title: session.name?.trim() || oneLine(session.firstMessage).slice(0, 80) || null,
      preview: oneLine(session.firstMessage) || null,
      cwd: session.cwd,
      updatedAt: session.modified instanceof Date ? session.modified.getTime() : 0,
      adoptable: this.safeForkReady,
      ...(!this.safeForkReady
        ? { unavailableReason: "Pi SDK session branching is unavailable." }
        : {}),
    }));
  }

  private async planSessionAdoption(ref: string, cwd: string) {
    if (!this.safeForkReady) throw new Error("Pi SDK session branching is unavailable.");
    const module = await import(pathToFileURL(await piModulePath(this.requireExecutable())).href) as {
      SessionManager?: {
        open(path: string, sessionDir?: string, cwdOverride?: string): {
          getCwd(): string;
          getSessionId(): string;
          getSessionFile(): string | undefined;
          getLeafEntry(): { id?: string } | undefined;
        };
      };
    };
    const manager = module.SessionManager?.open(ref);
    if (!manager) throw new Error("Pi session manager is unavailable.");
    if (resolve(manager.getCwd()) !== resolve(cwd)) {
      throw new Error("Pi session belongs to another project.");
    }
    const transcriptPath = manager.getSessionFile() ?? ref;
    const entryId = manager.getLeafEntry()?.id;
    if (!entryId) throw new Error("Pi session has no leaf entry to fork.");
    const lineCount = await readFile(transcriptPath, "utf8")
      .then((value) => value.split(/\r?\n/).filter((line) => line.trim()).length);
    return {
      checkpoint: {
        adapterId: this.id,
        nativeSessionId: manager.getSessionId(),
        cursor: { transcriptPath, entryId, lineCount },
        capturedAt: Date.now(),
      },
      report: {
        fidelity: "native" as const,
        workspace: "exact" as const,
        reason: "Pi will create a branched session from the selected leaf entry.",
      },
    };
  }

  async planRecovery(
    moment: Moment,
    checkpoint: NativeCheckpointEnvelope | null,
  ): Promise<RecoveryPlan> {
    const cursor = asRecord(checkpoint?.cursor);
    if (
      checkpoint?.nativeSessionId &&
      typeof cursor.entryId === "string" &&
      typeof cursor.transcriptPath === "string"
    ) {
      return this.nativePlan(moment, checkpoint, "Pi can create a branched session through this entry.");
    }
    return this.workspaceOnly("The Moment has no usable Pi session entry checkpoint.");
  }

  async prepareNativeRecovery(plan: RecoveryPlan, cwd: string): Promise<RecoveryPlan> {
    if (plan.kind !== "native") return plan;
    const cursor = asRecord(plan.checkpoint.cursor);
    if (typeof cursor.entryId !== "string" || typeof cursor.transcriptPath !== "string") return plan;
    try {
      const modulePath = await piModulePath(this.requireExecutable());
      const module = (await import(pathToFileURL(modulePath).href)) as {
        SessionManager?: {
          open(
            path: string,
            sessionDir?: string,
            cwdOverride?: string,
          ): { createBranchedSession(entryId: string): string | undefined };
        };
      };
      const sessionManager = module.SessionManager;
      if (!sessionManager) return plan;
      const branchedPath = sessionManager
        .open(cursor.transcriptPath, undefined, cwd)
        .createBranchedSession(cursor.entryId);
      if (!branchedPath) return plan;
      const lineCount = await readFile(branchedPath, "utf8")
        .then((value) => value.split(/\r?\n/).filter((line) => line.trim()).length)
        .catch(() => 0);
      return {
        ...plan,
        checkpoint: {
          ...plan.checkpoint,
          nativeSessionId: branchedPath,
          cursor: {
            ...cursor,
            transcriptPath: branchedPath,
            lineCount,
            forkedFrom: cursor.transcriptPath,
          },
        },
      };
    } catch {
      return {
        kind: "workspace-only",
        report: {
          fidelity: "workspace-only",
          workspace: "exact",
          reason: "Pi SDK branching was unavailable; use normalized conversation rehydration.",
        },
      };
    }
  }

  async buildLaunch(request: LaunchRequest): Promise<LaunchSpec> {
    validatePassthroughArgs(this.id, request.passthroughArgs);
    const extension = await createObserverExtension(
      request.stateDir,
      request.executionId,
      request.captureCommand,
    );
    const args = ["--extension", extension];
    if (request.recovery?.kind === "native" && request.recovery.checkpoint.nativeSessionId) {
      args.push("--session", request.recovery.checkpoint.nativeSessionId);
    }
    args.push(...request.passthroughArgs);
    if (request.initialPrompt) args.push(request.initialPrompt);
    return {
      executable: this.requireExecutable(),
      args,
      cwd: request.cwd,
      envPatch: {
        AGENT_REPLAY_EXECUTION_ID: request.executionId,
        AGENT_REPLAY_PACKET_PATH:
          request.recovery?.kind === "rehydrated" ? request.recovery.packetPath : null,
      },
      terminal: "inherit",
    };
  }
}

async function piModulePath(executable: string): Promise<string> {
  const resolved = await realpath(executable);
  const dist = dirname(resolved);
  return join(dist, "index.js");
}

async function createObserverExtension(
  stateDir: string,
  executionId: string,
  captureCommand: string,
): Promise<string> {
  const root = join(stateDir, "integrations", "pi", executionId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, "observer.mjs");
  const script = `
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

const command = ${JSON.stringify(captureCommand)};

function runCapture(payload) {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => resolve());
    child.on("exit", () => resolve());
    child.stdin.end(JSON.stringify(payload));
  });
}

export default function (pi) {
  let injected = false;
  pi.on("before_agent_start", async (event) => {
    if (injected || !process.env.AGENT_REPLAY_PACKET_PATH) return;
    injected = true;
    const packet = await readFile(process.env.AGENT_REPLAY_PACKET_PATH, "utf8");
    return { systemPrompt: event.systemPrompt + "\\n\\n" + packet };
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const manager = ctx.sessionManager;
    await runCapture({
      sessionFile: manager.getSessionFile(),
      sessionId: manager.getSessionId(),
      entryId: manager.getLeafEntry()?.id,
      hook_event_name: "agent_settled"
    });
  });
  pi.on("session_shutdown", async (event, ctx) => {
    const manager = ctx.sessionManager;
    await runCapture({
      sessionFile: manager.getSessionFile(),
      sessionId: manager.getSessionId(),
      entryId: manager.getLeafEntry()?.id,
      hook_event_name: "session_shutdown",
      reason: event.reason
    });
  });
}
`;
  await writeFile(path, script, { mode: 0o600 });
  return path;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 240);
}
