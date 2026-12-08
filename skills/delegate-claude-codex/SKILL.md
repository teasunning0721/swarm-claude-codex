---
name: delegate-claude-codex
description: >-
  Delegates tasks, code or plan reviews, debugging investigations, and parallel second opinions
  to 6 local AI CLI agents — Claude Code (`claude`), OpenAI Codex (`codex`), Antigravity CLI
  (`agy`), MiniMax Code (`minimax`/`mcode`), DeepSeek Harness (`dsh`), and Kimi Code (`kimi`) —
  via a unified helper script (`delegate.mjs`). Use when the user asks to call Claude, Codex,
  AGY, MiniMax, DeepSeek/DSH, or Kimi as a subagent, get a cross-model second opinion, run a
  multi-CLI review, manage enabled providers, or resume a previous delegation.
---

# Delegate to External AI CLIs (6-Provider Runner · v2.4.0)

Use [delegate.mjs](./scripts/delegate.mjs) (which delegates to the installed `external-swarm` plugin runner at `~/.gemini/config/plugins/external-swarm/scripts/delegate.mjs` on macOS/Linux or `%USERPROFILE%\.gemini\config\plugins\external-swarm\scripts\delegate.mjs` on Windows) to invoke local **`claude`**, **`codex`**, **`agy`**, **`minimax`**, **`dsh`**, and **`kimi`** CLIs safely without hanging stdin, triggering recursive hooks, or polluting the workspace.

## Supported AI CLIs

