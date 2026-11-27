---
name: delegate-claude-codex
description: >-
  Delegates tasks, code or plan reviews, debugging investigations, and parallel second opinions
  to local Claude Code (`claude`) or OpenAI Codex (`codex`) CLI agents via a unified helper
  script. Use when the user asks to call Claude or Codex as a subagent, get a cross-model
  second opinion, run a Claude/Codex review, or resume a previous Claude/Codex delegation.
---

# Delegate to Claude Code & Codex

Use [delegate.mjs](./scripts/delegate.mjs) (which delegates to the installed `external-swarm` plugin runner at `~/.gemini/config/plugins/external-swarm/scripts/delegate.mjs` on macOS/Linux or `%USERPROFILE%\.gemini\config\plugins\external-swarm\scripts\delegate.mjs` on Windows) to invoke local `claude` and `codex` CLIs safely without hanging stdin, triggering recursive hooks, or polluting the workspace.

## Scope & Guardrails

1. **Preflight & Auto-Install Missing CLIs**: If `claude` or `codex` is not installed yet (or `setup.mjs --verify --json` reports `binaries.claude === null` / `binaries.codex === null` or missing MCP registration), run `node "<pluginDir>/scripts/setup.mjs" --yes --install-clis` (or `--install-claude` / `--install-codex`) to auto-install missing CLIs and register the plugin/MCP bridge, then re-verify. If newly installed CLIs require login, prompt the user once to authenticate (`claude` / `codex login` or API keys) and resume.
2. **Native vs. External Subagents**: Keep Antigravity's native `swarm` / `invoke_subagent` tools for normal Antigravity subagents. Use this skill specifically when delegating to **Claude Code** or **Codex** (or running cross-model reviews/comparisons).
2. **Default to Read-Only**: Always start with `--mode readonly` or `--mode review`. Only pass `--mode write` when the user explicitly asks Claude or Codex to edit files, and keep write scopes separated if multiple agents run concurrently.
3. **Always Pass Target `--cwd`**: Pass `--cwd "<workspace-path>"` so the delegated CLI reads the right repository.
4. **Always Pass `--title`**: Pass `--title "<concise task title>"` so runs appear clearly in the External Swarm task tree.
5. **Prevent Stdin/Shell Issues**: Call `delegate.mjs` via shell command execution and pass `--json` when you need `runId` or `sessionId` for follow-ups (`--resume`). For very large prompts, pass `--prompt -` via stdin.

## Command Patterns

Resolve the helper script path:

```bash
# macOS / Linux
DELEGATE="$HOME/.gemini/config/skills/delegate-claude-codex/scripts/delegate.mjs"
```

```powershell
# Windows (PowerShell)
$DELEGATE = "$env:USERPROFILE\.gemini\config\skills\delegate-claude-codex\scripts\delegate.mjs"
```

### 1. Quick Q&A / Second Opinion (`readonly`)

```bash
node "$DELEGATE" claude --cwd "<repo>" --mode readonly --title "Claude review" --json -- "Review this architecture choice and list risks."
node "$DELEGATE" codex  --cwd "<repo>" --mode readonly --effort high --title "Codex review" --json -- "Review this architecture choice and list risks."
```

### 2. Code or Plan Review (`review`)

```bash
# Review uncommitted working-tree changes
node "$DELEGATE" claude --cwd "<repo>" --mode review --title "Claude uncommitted review" --json
node "$DELEGATE" codex  --cwd "<repo>" --mode review --title "Codex uncommitted review" --json

# Review against a base branch with custom focus
node "$DELEGATE" codex  --cwd "<repo>" --mode review --base main --title "Codex branch review" --json -- "Focus on race conditions and error handling."
node "$DELEGATE" claude --cwd "<repo>" --mode review --base main --title "Claude branch review" --json -- "Focus on race conditions and error handling."
```

### 3. Scoped Implementation / Fix (`write` — only when user requests edits)

```bash
node "$DELEGATE" claude --cwd "<repo>" --mode write --title "Claude fix parser" --json -- "Fix the failing parser edge case and run tests."
node "$DELEGATE" codex  --cwd "<repo>" --mode write --title "Codex fix parser" --json -- "Fix the failing parser edge case and run tests."
```

### 4. Multi-Turn Follow-Up (`--resume`)

Extract `sessionId` (and optionally `runId` as `--parent-run-id`) from the previous `--json` output and pass `--resume`:

```bash
node "$DELEGATE" claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Claude follow-up" --json -- "Explain why approach B is safer."
node "$DELEGATE" codex  --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Codex follow-up" --json -- "Explain why approach B is safer."
```

