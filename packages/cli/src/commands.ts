import { lstat, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  AgentReplayError,
  TimelineService,
  shortId,
  type NativeCheckpointEnvelope,
} from "@agent-replay/core";
import { executionLeaseStatus } from "@agent-replay/runtime";
import { maintainStoredObjects, runProcess } from "@agent-replay/storage";
import type { ParsedArgs } from "./args.js";
import { optionString, output } from "./args.js";
import { currentProject, resolveTimeline } from "./context.js";
import { formatTime, renderHistory } from "./render.js";
import type { Services } from "./services.js";

export async function launch(
  services: Services,
  agentId: string,
  parsed: ParsedArgs,
  entrypoint: string,
  captureEntrypoint?: string,
): Promise<void> {
  const result = await services.runtime.startAgent({
    rootPath: resolve(optionString(parsed, "cwd") ?? process.cwd()),
    agentId,
    cliEntrypoint: entrypoint,
    ...(captureEntrypoint ? { captureEntrypoint } : {}),
    ...(optionString(parsed, "timeline") ? { timelineId: optionString(parsed, "timeline")! } : {}),
    ...(optionString(parsed, "from") ? { fromMomentId: optionString(parsed, "from")! } : {}),
    ...(optionString(parsed, "title") ? { title: optionString(parsed, "title")! } : {}),
    ...(optionString(parsed, "prompt") ? { initialPrompt: optionString(parsed, "prompt")! } : {}),
    ...(parsed.passthrough.length > 0 ? { agentArgs: parsed.passthrough } : {}),
    ...(!parsed.options.has("json")
      ? {
          onPrepared: (info: import("@agent-replay/runtime").PreparedExecutionInfo) => {
            console.log(
              [
                `Agent Replay Execution ${shortId(info.executionId)}`,
                `Workspace: ${info.workspacePath}`,
                `Recovery: ${info.recovery?.report.fidelity ?? "new session"}`,
                ...(info.recovery ? [`Reason: ${info.recovery.report.reason}`] : []),
                "",
              ].join("\n"),
            );
          },
        }
      : {}),
  });
  output(
    parsed,
    {
      executionId: result.executionId,
      timelineId: result.timeline.id,
      workspacePath: result.workspacePath,
      exitCode: result.exitCode,
      recovery: result.recovery?.report ?? null,
    },
    `Execution ${shortId(result.executionId)} exited with ${result.exitCode}.\nWorkspace: ${result.workspacePath}`,
  );
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}

export async function listAgents(services: Services, parsed: ParsedArgs): Promise<void> {
  const probes = await Promise.all(services.adapters.list().map((adapter) => adapter.probe()));
  const text = probes
    .map(
      (probe) =>
        `${probe.displayName.padEnd(14)} ${(probe.version ?? "unknown").padEnd(24)} ${probe.ready ? "ready" : "unavailable"}`,
    )
    .join("\n");
  output(parsed, probes, text);
}

