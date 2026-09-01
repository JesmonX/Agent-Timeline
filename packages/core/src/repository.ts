import type {
  CaptureAttempt,
  CaptureAttemptId,
  ConversationRef,
  Execution,
  ExecutionId,
  ExecutionStatus,
  Moment,
  MomentId,
  MomentTrigger,
  ManagedNativeSession,
  NativeSessionImport,
  ObjectRef,
  Project,
  ProjectId,
  SnapshotRef,
  SourceKind,
  Timeline,
  TimelineSummary,
  TimelineId,
  Workspace,
  WorkspaceId,
} from "./types.js";

export interface CreateProjectInput {
  id: ProjectId;
  rootPath: string;
  sourceKind: SourceKind;
  snapshotRepoPath: string;
  createdAt: number;
}

export interface CreateTimelineInput {
  id: TimelineId;
  projectId: ProjectId;
  title: string | null;
  titleKind?: Timeline["titleKind"];
  createdAt: number;
}

export interface CreateExecutionInput {
  id: ExecutionId;
  projectId: ProjectId;
  timelineId: TimelineId;
  agentId: string;
  agentVersion: string;
  startedFromMomentId: MomentId | null;
  startedAt: number;
}

export interface CreateMomentInput {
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

export interface CreateCaptureAttemptInput {
  id: CaptureAttemptId;
  executionId: ExecutionId;
  parentMomentId: MomentId;
  trigger: MomentTrigger;
  startedAt: number;
}

export interface CommitCaptureInput {
  attemptId: CaptureAttemptId;
  moment: CreateMomentInput;
  nativeSessionId?: string | null;
  timelineTitle?: { title: string; titleKind: Timeline["titleKind"] };
}

export interface StateRepository {
  initialize(): Promise<void>;
  close(): Promise<void>;
  integrityCheck(): Promise<string[]>;

  createProject(input: CreateProjectInput): Promise<Project>;
  findProjectByRoot(rootPath: string): Promise<Project | null>;
  getProject(id: ProjectId): Promise<Project | null>;
  listProjects(): Promise<Project[]>;

  createTimeline(input: CreateTimelineInput): Promise<Timeline>;
  getTimeline(id: TimelineId): Promise<Timeline | null>;
  listTimelines(projectId: ProjectId): Promise<Timeline[]>;
  listTimelineSummaries(projectId: ProjectId, limit?: number): Promise<TimelineSummary[]>;
  listManagedNativeSessions(projectId: ProjectId): Promise<ManagedNativeSession[]>;
  updateTimelineTitle(
    timelineId: TimelineId,
    title: string,
    titleKind: Timeline["titleKind"],
  ): Promise<Timeline>;
  setTimelineRootAndActive(timelineId: TimelineId, momentId: MomentId): Promise<void>;
  setActiveMoment(timelineId: TimelineId, momentId: MomentId): Promise<void>;

  createExecution(input: CreateExecutionInput): Promise<Execution>;
  getExecution(id: ExecutionId): Promise<Execution | null>;
  listExecutions(timelineId: TimelineId): Promise<Execution[]>;
  findRunningExecution(timelineId: TimelineId): Promise<Execution | null>;
  updateExecution(
    id: ExecutionId,
    patch: {
      status?: ExecutionStatus;
      workspaceId?: WorkspaceId | null;
      nativeSessionId?: string | null;
      exitCode?: number | null;
      endedAt?: number | null;
    },
  ): Promise<Execution>;

  createMoment(input: CreateMomentInput, updateActive?: boolean): Promise<Moment>;
  getMoment(id: MomentId): Promise<Moment | null>;
  resolveMoment(prefix: string, timelineId?: TimelineId): Promise<Moment>;
  listMoments(timelineId: TimelineId): Promise<Moment[]>;
  getExecutionTip(executionId: ExecutionId): Promise<Moment | null>;
  createCaptureAttempt(input: CreateCaptureAttemptInput): Promise<CaptureAttempt>;
  finishCaptureAttempt(
    id: CaptureAttemptId,
    status: Exclude<CaptureAttempt["status"], "preparing">,
    error?: { code: string; message: string },
  ): Promise<CaptureAttempt>;
  listCaptureAttempts(executionId?: ExecutionId): Promise<CaptureAttempt[]>;
  commitCapture(input: CommitCaptureInput): Promise<Moment>;

  createNativeSessionImport(value: NativeSessionImport): Promise<NativeSessionImport>;
  findNativeSessionImport(agentId: string, sourceSessionId: string): Promise<NativeSessionImport | null>;

  getPreference(scope: string, key: string): Promise<string | null>;
  setPreference(scope: string, key: string, value: string): Promise<void>;

  createWorkspace(workspace: Workspace): Promise<Workspace>;
  getWorkspace(id: WorkspaceId): Promise<Workspace | null>;
  listWorkspaces(projectId?: ProjectId): Promise<Workspace[]>;
  updateWorkspaceStatus(id: WorkspaceId, status: Workspace["status"]): Promise<void>;
}
