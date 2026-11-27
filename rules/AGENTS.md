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
1. **Plugin, skills, or MCP bridge not registered (`ok: false`)**:
   ```bash
   node "$SETUP" --yes
   ```
2. **`claude` and/or `codex` CLI binary missing (`binaries.claude === null` or `binaries.codex === null`)**:
   - **Preferred one-command auto-install** (idempotent — skips any CLI already installed):
     ```bash
     node "$SETUP" --yes --install-clis
     # Or install individually: --install-claude / --install-codex
     ```
   - **Direct official platform installers** (if you need to install manually or retry with an alternate package manager):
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
   - You may install missing CLI binaries and register MCP configs automatically, but never fabricate credentials or bypass login prompts.
   - If a newly installed CLI reports missing authentication, clearly ask the user to sign in once (`claude` for Claude Code or `codex login` for Codex, or configure `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`), then resume the task immediately once they confirm.

## 2. Standard Invocation Rules (`delegate.mjs`)

- **Always invoke through `delegate.mjs`**, never raw interactive `claude` or `codex` commands (raw commands can hang stdin, miss MCP injection, or bypass the External Swarm board).
- **Keep native subagents for ordinary Antigravity delegation**; use External Swarm specifically when invoking **Claude Code** or **Codex**.
- **Required flags**:
  - `--cwd "<workspace-path>"`: point to the target repository.
  - `--title "<concise task title>"`: label the run clearly on the External Swarm board and tree.
  - `--mode readonly` (default) or `--mode review`: use read-only/review unless the user explicitly asks Claude or Codex to edit files (`--mode write`).
  - `--json`: capture `runId`, `sessionId`, `text`, and `exitCode` cleanly.
- **Examples**:
  ```bash
  # Read-only analysis or second opinion
  node "$DELEGATE" claude --cwd "<repo>" --mode readonly --title "Claude architecture review" --json -- "Inspect module boundaries and list concrete risks."
  node "$DELEGATE" codex  --cwd "<repo>" --mode readonly --effort high --title "Codex architecture review" --json -- "Inspect module boundaries and list concrete risks."

  # Uncommitted or branch diff review
  node "$DELEGATE" codex  --cwd "<repo>" --mode review --uncommitted --title "Codex diff review" --json

  # Scoped edits (only when explicitly requested)
  node "$DELEGATE" claude --cwd "<repo>" --mode write --title "Claude fix parser" --json -- "Fix the edge case and run unit tests."

  # Multi-turn follow-up on an existing session
  node "$DELEGATE" claude --cwd "<repo>" --resume "<sessionId>" --parent-run-id "<runId>" --mode readonly --title "Claude follow-up" --json -- "Verify edge case B."
  ```
- **Long-running & nested timeouts (default 1 hour / unlimited mode)**:
  - Default auto-timeout is `3600s` (1 hour, overridable via `--timeout <sec>`, persisted settings, or `EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC`). Avoid passing artificially short timeouts for multi-step engineering, remote SSH, or full test-suite tasks.
  - **Disabling auto-timeout (unlimited runtime)**: When the user asks to turn off auto-timeout or run indefinitely:
    - Globally (persistent across runs, also stops pending default-timeout timers on active runs):
      ```bash
      node "$DELEGATE" --auto-timeout off --json
      # Re-enable or change default duration (e.g. 1 hour = 3600s):
      node "$DELEGATE" --auto-timeout on --default-timeout 3600 --json
      # Inspect current timeout settings:
      node "$DELEGATE" --config --json
      ```
    - For a single run: pass `--no-timeout` (or `--timeout off`).
    - For an already-running subagent: `node "$DELEGATE" --disable-timeout "<runId>" --json` (or click **∞ No Limit** in the side pane).
    - Inside Claude/Codex via MCP: call `external_swarm_settings` (`{ autoTimeoutEnabled: false }` or `{ runId, disableRunTimeout: true }`) or pass `noTimeout: true` to `external_swarm_spawn` / `external_swarm_followup`.
  - When a parent run delegates to a child run (`Claude <-> Codex`), keep the parent timeout strictly longer than the child timeout (or disable auto-timeout), or launch long child tasks asynchronously (`wait: false`) and poll `external_swarm_status` instead of risking premature synchronous timeouts.
- For very large prompts, pipe via stdin with `--prompt -`.

## 3. Bidirectional `claude <-> codex` Mutual Calls

Runs started via `delegate.mjs` automatically inject the `external_swarm` stdio MCP server and propagate `EXTERNAL_SWARM_PARENT_RUN_ID`, `EXTERNAL_SWARM_ROOT_RUN_ID`, `EXTERNAL_SWARM_CONVERSATION_ID`, and `AGY_DELEGATION_DEPTH` (default max depth `4`).

- Available MCP tools inside spawned `claude` / `codex` sessions:
  - `external_swarm_spawn`
  - `external_swarm_followup`
  - `external_swarm_status`
  - `external_swarm_list`
  - `external_swarm_kill`
  - `external_swarm_settings`
- When you want Claude Code to delegate a subtask to Codex (or Codex to delegate to Claude Code) and show the full parent-child tree in the panel, instruct the spawned agent in its prompt to call `external_swarm_spawn` with the peer agent (`"codex"` or `"claude"`), a concise `title`, and the subtask prompt.

## 4. Live Side-Pane Monitoring, Isolation & Cleanup

- **Side-pane shortcut**: Whenever dispatching external CLI subagents while this plugin is enabled, include the one-click pill in your reply (at most once per response):
  ```markdown
  [External Swarm](sidecar://external-swarm/board/)
  ```
- **Per-conversation isolation**: Runs launched from Antigravity automatically inherit `ANTIGRAVITY_CONVERSATION_ID` and appear isolated under **This chat** in the side pane.
- **Self-service cleanup**: After wrapping up a workflow or when old finished runs accumulate, you may proactively clean up finished runs without affecting active runs:
  ```bash
  node "$DELEGATE" --clear-finished --this-chat --json
  # Or retain the newest N finished runs / prune older than N hours:
  node "$DELEGATE" --clear-finished --keep-latest 5 --json
  node "$DELEGATE" --clear-finished --older-than-hours 24 --json
  ```