export async function doctor(services: Services, parsed: ParsedArgs): Promise<void> {
  const deep = parsed.options.has("deep");
  const probes = await Promise.all(services.adapters.list().map((adapter) => adapter.probe()));
  const git = await runProcess("git", ["--version"], { allowFailure: true });
  const integrity = await services.repository.integrityCheck();
  const failedCaptures = (await services.repository.listCaptureAttempts())
    .filter((attempt) => attempt.status === "failed" || attempt.status === "abandoned")
    .slice(0, 20);
  const diagnostics: Array<{
    component: string;
    level: "ok" | "warning" | "error";
    code?: string;
    message: string;
  }> = [
    { component: "State", level: "ok", message: services.layout.root },
    ...integrity.map((result) => ({
      component: "SQLite",
      level: result === "ok" ? "ok" as const : "error" as const,
      code: "integrity_check",
      message: result,
    })),
    {
      component: "Git",
      level: git.exitCode === 0 ? "ok" : "error",
      code: "git_version",
      message: git.exitCode === 0 ? git.stdout.toString("utf8").trim() : git.stderr.toString("utf8").trim(),
    },
    ...probes.flatMap((probe) =>
      probe.diagnostics.map((item) => ({ component: probe.displayName, ...item })),
    ),
    ...failedCaptures.map((attempt) => ({
        component: `Capture ${shortId(attempt.id)}`,
        level: "warning" as const,
        code: attempt.errorCode ?? "capture_failed",
        message: attempt.errorMessage ?? `capture status=${attempt.status}`,
      })),
  ];
  for (const project of await services.repository.listProjects()) {
    const exists = await lstat(project.snapshotRepoPath).then(() => true).catch(() => false);
    diagnostics.push({
      component: `Snapshot ${shortId(project.id)}`,
      level: exists ? "ok" : "error",
      code: "snapshot_repo",
      message: exists ? project.snapshotRepoPath : `missing: ${project.snapshotRepoPath}`,
    });
    if (exists && deep) {
      const fsck = await runProcess(
        "git",
        ["--git-dir", project.snapshotRepoPath, "fsck", "--no-dangling"],
        { allowFailure: true },
      );
      diagnostics.push({
        component: `Snapshot ${shortId(project.id)}`,
        level: fsck.exitCode === 0 ? "ok" : "error",
        code: "snapshot_fsck",
        message: fsck.exitCode === 0 ? "Git object graph is valid." : fsck.stderr.toString("utf8").trim(),
      });
    }
    for (const workspace of await services.repository.listWorkspaces(project.id)) {
      if (workspace.status !== "ready") continue;
      const workspaceExists = await lstat(workspace.path).then(() => true).catch(() => false);
      if (!workspaceExists) {
        diagnostics.push({
          component: `Workspace ${shortId(workspace.id)}`,
          level: "warning",
          code: "workspace_missing",
          message: `ready workspace is missing: ${workspace.path}`,
        });
      }
    }
    for (const timeline of await services.repository.listTimelines(project.id)) {
      const active = timeline.activeMomentId
        ? await services.repository.getMoment(timeline.activeMomentId)
        : null;
      if (active) {
        const verifyConversation = deep
          ? services.conversations.read(active.conversationRef)
          : services.conversations.tail(active.conversationRef, 1);
        await verifyConversation.catch((error) => {
          diagnostics.push({
            component: `Timeline ${shortId(timeline.id)}`,
            level: "error",
            code: "conversation_corrupt",
            message: error instanceof Error ? error.message : String(error),
          });
        });
        if (active.nativeCheckpointRef) {
          const checkpoint = await services.objects
            .getJson<NativeCheckpointEnvelope>(active.nativeCheckpointRef)
            .catch(() => null);
          const cursor = checkpoint?.cursor !== null && typeof checkpoint?.cursor === "object"
            ? checkpoint.cursor as Record<string, unknown>
            : null;
          const transcriptPath = typeof cursor?.transcriptPath === "string"
            ? cursor.transcriptPath
            : null;
          if (transcriptPath) {
            const nativeExists = await lstat(transcriptPath).then(() => true).catch(() => false);
            if (!nativeExists) {
              diagnostics.push({
                component: `Moment ${shortId(active.id)}`,
                level: "warning",
                code: "native_session_missing",
                message: "Native transcript is missing; normalized rehydration may still be available.",
              });
            }
          }
        }
      }
      const execution = await services.repository.findRunningExecution(timeline.id);
      if (!execution) continue;
      const lease = await executionLeaseStatus(services.layout, execution.id);
      diagnostics.push({
        component: `Execution ${shortId(execution.id)}`,
        level: lease === "alive" ? "ok" : "warning",
        code: "execution_lease",
        message: `database status=${execution.status}, manager lease=${lease}`,
      });
    }
  }
  const text = diagnostics
    .map(
      (item) =>
        `${item.level === "ok" ? "✓" : item.level === "warning" ? "⚠" : "✗"} ${item.component}: ${item.message}`,
    )
    .join("\n");
  output(parsed, diagnostics, text);
  if (diagnostics.some((item) => item.level === "error")) process.exitCode = 1;
}

export async function sessions(services: Services, parsed: ParsedArgs): Promise<void> {
  const project = await currentProject(services, false);
  if (!project) {
    output(parsed, [], "No Agent Replay project for this directory.");
    return;
  }
  const timelines = await services.repository.listTimelines(project.id);
  const rows = (await Promise.all(timelines.map(async (timeline) =>
    (await services.repository.listExecutions(timeline.id)).map((execution) => ({ timeline, execution })),
  ))).flat();
  const text =
    rows.length === 0
      ? "No executions."
      : rows
          .map(
            ({ timeline, execution }) =>
              `${shortId(timeline.id)}  ${shortId(execution.id)}  ${execution.agentId.padEnd(7)} ${execution.status.padEnd(8)} ${formatTime(execution.startedAt)}  ${timeline.title ?? ""}`,
          )
          .join("\n");
  output(parsed, rows, text);
}

