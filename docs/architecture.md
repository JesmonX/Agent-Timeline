# Agent Replay V1 architecture

Agent Replay is a history and runtime layer around native coding agents. It does
not implement an LLM loop, authentication, permissions, MCP, or agent tools.

```text
agr TUI / CLI
  │
  ▼
RuntimeManager ───── AgentAdapter ───── Codex / Claude Code / Pi
  │                       │
  ├── TimelineService     └── native hook, extension, or app-server recovery
  ├── CaptureService
  ├── SnapshotEngine ───── Agent Replay-owned bare Git repository
  ├── ConversationStore ── content-addressed JSON objects
  └── StateRepository ──── SQLite
```

## Stable boundaries

The generic core owns `Project`, `Timeline`, `Execution`, and immutable
`Moment` records. A Moment contains an exact `SnapshotRef`, an immutable
`ConversationRef`, and an optional adapter-owned native checkpoint. Every
non-root Moment has one parent in V1; children therefore form a tree.

The adapter boundary is capability-based. Core history code never parses an
agent-specific session directly. Adapters expose probing, launch construction,
capture ingestion, recovery planning, optional native recovery preparation,
and an optional native-session discovery/adoption surface.

The no-argument entrypoint is an Ink TUI backed by an application facade. React
components consume query models and emit typed actions; they do not access
SQLite directly. When an action launches an agent, Ink suspends raw input and
the alternate screen while `RuntimeManager` gives the child inherited terminal
I/O. The manager TUI redraws and refreshes persisted state when the child exits.

## Capture transaction

A completed-turn callback performs these operations under a per-project lock:

1. Resolve the immutable parent Moment.
2. Ingest only the native transcript delta and normalize it.
3. Enumerate and hash the workspace into the snapshot object store.
4. Re-read paths, bytes, Git HEAD, and the Git index to detect concurrent
   mutation during capture.
5. Persist conversation chunks and any native checkpoint by content hash.
6. Insert the new Moment and move the Timeline's active Moment in one SQLite
   transaction.

If code and conversation are unchanged, an automatic callback reuses the
parent. An explicit checkpoint always creates a Moment. Failures may leave
unreferenced content-addressed objects, but cannot mutate a valid Moment or
delete descendants.

## Workspace snapshots

### Git projects

Agent Replay creates one bare Git repository per Project in its own state
directory. Working file bytes are written as blobs and assembled into an
immutable tree and commit. Source HEAD commits are fetched and pinned under a
namespaced internal ref. This makes restoration independent of source branch
deletion, reflog expiry, or garbage collection.

Restoration creates a detached worktree from the Agent Replay bare repository,
materializes the exact recorded file bytes, and reconstructs the ordinary Git
index. The following states remain distinguishable after restore:

- staged versus working-tree content;
- tracked deletions and renames;
- nonignored untracked files;
- executable bits and symbolic links.

The source repository's branch, index, refs, and worktree registry are not used
for managed execution. Unmerged indexes, sparse checkouts, intent-to-add entries,
submodules, and non-file special entries fail closed in V1.

### Non-Git projects

The same content-addressed Git object backend stores directory snapshots, but
restoration creates a plain isolated directory. `.gitignore` rules are honored
as a pragmatic default; empty directories and special filesystem nodes are not
part of V1 snapshots.

## Conversation and recovery

Normalized events are an observation model for history, search, export, and
handoff. They are stored as immutable parent-linked chunks. Native session files
remain owned by their agents.

Recovery fidelity is explicit:

- `native`: exact agent-native resume or fork at the checkpoint;
- `rehydrated`: exact workspace plus a bounded bootstrap and complete normalized
  transcript file for a new native session;
- `workspace-only`: exact code, with no usable conversation context.

Codex uses app-server `thread/fork` with the recorded turn. Pi uses its
`SessionManager` to create a branched session and rewrites the session working
directory to the isolated workspace. Claude Code exposes native resume/fork for
the session tip, but arbitrary historical turn selection falls back to
rehydration. Cross-agent continuation always uses rehydration when conversation
events exist. A `handoff.boundary` event marks the first Moment owned by the new
agent.

If a native fork copies prior transcript entries, prefix de-duplication prevents
them from being appended to the canonical conversation a second time.

## Native session adoption

Adapters may report `rpc`, `sdk`, `local-index`, or `none` session discovery.
Discovery returns bounded metadata for sessions whose canonical cwd exactly
matches the current project. An adapter failure is a diagnostic attached to the
home model and cannot hide AGR-managed Timelines from another adapter.

An unmanaged native session can enter Agent Replay only when its adapter can
create a safe native fork. Adoption captures the current source workspace as an
immutable root Moment, stores a native checkpoint at the source tip, and records
the source identity in `native_session_imports`. The canonical conversation is
empty at this boundary. A one-use adoption marker on the checkpoint removes any
inherited source transcript prefix when the fork first reports its new transcript
path. No Moment is fabricated for activity before AGR participated.

## Process and failure handling

The runtime owns process launch, cwd, environment overlay, inherited terminal
I/O, signal forwarding, exit status, and an execution-manager lease. The native
agent keeps its normal TUI and permission prompts. Only one starting or running
Execution is allowed per Timeline by a partial unique SQLite index.

If launch preparation fails, the Execution becomes `crashed` and a partially
created workspace becomes `orphaned`. If the manager is killed, a later launch
can recognize its stale lease and release the Timeline without deleting the
workspace. `agr gc` is a dry run by default and removes only orphaned or
unreferenced workspace directories when `--apply` is explicit.

Agent-internal session switching or tree navigation is not mapped into the
generic history tree in V1. If a callback unexpectedly changes native session
identity, capture stops rather than fabricating parentage; users exit and use
`agr switch` or `agr restart` instead. Native passthrough arguments that would
override the managed cwd, session, worktree, or capture hooks are rejected.

## Deliberate V1 limits

Agent Replay restores source and conversation state, not the whole machine. It
does not restore running processes, databases, containers, environment
mutations, network state, remote files, API effects, or MCP side effects. It
does not merge histories, coordinate simultaneous writers, manage credentials,
or provide deterministic replay.

The source checkout is never rewound in place. Managed workspaces remain local
and may contain sensitive source and conversation data; users should protect the
state directory like the project itself.
