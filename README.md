# External Swarm (`swarm-claude-codex`)

[![CI](https://github.com/teasunning0721/swarm-claude-codex/actions/workflows/ci.yml/badge.svg)](https://github.com/teasunning0721/swarm-claude-codex/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

A self-contained, cross-platform Antigravity plugin and cross-harness stdio MCP bridge (**v2.6.0**) that enables **Antigravity** and **7 external AI CLIs** — **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, **Antigravity CLI (`agy`)**, **MiniMax Code (`minimax` / `mcode`)**, **DeepSeek Harness (`dsh`)**, **Kimi Code (`kimi`)**, and **Grok CLI (`grok`)** — to invoke one another as subagents with brand-icon live visualization, per-provider default invocation profiles, cross-harness host context & memory bridging, dynamic Auto-stop timeout controls, silent auto-update & one-click zero-downtime hot-swap self-updates, one-click provider activation/deactivation, Git worktree isolation, lifecycle hooks, and interactive Q&A controls.

- **Zero external npm dependencies** (pure Node.js >= 20 ESM)
- **7 AI CLI Providers, Dual-Flavor Grok Support, Default Invocation Profiles & Switchboard**: Unified registry (`lib/providers.mjs`) supporting `claude`, `codex`, `agy`, `minimax` *(experimental)*, `dsh`, `kimi`, and **`grok`** (with automatic dual-flavor detection across official **`xai-org/grok-build`** and community **`superagent-ai/grok-cli`**), with custom brand SVG icons across every view, an Overview AI filter strip (`#provider-strip`, 7 pills synced across Overview/Tree/Graph to prevent accidental global disable), a central Providers modal (`#providers-modal`) with `role="switch"` toggles + Undo toast, **Default Invocation Profiles** (custom `defaultModel`, `defaultEffort`, and Codex-only `defaultServiceTier: "fast"`), **Check CLI** / **Live Test** health probes, custom path/profile overrides, **Harness MCP: On / Off / Stale** indicators + **Sync MCP** / **Unsync MCP** / **Sync All**, CLI management & diagnostics flags (`--agents`, `--doctor [agent] [--live]`, `--enable-agent`, `--disable-agent`, `--set-agent-*`), and `EXTERNAL_SWARM_ENABLED_AGENTS` env overrides
- **Cross-Harness Host Context & Memory Bridge (`lib/context-bridge.mjs`)**: Enabled by default (`hostContextEnabled: true`) with 4 configurable sources (`workspaceInstructions`, `hostMemory`, `sessionHistory`, `siblingRuns`), automatic secret redaction, `<host_context trust="reference-only">` prompt guardrails, 300ms fail-open collection budget, depth-gated nested propagation (`depth > 0` never forwards `hostMemory`/`sessionHistory`), atomic `0o600` digest files (`<runDir>/host-context.md`), and per-run/global opt-out (`--no-host-context`, `EXTERNAL_SWARM_HOST_CONTEXT=0`)
- **Full-Chain `Auto-stop` Timeout Hardening**: Top-bar `Auto-stop` toggle and duration selector (`30m` / `1h` / `2h` / `4h`) apply uniformly across all 7 CLIs with live mid-run extension (re-reading settings at deadline and logging `TIMEOUT` timeline events), non-retroactive shortening / `OFF -> ON` safety, `timeoutSource` (`default` / `explicit` / `explicit-disabled`) tracking so re-enabling global `Auto-stop` restores timeout protection on subsequent follow-ups, `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC=0|no` support with `envLockedTimeoutSource` reporting, `tool_timeout_sec = 86400` MCP defaults for Codex & Grok, and race-free optimistic UI updates
- **Silent Update Detection, One-Click Self-Updater & Same-Port Hot-Swap Launcher (`lib/updater.mjs`, `lib/update-recovery.mjs`)**: Completely hidden when up-to-date, offline, or disabled (zero noise); detects newer SemVer versions via zero-rate-limit `raw.githubusercontent.com` (ETag + 6h cache) and `releases/latest` redirects, surfacing a compact `↑ vX.Y.Z Update` pill in `.header-controls` (plus manual `Check updates` in `#providers-modal`); supports both **Git installs** (`@{u}` upstream `fetch` + `merge --ff-only`, non-interactive anti-popup env, protecting dirty/diverged trees) and **Copy installs** (pure-Node safe tar/gzip extraction with 20 MB / 50 MB caps, PAX commit SHA checks, and `<swarmRoot>/update/` journaled transactions with rollback + boot crash recovery), hash-checked skill sync without touching `config.json`, same-port/same-token/same-PID TCP proxy launcher hot-swap (`sidecars/board/main.mjs` → `server.mjs`) that drains active runs without interruption, CLI `--check-update` / `--update`, and strict CSRF/SSRF guardrails (never exposed via MCP)
- **Cross-platform** (Windows, macOS, Linux) with POSIX `0o700`/`0o600` run-store permission hardening and symlink protection
- **Bundled always-on AI rule (`rules/AGENTS.md`)** and **Antigravity lifecycle hooks (`hooks.json`)** (`PreInvocation` + `Stop`) that keep the host agent notified about `Needs Input`, newly finished runs, and active background subagents — and auto-install/register missing CLIs and MCP bridges
- **High-context, Full Access, Official Plugin & Auto-Archive Defaults**: Launches **Claude Code** with **1M context** (`[1m]` + `--autocompact 1M`) and **`--chrome`** browser integration, and **Codex / GPT** with **666K context** (`model_context_window=666000`, `model_auto_compact_token_limit=580000`) plus official browser/computer-use/plugin features, **Full Access** by default (opt-out via `--sandboxed`), automatic `chrome-devtools` MCP bridging, and **automatic Codex session archiving** on completion
- **Git Worktree parallel write isolation** (`--worktree` / `worktree: true`) so concurrent write-mode subagents never collide on the main working tree
- **Cross-Harness Mutual Calls & Live Mid-Run Steering**: **10 `external_swarm_*` MCP tools** (`spawn`, `followup`, `steer`, `status`, `list`, `kill`, `settings`, `wait`, `note`, `ask`) with PPID ancestor-chain lineage fallback across all 7 harnesses, real-time Claude `stream-json` & Codex `app-server` (`turn/steer` / `turn/interrupt`) steering channels, unified parent-child run trees, and **per-conversation isolation** (`This chat` / `All chats`)
- **Official-`swarm`-parity side-pane UI** (pixel-art Reimu Hakurei icon `assets/logo.png`, zero-noise conditional `↑ vX.Y.Z Update` header pill + `#providers-modal` Plugin Updates check, notification-free `#btn-providers`, high-contrast dark/light `Clear` button, `Overview`, `Tree`, `Graph`, `Raw`, `Detail` with Compact/Detailed timeline, automatic coalescing of streaming `THINK`/`MSG` fragments, default-collapsed `THINK` and intermediate chatter with expanded final replies + `Expand all` / `Collapse all`, `Context` digest preview, live effective timeout status, Needs Input inline reply box, Changed Files summary, Export Markdown, one-click **Re-run** with explicit timeout prefill & `defaultsSig`-aware Spawn preference memory, honest unreachable Steer feedback, local model discovery across all 7 CLIs, `Stopped` vs `Failed` counters, narrow-pane `320px`/`360px` zero-overflow layout across all 7 provider pills, and race-free unlimited/auto-stop timeout controls)

---

## Supported AI CLIs (v2.6.0)

| Canonical ID | Aliases | Binary / Env Overrides | Default Config & MCP Paths | Readonly Enforcement | Core Capabilities & Notes |
| --- | --- | --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `claude` (`CLAUDE_BIN`) | `~/.claude/settings.json`<br>`~/.claude.json` | `native` | 1M context default, `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP injection, `--resume`, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `codex` (`CODEX_BIN`, `CODEX_HOME`) | `~/.codex/config.toml` | `native` | 666K context default, `--fast` / `--no-fast` speed tiers + Codex-only Default Fast Mode (`defaultServiceTier: "fast"`), automatic session archiving, live mid-run steering (`codex-app-server`), per-run MCP injection (`tool_timeout_sec = 86400` for default-timeout runs), efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `agy` (`AGY_BIN`, `ANTIGRAVITY_CONFIG_DIR`) | `~/.gemini/antigravity-cli/settings.json`<br>`~/.gemini/config/mcp_config.json` *(shared)* | `native` (`--mode plan`) | Cross-harness Antigravity CLI (`--conversation` resume, effort-slug conflict guard, `stream-json` stdin for >20KB prompts or injected host context, efforts `low..max`). Caller label `antigravity` stays reserved for the Antigravity App host session. Shared MCP registration requires explicit confirmation (`--setup-agy-mcp` or UI confirm). |
| `minimax` | `mcode`, `minimax-code` | `mcode` (`MINIMAX_BIN`, `MCODE_BIN`, `MINIMAX_DATA_DIR`) | `~/.minimax/config.yaml`<br>`~/.minimax/mcp.json` | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) on Windows to avoid `.cmd` length limits; supports `exec review` (stays on guarded user channel when host context is injected), stdin prompt (`--input -`), `-o last-message.txt` fallback, `--session` resume, efforts `low..xhigh`. Readonly relies on prompt guardrails (no native headless write lock). |
| `dsh` | `deepseek`, `deepseek-harness` | `dsh` (`DSH_BIN`, `DSH_HOME`, `DSH_BASE`) | `$DSH_HOME/cordis.patch.yml` *(default `~/.dsh/`)*<br>`$DSH_HOME/profiles/<profile>/cordis.patch.yml` | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (strict `EXTERNAL_SWARM_*` + `AGY_*` env allowlist, deleted on exit). Setting `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from your DSH profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`). Resume (`--session-id`) requires matching `cwd` and `mode`. Supports non-PATH installs via `DSH_BIN`/`DSH_HOME` or UI/CLI `agentOverrides.dsh`. |
| `kimi` | `kimi-code`, `kimi-cli` | `kimi` (`KIMI_BIN`, `KIMI_CODE_HOME`) | `~/.kimi-code/config.toml`<br>`~/.kimi-code/mcp.json` | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` mutual-exclusion guard (never passes `-y`/`--yolo`/`--auto`/`--plan` with `-p`; never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs apply an ephemeral `0600` `--agent-file` limiting tools to `[Read, Grep, Glob, mcp__external_swarm__*]`; `-S` resume falls back to `prompt-only`. Prompts >20KB or with injected host context hand off via file rather than `argv`. Efforts `low..max`. |
| `grok` | `grok-cli`, `grok-build`, `grokbuild`, `xai` | `grok` (`GROK_BIN`, `GROK_HOME`, `EXTERNAL_SWARM_GROK_FLAVOR`) | `$GROK_HOME/config.toml` *(official `grok-build`, default `~/.grok/config.toml`)*<br>`~/.grok/user-settings.json` *(community `grok-cli`)* | `tool-filtered` *(`grok-build`)* / `prompt-only` *(`grok-cli`)* | Dual-flavor auto-detection (cached safe `--help` probe; override via `EXTERNAL_SWARM_GROK_FLAVOR=grok-build\|grok-cli`):<br>• **Official `xai-org/grok-build` (`@xai-official/grok`)**: `--output-format streaming-json`, `GROK_DISABLE_AUTOUPDATER=1`, `--prompt-file` (`.txt`, ephemeral `0o600` temp file when host context is injected), `-r` resume, efforts `low..max`, `readonly` via `--permission-mode dontAsk --tools ... --allow "MCPTool(external_swarm*)"`, `review` via `--permission-mode dontAsk` (never `--always-approve`), `<1s` fast-fail on device-code prompts (`accounts.x.ai/oauth2/device`), MCP in `$GROK_HOME/config.toml` (`tool_timeout_sec = 86400`, `startup_timeout_sec = 30`).<br>• **Community `superagent-ai/grok-cli` (`grok-dev`)**: `--format json --no-sandbox`, `-s` resume, side-effect-free `GROK_MODEL` env pass-through (never `-m`), prompt-file handoff >20KB or with host context, catches `exitCode === 0` error events, span-preserving MCP sync in `~/.grok/user-settings.json`. |

---

## AI Quickstart Prompt (Copy-Paste into Antigravity)

Want your AI assistant to set everything up automatically? Paste this into Antigravity:

> Install and set up `https://github.com/teasunning0721/swarm-claude-codex` as an Antigravity plugin (`node scripts/setup.mjs --yes --install-clis`). Verify all 7 supported CLIs (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`, `grok`) with `node scripts/setup.mjs --verify --json` and `node scripts/delegate.mjs --agents --json`. Once ready, let me know which CLIs are available and whether any still need one-time login.

Once installed, the bundled always-on rule (`rules/AGENTS.md`), lifecycle hooks (`hooks.json`), and skills (`skills/external-swarm`, `skills/delegate-claude-codex`) are automatically loaded by Antigravity so the AI knows how to delegate across all 7 CLIs, manage active providers, isolate parallel edits with Git worktrees, wait cleanly for async runs, answer interactive questions, and clean up finished runs.

---

## Requirements

- **Node.js** `>= 20.0.0` (tested in CI on Node 20 and 22 across Ubuntu, macOS, and Windows)
- **One or more supported AI CLIs**: `claude`, `codex`, `agy`, `mcode` (`minimax`), `dsh`, `kimi`, or `grok` (`claude` and `codex` can be auto-installed via `node scripts/setup.mjs --yes --install-clis`; optional CLIs support `--install-minimax`, `--install-dsh`, `--install-kimi`, `--install-grok`)
- **Git** (optional; required only when using `--worktree` isolation or changed-files inspection)
- **Antigravity** (optional for standalone CLI/MCP usage; required for the native side-pane UI and `hooks.json` lifecycle notifications)

---

## One-Click Installation & Setup

Clone the repository from [https://github.com/teasunning0721/swarm-claude-codex](https://github.com/teasunning0721/swarm-claude-codex) (or download it), then run the cross-platform setup tool:

```bash
git clone https://github.com/teasunning0721/swarm-claude-codex.git
cd swarm-claude-codex

# Register plugin, hooks, always-on AI rules, skills, Claude/Codex MCP,
# and auto-sync MCP for any already-installed minimax / kimi / dsh / grok:
node scripts/setup.mjs --yes

# Also auto-install missing Claude Code and/or Codex CLIs in one step (add --install-grok for official Grok CLI):
node scripts/setup.mjs --yes --install-clis

# Explicitly confirm syncing external_swarm into shared ~/.gemini/config/mcp_config.json for agy CLI:
node scripts/setup.mjs --yes --setup-agy-mcp
```

Preview planned changes without modifying any files first:

```bash
node scripts/setup.mjs --dry-run
```

Verify all registrations and detect all 7 CLIs (read-only):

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
| `--verify` | Verify plugin files, `hooks.json` / `hooks/swarm-hook.mjs`, `rules/AGENTS.md`, Antigravity `config.json`, skills, and binary + MCP status for all 7 CLIs |
| `--uninstall` | Remove `external-swarm` registrations and installed copies (cleans both Grok MCP targets if present) |
| `--install-clis` | Auto-install missing Claude Code and/or Codex CLIs using official installers (skips already-installed CLIs) |
| `--install-claude` | Auto-install Claude Code CLI if missing |
| `--install-codex` | Auto-install OpenAI Codex CLI if missing |
| `--install-grok` | Auto-install official Grok CLI (`xai-org/grok-build`) if missing (optional installers also include `--install-minimax`, `--install-dsh`, `--install-kimi`) |
| `--setup-agy-mcp` | Explicitly confirm syncing `mcpServers.external_swarm` into shared `~/.gemini/config/mcp_config.json` for Antigravity CLI (`agy`) |
| `--link` | Symlink/junction plugin and skills instead of copying |
| `--skip-antigravity` | Skip Antigravity plugin files and `config.json` |
| `--skip-skills` | Skip installing `skills/` into Antigravity skills directory |
| `--skip-claude` | Skip registering `external_swarm` in `~/.claude.json` |
| `--skip-codex` | Skip registering `[mcp_servers.external_swarm]` in `~/.codex/config.toml` |
| `--skip-minimax` | Skip auto-syncing `external_swarm` in `~/.minimax/mcp.json` |
| `--skip-kimi` | Skip auto-syncing `external_swarm` in `~/.kimi-code/mcp.json` |
| `--skip-dsh` | Skip auto-syncing `mcp-external-swarm` in `$DSH_HOME/cordis.patch.yml` |
| `--skip-grok` | Skip auto-syncing `external_swarm` in `$GROK_HOME/config.toml` or `~/.grok/user-settings.json` |
| `--json` | Emit structured JSON output |

### What `setup.mjs` Registers (via Shared `lib/host-mcp.mjs`)

1. **Antigravity Plugin, Hooks & Sidecar**: Copies runtime files (including `hooks.json`, `hooks/swarm-hook.mjs`, and `rules/AGENTS.md`) to `~/.gemini/config/plugins/external-swarm` (or `%USERPROFILE%\.gemini\config\plugins\external-swarm` on Windows) and merges `plugins["external-swarm"]` + `sidecars["external-swarm/board"]` into `config.json` while preserving all existing settings.
2. **Antigravity Skills**: Installs `external-swarm` and `delegate-claude-codex` into `~/.gemini/config/skills/`.
3. **Claude Code & Codex MCP Bridges**: Merges `mcpServers.external_swarm` into `~/.claude.json` and updates `[mcp_servers.external_swarm]` in `~/.codex/config.toml` (with `tool_timeout_sec = 86400`, preserving existing values `>= 600`, comments, and sibling tables).
4. **Installed `minimax` / `kimi` / `dsh` / `grok` Auto-Sync**: Automatically detects already-installed MiniMax Code (`~/.minimax/mcp.json`), Kimi Code (`~/.kimi-code/mcp.json`, with `"deferred": false`), DeepSeek Harness (`$DSH_HOME/cordis.patch.yml`, `id: mcp-external-swarm`), and **Grok CLI** (writing `[mcp_servers.external_swarm]` with `tool_timeout_sec = 86400` and `startup_timeout_sec = 30` to `$GROK_HOME/config.toml` for official `grok-build`, or performing a span-preserving JSON update with `label: "External Swarm"` to `~/.grok/user-settings.json` for community `grok-cli`, preserving >53-bit integers) and idempotently registers `external_swarm` — never creating empty directories for tools that are not installed.
5. **Explicit `agy` Shared MCP Confirmation**: Only writes `~/.gemini/config/mcp_config.json` when `--setup-agy-mcp` is passed (or when confirmed via the **Sync MCP** button in the UI Providers modal).
6. **Host Config Safety**: Every write in `lib/host-mcp.mjs` enforces a 2 MB size cap, rejects symlinks, refuses to overwrite malformed or duplicate-ID JSON/TOML/YAML configs, writes a `.bak` backup before first modification, and replaces atomically. `--uninstall` cleans both Grok MCP config files if present.

---

## Usage

### 1. CLI Delegation (`scripts/delegate.mjs`)

```bash
# Read-only reviews across any of the 7 CLIs (canonical IDs or aliases)
node scripts/delegate.mjs codex   --cwd "<repo>" --mode readonly --effort high --fast --title "Codex review" --json -- "Review lib/store.mjs for edge cases."
node scripts/delegate.mjs claude  --cwd "<repo>" --mode readonly --title "Claude review" --json -- "Inspect module boundaries."
node scripts/delegate.mjs kimi    --cwd "<repo>" --mode readonly --title "Kimi audit" --json -- "Audit error handling and boundary checks."
node scripts/delegate.mjs dsh     --cwd "<repo>" --mode readonly --title "DSH analysis" --json -- "Check locking invariants."
node scripts/delegate.mjs agy     --cwd "<repo>" --mode readonly --title "AGY plan review" --json -- "Draft a migration checklist."
node scripts/delegate.mjs minimax --cwd "<repo>" --mode readonly --title "MiniMax check" --json -- "Review docs clarity (read-only)."
node scripts/delegate.mjs grok    --cwd "<repo>" --mode readonly --title "Grok review" --json -- "Inspect edge cases and error handling."

# Scoped write task & parallel Git worktree isolation (ext-swarm/<runId>)
node scripts/delegate.mjs claude --cwd "<repo>" --mode write --worktree --title "Isolated refactor" --json -- "Refactor module A and run unit tests."

# Uncommitted diff review
node scripts/delegate.mjs codex   --cwd "<repo>" --mode review --uncommitted --title "Codex diff review" --json
node scripts/delegate.mjs minimax --cwd "<repo>" --mode review --title "MiniMax diff review" --json

# Multi-turn follow-up using sessionId (dsh requires matching --cwd and --mode)
node scripts/delegate.mjs claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Follow-up" --json -- "Summarize remaining risks."

# Event-driven wait, live mid-run steering (Claude/Codex), answer Q&A, export Markdown, and clean up worktrees
node scripts/delegate.mjs --wait "<runId1>,<runId2>" --wait-mode any --timeout 300 --json
node scripts/delegate.mjs --steer "<runId>" --text "Focus on module B next." --json
node scripts/delegate.mjs --steer "<runId>" --interrupt --text "Stop current refactor and switch to option B." --json
node scripts/delegate.mjs --answer "<runId>" --text "Proceed with option B" --json
node scripts/delegate.mjs --export-md "<runId>"
node scripts/delegate.mjs --cleanup-worktree "<runId>" --json

# Inspect tree, status, global config, host context, timeouts, auto-archive, updates, kill, or prune finished runs
node scripts/delegate.mjs --list --this-chat --json
node scripts/delegate.mjs --status "<runId>" --json
node scripts/delegate.mjs --config --json
node scripts/delegate.mjs --check-update --json
node scripts/delegate.mjs --update --json
node scripts/delegate.mjs --host-context off --json
node scripts/delegate.mjs --auto-timeout off --json
node scripts/delegate.mjs --auto-archive on --json
node scripts/delegate.mjs --archive-finished --json
node scripts/delegate.mjs --disable-timeout "<runId>" --json
node scripts/delegate.mjs --kill "<runId>" --cascade --json
node scripts/delegate.mjs --clear-finished --this-chat --json
```

Large prompts can be piped via stdin using `--prompt -`. Pass `--no-fast` to explicitly disable Codex default Fast mode for a run (persisted as `serviceTier: "default"` and inherited by follow-ups), or `--no-host-context` to skip host context bridging for a single run.

### 2. Provider Activation, Default Invocation Profiles, Health Doctor & Custom Overrides

External Swarm lets you enable/disable individual CLIs, configure per-provider default invocation profiles (custom default model, default reasoning effort, and Codex-only default Fast mode), verify CLI readiness/connectivity, and configure custom installation paths via UI, CLI, or environment variable:

```bash
# Inspect all 7 providers (availability, enabled state/source, cached Grok flavor, default model/source/effort/tier, discovered models, Harness MCP status)
node scripts/delegate.mjs --agents --json

# Run provider health doctor (defaults to all enabled providers; pass [agent] and/or --live for isolated connectivity probe)
node scripts/delegate.mjs --doctor --json
node scripts/delegate.mjs --doctor grok --live --json

# Enable / disable providers persistently (at least 1 provider must stay enabled)
node scripts/delegate.mjs --disable-agent minimax --json
node scripts/delegate.mjs --enable-agent kimi --json

# Configure per-provider default invocation profiles (custom model, effort, Codex-only Fast mode)
node scripts/delegate.mjs --set-agent-model codex="gpt-6.2-sol" --json
node scripts/delegate.mjs --set-agent-effort codex=xhigh --json
node scripts/delegate.mjs --set-agent-fast codex=on --json
node scripts/delegate.mjs --set-agent-model kimi="kimi-code/k3.1-pro" --json

# Configure non-PATH installations (for example, DeepSeek Harness unpacked outside PATH)
node scripts/delegate.mjs --set-agent-bin dsh="<DSH_DIR>/node_modules/@deepseek-ai/dsh/lib/bin.js" --json
node scripts/delegate.mjs --set-agent-home dsh="<DSH_HOME>" --json
node scripts/delegate.mjs --set-agent-profile dsh="<profile-name>" --json

# Clear any override field by passing an empty value (or codex=off for Fast mode):
node scripts/delegate.mjs --set-agent-profile dsh= --json
node scripts/delegate.mjs --set-agent-fast codex=off --json
```

- **Default Invocation Profile Resolution**:
  - `model` (`defaultModel`) and `effort` (`defaultEffort`) apply to fresh runs when not explicitly passed; runs record `defaultsApplied: { model, effort, serviceTier }` so callers can distinguish applied defaults from explicit arguments. Stale or unsupported persisted `defaultEffort` values are ignored with a warning rather than blocking spawn.
  - **Codex-Only Default Fast Mode (`defaultServiceTier: "fast"`)**: Only `codex` accepts `defaultServiceTier: "fast"` (other providers reject with `INVALID_OVERRIDE` `400`). Default Fast is auto-applied **only when the effective model is empty (CLI default) or equals `agentOverrides.codex.defaultModel`** — explicitly choosing another model will not silently inherit Fast (pass `--fast` explicitly if desired). For a single run, pass `--no-fast` (CLI), `serviceTier: "default"` (MCP/API), or choose **Standard** (`value="default"`) in `#spawn-modal`; `"default"` is persisted on the run so follow-ups inherit it instead of re-enabling Fast.
  - **DeepSeek Harness (`dsh`) `defaultEffort` Note**: Setting `defaultEffort` without `defaultModel` generates an ephemeral Cordis `agent-default-model` patch entry, resolving the provider/model from your DSH profile or global `cordis.patch.yml` and falling back to `deepseek-official` / `deepseek-flash` if none is configured.
  - **Isolated Live Health Probes**: `--doctor [agent] --live` and `POST /api/providers/:id/test` (`mode: "live"`) strip `defaultEffort` and `defaultServiceTier` and pass `includeHostContext: false` so minimal `"Reply OK"` probes do not burn high-effort/Fast quota or inject host context.
- **Non-PATH `dsh` Support**: When `dsh` is installed outside `PATH`, either set `DSH_BIN` + `DSH_HOME` in your environment or save `bin` / `homeDir` / `profile` via `delegate.mjs --set-agent-*` or the UI **`#providers-modal`**. Pointing `bin` at a `.js`/`.mjs` entrypoint automatically invokes it with `node` and derives `DSH_BASE`.
- **Environment Allowlist (`EXTERNAL_SWARM_ENABLED_AGENTS`)**: Set `EXTERNAL_SWARM_ENABLED_AGENTS=claude,codex,kimi` to enable only the listed providers (`enabledSource: "env"`). UI switches display `"Overridden by env"` and stay read-only without mutating your persisted `settings.json`.
- **Disable Scope**: Disabling a provider blocks new `spawnRun` / `followUpRun` calls with `SwarmError("AGENT_DISABLED", 409)`, while existing runs remain fully manageable (`status`, `list`, `wait`, `steer`, `answer`, `export`, `kill`).
- **Override & Host-Context Security Guardrails**:
  - `agentOverrides` permits 6 fields (`bin`, `homeDir`, `profile`, `defaultModel`, `defaultEffort`, `defaultServiceTier`), validates `defaultEffort` against `provider.efforts`, restricts `defaultServiceTier: "fast"` to `codex`, and rejects control characters, UNC/device paths (`\\server\...`, `\\?\`), symlinks, and non-runnable files (Windows `bin` requires `.exe`, `.cmd`, `.bat`, `.js`, or `.mjs`).
  - **MCP restriction**: Subagents calling `external_swarm_settings` can read settings and toggle `enabledAgents`, **but are strictly prohibited from modifying or resetting `agentOverrides`, `hostContextEnabled`, or `hostContextSources`** (`allowOverrides: false`; `reset: true` preserves them).
  - **HTTP restriction**: `POST /api/settings` requires `Content-Type: application/json` (`415`) and a valid non-null allowed `Origin` header (`403`) whenever `agentOverrides`, `hostContextEnabled`, or `hostContextSources` is included.

### 3. Host Context & Memory Bridge (`lib/context-bridge.mjs`)

External Swarm bridges relevant workspace instructions, project memory, exact-session transcript excerpts, and related swarm run summaries across harnesses so external CLIs start with shared context without leaking secrets or host orchestration rules:

- **Default On & 4 Configurable Sources**: Enabled by default (`hostContextEnabled: true`, `hostContextSource: "default" | "persisted" | "env"`). Toggle globally or per source in **`#providers-modal`**, via CLI (`node scripts/delegate.mjs --host-context on|off`), or via `EXTERNAL_SWARM_HOST_CONTEXT=0|1` (locks UI switch as `"Overridden by env"`). Opt out per run via `--no-host-context` (CLI), `includeHostContext: false` (Sidecar API / MCP), or the Spawn Modal checkbox.
  1. `workspaceInstructions` (inline ≤ 2.5 KB): Walks from `cwd` up to Git root (or `cwd` only outside Git; never walks above `$HOME`), skips symlinks/junctions and non-allowlisted files (never reads `.env`), collects allowlisted instruction files (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `GROK.md`, `MEMORY.md`, up to 4 `.agents/rules/*.md`), lists all paths, and prioritizes inlining files the target CLI does not natively load.
  2. `hostMemory` (inline ≤ 1.5 KB): Lists global rule files (`~/.gemini/GEMINI.md`, `~/.claude/CLAUDE.md`, `$CODEX_HOME/AGENTS.md`, `~/.kimi-code/AGENTS.md`, `$GROK_HOME/AGENTS.md`, `$GROK_HOME/GROK.md`) as **paths only — never inlines global orchestrator rule bodies** (and isolates private session directories including `$GROK_HOME/sessions`); inlines compact project/session memory excerpts (Antigravity brain `*.md` artifacts for the active conversation, Claude project `MEMORY.md`, Codex `memories/MEMORY.md` & `memory_summary.md`, MiniMax `memories/*.md`).
  3. `sessionHistory` (inline ≤ 2.0 KB, **root runs `depth === 0` only**): Reads recent 6 turns only when an **exact session/conversation ID** is present (`ANTIGRAVITY_CONVERSATION_ID`, `CLAUDE_SESSION_ID`, or `CODEX_THREAD_ID`, filtering out Codex synthetic `AGENTS.md` user turns) — never guesses sessions by directory mtime.
  4. `siblingRuns` (inline ≤ 0.5 KB): Skipped when `conversationId` is empty; includes ancestor chain and up to 5 finished same-conversation sibling runs (`runId`, `agent`, `status`, `title`, `changedFiles`) — **never inlines sibling `finalOutput`**.
- **Prompt Framing, Secret Redaction & Depth Isolation**:
  - Runs within a 300ms fail-open budget (errors are recorded in `runMeta.hostContext.error` and never block spawn).
  - Automatically redacts API keys, tokens, JWTs, `Bearer` headers, URL credentials, secret assignments, and PEM/OpenSSH private keys (`redactSecrets`).
  - Wraps inline excerpts in `<host_context trust="reference-only">...</host_context>` (escaping `<`/`>` inside content) before the user prompt, instructing the subagent not to override the task and to ignore subagent-spawning or settings-modification directives inside the block.
  - **Nested delegation boundary (`depth > 0`)**: Caps inline context at ≤ 1.5 KB (vs. ≤ 6.5 KB for root runs) and carries only non-native workspace rules plus the direct parent run title — **`hostMemory` and `sessionHistory` are never propagated to nested subagents**.
  - **MCP one-way tightening**: `external_swarm_spawn.includeHostContext` only permits `false` to opt out; passing `true` cannot override a globally disabled `hostContextEnabled: false`.
  - **Automatic skip & delivery hygiene**: Skipped on `--resume`/follow-ups, bare `review` mode without prompt, `--doctor --live`, or when 0 items are collected. `runMeta.prompt` is never modified; the full redacted digest (≤ 24 KB) is written atomically (`0o600`) to `<runDir>/host-context.md` and served read-only at `GET /api/runs/:runId/host-context` (token-authenticated; supports `?format=raw`). When host context is injected, `agy`, `kimi`, and `grok` (both flavors) deliver prompts via stdin or a private ephemeral `0o600` temp file (deleted on exit; never in `argv` or persisted `<runDir>/prompt.*`), and `minimax` review stays on the guarded user channel.

### 4. Cross-Harness Mutual Calls (Stdio MCP Bridge)

`lib/mcp-server.mjs` implements a dependency-free newline-delimited JSON-RPC 2.0 stdio MCP server exposing **10 tools** across all 7 harnesses (plugin self-update actions are intentionally **never** exposed over MCP):

- `external_swarm_spawn` — Spawn a child run on any enabled provider (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`, `grok`, or aliases; supports `wait`, `worktree: true`, `noTimeout: true`, `serviceTier: "default"` to explicitly disable Codex default Fast mode, and `includeHostContext: false` for one-way opt-out). Returns `defaultsApplied`, `hostContext`, `worktree`, and `changedFiles` on completion.
- `external_swarm_followup` — Resume an existing run's `sessionId` with a follow-up prompt (auto-reuses an uncleaned managed worktree; inherits `"default"` service tier when Fast was explicitly disabled; inherits `noTimeout: true` only when `timeoutSource === "explicit-disabled"` so default-timeout runs follow current global `Auto-stop` settings; checks matching `cwd` and `mode` for `dsh`).
- `external_swarm_steer` — Inject a live mid-run steering or interjection message into an active `claude` (`stream-json`) or `codex` (`app-server` `turn/steer` / `turn/interrupt`) run without restarting it (`mode: "steer" | "interrupt"`). Reports `deliveryMode: "live" | "inbox" | "unreachable"` (with an honest `warning` when neither a live steer channel nor a connected Harness MCP inbox is attached).
- `external_swarm_wait` — Event-driven wait (`fs.watch` + low-frequency fallback) for one or more async `runIds` (`mode: "any" | "all"`, `timeoutSec`).
- `external_swarm_note` — Post a structured progress note (`level: "info" | "warn" | "milestone"`) onto the current or target run's live timeline.
- `external_swarm_ask` — Ask the user or parent agent a question (`prompt`, optional `choices[]`), mark the run `Needs Input` in the side pane, and optionally wait (`wait !== false`) until answered.
- `external_swarm_status` — Read run metadata (`needsInput`, `pendingQuestion`, `worktree`, `changedFiles`, `readonlyEnforcement`, `defaultsApplied`, `hostContext`, `timeoutSource`) and recent timeline events.
- `external_swarm_list` — List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill` — Kill an active run (and optionally all descendant runs via `cascade: true`).
- `external_swarm_settings` — Read settings (including read-only `hostContextEnabled`, `hostContextSources`, and `envLockedTimeoutSource`) alongside a real-time 7-provider `agents[]` availability matrix (`id`, `label`, `enabled`, `available`, `defaultModel`, `defaultModelSource`, `defaultEffort`, `defaultServiceTier`, `liveSteer`, `mcpRegistered`, `readonlyEnforcement`, plus read-only cached `flavor` for `grok`), or update `enabledAgents`, auto-timeout (`autoTimeoutEnabled`, `defaultTimeoutSec`), or disable timeout on a specific active run (`timeoutSource: "explicit-disabled"`). **Rejects any attempt to modify or reset `agentOverrides`, `hostContextEnabled`, or `hostContextSources`.**

Lineage tracking combines inline/inherited environment variables (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, `AGY_SWARM_CONSOLE_DIR`) with a **PPID ancestor-chain fallback** (inspecting up to 6 parent PIDs against currently running runs) so parent-child graphs and recursion limits (`AGY_MAX_DELEGATION_DEPTH`, default `4`) stay intact across every harness. Caller attribution preserves `antigravity` for the Antigravity App host session distinct from the `agy` CLI.

### 5. Antigravity Lifecycle Hooks (`hooks.json`)

External Swarm ships plugin-level Antigravity hooks in `hooks.json` backed by `hooks/swarm-hook.mjs`:

- **`PreInvocation`**: Checks the local run store directly (zero HTTP requests) with per-conversation watermarks (`<swarmRoot>/hook-state/`) and notifies the host agent once when runs in the current conversation transition to `Needs Input` or newly complete (`done` / `failed` / `timeout` / `killed`).
- **`Stop`**: Emits a concise one-time reminder if active background subagents are still running for the current conversation so live workers are not silently abandoned.
- **Safety Guarantees**: Strict fail-open JSON output (always exits `0`), fast no-op path when no runs exist for the chat, and **prompt-injection safe** (fixed templates, validated counts, and safe `runId`s only).

### 6. Git Worktree Parallel Write Isolation (`--worktree`)

When running multiple write-mode subagents against the same Git repository:

- Pass `--worktree` (CLI), `worktree: true` (MCP `external_swarm_spawn`), or enable **Git Worktree Isolation** in the side-pane Spawn Modal.
- Each run gets a dedicated branch `ext-swarm/<runId>` checked out at `<swarmRoot>/worktrees/<runId>` (outside the repository tree).
- On completion, External Swarm captures `git status --porcelain=v1` into `changedFiles` for review in CLI JSON output, MCP results, Export Markdown, and the Detail View.
- Clean up after reviewing or merging via `node scripts/delegate.mjs --cleanup-worktree "<runId>" --json` (add `--force` if dirty/unmerged) or click **Clean Worktree** in the side pane.

### 7. Side-Pane Board UI

Open the board from Antigravity via `[External Swarm](sidecar://external-swarm/board/)`:

- **Pixel-Art Emblem, Brand Icons, Filter Strip & Provider Switchboard**:
  - **Header Emblem, Conditional Update Pill, Clean Providers Button & High-Contrast `Clear`**: Displays the crisp `20×20` pixel-art Reimu Hakurei icon (`assets/logo.png`, served at `/logo.png` and `/favicon.ico` with `image-rendering: pixelated`) beside the ellipsis-safe board title; **`.header-controls` includes `#btn-update`, which stays completely hidden (`.hidden`) when up-to-date, offline, or disabled** and surfaces **`↑ vX.Y.Z Update`** (or **`↻ Reload vX.Y.Z`** on `restart_pending`) only when a newer version is ready; **`#btn-providers`** is a clean 24px icon button with no notification-style blue numeric badge (active counts are conveyed via `title` and `aria-label`, e.g. `AI Providers (7/7 active)`); top-bar **`Clear`** (`#btn-clear`) uses refined dark/light contrast with clear disabled-state legibility, keeping strict zero horizontal overflow at `320px`/`360px` width across all 7 provider pills in both light and dark themes.
  - Zero-dependency inline SVG sprite (`sidecars/board/icons.js`) renders distinct brand icons for Claude, Codex, Antigravity CLI (distinct from Antigravity App), MiniMax, DeepSeek, Kimi, and **Grok** (Cyan star-orbit `#0e7490` / `#67e8f9`) across Overview, Tree, Graph SVG, Detail, and Spawn Modal.
  - **Overview Provider Filter Strip (`#provider-strip`)**: 7 brand-icon + short-label pills across the top of Overview. Click any pill to **filter runs by AI provider** (coordinated across **Overview**, **Tree**, and **Graph**, with an inline filter summary bar and `Clear ×`, preventing accidental global disable; displays `Off` badges and run counts for disabled/historical providers), or click the gear icon to open **`#providers-modal`**.
  - **Providers Modal (`#providers-modal`)**: Central activation & management console featuring global **`role="switch"`** toggles (with a **4-second Undo toast** `#swarm-toast`), per-row **Default Invocation summary capsules** (e.g., `gpt-6.2-sol · xhigh · ⚡Fast` or `CLI default`), `Installed` / `Not found` / `Experimental` / `Overridden by env` pills, lightweight read-only Grok flavor (`Flavor: grok-build` / `grok-cli`) and `GROK_HOME` hints, expandable **Default Invocation** & path overrides (`defaultModel` with `(configured)`/`(suggested)` autocomplete, `defaultEffort`, Codex-only **Default Fast Mode** switch, plus `bin`, `homeDir`, `profile`), a **Host Context & Memory** section (master switch + 4 source checkboxes), a compact **Plugin Updates** footer (`v2.6.0`, install mode, status summary, manual **`Check updates`** button, and inline update action when available), **Check CLI** / **Live Test** diagnostics (`POST /api/providers/:id/test` with structured error diagnosis & copyable login commands), one-click install command copy, live **`Harness MCP: On / Off / Stale`** badges, per-provider **`Sync MCP`** (`POST /api/providers/:id/sync-mcp`) and **`Unsync MCP`** (`POST /api/providers/:id/unsync-mcp`, both requiring explicit confirmation on shared `agy` config), plus batch **`Sync All`** (`POST /api/providers/sync-all-mcp`).
- **Overview / Tree / Graph / Raw**: Live cards (with one-click **Re-run** on finished runs), `This chat` / `All chats` scope, AI provider filter synchronized across Overview/Tree/Graph, `Running`/`Done`/`Stopped`/`Failed` filters, `Needs Input` badges, race-free global **Auto-stop** toggle & duration selector (`30m` / `1h` / `2h` / `4h`) with accurate `envLockedTimeoutSource` tooltips and disabled switch styling, expandable multi-level call trees across all 7 CLIs, interactive SVG replay graph, and Raw JSON inspection.
- **Detail View**: Active-run streaming banner, live effective timeout status for active default-timeout runs (`∞ Unlimited (global OFF)` or `<duration> (extended)`), **`Context` badge & digest preview** (fetches `GET /api/runs/:runId/host-context` on demand when host context was injected), inline **Needs Input** Q&A card, **Compact / Detailed** timeline toggle with **automatic coalescing of adjacent streaming `THINK` and `MSG` fragments**, `TIMEOUT` renewal/expiration events, Codex-style default-collapsed single-line rows for all `THINK` blocks, verbose/intermediate `MSG` chatter, and command/tool rows (preserving manual expand/collapse state across live SSE updates) while keeping **final conclusions (`result` / terminal reply) expanded by default**, a compact **`Expand all` / `Collapse all`** toolbar toggle, live UI hot-reload, worktree badge + **Clean Worktree**, collapsible **Changed Files**, **Export MD**, one-click **Re-run** on finished runs (prefilling explicit timeout settings), dual-mode **Live Steer / Send Follow-up** composer (displays an honest unreachable banner and disables **Send Steer** when an active run has neither a live steer channel nor connected Harness MCP inbox; automatically disables **Send Follow-up** with tooltip when the run's provider is disabled), **∞ No Limit**, and **Kill / Kill Tree**.
- **Data-Driven Spawn Modal & Smart Spawn Memory**: Dynamically renders enabled providers from `GET /api/capabilities` (`agents[]`), shows brand-icon quick tabs alongside `#spawn-agent`, auto-discovers local models for all 7 CLIs (`lib/models.mjs`), adapts provider-specific fields (Context Window, dynamic Speed Tier showing `Provider default (⚡Fast)` when Codex default Fast is enabled plus `Standard` (`default`) to force Fast off, Effort, Full Access, Browser/Official Plugins, Worktree Isolation, Include Host Context), displays `kimi`/`minimax`/`grok` readonly notes, supports one-click **Re-run** prefill (including explicit timeout choices `explicit` / `explicit-disabled`), remembers your last root Spawn preferences (`agent`, `mode`, `cwd`, `model`, `effort`, `serviceTier`), and tracks `defaultsSig[agent]` to automatically invalidate stale cached model/effort/tier preferences whenever you update a provider's defaults (with a compact **Reset defaults** action).

### 8. `Auto-stop` Full-Chain Controls & Dynamic Renewal

External Swarm applies the global **Auto-stop** switch and duration selector (`30m` / `1h` / `2h` / `4h`, default `1h` / `3600s`) uniformly across all 7 CLIs without race conditions or surprise terminations:

- **Dynamic Mid-Run Extension & Non-Retroactive Safety**: When an active run launched with the global default timeout (`timeoutSource: "default"`) reaches its scheduled deadline, the runner re-reads `meta.json` and `settings.json`:
  - If global `Auto-stop` was turned **OFF** (or **∞ No Limit** / `--disable-timeout` was applied), the run continues indefinitely and appends a `system/TIMEOUT` timeline event (`Auto-stop disabled globally; continuing without timeout`).
  - If the global duration was **extended** (for example, `1h` → `2h` while running), the timer automatically reschedules for the remaining time, updates `meta.timeoutSec`, and appends a `system/TIMEOUT` timeline event (`Auto-stop extended to <N>s`).
  - Shortening the global duration (e.g., `2h` → `30m`) or toggling `Auto-stop` from `OFF -> ON` **never retroactively kills** already-running tasks.
  - When a run genuinely reaches its effective timeout, it emits an `error/TIMEOUT` timeline event (`Auto-stop timeout reached after <N>s`) and terminates the child process tree (using explicit `SystemRoot\System32\taskkill.exe` with `SIGKILL` fallback on Windows).
- **`timeoutSource` Semantics & Follow-Up Inheritance**: Every run persists `timeoutSource` in `meta.json` (`"default"` | `"explicit"` | `"explicit-disabled"`, with historical v2.4 runs normalized as `null`). Per-run `--no-timeout` and active-run `--disable-timeout` / **∞ No Limit** persist `"explicit-disabled"`. Subsequent follow-ups inherit `noTimeout: true` **only** when `timeoutSource === "explicit-disabled"` — runs started under a previously disabled global setting (`"default"`) automatically pick up the current global `Auto-stop` state once it is re-enabled.
- **Long MCP Tool Timeouts**: Codex (`~/.codex/config.toml`) and official Grok (`$GROK_HOME/config.toml`) `[mcp_servers.external_swarm]` registrations default to `tool_timeout_sec = 86400` (preserving existing user values `>= 600`; `grok-build` also sets `startup_timeout_sec = 30`), and Codex per-run MCP injection uses `86400` for default-timeout runs (`timeoutSec + 60` when an explicit per-run timeout is specified).
- **Environment Locking & Race-Free UI**: Both `EXTERNAL_SWARM_AUTO_TIMEOUT` and `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` (which now accepts `"0"` and `"no"` alongside `"off"`/`"infinite"`/`"unlimited"`) report the exact locking variable in `envLockedTimeoutSource`. The side-pane header sequences optimistic timeout patches (`settingsClientSeq` / `latestTimeoutSeq`) so toggling `Auto-stop` or switching to `2h` never snaps back during background polling.

### 9. Silent Update Detection, One-Click Self-Update & Same-Port Hot-Swap Launcher

External Swarm checks for newer releases quietly in the background without adding visual clutter when you are already up to date, and applies safe in-place updates with zero-downtime hot reloads:

- **Zero-Noise Detection & SemVer Policy**:
  - Background checks run 2 seconds after sidecar startup and every 6 hours (`.unref()` timers cleared cleanly on shutdown/drain), using zero-rate-limit endpoints: `raw.githubusercontent.com/<owner>/<repo>/<branch>/package.json` (with `If-None-Match` ETag + 6-hour `<swarmRoot>/update-check.json` atomic cache) alongside `github.com/<owner>/<repo>/releases/latest` 302 tag redirects.
  - Strict SemVer comparison (`compareSemver(latest, current) > 0`) with prerelease protection (prereleases are offered only if your currently installed version is itself a prerelease). If disk files are already newer than the running worker (`diskVersion > runningVersion`), status immediately becomes `restart_pending` so clicking triggers a clean reload without re-downloading.
  - **Zero UI noise when idle**: `#btn-update` stays completely hidden (`.hidden`) when up to date, offline, or disabled. Only when an update is available (or `restart_pending`) does `↑ vX.Y.Z Update` (or `↻ Reload vX.Y.Z`) appear in `.header-controls`. A compact **Plugin Updates** row at the bottom of `#providers-modal` provides manual **`Check updates`** anytime.
- **Dual Install Modes & Crash-Safe Transactions (`lib/updater.mjs`, `lib/update-recovery.mjs`)**:
  - **Git Installs (`installMode: "git"`)**: Uses your tracked upstream (`@{u}`) as the source of truth. Background checks are strictly read-only (never run `git fetch`) and pass non-interactive anti-popup environment variables (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_ASKPASS=`, `SSH_ASKPASS=`, `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`, `windowsHide: true`). Applying runs `git fetch --tags <remote> <branch>` followed by `git merge --ff-only FETCH_HEAD` (never `git pull`), protecting uncommitted edits (`DIRTY_WORKTREE`), diverged branches (`DIVERGED`), missing upstream / detached HEAD (`NO_UPSTREAM` / `DETACHED_HEAD`), non-GitHub remotes (`NON_GITHUB`), unavailable Git (`GIT_UNAVAILABLE` — never falls back to overwriting a Git clone with a tarball), and unsafe directories (`GIT_UNSAFE_DIR`).
  - **Copy Installs (`installMode: "copy"`)**: Resolves the target commit SHA (`targetSha`) via `info/refs?service=git-upload-pack` to prevent TOCTOU, downloads `codeload.github.com` tarballs with a 20 MB streaming cutoff and 50 MB `gunzip` limit, unpacks via a pure-Node safe USTAR/PAX/GNU-LongName parser (validating octal checksums and PAX `g` commit SHA, rejecting symlinks/hardlinks, base-256 sizes, path traversal, Windows reserved device names, and case-insensitive collisions), and executes a journaled transaction entirely under `<swarmRoot>/update/` (`staging-<id>`, `backup-<from>-<id>`, `journal.json`, mirror-deleting removed managed files, writing manifest files last, retaining the latest backup, leaving zero `.tmp`/`.bak` files in the plugin directory). Any failure rolls back in reverse order automatically, cross-process `<swarmRoot>/update.lock` (180s stale recovery) prevents concurrent updates, and `lib/update-recovery.mjs` (importing only `node:*`) automatically recovers interrupted updates on launcher boot.
  - **Hash-Protected Skills Sync**: Before replacing Antigravity skills under `~/.gemini/config/skills/<name>`, compares SHA-256 hashes against the previous plugin copy — unmodified skills are synced automatically while user-edited skills are preserved untouched (`skillsSkipped`), and `~/.gemini/config/config.json` is never modified.
- **Same-Port Stable Hot-Swap Launcher (`sidecars/board/main.mjs` → `sidecars/board/server.mjs`)**:
  - `sidecars/board/main.mjs` runs early crash recovery and binds the public loopback port as a lightweight `node:net` TCP proxy launcher, forking `sidecars/board/server.mjs` (which reads root `package.json` as the single version source of truth) on an ephemeral loopback port.
  - After applying an update, the launcher spawns a fresh worker running the updated code, atomically switches proxy routing while keeping the **exact same port, auth token, and launcher PID**, and sends `drain` to the old worker so any active `ownedActiveRuns` finish cleanly without interruption. If the new worker fails to boot, the old worker keeps serving uninterrupted; IPC `disconnect` listeners prevent Unix orphan workers.
  - The UI pauses normal polling during hot-swap, polls `/api/capabilities` for the new `bootId` + `GET /` `200`, hot-reloads cleanly, displays a one-time `✓ Updated to vX.Y.Z` toast receipt (including a host-reload hint when plugin manifests or skills changed), and acknowledges `<swarmRoot>/update-result.json` via `POST /api/update/ack`.
- **CLI, HTTP API & Security Boundaries**:
  - **CLI**: `node scripts/delegate.mjs --check-update [--json]` and `node scripts/delegate.mjs --update [--json]`.
  - **Sidecar HTTP API**: `GET /api/update` (cached snapshot), `POST /api/update/check` (10s throttle), `POST /api/update/apply` (strict CSRF: Sidecar token `401`, `Content-Type: application/json` `415`, non-`null` allowed `Origin` `403`; never reads URLs from request body; supports `{ queueIfBusy: true }` in non-launcher mode), and `POST /api/update/ack`.
  - **Never Exposed to MCP**: Self-update endpoints are intentionally omitted from `lib/mcp-server.mjs` (which remains frozen at 10 tools). Outbound update fetches enforce a strict GitHub host allowlist (`raw.githubusercontent.com`, `github.com`, `codeload.github.com`) with redirects disabled to prevent SSRF.

---

## Cross-Platform Data, Config Paths & Security

| Purpose | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Run store (`runs/`) | `%LOCALAPPDATA%\agy-external-swarm\runs` | `~/Library/Application Support/agy-external-swarm/runs` | `${XDG_STATE_HOME:-~/.local/state}/agy-external-swarm/runs` |
| Antigravity config | `%USERPROFILE%\.gemini\config\config.json` | `~/.gemini/config/config.json` | `~/.gemini/config/config.json` |
| Antigravity CLI (`agy`) settings / shared MCP | `%USERPROFILE%\.gemini\antigravity-cli\settings.json`<br>`%USERPROFILE%\.gemini\config\mcp_config.json` | `~/.gemini/antigravity-cli/settings.json`<br>`~/.gemini/config/mcp_config.json` | `~/.gemini/antigravity-cli/settings.json`<br>`~/.gemini/config/mcp_config.json` |
| Claude settings / MCP | `%USERPROFILE%\.claude\settings.json`<br>`%USERPROFILE%\.claude.json` | `~/.claude/settings.json`<br>`~/.claude.json` | `~/.claude/settings.json`<br>`~/.claude.json` |
| Codex config & MCP | `%USERPROFILE%\.codex\config.toml` | `~/.codex/config.toml` | `~/.codex/config.toml` |
| MiniMax config / MCP | `%USERPROFILE%\.minimax\config.yaml`<br>`%USERPROFILE%\.minimax\mcp.json` | `~/.minimax/config.yaml`<br>`~/.minimax/mcp.json` | `~/.minimax/config.yaml`<br>`~/.minimax/mcp.json` |
| DeepSeek Harness (`dsh`) config & MCP | `%USERPROFILE%\.dsh\cordis.patch.yml` *(or `<DSH_HOME>`)* | `~/.dsh/cordis.patch.yml` *(or `$DSH_HOME`)* | `~/.dsh/cordis.patch.yml` *(or `$DSH_HOME`)* |
| Kimi Code config / MCP | `%USERPROFILE%\.kimi-code\config.toml`<br>`%USERPROFILE%\.kimi-code\mcp.json` | `~/.kimi-code/config.toml`<br>`~/.kimi-code/mcp.json` | `~/.kimi-code/config.toml`<br>`~/.kimi-code/mcp.json` |
| Grok CLI config & MCP | `%USERPROFILE%\.grok\config.toml` *(or `<GROK_HOME>`)*<br>`%USERPROFILE%\.grok\user-settings.json` *(community `grok-cli`)* | `~/.grok/config.toml` *(or `$GROK_HOME`)*<br>`~/.grok/user-settings.json` *(community `grok-cli`)* | `~/.grok/config.toml` *(or `$GROK_HOME`)*<br>`~/.grok/user-settings.json` *(community `grok-cli`)* |

**POSIX Permission Hardening**: On macOS and Linux, `lib/store.mjs` creates run-store directories with mode `0o700` and writes JSON metadata and JSONL event logs with mode `0o600`, rejecting unsafe symlink targets inside `runsDir`/`swarmRoot` while preserving standard OS symlinks (`/var -> /private/var`, `/tmp -> /private/tmp`). Temporary per-run files (`dsh` overlay YAML, `kimi` readonly `--agent-file`, and host-context-injected `grok` prompt files) are written with `0o600` in `os.tmpdir()` and unlinked on exit.

### Environment Overrides

- **Store & Hosts**: `AGY_SWARM_CONSOLE_DIR`, `ANTIGRAVITY_CONFIG_DIR`, `CLAUDE_CONFIG_PATH`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `MINIMAX_DATA_DIR`, `DSH_HOME`, `DSH_BASE`, `KIMI_CODE_HOME`, `GROK_HOME`
- **Provider Binaries & Flavor**: `CLAUDE_BIN`, `CODEX_BIN`, `AGY_BIN`, `MINIMAX_BIN`, `MCODE_BIN`, `DSH_BIN`, `KIMI_BIN`, `GROK_BIN`, `EXTERNAL_SWARM_GROK_FLAVOR` (`grok-build` | `grok-cli`, overrides flavor detection without mutating the cache)
- **Provider Activation**: `EXTERNAL_SWARM_ENABLED_AGENTS` — Comma-separated allowlist (e.g., `claude,codex,kimi,grok`) overriding persisted `enabledAgents` (`enabledSource: "env"`)
- **Timeouts & Defaults**:
  - `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` — Default subprocess timeout in seconds (default `3600`, or `"0"` / `"no"` / `"off"` / `"false"` / `"none"` / `"disabled"` / `"infinite"` / `"unlimited"` to disable; surfaces in `envLockedTimeoutSource`)
  - `EXTERNAL_SWARM_AUTO_TIMEOUT` — Force auto-timeout on/off (`on`/`true`/`1` or `off`/`false`/`0`; takes precedence over `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` in `envLockedTimeoutSource`)
  - `EXTERNAL_SWARM_CLAUDE_CONTEXT_WINDOW` — Default Claude context window (default `"1m"`, or `"default"` / `"200k"`)
  - `EXTERNAL_SWARM_CODEX_CONTEXT_WINDOW` — Default Codex context window tokens (default `666000`)
  - `EXTERNAL_SWARM_CODEX_AUTOCOMPACT` — Default Codex auto-compact token limit (default `580000`)
  - `EXTERNAL_SWARM_FULL_ACCESS` — Default Full Access mode (`on` default, `off` for sandboxed default)
  - `EXTERNAL_SWARM_CLAUDE_CHROME` — Default Claude `--chrome` browser integration (`on` default)
  - `EXTERNAL_SWARM_OFFICIAL_PLUGINS` — Default official browser/plugin features & `chrome-devtools` MCP bridging (`on` default)
  - `EXTERNAL_SWARM_AUTO_ARCHIVE` — Default automatic Codex session archiving (`on` default)
  - `EXTERNAL_SWARM_HOST_CONTEXT` — Force cross-harness host context bridging on/off (`on`/`true`/`1` or `off`/`false`/`0`, overrides persisted `hostContextEnabled` with `hostContextSource: "env"`)
  - `EXTERNAL_SWARM_LIVE_STEER` — Live mid-run steering channels (`on` default)
  - `AGY_MAX_DELEGATION_DEPTH` — Max recursion depth across harnesses (default `4`)
- **Updates & Hot-Swap**:
  - `EXTERNAL_SWARM_UPDATE_CHECK` — Set to `0` / `false` / `off` / `no` / `disabled` to disable update checks completely (`enabled: false, status: "disabled"`). Background checks are also auto-disabled under `CI` or `NODE_TEST_CONTEXT` unless explicitly enabled (`1`/`true`/`on`/`yes`)
  - `EXTERNAL_SWARM_UPDATE_NO_RESTART` — Set to `1` to skip automatic launcher hot-swap after applying an update (`restartRequired: true`)

### Structured Error Codes (`SwarmError`)

| Code | HTTP Status | Meaning |
| --- | --- | --- |
| `UNKNOWN_AGENT` | `400` | Unrecognized agent ID or alias |
| `MODE_UNSUPPORTED` | `400` | Requested mode/capability unsupported by target provider |
| `INVALID_OVERRIDE` | `400` | `agentOverrides` field failed path, extension, or character validation |
| `INVALID_SETTINGS` | `400` | Invalid settings patch (e.g., attempting to disable the last enabled provider) |
| `INVALID_UPDATE_URL` | `400` | Update fetch host is outside the GitHub allowlist (or test override is not `http://127.0.0.1:<port>`) |
| `AGENT_DISABLED` | `409` | Target provider is disabled in settings or `EXTERNAL_SWARM_ENABLED_AGENTS` |
| `NO_SESSION` | `409` | Follow-up attempted without a resumable `sessionId` (or mismatched `dsh` `cwd`/`mode`) |
| `ACTIVE_RUNS` | `409` | Non-launcher update blocked while active runs are in flight (pass `queueIfBusy: true` to queue) |
| `UPDATE_IN_PROGRESS` | `409` | Another update holds `<swarmRoot>/update.lock` (180s stale timeout) or is already applying |
| `DIRTY_WORKTREE` / `DIVERGED` / `NO_UPSTREAM` / `DETACHED_HEAD` / `NON_GITHUB` / `GIT_UNAVAILABLE` / `GIT_UNSAFE_DIR` | `409` | Git self-update preflight or fast-forward safety block (auto-update skipped to protect local state) |
| `INVALID_TARBALL` / `TARBALL_TOO_LARGE` | `422` | Copy-mode archive failed checksum, PAX commit SHA, entry-type, path-safety, or 20 MB / 50 MB size checks |
| `BIN_NOT_FOUND` | `424` | Target CLI binary could not be located (returns install/override guidance in `fix`) |

---

## Architecture

```text
external-swarm/
├── plugin.json                  # Antigravity plugin manifest (v2.6.0, logo: assets/logo.png)
├── hooks.json                   # Antigravity PreInvocation & Stop hook registration
├── package.json                 # Root ESM manifest & scripts (0 npm dependencies, MIT; single version source of truth)
├── LICENSE                      # MIT License
├── CHANGELOG.md                 # Release history (Keep a Changelog)
├── assets/logo.png              # Pixel-art Reimu Hakurei plugin & side-pane icon (184x184 PNG)
├── .github/workflows/ci.yml     # Cross-platform GitHub Actions CI (Ubuntu, macOS, Windows)
├── hooks/
│   └── swarm-hook.mjs           # Fail-open, prompt-injection-safe lifecycle hook runner
├── rules/
│   └── AGENTS.md                # Always-on AI guide for all 7 CLIs, setup, defaults, Auto-stop, context bridge & self-updates
├── lib/
│   ├── providers.mjs            # Single source of truth for 7 AI CLI descriptors, aliases & SwarmError
│   ├── host-mcp.mjs             # Shared idempotent host MCP detector/syncer (JSON/TOML/YAML, Grok dual-flavor probe, .bak, atomic)
│   ├── paths.mjs                # Cross-platform store/config paths & 7-CLI binary discovery
│   ├── store.mjs                # Atomic store, sparse enabledAgents, 6-field agentOverrides, timeoutSource, hostContext settings, wait/Q&A, export
│   ├── context-bridge.mjs       # Pure-function cross-harness host context, memory & transcript bridge with secret redaction
│   ├── worktree.mjs             # Managed Git worktree create/inspect/cleanup
│   ├── models.mjs               # Zero-spawn local model discovery across all 7 CLIs
│   ├── parsers.mjs              # Protocol-table streaming JSONL parsers (all 7 CLIs, incl. grok-jsonl)
│   ├── runner.mjs               # Unified 7-CLI invocation builder, Grok dual-flavor & dynamic Auto-stop renewal, default profiles, host context, MCP, steer, auto-archive
│   ├── update-recovery.mjs      # Zero-business-dep (node:* only) early boot crash recovery & journal rollback for interrupted updates
│   ├── updater.mjs              # Silent SemVer check (ETag/6h cache), Git upstream ff-only & Copy journaled safe tar/gzip updater, hash-protected skill sync
│   └── mcp-server.mjs           # Dependency-free stdio MCP server (10 external_swarm_* tools + PPID fallback; no update tool)
├── scripts/
│   ├── delegate.mjs             # CLI entrypoint (7-CLI spawn/resume, --doctor, --check-update/--update, default profiles, host context, steer, wait, answer, kill)
│   └── setup.mjs                # Cross-platform installer, multi-host MCP sync & verifier
├── sidecars/board/
│   ├── sidecar.json             # Sidecar manifest (restart_policy: always)
│   ├── main.mjs                 # Stable TCP proxy launcher + boot crash recovery + zero-downtime same-port worker hot-swap
│   ├── server.mjs               # HTTP/SSE/watcher/runner worker (capabilities, settings, /api/update/*, /logo.png, /api/runs/:id/host-context, provider test/sync MCP)
│   ├── icons.js                 # Zero-dependency SVG brand icon sprite (7 CLIs + Antigravity App) & caller badges
│   ├── index.html               # Multi-tab board, pixel-art emblem, conditional #btn-update pill, #provider-strip, #providers-modal & Spawn modal
│   ├── styles.css               # Dual-theme stylesheet with 320px/360px 7-pill zero-overflow layout, update pill & high-contrast Clear button
│   ├── graph.js                 # SVG call graph & replay renderer with brand icons
│   └── app.js                   # Client state, AI filter strip, silent update & hot-reload state machine, race-free Auto-stop, default profiles, host context UI, coalesced timeline, Q&A
└── skills/
    ├── external-swarm/          # Consolidated plugin skill
    └── delegate-claude-codex/   # Portable 7-CLI delegation skill & thin wrapper
```

---

## Testing

```bash
# Run unit + core integration tests (including 7-provider, context-bridge, and updater unit suites)
npm test

# Run unit tests only
npm run test:unit

# Run all integration tests (including hooks/MCP, Sidecar API/hot-swap, Sidecar UI, and Tier 5 adversarial tests)
npm run test:integration

# Run E2E Tier 2 boundary & security suite
node tests/e2e/run.mjs --tier 2
```

All setup, worktree, hook, provider, context-bridge, updater, and integration tests execute strictly against isolated temporary directories (`mkdtempSync`, with host context env sandboxed and `EXTERNAL_SWARM_UPDATE_CHECK=0` / `EXTERNAL_SWARM_UPDATE_NO_RESTART=1` injected) and mock CLI / loopback HTTP stubs — they never touch your real `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/config/config.json`, `~/.minimax/mcp.json`, `~/.kimi-code/mcp.json`, `$DSH_HOME/cordis.patch.yml`, `$GROK_HOME/config.toml`, `~/.grok/user-settings.json`, GitHub over the network, or live run store.

---

## Troubleshooting

- **`BIN_NOT_FOUND` (executable not found)**: Run `node scripts/delegate.mjs --agents --json`, `node scripts/delegate.mjs --doctor --json`, or `node scripts/setup.mjs --verify` to inspect detected binary paths and diagnostics. Ensure the CLI is on `PATH`, set its `*_BIN` env var (e.g., `DSH_BIN` + `DSH_HOME`, or `GROK_BIN` + `GROK_HOME`), or configure a custom path and test it with **Check CLI** / **Live Test** inside `#providers-modal` (or `delegate.mjs --set-agent-bin <id>=<path>`).
- **`AGENT_DISABLED` (HTTP `409`)**: The provider is disabled in settings or excluded by `EXTERNAL_SWARM_ENABLED_AGENTS`. Re-enable it via `#providers-modal` (`role="switch"`), `node scripts/delegate.mjs --enable-agent <id>`, or update `EXTERNAL_SWARM_ENABLED_AGENTS`.
- **Grok CLI authentication or flavor mismatch**: Official `grok-build` device-code prompts (`accounts.x.ai/oauth2/device`) fail fast in `<1s` with `category: "auth"` — run `grok login` once in a terminal (or configure `XAI_API_KEY`). If auto-detection misidentifies a custom wrapper binary, pin the flavor with `EXTERNAL_SWARM_GROK_FLAVOR=grok-build` or `EXTERNAL_SWARM_GROK_FLAVOR=grok-cli`.
- **`Auto-stop` toggle or dropdown is locked**: Check whether `EXTERNAL_SWARM_AUTO_TIMEOUT` or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` is set in your environment (`envLockedTimeoutSource` in `--config --json` / UI tooltip shows the exact variable).
- **`agy` Harness MCP Sync / Unsync prompts for confirmation**: `~/.gemini/config/mcp_config.json` is shared with the Antigravity App, so External Swarm requires explicit confirmation via `node scripts/setup.mjs --yes --setup-agy-mcp` or clicking **Sync MCP** / **Unsync MCP** and confirming inside `#providers-modal`.
- **Live Steer shows unreachable warning**: Active runs without a native live steer channel (`claude` `stream-json` or `codex` `app-server`) or an attached Harness MCP inbox cannot receive mid-run steers (`deliveryMode: "unreachable"`). Wait for completion to send a **Follow-up**, or sync **Harness MCP** inside `#providers-modal` for future runs.
- **Auto-update blocked (`DIRTY_WORKTREE`, `DIVERGED`, `NO_UPSTREAM`, `DETACHED_HEAD`, `NON_GITHUB`, `GIT_UNAVAILABLE`, `GIT_UNSAFE_DIR`)**: For Git installs, External Swarm never overwrites uncommitted changes or diverges from your tracked upstream (`@{u}`). Commit/stash local edits, fast-forward or rebase manually, or configure a GitHub upstream branch; to silence update checks entirely, set `EXTERNAL_SWARM_UPDATE_CHECK=0`.
- **Sidecar shows stale UI after plugin update**: One-click updates inside the side pane automatically hot-swap the `server.mjs` worker behind the stable `main.mjs` launcher on the same port and reload the view. If you updated manually via CLI (`delegate.mjs --update` or `git pull`), click **`↻ Reload vX.Y.Z`** when it appears in the top bar (or restart the sidecar if running in non-launcher mode or with `EXTERNAL_SWARM_UPDATE_NO_RESTART=1`).
- **Delegation recursion guard triggered**: Default depth limit is `4`. Increase temporarily with `AGY_MAX_DELEGATION_DEPTH=6` if deeper cross-harness chains are intentional.
- **Corrupt host config reported by `setup.mjs` or Sync MCP**: `lib/host-mcp.mjs` refuses to overwrite malformed JSON/TOML/YAML configs. Fix the syntax error in the reported host file and re-run `node scripts/setup.mjs --yes` (a `.bak` backup is written before the first successful edit).

---

## License

Released under the [MIT License](LICENSE).
