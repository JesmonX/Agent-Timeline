import { resolve } from "node:path";
import {
  AgentReplayError,
  TimelineService,
  shortId,
  type AgentProbe,
  type Moment,
  type NativeCheckpointEnvelope,
  type NativeSessionSummary,
  type RecoveryReport,
  type Timeline,
} from "@agent-replay/core";
import { detectSource, type SnapshotManifestEntry } from "@agent-replay/storage";
import { currentProject } from "../context.js";
import type { Services } from "../services.js";

export interface ManagedConversationItem {
  kind: "managed";
  timelineId: string;
  title: string;
  agentId: string | null;
  lastActivity: number;
  momentCount: number;
  running: boolean;
}

export interface NativeConversationItem extends NativeSessionSummary {
  kind: "native";
}

export type HomeConversationItem = ManagedConversationItem | NativeConversationItem;

export interface HomeModel {
  rootPath: string;
  projectId: string | null;
  agents: AgentProbe[];
  conversations: HomeConversationItem[];
  diagnostics: string[];
}

export interface TimelineMomentItem {
  id: string;
  treePrefix: string;
  trigger: Moment["trigger"];
  agentId: string;
  createdAt: number;
  active: boolean;
}

export interface TimelineDetailModel {
  timeline: Timeline;
  moments: TimelineMomentItem[];
}

export interface MomentDetailModel {
  momentId: string;
  agentId: string;
  eventCount: number;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
  changedFiles: string[];
  fileCount: number;
  recovery: RecoveryReport | null;
}

export interface LaunchOutcome {
  timelineId: string;
  exitCode: number;
}

export type LanguagePreference = "auto" | "zh-CN" | "en";

export class TuiApplication {
  constructor(
    private readonly services: Services,
    private readonly entrypoint: string,
  ) {}

  async loadHome(): Promise<HomeModel> {
    const detected = await detectSource(process.cwd());
    const existingProject = await currentProject(this.services, false);
    const rootPath = existingProject?.rootPath ?? detected.rootPath;
    const probes = await Promise.all(
      this.services.adapters.list().map((adapter) => adapter.probe()),
    );
    const timelines = existingProject
      ? this.services.repository.listTimelines(existingProject.id)
      : [];
    const managedNativeSessions = new Set<string>();
    const managed = timelines.map((timeline): ManagedConversationItem => {
      const moments = this.services.repository.listMoments(timeline.id);
      const executions = this.services.repository.listExecutions(timeline.id);
      for (const execution of executions) {
        if (execution.nativeSessionId) {
          managedNativeSessions.add(`${execution.agentId}\0${execution.nativeSessionId}`);
        }
      }
      const lastExecution = executions.at(-1) ?? null;
      const lastActivity = Math.max(
        timeline.createdAt,
        ...moments.map((moment) => moment.createdAt),
        ...executions.map((execution) => execution.endedAt ?? execution.startedAt),
      );
      return {
        kind: "managed",
        timelineId: timeline.id,
        title: timeline.title?.trim() || `Timeline ${shortId(timeline.id)}`,
        agentId: lastExecution?.agentId ?? null,
        lastActivity,
        momentCount: moments.length,
        running: this.services.repository.findRunningExecution(timeline.id) !== null,
      };
    });

    const diagnostics: string[] = [];
    const nativeGroups = await Promise.all(
      this.services.adapters.list().map(async (adapter) => {
        const probe = probes.find((candidate) => candidate.agentId === adapter.id);
        if (!probe?.ready || !adapter.sessions) return [];
        try {
          return await withTimeout(
            adapter.sessions.discover({ cwd: rootPath, limit: 50 }),
            5_000,
            `${probe.displayName} session discovery timed out.`,
          );
        } catch (error) {
          diagnostics.push(
            `${probe.displayName}: ${oneLine(error instanceof Error ? error.message : String(error))}`,
          );
          return [];
        }
      }),
    );
    const native = nativeGroups
      .flat()
      .filter((session) => resolve(session.cwd) === resolve(rootPath))
      .filter((session) => {
        if (managedNativeSessions.has(`${session.agentId}\0${session.nativeSessionId}`)) return false;
        return this.services.repository.findNativeSessionImport(
          session.agentId,
          session.nativeSessionId,
        ) === null;
      })
      .map((session): NativeConversationItem => ({ ...session, kind: "native" }));

    return {
      rootPath,
      projectId: existingProject?.id ?? null,
      agents: probes,
      conversations: [...managed, ...native].sort(
        (left, right) => activityTime(right) - activityTime(left),
      ),
      diagnostics,
    };
  }

  loadTimeline(timelineId: string): TimelineDetailModel {
    const timeline = this.services.repository.getTimeline(timelineId);
    if (!timeline) throw new AgentReplayError("timeline_not_found", `Timeline ${timelineId} does not exist.`);
    const root = new TimelineService(this.services.repository).tree(timelineId);
    const moments: TimelineMomentItem[] = [];
    const walk = (
      node: NonNullable<typeof root>,
      prefix: string,
      last: boolean,
      rootNode: boolean,
    ): void => {
      const execution = this.services.repository.getExecution(node.moment.executionId);
      moments.push({
        id: node.moment.id,
        treePrefix: rootNode ? "● " : `${prefix}${last ? "└─" : "├─"} `,
        trigger: node.moment.trigger,
        agentId: execution?.agentId ?? "unknown",
        createdAt: node.moment.createdAt,
        active: node.moment.id === timeline.activeMomentId,
      });
      const childPrefix = rootNode ? "" : `${prefix}${last ? "  " : "│ "}`;
      node.children.forEach((child, index) => {
        walk(child, childPrefix, index === node.children.length - 1, false);
      });
    };
    if (root) walk(root, "", true, true);
    return { timeline, moments };
  }

