---
name: external-swarm
description: >-
  Monitor and orchestrate 6 external CLI subagents (Claude Code, Codex, Antigravity CLI,
  MiniMax Code, DeepSeek Harness, Kimi Code) live inside Antigravity's native side-pane UI
  plugin. Use whenever dispatching external CLI subagents, bridging cross-harness mutual calls
  via MCP, managing provider activation/overrides, or inspecting task trees, timelines, and controls.
---

# External Swarm (v2.3.0)

**External Swarm** is a self-contained, cross-platform Antigravity plugin and stdio MCP bridge that enables **Antigravity** and **6 external AI CLIs** — **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, **Antigravity CLI (`agy`)**, **MiniMax Code (`minimax` / `mcode`)**, **DeepSeek Harness (`dsh`)**, and **Kimi Code (`kimi`)** — to invoke one another as subagents with brand-icon live visualization, provider activation controls, Git worktree isolation, lifecycle hooks, and interactive Q&A controls.

## Supported AI CLIs

| Canonical ID | Aliases | Readonly Mode | Key Capabilities & Notes |
| --- | --- | --- | --- |
| `claude` | `claude-code`, `cc` | `native` | 1M context default, `--chrome`, live mid-run steering (`claude-stream-json`), per-run MCP, `--resume`, efforts `low..max`. |
| `codex` | `openai`, `gpt` | `native` | 666K context default, `--fast` speed tiers, auto-archive threads, live mid-run steering (`codex-app-server`), per-run MCP, efforts `low..xhigh`. |
| `agy` | `antigravity-cli`, `antigravity` | `native` (`--mode plan`) | Cross-harness Antigravity CLI (`--conversation` resume, effort-slug guard, >20KB `stream-json` stdin). Caller label `antigravity` remains distinct for the App host session. Shared `~/.gemini/config/mcp_config.json` sync requires explicit confirmation (`--setup-agy-mcp` or UI confirm). |
| `minimax` | `mcode`, `minimax-code` | **`prompt-only`** *(experimental)* | Marked **`experimental`**. Prefers direct Node JS entrypoint (`@minimax-ai/code`) on Windows; supports `exec review`, stdin prompt, `--session` resume. Readonly mode uses prompt guardrails rather than native tool blocking. |
| `dsh` | `deepseek`, `deepseek-harness` | `native` (`read-only`) | DeepSeek Harness (`@deepseek-ai/dsh`). Per-run MCP via ephemeral `0600` `--patch` YAML (allowlisted `EXTERNAL_SWARM_*` + `AGY_*` env only, deleted on exit). Resume (`--session-id`) requires matching `cwd` and `mode`. Configure non-PATH installs with `DSH_BIN`/`DSH_HOME` or `agentOverrides.dsh`. |
| `kimi` | `kimi-code`, `kimi-cli` | `tool-filtered` *(fresh)* / `prompt-only` *(resume)* | Kimi Code CLI v2.x. Headless `-p` mutual-exclusion guard (never passes `-y`/`--yolo`/`--auto`/`--plan` with `-p`, never sets `KIMI_CODE_TRUST_WORKSPACE=1`). Fresh readonly runs apply an ephemeral `--agent-file` (`[Read, Grep, Glob, mcp__external_swarm__*]`); `-S` resume falls back to `prompt-only`. Prompts >20KB hand off via `<runDir>/prompt.md`. |

## Cross-Platform Run Store

Every run dispatched through `scripts/delegate.mjs`, the sidecar UI, or the `external_swarm_*` MCP tools writes atomic metadata (`meta.json`) and streaming parsed events (`events.jsonl`) with POSIX `0o700`/`0o600` permission hardening on macOS/Linux to:

- **Windows**: `%LOCALAPPDATA%\agy-external-swarm\runs\<runId>\`
- **macOS**: `~/Library/Application Support/agy-external-swarm/runs/<runId>/`
- **Linux**: `$XDG_STATE_HOME/agy-external-swarm/runs/<runId>/` (or `~/.local/state/agy-external-swarm/runs/<runId>/`)
- **Override**: Set `AGY_SWARM_CONSOLE_DIR` to store runs in a custom directory.

## Provider Activation, Diagnostics, Overrides & Harness MCP

- **Side-Pane Controls**:
  - **Header Button (`#btn-providers`)**: Compact 24px icon button with active provider count badge (zero horizontal overflow on 320px/360px narrow panes).
  - **Overview Provider Filter Strip (`#provider-strip`)**: 6 brand-icon pills across the top of Overview. Click any pill to **filter runs by AI provider** (synchronized across **Overview**, **Tree**, and **Graph** with an inline filter summary bar and `Clear ×` — prevents accidental global disable while still showing `Off` badges, run counts, missing-CLI, and env-locked states). Click the strip gear button or `#btn-providers` to manage global switches.
  - **Providers Modal (`#providers-modal`)**: Central provider switchboard with global **`role="switch"`** toggles (optimistic patch `POST /api/settings` with a **4-second Undo toast** `#swarm-toast`; prevents disabling the last active provider), `Installed` / `Not found` / `Experimental` / `Overridden by env` status pills, expandable per-agent overrides (`bin`, `homeDir`, `profile`, `defaultModel` with discovered local model & DSH profile autocomplete), **Connectivity & Health** checks (**`Check CLI`** version probe and isolated **`Live Test`** probe via `POST /api/providers/:id/test` with structured diagnosis/fix and copyable login commands), one-click install command copy, **`Harness MCP: On / Off / Stale`** badges, per-provider **`Sync MCP`** (`POST /api/providers/:id/sync-mcp`) and **`Unsync MCP`** (`POST /api/providers/:id/unsync-mcp`, both prompting for explicit confirmation on shared `agy` config), plus batch **`Sync All`** (`POST /api/providers/sync-all-mcp`).
