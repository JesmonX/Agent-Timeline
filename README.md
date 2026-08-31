# Agent Replay

Agent Replay is a local-first runtime and history manager for coding agents.
It launches native Codex, Claude Code, and Pi terminal sessions through the
`agr` command while recording recoverable workspace-and-conversation Moments
as an immutable tree.

The V1 implementation supports Git and non-Git projects, exact isolated
workspace restoration, native or rehydrated conversation recovery, history
navigation, diagnostics, and conservative garbage collection. See
[Architecture](docs/architecture.md) for its contracts and limitations.

## Quick start

```bash
pnpm install
pnpm build

# Open the project dashboard. No agent or session flags are needed.
pnpm agr

# Optional one-time install: expose the built CLI as `agr` on this machine.
npm install --global .
agr
```

The default full-screen TUI is recent-conversation first. From it you can:

- create a conversation and select any ready agent;
- inspect an existing Timeline and its Moment tree;
- continue the current Moment or restart from a historical Moment;
- switch agents for a cross-agent handoff;
- discover native Codex, Claude Code, and Pi sessions for the current project;
- safely fork a native session and let AGR manage only the new continuation.

The native agent keeps its own terminal UI. Agent Replay temporarily hands over
the terminal during execution and returns to the same conversation after the
agent exits. Press `?` in the TUI for shortcuts; use `,` to select automatic,
Chinese, or English interface text.

Advanced commands remain available for scripts and direct operation:

```bash
pnpm agr codex --title "auth-refactor"

# Navigate immutable history.
pnpm agr history
pnpm agr inspect <moment>
pnpm agr restart <moment>
pnpm agr restart <moment> --agent claude
pnpm agr switch <moment>
```

`agr switch` changes only the Timeline's active selection. It never rewrites
the source checkout or an existing managed workspace. Every launch executes in
a newly restored workspace beneath Agent Replay's state directory.

## Recovery fidelity

| Adapter | Exact native recovery | Historical fallback |
| --- | --- | --- |
| Codex | Fork through the recorded turn with app-server | Rehydrated normalized context |
| Claude Code | Native fork while the Moment is still the native session tip | Rehydrated normalized context |
| Pi | Native branched session through the recorded entry | Rehydrated normalized context |

Cross-agent continuation is always labeled as rehydration, never as native
resume. `agr inspect <moment> --agent <name>` reports the expected fidelity.

Native sessions shown as "unmanaged" are metadata and summary entrypoints, not
retroactive AGR history. Adoption requires a native fork. The source session is
left untouched, the current project state becomes an `adopted` root Moment, and
only events after that boundary enter Agent Replay's canonical conversation.

## Snapshot policy

Git snapshots preserve tracked files, nonignored untracked files, executable
bits, symlinks, HEAD, and the ordinary Git index. Agent Replay stores all
required Git objects in its own bare repository, so it does not create refs or
worktrees in the source repository. Ignored files are excluded unless explicitly
allowlisted in `config.toml`; see [Configuration](docs/configuration.md).

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm agr --help
```

Node.js 22.13 or newer and Git are required. Git and non-Git source directories
are both supported; source directories are never used as agent execution
workspaces.
