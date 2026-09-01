import { join } from "node:path";
import {
  createId,
  invariant,
  type AgentAdapter,
  type Moment,
  type Project,
  type RecoveryPlan,
  type RecoveryReport,
  type StateRepository,
  type Timeline,
  type Workspace,
} from "@agent-replay/core";
import { AdapterRegistry, shellCommand } from "@agent-replay/adapters";
import {
  ConversationStore,
  ObjectStore,
  SnapshotEngine,
  detectSource,
  maintainStoredObjects,
  type SnapshotPolicy,
  type StateLayout,
  withDirectoryLock,
} from "@agent-replay/storage";
import { CaptureService } from "./capture-service.js";
import { startCaptureIpcServer, type CaptureIpcServer } from "./capture-ipc.js";
import { ProcessRuntime } from "./process-runtime.js";
import { createHandoffPacket } from "./rehydration.js";
import {
  executionLeaseStatus,
  removeExecutionLease,
  writeExecutionLease,
} from "./execution-lease.js";
import { appendLifecycleLog } from "./lifecycle-log.js";

export interface StartAgentRequest {
  rootPath: string;
  agentId: string;
  timelineId?: string;
  fromMomentId?: string;
  title?: string;
  titleKind?: Timeline["titleKind"];
  initialPrompt?: string;
  agentArgs?: string[];
  cliEntrypoint: string;
  captureEntrypoint?: string;
  onPrepared?: (info: PreparedExecutionInfo) => void | Promise<void>;
  adoption?: {
    sourceSessionId: string;
    checkpoint: import("@agent-replay/core").NativeCheckpointEnvelope;
    report: RecoveryReport;
  };
}

export interface AdoptNativeSessionRequest {
  rootPath: string;
  agentId: string;
  nativeSessionRef: string;
  sourceSessionId: string;
  title: string;
  cliEntrypoint: string;
  captureEntrypoint?: string;
  onPrepared?: (info: PreparedExecutionInfo) => void | Promise<void>;
}

export interface PreparedExecutionInfo {
  executionId: string;
  timelineId: string;
  workspacePath: string;
  recovery: RecoveryPlan | null;
}

export interface StartAgentResult {
  project: Project;
  timeline: Timeline;
  executionId: string;
  workspacePath: string;
  exitCode: number;
  recovery: RecoveryPlan | null;
}

export class RuntimeManager {
  readonly captureService: CaptureService;

  constructor(
    private readonly repository: StateRepository,
    private readonly objects: ObjectStore,
    private readonly conversations: ConversationStore,
    private readonly snapshots: SnapshotEngine,
    private readonly adapters: AdapterRegistry,
    private readonly processes: ProcessRuntime,
    private readonly layout: StateLayout,
    private readonly snapshotPolicy: SnapshotPolicy = { includeIgnored: [], exclude: [] },
  ) {
    this.captureService = new CaptureService(
      repository,
      objects,
      conversations,
      snapshots,
      adapters,
      layout,
      snapshotPolicy,
    );
  }

  async ensureProject(path: string): Promise<Project> {
    const detected = await detectSource(path);
    const existing = await this.repository.findProjectByRoot(detected.rootPath);
    if (existing) return existing;
    const projectId = createId("prj");
    const project = await this.repository.createProject({
      id: projectId,
      rootPath: detected.rootPath,
      sourceKind: detected.sourceKind,
      snapshotRepoPath: join(this.layout.snapshots, `${projectId}.git`),
      createdAt: Date.now(),
    });
    await this.snapshots.initializeSnapshotRepo(project);
    return project;
  }

  async ensureTimeline(
    project: Project,
    timelineId?: string,
    title?: string,
    titleKind: Timeline["titleKind"] = "manual",
  ): Promise<Timeline> {
    if (timelineId) {
      const timeline = await this.repository.getTimeline(timelineId);
      invariant(timeline, "timeline_not_found", `Timeline ${timelineId} does not exist.`);
      invariant(timeline.projectId === project.id, "timeline_wrong_project", "Timeline belongs to another project.");
      return timeline;
    }
    const existing = (await this.repository.listTimelines(project.id))[0];
    if (existing && !title) return existing;
    return this.repository.createTimeline({
      id: createId("tl"),
      projectId: project.id,
      title: title ?? null,
      titleKind,
      createdAt: Date.now(),
    });
  }

