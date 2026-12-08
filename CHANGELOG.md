# Changelog

All notable changes to **External Swarm (`swarm-claude-codex`)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.3.0] - 2026-12-08

### Added
- **Six-provider architecture and switchboard:** Claude Code, Codex, Antigravity CLI, MiniMax Code, DeepSeek Harness, and Kimi Code share a provider registry. Manage provider activation and per-provider binary, home, profile, and default-model overrides from the switchboard or CLI. Existing runs remain manageable after their provider is disabled.
- **Host MCP management:** Sync or unsync individual providers, or sync all enabled, installed providers with `POST /api/providers/sync-all-mcp`. Changes support dry runs; shared Antigravity configuration always requires explicit opt-in for writes.
- **Test / Doctor:** `delegate.mjs --doctor [agent] [--live] [--json]` and `POST /api/providers/:id/test` check a CLI version by default. Opt-in live probes run a minimal read-only prompt in a disposable workspace without adding runs to the board.
- **Provider diagnostics:** Authentication, quota, model, network, binary, timeout, and unrecognized failures now get actionable hints. Failed and timed-out runs persist their diagnosis, and authentication failures include provider-specific sign-in instructions.
- **Enriched capabilities:** `GET /api/capabilities` reports configured versus suggested models, resolved provider home directories, DeepSeek Harness profiles, login hints, and previously probed CLI versions. Explicit refreshes fetch Antigravity model slugs asynchronously without delaying the response.
- **MCP settings matrix:** `external_swarm_settings` reports provider activation, availability, default model, live steering support, MCP registration, and read-only enforcement on both reads and updates.

### Changed
- **Steer reachability:** CLI and MCP responses distinguish live steering, a reachable MCP inbox, and an unreachable queue. Antigravity CLI remains inbox-only when MCP is connected; live steering is not enabled.

### Fixed
- **Kimi Code usage:** Token usage accumulates across steps and recognizes OpenAI-style counters. Runs without reported usage no longer show spurious zero totals.

## [2.2.0] - 2026-11-30

### Added
- **Codex Speed Tier (`--fast` / `--no-fast` / `--service-tier`)**:
  - Added per-run Codex speed tier selection (`fast`, `priority`, `flex`, `default`) across CLI (`--service-tier`, `--fast`, `--no-fast`), MCP (`external_swarm_spawn`, `external_swarm_followup`), Sidecar API (`POST /api/runs/spawn`, `POST /api/runs/:runId/followup`, `GET /api/capabilities`), and the Spawn Modal (`Speed Tier (Codex)` dropdown).
  - Parsed resolved `reasoningEffort` and `serviceTier` from Codex `app-server` responses/events, persisted `serviceTier` / `resolvedServiceTier` (inherited automatically on follow-ups), and surfaced `⚡ Fast` badges across Overview, Tree, and Detail views.
- **Antigravity Lifecycle Hooks (`hooks.json` & `hooks/swarm-hook.mjs`)**: Native `PreInvocation` and `Stop` plugin hooks with zero-HTTP local state checks, per-conversation watermarks, strict fail-open JSON output, and prompt-injection-safe templates to surface `Needs Input` alerts, newly completed runs, and active-run reminders automatically.
- **Live Mid-Run Steering / Interjection Channel (`--steer`, `external_swarm_steer`, Side-Pane `Live Steer`)**:
  - **Claude Live Stream Channel (`--input-format stream-json`)**: Keeps stdin open on supported Claude Code binaries and injects steering messages directly mid-turn with zero restart or context loss.
  - **Codex Live App-Server Channel (`codex app-server --stdio`)**: Drives Codex sessions over JSON-RPC 2.0 (`thread/start`, `thread/resume`, `turn/start`, `review/start`) with native `turn/steer` mid-turn interjection and `turn/interrupt` immediate step redirection, while seamlessly parsing all app-server events onto the live timeline.
  - **Cross-Process Steer Queue (`lib/store.mjs`)**: Atomic lock-protected `queueRunSteer`, `markRunSteerStatus`, and `waitForSteerDelivery` let Antigravity CLI (`delegate.mjs --steer <runId> [--interrupt]`), Claude/Codex MCP (`external_swarm_steer`), and the side-pane Detail View (`POST /api/runs/:runId/steer`) steer any active subagent live.