export async function history(services: Services, parsed: ParsedArgs): Promise<void> {
  const { timeline } = await resolveTimeline(services, parsed);
  const tree = await new TimelineService(services.repository).tree(timeline.id);
  const moments = await services.repository.listMoments(timeline.id);
  output(
    parsed,
    { timeline, moments },
    await renderHistory(tree, timeline.activeMomentId, services.repository),
  );
}

export async function inspectMoment(services: Services, parsed: ParsedArgs): Promise<void> {
  const prefix = parsed.positionals[1];
  if (!prefix) throw new AgentReplayError("missing_moment", "Usage: agr inspect <moment>");
  const { timeline } = await resolveTimeline(services, parsed);
  const moment = await services.repository.resolveMoment(prefix, timeline.id);
  const execution = await services.repository.getExecution(moment.executionId);
  const manifest = await services.snapshots.readManifest(moment.snapshotRef);
  const targetAgent = optionString(parsed, "agent") ?? execution?.agentId;
  let recovery = null;
  if (targetAgent && execution) {
    if (targetAgent !== execution.agentId) {
      recovery = {
        fidelity: "workspace-only" as const,
        workspace: "exact" as const,
        reason: `Cross-agent continuation from ${execution.agentId} to ${targetAgent} requires rehydration when conversation is available.`,
      };
    } else {
      const checkpoint = moment.nativeCheckpointRef
        ? await services.objects.getJson<NativeCheckpointEnvelope>(moment.nativeCheckpointRef)
        : null;
      recovery = (await services.adapters.get(targetAgent).planRecovery(moment, checkpoint)).report;
    }
  }
  const value = { moment, execution, fileCount: manifest.entries.length, recovery };
  output(
    parsed,
    value,
    [
      `Moment: ${moment.id}`,
      `Parent: ${moment.parentId ?? "root"}`,
      `Agent: ${execution?.agentId ?? "unknown"}`,
      `Created: ${formatTime(moment.createdAt)}`,
      `Files: ${manifest.entries.length}`,
      `Conversation events: ${moment.conversationRef.eventCount}`,
      `Native checkpoint: ${moment.nativeCheckpointRef ? "available" : "unavailable"}`,
      `Recovery${targetAgent ? ` with ${targetAgent}` : ""}: ${recovery?.fidelity ?? "unavailable"}`,
      ...(recovery ? [`Recovery note: ${recovery.reason}`] : []),
      `Snapshot: ${moment.snapshotRef.commitOid}`,
    ].join("\n"),
  );
}

export async function restart(
  services: Services,
  parsed: ParsedArgs,
  entrypoint: string,
  captureEntrypoint?: string,
): Promise<void> {
  const prefix = parsed.positionals[1];
  if (!prefix) {
    throw new AgentReplayError("missing_moment", "Usage: agr restart <moment> [--agent <name>]");
  }
  const { project, timeline } = await resolveTimeline(services, parsed);
  const moment = await services.repository.resolveMoment(prefix, timeline.id);
  const sourceExecution = await services.repository.getExecution(moment.executionId);
  const agentId = optionString(parsed, "agent") ?? sourceExecution?.agentId;
  if (!agentId) throw new AgentReplayError("agent_unknown", "Specify --agent for this Moment.");
  await launch(
    services,
    agentId,
    {
      positionals: [agentId],
      passthrough: parsed.passthrough,
      options: new Map([
        ...parsed.options,
        ["cwd", project.rootPath],
        ["timeline", timeline.id],
        ["from", moment.id],
      ]),
    },
    entrypoint,
    captureEntrypoint,
  );
}