  async loadMoment(momentId: string): Promise<MomentDetailModel> {
    const moment = this.services.repository.getMoment(momentId);
    if (!moment) throw new AgentReplayError("moment_not_found", `Moment ${momentId} does not exist.`);
    const execution = this.services.repository.getExecution(moment.executionId);
    const messages = (await this.services.conversations.tail(moment.conversationRef, 12))
      .flatMap((event): MomentDetailModel["messages"] => {
        if (event.type === "user.message") return [{ role: "user", text: oneLine(event.text) }];
        if (event.type === "assistant.message") return [{ role: "assistant", text: oneLine(event.text) }];
        return [];
      })
      .slice(-4);
    const manifest = await this.services.snapshots.readManifest(moment.snapshotRef);
    let changedFiles = manifest.entries.map((entry) => entry.path);
    if (moment.parentId) {
      const parent = this.services.repository.getMoment(moment.parentId);
      if (parent) {
        const parentManifest = await this.services.snapshots.readManifest(parent.snapshotRef);
        changedFiles = changedPaths(parentManifest.entries, manifest.entries);
      }
    }
    let recovery: RecoveryReport | null = null;
    if (execution) {
      const checkpoint = moment.nativeCheckpointRef
        ? await this.services.objects.getJson<NativeCheckpointEnvelope>(moment.nativeCheckpointRef)
        : null;
      recovery = (await this.services.adapters
        .get(execution.agentId)
        .planRecovery(moment, checkpoint)).report;
      if (recovery.fidelity === "workspace-only" && moment.conversationRef.eventCount > 0) {
        recovery = { ...recovery, fidelity: "rehydrated" };
      }
    }
    return {
      momentId,
      agentId: execution?.agentId ?? "unknown",
      eventCount: moment.conversationRef.eventCount,
      messages,
      changedFiles: changedFiles.slice(0, 8),
      fileCount: manifest.entries.length,
      recovery,
    };
  }

  async launchNew(rootPath: string, agentId: string): Promise<LaunchOutcome> {
    const result = await this.services.runtime.startAgent({
      rootPath,
      agentId,
      title: temporaryTitle(),
      titleKind: "temporary",
      cliEntrypoint: this.entrypoint,
    });
    return { timelineId: result.timeline.id, exitCode: result.exitCode };
  }

  async continueMoment(timelineId: string, momentId: string, agentId: string): Promise<LaunchOutcome> {
    const timeline = this.services.repository.getTimeline(timelineId);
    if (!timeline) throw new AgentReplayError("timeline_not_found", `Timeline ${timelineId} does not exist.`);
    const project = this.services.repository.getProject(timeline.projectId);
    if (!project) throw new AgentReplayError("project_not_found", "Timeline project is missing.");
    const result = await this.services.runtime.startAgent({
      rootPath: project.rootPath,
      agentId,
      timelineId,
      fromMomentId: momentId,
      cliEntrypoint: this.entrypoint,
    });
    return { timelineId: result.timeline.id, exitCode: result.exitCode };
  }

  async adoptSession(rootPath: string, session: NativeConversationItem): Promise<LaunchOutcome> {
    if (!session.adoptable) {
      throw new AgentReplayError(
        "safe_fork_unavailable",
        session.unavailableReason ?? "This native session cannot be forked safely.",
      );
    }
    const result = await this.services.runtime.adoptNativeSession({
      rootPath,
      agentId: session.agentId,
      nativeSessionRef: session.ref,
      sourceSessionId: session.nativeSessionId,
      title: session.title ?? session.preview ?? `${session.agentId} conversation`,
      cliEntrypoint: this.entrypoint,
    });
    return { timelineId: result.timeline.id, exitCode: result.exitCode };
  }

  switchMoment(timelineId: string, momentId: string): void {
    new TimelineService(this.services.repository).switchActive(timelineId, momentId);
  }

  renameTimeline(timelineId: string, title: string): void {
    const normalized = oneLine(title).slice(0, 120);
    if (!normalized) throw new AgentReplayError("invalid_title", "Timeline title cannot be empty.");
    this.services.repository.updateTimelineTitle(timelineId, normalized, "manual");
  }

  languagePreference(): LanguagePreference {
    const value = this.services.repository.getPreference("global", "ui.language");
    return value === "zh-CN" || value === "en" || value === "auto" ? value : "auto";
  }

  setLanguagePreference(value: LanguagePreference): void {
    this.services.repository.setPreference("global", "ui.language", value);
  }
}

function activityTime(item: HomeConversationItem): number {
  return item.kind === "managed" ? item.lastActivity : item.updatedAt;
}

function temporaryTitle(): string {
  const formatter = new Intl.DateTimeFormat(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `New conversation · ${formatter.format(new Date())}`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function changedPaths(before: SnapshotManifestEntry[], after: SnapshotManifestEntry[]): string[] {
  const oldEntries = new Map(before.map((entry) => [entry.path, `${entry.mode}:${entry.sha256}`]));
  const newEntries = new Map(after.map((entry) => [entry.path, `${entry.mode}:${entry.sha256}`]));
  return [...new Set([...oldEntries.keys(), ...newEntries.keys()])]
    .filter((path) => oldEntries.get(path) !== newEntries.get(path))
    .sort();
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
