import { join } from "node:path";
import type {
  Moment,
  MomentTrigger,
  NativeCheckpointEnvelope,
  StateRepository,
} from "@agent-replay/core";
import { AgentReplayError, createId, invariant } from "@agent-replay/core";
import { conversationEventIdentity, suffixPrefixOverlap } from "@agent-replay/core";
import { AdapterRegistry } from "@agent-replay/adapters";
import {
  ConversationStore,
  ObjectStore,
  SnapshotEngine,
  type SnapshotPolicy,
  type StateLayout,
  withDirectoryLock,
} from "@agent-replay/storage";

export class CaptureService {
  constructor(
    private readonly repository: StateRepository,
    private readonly objects: ObjectStore,
    private readonly conversations: ConversationStore,
    private readonly snapshots: SnapshotEngine,
    private readonly adapters: AdapterRegistry,
    private readonly layout: StateLayout,
    private readonly snapshotPolicy: SnapshotPolicy = { includeIgnored: [], exclude: [] },
  ) {}

  async capture(
    executionId: string,
    adapterId: string,
    payload: unknown,
    forcedTrigger?: MomentTrigger,
  ): Promise<Moment> {
    const execution = await this.repository.getExecution(executionId);
    invariant(execution, "execution_not_found", `Execution ${executionId} does not exist.`);
    invariant(
      execution.status === "starting" || execution.status === "running",
      "execution_not_running",
      `Execution ${executionId} is ${execution.status} and cannot record more Moments.`,
    );
    invariant(
      execution.agentId === adapterId,
      "adapter_mismatch",
      `Execution ${executionId} belongs to ${execution.agentId}, not ${adapterId}.`,
    );
    const workspace = execution.workspaceId ? await this.repository.getWorkspace(execution.workspaceId) : null;
    invariant(workspace, "workspace_not_found", `Execution ${executionId} has no workspace.`);
    invariant(workspace.status === "ready", "workspace_not_ready", `Workspace ${workspace.id} is ${workspace.status}.`);
    const project = await this.repository.getProject(execution.projectId);
    invariant(project, "project_not_found", `Project ${execution.projectId} does not exist.`);

    return withDirectoryLock(join(this.layout.locks, `${project.id}.lock`), async () => {
      const executionTip = await this.repository.getExecutionTip(execution.id);
      const parent = executionTip ??
        (execution.startedFromMomentId
          ? await this.repository.getMoment(execution.startedFromMomentId)
          : null);
      invariant(parent, "capture_parent_missing", "No parent Moment is available for capture.");
      const trigger = forcedTrigger ?? inferTrigger(payload);
      const attempt = await this.repository.createCaptureAttempt({
        id: createId("cap"),
        executionId: execution.id,
        parentMomentId: parent.id,
        trigger,
        startedAt: Date.now(),
      });
      try {
        const adapter = this.adapters.get(adapterId);
        const previousCheckpoint = parent.nativeCheckpointRef
          ? await this.objects.getJson<NativeCheckpointEnvelope>(parent.nativeCheckpointRef)
          : null;
        const compatibleCheckpoint =
          previousCheckpoint?.adapterId === adapterId ? previousCheckpoint : null;
        const ingested = await adapter.ingestCaptureEvent(payload, compatibleCheckpoint);
        if (
          execution.nativeSessionId &&
          ingested.nativeSessionId &&
          execution.nativeSessionId !== ingested.nativeSessionId
        ) {
          throw new AgentReplayError(
            "native_session_changed",
            `Native session changed from ${execution.nativeSessionId} to ${ingested.nativeSessionId}; ` +
              "exit the agent and use agr switch/restart instead of native session navigation.",
          );
        }

        const momentId = createId("mom");
        const snapshotRef = await this.snapshots.capture(
          project,
          workspace.path,
          momentId,
          parent.snapshotRef,
          this.snapshotPolicy,
        );
        const sourceExecution = await this.repository.getExecution(parent.executionId);
        let capturedEvents = ingested.events;
        if (executionTip === null && sourceExecution?.agentId === execution.agentId) {
          const priorEvents = await this.conversations.tail(
            parent.conversationRef,
            capturedEvents.length,
          );
          const overlap = suffixPrefixOverlap(
            priorEvents.map(conversationEventIdentity),
            capturedEvents.map(conversationEventIdentity),
          );
          if (overlap > 0) capturedEvents = capturedEvents.slice(overlap);
        }
        const events =
          executionTip === null && sourceExecution && sourceExecution.agentId !== execution.agentId
            ? [
                {
                  type: "handoff.boundary" as const,
                  sourceAgent: sourceExecution.agentId,
                  targetAgent: execution.agentId,
                  sourceMomentId: parent.id,
                  createdAt: Date.now(),
                },
                ...capturedEvents,
              ]
            : capturedEvents;
        const conversationRef = await this.conversations.append(
          parent.conversationRef,
          events,
          ingested.rawDelta,
        );
        const checkpointRef = ingested.checkpoint
          ? await this.objects.putJson(ingested.checkpoint)
          : parent.nativeCheckpointRef;
        if (
          snapshotRef.manifestRef === parent.snapshotRef.manifestRef &&
          conversationRef.manifestRef === parent.conversationRef.manifestRef &&
          checkpointRef === parent.nativeCheckpointRef &&
          trigger !== "manual"
        ) {
          await this.repository.finishCaptureAttempt(attempt.id, "noop");
          return parent;
        }
        const timeline = await this.repository.getTimeline(execution.timelineId);
        const firstUserMessage = timeline?.titleKind === "temporary"
          ? capturedEvents.find((event) => event.type === "user.message" && event.text.trim())
          : undefined;
        const moment = await this.repository.commitCapture({
          attemptId: attempt.id,
          moment: {
            id: momentId,
            timelineId: execution.timelineId,
            parentId: parent.id,
            executionId: execution.id,
            snapshotRef,
            conversationRef,
            nativeCheckpointRef: checkpointRef,
            trigger,
            createdAt: Date.now(),
          },
          ...(ingested.nativeSessionId && !execution.nativeSessionId
            ? { nativeSessionId: ingested.nativeSessionId }
            : {}),
          ...(firstUserMessage?.type === "user.message"
            ? { timelineTitle: { title: deriveTitle(firstUserMessage.text), titleKind: "derived" as const } }
            : {}),
        });
        await this.snapshots.finalizeSnapshot(project, moment.id, moment.snapshotRef).catch(() => undefined);
        return moment;
      } catch (error) {
        const detail = captureError(error);
        await this.repository.finishCaptureAttempt(attempt.id, "failed", detail);
        throw error;
      }
    });
  }
}

function captureError(error: unknown): { code: string; message: string } {
  return {
    code: error instanceof AgentReplayError ? error.code : "capture_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

function deriveTitle(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(normalized);
  return characters.length > 60 ? `${characters.slice(0, 59).join("")}…` : normalized;
}

function inferTrigger(payload: unknown): MomentTrigger {
  const record = payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const event = String(record.hook_event_name ?? record.hookEventName ?? "").toLowerCase();
  if (event.includes("sessionend") || event.includes("session_end") || event.includes("shutdown")) {
    return "exit";
  }
  if (event.includes("interrupt")) return "interrupted";
  return "turn-completed";
}
