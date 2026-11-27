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

## Live Side-Pane Board & Controls

The `external-swarm/board` sidecar watches the run store and pushes real-time SSE updates (`/api/events`) with polling fallback (`/api/runs`, `/api/runs/:runId`):

- **Board Tabs**: `Overview` (live cards and filters), `Tree` (nested parent-child hierarchy), `Graph` (interactive SVG call graph with replay), and `Raw` (JSON tree payload).
- **Detail Inspector**: Full metadata, collapsible prompt, filterable reasoning/tool/message timeline, parent/child navigation, **Send Follow-up**, and **Kill / Kill Tree**.
- **Spawn Modal**: Launch new `claude` or `codex` runs directly from the side pane.

## Agent Guidelines

1. **Always pass `--title "<task title>"`** when invoking `delegate.mjs` so each subagent node is clearly labeled in the board and tree.
2. **Surface the side-pane pill** (following `ui-plugin-navigation`) whenever dispatching external CLI subagents while `external-swarm` is enabled:
   ```markdown
   [External Swarm](sidecar://external-swarm/board/)
   ```
   Emit at most one pill per response.
3. **Plugin management**: Link to `[External Swarm](customization://external-swarm)` when the user wants to enable, disable, or configure the plugin.
