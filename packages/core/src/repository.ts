import type {
  ConversationRef,
  Execution,
  ExecutionId,
  ExecutionStatus,
  Moment,
  MomentId,
  MomentTrigger,
  NativeSessionImport,
  ObjectRef,
  Project,
  ProjectId,
  SnapshotRef,
  SourceKind,
  Timeline,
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

export interface StateRepository {
  initialize(): void;

  createProject(input: CreateProjectInput): Project;
  findProjectByRoot(rootPath: string): Project | null;
  getProject(id: ProjectId): Project | null;
  listProjects(): Project[];

  createTimeline(input: CreateTimelineInput): Timeline;
  getTimeline(id: TimelineId): Timeline | null;
  listTimelines(projectId: ProjectId): Timeline[];
  updateTimelineTitle(
    timelineId: TimelineId,
    title: string,
    titleKind: Timeline["titleKind"],
  ): Timeline;
  setTimelineRootAndActive(timelineId: TimelineId, momentId: MomentId): void;
  setActiveMoment(timelineId: TimelineId, momentId: MomentId): void;

  createExecution(input: CreateExecutionInput): Execution;
  getExecution(id: ExecutionId): Execution | null;
  listExecutions(timelineId: TimelineId): Execution[];
  findRunningExecution(timelineId: TimelineId): Execution | null;
  updateExecution(
    id: ExecutionId,
    patch: {
      status?: ExecutionStatus;
      workspaceId?: WorkspaceId | null;
      nativeSessionId?: string | null;
      exitCode?: number | null;
      endedAt?: number | null;
    },
  ): Execution;

  createMoment(input: CreateMomentInput, updateActive?: boolean): Moment;
  getMoment(id: MomentId): Moment | null;
  resolveMoment(prefix: string, timelineId?: TimelineId): Moment;
  listMoments(timelineId: TimelineId): Moment[];
  getExecutionTip(executionId: ExecutionId): Moment | null;

  createNativeSessionImport(value: NativeSessionImport): NativeSessionImport;
  findNativeSessionImport(agentId: string, sourceSessionId: string): NativeSessionImport | null;

  getPreference(scope: string, key: string): string | null;
  setPreference(scope: string, key: string, value: string): void;

  createWorkspace(workspace: Workspace): Workspace;
  getWorkspace(id: WorkspaceId): Workspace | null;
  listWorkspaces(projectId?: ProjectId): Workspace[];
  updateWorkspaceStatus(id: WorkspaceId, status: Workspace["status"]): void;
}
