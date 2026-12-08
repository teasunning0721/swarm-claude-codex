# External Swarm (`swarm-claude-codex`)

[![CI](https://github.com/teasunning0721/swarm-claude-codex/actions/workflows/ci.yml/badge.svg)](https://github.com/teasunning0721/swarm-claude-codex/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

A self-contained, cross-platform Antigravity plugin and cross-harness stdio MCP bridge (**v2.4.0**) that enables **Antigravity** and **6 external AI CLIs** — **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, **Antigravity CLI (`agy`)**, **MiniMax Code (`minimax` / `mcode`)**, **DeepSeek Harness (`dsh`)**, and **Kimi Code (`kimi`)** — to invoke one another as subagents with brand-icon live visualization, per-provider default invocation profiles, cross-harness host context & memory bridging, one-click provider activation/deactivation, Git worktree isolation, lifecycle hooks, and interactive Q&A controls.

- **Zero external npm dependencies** (pure Node.js >= 20 ESM)
- **6 AI CLI Providers, Default Invocation Profiles & Switchboard**: Unified registry (`lib/providers.mjs`) supporting `claude`, `codex`, `agy`, `minimax` *(experimental)*, `dsh`, and `kimi`, with custom brand SVG icons across every view, an Overview AI filter strip (`#provider-strip`, synced across Overview/Tree/Graph to prevent accidental global disable), a central Providers modal (`#providers-modal`) with `role="switch"` toggles + Undo toast, **Default Invocation Profiles** (custom `defaultModel`, `defaultEffort`, and Codex-only `defaultServiceTier: "fast"`), **Check CLI** / **Live Test** health probes, custom path/profile overrides, **Harness MCP: On / Off / Stale** indicators + **Sync MCP** / **Unsync MCP** / **Sync All**, CLI management & diagnostics flags (`--agents`, `--doctor [agent] [--live]`, `--enable-agent`, `--disable-agent`, `--set-agent-*`), and `EXTERNAL_SWARM_ENABLED_AGENTS` env overrides
- **Cross-Harness Host Context & Memory Bridge (`lib/context-bridge.mjs`)**: Enabled by default (`hostContextEnabled: true`) with 4 configurable sources (`workspaceInstructions`, `hostMemory`, `sessionHistory`, `siblingRuns`), automatic secret redaction, `<host_context trust="reference-only">` prompt guardrails, 300ms fail-open collection budget, depth-gated nested propagation (`depth > 0` never forwards `hostMemory`/`sessionHistory`), atomic `0o600` digest files (`<runDir>/host-context.md`), and per-run/global opt-out (`--no-host-context`, `EXTERNAL_SWARM_HOST_CONTEXT=0`)
- **Cross-platform** (Windows, macOS, Linux) with POSIX `0o700`/`0o600` run-store permission hardening and symlink protection
- **Bundled always-on AI rule (`rules/AGENTS.md`)** and **Antigravity lifecycle hooks (`hooks.json`)** (`PreInvocation` + `Stop`) that keep the host agent notified about `Needs Input`, newly finished runs, and active background subagents — and auto-install/register missing CLIs and MCP bridges
- **High-context, Full Access, Official Plugin & Auto-Archive Defaults**: Launches **Claude Code** with **1M context** (`[1m]` + `--autocompact 1M`) and **`--chrome`** browser integration, and **Codex / GPT** with **666K context** (`model_context_window=666000`, `model_auto_compact_token_limit=580000`) plus official browser/computer-use/plugin features, **Full Access** by default (opt-out via `--sandboxed`), automatic `chrome-devtools` MCP bridging, and **automatic Codex session archiving** on completion
- **Git Worktree parallel write isolation** (`--worktree` / `worktree: true`) so concurrent write-mode subagents never collide on the main working tree
- **Cross-Harness Mutual Calls & Live Mid-Run Steering**: **10 `external_swarm_*` MCP tools** (`spawn`, `followup`, `steer`, `status`, `list`, `kill`, `settings`, `wait`, `note`, `ask`) with PPID ancestor-chain lineage fallback across all 6 harnesses, real-time Claude `stream-json` & Codex `app-server` (`turn/steer` / `turn/interrupt`) steering channels, unified parent-child run trees, and **per-conversation isolation** (`This chat` / `All chats`)
- **Official-`swarm`-parity side-pane UI** (pixel-art Reimu Hakurei icon `assets/logo.png`, notification-free `#btn-providers`, `Overview`, `Tree`, `Graph`, `Raw`, `Detail` with Compact/Detailed timeline, automatic coalescing of streaming `THINK`/`MSG` fragments, default-collapsed `THINK` and intermediate chatter with expanded final replies + `Expand all` / `Collapse all`, `Context` digest preview, Needs Input inline reply box, Changed Files summary, Export Markdown, one-click **Re-run** & `defaultsSig`-aware Spawn preference memory, honest unreachable Steer feedback, local model discovery across all 6 CLIs, `Stopped` vs `Failed` counters, narrow-pane `320px`/`360px` zero-overflow layout, and unlimited timeout controls)

---

## Supported AI CLIs (v2.4.0)

| Canonical ID | Aliases | Binary / Env Overrides | Default Config & MCP Paths | Readonly Enforcement | Core Capabilities & Notes |
| --- | --- | --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `claude` (`CLAUDE_BIN`) | `~/.claude/settings.json`<br>`~/.claude.json` | `native` | 1M context default, `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP injection, `--resume`, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `codex` (`CODEX_BIN`, `CODEX_HOME`) | `~/.codex/config.toml` | `native` | 666K context default, `--fast` / `--no-fast` speed tiers + Codex-only Default Fast Mode (`defaultServiceTier: "fast"`), automatic session archiving, live mid-run steering (`codex-app-server`), per-run MCP injection, efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `agy` (`AGY_BIN`, `ANTIGRAVITY_CONFIG_DIR`) | `~/.gemini/antigravity-cli/settings.json`<br>`~/.gemini/config/mcp_config.json` *(shared)* | `native` (`--mode plan`) | Cross-harness Antigravity CLI (`--conversation` resume, effort-slug conflict guard, `stream-json` stdin for >20KB prompts or injected host context, efforts `low..max`). Caller label `antigravity` stays reserved for the Antigravity App host session. Shared MCP registration requires explicit confirmation (`--setup-agy-mcp` or UI confirm). |
| `minimax` | `mcode`, `minimax-code` | `mcode` (`MINIMAX_BIN`, `MCODE_BIN`, `MINIMAX_DATA_DIR`) | `~/.minimax/config.yaml`<br>`~/.minimax/mcp.json` | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) on Windows to avoid `.cmd` length limits; supports `exec review` (stays on guarded user channel when host context is injected), stdin prompt (`--input -`), `-o last-message.txt` fallback, `--session` resume, efforts `low..xhigh`. Readonly relies on prompt guardrails (no native headless write lock). |
| `dsh` | `deepseek`, `deepseek-harness` | `dsh` (`DSH_BIN`, `DSH_HOME`, `DSH_BASE`) | `$DSH_HOME/cordis.patch.yml` *(default `~/.dsh/`)*<br>`$DSH_HOME/profiles/<profile>/cordis.patch.yml` | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (strict `EXTERNAL_SWARM_*` + `AGY_*` env allowlist, deleted on exit). Setting `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from your DSH profile/global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`). Resume (`--session-id`) requires matching `cwd` and `mode`. Supports non-PATH installs via `DSH_BIN`/`DSH_HOME` or UI/CLI `agentOverrides.dsh`. |
| `kimi` | `kimi-code`, `kimi-cli` | `kimi` (`KIMI_BIN`, `KIMI_CODE_HOME`) | `~/.kimi-code/config.toml`<br>`~/.kimi-code/mcp.json` | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` mutual-exclusion guard (never passes `-y`/`--yolo`/`--auto`/`--plan` with `-p`; never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs apply an ephemeral `0600` `--agent-file` limiting tools to `[Read, Grep, Glob, mcp__external_swarm__*]`; `-S` resume falls back to `prompt-only`. Prompts >20KB or with injected host context hand off via file rather than `argv`. Efforts `low..max`. |

---

## AI Quickstart Prompt (Copy-Paste into Antigravity)

Want your AI assistant to set everything up automatically? Paste this into Antigravity:

> Install and set up `https://github.com/teasunning0721/swarm-claude-codex` as an Antigravity plugin (`node scripts/setup.mjs --yes --install-clis`). Verify all 6 supported CLIs (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`) with `node scripts/setup.mjs --verify --json` and `node scripts/delegate.mjs --agents --json`. Once ready, let me know which CLIs are available and whether any still need one-time login.

Once installed, the bundled always-on rule (`rules/AGENTS.md`), lifecycle hooks (`hooks.json`), and skills (`skills/external-swarm`, `skills/delegate-claude-codex`) are automatically loaded by Antigravity so the AI knows how to delegate across all 6 CLIs, manage active providers, isolate parallel edits with Git worktrees, wait cleanly for async runs, answer interactive questions, and clean up finished runs.

---

## Requirements

- **Node.js** `>= 20.0.0` (tested in CI on Node 20 and 22 across Ubuntu, macOS, and Windows)
- **One or more supported AI CLIs**: `claude`, `codex`, `agy`, `mcode` (`minimax`), `dsh`, or `kimi` (`claude` and `codex` can be auto-installed via `node scripts/setup.mjs --yes --install-clis`)
- **Git** (optional; required only when using `--worktree` isolation or changed-files inspection)
- **Antigravity** (optional for standalone CLI/MCP usage; required for the native side-pane UI and `hooks.json` lifecycle notifications)

---

## One-Click Installation & Setup

Clone the repository from [https://github.com/teasunning0721/swarm-claude-codex](https://github.com/teasunning0721/swarm-claude-codex) (or download it), then run the cross-platform setup tool:

```bash
git clone https://github.com/teasunning0721/swarm-claude-codex.git
cd swarm-claude-codex

# Register plugin, hooks, always-on AI rules, skills, Claude/Codex MCP,
# and auto-sync MCP for any already-installed minimax / kimi / dsh:
node scripts/setup.mjs --yes

# Also auto-install missing Claude Code and/or Codex CLIs in one step:
node scripts/setup.mjs --yes --install-clis

# Explicitly confirm syncing external_swarm into shared ~/.gemini/config/mcp_config.json for agy CLI:
node scripts/setup.mjs --yes --setup-agy-mcp
```

Preview planned changes without modifying any files first:

```bash
node scripts/setup.mjs --dry-run
```

Verify all registrations and detect all 6 CLIs (read-only):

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
| `--verify` | Verify plugin files, `hooks.json` / `hooks/swarm-hook.mjs`, `rules/AGENTS.md`, Antigravity `config.json`, skills, and binary + MCP status for all 6 CLIs |
| `--uninstall` | Remove `external-swarm` registrations and installed copies |
| `--install-clis` | Auto-install missing Claude Code and/or Codex CLIs using official installers (skips already-installed CLIs) |
| `--install-claude` | Auto-install Claude Code CLI if missing |
| `--install-codex` | Auto-install OpenAI Codex CLI if missing |
| `--setup-agy-mcp` | Explicitly confirm syncing `mcpServers.external_swarm` into shared `~/.gemini/config/mcp_config.json` for Antigravity CLI (`agy`) |
| `--link` | Symlink/junction plugin and skills instead of copying |
| `--skip-antigravity` | Skip Antigravity plugin files and `config.json` |
| `--skip-skills` | Skip installing `skills/` into Antigravity skills directory |
| `--skip-claude` | Skip registering `external_swarm` in `~/.claude.json` |
| `--skip-codex` | Skip registering `[mcp_servers.external_swarm]` in `~/.codex/config.toml` |
| `--skip-minimax` | Skip auto-syncing `external_swarm` in `~/.minimax/mcp.json` |
| `--skip-kimi` | Skip auto-syncing `external_swarm` in `~/.kimi-code/mcp.json` |
| `--skip-dsh` | Skip auto-syncing `mcp-external-swarm` in `$DSH_HOME/cordis.patch.yml` |
| `--json` | Emit structured JSON output |

### What `setup.mjs` Registers (via Shared `lib/host-mcp.mjs`)

1. **Antigravity Plugin, Hooks & Sidecar**: Copies runtime files (including `hooks.json`, `hooks/swarm-hook.mjs`, and `rules/AGENTS.md`) to `~/.gemini/config/plugins/external-swarm` (or `%USERPROFILE%\.gemini\config\plugins\external-swarm` on Windows) and merges `plugins["external-swarm"]` + `sidecars["external-swarm/board"]` into `config.json` while preserving all existing settings.
2. **Antigravity Skills**: Installs `external-swarm` and `delegate-claude-codex` into `~/.gemini/config/skills/`.
3. **Claude Code & Codex MCP Bridges**: Merges `mcpServers.external_swarm` into `~/.claude.json` and updates `[mcp_servers.external_swarm]` in `~/.codex/config.toml` while preserving comments and sibling tables.
4. **Installed `minimax` / `kimi` / `dsh` Auto-Sync**: Automatically detects already-installed MiniMax Code (`~/.minimax/mcp.json`), Kimi Code (`~/.kimi-code/mcp.json`, with `"deferred": false`), and DeepSeek Harness (`$DSH_HOME/cordis.patch.yml`, `id: mcp-external-swarm`) and idempotently registers `external_swarm` — never creating empty directories for tools that are not installed.
5. **Explicit `agy` Shared MCP Confirmation**: Only writes `~/.gemini/config/mcp_config.json` when `--setup-agy-mcp` is passed (or when confirmed via the **Sync MCP** button in the UI Providers modal).
6. **Host Config Safety**: Every write in `lib/host-mcp.mjs` enforces a 2 MB size cap, rejects symlinks, refuses to overwrite malformed JSON/TOML/YAML configs, writes a `.bak` backup before first modification, and replaces atomically.

---

## Usage

### 1. CLI Delegation (`scripts/delegate.mjs`)

```bash
# Read-only reviews across any of the 6 CLIs (canonical IDs or aliases)
node scripts/delegate.mjs codex   --cwd "<repo>" --mode readonly --effort high --fast --title "Codex review" --json -- "Review lib/store.mjs for edge cases."
node scripts/delegate.mjs claude  --cwd "<repo>" --mode readonly --title "Claude review" --json -- "Inspect module boundaries."
node scripts/delegate.mjs kimi    --cwd "<repo>" --mode readonly --title "Kimi audit" --json -- "Audit error handling and boundary checks."
node scripts/delegate.mjs dsh     --cwd "<repo>" --mode readonly --title "DSH analysis" --json -- "Check locking invariants."
node scripts/delegate.mjs agy     --cwd "<repo>" --mode readonly --title "AGY plan review" --json -- "Draft a migration checklist."
node scripts/delegate.mjs minimax --cwd "<repo>" --mode readonly --title "MiniMax check" --json -- "Review docs clarity (read-only)."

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

# Inspect tree, status, global config, host context, timeouts, auto-archive, kill, or prune finished runs
node scripts/delegate.mjs --list --this-chat --json
node scripts/delegate.mjs --status "<runId>" --json
node scripts/delegate.mjs --config --json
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
# Inspect all 6 providers (availability, enabled state/source, default model/source/effort/tier, discovered models, Harness MCP status)
node scripts/delegate.mjs --agents --json

# Run provider health doctor (defaults to all enabled providers; pass [agent] and/or --live for isolated connectivity probe)
node scripts/delegate.mjs --doctor --json
node scripts/delegate.mjs --doctor kimi --live --json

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
  1. `workspaceInstructions` (inline ≤ 2.5 KB): Walks from `cwd` up to Git root (or `cwd` only outside Git; never walks above `$HOME`), skips symlinks/junctions and non-allowlisted files (never reads `.env`), collects allowlisted instruction files (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `MEMORY.md`, up to 4 `.agents/rules/*.md`), lists all paths, and prioritizes inlining files the target CLI does not natively load.
  2. `hostMemory` (inline ≤ 1.5 KB): Lists global rule files (`~/.gemini/GEMINI.md`, `~/.claude/CLAUDE.md`, `$CODEX_HOME/AGENTS.md`, `~/.kimi-code/AGENTS.md`) as **paths only — never inlines global orchestrator rule bodies**; inlines compact project/session memory excerpts (Antigravity brain `*.md` artifacts for the active conversation, Claude project `MEMORY.md`, Codex `memories/MEMORY.md` & `memory_summary.md`, MiniMax `memories/*.md`).
  3. `sessionHistory` (inline ≤ 2.0 KB, **root runs `depth === 0` only**): Reads recent 6 turns only when an **exact session/conversation ID** is present (`ANTIGRAVITY_CONVERSATION_ID`, `CLAUDE_SESSION_ID`, or `CODEX_THREAD_ID`, filtering out Codex synthetic `AGENTS.md` user turns) — never guesses sessions by directory mtime.
  4. `siblingRuns` (inline ≤ 0.5 KB): Skipped when `conversationId` is empty; includes ancestor chain and up to 5 finished same-conversation sibling runs (`runId`, `agent`, `status`, `title`, `changedFiles`) — **never inlines sibling `finalOutput`**.
- **Prompt Framing, Secret Redaction & Depth Isolation**:
  - Runs within a 300ms fail-open budget (errors are recorded in `runMeta.hostContext.error` and never block spawn).
  - Automatically redacts API keys, tokens, JWTs, `Bearer` headers, URL credentials, secret assignments, and PEM/OpenSSH private keys (`redactSecrets`).
  - Wraps inline excerpts in `<host_context trust="reference-only">...</host_context>` (escaping `<`/`>` inside content) before the user prompt, instructing the subagent not to override the task and to ignore subagent-spawning or settings-modification directives inside the block.
  - **Nested delegation boundary (`depth > 0`)**: Caps inline context at ≤ 1.5 KB (vs. ≤ 6.5 KB for root runs) and carries only non-native workspace rules plus the direct parent run title — **`hostMemory` and `sessionHistory` are never propagated to nested subagents**.
  - **MCP one-way tightening**: `external_swarm_spawn.includeHostContext` only permits `false` to opt out; passing `true` cannot override a globally disabled `hostContextEnabled: false`.
  - **Automatic skip & delivery hygiene**: Skipped on `--resume`/follow-ups, bare `review` mode without prompt, `--doctor --live`, or when 0 items are collected. `runMeta.prompt` is never modified; the full redacted digest (≤ 24 KB) is written atomically (`0o600`) to `<runDir>/host-context.md` and served read-only at `GET /api/runs/:runId/host-context` (token-authenticated; supports `?format=raw`). When host context is injected, `agy` and `kimi` deliver prompts via stdin/private temp file rather than `argv`, and `minimax` review stays on the guarded user channel.

### 4. Cross-Harness Mutual Calls (Stdio MCP Bridge)

`lib/mcp-server.mjs` implements a dependency-free newline-delimited JSON-RPC 2.0 stdio MCP server exposing **10 tools** across all 6 harnesses:

- `external_swarm_spawn` — Spawn a child run on any enabled provider (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi`, or aliases; supports `wait`, `worktree: true`, `noTimeout: true`, `serviceTier: "default"` to explicitly disable Codex default Fast mode, and `includeHostContext: false` for one-way opt-out). Returns `defaultsApplied`, `hostContext`, `worktree`, and `changedFiles` on completion.
- `external_swarm_followup` — Resume an existing run's `sessionId` with a follow-up prompt (auto-reuses an uncleaned managed worktree; inherits `"default"` service tier when Fast was explicitly disabled; checks matching `cwd` and `mode` for `dsh`).
- `external_swarm_steer` — Inject a live mid-run steering or interjection message into an active `claude` (`stream-json`) or `codex` (`app-server` `turn/steer` / `turn/interrupt`) run without restarting it (`mode: "steer" | "interrupt"`). Reports `deliveryMode: "live" | "inbox" | "unreachable"` (with an honest `warning` when neither a live steer channel nor a connected Harness MCP inbox is attached).
- `external_swarm_wait` — Event-driven wait (`fs.watch` + low-frequency fallback) for one or more async `runIds` (`mode: "any" | "all"`, `timeoutSec`).
- `external_swarm_note` — Post a structured progress note (`level: "info" | "warn" | "milestone"`) onto the current or target run's live timeline.
- `external_swarm_ask` — Ask the user or parent agent a question (`prompt`, optional `choices[]`), mark the run `Needs Input` in the side pane, and optionally wait (`wait !== false`) until answered.
- `external_swarm_status` — Read run metadata (`needsInput`, `pendingQuestion`, `worktree`, `changedFiles`, `readonlyEnforcement`, `defaultsApplied`, `hostContext`) and recent timeline events.
- `external_swarm_list` — List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill` — Kill an active run (and optionally all descendant runs via `cascade: true`).
- `external_swarm_settings` — Read settings (including read-only `hostContextEnabled` and `hostContextSources`) alongside a real-time 6-provider `agents[]` availability matrix (`id`, `label`, `enabled`, `available`, `defaultModel`, `defaultModelSource`, `defaultEffort`, `defaultServiceTier`, `liveSteer`, `mcpRegistered`, `readonlyEnforcement`), or update `enabledAgents`, auto-timeout (`autoTimeoutEnabled`, `defaultTimeoutSec`), or disable timeout on a specific active run. **Rejects any attempt to modify or reset `agentOverrides`, `hostContextEnabled`, or `hostContextSources`.**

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
  - **Header Emblem & Clean Providers Button**: Displays the crisp `20×20` pixel-art Reimu Hakurei icon (`assets/logo.png`, served at `/logo.png` and `/favicon.ico` with `image-rendering: pixelated`) beside the ellipsis-safe board title; **`#btn-providers`** is a clean 24px icon button with no notification-style blue numeric badge (active counts are conveyed via `title` and `aria-label`, e.g. `AI Providers (6/6 active)`, keeping strict zero horizontal overflow at `320px`/`360px` width in both light and dark themes).
  - Zero-dependency inline SVG sprite (`sidecars/board/icons.js`) renders distinct brand icons for Claude, Codex, Antigravity CLI (distinct from Antigravity App), MiniMax, DeepSeek, and Kimi across Overview, Tree, Graph SVG, Detail, and Spawn Modal.
  - **Overview Provider Filter Strip (`#provider-strip`)**: 6 brand-icon + short-label pills across the top of Overview. Click any pill to **filter runs by AI provider** (coordinated across **Overview**, **Tree**, and **Graph**, with an inline filter summary bar and `Clear ×`, preventing accidental global disable; displays `Off` badges and run counts for disabled/historical providers), or click the gear icon to open **`#providers-modal`**.
  - **Providers Modal (`#providers-modal`)**: Central activation & management console featuring global **`role="switch"`** toggles (with a **4-second Undo toast** `#swarm-toast`), per-row **Default Invocation summary capsules** (e.g., `gpt-6.2-sol · xhigh · ⚡Fast` or `CLI default`), `Installed` / `Not found` / `Experimental` / `Overridden by env` pills, expandable **Default Invocation** & path overrides (`defaultModel` with `(configured)`/`(suggested)` autocomplete, `defaultEffort`, Codex-only **Default Fast Mode** switch, plus `bin`, `homeDir`, `profile`), a **Host Context & Memory** section (master switch + 4 source checkboxes), **Check CLI** / **Live Test** diagnostics (`POST /api/providers/:id/test` with structured error diagnosis & copyable login commands), one-click install command copy, live **`Harness MCP: On / Off / Stale`** badges, per-provider **`Sync MCP`** (`POST /api/providers/:id/sync-mcp`) and **`Unsync MCP`** (`POST /api/providers/:id/unsync-mcp`, both requiring explicit confirmation on shared `agy` config), plus batch **`Sync All`** (`POST /api/providers/sync-all-mcp`).
- **Overview / Tree / Graph / Raw**: Live cards (with one-click **Re-run** on finished runs), `This chat` / `All chats` scope, AI provider filter synchronized across Overview/Tree/Graph, `Running`/`Done`/`Stopped`/`Failed` filters, `Needs Input` badges, global **Auto-stop** toggle, expandable multi-level call trees across all 6 CLIs, interactive SVG replay graph, and Raw JSON inspection.
- **Detail View**: Active-run streaming banner, **`Context` badge & digest preview** (fetches `GET /api/runs/:runId/host-context` on demand when host context was injected), inline **Needs Input** Q&A card, **Compact / Detailed** timeline toggle with **automatic coalescing of adjacent streaming `THINK` and `MSG` fragments**, Codex-style default-collapsed single-line rows for all `THINK` blocks, verbose/intermediate `MSG` chatter, and command/tool rows (preserving manual expand/collapse state across live SSE updates) while keeping **final conclusions (`result` / terminal reply) expanded by default**, a compact **`Expand all` / `Collapse all`** toolbar toggle, live UI hot-reload, worktree badge + **Clean Worktree**, collapsible **Changed Files**, **Export MD**, one-click **Re-run** on finished runs, dual-mode **Live Steer / Send Follow-up** composer (displays an honest unreachable banner and disables **Send Steer** when an active run has neither a live steer channel nor connected Harness MCP inbox; automatically disables **Send Follow-up** with tooltip when the run's provider is disabled), **∞ No Limit**, and **Kill / Kill Tree**.
- **Data-Driven Spawn Modal & Smart Spawn Memory**: Dynamically renders enabled providers from `GET /api/capabilities` (`agents[]`), shows brand-icon quick tabs alongside `#spawn-agent`, auto-discovers local models for all 6 CLIs (`lib/models.mjs`), adapts provider-specific fields (Context Window, dynamic Speed Tier showing `Provider default (⚡Fast)` when Codex default Fast is enabled plus `Standard` (`default`) to force Fast off, Effort, Full Access, Browser/Official Plugins, Worktree Isolation, Include Host Context), displays `kimi`/`minimax` readonly notes, supports one-click **Re-run** prefill from completed runs, remembers your last root Spawn preferences (`agent`, `mode`, `cwd`, `model`, `effort`, `serviceTier`), and tracks `defaultsSig[agent]` to automatically invalidate stale cached model/effort/tier preferences whenever you update a provider's defaults (with a compact **Reset defaults** action).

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

**POSIX Permission Hardening**: On macOS and Linux, `lib/store.mjs` creates run-store directories with mode `0o700` and writes JSON metadata and JSONL event logs with mode `0o600`, rejecting unsafe symlink targets inside `runsDir`/`swarmRoot` while preserving standard OS symlinks (`/var -> /private/var`, `/tmp -> /private/tmp`). Temporary per-run files (`dsh` overlay YAML and `kimi` readonly `--agent-file`) are written with `0o600` in `os.tmpdir()` and unlinked on exit.

### Environment Overrides

- **Store & Hosts**: `AGY_SWARM_CONSOLE_DIR`, `ANTIGRAVITY_CONFIG_DIR`, `CLAUDE_CONFIG_PATH`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `MINIMAX_DATA_DIR`, `DSH_HOME`, `DSH_BASE`, `KIMI_CODE_HOME`
- **Provider Binaries**: `CLAUDE_BIN`, `CODEX_BIN`, `AGY_BIN`, `MINIMAX_BIN`, `MCODE_BIN`, `DSH_BIN`, `KIMI_BIN`
- **Provider Activation**: `EXTERNAL_SWARM_ENABLED_AGENTS` — Comma-separated allowlist (e.g., `claude,codex,kimi`) overriding persisted `enabledAgents` (`enabledSource: "env"`)
- **Timeouts & Defaults**:
  - `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` — Default subprocess timeout in seconds (default `3600`, or `"off"` / `"infinite"` to disable)
  - `EXTERNAL_SWARM_AUTO_TIMEOUT` — Force auto-timeout on/off (`on`/`true`/`1` or `off`/`false`/`0`)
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

### Structured Error Codes (`SwarmError`)

| Code | HTTP Status | Meaning |
| --- | --- | --- |
| `UNKNOWN_AGENT` | `400` | Unrecognized agent ID or alias |
| `MODE_UNSUPPORTED` | `400` | Requested mode/capability unsupported by target provider |
| `INVALID_OVERRIDE` | `400` | `agentOverrides` field failed path, extension, or character validation |
| `INVALID_SETTINGS` | `400` | Invalid settings patch (e.g., attempting to disable the last enabled provider) |
| `AGENT_DISABLED` | `409` | Target provider is disabled in settings or `EXTERNAL_SWARM_ENABLED_AGENTS` |
| `NO_SESSION` | `409` | Follow-up attempted without a resumable `sessionId` (or mismatched `dsh` `cwd`/`mode`) |
| `BIN_NOT_FOUND` | `424` | Target CLI binary could not be located (returns install/override guidance in `fix`) |

---

## Architecture

```text
external-swarm/
├── plugin.json                  # Antigravity plugin manifest (v2.4.0, logo: assets/logo.png)
├── hooks.json                   # Antigravity PreInvocation & Stop hook registration
├── package.json                 # Root ESM manifest & scripts (0 npm dependencies, MIT)
├── LICENSE                      # MIT License
├── CHANGELOG.md                 # Release history (Keep a Changelog)
├── assets/logo.png              # Pixel-art Reimu Hakurei plugin & side-pane icon (184x184 PNG)
├── .github/workflows/ci.yml     # Cross-platform GitHub Actions CI (Ubuntu, macOS, Windows)
├── hooks/
│   └── swarm-hook.mjs           # Fail-open, prompt-injection-safe lifecycle hook runner
├── rules/
│   └── AGENTS.md                # Always-on AI guide for all 6 CLIs, setup, defaults & context bridge
├── lib/
│   ├── providers.mjs            # Single source of truth for 6 AI CLI descriptors, aliases & SwarmError
│   ├── host-mcp.mjs             # Shared idempotent host MCP detector/syncer (JSON/TOML/YAML, .bak, atomic)
│   ├── paths.mjs                # Cross-platform store/config paths & 6-CLI binary discovery
│   ├── store.mjs                # Atomic store, sparse enabledAgents, 6-field agentOverrides, hostContext settings, wait/Q&A, export
│   ├── context-bridge.mjs       # Pure-function cross-harness host context, memory & transcript bridge with secret redaction
│   ├── worktree.mjs             # Managed Git worktree create/inspect/cleanup
│   ├── models.mjs               # Zero-spawn local model discovery across all 6 CLIs
│   ├── parsers.mjs              # Protocol-table streaming JSONL parsers (all 6 CLIs)
│   ├── runner.mjs               # Unified 6-CLI invocation builder, default profile resolution, host context injection, MCP, steer, auto-archive
│   └── mcp-server.mjs           # Dependency-free stdio MCP server (10 external_swarm_* tools + PPID fallback)
├── scripts/
│   ├── delegate.mjs             # CLI entrypoint (6-CLI spawn/resume, --doctor, default profiles, host context, steer, wait, answer, kill)
│   └── setup.mjs                # Cross-platform installer, multi-host MCP sync & verifier
├── sidecars/board/
│   ├── sidecar.json             # Sidecar manifest (restart_policy: always)
│   ├── main.mjs                 # HTTP/SSE API server (capabilities, settings, /logo.png, /api/runs/:id/host-context, provider test/sync MCP)
│   ├── icons.js                 # Zero-dependency SVG brand icon sprite & caller badges
│   ├── index.html               # Multi-tab board, pixel-art emblem, #provider-strip, #providers-modal & Spawn modal
│   ├── styles.css               # Dual-theme stylesheet with 320px/360px narrow-pane zero-overflow layout
│   ├── graph.js                 # SVG call graph & replay renderer with brand icons
│   └── app.js                   # Client state, AI filter strip, default profiles, host context UI, coalesced/collapsed THINK/MSG timeline, Q&A
└── skills/
    ├── external-swarm/          # Consolidated plugin skill
    └── delegate-claude-codex/   # Portable 6-CLI delegation skill & thin wrapper
```

---

## Testing

```bash
# Run unit + core integration tests (including 6-provider and context-bridge unit suites)
npm test

# Run unit tests only
npm run test:unit

# Run all integration tests (including hooks/MCP, Sidecar UI, and Tier 5 adversarial tests)
npm run test:integration

# Run E2E Tier 2 boundary & security suite
node tests/e2e/run.mjs --tier 2
```

All setup, worktree, hook, provider, context-bridge, and integration tests execute strictly against isolated temporary directories (`mkdtempSync`, with host context env sandboxed) and mock CLI stubs — they never touch your real `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/config/config.json`, `~/.minimax/mcp.json`, `~/.kimi-code/mcp.json`, `$DSH_HOME/cordis.patch.yml`, or live run store.

---

## Troubleshooting

- **`BIN_NOT_FOUND` (executable not found)**: Run `node scripts/delegate.mjs --agents --json`, `node scripts/delegate.mjs --doctor --json`, or `node scripts/setup.mjs --verify` to inspect detected binary paths and diagnostics. Ensure the CLI is on `PATH`, set its `*_BIN` env var (e.g., `DSH_BIN` + `DSH_HOME`), or configure a custom path and test it with **Check CLI** / **Live Test** inside `#providers-modal` (or `delegate.mjs --set-agent-bin <id>=<path>`).
- **`AGENT_DISABLED` (HTTP `409`)**: The provider is disabled in settings or excluded by `EXTERNAL_SWARM_ENABLED_AGENTS`. Re-enable it via `#providers-modal` (`role="switch"`), `node scripts/delegate.mjs --enable-agent <id>`, or update `EXTERNAL_SWARM_ENABLED_AGENTS`.
- **`agy` Harness MCP Sync / Unsync prompts for confirmation**: `~/.gemini/config/mcp_config.json` is shared with the Antigravity App, so External Swarm requires explicit confirmation via `node scripts/setup.mjs --yes --setup-agy-mcp` or clicking **Sync MCP** / **Unsync MCP** and confirming inside `#providers-modal`.
- **Live Steer shows unreachable warning**: Active runs without a native live steer channel (`claude` `stream-json` or `codex` `app-server`) or an attached Harness MCP inbox cannot receive mid-run steers (`deliveryMode: "unreachable"`). Wait for completion to send a **Follow-up**, or sync **Harness MCP** inside `#providers-modal` for future runs.
- **Sidecar shows stale UI after plugin update**: Restart the `external-swarm/board` sidecar from Antigravity or terminate its Node process so `restart_policy: "always"` relaunches with the updated bundle.
- **Delegation recursion guard triggered**: Default depth limit is `4`. Increase temporarily with `AGY_MAX_DELEGATION_DEPTH=6` if deeper cross-harness chains are intentional.
- **Corrupt host config reported by `setup.mjs` or Sync MCP**: `lib/host-mcp.mjs` refuses to overwrite malformed JSON/TOML/YAML configs. Fix the syntax error in the reported host file and re-run `node scripts/setup.mjs --yes` (a `.bak` backup is written before the first successful edit).

---

## License

Released under the [MIT License](LICENSE).