### 5. Inspect, List, Timeout Controls, Kill, and Clean Up Finished Runs

```bash
node "$DELEGATE" --list --this-chat --json
node "$DELEGATE" --list --json
node "$DELEGATE" --status "<runId>" --json
node "$DELEGATE" --kill "<runId>" --cascade --json

# Inspect or toggle global auto-timeout (default: 3600s / 1 hour; off = unlimited)
node "$DELEGATE" --config --json
node "$DELEGATE" --auto-timeout off --json
node "$DELEGATE" --auto-timeout on --default-timeout 3600 --json
node "$DELEGATE" --disable-timeout "<runId>" --json

# Self-service cleanup of finished/failed/killed/timeout runs (active runs are never deleted)
node "$DELEGATE" --clear-finished --this-chat --json
node "$DELEGATE" --clear-finished --keep-latest 5 --json
node "$DELEGATE" --clear-finished --older-than-hours 24 --json
```

### 6. Parallel Cross-Model Run

Issue two tool calls in the same turn (one for `claude`, one for `codex`, both with `--mode readonly` or `--mode review` and `--json`) and synthesize both answers once complete.

## Conversation Isolation & Bidirectional Mutual Calls (`claude <-> codex`)

Runs launched inside Antigravity automatically record `ANTIGRAVITY_CONVERSATION_ID` (and propagate `EXTERNAL_SWARM_CONVERSATION_ID` to all child runs and follow-ups), keeping each Antigravity conversation isolated by default in the External Swarm panel.

Runs launched through `external-swarm` automatically inject the `external_swarm` MCP bridge (`external_swarm_spawn`, `external_swarm_followup`, `external_swarm_status`, `external_swarm_list`, `external_swarm_kill`, `external_swarm_settings`) and propagate `EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, and `AGY_DELEGATION_DEPTH` so `claude` and `codex` can spawn each other as child nodes in the same task tree (default max depth: `4`, configurable via `AGY_MAX_DELEGATION_DEPTH`).

## Useful Options

- `--model <id>`: Override model.
- `--effort <low|medium|high|xhigh>`: Override reasoning effort.
- `--title "<text>"`: Concise task title displayed on the **External Swarm** side-pane board.
- `--parent-run-id <id>`: Attach run as a child of an existing `runId`.
- `--conversation-id <id>`: Override host conversation ID (auto-detected from `ANTIGRAVITY_CONVERSATION_ID`).
- `--this-chat`: Restrict `--list` or `--clear-finished` to the current Antigravity conversation.
- `--clear-finished` / `--prune`: Clean up finished runs safely without touching active runs (combine with `--this-chat`, `--keep-latest <n>`, `--older-than-hours <n>`, or repeatable `--run-id <id>`).
- `--caller <name>`: Override caller label (`antigravity`, `claude`, `codex`, `cli`, `panel`).
- `--timeout <seconds|off>`: Subprocess timeout (default `3600` / 1 hour, overridable via `--auto-timeout`, `--default-timeout`, or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC`). Pass `--no-timeout` or `--timeout off` for unlimited runtime on a single run. For nested `claude <-> codex` chains, ensure the parent timeout exceeds child timeouts (or disable auto-timeout) or use `wait: false` with `external_swarm_status`.
- `--no-timeout`: Disable automatic timeout for this run (run indefinitely until completion or manual kill).
- `--config` / `--auto-timeout <on|off>` / `--default-timeout <sec>` / `--disable-timeout <runId>`: Inspect or persistently toggle auto-timeout globally, or remove the timeout on an active run.
- `--prompt "<text>"`: Alternative to passing prompt after `--` (use `--prompt -` to read from stdin).
- `--danger-full-access`: Opt-in unsandboxed mode (only when explicitly required).

## External Swarm Side-Pane UI Plugin

Every `delegate.mjs` call automatically registers its run and streams live parsed events into the native Antigravity side-pane UI plugin **`external-swarm`**:

- **Windows**: `%LOCALAPPDATA%\agy-external-swarm\runs`
- **macOS**: `~/Library/Application Support/agy-external-swarm/runs`
- **Linux**: `$XDG_STATE_HOME/agy-external-swarm/runs` (or `~/.local/state/agy-external-swarm/runs`)

When dispatching external CLI subagents while the `external-swarm` plugin is enabled, surface the one-click side-pane pill in your reply (at most once per response):

```markdown
[External Swarm](sidecar://external-swarm/board/)
```

## Verification

Confirm script syntax and basic CLI help:

```bash
node --check "$DELEGATE"
node "$DELEGATE" --help
```
