# External Swarm — Claude Code & Codex Subagent Guide

When the **External Swarm** (`external-swarm`) plugin is enabled, use this guide whenever the user asks to call **Claude Code (`claude`)** or **OpenAI Codex (`codex`)**, requests a cross-model second opinion/code review, or wants Claude Code and Codex to collaborate as subagents in a unified task tree.

## 1. Preflight & Automatic Self-Installation (If Missing, Install Automatically)

Before delegating to `claude` or `codex` (or whenever `delegate.mjs` fails with `Unable to locate claude/codex executable`, or the user asks to set up External Swarm on a fresh machine):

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
```

Then auto-repair whatever is missing:
1. **Plugin, hooks, skills, or MCP bridge not registered (`ok: false`)**:
   ```bash
   node "$SETUP" --yes
   ```
2. **`claude` and/or `codex` CLI binary missing (`binaries.claude === null` or `binaries.codex === null`)**:
   - **Preferred one-command auto-install** (idempotent — skips any CLI already installed):
     ```bash
     node "$SETUP" --yes --install-clis
     # Or install individually: --install-claude / --install-codex
     ```
   - **Direct official platform installers** (if retrying with an alternate package manager):
     - **Claude Code (`claude`)**:
       - Windows (PowerShell): `irm https://claude.ai/install.ps1 | iex` (or `winget install Anthropic.ClaudeCode`)
       - macOS / Linux: `curl -fsSL https://claude.ai/install.sh | bash` (or macOS `brew install --cask claude-code`)
     - **OpenAI Codex (`codex`)**:
       - Cross-platform (Node.js >= 18): `npm install -g @openai/codex`
       - macOS (Homebrew): `brew install --cask codex`
       - Windows (PowerShell native): `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`
       - macOS / Linux (native): `curl -fsSL https://chatgpt.com/codex/install.sh | sh`
   - Re-verify after installation:
     ```bash
     node "$SETUP" --verify --json
     ```
3. **One-time authentication handoff**:
   - Install missing CLI binaries and register MCP configs automatically, but never fabricate credentials or bypass login prompts.
   - If a newly installed CLI reports missing authentication, ask the user to sign in once (`claude` for Claude Code or `codex login` for Codex, or configure `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`), then resume immediately once confirmed.

## 2. Standard Invocation Rules (`delegate.mjs`)

- **Always invoke through `delegate.mjs`**, never raw interactive `claude` or `codex` commands (raw commands can hang stdin, miss MCP injection, or bypass the External Swarm board).
- **Keep native subagents for ordinary Antigravity delegation**; use External Swarm specifically when invoking **Claude Code** or **Codex**.
- **Required flags**:
  - `--cwd "<workspace-path>"`: point to the target repository.
  - `--title "<concise task title>"`: label the run clearly on the External Swarm board and tree.
  - `--mode readonly` / `--mode write` / `--mode review`: External Swarm defaults to **Full Access** (`bypassPermissions` for Claude; `danger-full-access` + `approval_policy="never"` for Codex), **Claude 1M context** (`[1m]` + `--autocompact 1M`), **Codex/GPT 666K context** (`model_context_window=666000`, `model_auto_compact_token_limit=580000`), and **Browser Control + Official Plugins** (`--chrome`, `chrome-devtools` MCP, Codex `browser`/`chrome`/`computer-use`/`plugins` features with `default_tools_approval_mode="auto"`). Pass `--sandboxed` (`dangerFullAccess: false`) when a restricted sandboxed run is explicitly desired, or `--context <size>` to override context window.
  - `--json`: capture `runId`, `sessionId`, `text`, `worktree`, `changedFiles`, and `exitCode` cleanly.
- **Parallel write isolation (`--worktree`)**: Whenever launching parallel `--mode write` subagents in the same Git repository, pass `--worktree` (or `worktree: true` via MCP) so each subagent edits an isolated managed branch (`ext-swarm/<runId>`) outside the repo working tree. Clean up after review/merge with `--cleanup-worktree "<runId>"`.
- **Examples**:
  ```bash
  # Read-only analysis or second opinion
  node "$DELEGATE" claude --cwd "<repo>" --mode readonly --title "Claude architecture review" --json -- "Inspect module boundaries and list concrete risks."
  node "$DELEGATE" codex  --cwd "<repo>" --mode readonly --model gpt-6.2-sol --effort xhigh --fast --title "Codex architecture review" --json -- "Inspect module boundaries and list concrete risks."

  # Uncommitted or branch diff review
  node "$DELEGATE" codex  --cwd "<repo>" --mode review --uncommitted --title "Codex diff review" --json

  # Scoped edits (add --worktree when running parallel write-mode subagents in the same git repo)
  node "$DELEGATE" claude --cwd "<repo>" --mode write --worktree --title "Claude fix parser" --json -- "Fix the edge case and run unit tests."

  # Multi-turn follow-up on an existing session (automatically reuses an uncleaned managed worktree)
  node "$DELEGATE" claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Claude follow-up" --json -- "Verify edge case B."

  # Event-driven wait, live mid-run steering / interjection, interactive Q&A answer, worktree cleanup, and Markdown report export
  node "$DELEGATE" --wait "<runId1>,<runId2>" --wait-mode any --timeout 300 --json
  node "$DELEGATE" --steer "<runId>" --text "Adjust approach: also cover edge case C." --json
  node "$DELEGATE" --steer "<runId>" --interrupt --text "Stop current refactor and switch to approach B." --json
  node "$DELEGATE" --answer "<runId>" --text "Use option B" --json
  node "$DELEGATE" --cleanup-worktree "<runId>" --json
  node "$DELEGATE" --export-md "<runId>"
  ```
