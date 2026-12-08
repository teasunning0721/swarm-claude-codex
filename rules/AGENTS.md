# External Swarm — Multi-CLI Subagent Guide (v2.3.0)

When the **External Swarm** (`external-swarm`) plugin is enabled, use this guide whenever the user asks to delegate work to external AI CLIs (**Claude Code**, **OpenAI Codex**, **Antigravity CLI**, **MiniMax Code**, **DeepSeek Harness**, or **Kimi Code**), requests a cross-model second opinion/code review, or wants multiple CLI agents to collaborate in a unified task tree.

## 1. Supported AI CLIs (6 Providers)

| Canonical ID | Aliases | CLI Binary / Env | Readonly Enforcement | Key Traits & Guardrails |
| --- | --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `claude` (`CLAUDE_BIN`) | `native` | 1M context default (`[1m]` + `--autocompact 1M`), `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP injection, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `codex` (`CODEX_BIN`, `CODEX_HOME`) | `native` | 666K context default (`580K` auto-compact), speed tiers (`--fast`), auto-archive sessions, live mid-run steering (`codex-app-server`), per-run MCP injection, efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `agy` (`AGY_BIN`, `ANTIGRAVITY_CONFIG_DIR`) | `native` (`--mode plan`) | Cross-harness Antigravity CLI (`--conversation` resume, effort-slug conflict guard, >20KB `stream-json` stdin). **Note:** as a *caller* label, `antigravity` stays reserved for the Antigravity App host session distinct from `agy` CLI. Shared MCP (`~/.gemini/config/mcp_config.json`) requires explicit confirmation (`--setup-agy-mcp`). |
| `minimax` | `mcode`, `minimax-code` | `mcode` (`MINIMAX_BIN` / `MCODE_BIN`, `MINIMAX_DATA_DIR`) | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) to avoid Windows `.cmd` length limits; supports `exec review`, stdin prompt, `--session` resume. Readonly relies on prompt guardrails (no native write lock) — inspect changes carefully. |
| `dsh` | `deepseek`, `deepseek-harness` | `dsh` (`DSH_BIN`, `DSH_HOME`, `DSH_BASE`) | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (strict `EXTERNAL_SWARM_*` + `AGY_*` env allowlist, deleted on exit). Resume (`--session-id`) requires matching `cwd` and `mode`. Supports non-PATH installs via `DSH_BIN`/`DSH_HOME` or `agentOverrides.dsh`. |
| `kimi` | `kimi-code`, `kimi-cli` | `kimi` (`KIMI_BIN`, `KIMI_CODE_HOME`) | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` mutual-exclusion guard (never combines `-p` with `-y`/`--yolo`/`--auto`/`--plan`; never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs use an ephemeral `--agent-file` restricting tools to `[Read, Grep, Glob, mcp__external_swarm__*]`; `-S` resume falls back to `prompt-only`. Prompts >20KB use `<runDir>/prompt.md` handoff. |

## 2. Preflight, Self-Installation & MCP Registration

Before delegating to an external CLI (or whenever `delegate.mjs` fails with `BIN_NOT_FOUND` / `AGENT_DISABLED`, or the user asks to set up External Swarm on a fresh machine):

Resolve paths cross-platform:
- **macOS / Linux**:
  - `PLUGIN_DIR="$HOME/.gemini/config/plugins/external-swarm"`
  - `SETUP="$PLUGIN_DIR/scripts/setup.mjs"`
  - `DELEGATE="$PLUGIN_DIR/scripts/delegate.mjs"`
- **Windows (PowerShell)**:
  - `$PLUGIN_DIR = "$env:USERPROFILE\.gemini\config\plugins\external-swarm"`
  - `$SETUP = "$PLUGIN_DIR\scripts\setup.mjs"`
  - `$DELEGATE = "$PLUGIN_DIR\scripts\delegate.mjs"`

Run a fast read-only verification first:

```bash
node "$SETUP" --verify --json
node "$DELEGATE" --agents --json
node "$DELEGATE" --doctor --json        # Check CLI executables & versions for enabled providers
node "$DELEGATE" --doctor kimi --live --json  # Optional isolated live connectivity probe for one provider
```

Then repair or configure what is missing:
1. **Plugin, hooks, skills, or host MCP bridges not registered**:
   ```bash
   # Registers plugin, hooks, skills, Claude/Codex MCP, and auto-syncs MCP for any
   # already-installed minimax / kimi / dsh (never creates empty dirs for uninstalled CLIs):
   node "$SETUP" --yes

   # Explicitly confirm syncing external_swarm into shared ~/.gemini/config/mcp_config.json for agy CLI:
   node "$SETUP" --yes --setup-agy-mcp
   ```
   Use `--skip-antigravity`, `--skip-skills`, `--skip-claude`, `--skip-codex`, `--skip-minimax`, `--skip-kimi`, or `--skip-dsh` to exclude specific hosts. `setup.mjs` refuses to overwrite corrupt JSON/TOML/YAML host configs and creates a `.bak` backup before first modification.
2. **Missing CLI binaries**:
   - **Auto-install Claude Code / Codex** (idempotent — skips already-installed CLIs):
     ```bash
     node "$SETUP" --yes --install-clis
     # Or individually: --install-claude / --install-codex
     ```
   - **Direct official installers**:
     - **Claude Code (`claude`)**: Windows `irm https://claude.ai/install.ps1 | iex` (or `winget install Anthropic.ClaudeCode`); macOS/Linux `curl -fsSL https://claude.ai/install.sh | bash` (or `brew install --cask claude-code`).
     - **OpenAI Codex (`codex`)**: `npm install -g @openai/codex` (or macOS `brew install --cask codex`, Windows `irm https://chatgpt.com/codex/install.ps1 | iex`, POSIX `curl -fsSL https://chatgpt.com/codex/install.sh | sh`).
     - **Antigravity CLI (`agy`)**: Install via Antigravity IDE or official Antigravity CLI installer.
     - **MiniMax Code (`mcode`)**: Windows `irm https://filecdn.minimax.chat/public/install.ps1 | iex`; macOS/Linux `npm i -g @minimax-ai/code@latest`.
     - **DeepSeek Harness (`dsh`)**: `npm install -g @deepseek-ai/dsh`.
     - **Kimi Code (`kimi`)**: Windows `irm https://code.kimi.com/kimi-code/install.ps1 | iex`; macOS/Linux `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`.
   - **Non-PATH installation (e.g., `dsh` unpacked in a custom directory)**:
     Configure `DSH_BIN` + `DSH_HOME` env vars, or persist overrides via `delegate.mjs` or the UI Providers modal (`#providers-modal`):
     ```bash
     node "$DELEGATE" --set-agent-bin dsh="<DSH_DIR>/node_modules/@deepseek-ai/dsh/lib/bin.js" --json
     node "$DELEGATE" --set-agent-home dsh="<DSH_HOME>" --json
     node "$DELEGATE" --set-agent-profile dsh="<profile-name>" --json
     ```
     Pointing `bin` at a `.js`/`.mjs` entrypoint automatically launches it via `node` and derives `DSH_BASE`.
3. **One-time authentication handoff**:
   - Never fabricate credentials or bypass login prompts. If a newly installed CLI reports missing authentication, ask the user to sign in once (e.g., `claude`, `codex login`, `kimi login`, or provider API key setup) and resume once confirmed.

## 3. Standard Invocation & Provider Management (`delegate.mjs`)

- **Always invoke through `delegate.mjs`**, never raw interactive CLI commands (raw invocations can hang stdin, miss MCP/lineage injection, violate `kimi -p` / `agy --mode plan` flag rules, or bypass the External Swarm board).
- **Keep native Antigravity subagents** for ordinary built-in delegation; use External Swarm specifically when invoking external CLI harnesses (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`).
- **Required flags**:
  - `--cwd "<workspace-path>"`: point to the target repository.
  - `--title "<concise task title>"`: label the run clearly on the External Swarm board and tree.
  - `--mode readonly` / `--mode write` / `--mode review`: External Swarm defaults to **Full Access** (`bypassPermissions` for Claude; `danger-full-access` + `approval_policy="never"` for Codex/DSH; `--dangerously-skip-permissions` for AGY write; `full` for MiniMax write), **Claude 1M context**, **Codex/GPT 666K context**, and **Browser Control + Official Plugins** (Claude/Codex). Pass `--sandboxed` (`dangerFullAccess: false`) for restricted execution, or `--context <size>` to override context window (Claude/Codex).
  - `--json`: capture `runId`, `sessionId`, `text`, `worktree`, `changedFiles`, and `exitCode` cleanly.
- **Provider activation, health checks & override controls**:
  - Inspect all 6 providers: `node "$DELEGATE" --agents --json`
  - Run CLI health & connectivity doctor (`version` check by default across enabled providers, or target one provider with optional isolated `--live` probe that does not pollute runs):
    ```bash
    node "$DELEGATE" --doctor --json
    node "$DELEGATE" --doctor codex --live --json
    ```
  - Enable / disable providers persistently (at least 1 provider must remain enabled):
    ```bash
    node "$DELEGATE" --disable-agent minimax --json
    node "$DELEGATE" --enable-agent kimi --json
    ```
  - Persist per-provider `bin`, `homeDir`, `profile`, or `defaultModel` overrides (pass empty value `<id>=` to clear):
    ```bash
    node "$DELEGATE" --set-agent-bin dsh="<path-to-bin>" --json
    node "$DELEGATE" --set-agent-home dsh="<DSH_HOME>" --json
    node "$DELEGATE" --set-agent-profile dsh="<profile>" --json
    node "$DELEGATE" --set-agent-model kimi="kimi-code/k3.1-pro" --json
    ```
  - Environment allowlist override: `EXTERNAL_SWARM_ENABLED_AGENTS=claude,codex,kimi` enables only listed agents (`enabledSource: "env"`, locks UI toggles without mutating `settings.json`).
  - Disabling a provider blocks new `spawnRun` / `followUpRun` calls with `AGENT_DISABLED` (HTTP `409`), but **never** blocks `status`, `list`, `wait`, `steer`, `answer`, `export`, or `kill` on existing runs.
- **Parallel write isolation (`--worktree`)**: Whenever launching parallel `--mode write` subagents in the same Git repository, pass `--worktree` (or `worktree: true` via MCP) so each subagent edits an isolated managed branch (`ext-swarm/<runId>`) outside the repo working tree. Clean up after review/merge with `--cleanup-worktree "<runId>"`.
- **Examples**:
  ```bash
  # Read-only analysis across multiple harnesses
  node "$DELEGATE" claude  --cwd "<repo>" --mode readonly --title "Claude architecture review" --json -- "Inspect module boundaries and list concrete risks."
  node "$DELEGATE" codex   --cwd "<repo>" --mode readonly --effort high --fast --title "Codex architecture review" --json -- "Inspect module boundaries and list concrete risks."
  node "$DELEGATE" kimi    --cwd "<repo>" --mode readonly --title "Kimi code audit" --json -- "Audit error handling and edge cases."
  node "$DELEGATE" dsh     --cwd "<repo>" --mode readonly --title "DSH deep analysis" --json -- "Analyze concurrency hazards."
  node "$DELEGATE" agy     --cwd "<repo>" --mode readonly --title "AGY plan review" --json -- "Draft a migration plan."
  node "$DELEGATE" minimax --cwd "<repo>" --mode readonly --title "MiniMax quick check" --json -- "Review README clarity (read-only)."

  # Diff / code review
  node "$DELEGATE" codex   --cwd "<repo>" --mode review --uncommitted --title "Codex diff review" --json
  node "$DELEGATE" minimax --cwd "<repo>" --mode review --title "MiniMax diff review" --json

  # Scoped edits (add --worktree for parallel write-mode subagents in the same Git repo)
  node "$DELEGATE" claude --cwd "<repo>" --mode write --worktree --title "Claude fix parser" --json -- "Fix the edge case and run unit tests."

  # Multi-turn follow-up on an existing session (dsh requires matching --cwd and --mode)
  node "$DELEGATE" claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Claude follow-up" --json -- "Verify edge case B."

  # Event-driven wait, live mid-run steering (Claude/Codex), Q&A answer, worktree cleanup, and Markdown export
  node "$DELEGATE" --wait "<runId1>,<runId2>" --wait-mode any --timeout 300 --json
  node "$DELEGATE" --steer "<runId>" --text "Adjust approach: also cover edge case C." --json
  node "$DELEGATE" --steer "<runId>" --interrupt --text "Stop current refactor and switch to approach B." --json
  node "$DELEGATE" --answer "<runId>" --text "Use option B" --json
  node "$DELEGATE" --cleanup-worktree "<runId>" --json
  node "$DELEGATE" --export-md "<runId>"
  ```
- **Event-driven waiting (no tight polling)**: Use `delegate.mjs --wait "<runIds>"` (CLI) or `external_swarm_wait` (MCP) instead of tight `--status` polling loops.
- **Long-running & nested timeouts (default 1 hour / unlimited mode)**:
  - Default auto-timeout is `3600s` (overridable via `--timeout <sec>`, persisted settings, or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC`).
  - Disable globally with `--auto-timeout off`, per run with `--no-timeout` / `--timeout off`, on an active run with `--disable-timeout "<runId>"` (or **∞ No Limit** in the side pane), or via MCP `external_swarm_settings`.
  - For nested multi-harness chains, keep parent timeout longer than child timeouts (or disable auto-timeout), or launch async children (`wait: false`) and await them with `external_swarm_wait`.
- For very large prompts, pipe via stdin with `--prompt -`.

## 4. Cross-Harness Mutual Calls (6-CLI MCP Bridge) & Security Rules

All 6 harnesses can invoke one another via the **10-tool** `external_swarm` stdio MCP server (`lib/mcp-server.mjs`). `claude`, `codex`, and `dsh` receive inline per-run MCP injection; `agy`, `minimax`, and `kimi` connect via their synced host MCP config (`setup.mjs` or UI **Sync MCP**). External Swarm propagates lineage env vars (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, default max depth `4`) and enforces a **PPID ancestor-chain fallback** (walking up to 6 parent PIDs against active runs) so parent-child trees and recursion limits remain intact even if a harness strips environment variables.

- Available MCP tools (10 tools):
  - `external_swarm_spawn` (supports all 6 canonical IDs + aliases, `wait`, `worktree: true`, `noTimeout`)
  - `external_swarm_followup` (auto-reuses uncleaned managed worktrees)
  - `external_swarm_steer` (live mid-run steering/interjection for active `claude` and `codex` runs; `mode: "steer" | "interrupt"`; reports `deliveryMode: "live" | "inbox" | "unreachable"` with an honest warning when neither a live channel nor Harness MCP inbox is attached)
  - `external_swarm_wait` (event-driven wait on `runIds` with `mode: "any" | "all"`)
  - `external_swarm_note` (`info` / `warn` / `milestone` timeline updates)
  - `external_swarm_ask` (post question with optional `choices[]`; flags `Needs Input`)
  - `external_swarm_status`
  - `external_swarm_list`
  - `external_swarm_kill`
  - `external_swarm_settings` (returns live `agents[]` capability/availability matrix — `id`, `label`, `enabled`, `available`, `defaultModel`, `liveSteer`, `mcpRegistered`, `readonlyEnforcement` — alongside `settings`)
- **Security boundary (`external_swarm_settings`)**: Subagents calling `external_swarm_settings` receive the real-time `agents[]` matrix and may read settings or toggle `enabledAgents` (plus timeout/context/archive settings), **but are strictly blocked from modifying or resetting `agentOverrides`** (`bin`, `homeDir`, `profile`, `defaultModel`). Executable path overrides can only be changed locally by the user via `delegate.mjs --set-agent-*`, `settings.json`, or the trusted Sidecar UI.
- **Live mid-run steering & honest unreachable feedback**: Active `claude` (`stream-json`) and `codex` (`app-server` `turn/steer` / `turn/interrupt`) runs expose a real-time steering channel (`deliveryMode: "live"`). Other harnesses with per-run or synced **Harness MCP** receive queued steers via the MCP inbox (`deliveryMode: "inbox"`). If a running subagent has neither a live channel nor connected Harness MCP, steer reports `deliveryMode: "unreachable"` with an explicit warning (and the Sidecar UI disables **Send Steer** with a clear banner advising to wait for completion to Follow-up or enable Harness MCP for future runs).

## 5. Lifecycle Hooks, Live Side-Pane Board & Cleanup

- **Automatic lifecycle hooks (`hooks.json`)**: Registers `PreInvocation` and `Stop` Antigravity hooks (`hooks/swarm-hook.mjs`) that surface safe, watermarked reminders when runs in the current chat enter `Needs Input`, newly finish, or remain active before stopping.
- **Provider Filter Strip & Switchboard in the Side Pane**:
  - Overview top **`#provider-strip`** displays all 6 brand-icon pills — click any pill to **filter runs by AI provider** (synced across **Overview**, **Tree**, and **Graph**, with a filter summary bar and `Clear ×`, preventing accidental global disable; shows `Off` and run counts for disabled/historical providers).
  - All global activation/deactivation toggles live centrally in **`#providers-modal`** (open via top-bar **`#btn-providers`** or the strip gear button): per-provider `role="switch"` toggles with a 4-second **Undo** toast, custom `bin`/`homeDir`/`profile`/`defaultModel` overrides, **Check CLI** / **Live Test** diagnostics, official install hints, **Harness MCP: On / Off / Stale** status badges, per-provider **Sync MCP** / **Unsync MCP** (`agy` prompts for explicit confirmation on both), and batch **Sync All**.
  - Finished runs support one-click **Re-run** (from Overview cards or Detail View), and fresh root spawns remember your last-used Spawn preferences (`agent`, `mode`, `cwd`, `model`, `effort`, `serviceTier`).
- **Side-pane shortcut**: Whenever dispatching external CLI subagents while this plugin is enabled, include the one-click pill in your reply (at most once per response):
  ```markdown
  [External Swarm](sidecar://external-swarm/board/)
  ```
- **Per-conversation isolation**: Runs launched from Antigravity automatically inherit `ANTIGRAVITY_CONVERSATION_ID` and appear under **This chat** in the side pane.
- **Automatic Codex session archiving**: Completed Codex runs auto-archive (`autoArchiveSessions: true`) and seamlessly unarchive/re-archive on follow-ups. Opt out with `--no-archive` or `--auto-archive off`; archive leftovers with `--archive-finished`.
- **Self-service cleanup**:
  ```bash
  node "$DELEGATE" --clear-finished --this-chat --json
  node "$DELEGATE" --clear-finished --keep-latest 5 --json
  node "$DELEGATE" --clear-finished --older-than-hours 24 --json
  ```
