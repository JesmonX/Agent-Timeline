import { stat } from "node:fs/promises";
import type {
  AdapterCaptureResult,
  AgentCapabilities,
  AgentProbe,
  Moment,
  NativeCheckpointEnvelope,
  RecoveryPlan,
} from "@agent-replay/core";
import { conversationEventIdentity, suffixPrefixOverlap } from "@agent-replay/core";
import { runProcess } from "@agent-replay/storage";
import { findExecutable } from "./executable.js";
import { ingestTranscript, type TranscriptCursor } from "./transcript.js";

export abstract class TranscriptAdapterBase {
  abstract readonly id: "codex" | "claude" | "pi";
  abstract readonly displayName: string;
  abstract capabilities(): AgentCapabilities;
  protected executable: string | null = null;

  protected abstract versionArgs(): string[];

  async probe(): Promise<AgentProbe> {
    this.executable = await findExecutable(this.id);
    if (!this.executable) {
      return {
        agentId: this.id,
        displayName: this.displayName,
        executable: null,
        version: null,
        ready: false,
        authenticated: null,
        capabilities: this.capabilities(),
        diagnostics: [{ level: "error", code: "executable_missing", message: `${this.displayName} was not found on PATH.` }],
      };
    }
    const versionResult = await runProcess(this.executable, this.versionArgs(), {
      allowFailure: true,
      timeoutMs: 3_000,
      maxOutputBytes: 1024 * 1024,
    }).catch((error) => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(error instanceof Error ? error.message : String(error)),
      exitCode: 1,
    }));
    const stdout = versionResult.stdout.toString("utf8").trim();
    const stderr = versionResult.stderr.toString("utf8").trim();
    const version = stdout || (versionResult.exitCode === 0 ? stderr : "");
    const diagnostics: AgentProbe["diagnostics"] =
      versionResult.exitCode === 0
        ? [{ level: "ok", code: "executable_ready", message: `${this.displayName} executable is available.` }]
        : [{ level: "error", code: "version_failed", message: `${this.displayName} did not answer --version.` }];
    if (versionResult.exitCode === 0 && stdout && stderr) {
      diagnostics.push({
        level: "warning",
        code: "version_stderr",
        message: stderr.split(/\r?\n/)[0]!,
      });
    }
    return {
      agentId: this.id,
      displayName: this.displayName,
      executable: this.executable,
      version: version || null,
      ready: versionResult.exitCode === 0,
      authenticated: null,
      capabilities: this.capabilities(),
      diagnostics,
    };
  }

  async ingestCaptureEvent(
    payload: unknown,
    previous: NativeCheckpointEnvelope | null,
  ): Promise<AdapterCaptureResult> {
    const record = asRecord(payload);
    const previousCursor = asRecord(previous?.cursor) as unknown as TranscriptCursor | null;
    const transcriptPath = this.transcriptPath(record);
    const sessionId = this.sessionId(record) ?? previous?.nativeSessionId ?? null;
    const turnId = this.turnId(record);
    if (!transcriptPath) {
      const last = typeof record.last_assistant_message === "string" ? record.last_assistant_message : null;
      if (!last && previous) {
        return {
          events: [],
          checkpoint: previous,
          nativeSessionId: previous.nativeSessionId,
        };
      }
      return {
        events: last ? [{ type: "assistant.message", text: last }] : [],
        checkpoint: {
          adapterId: this.id,
          nativeSessionId: sessionId,
          cursor: { transcriptPath: "", lineCount: 0, ...(turnId ? { turnId } : {}) },
          capturedAt: Date.now(),
        },
        nativeSessionId: sessionId,
      };
    }
    const adoptionBoundary = previousCursor?.adoptionBoundary === true;
    const transcriptCursor =
      previousCursor?.transcriptPath === transcriptPath
        ? previousCursor
        : { transcriptPath, lineCount: 0 };
    const ingested = await ingestTranscript(this.id, transcriptPath, transcriptCursor);
    if (
      adoptionBoundary &&
      previousCursor?.transcriptPath &&
      previousCursor.transcriptPath !== transcriptPath &&
      ingested.events.length > 0
    ) {
      const prior = await ingestTranscript(this.id, previousCursor.transcriptPath, 0);
      const overlap = suffixPrefixOverlap(
        prior.events.map(conversationEventIdentity),
        ingested.events.map(conversationEventIdentity),
      );
      if (overlap > 0) ingested.events = ingested.events.slice(overlap);
    }
    const cursor: TranscriptCursor = {
      transcriptPath,
      lineCount: ingested.lineCount,
      byteOffset: ingested.byteOffset,
      fileIdentity: ingested.fileIdentity,
      fileSize: ingested.fileSize,
      ...(turnId ? { turnId } : {}),
      ...(ingested.entryId ? { entryId: ingested.entryId } : {}),
    };
    return {
      events: ingested.events,
      ...(ingested.rawDelta ? { rawDelta: ingested.rawDelta } : {}),
      checkpoint: {
        adapterId: this.id,
        nativeSessionId: sessionId,
        cursor,
        capturedAt: Date.now(),
      },
      nativeSessionId: sessionId,
    };
  }

  protected async checkpointIsTranscriptTip(checkpoint: NativeCheckpointEnvelope): Promise<boolean> {
    const cursor = asRecord(checkpoint.cursor) as unknown as TranscriptCursor;
    if (!cursor.transcriptPath) return false;
    const metadata = await stat(cursor.transcriptPath).catch(() => null);
    if (!metadata) return false;
    if (cursor.byteOffset !== undefined && cursor.fileIdentity) {
      return `${metadata.dev}:${metadata.ino}` === cursor.fileIdentity && metadata.size === cursor.byteOffset;
    }
    const tip = await ingestTranscript(this.id, cursor.transcriptPath, 0).catch(() => null);
    return tip?.lineCount === cursor.lineCount;
  }

  protected nativePlan(moment: Moment, checkpoint: NativeCheckpointEnvelope, reason: string): RecoveryPlan {
    return {
      kind: "native",
      checkpoint,
      report: { fidelity: "native", workspace: "exact", reason },
    };
  }

  protected workspaceOnly(reason: string): RecoveryPlan {
    return {
      kind: "workspace-only",
      report: { fidelity: "workspace-only", workspace: "exact", reason },
    };
  }

  protected transcriptPath(record: Record<string, unknown>): string | null {
    return stringValue(record.transcript_path) ?? stringValue(record.transcriptPath) ?? stringValue(record.sessionFile);
  }

  protected sessionId(record: Record<string, unknown>): string | null {
    return stringValue(record.session_id) ?? stringValue(record.sessionId);
  }

  protected turnId(record: Record<string, unknown>): string | null {
    return stringValue(record.turn_id) ?? stringValue(record.turnId) ?? stringValue(record.entryId);
  }

  protected requireExecutable(): string {
    if (!this.executable) throw new Error(`${this.displayName} adapter has not been probed.`);
    return this.executable;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
