import { DatabaseSync } from "node:sqlite";
import {
  AgentReplayError,
  invariant,
  type CreateExecutionInput,
  type CreateMomentInput,
  type CreateProjectInput,
  type CreateTimelineInput,
  type Execution,
  type ExecutionId,
  type ExecutionStatus,
  type Moment,
  type MomentId,
  type NativeSessionImport,
  type Project,
  type ProjectId,
  type StateRepository,
  type Timeline,
  type TimelineId,
  type Workspace,
  type WorkspaceId,
} from "@agent-replay/core";

type Row = Record<string, unknown>;

export class SqliteStateRepository implements StateRepository {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
  }

  initialize(): void {
    this.database.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 10000;

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL UNIQUE,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('git', 'directory')),
        snapshot_repo_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS timelines (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        root_moment_id TEXT,
        active_moment_id TEXT,
        title TEXT,
        title_kind TEXT NOT NULL DEFAULT 'manual',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        timeline_id TEXT NOT NULL REFERENCES timelines(id),
        agent_id TEXT NOT NULL,
        agent_version TEXT NOT NULL,
        started_from_moment_id TEXT,
        workspace_id TEXT,
        native_session_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'exited', 'crashed')),
        exit_code INTEGER,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS one_running_execution_per_timeline
        ON executions(timeline_id)
        WHERE status IN ('starting', 'running');

      CREATE TABLE IF NOT EXISTS moments (
        id TEXT PRIMARY KEY,
        timeline_id TEXT NOT NULL REFERENCES timelines(id),
        parent_id TEXT REFERENCES moments(id),
        execution_id TEXT NOT NULL REFERENCES executions(id),
        snapshot_ref TEXT NOT NULL,
        conversation_ref TEXT NOT NULL,
        native_checkpoint_ref TEXT,
        trigger TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS moments_by_timeline ON moments(timeline_id, created_at);
      CREATE INDEX IF NOT EXISTS moments_by_execution ON moments(execution_id, created_at);

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        execution_id TEXT NOT NULL UNIQUE REFERENCES executions(id),
        path TEXT NOT NULL UNIQUE,
        source_kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'orphaned', 'removed')),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS native_session_imports (
        agent_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        timeline_id TEXT NOT NULL REFERENCES timelines(id),
        adopted_at INTEGER NOT NULL,
        PRIMARY KEY(agent_id, source_session_id)
      );

      CREATE TABLE IF NOT EXISTS preferences (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(scope, key)
      );

      CREATE TRIGGER IF NOT EXISTS moments_are_immutable_update
      BEFORE UPDATE ON moments
      BEGIN
        SELECT RAISE(ABORT, 'moments are immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS moments_are_immutable_delete
      BEFORE DELETE ON moments
      BEGIN
        SELECT RAISE(ABORT, 'moments are immutable');
      END;
    `);
    const timelineColumns = this.database.prepare("PRAGMA table_info(timelines)").all() as Row[];
    if (!timelineColumns.some((column) => column.name === "title_kind")) {
      this.database.exec(
        "ALTER TABLE timelines ADD COLUMN title_kind TEXT NOT NULL DEFAULT 'manual'",
      );
    }
    this.database
      .prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (2, ?)")
      .run(Date.now());
  }

  integrityCheck(): string[] {
    const rows = this.database.prepare("PRAGMA integrity_check").all() as Row[];
    return rows.map((row) => String(row.integrity_check));
  }

  createProject(input: CreateProjectInput): Project {
    this.database
      .prepare(
        `INSERT INTO projects(id, root_path, source_kind, snapshot_repo_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.rootPath, input.sourceKind, input.snapshotRepoPath, input.createdAt);
    return { ...input };
  }

  findProjectByRoot(rootPath: string): Project | null {
    const row = this.database.prepare("SELECT * FROM projects WHERE root_path = ?").get(rootPath) as
      | Row
      | undefined;
    return row ? mapProject(row) : null;
  }

  getProject(id: ProjectId): Project | null {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    return (this.database.prepare("SELECT * FROM projects ORDER BY created_at DESC").all() as Row[]).map(
      mapProject,
    );
  }

  createTimeline(input: CreateTimelineInput): Timeline {
    this.database
      .prepare(
        `INSERT INTO timelines(
          id, project_id, root_moment_id, active_moment_id, title, title_kind, created_at
        ) VALUES (?, ?, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.projectId,
        input.title,
        input.titleKind ?? "manual",
        input.createdAt,
      );
    return {
      ...input,
      titleKind: input.titleKind ?? "manual",
      rootMomentId: null,
      activeMomentId: null,
    };
  }

  getTimeline(id: TimelineId): Timeline | null {
    const row = this.database.prepare("SELECT * FROM timelines WHERE id = ?").get(id) as Row | undefined;
    return row ? mapTimeline(row) : null;
  }

  listTimelines(projectId: ProjectId): Timeline[] {
    return (
      this.database
        .prepare("SELECT * FROM timelines WHERE project_id = ? ORDER BY created_at DESC")
        .all(projectId) as Row[]
    ).map(mapTimeline);
  }

  updateTimelineTitle(
    timelineId: TimelineId,
    title: string,
    titleKind: Timeline["titleKind"],
  ): Timeline {
    const result = this.database
      .prepare("UPDATE timelines SET title = ?, title_kind = ? WHERE id = ?")
      .run(title, titleKind, timelineId);
    invariant(result.changes === 1, "timeline_not_found", `Timeline ${timelineId} does not exist.`);
    return this.getTimeline(timelineId)!;
  }

  setTimelineRootAndActive(timelineId: TimelineId, momentId: MomentId): void {
    const result = this.database
      .prepare(
        `UPDATE timelines SET root_moment_id = ?, active_moment_id = ?
         WHERE id = ? AND root_moment_id IS NULL`,
      )
      .run(momentId, momentId, timelineId);
    invariant(result.changes === 1, "timeline_root_exists", "Timeline already has a root Moment.");
  }

  setActiveMoment(timelineId: TimelineId, momentId: MomentId): void {
    const moment = this.getMoment(momentId);
    invariant(moment, "moment_not_found", `Moment ${momentId} does not exist.`);
    invariant(
      moment.timelineId === timelineId,
      "moment_wrong_timeline",
      `Moment ${momentId} does not belong to Timeline ${timelineId}.`,
    );
    this.database.prepare("UPDATE timelines SET active_moment_id = ? WHERE id = ?").run(momentId, timelineId);
  }

  createExecution(input: CreateExecutionInput): Execution {
    this.database
      .prepare(
        `INSERT INTO executions(
          id, project_id, timeline_id, agent_id, agent_version, started_from_moment_id,
          workspace_id, native_session_id, status, exit_code, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'starting', NULL, ?, NULL)`,
      )
      .run(
        input.id,
        input.projectId,
        input.timelineId,
        input.agentId,
        input.agentVersion,
        input.startedFromMomentId,
        input.startedAt,
      );
    return {
      ...input,
      workspaceId: null,
      nativeSessionId: null,
      status: "starting",
      exitCode: null,
      endedAt: null,
    };
  }

  getExecution(id: ExecutionId): Execution | null {
    const row = this.database.prepare("SELECT * FROM executions WHERE id = ?").get(id) as
      | Row
      | undefined;
    return row ? mapExecution(row) : null;
  }

  listExecutions(timelineId: TimelineId): Execution[] {
    return (
      this.database
        .prepare("SELECT * FROM executions WHERE timeline_id = ? ORDER BY started_at")
        .all(timelineId) as Row[]
    ).map(mapExecution);
  }

  findRunningExecution(timelineId: TimelineId): Execution | null {
    const row = this.database
      .prepare(
        "SELECT * FROM executions WHERE timeline_id = ? AND status IN ('starting', 'running') LIMIT 1",
      )
      .get(timelineId) as Row | undefined;
    return row ? mapExecution(row) : null;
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
  ): Execution {
    const columns: string[] = [];
    const values: (string | number | bigint | null | Uint8Array)[] = [];
    const names: Record<keyof typeof patch, string> = {
      status: "status",
      workspaceId: "workspace_id",
      nativeSessionId: "native_session_id",
      exitCode: "exit_code",
      endedAt: "ended_at",
    };
    for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
      const value = patch[key];
      if (value === undefined) continue;
      columns.push(`${names[key]} = ?`);
      values.push(value);
    }
    invariant(columns.length > 0, "empty_execution_patch", "Execution update was empty.");
    values.push(id);
    this.database.prepare(`UPDATE executions SET ${columns.join(", ")} WHERE id = ?`).run(...values);
    const execution = this.getExecution(id);
    invariant(execution, "execution_not_found", `Execution ${id} does not exist.`);
    return execution;
  }

  createMoment(input: CreateMomentInput, updateActive = true): Moment {
    const timeline = this.getTimeline(input.timelineId);
    invariant(timeline, "timeline_not_found", `Timeline ${input.timelineId} does not exist.`);
    if (input.parentId !== null) {
      const parent = this.getMoment(input.parentId);
      invariant(parent, "moment_parent_missing", `Parent Moment ${input.parentId} does not exist.`);
      invariant(
        parent.timelineId === input.timelineId,
        "moment_parent_wrong_timeline",
        "A Moment parent must belong to the same Timeline.",
      );
    } else {
      invariant(timeline.rootMomentId === null, "timeline_root_exists", "Timeline already has a root Moment.");
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database
        .prepare(
          `INSERT INTO moments(
            id, timeline_id, parent_id, execution_id, snapshot_ref, conversation_ref,
            native_checkpoint_ref, trigger, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.timelineId,
          input.parentId,
          input.executionId,
          JSON.stringify(input.snapshotRef),
          JSON.stringify(input.conversationRef),
          input.nativeCheckpointRef,
          input.trigger,
          input.createdAt,
        );
      if (input.parentId === null) {
        this.database
          .prepare("UPDATE timelines SET root_moment_id = ?, active_moment_id = ? WHERE id = ?")
          .run(input.id, input.id, input.timelineId);
      } else if (updateActive) {
        this.database
          .prepare("UPDATE timelines SET active_moment_id = ? WHERE id = ?")
          .run(input.id, input.timelineId);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return { ...input };
  }

  getMoment(id: MomentId): Moment | null {
    const row = this.database.prepare("SELECT * FROM moments WHERE id = ?").get(id) as Row | undefined;
    return row ? mapMoment(row) : null;
  }

  resolveMoment(prefix: string, timelineId?: TimelineId): Moment {
    const rows = timelineId
      ? (this.database.prepare("SELECT * FROM moments WHERE timeline_id = ?").all(timelineId) as Row[])
      : (this.database.prepare("SELECT * FROM moments").all() as Row[]);
    const matches = rows.map(mapMoment).filter((moment) => {
      const shortPart = moment.id.includes("_") ? moment.id.slice(moment.id.indexOf("_") + 1) : moment.id;
      return moment.id.startsWith(prefix) || shortPart.startsWith(prefix);
    });
    if (matches.length === 0) throw new AgentReplayError("moment_not_found", `No Moment matches ${prefix}.`);
    if (matches.length > 1)
      throw new AgentReplayError("moment_ambiguous", `Moment prefix ${prefix} is ambiguous.`);
    return matches[0]!;
  }

  listMoments(timelineId: TimelineId): Moment[] {
    return (
      this.database
        .prepare("SELECT * FROM moments WHERE timeline_id = ? ORDER BY created_at, id")
        .all(timelineId) as Row[]
    ).map(mapMoment);
  }

  getExecutionTip(executionId: ExecutionId): Moment | null {
    const row = this.database
      .prepare("SELECT * FROM moments WHERE execution_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(executionId) as Row | undefined;
    return row ? mapMoment(row) : null;
  }

  createNativeSessionImport(value: NativeSessionImport): NativeSessionImport {
    this.database
      .prepare(
        `INSERT INTO native_session_imports(agent_id, source_session_id, timeline_id, adopted_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(value.agentId, value.sourceSessionId, value.timelineId, value.adoptedAt);
    return value;
  }

  findNativeSessionImport(agentId: string, sourceSessionId: string): NativeSessionImport | null {
    const row = this.database
      .prepare(
        `SELECT agent_id, source_session_id, timeline_id, adopted_at
         FROM native_session_imports WHERE agent_id = ? AND source_session_id = ?`,
      )
      .get(agentId, sourceSessionId) as Row | undefined;
    return row
      ? {
          agentId: text(row, "agent_id"),
          sourceSessionId: text(row, "source_session_id"),
          timelineId: text(row, "timeline_id"),
          adoptedAt: number(row, "adopted_at"),
        }
      : null;
  }

  getPreference(scope: string, key: string): string | null {
    const row = this.database
      .prepare("SELECT value FROM preferences WHERE scope = ? AND key = ?")
      .get(scope, key) as Row | undefined;
    return row ? text(row, "value") : null;
  }

  setPreference(scope: string, key: string, value: string): void {
    this.database
      .prepare(
        `INSERT INTO preferences(scope, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(scope, key, value, Date.now());
  }

  createWorkspace(workspace: Workspace): Workspace {
    this.database
      .prepare(
        `INSERT INTO workspaces(id, project_id, execution_id, path, source_kind, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workspace.id,
        workspace.projectId,
        workspace.executionId,
        workspace.path,
        workspace.sourceKind,
        workspace.status,
        workspace.createdAt,
      );
    return workspace;
  }

  getWorkspace(id: WorkspaceId): Workspace | null {
    const row = this.database.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      | Row
      | undefined;
    return row ? mapWorkspace(row) : null;
  }

  listWorkspaces(projectId?: ProjectId): Workspace[] {
    const rows = projectId
      ? (this.database.prepare("SELECT * FROM workspaces WHERE project_id = ?").all(projectId) as Row[])
      : (this.database.prepare("SELECT * FROM workspaces").all() as Row[]);
    return rows.map(mapWorkspace);
  }

  updateWorkspaceStatus(id: WorkspaceId, status: Workspace["status"]): void {
    this.database.prepare("UPDATE workspaces SET status = ? WHERE id = ?").run(status, id);
  }
}

function text(row: Row, key: string): string {
  return row[key] as string;
}

function nullableText(row: Row, key: string): string | null {
  return (row[key] as string | null) ?? null;
}

function number(row: Row, key: string): number {
  return row[key] as number;
}

function nullableNumber(row: Row, key: string): number | null {
  return (row[key] as number | null) ?? null;
}

function mapProject(row: Row): Project {
  return {
    id: text(row, "id"),
    rootPath: text(row, "root_path"),
    sourceKind: text(row, "source_kind") as Project["sourceKind"],
    snapshotRepoPath: text(row, "snapshot_repo_path"),
    createdAt: number(row, "created_at"),
  };
}

function mapTimeline(row: Row): Timeline {
  return {
    id: text(row, "id"),
    projectId: text(row, "project_id"),
    rootMomentId: nullableText(row, "root_moment_id"),
    activeMomentId: nullableText(row, "active_moment_id"),
    title: nullableText(row, "title"),
    titleKind: text(row, "title_kind") as Timeline["titleKind"],
    createdAt: number(row, "created_at"),
  };
}

function mapExecution(row: Row): Execution {
  return {
    id: text(row, "id"),
    projectId: text(row, "project_id"),
    timelineId: text(row, "timeline_id"),
    agentId: text(row, "agent_id"),
    agentVersion: text(row, "agent_version"),
    startedFromMomentId: nullableText(row, "started_from_moment_id"),
    workspaceId: nullableText(row, "workspace_id"),
    nativeSessionId: nullableText(row, "native_session_id"),
    status: text(row, "status") as Execution["status"],
    exitCode: nullableNumber(row, "exit_code"),
    startedAt: number(row, "started_at"),
    endedAt: nullableNumber(row, "ended_at"),
  };
}

function mapMoment(row: Row): Moment {
  return {
    id: text(row, "id"),
    timelineId: text(row, "timeline_id"),
    parentId: nullableText(row, "parent_id"),
    executionId: text(row, "execution_id"),
    snapshotRef: JSON.parse(text(row, "snapshot_ref")) as Moment["snapshotRef"],
    conversationRef: JSON.parse(text(row, "conversation_ref")) as Moment["conversationRef"],
    nativeCheckpointRef: nullableText(row, "native_checkpoint_ref") as Moment["nativeCheckpointRef"],
    trigger: text(row, "trigger") as Moment["trigger"],
    createdAt: number(row, "created_at"),
  };
}

function mapWorkspace(row: Row): Workspace {
  return {
    id: text(row, "id"),
    projectId: text(row, "project_id"),
    executionId: text(row, "execution_id"),
    path: text(row, "path"),
    sourceKind: text(row, "source_kind") as Workspace["sourceKind"],
    status: text(row, "status") as Workspace["status"],
    createdAt: number(row, "created_at"),
  };
}