- **Automatic Codex Session Archiving (`autoArchiveSessions`, default `on`)**:
  - Completed Codex `app-server` sessions are automatically archived inline via `thread/archive` (with `codex archive <id>` CLI fallback on non-graceful exits) so subagent threads do not flood the Codex Desktop sidebar.
  - Follow-ups (`--resume` / `external_swarm_followup` / side-pane Follow-up) transparently detect archived Codex threads, call `thread/unarchive` (or `codex unarchive`), resume the conversation cleanly, and automatically re-archive on completion.
  - Added `--auto-archive <on|off>`, per-run `--archive` / `--no-archive`, retroactive cleanup `delegate.mjs --archive-finished` (strictly scoped to `originator === "external-swarm"` and finished runs; human Codex Desktop threads are never touched), `EXTERNAL_SWARM_AUTO_ARCHIVE`, and `autoArchiveSessions` across MCP and Sidecar APIs.
- **Interactive Coordination MCP Tools (10 tools total)**:
  - `external_swarm_wait` — event-driven (`fs.watch` + low-frequency fallback) wait for `"any"` or `"all"` async runs to finish or request input without tight polling loops.
  - `external_swarm_note` — append structured `info`, `warn`, or `milestone` progress updates to a run's live timeline.
  - `external_swarm_ask` — pause and request user/parent input with optional clickable choices (`Needs Input` status + interactive answer card in the side pane).
- **Git Worktree Parallel Write Isolation (`lib/worktree.mjs`)**:
  - Launch parallel write-mode subagents in isolated managed Git worktrees (`ext-swarm/<runId>` under `<swarmRoot>/worktrees/<runId>`, outside the repository working tree) via CLI `--worktree`, MCP `worktree: true`, or the Spawn Modal toggle.
  - Automatic managed worktree reuse on follow-ups, post-run `git status --porcelain=v1` changed-files inspection, and one-click / CLI cleanup (`--cleanup-worktree <runId> [--force]`).
- **New CLI Actions (`scripts/delegate.mjs`)**: Added `--worktree`, `--wait <runIds> [--wait-mode any|all]`, `--answer <runId> --text "<reply>"`, `--cleanup-worktree <runId> [--force]`, and `--export-md <runId>`.
- **Side-Pane Board Enhancements**:
  - **Needs Input Highlight & Inline Answer Box**: Amber `Needs Input` badges on Overview/Tree cards plus an inline Q&A reply card (`POST /api/runs/:runId/answer`) in Detail View.
  - **Compact / Detailed Timeline Toggle & Codex-Style Collapsible Command Rows**: Switch Detail View between concise high-signal milestones/messages/notes/questions and full granular tool output; shell commands (`CMD▶`, `CMD✓`, `CMD✕`) and tool rows (`TOOL`, `T-OK`, `T-ERR`, `FILE`, `MCP`, `M-OK`, `M-ERR`) now collapse by default into sleek single-line rows with unwrapped shell previews, exit-code/line-count badges, one-click expand/copy, and an `Expand tools` / `Collapse tools` toolbar toggle.
  - **Live Side-Pane UI Hot-Reload**: Sidecar watches static frontend assets (`index.html`, `styles.css`, `graph.js`, `app.js`), exposes `uiVersion` on `/api/runs` and `/api/capabilities`, and automatically reloads idle side-pane views while restoring the active tab and inspected run.
  - **Changed Files Disclosure & Worktree Actions**: Collapsible changed-files summary (`M`/`A`/`D`/`??`) and `Clean Worktree` action (`POST /api/runs/:runId/worktree/cleanup`).
  - **Export Tree Markdown**: One-click `Export MD` action (`GET /api/runs/:runId/export`) for sharing or archiving a full parent-child run report.
  - **Local Model Auto-Discovery (`lib/models.mjs`)**: Automatic discovery of locally configured Claude and Codex models (`~/.claude/settings.json`, `~/.codex/config.toml`) powering Spawn Modal autocomplete (`GET /api/capabilities`).
- **Open-Source Packaging & CI**: Added MIT `LICENSE`, `CHANGELOG.md`, and cross-platform GitHub Actions CI (`.github/workflows/ci.yml`) testing Windows, macOS, and Linux across Node.js 20 and 22.