  async adoptNativeSession(request: AdoptNativeSessionRequest): Promise<StartAgentResult> {
    const existing = await this.repository.findNativeSessionImport(
      request.agentId,
      request.sourceSessionId,
    );
    invariant(
      existing === null,
      "native_session_imported",
      existing
        ? `This native session is already managed by Timeline ${existing.timelineId}.`
        : "This native session is already managed.",
    );
    const adapter = this.adapters.get(request.agentId);
    const probe = await adapter.probe();
    invariant(probe.ready, "agent_not_ready", `${probe.displayName} is not ready.`);
    invariant(
      adapter.sessions,
      "session_discovery_unavailable",
      `${probe.displayName} does not support native session adoption.`,
    );
    const adoption = await adapter.sessions.planSafeAdoption(
      request.nativeSessionRef,
      (await detectSource(request.rootPath)).rootPath,
    );
    invariant(
      adoption.report.fidelity === "native",
      "safe_fork_unavailable",
      "Native session adoption requires a safe native fork.",
    );
    const cursor = adoption.checkpoint.cursor !== null && typeof adoption.checkpoint.cursor === "object"
      ? adoption.checkpoint.cursor as Record<string, unknown>
      : {};
    const checkpoint = {
      ...adoption.checkpoint,
      cursor: { ...cursor, adoptionBoundary: true },
    };
    return this.startAgent({
      rootPath: request.rootPath,
      agentId: request.agentId,
      title: request.title,
      titleKind: "native",
      cliEntrypoint: request.cliEntrypoint,
      ...(request.captureEntrypoint ? { captureEntrypoint: request.captureEntrypoint } : {}),
      adoption: {
        sourceSessionId: request.sourceSessionId,
        checkpoint,
        report: adoption.report,
      },
      ...(request.onPrepared ? { onPrepared: request.onPrepared } : {}),
    });
  }