| Canonical ID | Aliases | Binary & Env Overrides | Readonly Mode | Key Behavior & Notes |
| --- | --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `claude` (`CLAUDE_BIN`) | `native` | 1M context default, `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `codex` (`CODEX_BIN`, `CODEX_HOME`) | `native` | 666K context default, `--fast` / `--no-fast` speed tiers + Codex-only Default Fast Mode (`defaultServiceTier: "fast"`), auto-archive threads, live mid-run steering (`codex-app-server`), per-run MCP, efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `agy` (`AGY_BIN`, `ANTIGRAVITY_CONFIG_DIR`) | `native` (`--mode plan`) | Cross-harness CLI (`--conversation` resume, effort-slug conflict guard, `stream-json` stdin for >20KB prompts or injected host context). Caller label `antigravity` remains distinct for the App host. Shared `~/.gemini/config/mcp_config.json` MCP sync requires explicit confirmation (`--setup-agy-mcp`). |
| `minimax` | `mcode`, `minimax-code` | `mcode` (`MINIMAX_BIN` / `MCODE_BIN`, `MINIMAX_DATA_DIR`) | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) on Windows; supports `exec review` (stays on guarded user channel when host context is injected), stdin prompt, `--session` resume. Readonly mode uses prompt guardrails only (no native write lock). |
| `dsh` | `deepseek`, `deepseek-harness` | `dsh` (`DSH_BIN`, `DSH_HOME`, `DSH_BASE`) | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (strict `EXTERNAL_SWARM_*` + `AGY_*` env allowlist, deleted on exit). Setting `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`). Resume (`--session-id`) requires matching `--cwd` and `--mode`. Supports non-PATH installs via `DSH_BIN`/`DSH_HOME` or `--set-agent-bin`/`--set-agent-home`. |
| `kimi` | `kimi-code`, `kimi-cli` | `kimi` (`KIMI_BIN`, `KIMI_CODE_HOME`) | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` guard (never passes `-y`/`--yolo`/`--auto`/`--plan` with `-p`; never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs apply an ephemeral `--agent-file` (`[Read, Grep, Glob, mcp__external_swarm__*]`); `-S` resume falls back to `prompt-only`. Prompts >20KB or with injected host context hand off via file rather than `argv`. |

## Scope & Guardrails

1. **Preflight, Doctor & Setup**: Run `node "$DELEGATE" --agents --json`, `node "$DELEGATE" --doctor --json` (add `[agent] --live` for an isolated connectivity probe that strips `defaultEffort`/`defaultServiceTier` and sets `includeHostContext: false`), or `node "<pluginDir>/scripts/setup.mjs" --verify --json` to check installed binaries, versions, enabled states, default invocation profiles, and Harness MCP registrations across all 6 CLIs. Run `node "<pluginDir>/scripts/setup.mjs" --yes` to repair registrations and auto-sync MCP for already-installed `minimax`, `kimi`, and `dsh` (add `--setup-agy-mcp` to explicitly confirm syncing shared `~/.gemini/config/mcp_config.json` for `agy`, or `--install-clis` to auto-install missing Claude/Codex). If newly installed CLIs require login, prompt the user once to authenticate and resume.
2. **Native vs. External Subagents**: Keep Antigravity's native `swarm` / `invoke_subagent` tools for ordinary Antigravity subagents. Use this skill specifically when delegating to external AI CLIs (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`) or running cross-model reviews/comparisons.
3. **Default to Read-Only & Isolate Parallel Writes**: Start with `--mode readonly` or `--mode review`. Only pass `--mode write` when the user explicitly asks the subagent to edit files. Note that `minimax` (`experimental`) and `kimi` resumed readonly runs use `prompt-only` readonly guardrails — review `changedFiles` if running against sensitive repos. When running multiple `--mode write` subagents concurrently in the same Git repository, pass `--worktree` (CLI) or `worktree: true` (MCP) so each edits an isolated managed branch (`ext-swarm/<runId>`).
4. **Always Pass Target `--cwd` and `--title`**: Pass `--cwd "<workspace-path>"` and `--title "<concise task title>"` so the delegated CLI reads the right repository and appears clearly in the External Swarm task tree.
5. **Respect Provider Activation, Host Context & Security Boundaries**: Disabled providers fail fast on spawn/follow-up with `AGENT_DISABLED` (HTTP `409`), while existing runs remain inspectable/killable. Host context bridging is enabled by default (`hostContextEnabled: true`; 4 configurable sources: `workspaceInstructions`, `hostMemory`, `sessionHistory`, `siblingRuns`, secret-redacted and wrapped in `<host_context trust="reference-only">`; nested `depth > 0` runs never forward `hostMemory`/`sessionHistory`) — pass `--no-host-context` or `EXTERNAL_SWARM_HOST_CONTEXT=0` to opt out. MCP `external_swarm_settings` returns read-only `hostContextEnabled`/`hostContextSources` and the live 6-provider `agents[]` matrix (`defaultModelSource`, `defaultEffort`, `defaultServiceTier`), and may toggle `enabledAgents` only — it cannot modify or reset `agentOverrides`, `hostContextEnabled`, or `hostContextSources`. MCP `external_swarm_spawn.includeHostContext` supports one-way opt-out (`false`) only. Configure default profiles, path overrides, and host context locally via `delegate.mjs` or the Sidecar UI Providers modal.
6. **Prefer Event-Driven Waiting Over Polling**: Use `delegate.mjs --wait "<runIds>"` or MCP `external_swarm_wait` instead of tight `--status` polling loops.
7. **Prevent Stdin/Shell Issues**: Call `delegate.mjs` with `--json` to capture `runId`, `sessionId`, `worktree`, `changedFiles`, and structured `SwarmError` codes. For very large prompts, pipe via stdin with `--prompt -`.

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
node "$DELEGATE" claude  --cwd "<repo>" --mode readonly --title "Claude review" --json -- "Review this architecture choice and list risks."
node "$DELEGATE" codex   --cwd "<repo>" --mode readonly --effort high --fast --title "Codex review" --json -- "Review this architecture choice and list risks."
node "$DELEGATE" agy     --cwd "<repo>" --mode readonly --title "AGY plan check" --json -- "Review this migration plan and flag edge cases."
node "$DELEGATE" dsh     --cwd "<repo>" --mode readonly --title "DSH deep review" --json -- "Inspect concurrency and locking invariants."
node "$DELEGATE" kimi    --cwd "<repo>" --mode readonly --title "Kimi audit" --json -- "Audit error paths and boundary conditions."
node "$DELEGATE" minimax --cwd "<repo>" --mode readonly --title "MiniMax check" --json -- "Review API naming and docs clarity (read-only)."
```

### 2. Code or Plan Review (`review`)

```bash
# Review uncommitted working-tree changes
node "$DELEGATE" claude  --cwd "<repo>" --mode review --title "Claude uncommitted review" --json
node "$DELEGATE" codex   --cwd "<repo>" --mode review --title "Codex uncommitted review" --json
node "$DELEGATE" minimax --cwd "<repo>" --mode review --title "MiniMax uncommitted review" --json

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

Extract `sessionId` (and optionally `runId` as `--parent-run-id`) from the previous `--json` output and pass `--resume` (uncleaned managed worktrees are reused automatically; for `dsh`, `--cwd` and `--mode` must match the original run):

```bash
node "$DELEGATE" claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Claude follow-up" --json -- "Explain why approach B is safer."
node "$DELEGATE" codex  --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Codex follow-up" --json -- "Explain why approach B is safer."
node "$DELEGATE" dsh    --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "DSH follow-up" --json -- "Double-check edge case C."
node "$DELEGATE" kimi   --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Kimi follow-up" --json -- "Summarize remaining risks."
```

### 5. Provider Activation, Default Invocation Profiles, Health Doctor & Overrides

```bash
# List all 6 providers with availability, enabled state/source, default model/source/effort/tier, models, and Harness MCP status
node "$DELEGATE" --agents --json

# Run health diagnostics (checks enabled providers by default; pass an agent ID and/or --live for isolated connectivity probe)
node "$DELEGATE" --doctor --json
node "$DELEGATE" --doctor kimi --live --json

# Enable or disable providers persistently (at least 1 must stay enabled)
node "$DELEGATE" --disable-agent minimax --json
node "$DELEGATE" --enable-agent kimi --json

# Configure per-provider default invocation profiles (model, effort, Codex-only Fast mode; use "<id>=" or "codex=off" to clear)
node "$DELEGATE" --set-agent-model codex="gpt-6.2-sol" --json
node "$DELEGATE" --set-agent-effort codex=xhigh --json
node "$DELEGATE" --set-agent-fast codex=on --json
node "$DELEGATE" --set-agent-model kimi="kimi-code/k3.1-pro" --json

# Configure non-PATH installations (e.g., custom dsh checkout)
node "$DELEGATE" --set-agent-bin dsh="<DSH_DIR>/node_modules/@deepseek-ai/dsh/lib/bin.js" --json
node "$DELEGATE" --set-agent-home dsh="<DSH_HOME>" --json
node "$DELEGATE" --set-agent-profile dsh="<profile>" --json

# Toggle persistent cross-harness host context bridging (default: on)
node "$DELEGATE" --host-context off --json
node "$DELEGATE" --host-context on --json
```

Codex Default Fast Mode (`defaultServiceTier: "fast"`) is Codex-only and auto-applies **only when the effective model is empty or equals `defaultModel`**; explicit switches to another model do not silently inherit Fast. Pass `--no-fast` (or MCP/API `serviceTier: "default"`) to disable Fast for a run (persisted and inherited by follow-ups). On `dsh`, setting `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from your DSH profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`).

