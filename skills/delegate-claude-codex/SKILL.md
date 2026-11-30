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

1. **Preflight & Auto-Install Missing CLIs**: If `claude` or `codex` is not installed yet (or `setup.mjs --verify --json` reports `binaries.claude === null` / `binaries.codex === null` or missing plugin/hook/MCP registration), run `node "<pluginDir>/scripts/setup.mjs" --yes --install-clis` (or `--install-claude` / `--install-codex`) to auto-install missing CLIs and register the plugin, hooks, and MCP bridge, then re-verify. If newly installed CLIs require login, prompt the user once to authenticate (`claude` / `codex login` or API keys) and resume.
2. **Native vs. External Subagents**: Keep Antigravity's native `swarm` / `invoke_subagent` tools for normal Antigravity subagents. Use this skill specifically when delegating to **Claude Code** or **Codex** (or running cross-model reviews/comparisons).
3. **Default to Read-Only & Isolate Parallel Writes**: Always start with `--mode readonly` or `--mode review`. Only pass `--mode write` when the user explicitly asks Claude or Codex to edit files. When running multiple `--mode write` subagents concurrently in the same Git repository, pass `--worktree` (CLI) or `worktree: true` (MCP) so each subagent edits an isolated managed branch (`ext-swarm/<runId>`) outside the main working tree.
4. **Always Pass Target `--cwd` and `--title`**: Pass `--cwd "<workspace-path>"` and `--title "<concise task title>"` so the delegated CLI reads the right repository and appears clearly in the External Swarm task tree.
5. **Prefer Event-Driven Waiting Over Polling**: When coordinating async runs, use `delegate.mjs --wait "<runIds>"` or MCP `external_swarm_wait` instead of tight status-polling loops.
6. **Prevent Stdin/Shell Issues**: Call `delegate.mjs` via shell command execution and pass `--json` when you need `runId`, `sessionId`, `worktree`, or `changedFiles`. For very large prompts, pass `--prompt -` via stdin.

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
# Single scoped edit
node "$DELEGATE" claude --cwd "<repo>" --mode write --title "Claude fix parser" --json -- "Fix the failing parser edge case and run tests."

# Parallel write runs in the same Git repo — add --worktree for isolated managed branches
node "$DELEGATE" claude --cwd "<repo>" --mode write --worktree --title "Claude module A" --json -- "Implement module A changes and tests."
node "$DELEGATE" codex  --cwd "<repo>" --mode write --worktree --title "Codex module B" --json -- "Implement module B changes and tests."

# Clean up a managed worktree and branch after reviewing/merging
node "$DELEGATE" --cleanup-worktree "<runId>" --json
```

### 4. Multi-Turn Follow-Up (`--resume`)

Extract `sessionId` (and optionally `runId` as `--parent-run-id`) from the previous `--json` output and pass `--resume` (if the parent run used an uncleaned managed worktree, follow-ups automatically reuse it unless overridden):

```bash
node "$DELEGATE" claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Claude follow-up" --json -- "Explain why approach B is safer."
node "$DELEGATE" codex  --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Codex follow-up" --json -- "Explain why approach B is safer."
```

### 5. Wait, Answer Interactive Questions, Export Reports, Timeout Controls, Kill & Cleanup

```bash
# Event-driven wait for one or more runs (resolves on completion, or on Needs Input in any mode)
node "$DELEGATE" --wait "<runId1>,<runId2>" --wait-mode any --timeout 300 --json
node "$DELEGATE" --wait "<runId1>,<runId2>" --wait-mode all --timeout 600 --json

# Live mid-run steering / interjection into an active running Claude or Codex subagent (zero restart)
node "$DELEGATE" --steer "<runId>" --text "Also check edge case B before finalizing." --json
node "$DELEGATE" --steer "<runId>" --interrupt --text "Stop current step and switch to approach B." --json

# Answer a pending external_swarm_ask question on a Needs Input run
node "$DELEGATE" --answer "<runId>" --text "Proceed with option B" --json

# Export a Markdown report of a run and all its descendants (metadata, worktree, changed files, output)
node "$DELEGATE" --export-md "<runId>"

# Clean up a managed Git worktree (add --force if dirty or unmerged)
node "$DELEGATE" --cleanup-worktree "<runId>" --json

# List, inspect, and terminate runs
node "$DELEGATE" --list --this-chat --json
node "$DELEGATE" --list --json
node "$DELEGATE" --status "<runId>" --json
node "$DELEGATE" --kill "<runId>" --cascade --json

# Inspect or toggle global settings (auto-timeout, context windows, full access, auto-archive)
node "$DELEGATE" --config --json
node "$DELEGATE" --auto-timeout off --json
node "$DELEGATE" --auto-timeout on --default-timeout 3600 --json
node "$DELEGATE" --auto-archive on --json
node "$DELEGATE" --disable-timeout "<runId>" --json

# Archive any leftover completed External Swarm Codex threads in Codex Desktop (human threads untouched)
node "$DELEGATE" --archive-finished --json

