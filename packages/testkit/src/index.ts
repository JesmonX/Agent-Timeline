import type {
  AdapterCaptureResult,
  AgentAdapter,
  AgentCapabilities,
  AgentProbe,
  LaunchRequest,
  LaunchSpec,
  Moment,
  NativeCheckpointEnvelope,
  RecoveryPlan,
} from "@agent-replay/core";

export class FakeAdapter implements AgentAdapter {
  readonly id = "fake";
  readonly displayName = "Fake Agent";

  capabilities(): AgentCapabilities {
    return {
      nativeResume: "none",
      nativeFork: "none",
      observation: "hook",
      conversationExport: "normalized",
      sessionDiscovery: "none",
    };
  }

  async probe(): Promise<AgentProbe> {
    return { agentId: this.id, displayName: this.displayName, executable: process.execPath, version: process.version, ready: true, authenticated: true, capabilities: this.capabilities(), diagnostics: [] };
  }

  async buildLaunch(request: LaunchRequest): Promise<LaunchSpec> {
    return { executable: process.execPath, args: ["-e", "process.exit(0)"], cwd: request.cwd, envPatch: {}, terminal: "inherit" };
  }

  async ingestCaptureEvent(payload: unknown, previous: NativeCheckpointEnvelope | null): Promise<AdapterCaptureResult> {
    const text = typeof payload === "object" && payload !== null && "text" in payload ? String((payload as { text: unknown }).text) : null;
    return { events: text ? [{ type: "assistant.message", text }] : [], checkpoint: previous, nativeSessionId: previous?.nativeSessionId ?? null };
  }

  async planRecovery(_moment: Moment, _checkpoint: NativeCheckpointEnvelope | null): Promise<RecoveryPlan> {
    return { kind: "workspace-only", report: { fidelity: "workspace-only", workspace: "exact", reason: "Fake adapter" } };
  }
}
