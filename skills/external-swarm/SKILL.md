---
name: external-swarm
description: >-
  Monitor and orchestrate external CLI subagents (Claude Code, Codex) live inside Antigravity's
  native side-pane UI plugin. Use whenever dispatching external CLI subagents, bridging
  claude <-> codex mutual calls via MCP, or inspecting task trees, timelines, and controls.
---

# External Swarm

**External Swarm** is a self-contained, cross-platform Antigravity plugin and stdio MCP bridge that enables Antigravity, Claude Code (`claude`), and OpenAI Codex (`codex`) to invoke one another as subagents with live visualization, Git worktree isolation, lifecycle hooks, and interactive Q&A controls.

## Cross-Platform Run Store

Every run dispatched through `scripts/delegate.mjs`, the sidecar UI, or the `external_swarm_*` MCP tools writes atomic metadata (`meta.json`) and streaming parsed events (`events.jsonl`) with POSIX `0o700`/`0o600` permission hardening on macOS/Linux to:

- **Windows**: `%LOCALAPPDATA%\agy-external-swarm\runs\<runId>\`
- **macOS**: `~/Library/Application Support/agy-external-swarm/runs/<runId>/`
- **Linux**: `$XDG_STATE_HOME/agy-external-swarm/runs/<runId>/` (or `~/.local/state/agy-external-swarm/runs/<runId>/`)
- **Override**: Set `AGY_SWARM_CONSOLE_DIR` to store runs in a custom directory.

## Bidirectional MCP Bridge (`claude <-> codex`)

Subagents launched by External Swarm receive inline MCP configuration for the `external_swarm` stdio server (`lib/mcp-server.mjs`), plus parent-child lineage environment variables (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, `AGY_SWARM_CONSOLE_DIR`).

Available MCP tools (10 tools):
- `external_swarm_spawn`: Spawn a `claude` or `codex` child subagent (`wait: true` by default, `wait: false` for async launch, `worktree: true` for isolated Git worktree edits, `noTimeout: true` for unlimited runtime).
- `external_swarm_followup`: Resume an existing run's session (`--resume` / `exec resume`) with a follow-up prompt (automatically reuses an uncleaned managed worktree when present).
- `external_swarm_steer`: Inject a live mid-run steering or interjection message into a currently running Claude (`stream-json`) or Codex (`app-server` `turn/steer` / `turn/interrupt`) subagent without killing or restarting it.
- `external_swarm_wait`: Event-driven wait (`fs.watch` + low-frequency fallback) for one or more async `runIds` (`mode: "any" | "all"`, `timeoutSec`) instead of tight polling loops.
- `external_swarm_note`: Emit structured progress updates (`level: "info" | "warn" | "milestone"`) onto the run's live timeline.
- `external_swarm_ask`: Post a question (`prompt`, optional `choices[]`), highlight the run as `Needs Input` in the side pane, and optionally wait (`wait !== false`) until answered via the side pane or `delegate.mjs --answer`.
- `external_swarm_status`: Inspect a run's metadata (`needsInput`, `pendingQuestion`, `worktree`, `changedFiles`) and recent timeline events.
- `external_swarm_list`: List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill`: Terminate an active run (and optionally its descendants with `cascade: true`).
- `external_swarm_settings`: Read or update auto-timeout settings (`autoTimeoutEnabled: false` for unlimited runtime, `defaultTimeoutSec` default `3600`), or disable timeout on a running subagent (`runId` + `disableRunTimeout: true`).

## Lifecycle Hooks & Parallel Worktree Isolation

- **Automatic Lifecycle Hooks (`hooks.json` + `hooks/swarm-hook.mjs`)**: Registers `PreInvocation` (notifies once when runs enter `Needs Input` or newly complete) and `Stop` (reminds once if active background runs are still running for the current chat). Strictly fail-open, zero HTTP calls, and prompt-injection safe (fixed templates + validated counts and `runId`s only).
- **Git Worktree Isolation (`--worktree` / `worktree: true`)**: Pass `--worktree` (CLI), `worktree: true` (MCP), or check **Git Worktree Isolation** in the Spawn Modal when running parallel write-mode subagents in the same Git repo. Managed branches (`ext-swarm/<runId>`) live under `<swarmRoot>/worktrees/<runId>` outside the repo tree; inspect `changedFiles` on completion and clean up via `delegate.mjs --cleanup-worktree "<runId>"` or the Detail View button.

## Live Side-Pane Board & Controls

The `external-swarm/board` sidecar watches the run store and serves conditional live polling (`/api/runs?sig=...`, `/api/runs/:runId`) alongside `/api/events`, `/api/capabilities` (with local model discovery), `/api/runs/:runId/answer`, `/api/runs/:runId/worktree/cleanup`, and `/api/runs/:runId/export`:

- **Per-Conversation Isolation**: Runs automatically capture `ANTIGRAVITY_CONVERSATION_ID` (and propagate `EXTERNAL_SWARM_CONVERSATION_ID` to child MCP/CLI runs). Inside Antigravity, the side pane defaults to **This chat** with an optional **All chats** switch.
- **Board Tabs**: `Overview` (live cards, `Running`/`Done`/`Stopped`/`Failed` filters, and `Needs Input` badges), `Tree` (nested parent-child hierarchy), `Graph` (interactive SVG call graph with replay), and `Raw` (JSON tree payload).
- **Detail Inspector**: Active-run spinner banner + live streaming footer, inline **Needs Input** Q&A answer box (with choice chips), **Compact / Detailed** timeline toggle with Codex-style **default-collapsed single-line command/tool rows** (click to expand full command & output, plus `Expand tools` / `Collapse tools`), worktree branch badge + **Clean Worktree**, collapsible **Changed Files** summary, **Export MD**, collapsible prompt, parent/child navigation, **Send Follow-up**, **∞ No Limit**, and **Kill / Kill Tree**.
- **Auto-Stop Timeout Controls**: Defaults to `3600s` (1 hour). Toggle **Auto-stop** off directly in the side-pane header (or via CLI `--auto-timeout off` / API `POST /api/settings` / MCP `external_swarm_settings`) for unlimited runtime, or pass `--no-timeout` / `noTimeout: true` per run.
- **Default Runtime Profile (1M Claude · 666K Codex · Full Access · Browser & Official Plugins · Auto-Archive)**: Spawned runs automatically use **Claude 1M context** (`[1m]` + `--autocompact 1M`), **Codex/GPT 666K context** (`model_context_window=666000`, `model_auto_compact_token_limit=580000`), **Full Access** (`bypassPermissions` / `danger-full-access` + `approval_policy="never"`), **Browser Control & Official Plugins** (`--chrome`, `chrome-devtools` MCP bridging & auto-approval, Codex `plugins`/`browser_use`/`computer_use` features), and **automatic Codex session archiving** (`autoArchiveSessions: true`, archiving completed Codex threads inline so they never clutter Codex Desktop while seamlessly auto-unarchiving & re-archiving on follow-ups). All defaults are configurable via `delegate.mjs --config`, MCP `external_swarm_settings`, or env vars (`--sandboxed` / `--no-archive` opt out per run).
- **Spawn Modal**: Launch new `claude` or `codex` runs directly from the side pane with **local model autocomplete** (`~/.claude/settings.json` / `~/.codex/config.toml`), **Speed Tier (Codex)** (`⚡ Fast`, `Standard`, `Flex`), **Context Window** (`Default (1M)` / `Default (666K)`), **Full Access**, **Browser Control & Official Plugins**, and **Git Worktree Isolation** toggles.

## Agent Guidelines

1. **Preflight & auto-install missing CLIs or registrations**: If `delegate.mjs` fails with `Unable to locate claude/codex executable` or setup is incomplete, run `node scripts/setup.mjs --verify --json`. Repair registrations (including `hooks.json`) with `node scripts/setup.mjs --yes` and automatically install any missing `claude`/`codex` CLI via `node scripts/setup.mjs --yes --install-clis` (or official platform installers in `rules/AGENTS.md`). If a newly installed CLI needs login, guide the user to run `claude` / `codex login` once and then continue.
2. **Always pass `--title "<task title>"`** when invoking `delegate.mjs`, and pass `--worktree` (or MCP `worktree: true`) whenever running parallel write-mode subagents in the same Git repository.
3. **Wait, answer, export, and clean up cleanly**:
   ```bash
   # Wait for async runs without tight polling loops
   node delegate.mjs --wait "<runId1>,<runId2>" --wait-mode any --json
   # Steer or interject into a currently running subagent live (add --interrupt to redirect immediately)
   node delegate.mjs --steer "<runId>" --text "<guidance>" --json
   # Answer a Needs Input question from external_swarm_ask
   node delegate.mjs --answer "<runId>" --text "<reply>" --json
   # Export a Markdown report for a run tree
   node delegate.mjs --export-md "<runId>"
   # Remove a finished managed Git worktree
   node delegate.mjs --cleanup-worktree "<runId>" --json
   # Clear finished runs safely (active runs are never deleted)
   node delegate.mjs --clear-finished --this-chat --json
   node delegate.mjs --clear-finished --keep-latest 5 --json
   node delegate.mjs --clear-finished --older-than-hours 24 --json
   ```
4. **Surface the side-pane pill** (following `ui-plugin-navigation`) whenever dispatching external CLI subagents while `external-swarm` is enabled:
   ```markdown
   [External Swarm](sidecar://external-swarm/board/)
   ```
   Emit at most one pill per response.
5. **Plugin management**: Link to `[External Swarm](customization://external-swarm)` when the user wants to enable, disable, or configure the plugin.