# Self-service cleanup of finished/failed/killed/timeout runs (active runs are never deleted)
node "$DELEGATE" --clear-finished --this-chat --json
node "$DELEGATE" --clear-finished --keep-latest 5 --json
node "$DELEGATE" --clear-finished --older-than-hours 24 --json
```

### 6. Parallel Cross-Model Run

Issue two tool calls in the same turn (one for `claude`, one for `codex`, both with `--mode readonly` or `--mode review` and `--json`, or `--mode write --worktree` for isolated parallel edits) and synthesize both answers once complete.

## Conversation Isolation, Lifecycle Hooks & Bidirectional Mutual Calls (`claude <-> codex`)

Runs launched inside Antigravity automatically record `ANTIGRAVITY_CONVERSATION_ID` (and propagate `EXTERNAL_SWARM_CONVERSATION_ID` to all child runs and follow-ups), keeping each Antigravity conversation isolated by default in the External Swarm panel.

Bundled `hooks.json` lifecycle hooks (`PreInvocation` + `Stop`) automatically deliver watermarked, prompt-injection-safe reminders when runs in the current chat need input, newly finish, or remain active before stopping.

Runs launched through `external-swarm` automatically inject the **10-tool** `external_swarm` MCP bridge (`external_swarm_spawn`, `external_swarm_followup`, `external_swarm_steer`, `external_swarm_wait`, `external_swarm_note`, `external_swarm_ask`, `external_swarm_status`, `external_swarm_list`, `external_swarm_kill`, `external_swarm_settings`) and propagate `EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, and `AGY_DELEGATION_DEPTH` so `claude` and `codex` can collaborate cleanly as child nodes in the same task tree (default max depth: `4`, configurable via `AGY_MAX_DELEGATION_DEPTH`).

## Useful Options

- `--model <id>`: Override model (non-Haiku Claude models automatically receive `[1m]` when 1M context is active).
- `--effort <low|medium|high|xhigh>`: Override reasoning effort.
- `--service-tier <fast|priority|flex|default>` / `--fast` / `--no-fast`: Override Codex speed tier (`--fast` enables Fast/priority speed tier; inherited automatically on follow-ups).
- `--archive` / `--no-archive` / `--auto-archive <on|off>` / `--archive-finished`: Control automatic Codex session archiving (enabled by default; follow-ups auto-unarchive and re-archive seamlessly).
- `--context <size>` / `--autocompact <tokens>`: Override per-run context window (defaults: Claude `1m` with `--autocompact 1M`, Codex `666000` with `580000` auto-compact; pass `default` / `0` for native CLI defaults).
- `--full-access` / `--danger-full-access` / `--sandboxed` (`--no-full-access`): Full Access (`bypassPermissions` for Claude; `danger-full-access` + `approval_policy="never"` for Codex) is enabled by default; pass `--sandboxed` for a restricted sandboxed run.
- `--chrome` / `--no-chrome` / `--no-official-plugins`: Browser control (`--chrome` on Claude, official browser/computer-use/plugin feature flags + `chrome-devtools` MCP bridging/auto-approval on Codex) is enabled by default; opt out per run if needed.
- `--title "<text>"`: Concise task title displayed on the **External Swarm** side-pane board.
- `--worktree`: Run in an isolated managed Git worktree (`ext-swarm/<runId>` under `<swarmRoot>/worktrees/<runId>`) — recommended for parallel `--mode write` runs in the same Git repo.
- `--wait <runId[,runId2]>` / `--wait-mode <any|all>`: Event-driven wait for runs to finish (or enter `Needs Input` in `any` mode) instead of tight polling loops.
- `--answer <runId> --text "<reply>"` (or `-- "<reply>"`): Submit an answer to a run waiting on `external_swarm_ask`.
- `--cleanup-worktree <runId> [--force]`: Remove a managed Git worktree and delete its branch.
- `--export-md <runId>`: Print a Markdown summary report for the run tree.
- `--parent-run-id <id>`: Attach run as a child of an existing `runId`.
- `--conversation-id <id>`: Override host conversation ID (auto-detected from `ANTIGRAVITY_CONVERSATION_ID`).
- `--this-chat`: Restrict `--list` or `--clear-finished` to the current Antigravity conversation.
- `--clear-finished` / `--prune`: Clean up finished runs safely without touching active runs (combine with `--this-chat`, `--keep-latest <n>`, `--older-than-hours <n>`, or repeatable `--run-id <id>`).
- `--caller <name>`: Override caller label (`antigravity`, `claude`, `codex`, `cli`, `panel`).
- `--timeout <seconds|off>`: Subprocess timeout (default `3600` / 1 hour, overridable via `--auto-timeout`, `--default-timeout`, or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC`). Pass `--no-timeout` or `--timeout off` for unlimited runtime on a single run. For nested `claude <-> codex` chains, ensure the parent timeout exceeds child timeouts (or disable auto-timeout) or use `wait: false` with `external_swarm_wait`.
- `--no-timeout`: Disable automatic timeout for this run (run indefinitely until completion or manual kill).
- `--config` / `--auto-timeout <on|off>` / `--default-timeout <sec>` / `--claude-context <size>` / `--codex-context <tokens>` / `--codex-autocompact <tokens>` / `--full-access-default <on|off>` / `--claude-chrome <on|off>` / `--official-plugins <on|off>` / `--disable-timeout <runId>`: Inspect or persistently configure global defaults, or remove the timeout on an active run.
- `--prompt "<text>"`: Alternative to passing prompt after `--` (use `--prompt -` to read from stdin).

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