- **Event-driven waiting (no tight polling)**: When monitoring async runs, use `delegate.mjs --wait "<runIds>"` (CLI) or `external_swarm_wait` (MCP) instead of tight `--status` polling loops.
- **Long-running & nested timeouts (default 1 hour / unlimited mode)**:
  - Default auto-timeout is `3600s` (1 hour, overridable via `--timeout <sec>`, persisted settings, or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC`). Avoid artificially short timeouts for multi-step engineering, remote SSH, or full test suites.
  - **Disabling auto-timeout (unlimited runtime)**:
    - Globally: `node "$DELEGATE" --auto-timeout off --json` (re-enable with `--auto-timeout on --default-timeout 3600 --json`; inspect with `--config --json`).
    - Single run: pass `--no-timeout` (or `--timeout off`).
    - Active run: `node "$DELEGATE" --disable-timeout "<runId>" --json` (or click **∞ No Limit** in the side pane).
    - Inside Claude/Codex via MCP: `external_swarm_settings` (`{ autoTimeoutEnabled: false }` or `{ runId, disableRunTimeout: true }`) or `noTimeout: true` on spawn/followup.
  - For nested `Claude <-> Codex` chains, keep parent timeout longer than child timeouts (or disable auto-timeout), or launch async children (`wait: false`) and await them with `external_swarm_wait`.
- For very large prompts, pipe via stdin with `--prompt -`.

## 3. Bidirectional `claude <-> codex` Mutual Calls & Interactive Tools

Runs started via `delegate.mjs` automatically inject the `external_swarm` stdio MCP server and propagate `EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, and `AGY_DELEGATION_DEPTH` (default max depth `4`).

- Available MCP tools inside spawned `claude` / `codex` sessions (10 tools):
  - `external_swarm_spawn` (supports `wait`, `worktree: true`, `noTimeout`)
  - `external_swarm_followup` (auto-reuses managed worktree when still present)
  - `external_swarm_steer` (send a live mid-run steering / interjection message to an active `claude` or `codex` run without killing or restarting it; supports `mode: "steer" | "interrupt"`)
  - `external_swarm_wait` (event-driven wait on `runIds` with `mode: "any" | "all"` instead of polling)
  - `external_swarm_note` (post `info` / `warn` / `milestone` progress updates to the live timeline)
  - `external_swarm_ask` (ask user/parent a question with optional `choices[]`; flags run `Needs Input` and awaits reply)
  - `external_swarm_status`
  - `external_swarm_list`
  - `external_swarm_kill`
  - `external_swarm_settings`
- **Live mid-run steering ("插话 / 引导通道")**: Active Claude runs (`--input-format stream-json`) and active Codex runs (`codex app-server --stdio` with `turn/steer` & `turn/interrupt`) automatically expose a real-time steering channel. Whenever you need to guide, course-correct, or add instructions to a currently running subagent, use `delegate.mjs --steer "<runId>" --text "..."` (add `--interrupt` to interrupt the current step first) or MCP `external_swarm_steer` — no need to wait for completion or kill/restart the subagent.
- When instructing Claude Code or Codex to collaborate or run long subtasks, encourage them to emit milestone updates with `external_swarm_note`, request blocking user/parent decisions with `external_swarm_ask`, pass `worktree: true` for parallel write subtasks, and await async children with `external_swarm_wait`.

## 4. Lifecycle Hooks, Live Side-Pane Monitoring & Cleanup

- **Automatic lifecycle hooks (`hooks.json`)**: External Swarm registers `PreInvocation` and `Stop` Antigravity hooks (`hooks/swarm-hook.mjs`) that automatically surface safe, watermarked reminders when runs in the current chat enter `Needs Input`, newly finish, or remain active before stopping. Respond to `Needs Input` runs via `--answer "<runId>"` or guide the user to reply directly in the side pane.
- **Side-pane shortcut**: Whenever dispatching external CLI subagents while this plugin is enabled, include the one-click pill in your reply (at most once per response):
  ```markdown
  [External Swarm](sidecar://external-swarm/board/)
  ```
- **Per-conversation isolation**: Runs launched from Antigravity automatically inherit `ANTIGRAVITY_CONVERSATION_ID` and appear isolated under **This chat** in the side pane.
- **Automatic Codex session archiving**: Completed Codex runs are automatically archived (`thread/archive`) on completion by default (`autoArchiveSessions: true`) so subagent threads do not flood the Codex Desktop sidebar. Follow-ups (`--resume` / `external_swarm_followup`) seamlessly auto-unarchive, run the turn, and re-archive upon completion. Opt out per run with `--no-archive`, globally with `node "$DELEGATE" --auto-archive off --json`, or retroactively clean up leftover External Swarm Codex threads with `node "$DELEGATE" --archive-finished --json`.
- **Self-service cleanup**: After wrapping up a workflow or when old finished runs accumulate, clean up finished runs safely without affecting active runs (and remove any finished managed worktrees with `--cleanup-worktree`):
  ```bash
  node "$DELEGATE" --clear-finished --this-chat --json
  # Or retain the newest N finished runs / prune older than N hours:
  node "$DELEGATE" --clear-finished --keep-latest 5 --json
  node "$DELEGATE" --clear-finished --older-than-hours 24 --json
  ```
