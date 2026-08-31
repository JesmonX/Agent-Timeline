import { join } from "node:path";
import type {
  Moment,
  MomentTrigger,
  NativeCheckpointEnvelope,
  StateRepository,
} from "@agent-replay/core";
import { createId, invariant } from "@agent-replay/core";
import { AdapterRegistry } from "@agent-replay/adapters";
import {
  ConversationStore,
  ObjectStore,
  SnapshotEngine,
  stableJson,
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
    const execution = this.repository.getExecution(executionId);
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
    const workspace = execution.workspaceId ? this.repository.getWorkspace(execution.workspaceId) : null;
    invariant(workspace, "workspace_not_found", `Execution ${executionId} has no workspace.`);
    invariant(workspace.status === "ready", "workspace_not_ready", `Workspace ${workspace.id} is ${workspace.status}.`);
    const project = this.repository.getProject(execution.projectId);
    invariant(project, "project_not_found", `Project ${execution.projectId} does not exist.`);

    return withDirectoryLock(join(this.layout.locks, `${project.id}.lock`), async () => {
      const executionTip = this.repository.getExecutionTip(execution.id);
      const parent = executionTip ??
        (execution.startedFromMomentId
          ? this.repository.getMoment(execution.startedFromMomentId)
          : null);
      invariant(parent, "capture_parent_missing", "No parent Moment is available for capture.");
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
        throw new Error(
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
      const sourceExecution = this.repository.getExecution(parent.executionId);
      let capturedEvents = ingested.events;
      if (executionTip === null && sourceExecution?.agentId === execution.agentId) {
        const priorEvents = await this.conversations.read(parent.conversationRef);
        const overlap = suffixPrefixOverlap(
          priorEvents.map(stableJson),
          capturedEvents.map(stableJson),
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
      const conversationRef = await this.conversations.append(parent.conversationRef, events);
      const trigger = forcedTrigger ?? inferTrigger(payload);
      if (ingested.nativeSessionId && !execution.nativeSessionId) {
        this.repository.updateExecution(execution.id, { nativeSessionId: ingested.nativeSessionId });
      }
      if (
        snapshotRef.manifestRef === parent.snapshotRef.manifestRef &&
        conversationRef.manifestRef === parent.conversationRef.manifestRef &&
        trigger !== "manual"
      ) {
        return parent;
      }
      const checkpointRef = ingested.checkpoint
        ? await this.objects.putJson(ingested.checkpoint)
        : parent.nativeCheckpointRef;
      const moment = this.repository.createMoment({
        id: momentId,
        timelineId: execution.timelineId,
        parentId: parent.id,
        executionId: execution.id,
        snapshotRef,
        conversationRef,
        nativeCheckpointRef: checkpointRef,
        trigger,
        createdAt: Date.now(),
      });
      const timeline = this.repository.getTimeline(execution.timelineId);
      if (timeline?.titleKind === "temporary") {
        const firstUserMessage = capturedEvents.find(
          (event) => event.type === "user.message" && event.text.trim(),
        );
        if (firstUserMessage?.type === "user.message") {
          this.repository.updateTimelineTitle(
            timeline.id,
            deriveTitle(firstUserMessage.text),
            "derived",
          );
        }
      }
      return moment;
    });
  }
}

function deriveTitle(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(normalized);
  return characters.length > 60 ? `${characters.slice(0, 59).join("")}…` : normalized;
}

function suffixPrefixOverlap(prior: string[], captured: string[]): number {
  if (prior.length === 0 || captured.length === 0) return 0;
  const prefix = new Array<number>(captured.length).fill(0);
  for (let index = 1; index < captured.length; index += 1) {
    let matched = prefix[index - 1]!;
    while (matched > 0 && captured[index] !== captured[matched]) matched = prefix[matched - 1]!;
    if (captured[index] === captured[matched]) matched += 1;
    prefix[index] = matched;
  }
  let matched = 0;
  for (const event of prior) {
    while (matched > 0 && (matched === captured.length || event !== captured[matched])) {
      matched = prefix[matched - 1]!;
    }
    if (event === captured[matched]) matched += 1;
  }
  return matched;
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