  async startAgent(request: StartAgentRequest): Promise<StartAgentResult> {
    const project = await this.ensureProject(request.rootPath);
    const timeline = await this.ensureTimeline(
      project,
      request.timelineId,
      request.title,
      request.titleKind,
    );
    await this.recoverStaleExecution(timeline.id);
    invariant(
      await this.repository.findRunningExecution(timeline.id) === null,
      "timeline_running",
      "This Timeline already has a running Execution.",
    );
    const adapter = this.adapters.get(request.agentId);
    const probe = await adapter.probe();
    invariant(probe.ready && probe.executable, "agent_not_ready", `${probe.displayName} is not ready.`);

    let startingMoment = request.fromMomentId
      ? await this.repository.resolveMoment(request.fromMomentId, timeline.id)
      : timeline.activeMomentId
        ? await this.repository.getMoment(timeline.activeMomentId)
        : null;
    const executionId = createId("exec");
    const execution = await this.repository.createExecution({
      id: executionId,
      projectId: project.id,
      timelineId: timeline.id,
      agentId: adapter.id,
      agentVersion: probe.version ?? "unknown",
      startedFromMomentId: startingMoment?.id ?? null,
      startedAt: Date.now(),
    });

    let captureIpc: CaptureIpcServer | null = null;
    try {
      await writeExecutionLease(this.layout, execution.id);
      await appendLifecycleLog(this.layout, execution.id, "execution.created", {
        timelineId: timeline.id,
        agentId: adapter.id,
        startedFromMomentId: execution.startedFromMomentId,
      }).catch(() => undefined);
      if (!startingMoment) {
        const rootId = createId("mom");
        const snapshotRef = await withDirectoryLock(
          join(this.layout.locks, `${project.id}.lock`),
          () => this.snapshots.capture(
            project,
            project.rootPath,
            rootId,
            null,
            this.snapshotPolicy,
          ),
        );
        const adoptionCheckpointRef = request.adoption
          ? await this.objects.putJson(request.adoption.checkpoint)
          : null;
        startingMoment = await this.repository.createMoment({
          id: rootId,
          timelineId: timeline.id,
          parentId: null,
          executionId: execution.id,
          snapshotRef,
          conversationRef: this.conversations.empty(),
          nativeCheckpointRef: adoptionCheckpointRef,
          trigger: request.adoption ? "adopted" : "root",
          createdAt: Date.now(),
        });
        await this.snapshots
          .finalizeSnapshot(project, startingMoment.id, startingMoment.snapshotRef)
          .catch(() => undefined);
        if (request.adoption) {
          await this.repository.createNativeSessionImport({
            agentId: adapter.id,
            sourceSessionId: request.adoption.sourceSessionId,
            timelineId: timeline.id,
            adoptedAt: Date.now(),
          });
        }
      }

      const workspace = await this.createWorkspace(project, execution.id, startingMoment);
      let recovery = request.adoption
        ? {
            kind: "native" as const,
            checkpoint: request.adoption.checkpoint,
            report: request.adoption.report,
          }
        : await this.recoveryFor(adapter, startingMoment, execution.id);
      if (recovery?.kind === "native" && adapter.prepareNativeRecovery) {
        try {
          recovery = await adapter.prepareNativeRecovery(recovery, workspace.path);
        } catch (error) {
          if (request.adoption) throw error;
          recovery = {
            kind: "workspace-only",
            report: {
              fidelity: "workspace-only",
              workspace: "exact",
              reason: "Native recovery failed capability checks; normalized rehydration will be used.",
            },
          };
        }
      }
      invariant(
        !request.adoption || recovery?.kind === "native",
        "safe_fork_unavailable",
        "Native session adoption could not create a safe fork.",
      );
      if (recovery?.kind === "workspace-only" && startingMoment.conversationRef.eventCount > 0) {
        const sourceExecution = await this.repository.getExecution(startingMoment.executionId);
        const events = await this.conversations.read(startingMoment.conversationRef);
        const packet = await createHandoffPacket(
          this.layout.root,
          execution.id,
          startingMoment,
          sourceExecution?.agentId ?? "unknown",
          adapter.id,
          events,
        );
        recovery = {
          kind: "rehydrated",
          packetPath: packet.packetPath,
          report: {
            fidelity: "rehydrated",
            workspace: "exact",
            reason: recovery.report.reason,
          },
        };
      }

      if (request.captureEntrypoint) {
        captureIpc = await startCaptureIpcServer(
          this.layout,
          execution.id,
          adapter.id,
          (payload) => this.captureService.capture(execution.id, adapter.id, payload),
        );
      }
      const captureCommand = shellCommand(process.execPath, [
        ...process.execArgv,
        request.captureEntrypoint ?? request.cliEntrypoint,
        ...(!request.captureEntrypoint ? ["__capture"] : []),
        "--execution",
        execution.id,
        "--adapter",
        adapter.id,
      ]);
      const launch = await adapter.buildLaunch({
        cwd: workspace.path,
        executionId: execution.id,
        captureCommand,
        recovery,
        ...(request.initialPrompt ? { initialPrompt: request.initialPrompt } : {}),
        passthroughArgs: request.agentArgs ?? [],
        stateDir: this.layout.root,
      });
      if (captureIpc) {
        launch.envPatch.AGENT_REPLAY_CAPTURE_ENDPOINT = captureIpc.endpoint;
        launch.envPatch.AGENT_REPLAY_CAPTURE_TOKEN = captureIpc.token;
        launch.envPatch.AGENT_REPLAY_CAPTURE_LOG = join(this.layout.logs, `capture-${execution.id}.log`);
      }
      await request.onPrepared?.({
        executionId: execution.id,
        timelineId: timeline.id,
        workspacePath: workspace.path,
        recovery,
      });
      await this.repository.updateExecution(execution.id, { status: "running" });
      await appendLifecycleLog(this.layout, execution.id, "execution.running", {
        workspacePath: workspace.path,
        recoveryFidelity: recovery?.report.fidelity ?? null,
      }).catch(() => undefined);
      const exitCode = await this.processes.launch(launch);
      let finalCaptureSucceeded = false;
      await this.captureService
        .capture(execution.id, adapter.id, { hook_event_name: "exit" }, "exit")
        .then(() => {
          finalCaptureSucceeded = true;
        })
        .catch(async (error) => {
          await appendLifecycleLog(this.layout, execution.id, "execution.final_capture_failed", {
            error: error instanceof Error ? error.message : String(error),
          }).catch(() => undefined);
        });
      await this.repository.updateExecution(execution.id, {
        status: exitCode === 0 ? "exited" : "crashed",
        exitCode,
        endedAt: Date.now(),
      });
      await appendLifecycleLog(this.layout, execution.id, "execution.ended", {
        exitCode,
        status: exitCode === 0 ? "exited" : "crashed",
      }).catch(() => undefined);
      if (finalCaptureSucceeded) {
        await this.retainLatestTimelineWorkspace(project, timeline.id, workspace.id);
        await this.runPostExitMaintenance(execution.id);
      }
      return {
        project,
        timeline: (await this.repository.getTimeline(timeline.id))!,
        executionId: execution.id,
        workspacePath: workspace.path,
        exitCode,
        recovery,
      };
    } catch (error) {
      const latest = await this.repository.getExecution(execution.id);
      if (latest?.workspaceId) {
        await this.repository.updateWorkspaceStatus(latest.workspaceId, "orphaned");
      }
      await this.repository.updateExecution(execution.id, {
        status: "crashed",
        exitCode: 1,
        endedAt: Date.now(),
      });
      await appendLifecycleLog(this.layout, execution.id, "execution.failed", {
        error: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
      throw error;
    } finally {
      await captureIpc?.close().catch(() => undefined);
      await removeExecutionLease(this.layout, execution.id).catch(() => undefined);
    }
  }

  private async retainLatestTimelineWorkspace(
    project: Project,
    timelineId: string,
    retainedWorkspaceId: string,
  ): Promise<void> {
    for (const workspace of await this.repository.listWorkspaces(project.id)) {
      if (workspace.id === retainedWorkspaceId || workspace.status !== "ready") continue;
      const owner = await this.repository.getExecution(workspace.executionId);
      if (owner?.timelineId !== timelineId || owner.status === "running" || owner.status === "starting") {
        continue;
      }
      try {
        await this.snapshots.removeWorkspace(project, workspace.path);
        await this.repository.updateWorkspaceStatus(workspace.id, "removed");
      } catch (error) {
        await appendLifecycleLog(this.layout, workspace.executionId, "workspace.retention_failed", {
          error: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      }
    }
  }

  private async runPostExitMaintenance(executionId: string): Promise<void> {
    const lastRun = Number(await this.repository.getPreference("maintenance", "last_auto_run") ?? 0);
    if (Number.isFinite(lastRun) && Date.now() - lastRun < 24 * 60 * 60 * 1000) return;
    let anotherExecutionIsRunning = false;
    for (const project of await this.repository.listProjects()) {
      for (const timeline of await this.repository.listTimelines(project.id)) {
        if (await this.repository.findRunningExecution(timeline.id)) {
          anotherExecutionIsRunning = true;
          break;
        }
      }
      if (anotherExecutionIsRunning) break;
    }
    if (anotherExecutionIsRunning) return;
    try {
      await maintainStoredObjects(this.repository, this.objects, this.layout, true);
      await this.repository.setPreference("maintenance", "last_auto_run", String(Date.now()));
    } catch (error) {
      await appendLifecycleLog(this.layout, executionId, "maintenance.failed", {
        error: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
    }
  }

  private async recoverStaleExecution(timelineId: string): Promise<void> {
    const execution = await this.repository.findRunningExecution(timelineId);
    if (!execution) return;
    const lease = await executionLeaseStatus(this.layout, execution.id);
    const missingAndOld = lease === "missing" && Date.now() - execution.startedAt > 30_000;
    if (lease !== "stale" && !missingAndOld) return;
    await this.repository.updateExecution(execution.id, {
      status: "crashed",
      exitCode: 1,
      endedAt: Date.now(),
    });
    await appendLifecycleLog(this.layout, execution.id, "execution.stale_recovered", {
      lease,
    }).catch(() => undefined);
    await removeExecutionLease(this.layout, execution.id).catch(() => undefined);
  }

  private async createWorkspace(
    project: Project,
    executionId: string,
    moment: Moment,
  ): Promise<Workspace> {
    const workspaceId = createId("ws");
    const path = join(this.layout.workspaces, project.id, executionId);
    const workspace: Workspace = {
      id: workspaceId,
      projectId: project.id,
      executionId,
      path,
      sourceKind: project.sourceKind,
      status: "creating",
      createdAt: Date.now(),
    };
    await this.repository.createWorkspace(workspace);
    await this.repository.updateExecution(executionId, { workspaceId });
    await this.snapshots.finalizeSnapshot(project, moment.id, moment.snapshotRef).catch(() => undefined);
    await this.snapshots.restore(project, moment.snapshotRef, path);
    await this.repository.updateWorkspaceStatus(workspaceId, "ready");
    return { ...workspace, status: "ready" };
  }

  private async recoveryFor(
    adapter: AgentAdapter,
    moment: Moment,
    executionId: string,
  ): Promise<RecoveryPlan | null> {
    const execution = await this.repository.getExecution(executionId);
    if (!execution?.startedFromMomentId) return null;
    const checkpoint = moment.nativeCheckpointRef
      ? await this.objects.getJson<import("@agent-replay/core").NativeCheckpointEnvelope>(
          moment.nativeCheckpointRef,
        )
      : null;
    const sourceExecution = await this.repository.getExecution(moment.executionId);
    if (sourceExecution?.agentId !== adapter.id) {
      return {
        kind: "workspace-only",
        report: {
          fidelity: "workspace-only",
          workspace: "exact",
          reason: `Cross-agent continuation from ${sourceExecution?.agentId ?? "unknown"} to ${adapter.id}.`,
        },
      };
    }
    return adapter.planRecovery(moment, checkpoint);
  }
}
