import { Worker } from "node:worker_threads";
import {
  AgentReplayError,
  type CaptureAttempt,
  type CaptureAttemptId,
  type CommitCaptureInput,
  type CreateCaptureAttemptInput,
  type CreateExecutionInput,
  type CreateMomentInput,
  type CreateProjectInput,
  type CreateTimelineInput,
  type Execution,
  type ExecutionId,
  type ExecutionStatus,
  type ManagedNativeSession,
  type Moment,
  type MomentId,
  type NativeSessionImport,
  type Project,
  type ProjectId,
  type StateRepository,
  type Timeline,
  type TimelineId,
  type TimelineSummary,
  type Workspace,
  type WorkspaceId,
} from "@agent-replay/core";

interface WorkerFailure {
  name: string;
  message: string;
  stack?: string;
  code?: string;
}

interface WorkerResponse {
  id: number;
  result?: unknown;
  error?: WorkerFailure;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

export class SqliteStateRepository implements StateRepository {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private closed = false;

  constructor(path: string) {
    this.worker = new Worker(new URL("./sqlite-worker.js", import.meta.url), {
      workerData: { kind: "agent-replay-sqlite", path },
    });
    this.worker.on("message", (response: WorkerResponse) => this.handleResponse(response));
    this.worker.on("error", (error) => this.rejectAll(error));
    this.worker.on("exit", (code) => {
      if (!this.closed && code !== 0) {
        this.rejectAll(new AgentReplayError("repository_worker_exited", `Database Worker exited with code ${code}.`));
      }
    });
  }

  initialize(): Promise<void> {
    return this.call("initialize");
  }

  integrityCheck(): Promise<string[]> {
    return this.call("integrityCheck");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.call("close");
    this.closed = true;
    await this.worker.terminate();
  }

  createProject(input: CreateProjectInput): Promise<Project> {
    return this.call("createProject", input);
  }

  findProjectByRoot(rootPath: string): Promise<Project | null> {
    return this.call("findProjectByRoot", rootPath);
  }

  getProject(id: ProjectId): Promise<Project | null> {
    return this.call("getProject", id);
  }

  listProjects(): Promise<Project[]> {
    return this.call("listProjects");
  }

  createTimeline(input: CreateTimelineInput): Promise<Timeline> {
    return this.call("createTimeline", input);
  }

  getTimeline(id: TimelineId): Promise<Timeline | null> {
    return this.call("getTimeline", id);
  }

  listTimelines(projectId: ProjectId): Promise<Timeline[]> {
    return this.call("listTimelines", projectId);
  }

  listTimelineSummaries(projectId: ProjectId, limit?: number): Promise<TimelineSummary[]> {
    return this.call("listTimelineSummaries", projectId, limit);
  }

  listManagedNativeSessions(projectId: ProjectId): Promise<ManagedNativeSession[]> {
    return this.call("listManagedNativeSessions", projectId);
  }

  updateTimelineTitle(
    timelineId: TimelineId,
    title: string,
    titleKind: Timeline["titleKind"],
  ): Promise<Timeline> {
    return this.call("updateTimelineTitle", timelineId, title, titleKind);
  }

  setTimelineRootAndActive(timelineId: TimelineId, momentId: MomentId): Promise<void> {
    return this.call("setTimelineRootAndActive", timelineId, momentId);
  }

  setActiveMoment(timelineId: TimelineId, momentId: MomentId): Promise<void> {
    return this.call("setActiveMoment", timelineId, momentId);
  }

  createExecution(input: CreateExecutionInput): Promise<Execution> {
    return this.call("createExecution", input);
  }

  getExecution(id: ExecutionId): Promise<Execution | null> {
    return this.call("getExecution", id);
  }

  listExecutions(timelineId: TimelineId): Promise<Execution[]> {
    return this.call("listExecutions", timelineId);
  }

  findRunningExecution(timelineId: TimelineId): Promise<Execution | null> {
    return this.call("findRunningExecution", timelineId);
  }

  updateExecution(
    id: ExecutionId,
    patch: {
      status?: ExecutionStatus;
      workspaceId?: WorkspaceId | null;
      nativeSessionId?: string | null;
      exitCode?: number | null;
      endedAt?: number | null;
    },
  ): Promise<Execution> {
    return this.call("updateExecution", id, patch);
  }

  createMoment(input: CreateMomentInput, updateActive?: boolean): Promise<Moment> {
    return this.call("createMoment", input, updateActive);
  }

  getMoment(id: MomentId): Promise<Moment | null> {
    return this.call("getMoment", id);
  }

  resolveMoment(prefix: string, timelineId?: TimelineId): Promise<Moment> {
    return this.call("resolveMoment", prefix, timelineId);
  }

  listMoments(timelineId: TimelineId): Promise<Moment[]> {
    return this.call("listMoments", timelineId);
  }

  getExecutionTip(executionId: ExecutionId): Promise<Moment | null> {
    return this.call("getExecutionTip", executionId);
  }

  createCaptureAttempt(input: CreateCaptureAttemptInput): Promise<CaptureAttempt> {
    return this.call("createCaptureAttempt", input);
  }

  finishCaptureAttempt(
    id: CaptureAttemptId,
    status: Exclude<CaptureAttempt["status"], "preparing">,
    error?: { code: string; message: string },
  ): Promise<CaptureAttempt> {
    return this.call("finishCaptureAttempt", id, status, error);
  }

  listCaptureAttempts(executionId?: ExecutionId): Promise<CaptureAttempt[]> {
    return this.call("listCaptureAttempts", executionId);
  }

  commitCapture(input: CommitCaptureInput): Promise<Moment> {
    return this.call("commitCapture", input);
  }

  createNativeSessionImport(value: NativeSessionImport): Promise<NativeSessionImport> {
    return this.call("createNativeSessionImport", value);
  }

  findNativeSessionImport(agentId: string, sourceSessionId: string): Promise<NativeSessionImport | null> {
    return this.call("findNativeSessionImport", agentId, sourceSessionId);
  }

  getPreference(scope: string, key: string): Promise<string | null> {
    return this.call("getPreference", scope, key);
  }

  setPreference(scope: string, key: string, value: string): Promise<void> {
    return this.call("setPreference", scope, key, value);
  }

  createWorkspace(workspace: Workspace): Promise<Workspace> {
    return this.call("createWorkspace", workspace);
  }

  getWorkspace(id: WorkspaceId): Promise<Workspace | null> {
    return this.call("getWorkspace", id);
  }

  listWorkspaces(projectId?: ProjectId): Promise<Workspace[]> {
    return this.call("listWorkspaces", projectId);
  }

  updateWorkspaceStatus(id: WorkspaceId, status: Workspace["status"]): Promise<void> {
    return this.call("updateWorkspaceStatus", id, status);
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AgentReplayError("repository_closed", "The database repository is closed."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ id, method, args });
    });
  }

  private handleResponse(response: WorkerResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    if (response.error) pending.reject(repositoryError(response.error));
    else pending.resolve(response.result);
  }

  private rejectAll(error: unknown): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

function repositoryError(failure: WorkerFailure): Error {
  const error = failure.code
    ? new AgentReplayError(failure.code, failure.message)
    : new Error(failure.message);
  error.name = failure.name;
  if (failure.stack) error.stack = failure.stack;
  return error;
}
