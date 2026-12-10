---
name: external-swarm
description: >-
  Monitor and orchestrate 7 external CLI subagents (Claude Code, Codex, Antigravity CLI,
  MiniMax Code, DeepSeek Harness, Kimi Code, Grok CLI) live inside Antigravity's native side-pane UI
  plugin. Use whenever dispatching external CLI subagents, bridging cross-harness mutual calls
  via MCP, managing provider activation/overrides, or inspecting task trees, timelines, and controls.
---

# External Swarm (v2.5.0)

**External Swarm** is a self-contained, cross-platform Antigravity plugin and stdio MCP bridge that enables **Antigravity** and **7 external AI CLIs** — **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, **Antigravity CLI (`agy`)**, **MiniMax Code (`minimax` / `mcode`)**, **DeepSeek Harness (`dsh`)**, **Kimi Code (`kimi`)**, and **Grok CLI (`grok`)** — to invoke one another as subagents with brand-icon live visualization, per-provider default invocation profiles, cross-harness host context & memory bridging, dynamic Auto-stop timeout controls, provider activation controls, Git worktree isolation, lifecycle hooks, and interactive Q&A controls.

## Supported AI CLIs

| Canonical ID | Aliases | Readonly Mode | Key Capabilities & Notes |
| --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `native` | 1M context default, `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP, `--resume`, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `native` | 666K context default, `--fast` / `--no-fast` speed tiers + Codex-only Default Fast Mode (`defaultServiceTier: "fast"`), auto-archive threads, live mid-run steering (`codex-app-server`), per-run MCP (`tool_timeout_sec = 86400` for default-timeout runs), efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `native` (`--mode plan`) | Cross-harness Antigravity CLI (`--conversation` resume, effort-slug guard, `stream-json` stdin for >20KB prompts or injected host context). Caller label `antigravity` remains distinct for the App host session. Shared `~/.gemini/config/mcp_config.json` sync requires explicit confirmation (`--setup-agy-mcp` or UI confirm). |
| `minimax` | `mcode`, `minimax-code` | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) on Windows; supports `exec review` (stays on guarded user channel when host context is injected), stdin prompt, `--session` resume. Readonly mode uses prompt guardrails rather than native tool blocking. |
| `dsh` | `deepseek`, `deepseek-harness` | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (allowlisted `EXTERNAL_SWARM_*` + `AGY_*` env only, deleted on exit). Setting `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`). Resume (`--session-id`) requires matching `cwd` and `mode`. Configure non-PATH installs with `DSH_BIN`/`DSH_HOME` or `agentOverrides.dsh`. |
| `kimi` | `kimi-code`, `kimi-cli` | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` mutual-exclusion guard (never passes `-y`/`--yolo`/`--auto`/`--plan` with `-p`, never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs apply an ephemeral `--agent-file` (`[Read, Grep, Glob, mcp__external_swarm__*]`); `-S` resume falls back to `prompt-only`. Prompts >20KB or with injected host context hand off via file rather than `argv`. |
| `grok` | `grok-cli`, `grok-build`, `grokbuild`, `xai` | `tool-filtered` *(`grok-build`)* / `prompt-only` *(`grok-cli`)* | Dual-flavor auto-detection (cached safe `--help` probe; override via `EXTERNAL_SWARM_GROK_FLAVOR=grok-build\|grok-cli`; env overrides `GROK_BIN`, `GROK_HOME`): **Official `xai-org/grok-build` (`@xai-official/grok`)** uses `--output-format streaming-json`, `GROK_DISABLE_AUTOUPDATER=1`, `--prompt-file` (`.txt`, ephemeral `0o600` temp file when host context is injected), `-r` resume, efforts `low..max`, `--permission-mode dontAsk` tool-filtered readonly (`--allow "MCPTool(external_swarm*)"`) & non-`--always-approve` review, `<1s` device-code fast-fail (`accounts.x.ai/oauth2/device`), and `$GROK_HOME/config.toml` MCP (`tool_timeout_sec = 86400`, `startup_timeout_sec = 30`). **Community `superagent-ai/grok-cli` (`grok-dev`)** uses `--format json --no-sandbox`, `-s` resume, side-effect-free `GROK_MODEL` env pass-through (never `-m`), `exitCode === 0` error detection, and span-preserving `~/.grok/user-settings.json` MCP. |

## Cross-Platform Run Store

Every run dispatched through `scripts/delegate.mjs`, the sidecar UI, or the `external_swarm_*` MCP tools writes atomic metadata (`meta.json`), streaming parsed events (`events.jsonl`), and optional redacted host-context digests (`host-context.md`) with POSIX `0o700`/`0o600` permission hardening on macOS/Linux to:

- **Windows**: `%LOCALAPPDATA%\agy-external-swarm\runs\<runId>\`
- **macOS**: `~/Library/Application Support/agy-external-swarm/runs/<runId>/`
- **Linux**: `$XDG_STATE_HOME/agy-external-swarm/runs/<runId>/` (or `~/.local/state/agy-external-swarm/runs/<runId>/`)
- **Override**: Set `AGY_SWARM_CONSOLE_DIR` to store runs in a custom directory.

## Provider Activation, Default Invocation Profiles, Diagnostics, Overrides & Harness MCP

- **Side-Pane Controls**:
  - **Header Emblem, Clean Providers Button (`#btn-providers`) & High-Contrast `Clear`**: Displays the crisp `20×20` pixel-art Reimu Hakurei icon (`assets/logo.png`, served at `/logo.png` & `/favicon.ico`) beside the ellipsis-safe title; `#btn-providers` is a clean 24px icon button with no notification-style blue numeric badge (active provider counts appear in `title` / `aria-label`); `#btn-clear` uses refined dark/light contrast with legible disabled styling, maintaining zero horizontal overflow on 320px/360px narrow panes across all 7 provider pills.
  - **Overview Provider Filter Strip (`#provider-strip`)**: 7 brand-icon pills (including Grok Cyan icon `#0e7490` / `#67e8f9`) across the top of Overview. Click any pill to **filter runs by AI provider** (synchronized across **Overview**, **Tree**, and **Graph** with an inline filter summary bar and `Clear ×` — prevents accidental global disable while still showing `Off` badges, run counts, missing-CLI, and env-locked states). Click the strip gear button or `#btn-providers` to manage global switches.
  - **Providers Modal (`#providers-modal`)**: Central provider switchboard with global **`role="switch"`** toggles (optimistic patch `POST /api/settings` with a **4-second Undo toast** `#swarm-toast`; prevents disabling the last active provider), per-row **Default Invocation summary capsules** (e.g., `gpt-6.2-sol · xhigh · ⚡Fast` or `CLI default`), `Installed` / `Not found` / `Experimental` / `Overridden by env` status pills, lightweight read-only Grok flavor (`Flavor: grok-build` / `grok-cli`) & `GROK_HOME` hints, expandable **Default Invocation** & per-agent overrides (`defaultModel` with discovered local `(configured)`/`(suggested)` autocomplete, `defaultEffort`, Codex-only **Default Fast Mode** switch, plus `bin`, `homeDir`, `profile` with DSH profile autocomplete), a **Host Context & Memory** toggle section (master switch + 4 source checkboxes), **Connectivity & Health** checks (**`Check CLI`** version probe and isolated **`Live Test`** probe via `POST /api/providers/:id/test` — stripping `defaultEffort`/`defaultServiceTier` and setting `includeHostContext: false` — with structured diagnosis/fix and copyable login commands), one-click install command copy, **`Harness MCP: On / Off / Stale`** badges, per-provider **`Sync MCP`** (`POST /api/providers/:id/sync-mcp`) and **`Unsync MCP`** (`POST /api/providers/:id/unsync-mcp`, both prompting for explicit confirmation on shared `agy` config), plus batch **`Sync All`** (`POST /api/providers/sync-all-mcp`).
- **CLI Controls & Doctor (`scripts/delegate.mjs`)**:
  ```bash
  node scripts/delegate.mjs --agents --json
  node scripts/delegate.mjs --doctor --json             # Verify CLI binaries & versions for enabled providers
  node scripts/delegate.mjs --doctor grok --live --json # Isolated live connectivity probe for one provider
  node scripts/delegate.mjs --enable-agent kimi --json
  node scripts/delegate.mjs --disable-agent minimax --json
  node scripts/delegate.mjs --set-agent-model codex="gpt-6.2-sol" --json
  node scripts/delegate.mjs --set-agent-effort codex=xhigh --json
  node scripts/delegate.mjs --set-agent-fast codex=on --json
  node scripts/delegate.mjs --set-agent-bin dsh="<DSH_DIR>/node_modules/@deepseek-ai/dsh/lib/bin.js" --json
  node scripts/delegate.mjs --set-agent-home dsh="<DSH_HOME>" --json
  node scripts/delegate.mjs --set-agent-profile dsh="<profile>" --json
  node scripts/delegate.mjs --host-context on --json    # Persistent host context default (on|off)
  ```
- **Default Invocation Semantics**:
  - **Codex-only Default Fast Mode (`defaultServiceTier: "fast"`)**: Automatically applied **only when the effective model is empty or matches `agentOverrides.codex.defaultModel`**; explicit switches to another model do not silently carry Fast. Disable per run via `--no-fast` / `serviceTier: "default"` / Spawn Modal **Standard** (`value="default"`), which persists `"default"` and is inherited on follow-ups.
  - **DSH `defaultEffort` note**: Setting `defaultEffort` on `dsh` without `defaultModel` triggers Cordis `agent-default-model` resolution from profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`).
- **Environment Overrides**: Set `EXTERNAL_SWARM_ENABLED_AGENTS=claude,codex,kimi,grok` to enable only the listed providers (`enabledSource: "env"`, locking UI toggles as `"Overridden by env"` without overwriting `settings.json`), `EXTERNAL_SWARM_HOST_CONTEXT=0|1` to override `hostContextEnabled` (`hostContextSource: "env"`), `EXTERNAL_SWARM_GROK_FLAVOR=grok-build|grok-cli` to pin Grok CLI flavor without mutating cache, and `EXTERNAL_SWARM_AUTO_TIMEOUT` / `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` (supports `0` / `no` / `off` / `infinite` / `unlimited`; surfaces exact lock variable in `envLockedTimeoutSource`).
- **Disable Semantics**: Disabling a provider blocks new `spawnRun` and `followUpRun` calls with `SwarmError("AGENT_DISABLED", 409)`, while leaving `status`, `list`, `wait`, `steer`, `answer`, `export`, and `kill` unaffected for existing runs.

## Host Context & Memory Bridge (`lib/context-bridge.mjs`)

- **Default On & 4 Configurable Sources**: Enabled by default (`hostContextEnabled: true`) with 4 sources (`workspaceInstructions` including `GROK.md`, `hostMemory`, `sessionHistory`, `siblingRuns`), toggled in `#providers-modal`, via `delegate.mjs --host-context on|off`, or via `EXTERNAL_SWARM_HOST_CONTEXT=0|1`. Skip per run with `--no-host-context` (CLI), `includeHostContext: false` (Sidecar API / MCP), or the Spawn Modal checkbox.
- **Safety & Scoping Guardrails**: 300ms fail-open budget; automatic secret redaction (`redactSecrets`); inline prefix wrapped in `<host_context trust="reference-only">...</host_context>` (escaping `<`/`>`); global rules (`GEMINI.md`, `CLAUDE.md`, `AGENTS.md`, `$GROK_HOME/AGENTS.md`, `$GROK_HOME/GROK.md`) listed as paths only and never inlined (private session dirs including `$GROK_HOME/sessions` isolated); `sessionHistory` requires an exact session/conversation ID (`ANTIGRAVITY_CONVERSATION_ID`, `CLAUDE_SESSION_ID`, `CODEX_THREAD_ID`) and only runs at `depth === 0`; `siblingRuns` omits `finalOutput`; nested subagents (`depth > 0`) strip `hostMemory` and `sessionHistory` (≤ 1.5 KB cap vs. ≤ 6.5 KB at root); automatically skipped on resume, bare review, or live health probes; host-context-injected prompts for `agy`, `kimi`, and `grok` (both flavors) never pass via `argv` or persist to `<runDir>/prompt.*`.
- **Digest Inspection**: Full redacted digest (≤ 24 KB) is stored at `<runDir>/host-context.md` (`0o600`, `runMeta.prompt` untouched) and served read-only at `GET /api/runs/:runId/host-context` (token-authenticated; supports `?format=raw`).

## `Auto-stop` Full-Chain Compatibility & Dynamic Renewal

- **Uniform 7-CLI Enforcement & Live Extension**: The top-bar `Auto-stop` switch and duration dropdown (`30m` / `1h` / `2h` / `4h`) apply uniformly across all 7 CLIs. Active runs launched with the global default (`timeoutSource: "default"`) re-check `meta.json` and `settings.json` at deadline: extending the global duration dynamically reschedules the remaining time and appends a `system/TIMEOUT` timeline event (`Auto-stop extended to <N>s`); turning global `Auto-stop` OFF allows indefinite completion (`Auto-stop disabled globally; continuing without timeout`); genuine expiration emits an `error/TIMEOUT` event before terminating the process tree (hardened `SystemRoot\System32\taskkill.exe` + `SIGKILL` fallback on Windows). Shortening the duration or toggling `OFF -> ON` never retroactively kills already-running tasks.
- **`timeoutSource` & Follow-Up Inheritance**: Runs persist `timeoutSource` (`"default"` | `"explicit"` | `"explicit-disabled"`, historical v2.4 runs `null`). Follow-ups inherit `noTimeout: true` **only** when `timeoutSource === "explicit-disabled"` (from `--no-timeout` or `--disable-timeout` / **∞ No Limit**), ensuring that re-enabling global `Auto-stop` restores timeout protection on subsequent follow-ups.
- **Long MCP Tool Timeouts & Race-Free UI**: Codex (`~/.codex/config.toml`) and official Grok (`$GROK_HOME/config.toml`) MCP configs default to `tool_timeout_sec = 86400` (Codex per-run MCP uses `86400` for default-timeout runs). `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` accepts `0`/`no` alongside `off`/`infinite` and surfaces the exact locking variable in `envLockedTimeoutSource`. The sidecar UI sequences optimistic timeout updates (`settingsClientSeq` / `latestTimeoutSeq`) to prevent toggle/dropdown snap-back.

## Cross-Harness MCP Bridge (All 7 CLIs)

`lib/mcp-server.mjs` provides a dependency-free stdio MCP server exposing **10 tools**. `claude`, `codex`, and `dsh` receive inline per-run MCP overrides; `agy`, `minimax`, `kimi`, and `grok` use their synced host MCP config (`setup.mjs --yes` auto-registers already-installed `minimax`/`kimi`/`dsh`/`grok`; `--setup-agy-mcp` or UI Sync MCP confirms `agy`). Lineage env vars (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, `AGY_SWARM_CONSOLE_DIR`) are backed by a **PPID ancestor-chain fallback** (inspecting up to 6 parent PIDs against active runs) so nested trees and depth caps (`AGY_MAX_DELEGATION_DEPTH`, default `4`) hold across every harness.

Available MCP tools (10 tools):
- `external_swarm_spawn`: Spawn a child subagent for any enabled provider (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`, `grok` or aliases; supports `wait`, `worktree: true`, `noTimeout: true`, `serviceTier: "default"` to force Codex default Fast off, and `includeHostContext: false` for one-way opt-out — `true` cannot override a disabled global setting).
- `external_swarm_followup`: Resume an existing run's session with a follow-up prompt (auto-reuses an uncleaned managed worktree; preserves `"default"` service tier when Fast was explicitly disabled; inherits `noTimeout: true` only when `timeoutSource === "explicit-disabled"`; enforces matching `cwd` and `mode` for `dsh`).
- `external_swarm_steer`: Inject a live mid-run steering or interjection message into an active `claude` (`stream-json`) or `codex` (`app-server` `turn/steer` / `turn/interrupt`) run without restarting it (`deliveryMode: "live"`), queue into Harness MCP inbox (`deliveryMode: "inbox"`), or honestly report `deliveryMode: "unreachable"` with a warning when neither a live channel nor connected Harness MCP is available.
- `external_swarm_wait`: Event-driven wait (`fs.watch` + low-frequency fallback) for one or more async `runIds` (`mode: "any" | "all"`, `timeoutSec`).
- `external_swarm_note`: Emit structured progress updates (`level: "info" | "warn" | "milestone"`) onto the run's live timeline.
- `external_swarm_ask`: Post a question (`prompt`, optional `choices[]`), highlight the run as `Needs Input` in the side pane, and optionally wait (`wait !== false`) until answered.
- `external_swarm_status`: Inspect a run's metadata (`needsInput`, `pendingQuestion`, `worktree`, `changedFiles`, `readonlyEnforcement`, `defaultsApplied`, `hostContext`, `timeoutSource`) and recent timeline events.
- `external_swarm_list`: List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill`: Terminate an active run (and optionally its descendants with `cascade: true`).
- `external_swarm_settings`: Read settings (including read-only `hostContextEnabled`, `hostContextSources`, and `envLockedTimeoutSource`, plus the live 7-provider `agents[]` matrix: `id`, `label`, `enabled`, `available`, `defaultModel`, `defaultModelSource`, `defaultEffort`, `defaultServiceTier`, `liveSteer`, `mcpRegistered`, `readonlyEnforcement`, and read-only cached `flavor` for `grok`) or update `enabledAgents`, auto-timeout (`autoTimeoutEnabled`, `defaultTimeoutSec`), context/archive defaults, or disable timeout on a running subagent (`timeoutSource: "explicit-disabled"`). **Security guardrail:** MCP `external_swarm_settings` is strictly prohibited from modifying or resetting `agentOverrides`, `hostContextEnabled`, or `hostContextSources` (`allowOverrides: false`; `reset: true` preserves them); these can only be changed locally via `delegate.mjs`, `settings.json`, or the trusted Sidecar UI.

## Lifecycle Hooks & Parallel Worktree Isolation

- **Automatic Lifecycle Hooks (`hooks.json` + `hooks/swarm-hook.mjs`)**: Registers `PreInvocation` (notifies once when runs enter `Needs Input` or newly complete) and `Stop` (reminds once if active background runs are still running for the current chat). Strictly fail-open, zero HTTP calls, and prompt-injection safe.
- **Git Worktree Isolation (`--worktree` / `worktree: true`)**: Isolates parallel write-mode runs in managed branches (`ext-swarm/<runId>`) under `<swarmRoot>/worktrees/<runId>` outside the repo working tree. Inspect `changedFiles` on completion and clean up via `delegate.mjs --cleanup-worktree "<runId>"` or the Detail View button.

## Live Side-Pane Board & Controls

The `external-swarm/board` sidecar (v2.5.0) serves `/logo.png`, `/favicon.ico`, `/api/runs`, `/api/runs/:runId`, `/api/runs/:runId/host-context`, `/api/events`, `/api/capabilities` (with 10s TTL cache + `agents[]` schema covering all 7 CLIs, zero-spawn cached Grok `flavor`, `defaultModelSource`, `defaultEffort`, `defaultServiceTier`, `hostContextEnabled`/`hostContextSource`/`hostContextSources`, `modelMeta`, `resolvedHomeDir`, `profiles`, `loginHint`, and local model discovery), `/api/settings` (patch merge + `envLockedTimeoutSource` + `application/json` & non-null `Origin` guards for `agentOverrides`, `hostContextEnabled`, and `hostContextSources`), `/api/providers/:id/test` (`version` / `live`), `/api/providers/:id/mcp-status`, `/api/providers/:id/sync-mcp`, `/api/providers/:id/unsync-mcp`, `/api/providers/sync-all-mcp`, `/api/runs/:runId/answer`, `/api/runs/:runId/worktree/cleanup`, and `/api/runs/:runId/export`:

- **Pixel-Art Emblem, Brand Icons & High-Contrast Header**: Renders the crisp pixel-art Reimu Hakurei icon (`assets/logo.png`) in the top bar alongside zero-dependency SVG brand icons (`sidecars/board/icons.js`, including the Cyan star-orbit Grok icon) across Overview cards, `#provider-strip`, `#providers-modal`, Tree, Graph SVG, Detail headers, and Spawn Modal — keeping `antigravity` (App host) visually distinct from `agy` (CLI), removing notification badges from `#btn-providers`, improving `#btn-clear` dark/light contrast & disabled legibility, and sequencing optimistic `Auto-stop` toggle/dropdown updates without snap-back.
- **Per-Conversation Isolation**: Captures `ANTIGRAVITY_CONVERSATION_ID` and defaults to **This chat** with an **All chats** switch.
- **Board Tabs**: `Overview` (with 7-pill `#provider-strip` AI filter bar linked across Overview/Tree/Graph, status filters, `Needs Input` badges, and card-level **Re-run**), `Tree`, `Graph` (interactive SVG call graph with replay), and `Raw`.
- **Detail Inspector**: Live streaming banner, live effective timeout status for active default-timeout runs (`∞ Unlimited (global OFF)` / `<duration> (extended)`), **`Context` badge & on-demand digest preview** (`GET /api/runs/:runId/host-context`), inline **Needs Input** Q&A card, **Compact / Detailed** timeline toggle with **automatic coalescing of adjacent streaming `THINK` and `MSG` fragments**, `TIMEOUT` timeline events, default-collapsed single-line rows for all `THINK` blocks, verbose/intermediate `MSG` chatter, and tool/command rows (preserving user expand/collapse state across SSE updates) while keeping **final conclusions (`result` / terminal reply) expanded by default**, a compact **`Expand all` / `Collapse all`** toolbar toggle, worktree badge + **Clean Worktree**, collapsible **Changed Files**, **Export MD**, one-click **Re-run** on finished runs (prefilling explicit timeout settings), dual-mode **Live Steer / Send Follow-up** composer (with honest unreachable Steer banner & disabled send when an active run has neither a live steer channel nor connected Harness MCP inbox, and auto-disabled Follow-up when the provider is disabled), **∞ No Limit**, and **Kill / Kill Tree**.
- **Data-Driven Spawn Modal & Smart Spawn Memory**: Dynamically renders enabled providers from `/api/capabilities` (`enabled && !available` shown disabled as `(not installed)`, disabled providers hidden) with brand-icon quick tabs, per-provider local model autocomplete across all 7 CLIs, and provider-specific controls (Claude 1M / Codex 666K context, dynamic Codex Speed Tier showing `Provider default (⚡Fast)` and `Standard` (`default`), Full Access, Browser/Official Plugins, Worktree Isolation, Include Host Context, plus `kimi`/`minimax`/`grok` readonly notes). Supports one-click **Re-run** prefill (including explicit timeout choices `explicit` / `explicit-disabled`), remembers your last root Spawn preferences (`agent`, `mode`, `cwd`, `model`, `effort`, `serviceTier`), and tracks `defaultsSig[agent]` to auto-invalidate stale cached model/effort/tier preferences when provider defaults change (with a **Reset defaults** action).

## Agent Guidelines

1. **Preflight, doctor & setup**: If a CLI is missing (`BIN_NOT_FOUND`), unresponsive, or registrations are incomplete, run `node scripts/setup.mjs --verify --json`, `node scripts/delegate.mjs --agents --json`, and `node scripts/delegate.mjs --doctor --json` (or `--doctor <agent> --live --json` for an isolated connectivity probe). Repair registrations and auto-sync installed `minimax`/`kimi`/`dsh`/`grok` MCP configs via `node scripts/setup.mjs --yes` (add `--setup-agy-mcp` to explicitly register shared `agy` MCP, `--install-clis` to auto-install Claude/Codex, `--install-grok` to auto-install official Grok CLI, or `--skip-grok` to skip Grok MCP). Never overwrite corrupt host configs; guide the user through one-time CLI login when required (e.g., `grok login` if official `grok-build` fast-fails on device-code auth).
2. **Always pass `--title "<task title>"`** when invoking `delegate.mjs`, and pass `--worktree` (or MCP `worktree: true`) for parallel write-mode subagents in the same Git repository.
3. **Inspect, doctor, wait, steer, answer, export, and clean up cleanly**:
   ```bash
   node delegate.mjs --agents --json
   node delegate.mjs --doctor --json
   node delegate.mjs --wait "<runId1>,<runId2>" --wait-mode any --json
   node delegate.mjs --steer "<runId>" --text "<guidance>" --json
   node delegate.mjs --answer "<runId>" --text "<reply>" --json
   node delegate.mjs --export-md "<runId>"
   node delegate.mjs --cleanup-worktree "<runId>" --json
   node delegate.mjs --clear-finished --this-chat --json
   ```
4. **Surface the side-pane pill** (at most once per response) whenever dispatching external CLI subagents while `external-swarm` is enabled:
   ```markdown
   [External Swarm](sidecar://external-swarm/board/)
   ```
5. **Plugin management**: Link to `[External Swarm](customization://external-swarm)` when the user wants to enable, disable, or configure the plugin.