- **CLI Controls & Doctor (`scripts/delegate.mjs`)**:
  ```bash
  node scripts/delegate.mjs --agents --json
  node scripts/delegate.mjs --doctor --json             # Verify CLI binaries & versions for enabled providers
  node scripts/delegate.mjs --doctor kimi --live --json # Isolated live connectivity probe for one provider
  node scripts/delegate.mjs --enable-agent kimi --json
  node scripts/delegate.mjs --disable-agent minimax --json
  node scripts/delegate.mjs --set-agent-bin dsh="<DSH_DIR>/node_modules/@deepseek-ai/dsh/lib/bin.js" --json
  node scripts/delegate.mjs --set-agent-home dsh="<DSH_HOME>" --json
  node scripts/delegate.mjs --set-agent-profile dsh="<profile>" --json
  node scripts/delegate.mjs --set-agent-model kimi="kimi-code/k3.1-pro" --json
  ```
- **Environment Allowlist**: Set `EXTERNAL_SWARM_ENABLED_AGENTS=claude,codex,kimi` to enable only the listed providers (`enabledSource: "env"`, locking UI toggles as `"Overridden by env"` without overwriting `settings.json`).
- **Disable Semantics**: Disabling a provider blocks new `spawnRun` and `followUpRun` calls with `SwarmError("AGENT_DISABLED", 409)`, while leaving `status`, `list`, `wait`, `steer`, `answer`, `export`, and `kill` unaffected for existing runs.

## Cross-Harness MCP Bridge (All 6 CLIs)

`lib/mcp-server.mjs` provides a dependency-free stdio MCP server exposing **10 tools**. `claude`, `codex`, and `dsh` receive inline per-run MCP overrides; `agy`, `minimax`, and `kimi` use their synced host MCP config (`setup.mjs --yes` auto-registers already-installed `minimax`/`kimi`/`dsh`; `--setup-agy-mcp` or UI Sync MCP confirms `agy`). Lineage env vars (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, `AGY_SWARM_CONSOLE_DIR`) are backed by a **PPID ancestor-chain fallback** (inspecting up to 6 parent PIDs against active runs) so nested trees and depth caps (`AGY_MAX_DELEGATION_DEPTH`, default `4`) hold across every harness.

