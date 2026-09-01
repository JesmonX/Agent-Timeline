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
  └── StateRepository ──── async Worker ─── better-sqlite3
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
Adapter probes and native-session discovery use short-lived caches; explicit
refresh bypasses them.

## Capture transaction

A completed-turn callback performs these operations under a per-project lock:

1. Resolve the immutable parent Moment.
2. Ingest only the native transcript delta and normalize it.
3. Update a persistent external shadow Git index and import only missing Git
   objects. Git and plain-directory sources share this indexed tree path.
4. Re-check candidate paths and the working tree; Git sources additionally
   re-check HEAD and the ordinary index to detect concurrent mutation.
5. Persist conversation chunks and any native checkpoint by content hash.
6. Durably pin the snapshot under a prepared ref.
7. Insert the new Moment, move the active Moment, update native-session identity,
   finish the capture attempt, and derive the title in one SQLite transaction.
8. Promote the prepared ref to the immutable Moment namespace. Targeted
   workspace restoration can finish promotion for that Moment; GC performs the
   exhaustive reconciliation pass after a process or power failure.

If code and conversation are unchanged, an automatic callback reuses the
parent. An explicit checkpoint always creates a Moment. Every callback has a
persisted `capture_attempts` record; a failed callback never creates a Moment.
The native hook invokes a small capture client that sends one authenticated
request to a manager-owned loopback IPC server. It does not open SQLite, probe
adapters, or scan snapshot refs on every turn. Failures may leave prepared refs
or unreferenced content-addressed objects, but cannot mutate a valid Moment or
delete descendants.

## Workspace snapshots

### Git projects

Agent Replay creates one bare Git repository per Project in its own state
directory. A persistent shadow index reuses Git's stat cache between captures;
default-policy updates use one tree-wide `git add`, and staged blobs are checked
and imported in batches. Source HEAD commits are fetched and pinned under a
namespaced internal ref. This makes restoration independent of source branch
deletion, reflog expiry, or garbage collection.

Restoration creates a detached worktree from the Agent Replay bare repository,
checks out the recorded tree in one indexed operation, and reconstructs the
ordinary Git index with one batch update. It also seeds the destination's
persistent shadow index from the restored tree, so the first capture in every
new execution retains the stat-cache benefit. The following states remain
distinguishable after restore:

- staged versus working-tree content;
- tracked deletions and renames;
- nonignored untracked files;
- executable bits and symbolic links.

The source repository's branch, index, refs, and worktree registry are not used
for managed execution. Unmerged indexes, sparse checkouts, intent-to-add entries,
submodules, and non-file special entries fail closed in V1.

### Non-Git projects

Non-Git projects use the same bare object repository, persistent shadow index,
batched tree write, and batched checkout as Git projects. Both the index and
object repository live under Agent Replay state: the source directory is not
given a `.git`, and restoration creates a plain isolated directory with no Git
metadata. Root and nested `.gitignore`, `info/exclude`, and global exclude rules
are evaluated hierarchically.

Directory manifests written by this path use snapshot format v2. Existing v1
manifests remain restorable. If a directory contains nested Git metadata,
capture safely falls back to a v1 manifest backed by one streaming
`git fast-import` process, so Git cannot turn the nested repository into a
gitlink; nested `.git` metadata itself is excluded.
Empty directories are not represented, and included special filesystem nodes
fail the capture rather than being silently changed or omitted.

## Conversation and recovery

Normalized events are an observation model for history and handoff, and a future
search/export surface. They are stored as immutable parent-linked chunks. Native
session files remain owned by their agents. Transcript checkpoints include byte
offset and file identity, so normal capture reads only appended JSONL bytes;
legacy line-count cursors migrate with a bounded streaming scan. A cursor commits
only through the last complete newline, so a partially written JSON record is
retried instead of lost. Every complete native byte range is archived by content
hash in the conversation manifest, including reasoning/thinking or unknown
records that are not part of normalized rehydration by default. Tool results
retain native status and error flags when available.

Conversation overlap uses one canonical event identity that intentionally omits
`createdAt`, shared by adoption and capture. Adding adapter timestamps therefore
cannot silently disable de-duplication.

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
workspace. After a successful final capture, only the newest workspace for that
Timeline is retained; capture failure preserves the current workspace for
recovery. Project capture locks use ownership tokens, heartbeats, atomic stale
takeover, and ownership-checked release. A same-host owner is considered live
while its PID exists even if native work delays the JavaScript heartbeat;
remote-host owners still use the heartbeat timeout.

SQLite calls run synchronously only inside a dedicated Worker. The application
surface is asynchronous and exposes explicit close semantics. Ordered schema
migrations run transactionally; an existing database is backed up before a new
migration. Moment short IDs are materialized and indexed, so prefix resolution
does not scan or JSON-parse an entire Timeline.

`agr gc` is a dry run by default. With `--apply` it removes orphaned or
unreferenced workspace directories, quarantines unreachable content objects
older than 24 hours, deletes quarantined objects after seven days, repairs
committed prepared refs, drops stale prepared refs and external index files, and
compacts Git object storage after its loose-object threshold. A bounded
maintenance pass also runs after agent exit when no other execution is active.

Agent-internal session switching or tree navigation is not mapped into the
generic history tree in V1. If a callback unexpectedly changes native session
identity, capture stops rather than fabricating parentage; users exit and use
`agr switch` or `agr restart` instead. Native passthrough arguments that would
override the managed cwd, session, worktree, or capture hooks are rejected.

`agr doctor` performs SQLite integrity, executable, lease, and shallow object
checks by default. `--deep` opts into Git fsck and complete conversation reads.
Physical corruption is detected and reported; V1 crash consistency prevents
new partial Moments but does not reconstruct already damaged Git or SQLite
objects.

## Deliberate V1 limits

Agent Replay restores source and conversation state, not the whole machine. It
does not restore running processes, databases, containers, environment
mutations, network state, remote files, API effects, or MCP side effects. It
does not merge histories, coordinate simultaneous writers, manage credentials,
or provide deterministic replay.

The source checkout is never rewound in place. Managed workspaces remain local
and may contain sensitive source and conversation data; users should protect the
state directory like the project itself.