### Changed
- **Default Runtime Profile (Claude 1M · Codex/GPT 666K · Full Access · Browser & Official Plugins)**:
  - **Context Windows**: Default Claude runs to **1M context** (auto-normalizing non-Haiku `--model` with `[1m]` + passing `--autocompact 1M`) and Codex/GPT runs to **666K context** (`-c model_context_window=666000 -c model_auto_compact_token_limit=580000`), configurable via `--claude-context`, `--codex-context`, `--codex-autocompact`, per-run `--context`, MCP `external_swarm_settings`, or the Spawn Modal.
  - **Full Access by Default**: Default spawned runs to full access (`Claude --permission-mode bypassPermissions`, `Codex -s danger-full-access -c approval_policy="never"`) with opt-out `--sandboxed` / `dangerFullAccess: false` and persistent `--full-access-default <on|off>`.
  - **Browser Control & Official Plugin Readiness**: Automatically enable Claude `--chrome`, auto-approve host MCP servers in Codex (`default_tools_approval_mode="auto"`), bridge `chrome-devtools` MCP into Codex when present in Claude/Antigravity config, and enable Codex official `plugins`, `browser_use`, `browser_use_external`, `browser_use_full_cdp_access`, and `computer_use` features.
- **Timeout Controls & Unlimited Runtime**: Raised default subprocess timeout to `3600s` (1 hour) and added persistent global auto-timeout toggles (`--auto-timeout on|off`, `--default-timeout`, `--config`, `external_swarm_settings`, side-pane **Auto-stop** switch) as well as per-run `--no-timeout` / `--disable-timeout <runId>` (**∞ No Limit**).
- **Stopped vs. Failed Status Separation**: Separated intentional/external stops (`killed`, `timeout`, `interrupted`) into a dedicated **Stopped** counter and filter distinct from genuine **Failed** runs.
- **Bundled Always-On Rules & Auto-Installer**: Bundled `rules/AGENTS.md` and `setup.mjs --install-clis` / `--install-claude` / `--install-codex` for one-step CLI bootstrapping and verification, now also installing and verifying `hooks.json` and `hooks/swarm-hook.mjs`.
- **Per-Conversation Isolation & Self-Service Cleanup**: Automatic `ANTIGRAVITY_CONVERSATION_ID` scoping (`This chat` / `All chats`), live active-run spinner banner in Detail View, and `--clear-finished` / `--prune` cleanup controls.

### Security
- **POSIX State Hardening & Symlink Protection (`lib/store.mjs`)**: Enforced `0o700` directory modes and `0o600` file modes on macOS and Linux for run store metadata and event logs, and rejected unsafe symlink targets inside `runsDir`/`swarmRoot` while preserving standard OS system symlinks.

### Fixed
- **Sidecar Connection Stability**: Replaced persistent `EventSource` usage in the side-pane client with conditional `/api/runs?sig=...` polling to prevent HTTP/1.1 6-socket exhaustion inside Antigravity webviews.

---

## [2.0.0]

### Added
- Initial cross-platform release of **External Swarm (`swarm-claude-codex`)** with zero external npm dependencies (pure Node.js >= 20 ESM) supporting Windows, macOS, and Linux.
- Unified CLI delegation wrapper (`scripts/delegate.mjs`) and runner (`lib/runner.mjs`) for local Claude Code (`claude`) and OpenAI Codex (`codex`) CLIs with streaming JSONL parsing (`lib/parsers.mjs`) and recursion depth guards.
- Bidirectional `claude <-> codex` stdio MCP bridge (`lib/mcp-server.mjs`) with parent-child lineage propagation (`EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `AGY_DELEGATION_DEPTH`).
- Atomic run store (`lib/store.mjs`) with process-tree termination and rolled-up cost/token accounting across multi-level run trees.
- Cross-platform installer and verifier (`scripts/setup.mjs`) registering the Antigravity plugin/sidecar, skills, `~/.claude.json`, and `~/.codex/config.toml`.
- Native Antigravity side-pane UI (`sidecars/board/`) featuring `Overview`, `Tree`, interactive SVG `Graph` with timeline replay, `Raw` JSON inspection, and `Detail` view with follow-ups and cascade kill controls.
- Bundled Antigravity skills (`skills/external-swarm` and `skills/delegate-claude-codex`) and multi-tier automated test suite (`tests/unit`, `tests/integration`, `tests/e2e`).
