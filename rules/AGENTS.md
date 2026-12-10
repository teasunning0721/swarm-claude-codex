# External Swarm — Multi-CLI Subagent Guide (v2.6.0)

When the **External Swarm** (`external-swarm`) plugin is enabled, use this guide whenever the user asks to delegate work to external AI CLIs (**Claude Code**, **OpenAI Codex**, **Antigravity CLI**, **MiniMax Code**, **DeepSeek Harness**, **Kimi Code**, or **Grok CLI**), requests a cross-model second opinion/code review, or wants multiple CLI agents to collaborate in a unified task tree.

## 1. Supported AI CLIs (7 Providers)

| Canonical ID | Aliases | CLI Binary / Env | Readonly Enforcement | Key Traits & Guardrails |
| --- | --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `claude` (`CLAUDE_BIN`) | `native` | 1M context default (`[1m]` + `--autocompact 1M`), `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP injection, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `codex` (`CODEX_BIN`, `CODEX_HOME`) | `native` | 666K context default (`580K` auto-compact), speed tiers (`--fast` / `--no-fast`) + Codex-only Default Fast Mode (`defaultServiceTier: "fast"`), auto-archive sessions, live mid-run steering (`codex-app-server`), per-run MCP injection (`tool_timeout_sec = 86400` for default-timeout runs), efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `agy` (`AGY_BIN`, `ANTIGRAVITY_CONFIG_DIR`) | `native` (`--mode plan`) | Cross-harness Antigravity CLI (`--conversation` resume, effort-slug conflict guard, `stream-json` stdin for >20KB prompts or injected host context). **Note:** as a *caller* label, `antigravity` stays reserved for the Antigravity App host session distinct from `agy` CLI. Shared MCP (`~/.gemini/config/mcp_config.json`) requires explicit confirmation (`--setup-agy-mcp`). |
| `minimax` | `mcode`, `minimax-code` | `mcode` (`MINIMAX_BIN` / `MCODE_BIN`, `MINIMAX_DATA_DIR`) | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) to avoid Windows `.cmd` length limits; supports `exec review` (stays on guarded user channel when host context is injected), stdin prompt, `--session` resume. Readonly relies on prompt guardrails (no native write lock) — inspect changes carefully. |
| `dsh` | `deepseek`, `deepseek-harness` | `dsh` (`DSH_BIN`, `DSH_HOME`, `DSH_BASE`) | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (strict `EXTERNAL_SWARM_*` + `AGY_*` env allowlist, deleted on exit). Setting `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`). Resume (`--session-id`) requires matching `cwd` and `mode`. Supports non-PATH installs via `DSH_BIN`/`DSH_HOME` or `agentOverrides.dsh`. |
| `kimi` | `kimi-code`, `kimi-cli` | `kimi` (`KIMI_BIN`, `KIMI_CODE_HOME`) | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` mutual-exclusion guard (never combines `-p` with `-y`/`--yolo`/`--auto`/`--plan`; never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs use an ephemeral `--agent-file` restricting tools to `[Read, Grep, Glob, mcp__external_swarm__*]`; `-S` resume falls back to `prompt-only`. Prompts >20KB or with injected host context hand off via file rather than `argv`. |
| `grok` | `grok-cli`, `grok-build`, `grokbuild`, `xai` | `grok` (`GROK_BIN`, `GROK_HOME`, `EXTERNAL_SWARM_GROK_FLAVOR`) | `tool-filtered` *(`grok-build`)* / `prompt-only` *(`grok-cli`)* | Dual-flavor auto-detection (cached safe `--help` probe; override via `EXTERNAL_SWARM_GROK_FLAVOR=grok-build\|grok-cli`): **Official `xai-org/grok-build` (`@xai-official/grok`)** uses `--output-format streaming-json`, `GROK_DISABLE_AUTOUPDATER=1`, `--prompt-file` (`.txt`; ephemeral `0o600` temp file when host context is injected), `-r` resume, efforts `low..max`, `--permission-mode dontAsk` tool-filtered readonly (`--allow "MCPTool(external_swarm*)"`) & non-`--always-approve` review, `<1s` fast-fail on device-code prompts (`accounts.x.ai/oauth2/device`), and `$GROK_HOME/config.toml` MCP (`tool_timeout_sec = 86400`, `startup_timeout_sec = 30`). **Community `superagent-ai/grok-cli` (`grok-dev`)** uses `--format json --no-sandbox`, `-s` resume, side-effect-free `GROK_MODEL` env pass-through (never `-m`), `exitCode === 0` error detection, and span-preserving `~/.grok/user-settings.json` MCP. |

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
node "$DELEGATE" --check-update --json  # Check for a newer plugin release (zero-rate-limit)
node "$DELEGATE" --update --json        # Apply safe self-update (Git ff-only or journaled Copy)
```

Then repair or configure what is missing:
1. **Plugin, hooks, skills, or host MCP bridges not registered**:
   ```bash
   # Registers plugin, hooks, skills, Claude/Codex MCP, and auto-syncs MCP for any
   # already-installed minimax / kimi / dsh / grok (never creates empty dirs for uninstalled CLIs):
   node "$SETUP" --yes

   # Explicitly confirm syncing external_swarm into shared ~/.gemini/config/mcp_config.json for agy CLI:
   node "$SETUP" --yes --setup-agy-mcp
   ```
   Use `--skip-antigravity`, `--skip-skills`, `--skip-claude`, `--skip-codex`, `--skip-minimax`, `--skip-kimi`, `--skip-dsh`, or `--skip-grok` to exclude specific hosts. `setup.mjs` refuses to overwrite corrupt JSON/TOML/YAML host configs, sets `tool_timeout_sec = 86400` on Codex and official Grok TOML MCP entries (preserving user values `>= 600`), and creates a `.bak` backup before first modification.
2. **Missing CLI binaries**:
   - **Auto-install Claude Code / Codex / optional CLIs** (idempotent — skips already-installed CLIs):
     ```bash
     node "$SETUP" --yes --install-clis
     # Or individually: --install-claude / --install-codex / --install-minimax / --install-dsh / --install-kimi / --install-grok
     ```
   - **Direct official installers**:
     - **Claude Code (`claude`)**: Windows `irm https://claude.ai/install.ps1 | iex` (or `winget install Anthropic.ClaudeCode`); macOS/Linux `curl -fsSL https://claude.ai/install.sh | bash` (or `brew install --cask claude-code`).
     - **OpenAI Codex (`codex`)**: `npm install -g @openai/codex` (or macOS `brew install --cask codex`, Windows `irm https://chatgpt.com/codex/install.ps1 | iex`, POSIX `curl -fsSL https://chatgpt.com/codex/install.sh | sh`).
     - **Antigravity CLI (`agy`)**: Install via Antigravity IDE or official Antigravity CLI installer.
     - **MiniMax Code (`mcode`)**: Windows `irm https://filecdn.minimax.chat/public/install.ps1 | iex`; macOS/Linux `npm i -g @minimax-ai/code@latest`.
     - **DeepSeek Harness (`dsh`)**: `npm install -g @deepseek-ai/dsh`.
     - **Kimi Code (`kimi`)**: Windows `irm https://code.kimi.com/kimi-code/install.ps1 | iex`; macOS/Linux `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`.
     - **Grok CLI (`grok`)**: Official `xai-org/grok-build` (`@xai-official/grok`) — Windows `irm https://x.ai/cli/install.ps1 | iex`; macOS/Linux `curl -fsSL https://x.ai/cli/install.sh | bash` (community `superagent-ai/grok-cli` / `grok-dev` is also auto-detected).
   - **Non-PATH installation (e.g., `dsh` or `grok` installed in a custom directory)**:
     Configure `DSH_BIN` + `DSH_HOME` (or `GROK_BIN` + `GROK_HOME` + optional `EXTERNAL_SWARM_GROK_FLAVOR`), or persist overrides via `delegate.mjs` or the UI Providers modal (`#providers-modal`):
     ```bash
     node "$DELEGATE" --set-agent-bin dsh="<DSH_DIR>/node_modules/@deepseek-ai/dsh/lib/bin.js" --json
     node "$DELEGATE" --set-agent-home dsh="<DSH_HOME>" --json
     node "$DELEGATE" --set-agent-profile dsh="<profile-name>" --json
     ```
     Pointing `bin` at a `.js`/`.mjs` entrypoint automatically launches it via `node` and derives `DSH_BASE`.
3. **One-time authentication handoff**:
   - Never fabricate credentials or bypass login prompts. If a newly installed CLI reports missing authentication (including official `grok-build` device-code auth fast-failing in `<1s`), ask the user to sign in once (e.g., `claude`, `codex login`, `kimi login`, `grok login`, or provider API key setup such as `XAI_API_KEY`) and resume once confirmed.

## 3. Standard Invocation & Provider Management (`delegate.mjs`)

- **Always invoke through `delegate.mjs`**, never raw interactive CLI commands (raw invocations can hang stdin, miss MCP/lineage injection, violate `kimi -p` / `agy --mode plan` / `grok` dual-flavor flag rules, or bypass the External Swarm board).
- **Keep native Antigravity subagents** for ordinary built-in delegation; use External Swarm specifically when invoking external CLI harnesses (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`, `grok`).
- **Required flags**:
  - `--cwd "<workspace-path>"`: point to the target repository.
  - `--title "<concise task title>"`: label the run clearly on the External Swarm board and tree.
  - `--mode readonly` / `--mode write` / `--mode review`: External Swarm defaults to **Full Access** (`bypassPermissions` for Claude; `danger-full-access` + `approval_policy="never"` for Codex/DSH; `--dangerously-skip-permissions` for AGY write; `full` for MiniMax write; `--always-approve` for `grok-build` write), **Claude 1M context**, **Codex/GPT 666K context**, and **Browser Control + Official Plugins** (Claude/Codex). Pass `--sandboxed` (`dangerFullAccess: false`) for restricted execution (e.g., `--permission-mode acceptEdits` on `grok-build` write), or `--context <size>` to override context window (Claude/Codex).
  - `--json`: capture `runId`, `sessionId`, `text`, `worktree`, `changedFiles`, and `exitCode` cleanly.
- **Provider activation, Default Invocation Profiles, health checks & override controls**:
  - Inspect all 7 providers (including cached Grok `flavor`, `defaultModel` / `defaultModelSource`, `defaultEffort`, `defaultServiceTier`): `node "$DELEGATE" --agents --json`
  - Run CLI health & connectivity doctor (`version` check by default across enabled providers, or target one provider with optional isolated `--live` probe that strips `defaultEffort`/`defaultServiceTier`, passes `includeHostContext: false`, and does not pollute runs):
    ```bash
    node "$DELEGATE" --doctor --json
    node "$DELEGATE" --doctor codex --live --json
    ```
  - Enable / disable providers persistently (at least 1 provider must remain enabled):
    ```bash
    node "$DELEGATE" --disable-agent minimax --json
    node "$DELEGATE" --enable-agent kimi --json
    ```
  - Persist per-provider Default Invocation Profiles and path overrides (`bin`, `homeDir`, `profile`, `defaultModel`, `defaultEffort`, and Codex-only `defaultServiceTier`; pass empty value `<id>=` or `codex=off` to clear):
    ```bash
    node "$DELEGATE" --set-agent-bin dsh="<path-to-bin>" --json
    node "$DELEGATE" --set-agent-home dsh="<DSH_HOME>" --json
    node "$DELEGATE" --set-agent-profile dsh="<profile>" --json
    node "$DELEGATE" --set-agent-model codex="gpt-6.2-sol" --json
    node "$DELEGATE" --set-agent-effort codex=xhigh --json
    node "$DELEGATE" --set-agent-fast codex=on --json
    ```
  - **Codex Default Fast binding & follow-up inheritance**: Only `codex` supports `defaultServiceTier: "fast"`. Default Fast is automatically applied **only when the effective model is empty or equals `agentOverrides.codex.defaultModel`** — explicitly selecting another model does not inherit Fast unless `--fast` is passed. Opt out for a run with `--no-fast` (or MCP/API `serviceTier: "default"`), which persists `"default"` and is inherited by follow-ups.
  - **DSH `defaultEffort` note**: Setting `defaultEffort` on `dsh` without `defaultModel` triggers Cordis `agent-default-model` resolution from the DSH profile or global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`).
  - **Host Context & Memory Bridge (enabled by default: `hostContextEnabled: true`)**: Automatically bridges 4 configurable sources (`workspaceInstructions` including `GROK.md`, `hostMemory`, `sessionHistory`, `siblingRuns`) with secret redaction, `<host_context trust="reference-only">` safety framing, 300ms fail-open budget, global rules paths-only (never inlines global orchestrator rule bodies, including `$GROK_HOME/AGENTS.md` and `$GROK_HOME/GROK.md`), `$GROK_HOME/sessions` privacy isolation, and nested `depth > 0` isolation (never forwards `hostMemory` or `sessionHistory` across nested hops). Control persistently with `node "$DELEGATE" --host-context on|off --json` (or `EXTERNAL_SWARM_HOST_CONTEXT=0|1`), or opt out per run with `--no-host-context`.
  - Environment allowlist override: `EXTERNAL_SWARM_ENABLED_AGENTS=claude,codex,kimi,grok` enables only listed agents (`enabledSource: "env"`, locks UI toggles without mutating `settings.json`). Update checks can be disabled with `EXTERNAL_SWARM_UPDATE_CHECK=0` (auto-suppressed in background under `CI`/`NODE_TEST_CONTEXT`), and automatic launcher hot-swap can be skipped with `EXTERNAL_SWARM_UPDATE_NO_RESTART=1`.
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
  node "$DELEGATE" grok    --cwd "<repo>" --mode readonly --title "Grok code review" --json -- "Inspect edge cases and error paths."

  # Diff / code review
  node "$DELEGATE" codex   --cwd "<repo>" --mode review --uncommitted --title "Codex diff review" --json
  node "$DELEGATE" minimax --cwd "<repo>" --mode review --title "MiniMax diff review" --json
  node "$DELEGATE" grok    --cwd "<repo>" --mode review --title "Grok diff review" --json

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
- **Full-chain `Auto-stop` & dynamic renewal (all 7 CLIs; default 1 hour / unlimited mode)**:
  - Default auto-timeout is `3600s` (overridable via `--timeout <sec>`, persisted settings / top-bar `Auto-stop` toggle & `30m`/`1h`/`2h`/`4h` selector, or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC`, which also accepts `0` / `no` / `off` / `infinite` / `unlimited`; active env locks surface in `envLockedTimeoutSource`).
  - Disable globally with `--auto-timeout off`, per run with `--no-timeout` / `--timeout off`, on an active run with `--disable-timeout "<runId>"` (or **∞ No Limit** in the side pane), or via MCP `external_swarm_settings`.
  - **Dynamic mid-run extension & non-retroactive safety**: Runs launched with the global default (`timeoutSource: "default"`) re-check settings at deadline — extending the global duration (e.g., `1h` -> `2h`) dynamically reschedules the timer and logs a `TIMEOUT` timeline event, while turning `Auto-stop` OFF allows completion without termination. Shortening the duration or toggling `OFF -> ON` never retroactively kills already-running tasks.
  - **`timeoutSource` follow-up inheritance**: Runs persist `timeoutSource` (`default` / `explicit` / `explicit-disabled`). Follow-ups inherit `noTimeout: true` **only** when `timeoutSource === "explicit-disabled"` (from `--no-timeout` or `--disable-timeout`); `"default"` runs follow the current global `Auto-stop` setting once re-enabled.
  - For nested multi-harness chains, keep parent timeout longer than child timeouts (or disable auto-timeout), or launch async children (`wait: false`) and await them with `external_swarm_wait`. Codex and official Grok MCP configs default to `tool_timeout_sec = 86400`.
- For very large prompts, pipe via stdin with `--prompt -`.

## 4. Cross-Harness Mutual Calls (7-CLI MCP Bridge) & Security Rules

All 7 harnesses can invoke one another via the **10-tool** `external_swarm` stdio MCP server (`lib/mcp-server.mjs`). `claude`, `codex`, and `dsh` receive inline per-run MCP injection; `agy`, `minimax`, `kimi`, and `grok` connect via their synced host MCP config (`setup.mjs` or UI **Sync MCP**; `grok` syncs `$GROK_HOME/config.toml` for `grok-build` with `tool_timeout_sec = 86400` & `startup_timeout_sec = 30`, or `~/.grok/user-settings.json` for `grok-cli`). External Swarm propagates lineage env vars (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, default max depth `4`) and enforces a **PPID ancestor-chain fallback** (walking up to 6 parent PIDs against active runs) so parent-child trees and recursion limits remain intact even if a harness strips environment variables.

- Available MCP tools (10 tools):
  - `external_swarm_spawn` (supports all 7 canonical IDs + aliases, `wait`, `worktree: true`, `noTimeout`, `serviceTier: "default"` to explicitly disable Codex default Fast mode, and `includeHostContext: false` for one-way opt-out — passing `true` cannot override a disabled global `hostContextEnabled: false`)
  - `external_swarm_followup` (auto-reuses uncleaned managed worktrees; preserves `"default"` service tier when Fast was explicitly disabled; inherits `noTimeout: true` only when `timeoutSource === "explicit-disabled"`)
  - `external_swarm_steer` (live mid-run steering/interjection for active `claude` and `codex` runs; `mode: "steer" | "interrupt"`; reports `deliveryMode: "live" | "inbox" | "unreachable"` with an honest warning when neither a live channel nor Harness MCP inbox is attached)
  - `external_swarm_wait` (event-driven wait on `runIds` with `mode: "any" | "all"`)
  - `external_swarm_note` (`info` / `warn` / `milestone` timeline updates)
  - `external_swarm_ask` (post question with optional `choices[]`; flags `Needs Input`)
  - `external_swarm_status`
  - `external_swarm_list`
  - `external_swarm_kill`
  - `external_swarm_settings` (returns live 7-provider `agents[]` capability/availability matrix — `id`, `label`, `enabled`, `available`, `defaultModel`, `defaultModelSource`, `defaultEffort`, `defaultServiceTier`, `liveSteer`, `mcpRegistered`, `readonlyEnforcement`, plus read-only cached `flavor` for `grok` — alongside `settings` including read-only `hostContextEnabled`, `hostContextSources`, and `envLockedTimeoutSource`)
- **Security boundary (`external_swarm_settings` & self-updater)**: Subagents calling `external_swarm_settings` receive the real-time `agents[]` matrix and may read settings or toggle `enabledAgents` (plus timeout/context/archive settings), **but are strictly blocked from modifying or resetting `agentOverrides` (`bin`, `homeDir`, `profile`, `defaultModel`, `defaultEffort`, `defaultServiceTier`), `hostContextEnabled`, or `hostContextSources`** (`allowOverrides: false`; `reset: true` preserves them). Likewise, **plugin self-update operations are never exposed over MCP** (the MCP server strictly remains at 10 tools). Default profiles, path overrides, host context settings, and plugin updates can only be triggered locally by the user via `delegate.mjs`, `settings.json`, or the CSRF-guarded Sidecar UI (`POST /api/update/apply` requires Sidecar token, `Content-Type: application/json`, and a non-`null` allowed `Origin`, and restricts fetches to a GitHub host allowlist with redirects disabled).
- **Live mid-run steering & honest unreachable feedback**: Active `claude` (`stream-json`) and `codex` (`app-server` `turn/steer` / `turn/interrupt`) runs expose a real-time steering channel (`deliveryMode: "live"`). Other harnesses with per-run or synced **Harness MCP** receive queued steers via the MCP inbox (`deliveryMode: "inbox"`). If a running subagent has neither a live channel nor connected Harness MCP, steer reports `deliveryMode: "unreachable"` with an explicit warning (and the Sidecar UI disables **Send Steer** with a clear banner advising to wait for completion to Follow-up or enable Harness MCP for future runs).

## 5. Lifecycle Hooks, Live Side-Pane Board & Cleanup

- **Automatic lifecycle hooks (`hooks.json`)**: Registers `PreInvocation` and `Stop` Antigravity hooks (`hooks/swarm-hook.mjs`) that surface safe, watermarked reminders when runs in the current chat enter `Needs Input`, newly finish, or remain active before stopping.
- **Provider Filter Strip, Switchboard & Refined UI in the Side Pane**:
  - Top bar renders the pixel-art Reimu Hakurei emblem (`assets/logo.png`) beside the title, a **zero-noise conditional `#btn-update` pill** (completely hidden when up-to-date, offline, or disabled; surfaces `↑ vX.Y.Z Update` on newer SemVer releases or `↻ Reload vX.Y.Z` on `restart_pending`), a clean **`#btn-providers`** icon button (no notification-style blue numeric badge; active counts are shown in `title`/`aria-label`), high-contrast dark/light **`Clear`** (`#btn-clear`), and race-free optimistic **`Auto-stop`** toggle & duration dropdown (`30m`/`1h`/`2h`/`4h`) with accurate `envLockedTimeoutSource` tooltips.
  - Overview top **`#provider-strip`** displays all 7 brand-icon pills (including Grok Cyan icon) — click any pill to **filter runs by AI provider** (synced across **Overview**, **Tree**, and **Graph**, with a filter summary bar and `Clear ×`, preventing accidental global disable; shows `Off` and run counts for disabled/historical providers).
  - All global toggles live centrally in **`#providers-modal`** (open via top-bar **`#btn-providers`** or the strip gear button): per-provider `role="switch"` toggles with a 4-second **Undo** toast, per-row **Default Invocation summary capsules**, lightweight read-only Grok flavor (`Flavor: grok-build` / `grok-cli`) and `GROK_HOME` hints, expandable **Default Invocation** (`defaultModel`, `defaultEffort`, Codex-only **Default Fast Mode** switch) & path overrides (`bin`, `homeDir`, `profile`), a **Host Context & Memory** toggle section (master + 4 source checkboxes), a compact **Plugin Updates** footer (`Check updates`, version, install mode, and inline update action), **Check CLI** / **Live Test** diagnostics, official install hints, **Harness MCP: On / Off / Stale** status badges, per-provider **Sync MCP** / **Unsync MCP** (`agy` prompts for explicit confirmation on both), and batch **Sync All**.
  - **Same-Port Hot-Swap & Safe Self-Updater**: `sidecars/board/main.mjs` runs early boot crash recovery (`lib/update-recovery.mjs`) and acts as a stable TCP proxy launcher in front of `sidecars/board/server.mjs`, preserving the exact port, auth token, and launcher PID across updates while draining active runs cleanly on the old worker until completion. Git installs update strictly via upstream `@{u}` (`fetch` + `merge --ff-only`, non-interactive anti-popup env, blocking `DIRTY_WORKTREE` / `DIVERGED`); Copy installs use pure-Node safe tar/gzip extraction + `<swarmRoot>/update/` journaled transactions with rollback and zero `.tmp`/`.bak` residuals; Antigravity skills sync only when hashes match the previous unmodified plugin copy (never touching `config.json`). After reload, a one-time `✓ Updated to vX.Y.Z` receipt is shown and acknowledged via `POST /api/update/ack`.
  - Detail View shows live effective timeout state for active default-timeout runs (`∞ Unlimited (global OFF)` / `<duration> (extended)`), logs `TIMEOUT` renewal/expiration events, automatically coalesces adjacent streaming `THINK` and `MSG` fragments, collapses all `THINK` blocks and verbose/intermediate `MSG` chatter into single-line Codex-style rows by default (retaining manual expand/collapse across live updates) while keeping final replies expanded by default, offers a compact **`Expand all` / `Collapse all`** toggle, and shows a **`Context`** badge to inspect the redacted host-context digest (`GET /api/runs/:runId/host-context`).
  - Finished runs support one-click **Re-run** (from Overview cards or Detail View, prefilling explicit timeout settings `explicit` / `explicit-disabled`); `#spawn-modal` adapts Codex tier defaults (`Provider default (⚡Fast)` / `Standard`), tracks `defaultsSig[agent]` to auto-invalidate stale cached model/effort/tier preferences when provider defaults change, and provides a **Reset defaults** action.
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
