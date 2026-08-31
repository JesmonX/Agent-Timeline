# Configuration

Agent Replay uses `AGENT_REPLAY_STATE_DIR` when set. Otherwise its local state
directory is:

- Linux: `$XDG_STATE_HOME/agent-replay`, or `~/.local/state/agent-replay`;
- macOS: `~/Library/Application Support/AgentReplay`;
- Windows: `%LOCALAPPDATA%\AgentReplay`.

The directory contains `state.db`, content-addressed objects, bare snapshot
repositories, managed workspaces, integration hooks, logs, locks, and
`config.toml`.

## Snapshot policy

Ignored files are excluded by default because they commonly contain credentials,
large build output, caches, or machine-specific state. Explicit patterns can be
included when a project needs a normally ignored fixture or generated source.

```toml
[snapshot]
include_ignored = [".env.example", "fixtures/generated/**"]
exclude = ["dist/**", "coverage/**"]
```

Patterns use minimatch syntax and forward slashes. `exclude` takes precedence
over `include_ignored`. Unknown sections, keys, or non-string arrays fail closed.

## Executable overrides

Agent discovery uses `PATH`. An exact executable may be selected per adapter:

```bash
export AGENT_REPLAY_CODEX_BIN=/path/to/codex
export AGENT_REPLAY_CLAUDE_BIN=/path/to/claude
export AGENT_REPLAY_PI_BIN=/path/to/pi
```

Authentication remains in each native agent. Agent Replay never copies API keys
or takes ownership of native credential stores.

## TUI preferences

The interface selects Chinese when `LC_ALL`, `LC_MESSAGES`, or `LANG` begins
with `zh`; otherwise it uses English. Press `,` on the TUI home screen to choose
`auto`, `zh-CN`, or `en`. This preference is stored in the local SQLite state,
not in project files or native-agent configuration.
