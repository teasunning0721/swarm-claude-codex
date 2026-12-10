# Changelog

All notable changes to **External Swarm (`swarm-claude-codex`)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.6.0] - 2026-12-10

### Added
- **Silent Auto-Update Detection & One-Click Self-Updater (`lib/updater.mjs`, `lib/update-recovery.mjs`)**:
  - Added zero-rate-limit background and manual update checks via `raw.githubusercontent.com/<owner>/<repo>/<branch>/package.json` (with `If-None-Match` ETag + 6-hour atomic `<swarmRoot>/update-check.json` TTL cache) alongside `github.com/<owner>/<repo>/releases/latest` 302 tag redirects, strict SemVer & prerelease filtering (prereleases offered only when currently running a prerelease), and `diskVersion > runningVersion` `restart_pending` detection.
  - **Git Install Mode (`installMode: "git"`)**: Uses tracked upstream `@{u}` as the source of truth; background checks stay strictly read-only (never running `git fetch`) with non-interactive anti-popup env (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_ASKPASS=`, `SSH_ASKPASS=`, `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`, `windowsHide: true`); updates run `git fetch --tags` + `git merge --ff-only FETCH_HEAD` (never `git pull`) while safely blocking `DIRTY_WORKTREE`, `DIVERGED`, `NO_UPSTREAM`, `DETACHED_HEAD`, `NON_GITHUB`, `GIT_UNAVAILABLE` (never falling back to tarball overwrite), and `GIT_UNSAFE_DIR`.
  - **Copy Install Mode (`installMode: "copy"`)**: Resolves exact commit SHA (`targetSha`) via `info/refs?service=git-upload-pack` to eliminate TOCTOU, streams `codeload.github.com` tarballs with a 20 MB download cutoff and 50 MB `gunzip` limit, unpacks via a pure-Node safe USTAR/PAX/GNU-LongName parser (octal checksum verification, PAX `g` commit SHA validation, rejecting symlinks/hardlinks, base-256 sizes, path traversal, Windows reserved device names, and case-insensitive collisions), and executes a journaled transaction entirely under `<swarmRoot>/update/` (`staging-<id>`, `backup-<from>-<id>`, `journal.json`, mirror-deleting removed managed files, writing manifests last, keeping the latest backup, leaving zero `.tmp`/`.bak` inside the plugin directory) with automatic reverse rollback on failure, cross-volume `EXDEV` fallback, 180s stale cross-process `<swarmRoot>/update.lock`, and early boot crash recovery (`lib/update-recovery.mjs`).
  - **Hash-Protected Skills Sync & One-Time Update Receipt**: Compares `~/.gemini/config/skills/<name>` SHA-256 hashes against the previous plugin copy to update only unmodified skills while preserving user-edited skills (`skillsSkipped`, never touching `~/.gemini/config/config.json`), and writes a one-time `<swarmRoot>/update-result.json` receipt (`hostReloadRecommended` set when plugin manifests or skills change).
- **Same-Port Stable Hot-Swap Sidecar Launcher (`sidecars/board/main.mjs` → `sidecars/board/server.mjs`)**:
  - Refactored `sidecars/board/main.mjs` into a lightweight `node:net` TCP proxy launcher + early boot crash recovery bootstrapper (importing only `node:*` and `lib/update-recovery.mjs`, never spawning detached workers), and moved the full HTTP/SSE/watcher/runner service into `sidecars/board/server.mjs`.
  - On update, spawns a fresh worker on an ephemeral loopback port, atomically flips proxy routing while preserving the exact public port, auth token, and launcher PID, and sends `drain` to the old worker so active `ownedActiveRuns` finish naturally without interruption; falls back to the old worker if the new worker fails to boot, and exits cleanly on IPC `disconnect` to prevent Unix orphans.
- **Zero-Noise Side-Pane Update UI, Sidecar HTTP API & CLI**:
  - Added conditional `#btn-update` pill in `.header-controls` (`↑ vX.Y.Z Update` / `↻ Reload vX.Y.Z`) that stays completely hidden (`.hidden`) when up-to-date, offline, or disabled; added a compact **Plugin Updates** row (`Check updates`, version, install mode, status summary, inline update trigger) at the bottom of `#providers-modal`; added a 3-branch hot-reload state machine waiting for the new `bootId` + `GET /` `200` (with 15s fallback) followed by a one-time `✓ Updated to vX.Y.Z` toast receipt consumed via `POST /api/update/ack`.
  - Added Sidecar HTTP routes `GET /api/update`, `POST /api/update/check` (10s throttle), `POST /api/update/apply` (supporting `{ queueIfBusy?: true }` in non-launcher mode), and `POST /api/update/ack`; enriched `GET /api/capabilities` (`bootId`, `update`, `updateResult`, `uiVersion` with `PKG_VERSION` + `BOOT_ID`) and `GET /api/runs` / SSE (`update` summary included in `runsSignature`).
  - Added CLI commands `delegate.mjs --check-update [--json]` and `delegate.mjs --update [--json]`, plus environment overrides `EXTERNAL_SWARM_UPDATE_CHECK=0` (with automatic background-check suppression under `CI` / `NODE_TEST_CONTEXT`) and `EXTERNAL_SWARM_UPDATE_NO_RESTART=1`.
- **Updater Unit, Integration & UI Gate (`tests/unit/updater.test.mjs`)**:
  - Added comprehensive tests covering SemVer/prerelease logic, 5-place version consistency (`package.json`, `plugin.json`, `sidecars/board/package.json`, `lib/mcp-server.mjs`, `lib/runner.mjs`), bootstrap import purity & DAG acyclicity, 10-tool MCP freeze, adversarial tarballs, Git/Copy update lifecycles, crash recovery, same-port launcher hot-swap with live active runs, and dual-theme narrow-pane CDP UI verification; integrated into `npm test` and GitHub Actions CI.

### Changed
- **Single Version Source of Truth**: `sidecars/board/server.mjs` now resolves its running version from root `package.json` first (matching remote update checks) to eliminate stale-version update loops.
- **Test Sandbox Update Isolation**: `tests/e2e/helpers/env.mjs` (`isolateHostContextEnv`) strips `EXTERNAL_SWARM_UPDATE_*` and injects `EXTERNAL_SWARM_UPDATE_CHECK=0` and `EXTERNAL_SWARM_UPDATE_NO_RESTART=1` across test environments.

### Security
- **Strict Self-Update Attack-Surface Guardrails**:
  - Self-update capabilities are **never** exposed over MCP (`lib/mcp-server.mjs` remains strictly frozen at 10 tools).
  - `POST /api/update/apply` enforces Sidecar token auth (`401`), `Content-Type: application/json` (`415`), and non-`null` allowed `Origin` (`403`), and never reads download URLs from request bodies.
  - All outbound update HTTP fetches restrict hosts to `raw.githubusercontent.com`, `github.com`, and `codeload.github.com` with redirects disabled (or validated 302 on `/releases/latest`) to prevent SSRF; test base URL overrides (`EXTERNAL_SWARM_UPDATE_TEST_BASE_URL`) accept only `http://127.0.0.1:<port>` (explicitly rejecting `localhost` and non-loopback hosts).
  - Pure-Node tarball extraction enforces strict entry-type allowlisting, symlink/hardlink rejection, Windows reserved name & case-collision rejection, 20 MB streaming download cutoff, 50 MB gunzip limit, and PAX `g` commit SHA verification; `lib/update-recovery.mjs` imports `node:*` built-ins only.

## [2.5.0] - 2026-12-10

### Added
- **7th Provider: Grok CLI (`grok`) with Dual-Flavor Auto-Detection**:
  - Added `grok` (aliases `grok-cli`, `grok-build`, `grokbuild`, `xai`) across the full stack (`lib/providers.mjs`, `lib/paths.mjs`, `lib/models.mjs`, `lib/parsers.mjs`, `lib/runner.mjs`, `lib/host-mcp.mjs`, `lib/context-bridge.mjs`, `lib/mcp-server.mjs`, `scripts/delegate.mjs`, and `scripts/setup.mjs`), with `GROK_BIN`, `GROK_HOME`, `EXTERNAL_SWARM_GROK_FLAVOR`, and `setup.mjs --install-grok` / `--skip-grok`.
  - Added cached safe `--help` flavor auto-detection (`detectGrokFlavor` keyed by `(realpath, mtime, size)`, plus zero-spawn `getCachedGrokFlavor` exposed as read-only `flavor` on `GET /api/capabilities` and `external_swarm_settings`):
    - **Official `xai-org/grok-build` (`@xai-official/grok`)**: `--output-format streaming-json`, `GROK_DISABLE_AUTOUPDATER=1` (never passing `--no-auto-update`), `--prompt-file` `.txt` delivery, `-r` resume, efforts `low..max`, `--permission-mode dontAsk` tool-filtered readonly (`--tools read_file,grep,list_dir,web_fetch,web_search --allow "MCPTool(external_swarm*)"`) and non-`--always-approve` review, `<1s` fast-fail on device-code prompts (`accounts.x.ai/oauth2/device`, surfacing `category: "auth"` + `loginCommand: "grok login"` without leaking `user_code`), and `$GROK_HOME/config.toml` MCP registration (`tool_timeout_sec = 86400`, `startup_timeout_sec = 30`).
    - **Community `superagent-ai/grok-cli` (`grok-dev`)**: `--format json -d <cwd> --no-sandbox` with `GROK_TRUST_WORKSPACE=1`, `-s` resume, side-effect-free `GROK_MODEL` env pass-through (never passing `-m` to avoid mutating `user-settings.json`), prompt-file handoff >20KB or with injected host context, `exitCode === 0` error-event detection, and span-preserving `~/.grok/user-settings.json` MCP registration (`label: "External Swarm"`, preserving >53-bit integers and refusing malformed or duplicate-ID configs).
  - Added zero-spawn Grok local model discovery (`$GROK_HOME/config.toml` section-aware `[models].default` / `[model.<id>]`, `~/.grok/user-settings.json`, `<1MB` `models_cache.json`, and `GROK_MODEL`), `grok-jsonl` streaming parser (deduplicating `usage` vs. `end`/`result` token counts and emitting `tool_call_update` only on terminal states), and Host Context Bridge integration (`GROK.md`, global rule paths `$GROK_HOME/AGENTS.md` & `$GROK_HOME/GROK.md`, and `$GROK_HOME/sessions` privacy isolation).
  - Added Grok Cyan visual identity (`#0e7490` light / `#67e8f9` dark) and star-orbit SVG icon (`sw-ic-grok`) across Overview, the 7-pill `#provider-strip`, `#providers-modal` (with lightweight read-only `Flavor` and `GROK_HOME` hints), Tree, Graph, Detail, and Spawn Modal.
- **`Auto-stop` Full-Chain Dynamic Renewal & `timeoutSource` Tracking**:
  - Persisted `timeoutSource` (`"default"` | `"explicit"` | `"explicit-disabled"`, preserving historical v2.4 runs as `null`) in `meta.json` and `disableRunTimeout()` (`"explicit-disabled"`).
  - Upgraded subprocess timeout enforcement (`launchSubprocess` / `evaluateTimeout`) across all 7 CLIs so active default-timeout runs re-read `meta.json` and `settings.json` at deadline: extending global `defaultTimeoutSec` dynamically reschedules the remaining time and appends a `system/TIMEOUT` timeline event (`Auto-stop extended to <N>s`); disabling global `Auto-stop` continues indefinitely (`Auto-stop disabled globally; continuing without timeout`); genuine expiration emits an `error/TIMEOUT` event using the final effective timeout before terminating the process tree.
  - Added live effective timeout status (`∞ Unlimited (global OFF)` / `<duration> (extended)`) in Detail View and explicit timeout prefill (`explicit` / `explicit-disabled`) on one-click **Re-run**.
  - Extended `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC` to accept `"0"` and `"no"` alongside `"off"`/`"infinite"`/`"unlimited"`, and exposed `envLockedTimeoutSource` (`"EXTERNAL_SWARM_AUTO_TIMEOUT"` | `"EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC"` | `null`) in settings responses and UI lock tooltips.

### Changed
- **MCP Long Tool Timeout Defaults**: Fixed numeric TOML parsing in `lib/host-mcp.mjs`; Codex (`~/.codex/config.toml`) and official Grok (`$GROK_HOME/config.toml`) `[mcp_servers.external_swarm]` entries now default to `tool_timeout_sec = 86400` (preserving existing user values `>= 600`), and Codex per-run MCP injection uses `86400` for default-timeout runs while keeping `timeoutSec + 60` for explicit per-run timeouts.
- **Top-Bar `Clear` Contrast & Narrow-Pane 7-Provider Layout**: Refined `#btn-clear` dark/light contrast and disabled-state legibility, added clearer disabled styling for env-locked `Auto-stop` switches/selects, and verified strict zero horizontal overflow at `320px`/`360px` across all 7 provider pills.

### Fixed
- **Follow-Up Timeout Inheritance**: `followUpRun()` now inherits `noTimeout: true` only when `timeoutSource === "explicit-disabled"`, so runs originally started while global `Auto-stop` was OFF (`"default"`) properly pick up global timeout protection on subsequent follow-ups once `Auto-stop` is turned back ON.
- **Non-Retroactive Timeout Shortening / Re-Enable**: Shortening global `defaultTimeoutSec` (e.g., `2h` → `30m`) or switching global `Auto-stop` from `OFF -> ON` no longer risks retroactively killing already-running tasks.
- **Side-Pane `Auto-stop` Snap-Back Race**: Sequenced optimistic settings writes (`settingsClientSeq` / `latestTimeoutSeq` / `timeoutSettingsInFlight`) in `sidecars/board/app.js` so background polling never overwrites in-flight `Auto-stop` toggle or duration updates.
- **Windows Process-Tree Termination & Protocol Status Parity**: Hardened Windows `terminateChildTree` to invoke explicit `SystemRoot\System32\taskkill.exe` with `SIGKILL` fallback on spawn error or non-zero exit, aligned protocol-level `timeout`/`cancelled` handling across `minimax`, `dsh`, and `grok`, and included `grok` in the missing-terminal-result `exitCode === 0` failure guard.

### Security
- **Grok Prompt, Probe & MCP Isolation**: Host-context-injected prompts for both Grok flavors never pass via `argv` or persist to `<runDir>/prompt.*` (always written to private `0o600` temp files unlinked on exit); flavor detection runs in a sanitized, isolated temp home without `shell: true`; `buildMcpEnv()` narrows forwarded Grok variables to `GROK_BIN`, `GROK_HOME`, and `EXTERNAL_SWARM_GROK_FLAVOR`; device-code fast-fail suppresses auth codes and terminates in `<1s`; multi-target MCP operations lock sorted canonical paths via `withMcpFileLocks`.

## [2.4.0] - 2026-12-08

### Added
- **Default Invocation Profiles (`defaultModel`, `defaultEffort`, Codex `defaultServiceTier`)**:
  - Extended per-provider `agentOverrides` to 6 validated fields (`bin`, `homeDir`, `profile`, `defaultModel`, `defaultEffort`, `defaultServiceTier`), configurable in `#providers-modal` (with per-row summary capsules and a dedicated **Default Invocation** editor) or via CLI (`--set-agent-model`, `--set-agent-effort`, `--set-agent-fast codex=on|off`).
  - Added Codex-only Default Fast Mode (`defaultServiceTier: "fast"`): automatically applied only when the effective model is empty (CLI default) or equals `agentOverrides.codex.defaultModel` so explicit switches to another model never silently inherit Fast. Single-run opt-out via `--no-fast`, MCP/API `serviceTier: "default"`, or Spawn Modal **Standard** (`value="default"`) persists `"default"` on the run and is inherited across follow-ups.
  - Persisted `runMeta.defaultsApplied` (`{ model, effort, serviceTier }`) and added `defaultsSig[agent]` tracking in `#spawn-modal` preference memory so changing provider defaults automatically invalidates stale cached model/effort/tier selections (with dynamic `Provider default (⚡Fast)` labels and a **Reset defaults** action).
  - For DeepSeek Harness (`dsh`), configuring `defaultEffort` without `defaultModel` triggers Cordis `agent-default-model` resolution from the active profile or global `cordis.patch.yml` (falling back to `deepseek-official` / `deepseek-flash`).
- **Cross-Harness Host Context & Memory Bridge (`lib/context-bridge.mjs`)**:
  - Added a pure-function, zero-env-side-effect bridge (enabled by default: `hostContextEnabled: true`, 300ms fail-open budget) collecting 4 configurable sources: `workspaceInstructions` (allowlisted workspace rules bounded by Git root / `$HOME`, prioritizing files non-native to the target CLI), `hostMemory` (global rule paths only + compact project/session memory excerpts), `sessionHistory` (exact-ID transcript tail for Antigravity, Claude, and Codex on root runs only), and `siblingRuns` (same-conversation ancestors and finished sibling summaries without `finalOutput`).
  - Added global and per-run controls across UI (`#providers-modal` **Host Context & Memory** master switch + 4 source checkboxes, `#spawn-modal` toggle), CLI (`--host-context on|off`, `--host-context` / `--no-host-context`), environment (`EXTERNAL_SWARM_HOST_CONTEXT=0|1`), and MCP (`external_swarm_spawn.includeHostContext: false` one-way tightening).
  - Persisted atomic `0o600` redacted digests to `<runDir>/host-context.md` (≤ 24 KB, UTF-8 safe truncation) with metadata on `runMeta.hostContext` (never mutating `runMeta.prompt`), served read-only via token-authenticated `GET /api/runs/:runId/host-context` (`?format=raw` supported) and previewable from the Detail View `Context` badge.
- **Pixel-Art Reimu Hakurei Plugin & Side-Pane Icon (`assets/logo.png`)**:
  - Replaced the legacy SVG plugin icon with a `184×184` RGBA pixel-art Reimu Hakurei icon (`assets/logo.png`), served as binary `image/png` at `GET /logo.png` and `GET /favicon.ico` (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`) and rendered as a crisp `20×20` (`image-rendering: pixelated`) header emblem with narrow-pane ellipsis support.
- **Detail Timeline Coalescing & Default-Collapsed Chatter**:
  - Automatically coalesces adjacent streaming `THINK` and `MSG` (`assistant`) fragments into unified blocks instead of fragmented cards.
  - Collapses all `THINK` blocks and verbose/intermediate `MSG` narrative chatter into compact Codex-style single-line rows by default (preserving manual expand/collapse state across SSE updates), keeps final conclusions (`result` and terminal replies) expanded by default, and adds a compact `Expand all` / `Collapse all` timeline toolbar control.

### Changed
- **Cleaner Header Providers Button**: Removed the notification-style blue numeric badge (`#providers-count-badge`) from `#btn-providers`; active provider counts are communicated cleanly via `title` and `aria-label` (`AI Providers (N/6 active)`).
- **Isolated Live Health Probes**: `--doctor [agent] --live` and `POST /api/providers/:id/test` (`mode: "live"`) strip `defaultEffort` and `defaultServiceTier` and pass `includeHostContext: false` so minimal `"Reply OK"` probes avoid burning high-effort/Fast quota or injecting context.
- **Expanded Capabilities, CLI & MCP Reporting**: `delegate.mjs --agents`, `GET /api/capabilities`, and `external_swarm_settings` now expose `defaultModelSource`, `defaultEffort`, `defaultServiceTier`, `hostContextEnabled`, `hostContextSource`, and `hostContextSources`.
- **Downgrade Note (`v2.4.0` → `v2.3.0`)**: If you downgrade from `v2.4.0` back to `v2.3.0` and save settings in `v2.3.0`, `v2.3.0` does not recognize the new `v2.4.0` fields (`agentOverrides.*.defaultEffort`, `agentOverrides.*.defaultServiceTier`, `hostContextEnabled`, `hostContextSources`) and will drop them when rewriting `settings.json`.

### Security
- **Host Context Guardrails & Isolation**: Redacts API keys, tokens, JWTs, `Bearer` headers, URL credentials, secret assignments, and PEM/OpenSSH private keys (`redactSecrets`); wraps inline excerpts in `<host_context trust="reference-only">` with `<`/`>` escaping; never inlines global orchestrator rules (paths only); never guesses session transcripts by directory mtime (filters Codex synthetic `AGENTS.md` user turns); strips `hostMemory` and `sessionHistory` for nested runs (`depth > 0`); validates symlinks relative to trusted bases (preserving OS aliases like `/var -> /private/var`); routes context-injected prompts off `argv` for `agy`/`kimi` and keeps `minimax` review on the user channel.
- **Settings Write Boundaries**: MCP `external_swarm_settings` (`allowOverrides: false`) rejects modifying or resetting `agentOverrides`, `hostContextEnabled`, and `hostContextSources`; MCP `external_swarm_spawn.includeHostContext` permits one-way opt-out (`false`) only; HTTP `POST /api/settings` requires `Content-Type: application/json` (`415`) and a valid non-null allowed `Origin` (`403`) whenever `agentOverrides`, `hostContextEnabled`, or `hostContextSources` is written.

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