You can also override settings temporarily via environment variables without modifying `settings.json`: `EXTERNAL_SWARM_ENABLED_AGENTS=claude,codex,kimi` (`enabledSource: "env"`) and `EXTERNAL_SWARM_HOST_CONTEXT=0|1` (`hostContextSource: "env"`).

### 6. Wait, Steer, Answer Questions, Export Reports, Timeout Controls, Kill & Cleanup

```bash
# Event-driven wait for one or more runs (resolves on completion, or on Needs Input in any mode)
node "$DELEGATE" --wait "<runId1>,<runId2>" --wait-mode any --timeout 300 --json
node "$DELEGATE" --wait "<runId1>,<runId2>" --wait-mode all --timeout 600 --json

# Live mid-run steering / interjection into an active running subagent (reports deliveryMode: live | inbox | unreachable)
node "$DELEGATE" --steer "<runId>" --text "Also check edge case B before finalizing." --json
node "$DELEGATE" --steer "<runId>" --interrupt --text "Stop current step and switch to approach B." --json

# Answer a pending external_swarm_ask question on a Needs Input run
node "$DELEGATE" --answer "<runId>" --text "Proceed with option B" --json

# Export a Markdown report of a run and all its descendants
node "$DELEGATE" --export-md "<runId>"

# Clean up a managed Git worktree (add --force if dirty or unmerged)
node "$DELEGATE" --cleanup-worktree "<runId>" --json

# List, inspect, and terminate runs
node "$DELEGATE" --list --this-chat --json
node "$DELEGATE" --list --json
node "$DELEGATE" --status "<runId>" --json
node "$DELEGATE" --kill "<runId>" --cascade --json

# Inspect or toggle global settings (auto-timeout, host context, context windows, full access, auto-archive)
node "$DELEGATE" --config --json
node "$DELEGATE" --host-context off --json
node "$DELEGATE" --auto-timeout off --json
node "$DELEGATE" --auto-timeout on --default-timeout 3600 --json
node "$DELEGATE" --auto-archive on --json
node "$DELEGATE" --disable-timeout "<runId>" --json
node "$DELEGATE" --archive-finished --json

# Self-service cleanup of finished/failed/killed/timeout runs (active runs are never deleted)
node "$DELEGATE" --clear-finished --this-chat --json
node "$DELEGATE" --clear-finished --keep-latest 5 --json
node "$DELEGATE" --clear-finished --older-than-hours 24 --json
```

