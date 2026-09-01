import type {
  AgentCapabilities,
  AgentProbe,
  ConversationEvent,
  LaunchSpec,
  Moment,
  NativeCheckpointEnvelope,
  RawTranscriptDelta,
  RecoveryReport,
} from "./types.js";

export interface NativeSessionSummary {
  ref: string;
  nativeSessionId: string;
  agentId: string;
  title: string | null;
  preview: string | null;
  cwd: string;
  updatedAt: number;
  adoptable: boolean;
  unavailableReason?: string;
}

export interface NativeSessionAdapter {
  discover(request: { cwd: string; limit: number }): Promise<NativeSessionSummary[]>;
  planSafeAdoption(
    ref: string,
    cwd: string,
  ): Promise<{ checkpoint: NativeCheckpointEnvelope; report: RecoveryReport }>;
}

export interface AdapterCaptureResult {
  events: ConversationEvent[];
  rawDelta?: RawTranscriptDelta;
  checkpoint: NativeCheckpointEnvelope | null;
  nativeSessionId: string | null;
}

export type RecoveryPlan =
  | {
      kind: "native";
      report: RecoveryReport;
      checkpoint: NativeCheckpointEnvelope;
    }
  | {
      kind: "rehydrated";
      report: RecoveryReport;
      packetPath: string;
    }
  | {
      kind: "workspace-only";
      report: RecoveryReport;
    };

export interface LaunchRequest {
  cwd: string;
  executionId: string;
  captureCommand: string;
  recovery: RecoveryPlan | null;
  initialPrompt?: string;
  passthroughArgs: string[];
  stateDir: string;
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  probe(): Promise<AgentProbe>;
  capabilities(): AgentCapabilities;
  buildLaunch(request: LaunchRequest): Promise<LaunchSpec>;
  ingestCaptureEvent(
    payload: unknown,
    previous: NativeCheckpointEnvelope | null,
  ): Promise<AdapterCaptureResult>;
  planRecovery(moment: Moment, checkpoint: NativeCheckpointEnvelope | null): Promise<RecoveryPlan>;
  prepareNativeRecovery?(plan: RecoveryPlan, cwd: string): Promise<RecoveryPlan>;
  readonly sessions?: NativeSessionAdapter;
}
