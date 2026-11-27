# External Swarm (`swarm-claude-codex`)

A self-contained, cross-platform Antigravity plugin and bidirectional stdio MCP bridge that enables **Antigravity**, **Claude Code (`claude`)**, and **OpenAI Codex (`codex`)** to invoke one another as subagents with full live visualization and interactive controls.

- **Zero external npm dependencies** (pure Node.js >= 20 ESM)
- **Cross-platform** (Windows, macOS, Linux)
- **Bundled always-on AI rule (`rules/AGENTS.md`)** that guides Antigravity to use Claude Code & Codex properly and **auto-install missing CLIs / MCP registrations** when absent
- **Bidirectional `claude <-> codex` subagent invocation** with unified parent-child run trees & **per-conversation isolation** (`This chat` / `All chats`)
- **Official-`swarm`-parity side-pane UI** (`Overview`, `Tree`, `Graph`, `Raw`, `Detail` timeline with live running spinner, spawn, follow-up, kill/kill-tree, and main-agent self-service cleanup)

---

## AI Quickstart Prompt (Copy-Paste into Antigravity)

Want your AI assistant to set everything up automatically (including installing missing `claude` / `codex` CLIs)? Paste this into Antigravity:

> Install and set up `https://github.com/teasunning0721/swarm-claude-codex` as an Antigravity plugin (`node scripts/setup.mjs --yes --install-clis`). If `claude` or `codex` CLI is missing on this machine, install it automatically and verify with `node scripts/setup.mjs --verify --json`. Once ready, let me know if any CLI still needs one-time login.

Once installed, the bundled always-on rule (`rules/AGENTS.md`) and skills (`skills/external-swarm`, `skills/delegate-claude-codex`) are automatically loaded by Antigravity so the AI knows how to delegate to Claude Code and Codex, trigger mutual `claude <-> codex` calls, auto-install missing CLIs, isolate runs per chat, and clean up old finished runs.

---

## Requirements

- **Node.js** `>= 20.0.0` (tested on Node 20 / 24)
- **Claude Code CLI** (`claude`) and/or **OpenAI Codex CLI** (`codex`) — can be installed automatically via `node scripts/setup.mjs --yes --install-clis` if missing
- **Antigravity** (optional for standalone CLI/MCP usage; required for the native side-pane UI)

---

## One-Click Installation & Setup