### 7. Parallel Cross-Model Run

Issue multiple tool calls in the same turn across any enabled CLIs (e.g., `claude`, `codex`, `kimi`, `dsh`, `agy`, `minimax` — all with `--mode readonly` or `--mode review` and `--json`, or `--mode write --worktree` for isolated parallel edits) and synthesize all findings once complete.

## Conversation Isolation, Lifecycle Hooks & Cross-Harness Mutual Calls

Runs launched inside Antigravity automatically record `ANTIGRAVITY_CONVERSATION_ID` (and propagate `EXTERNAL_SWARM_CONVERSATION_ID` to all child runs and follow-ups), keeping each Antigravity conversation isolated under **This chat** in the External Swarm panel.

Bundled `hooks.json` lifecycle hooks (`PreInvocation` + `Stop`) automatically deliver watermarked, prompt-injection-safe reminders when runs in the current chat need input, newly finish, or remain active before stopping.

All 6 harnesses can collaborate via the **10-tool** `external_swarm` stdio MCP bridge (`external_swarm_spawn`, `external_swarm_followup`, `external_swarm_steer`, `external_swarm_wait`, `external_swarm_note`, `external_swarm_ask`, `external_swarm_status`, `external_swarm_list`, `external_swarm_kill`, `external_swarm_settings` — where `external_swarm_settings` also returns the real-time `agents[]` availability matrix). Lineage env vars (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, default max depth `4`) plus a **PPID ancestor-chain fallback** (walking up to 6 parent PIDs) preserve parent-child trees and recursion limits across every harness.

## Useful Options