export async function switchMoment(services: Services, parsed: ParsedArgs): Promise<void> {
  const prefix = parsed.positionals[1];
  if (!prefix) throw new AgentReplayError("missing_moment", "Usage: agr switch <moment>");
  const { timeline } = await resolveTimeline(services, parsed);
  const moment = await services.repository.resolveMoment(prefix, timeline.id);
  const updated = await new TimelineService(services.repository).switchActive(timeline.id, moment.id);
  output(parsed, updated, `Current Moment is now ${shortId(moment.id)}. No workspace was changed.`);
}

export async function checkpoint(services: Services, parsed: ParsedArgs): Promise<void> {
  const { timeline } = await resolveTimeline(services, parsed);
  const execution = await services.repository.findRunningExecution(timeline.id);
  if (!execution) {
    throw new AgentReplayError("no_running_execution", "This Timeline has no running Execution.");
  }
  const moment = await services.runtime.captureService.capture(
    execution.id,
    execution.agentId,
    { hook_event_name: "manual" },
    "manual",
  );
  output(parsed, moment, `Created Moment ${shortId(moment.id)}.`);
}

export function config(services: Services, parsed: ParsedArgs): void {
  const value = {
    stateDir: services.layout.root,
    database: services.layout.database,
    configFile: services.layout.config,
    snapshotPolicy: {
      tracked: true,
      nonIgnoredUntracked: true,
      includeIgnored: services.config.snapshot.includeIgnored,
      exclude: services.config.snapshot.exclude,
    },
  };
  output(
    parsed,
    value,
    [
      `State directory: ${value.stateDir}`,
      `Database: ${value.database}`,
      `Config file: ${value.configFile}`,
      `Ignored allowlist: ${value.snapshotPolicy.includeIgnored.join(", ") || "none"}`,
      `Snapshot excludes: ${value.snapshotPolicy.exclude.join(", ") || "none"}`,
    ].join("\n"),
  );
}

export async function garbageCollect(services: Services, parsed: ParsedArgs): Promise<void> {
  const apply = parsed.options.has("apply");
  const workspaces = await services.repository.listWorkspaces();
  const live = workspaces.filter((workspace) => workspace.status !== "orphaned" && workspace.status !== "removed");
  const referenced = new Set(live.map((workspace) => resolve(workspace.path)));
  const candidates: string[] = [];
  for (const projectName of await readdir(services.layout.workspaces).catch(() => [])) {
    const projectPath = join(services.layout.workspaces, projectName);
    for (const executionName of await readdir(projectPath).catch(() => [])) {
      const path = resolve(projectPath, executionName);
      if (!referenced.has(path)) candidates.push(path);
    }
  }
  if (apply) {
    const recordsByPath = new Map(workspaces.map((workspace) => [resolve(workspace.path), workspace]));
    for (const path of candidates) {
      const record = recordsByPath.get(path);
      const project = record ? await services.repository.getProject(record.projectId) : null;
      if (record && project) {
        await services.snapshots.removeWorkspace(project, path);
        await services.repository.updateWorkspaceStatus(record.id, "removed");
      } else {
        await rm(path, { recursive: true, force: true });
      }
    }
  }
  const objectReport = await maintainStoredObjects(
    services.repository,
    services.objects,
    services.layout,
    apply,
  );
  const verb = apply ? "Removed" : "Would remove";
  const objectSummary = [
    `${objectReport.reachableObjects} reachable content objects`,
    `${objectReport.unreachableObjects.length} old unreachable objects${apply ? " quarantined" : ""}`,
    `${objectReport.deletedObjects.length} expired quarantined objects${apply ? " deleted" : ""}`,
    `${objectReport.recoveredPreparedRefs.length} prepared snapshot refs${apply ? " recovered" : " recoverable"}`,
    `${objectReport.removedPreparedRefs.length} stale prepared refs${apply ? " removed" : " removable"}`,
    `${objectReport.staleIndexFiles.length} stale snapshot indexes${apply ? " removed" : " removable"}`,
    `${objectReport.repackedSnapshotRepos.length} snapshot repositories${apply ? " repacked" : " need repacking"}`,
  ].join(", ");
  output(
    parsed,
    { applied: apply, workspaceCandidates: candidates, objects: objectReport },
    candidates.length === 0
      ? `No orphaned workspace directories.\n${objectSummary}`
      : `${verb}:\n${candidates.join("\n")}\n${objectSummary}${apply ? "" : "\nRun agr gc --apply to remove them."}`,
  );
}
