---
name: external-swarm
description: >-
  Monitor and orchestrate external CLI subagents (Claude Code, Codex) live inside Antigravity's
  native side-pane UI plugin. Use whenever dispatching external CLI subagents, bridging
  claude <-> codex mutual calls via MCP, or inspecting task trees, timelines, and controls.
---

# External Swarm

**External Swarm** is a self-contained, cross-platform Antigravity plugin and stdio MCP bridge that enables Antigravity, Claude Code (`claude`), and OpenAI Codex (`codex`) to invoke one another as subagents with full live visualization and interactive controls.

## Cross-Platform Run Store

Every run dispatched through `scripts/delegate.mjs`, the sidecar UI, or the `external_swarm_*` MCP tools writes atomic metadata (`meta.json`) and streaming parsed events (`events.jsonl`) to:

- **Windows**: `%LOCALAPPDATA%\agy-external-swarm\runs\<runId>\`
- **macOS**: `~/Library/Application Support/agy-external-swarm/runs/<runId>/`
- **Linux**: `$XDG_STATE_HOME/agy-external-swarm/runs/<runId>/` (or `~/.local/state/agy-external-swarm/runs/<runId>/`)
- **Override**: Set `AGY_SWARM_CONSOLE_DIR` to store runs in a custom directory.

## Bidirectional MCP Bridge (`claude <-> codex`)

Subagents launched by External Swarm receive inline MCP configuration for the `external_swarm` stdio server (`lib/mcp-server.mjs`), plus parent-child lineage environment variables (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CALLER`, `AGY_DELEGATION_DEPTH`, `AGY_SWARM_CONSOLE_DIR`).

Available MCP tools:
- `external_swarm_spawn`: Spawn a `claude` or `codex` child subagent (`wait: true` by default, or `wait: false` for async launch).
- `external_swarm_followup`: Resume an existing run's session (`--resume` / `exec resume`) with a follow-up prompt.
- `external_swarm_status`: Inspect a run's metadata and recent timeline events.
- `external_swarm_list`: List runs and parent-child call trees (filterable by `rootRunId` or `status`).
- `external_swarm_kill`: Terminate an active run (and optionally its descendants with `cascade: true`).
- `external_swarm_settings`: Read or update auto-timeout settings (`autoTimeoutEnabled: false` for unlimited runtime, `defaultTimeoutSec` default `3600`), or disable timeout on a running subagent (`runId` + `disableRunTimeout: true`).

## Live Side-Pane Board & Controls

The `external-swarm/board` sidecar watches the run store and serves conditional live polling (`/api/runs?sig=...`, `/api/runs/:runId`) alongside an SSE endpoint (`/api/events`):

- **Per-Conversation Isolation**: Runs automatically capture `ANTIGRAVITY_CONVERSATION_ID` (and propagate `EXTERNAL_SWARM_CONVERSATION_ID` to child MCP/CLI runs). Inside Antigravity, the side pane defaults to **This chat** so different conversations never bleed into each other, with an optional **All chats** switch.
- **Board Tabs**: `Overview` (live cards and filters), `Tree` (nested parent-child hierarchy), `Graph` (interactive SVG call graph with replay), and `Raw` (JSON tree payload).
- **Detail Inspector**: Active-run spinner banner + live streaming footer, full metadata, collapsible prompt, filterable reasoning/tool/message timeline, parent/child navigation, **Send Follow-up**, **∞ No Limit** (disable timeout on an active run), and **Kill / Kill Tree**.
- **Auto-Stop Timeout Controls**: Defaults to `3600s` (1 hour). Toggle **Auto-stop** off directly in the side-pane header (or via CLI `--auto-timeout off` / API `POST /api/settings` / MCP `external_swarm_settings`) for unlimited runtime, or pass `--no-timeout` / `noTimeout: true` per run.
- **Spawn Modal**: Launch new `claude` or `codex` runs directly from the side pane (tagged to the active chat).

## Agent Guidelines

1. **Preflight & auto-install missing CLIs or registrations**: If `delegate.mjs` fails with `Unable to locate claude/codex executable` or setup is incomplete, run `node scripts/setup.mjs --verify --json`. Repair registrations with `node scripts/setup.mjs --yes` and automatically install any missing `claude`/`codex` CLI via `node scripts/setup.mjs --yes --install-clis` (or official platform installers in `rules/AGENTS.md`). If a newly installed CLI needs login, guide the user to run `claude` / `codex login` once and then continue.
2. **Always pass `--title "<task title>"`** when invoking `delegate.mjs` so each subagent node is clearly labeled in the board and tree.
2. **Proactively clean up unneeded finished runs**: When finished subagent runs pile up or after wrapping up a task where old run logs are no longer needed, the main agent may clean up finished runs safely (active `running`/`starting` runs are never deleted):
   ```bash
   # Clear finished runs in the current Antigravity chat
   node delegate.mjs --clear-finished --this-chat --json
   # Or prune finished runs across chats (e.g. keep newest 5 or remove older than 24h)
   node delegate.mjs --clear-finished --keep-latest 5 --json
   node delegate.mjs --clear-finished --older-than-hours 24 --json
   ```
3. **Surface the side-pane pill** (following `ui-plugin-navigation`) whenever dispatching external CLI subagents while `external-swarm` is enabled:
   ```markdown
   [External Swarm](sidecar://external-swarm/board/)
   ```
   Emit at most one pill per response.
4. **Plugin management**: Link to `[External Swarm](customization://external-swarm)` when the user wants to enable, disable, or configure the plugin.