- `--agents`: Inspect all 6 providers (availability, binary path/source, enabled state/source, `defaultModel`/`defaultModelSource`, `defaultEffort`, `defaultServiceTier`, discovered models, and Harness MCP registration status).
- `--doctor [agent] [--live]`: Diagnose CLI binaries & versions across enabled providers (or a single specified `agent`, even if disabled). Pass `--live` to run an isolated connectivity probe (strips `defaultEffort`/`defaultServiceTier`, passes `includeHostContext: false`, does not pollute runs) with structured diagnosis/fix hints.
- `--enable-agent <id>` / `--disable-agent <id>`: Persistently activate or deactivate a provider (accepts canonical ID or alias; at least 1 provider must stay enabled).
- `--set-agent-bin <id>=<path>` / `--set-agent-home <id>=<path>` / `--set-agent-profile <id>=<name>` / `--set-agent-model <id>=<model>` / `--set-agent-effort <id>=<effort>` / `--set-agent-fast codex=<on|off>`: Persist or clear (`<id>=` or `codex=off`) per-provider local overrides and default invocation profiles.
- `--model <id>`: Override model (non-Haiku Claude models automatically receive `[1m]` when 1M context is active; `agy` skips `--effort` when model slug already ends with an effort suffix).
- `--effort <low|medium|high|xhigh|max>`: Override reasoning effort (`max` supported by `claude`, `agy`, `kimi`).
- `--service-tier <fast|priority|flex|default>` / `--fast` / `--no-fast`: Override Codex speed tier (`--fast` enables Fast/priority speed tier; `--no-fast` / `--service-tier default` explicitly disables Codex default Fast mode and persists `"default"` so follow-ups inherit it).
- `--host-context [on|off]` / `--no-host-context`: Enable/disable cross-harness host context & memory bridging for a single run (`--host-context` / `--no-host-context`), or set the persistent global default (`--host-context on|off`; default `on`, env override `EXTERNAL_SWARM_HOST_CONTEXT=0|1`). Bridges 4 configurable sources (`workspaceInstructions`, `hostMemory`, `sessionHistory`, `siblingRuns`) with secret redaction, `<host_context trust="reference-only">` safety guardrails, and nested `depth > 0` isolation.
- `--archive` / `--no-archive` / `--auto-archive <on|off>` / `--archive-finished`: Control automatic Codex session archiving (enabled by default).
- `--context <size>` / `--autocompact <tokens>`: Override per-run context window for Claude (`1m` default) / Codex (`666000` / `580000` default).
- `--full-access` / `--danger-full-access` / `--sandboxed` (`--no-full-access`): Full Access is enabled by default; pass `--sandboxed` for restricted execution.
- `--chrome` / `--no-chrome` / `--no-official-plugins`: Control browser integration (`--chrome` on Claude) and official plugin features (Claude/Codex).
- `--title "<text>"`: Concise task title displayed on the **External Swarm** side-pane board.
- `--worktree`: Run in an isolated managed Git worktree (`ext-swarm/<runId>` under `<swarmRoot>/worktrees/<runId>`).
- `--wait <runId[,runId2]>` / `--wait-mode <any|all>`: Event-driven wait for runs to finish (or enter `Needs Input` in `any` mode).
- `--steer <runId> --text "<guidance>" [--interrupt]`: Live mid-run steering for active `claude` / `codex` runs (`deliveryMode: "live"`), Harness MCP inbox delivery (`deliveryMode: "inbox"`), or an honest `deliveryMode: "unreachable"` warning when neither channel is attached.
- `--answer <runId> --text "<reply>"` (or `-- "<reply>"`): Submit an answer to a run waiting on `external_swarm_ask`.
- `--cleanup-worktree <runId> [--force]`: Remove a managed Git worktree and delete its branch.
- `--export-md <runId>`: Print a Markdown summary report for the run tree.
- `--parent-run-id <id>`: Attach run as a child of an existing `runId`.
- `--conversation-id <id>`: Override host conversation ID (auto-detected from `ANTIGRAVITY_CONVERSATION_ID`).
- `--this-chat`: Restrict `--list` or `--clear-finished` to the current Antigravity conversation.
- `--clear-finished` / `--prune`: Clean up finished runs safely without touching active runs.
- `--caller <name>`: Override caller label (`antigravity`, `claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`, `cli`, `panel`).
- `--timeout <seconds|off>` / `--no-timeout`: Subprocess timeout (default `3600` / 1 hour, or unlimited via `--no-timeout` / `--auto-timeout off`).
- `--config` / `--auto-timeout <on|off>` / `--default-timeout <sec>` / `--disable-timeout <runId>`: Inspect or persistently configure global defaults, or remove the timeout on an active run.
- `--prompt "<text>"`: Alternative to passing prompt after `--` (use `--prompt -` to read from stdin).

## External Swarm Side-Pane UI Plugin

Every `delegate.mjs` call automatically registers its run and streams live parsed events with brand icons into the native Antigravity side-pane UI plugin **`external-swarm`** (featuring the pixel-art Reimu Hakurei emblem `assets/logo.png` and a clean notification-free `#btn-providers` header button), where you can filter runs across **Overview / Tree / Graph** via **`#provider-strip`**, manage global **`role="switch"`** toggles (with 4s Undo toast), configure **Default Invocation Profiles** (custom model, effort, Codex-only Fast switch) and **Host Context & Memory** sources, run **Check CLI** / **Live Test** diagnostics, configure custom paths, and manage **Harness MCP: On / Off / Stale** (**Sync MCP** / **Unsync MCP** / **Sync All**) inside **`#providers-modal`**, inspect Detail View **`Context`** digests alongside automatically coalesced & default-collapsed `THINK`/intermediate `MSG` timeline rows (final replies expanded by default + `Expand all` / `Collapse all`), and one-click **Re-run** finished runs with `defaultsSig`-aware Spawn preference memory (plus honest unreachable Steer alerts when an active run has neither a live channel nor connected Harness MCP):

- **Windows**: `%LOCALAPPDATA%\agy-external-swarm\runs`
- **macOS**: `~/Library/Application Support/agy-external-swarm/runs`
- **Linux**: `$XDG_STATE_HOME/agy-external-swarm/runs` (or `~/.local/state/agy-external-swarm/runs`)

When dispatching external CLI subagents while the `external-swarm` plugin is enabled, surface the one-click side-pane pill in your reply (at most once per response):

```markdown
[External Swarm](sidecar://external-swarm/board/)
```

## Verification

Confirm script syntax, CLI help, detected providers, and CLI health:

```bash
node --check "$DELEGATE"
node "$DELEGATE" --help
node "$DELEGATE" --agents --json
node "$DELEGATE" --doctor --json
```