Clone the repository from [https://github.com/teasunning0721/swarm-claude-codex](https://github.com/teasunning0721/swarm-claude-codex) (or download it), then run the cross-platform setup tool:

```bash
git clone https://github.com/teasunning0721/swarm-claude-codex.git
cd swarm-claude-codex
# Register plugin, always-on AI rules, skills, and MCP bridges:
node scripts/setup.mjs --yes

# Or also auto-install missing Claude Code and/or Codex CLIs in one step:
node scripts/setup.mjs --yes --install-clis
```

Preview planned changes without modifying any files first:

```bash
node scripts/setup.mjs --dry-run
```

Verify all registrations (read-only):

```bash
node scripts/setup.mjs --verify
```

Uninstall `external-swarm` registrations cleanly without touching your other plugins or MCP servers:

```bash
node scripts/setup.mjs --uninstall --yes
```

### Setup Options

| Flag | Description |
| --- | --- |
| `-y, --yes` | Non-interactive confirmation (default) |
| `--dry-run` | Print planned changes without writing to disk |
| `--verify` | Verify plugin files, `rules/AGENTS.md`, Antigravity `config.json`, skills, Claude `.claude.json`, and Codex `config.toml` |
| `--uninstall` | Remove `external-swarm` registrations and installed copies |
| `--install-clis` | Auto-install missing Claude Code and/or Codex CLIs using official installers (skips already-installed CLIs) |
| `--install-claude` | Auto-install Claude Code CLI if missing |
| `--install-codex` | Auto-install OpenAI Codex CLI if missing |
| `--link` | Symlink/junction plugin and skills instead of copying |
| `--skip-antigravity` | Skip Antigravity plugin files and `config.json` |
| `--skip-skills` | Skip installing `skills/` into Antigravity skills directory |
| `--skip-claude` | Skip registering `external_swarm` in `~/.claude.json` |
| `--skip-codex` | Skip registering `[mcp_servers.external_swarm]` in `~/.codex/config.toml` |
| `--json` | Emit structured JSON output |

### What `setup.mjs` Registers

1. **Antigravity Plugin & Sidecar**: Copies runtime files to `~/.gemini/config/plugins/external-swarm` (or `%USERPROFILE%\.gemini\config\plugins\external-swarm` on Windows) and merges `plugins["external-swarm"]` + `sidecars["external-swarm/board"]` into `config.json` while preserving all existing settings.
2. **Antigravity Skills**: Installs `external-swarm` and `delegate-claude-codex` into `~/.gemini/config/skills/`.
3. **Claude Code MCP Bridge**: Merges `mcpServers.external_swarm` into `~/.claude.json` (`env: {}` so run directories resolve dynamically at runtime).
4. **Codex MCP Bridge**: Updates `[mcp_servers.external_swarm]` in `~/.codex/config.toml` while preserving comments, top-level keys, and all other tables.

---

## Usage

### 1. CLI Delegation (`scripts/delegate.mjs`)

```bash
# Read-only review with Codex
node scripts/delegate.mjs codex --cwd "<repo>" --mode readonly --effort high --title "Architecture review" --json -- "Review lib/store.mjs for edge cases."

# Scoped write task with Claude Code
node scripts/delegate.mjs claude --cwd "<repo>" --mode write --title "Fix edge case" --json -- "Fix the parser bug and run tests."

# Uncommitted diff review
node scripts/delegate.mjs codex --cwd "<repo>" --mode review --uncommitted --title "Diff review" --json

# Multi-turn follow-up using sessionId
node scripts/delegate.mjs claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Follow-up" --json -- "Summarize remaining risks."

# Inspect tree, run status, toggle auto-timeout (default 1h / off = unlimited), terminate a run tree, or clean up finished runs
node scripts/delegate.mjs --list --this-chat --json
node scripts/delegate.mjs --status "<runId>" --json
node scripts/delegate.mjs --config --json
node scripts/delegate.mjs --auto-timeout off --json
node scripts/delegate.mjs --disable-timeout "<runId>" --json
node scripts/delegate.mjs --kill "<runId>" --cascade --json
node scripts/delegate.mjs --clear-finished --this-chat --json
```

Large prompts can be piped via stdin using `--prompt -`.

### 2. Bidirectional `claude <-> codex` Mutual Calls (Stdio MCP Bridge)

`lib/mcp-server.mjs` implements a dependency-free newline-delimited JSON-RPC 2.0 stdio MCP server exposing 6 tools (prefixed `external_swarm_*` to avoid collisions with built-in plugins):

- `external_swarm_spawn` — Spawn a `claude` or `codex` child run (`wait: true` by default; `wait: false` for async background execution; `noTimeout: true` for unlimited runtime).
- `external_swarm_followup` — Resume an existing run's `sessionId` with a follow-up prompt.
- `external_swarm_status` — Read run metadata and recent timeline events.
- `external_swarm_list` — List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill` — Kill an active run (and optionally all descendant runs via `cascade: true`).
- `external_swarm_settings` — Read or update persistent auto-timeout settings (`autoTimeoutEnabled: false` for unlimited runtime, `defaultTimeoutSec` default `3600`), or disable timeout on a specific active run.

When `scripts/delegate.mjs` or `lib/runner.mjs` spawns `claude` or `codex`, it automatically injects inline MCP overrides (`--mcp-config` / `--allowedTools` for Claude; `-c mcp_servers.external_swarm.*` with `tool_timeout_sec >= 600` and `default_tools_approval_mode="auto"` for Codex) and propagates lineage environment variables:

- `EXTERNAL_SWARM_PARENT_RUN_ID`
- `EXTERNAL_SWARM_ROOT_RUN_ID`
- `EXTERNAL_SWARM_CALLER`
- `AGY_DELEGATION_DEPTH` (default max depth `4`, overridable via `AGY_MAX_DELEGATION_DEPTH`)
- `AGY_SWARM_CONSOLE_DIR`

### 3. Side-Pane Board UI

Open the board from Antigravity via `[External Swarm](sidecar://external-swarm/board/)`:

- **Overview**: Live run cards, status counters, search, and status filters.
- **Tree**: Expandable multi-level parent-child hierarchy (`Antigravity -> Claude <-> Codex`) with rolled-up cost/tokens.
- **Graph**: Interactive SVG call graph with timeline replay controls.
- **Raw**: Live JSON inspection of the tree state.
- **Detail View**: Metadata, collapsible prompt, filterable reasoning/tool/message timeline, parent/child jump links, **Send Follow-up**, and **Kill / Kill Tree** actions.

---

## Cross-Platform Data & Config Paths

| Purpose | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Run store (`runs/`) | `%LOCALAPPDATA%\agy-external-swarm\runs` | `~/Library/Application Support/agy-external-swarm/runs` | `${XDG_STATE_HOME:-~/.local/state}/agy-external-swarm/runs` |
| Antigravity config | `%USERPROFILE%\.gemini\config\config.json` | `~/.gemini/config/config.json` | `~/.gemini/config/config.json` |
| Claude MCP config | `%USERPROFILE%\.claude.json` | `~/.claude.json` | `~/.claude.json` |
| Codex MCP config | `%USERPROFILE%\.codex\config.toml` | `~/.codex/config.toml` | `~/.codex/config.toml` |

Environment overrides:
- `AGY_SWARM_CONSOLE_DIR` — Custom run store root directory
- `ANTIGRAVITY_CONFIG_DIR` — Custom Antigravity config directory
- `CLAUDE_CONFIG_PATH` — Custom `.claude.json` path
- `CODEX_HOME` — Custom `.codex` directory
- `CLAUDE_BIN` / `CODEX_BIN` — Explicit CLI binary overrides
- `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` — Override default subprocess timeout in seconds (default `3600`, or `"off"` / `"infinite"` to disable)
- `EXTERNAL_SWARM_AUTO_TIMEOUT` — Force auto-timeout on/off via environment (`on`/`true`/`1` or `off`/`false`/`0` for unlimited runtime)
- `AGY_MAX_DELEGATION_DEPTH` — Override max recursion depth (default `4`)

---

## Architecture

```text
external-swarm/
├── plugin.json                  # Antigravity plugin manifest
├── package.json                 # Root ESM manifest & scripts (0 npm dependencies)
├── assets/logo.svg              # Plugin icon
├── rules/
│   └── AGENTS.md                # Always-on AI guide: using Claude/Codex + auto-installing missing CLIs
├── lib/
│   ├── paths.mjs                # Cross-platform store/config paths & CLI discovery
│   ├── store.mjs                # Atomic meta.json / events.jsonl, tree rollup, process-tree kill
│   ├── parsers.mjs              # Streaming Claude & Codex JSONL parsers
│   ├── runner.mjs               # Unified CLI spawn/resume runner + MCP injection + depth guard
│   └── mcp-server.mjs           # Dependency-free stdio MCP server (6 external_swarm_* tools)
├── scripts/
│   ├── delegate.mjs             # CLI entrypoint
│   └── setup.mjs                # Cross-platform installer, registration & verifier
├── sidecars/board/
│   ├── sidecar.json             # Sidecar manifest (restart_policy: always)
│   ├── main.mjs                 # HTTP/SSE API server (tree, spawn, follow-up, cascade kill)
│   ├── index.html               # Multi-tab + detail UI
│   ├── styles.css               # Host CSS-token themeable stylesheet
│   ├── graph.js                 # SVG call graph & replay renderer
│   └── app.js                   # Client state, SSE/polling, interactive controls
└── skills/
    ├── external-swarm/          # Consolidated plugin skill
    └── delegate-claude-codex/   # Portable delegation skill & thin wrapper
```

---

## Testing

```bash
# Run unit + integration tests
npm test

# Run unit tests only
npm run test:unit

# Run integration tests only
npm run test:integration
```

All setup and integration tests execute strictly against isolated temporary directories (`mkdtempSync`) and mock CLI stubs — they never touch your real `~/.claude.json`, `~/.codex/config.toml`, or `~/.gemini/config/config.json`.

---

## Troubleshooting

- **`Unable to locate claude/codex executable`**: Ensure `claude` / `codex` is on `PATH` or set `CLAUDE_BIN` / `CODEX_BIN`. Run `node scripts/setup.mjs --verify` to inspect detected binary paths.
- **Sidecar shows stale UI after plugin update**: Restart the `external-swarm/board` sidecar from Antigravity or terminate its Node process so `restart_policy: "always"` relaunches with the updated bundle.
- **Delegation recursion guard triggered**: Default depth limit is `4` (`Antigravity -> Claude -> Codex -> ...`). Increase temporarily with `AGY_MAX_DELEGATION_DEPTH=6` if deeper chains are intentional.
- **Corrupt JSON config reported by `setup.mjs`**: `setup.mjs` refuses to overwrite malformed `.claude.json` or `config.json` files. Fix the JSON syntax error and re-run `node scripts/setup.mjs --yes`.
