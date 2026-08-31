export type ProjectId = string;
export type TimelineId = string;
export type ExecutionId = string;
export type MomentId = string;
export type WorkspaceId = string;
export type ObjectRef = `sha256:${string}`;

export type SourceKind = "git" | "directory";
export type ExecutionStatus = "starting" | "running" | "exited" | "crashed";
export type MomentTrigger =
  | "root"
  | "adopted"
  | "turn-completed"
  | "interrupted"
  | "exit"
  | "manual";
export type RecoveryFidelity = "native" | "rehydrated" | "workspace-only";

export interface Project {
  id: ProjectId;
  rootPath: string;
  sourceKind: SourceKind;
  snapshotRepoPath: string;
  createdAt: number;
}

export interface Timeline {
  id: TimelineId;
  projectId: ProjectId;
  rootMomentId: MomentId | null;
  activeMomentId: MomentId | null;
  title: string | null;
  titleKind: "temporary" | "derived" | "native" | "manual";
  createdAt: number;
}

export interface NativeSessionImport {
  agentId: string;
  sourceSessionId: string;
  timelineId: TimelineId;
  adoptedAt: number;
}

export interface GitIndexEntry {
  path: string;
  mode: string;
  blobOid: string;
}

export interface GitSnapshotState {
  kind: "git";
  headOid: string | null;
  branch: string | null;
  objectFormat: "sha1" | "sha256";
  indexEntries: GitIndexEntry[];
}

export interface DirectorySnapshotState {
  kind: "directory";
}

export interface SnapshotRef {
  commitOid: string;
  treeOid: string;
  manifestRef: ObjectRef;
  sourceState: GitSnapshotState | DirectorySnapshotState;
}

export interface ConversationRef {
  manifestRef: ObjectRef | null;
  eventCount: number;
}

export interface Moment {
  id: MomentId;
  timelineId: TimelineId;
  parentId: MomentId | null;
  executionId: ExecutionId;
  snapshotRef: SnapshotRef;
  conversationRef: ConversationRef;
  nativeCheckpointRef: ObjectRef | null;
  trigger: MomentTrigger;
  createdAt: number;
}

export interface Execution {
  id: ExecutionId;
  projectId: ProjectId;
  timelineId: TimelineId;
  agentId: string;
  agentVersion: string;
  startedFromMomentId: MomentId | null;
  workspaceId: WorkspaceId | null;
  nativeSessionId: string | null;
  status: ExecutionStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

export interface Workspace {
  id: WorkspaceId;
  projectId: ProjectId;
  executionId: ExecutionId;
  path: string;
  sourceKind: SourceKind;
  status: "creating" | "ready" | "orphaned" | "removed";
  createdAt: number;
}

export interface AgentCapabilities {
  nativeResume: "checkpoint" | "latest" | "none";
  nativeFork: "checkpoint" | "latest" | "none";
  observation: "hook" | "extension" | "transcript" | "none";
  conversationExport: "structured" | "normalized" | "unavailable";
  sessionDiscovery: "rpc" | "sdk" | "local-index" | "none";
}

export interface AgentProbe {
  agentId: string;
  displayName: string;
  executable: string | null;
  version: string | null;
  ready: boolean;
  authenticated: boolean | null;
  capabilities: AgentCapabilities;
  diagnostics: Diagnostic[];
}

export interface Diagnostic {
  level: "ok" | "warning" | "error";
  code: string;
  message: string;
}

export type ConversationEvent =
  | {
      type: "user.message";
      text: string;
      nativeId?: string;
      createdAt?: number;
    }
  | {
      type: "assistant.message";
      text: string;
      nativeId?: string;
      createdAt?: number;
    }
  | {
      type: "tool.call";
      tool: string;
      input: unknown;
      nativeId?: string;
      createdAt?: number;
    }
  | {
      type: "tool.result";
      tool: string | null;
      output: unknown;
      nativeId?: string;
      createdAt?: number;
    }
  | {
      type: "system.event";
      name: string;
      data?: unknown;
      rawRef?: ObjectRef;
      createdAt?: number;
    }
  | {
      type: "handoff.boundary";
      sourceAgent: string;
      targetAgent: string;
      sourceMomentId: MomentId;
      createdAt?: number;
    };

export interface NativeCheckpointEnvelope {
  adapterId: string;
  nativeSessionId: string | null;
  cursor: unknown;
  capturedAt: number;
}

export interface RecoveryReport {
  fidelity: RecoveryFidelity;
  workspace: "exact" | "unavailable";
  reason: string;
}

export interface LaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  envPatch: Record<string, string | null>;
  terminal: "inherit";
}