Available MCP tools (10 tools):
- `external_swarm_spawn`: Spawn a child subagent for any enabled provider (`claude`, `codex`, `agy`, `minimax`, `dsh`, `kimi` or aliases; supports `wait`, `worktree: true`, `noTimeout: true`).
- `external_swarm_followup`: Resume an existing run's session with a follow-up prompt (auto-reuses an uncleaned managed worktree; enforces matching `cwd` and `mode` for `dsh`).
- `external_swarm_steer`: Inject a live mid-run steering or interjection message into an active `claude` (`stream-json`) or `codex` (`app-server` `turn/steer` / `turn/interrupt`) run without restarting it (`deliveryMode: "live"`), queue into Harness MCP inbox (`deliveryMode: "inbox"`), or honestly report `deliveryMode: "unreachable"` with a warning when neither a live channel nor connected Harness MCP is available.
- `external_swarm_wait`: Event-driven wait (`fs.watch` + low-frequency fallback) for one or more async `runIds` (`mode: "any" | "all"`, `timeoutSec`).
- `external_swarm_note`: Emit structured progress updates (`level: "info" | "warn" | "milestone"`) onto the run's live timeline.
- `external_swarm_ask`: Post a question (`prompt`, optional `choices[]`), highlight the run as `Needs Input` in the side pane, and optionally wait (`wait !== false`) until answered.
- `external_swarm_status`: Inspect a run's metadata (`needsInput`, `pendingQuestion`, `worktree`, `changedFiles`, `readonlyEnforcement`) and recent timeline events.
- `external_swarm_list`: List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill`: Terminate an active run (and optionally its descendants with `cascade: true`).
- `external_swarm_settings`: Read settings (and the live 6-provider `agents[]` availability matrix: `id`, `label`, `enabled`, `available`, `defaultModel`, `liveSteer`, `mcpRegistered`, `readonlyEnforcement`) or update `enabledAgents`, auto-timeout (`autoTimeoutEnabled`, `defaultTimeoutSec`), context/archive defaults, or disable timeout on a running subagent. **Security guardrail:** MCP `external_swarm_settings` is strictly prohibited from modifying or resetting `agentOverrides` (`allowOverrides: false`); executable/path overrides can only be changed locally via `delegate.mjs`, `settings.json`, or the trusted Sidecar UI.

## Lifecycle Hooks & Parallel Worktree Isolation

- **Automatic Lifecycle Hooks (`hooks.json` + `hooks/swarm-hook.mjs`)**: Registers `PreInvocation` (notifies once when runs enter `Needs Input` or newly complete) and `Stop` (reminds once if active background runs are still running for the current chat). Strictly fail-open, zero HTTP calls, and prompt-injection safe.
- **Git Worktree Isolation (`--worktree` / `worktree: true`)**: Isolates parallel write-mode runs in managed branches (`ext-swarm/<runId>`) under `<swarmRoot>/worktrees/<runId>` outside the repo working tree. Inspect `changedFiles` on completion and clean up via `delegate.mjs --cleanup-worktree "<runId>"` or the Detail View button.

## Live Side-Pane Board & Controls

The `external-swarm/board` sidecar (v2.3.0) serves `/api/runs`, `/api/runs/:runId`, `/api/events`, `/api/capabilities` (with 10s TTL cache + `agents[]` schema covering all 6 CLIs, `modelMeta`, `resolvedHomeDir`, `profiles`, `loginHint`, and local model discovery), `/api/settings` (patch merge + `Origin`/JSON guards for `agentOverrides`), `/api/providers/:id/test` (`version` / `live`), `/api/providers/:id/mcp-status`, `/api/providers/:id/sync-mcp`, `/api/providers/:id/unsync-mcp`, `/api/providers/sync-all-mcp`, `/api/runs/:runId/answer`, `/api/runs/:runId/worktree/cleanup`, and `/api/runs/:runId/export`:

- **Brand Icons Everywhere**: Zero-dependency SVG sprite (`sidecars/board/icons.js`) renders distinct brand icons across Overview cards, `#provider-strip`, `#providers-modal`, Tree, Graph SVG, Detail headers, and Spawn Modal — while keeping `antigravity` (App host) visually distinct from `agy` (CLI).
- **Per-Conversation Isolation**: Captures `ANTIGRAVITY_CONVERSATION_ID` and defaults to **This chat** with an **All chats** switch.
- **Board Tabs**: `Overview` (with `#provider-strip` AI filter bar linked across Overview/Tree/Graph, status filters, `Needs Input` badges, and card-level **Re-run**), `Tree`, `Graph` (interactive SVG call graph with replay), and `Raw`.
- **Detail Inspector**: Live streaming banner, inline **Needs Input** Q&A card, **Compact / Detailed** timeline toggle with default-collapsed single-line tool/command rows, worktree badge + **Clean Worktree**, collapsible **Changed Files**, **Export MD**, one-click **Re-run** on finished runs, dual-mode **Live Steer / Send Follow-up** composer (with honest unreachable Steer banner & disabled send when an active run has neither a live steer channel nor connected Harness MCP inbox, and auto-disabled Follow-up when the provider is disabled), **∞ No Limit**, and **Kill / Kill Tree**.
- **Data-Driven Spawn Modal & Spawn Memory**: Dynamically renders enabled providers from `/api/capabilities` (`enabled && !available` shown disabled as `(not installed)`, disabled providers hidden) with brand-icon quick tabs, per-provider local model autocomplete, and provider-specific controls (Claude 1M / Codex 666K context, Codex speed tiers, Full Access, Browser/Official Plugins, Worktree Isolation, plus `kimi`/`minimax` readonly notes). Supports one-click **Re-run** prefill (agent, mode, model, effort, service tier, context, cwd, title, prompt, full access) and remembers your last root Spawn preferences (`agent`, `mode`, `cwd`, `model`, `effort`, `serviceTier`).

## Agent Guidelines

1. **Preflight, doctor & setup**: If a CLI is missing (`BIN_NOT_FOUND`), unresponsive, or registrations are incomplete, run `node scripts/setup.mjs --verify --json`, `node scripts/delegate.mjs --agents --json`, and `node scripts/delegate.mjs --doctor --json` (or `--doctor <agent> --live --json` for an isolated connectivity probe). Repair registrations and auto-sync installed `minimax`/`kimi`/`dsh` MCP configs via `node scripts/setup.mjs --yes` (add `--setup-agy-mcp` to explicitly register shared `agy` MCP, or `--install-clis` to auto-install Claude/Codex). Never overwrite corrupt host configs; guide the user through one-time CLI login when required.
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
