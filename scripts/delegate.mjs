#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { findProviderBin, getPluginRoot, getRunsDir, getSwarmRoot } from "../lib/paths.mjs";
import { applyUpdate, checkForUpdates } from "../lib/updater.mjs";
import { discoverProviderModels } from "../lib/models.mjs";
import { getCachedGrokFlavor, getProviderMcpStatus } from "../lib/host-mcp.mjs";
import { isSwarmError, listProviders, normalizeAgentId, PROVIDER_ORDER, SwarmError } from "../lib/providers.mjs";
import {
  VALID_EFFORTS,
  VALID_MODES,
  VALID_SERVICE_TIERS,
  archiveExternalSwarmCodexThreads,
  spawnRun,
  steerRun,
  testProvider,
} from "../lib/runner.mjs";
import {
  answerRunQuestion,
  buildTreeMarkdown,
  clearFinishedRunsDetailed,
  disableRunTimeout,
  findActiveRunsUsingWorktree,
  isPidAlive,
  isValidConversationId,
  isValidRunId,
  killRun,
  listRunsTree,
  markWorktreeCleaned,
  parseBooleanSettingToken,
  readRun,
  readRunEvents,
  readSettings,
  updateSettings,
  waitForRuns,
} from "../lib/store.mjs";
import { cleanupManagedWorktree } from "../lib/worktree.mjs";

const CLI_DISABLE_TIMEOUT_WORDS = new Set([
  "off",
  "none",
  "false",
  "disabled",
  "disable",
  "infinite",
  "infinity",
  "unlimited",
]);
const CLI_ENABLE_TIMEOUT_WORDS = new Set([
  "on",
  "true",
  "1",
  "yes",
  "enabled",
  "enable",
]);

const AGENT_OVERRIDE_FLAGS = new Map([
  ["--set-agent-bin", "bin"], ["--set-agent-home", "homeDir"],
  ["--set-agent-profile", "profile"], ["--set-agent-model", "defaultModel"],
  ["--set-agent-effort", "defaultEffort"], ["--set-agent-fast", "defaultServiceTier"],
]);

function requireAgent(raw) {
  const id = normalizeAgentId(raw);
  if (!id) throw new SwarmError("UNKNOWN_AGENT",
    "Unsupported agent " + JSON.stringify(raw) + ". Expected one of: " + PROVIDER_ORDER.join(", ") + ".");
  return id;
}

function printUsage() {
  const usage = [
    "Usage:",
    "  node delegate.mjs <claude|codex|agy|minimax|dsh|kimi|grok> [options] -- <prompt>",
    "  Grok aliases: grok-cli, grok-build, grokbuild, xai",
    "  node delegate.mjs --agents [--json]",
    "  node delegate.mjs --doctor [agent] [--live] [--json]",
    "  node delegate.mjs --check-update [--json]",
    "  node delegate.mjs --update [--json]",
    "  node delegate.mjs --list [--this-chat | --conversation-id <id>] [--json]",
    "  node delegate.mjs --status <runId> [--json]",
    "  node delegate.mjs --wait <runId[,runId2]> [--wait-mode any|all] [--timeout <sec>] [--json]",
    "  node delegate.mjs --answer <runId> --text <reply> [--question-id <id>] [--json]",
    "  node delegate.mjs --answer <runId> [--question-id <id>] [--json] -- <reply>",
    "  node delegate.mjs --steer <runId> --text <message> [--interrupt] [--json]",
    "  node delegate.mjs --steer <runId> [--interrupt] [--json] -- <message>",
    "  node delegate.mjs --cleanup-worktree <runId> [--force] [--json]",
    "  node delegate.mjs --export-md <runId> [--json]",
    "  node delegate.mjs --kill <runId> [--cascade] [--json]",
    "  node delegate.mjs --disable-timeout <runId> [--json]",
    "  node delegate.mjs --config [--auto-timeout <on|off>] [--default-timeout <sec>] [--auto-archive <on|off>] [--reset-config] [--json]",
    "  node delegate.mjs --archive-finished [--json]",
    "  node delegate.mjs --clear-finished [--this-chat | --conversation-id <id>] [--older-than-hours <n>] [--keep-latest <n>] [--run-id <id>...] [--json]",
    "",
    "Options:",
    "  --cwd <dir>               Target working directory (default: current directory)",
    "  --mode <mode>             readonly (default) | write | review",
    "  --model <model>           Optional model override",
    "  --effort <level>          Optional effort: low | medium | high | xhigh | max (provider-dependent)",
    "  --service-tier <tier>     Optional Codex speed tier: fast | priority | flex | default",
    "  --fast / --no-fast        Shortcut for --service-tier fast / default (Codex)",
    "  --host-context / --no-host-context  Enable or disable reference context for this run",
    "  --host-context <on|off>  Set the persistent host context default",
    "  --title <text>            Short task title displayed in External Swarm panel",
    "  --worktree                Isolate run in a managed git worktree branch (parallel-safe writes)",
    "  --resume <id>             Resume an existing session/thread ID",
    "  --parent-run-id <id>      Parent runId for task-tree lineage",
    "  --conversation-id <id>    Host conversation ID (auto-detected from ANTIGRAVITY_CONVERSATION_ID)",
    "  --this-chat               Scope --list / --clear-finished to current host conversation",
    "  --caller <name>           Caller label (provider ID, antigravity, cli, mcp, or panel)",
    "  --base <branch>           Base branch/ref for review mode",
    "  --uncommitted             Review uncommitted changes (review mode)",
    "  --timeout <sec|off>       Timeout in seconds (default: 3600, or 'off'/'infinite' for no timeout)",
    "  --no-timeout              Disable automatic timeout for this run (unlimited runtime)",
    "  --config, --settings      Show or update persistent External Swarm runtime & timeout settings",
    "  --auto-timeout <on|off>   Persistently enable or disable global auto-timeout (off = unlimited)",
    "  --default-timeout <sec>   Persistently set default auto-timeout duration in seconds (default: 3600)",
    "  --claude-context <size>   Persistently set default Claude context window (default: 1m; e.g. 1m, 200k, default)",
    "  --codex-context <tokens>  Persistently set default Codex/GPT context window (default: 666000 / 666k)",
    "  --codex-autocompact <n>   Persistently set default Codex auto-compact token limit (default: 580000 / 580k)",
    "  --full-access-default <on|off> Persistently set default full-access execution (default: on)",
    "  --claude-chrome <on|off>  Persistently enable/disable Claude --chrome browser control (default: on)",
    "  --official-plugins <on|off> Persistently enable/disable browser & official plugin bridging (default: on)",
    "  --auto-archive <on|off>   Persistently enable/disable auto-archiving completed Codex sessions (default: on)",
    "  --reset-config            Reset persistent settings back to built-in defaults",
    "  --enable-agent <id>       Enable a provider (repeatable; aliases accepted)",
    "  --disable-agent <id>      Disable a provider (repeatable; aliases accepted)",
    "  --set-agent-bin <id>=<path>      Override binary; empty value clears",
    "  --set-agent-home <id>=<path>     Override data directory; empty value clears",
    "  --set-agent-profile <id>=<name>  Override profile; empty value clears",
    "  --set-agent-model <id>=<model>   Override default model; empty value clears",
    "  --set-agent-effort <id>=<effort> Override default reasoning effort; empty value clears",
    "  --set-agent-fast codex=<on|off>   Set or clear Codex default Fast mode",
    "  --disable-timeout <runId> Disable auto-timeout for an active running subagent",
    "  --prompt <text>           Prompt text (use '-' to read from stdin)",
    "  --context <size>          Per-run context window override (Claude: 1m/200k/default; Codex: 666k/666000/default)",
    "  --full-access, --danger-full-access Force unsandboxed full access (default: on via settings)",
    "  --sandboxed, --no-full-access       Opt into sandboxed/restricted execution for this run",
    "  --chrome / --no-chrome              Enable or disable Claude in Chrome integration for this run",
    "  --no-official-plugins               Disable automatic browser/official plugin bridging for this run",
    "  --archive / --no-archive            Enable or disable auto-archiving this Codex session on completion",
    "  --archive-finished                  Archive any leftover completed External Swarm Codex threads in Codex Desktop",
    "  --list                    List runs in parent-child tree order",
    "  --status <runId>          Show run status and recent events",
    "  --wait <runId[,runId2]>   Wait (event-driven) for one or more runs to finish or request input",
    "  --wait-mode <any|all>     With --wait, resolve on first match ('any', default) or all runs ('all')",
    "  --answer <runId>          Answer a pending question on a run that needs input",
    "  --steer <runId>           Send a live mid-run steering / interjection message to an active run",
    "  --interrupt               With --steer, interrupt the active turn/step before applying steering",
    "  --text <reply>            With --answer or --steer, message text (or pass after `--`; use '-' for stdin)",
    "  --question-id <id>        With --answer, optional target pending questionId",
    "  --cleanup-worktree <id>   Remove a run's managed git worktree and branch",
    "  --force                   With --cleanup-worktree, force removal even with uncommitted changes",
    "  --export-md <runId>       Export the run and its descendant tree as a Markdown report",
    "  --kill <runId>            Terminate a running subagent",
    "  --cascade                 With --kill, also terminate child runs",
    "  --clear-finished, --prune Clean up finished/failed/killed/timeout runs (never touches active runs)",
    "  --older-than-hours <n>    With --clear-finished, only remove runs older than N hours",
    "  --keep-latest <n>         With --clear-finished, keep the newest N finished runs",
    "  --run-id <id>             With --clear-finished, target specific finished runId (repeatable)",
    "  --json                    Emit structured JSON result to stdout",
    "  -h, --help                Show this help message",
  ];
  return writeErr(usage.join("\n"));
}

function writeStreamFull(stream, text) {
  const payload = String(text ?? "");
  if (!payload || !stream || stream.destroyed || stream.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("error", done);
      stream.removeListener("close", done);
      resolve();
    };
    const timer = setTimeout(done, 15000);
    if (typeof timer.unref === "function") timer.unref();
    stream.once("error", done);
    stream.once("close", done);
    try {
      stream.write(payload, done);
    } catch {
      done();
    }
  });
}

function writeOut(text) {
  const str = String(text ?? "");
  return writeStreamFull(process.stdout, str.endsWith("\n") ? str : `${str}\n`);
}

function writeErr(text) {
  const str = String(text ?? "");
  return writeStreamFull(process.stderr, str.endsWith("\n") ? str : `${str}\n`);
}

async function readStdinText() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCliArgs(argv) {
  const opts = {
    action: "run",
    agent: "",
    cwd: process.cwd(),
    mode: "readonly",
    modeExplicit: false,
    model: "",
    effort: "",
    serviceTier: "",
    title: "",
    resume: "",
    parentRunId: "",
    conversationId: "",
    thisChat: false,
    caller: "",
    base: "",
    uncommitted: false,
    timeoutSec: null,
    noTimeout: false,
    configAutoTimeout: undefined,
    configDefaultTimeoutSec: undefined,
    configClaudeContextWindow: undefined,
    configCodexContextWindow: undefined,
    configCodexAutoCompactTokens: undefined,
    configDefaultFullAccess: undefined,
    configClaudeChromeEnabled: undefined,
    configEnableOfficialPlugins: undefined,
    configAutoArchiveSessions: undefined,
    configHostContextEnabled: undefined,
    configReset: false,
    showAgents: false,
    doctorLive: false,
    enabledAgents: {},
    agentOverrides: {},
    disableTimeoutRunId: "",
    prompt: "",
    promptFromStdin: false,
    dangerFullAccess: undefined,
    contextWindow: undefined,
    autoCompactTokens: undefined,
    enableChrome: undefined,
    enableOfficialPlugins: undefined,
    autoArchiveSessions: undefined,
    worktree: false,
    json: false,
    statusRunId: "",
    killRunId: "",
    cascade: false,
    waitRunIds: [],
    waitMode: "any",
    answerRunId: "",
    answerText: "",
    answerFromStdin: false,
    questionId: "",
    steerRunId: "",
    steerInterrupt: false,
    cleanupWorktreeRunId: "",
    force: false,
    exportMdRunId: "",
    olderThanHours: null,
    keepLatest: null,
    targetRunIds: [],
  };

  const positionals = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      opts.action = "help";
      return opts;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--danger-full-access" || arg === "--full-access") {
      opts.dangerFullAccess = true;
      continue;
    }
    if (arg === "--sandboxed" || arg === "--no-full-access") {
      opts.dangerFullAccess = false;
      continue;
    }
    if (arg === "--chrome") {
      opts.enableChrome = true;
      continue;
    }
    if (arg === "--no-chrome") {
      opts.enableChrome = false;
      continue;
    }
    if (arg === "--no-official-plugins") {
      opts.enableOfficialPlugins = false;
      continue;
    }
    if (arg === "--archive") {
      opts.autoArchiveSessions = true;
      continue;
    }
    if (arg === "--no-archive") {
      opts.autoArchiveSessions = false;
      continue;
    }
    if (arg === "--fast") {
      opts.serviceTier = "fast";
      continue;
    }
    if (arg === "--no-fast") {
      opts.serviceTier = "default";
      continue;
    }
    if (arg === "--host-context" || arg === "--no-host-context") {
      const token = argv[i + 1]?.trim().toLowerCase() ?? "";
      if (arg === "--host-context" && /^(?:on|off|true|false|1|0|yes|no|enabled|disabled)$/.test(token)) {
        opts.configHostContextEnabled = parseBooleanSettingToken(token);
        opts.action = "config";
        i += 1;
      } else {
        opts.includeHostContext = arg === "--host-context";
      }
      continue;
    }
    if (arg === "--archive-finished") {
      opts.action = "archive-finished";
      continue;
    }
    if (arg === "--worktree") {
      opts.worktree = true;
      continue;
    }
    if (arg === "--force") {
      opts.force = true;
      continue;
    }
    if (arg === "--interrupt") {
      opts.steerInterrupt = true;
      continue;
    }
    if (arg === "--uncommitted") {
      opts.uncommitted = true;
      continue;
    }
    if (arg === "--list") {
      opts.action = "list";
      continue;
    }
    if (arg === "--clear-finished" || arg === "--prune") {
      opts.action = "clear";
      continue;
    }
    if (arg === "--this-chat") {
      opts.thisChat = true;
      continue;
    }
    if (arg === "--cascade") {
      opts.cascade = true;
      continue;
    }
    if (arg === "--no-timeout") {
      opts.noTimeout = true;
      continue;
    }
    if (arg === "--agents") {
      opts.showAgents = true;
      opts.action = "config";
      continue;
    }
    if (arg === "--doctor") {
      opts.action = "doctor";
      continue;
    }
    if (arg === "--check-update" || arg === "--update") {
      opts.action = arg.slice(2);
      continue;
    }
    if (arg === "--live") {
      opts.doctorLive = true;
      continue;
    }
    if (arg === "--config" || arg === "--settings") {
      opts.action = "config";
      continue;
    }
    if (arg === "--reset-config") {
      opts.action = "config";
      opts.configReset = true;
      continue;
    }

    if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for option: ${arg}`);
      }
      i += 1;
      switch (arg) {
        case "--enable-agent":
        case "--disable-agent":
          opts.enabledAgents[requireAgent(value)] = arg === "--enable-agent";
          opts.action = "config";
          break;
        case "--set-agent-bin":
        case "--set-agent-home":
        case "--set-agent-profile":
        case "--set-agent-model":
        case "--set-agent-effort":
        case "--set-agent-fast": {
          const eq = value.indexOf("=");
          if (eq < 1) throw new SwarmError("INVALID_OVERRIDE", "Expected " + arg + " <id>=<value>.");
          const id = requireAgent(value.slice(0, eq));
          let overrideValue = value.slice(eq + 1);
          if (arg === "--set-agent-fast") {
            const token = overrideValue.trim().toLowerCase();
            if (token && !/^(?:on|off|true|false|1|0)$/.test(token)) {
              throw new SwarmError("INVALID_OVERRIDE", "--set-agent-fast expects on, off, true, false, 1, 0, or an empty value.", { agent: id });
            }
            overrideValue = parseBooleanSettingToken(token) === true ? "fast" : "";
          }
          (opts.agentOverrides[id] ??= {})[AGENT_OVERRIDE_FLAGS.get(arg)] = overrideValue;
          opts.action = "config";
          break;
        }
        case "--cwd":
          opts.cwd = value;
          break;
        case "--mode":
          opts.mode = value;
          opts.modeExplicit = true;
          break;
        case "--model":
          opts.model = value;
          break;
        case "--effort":
          opts.effort = value;
          break;
        case "--service-tier":
          if (!VALID_SERVICE_TIERS.has(String(value || "").trim().toLowerCase())) {
            throw new Error(
              `Invalid --service-tier value: ${value} (expected fast, priority, flex, or default)`,
            );
          }
          opts.serviceTier = String(value).trim().toLowerCase();
          break;
        case "--title":
          opts.title = value;
          break;
        case "--resume":
          opts.resume = value;
          break;
        case "--parent-run-id":
          opts.parentRunId = value;
          break;
        case "--conversation-id":
          if (!isValidConversationId(value)) {
            throw new Error(`Invalid --conversation-id value: ${value}`);
          }
          opts.conversationId = value.trim();
          break;
        case "--older-than-hours": {
          const trimmed = String(value).trim();
          const parsed = Number(trimmed);
          if (!trimmed || !Number.isFinite(parsed) || parsed < 0) {
            throw new Error(`Invalid --older-than-hours value: ${value}`);
          }
          opts.olderThanHours = parsed;
          break;
        }
        case "--keep-latest": {
          const trimmed = String(value).trim();
          if (!/^\d+$/.test(trimmed)) {
            throw new Error(`Invalid --keep-latest value: ${value}`);
          }
          const parsed = Number.parseInt(trimmed, 10);
          if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new Error(`Invalid --keep-latest value: ${value}`);
          }
          opts.keepLatest = parsed;
          break;
        }
        case "--run-id": {
          const trimmed = String(value || "").trim();
          if (!isValidRunId(trimmed)) {
            throw new Error(`Invalid --run-id value: ${value}`);
          }
          opts.targetRunIds.push(trimmed);
          break;
        }
        case "--caller":
          opts.caller = value;
          break;
        case "--base":
          opts.base = value;
          break;
        case "--timeout": {
          const lower = String(value).trim().toLowerCase();
          if (CLI_DISABLE_TIMEOUT_WORDS.has(lower)) {
            opts.noTimeout = true;
            opts.timeoutSec = null;
          } else {
            const parsed = Number.parseFloat(value);
            if (!Number.isFinite(parsed) || parsed <= 0) {
              throw new Error(
                `Invalid --timeout value: ${value} (use a positive number of seconds, or --no-timeout / --timeout off to disable)`,
              );
            }
            opts.timeoutSec = parsed;
          }
          break;
        }
        case "--auto-timeout": {
          const lower = String(value).trim().toLowerCase();
          if (lower === "0" || CLI_DISABLE_TIMEOUT_WORDS.has(lower)) {
            opts.configAutoTimeout = false;
          } else if (CLI_ENABLE_TIMEOUT_WORDS.has(lower)) {
            opts.configAutoTimeout = true;
          } else {
            throw new Error(`Invalid --auto-timeout value: ${value} (expected on or off)`);
          }
          opts.action = "config";
          break;
        }
        case "--default-timeout": {
          const parsed = Number.parseFloat(value);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error(`Invalid --default-timeout value: ${value}`);
          }
          opts.configDefaultTimeoutSec = parsed;
          opts.action = "config";
          break;
        }
        case "--claude-context":
          opts.configClaudeContextWindow = value;
          opts.action = "config";
          break;
        case "--codex-context":
          opts.configCodexContextWindow = value;
          opts.action = "config";
          break;
        case "--codex-autocompact":
          opts.configCodexAutoCompactTokens = value;
          opts.action = "config";
          break;
        case "--full-access-default": {
          const parsed = parseBooleanSettingToken(value);
          if (parsed === null) {
            throw new Error(`Invalid --full-access-default value: ${value} (expected on or off)`);
          }
          opts.configDefaultFullAccess = parsed;
          opts.action = "config";
          break;
        }
        case "--claude-chrome": {
          const parsed = parseBooleanSettingToken(value);
          if (parsed === null) {
            throw new Error(`Invalid --claude-chrome value: ${value} (expected on or off)`);
          }
          opts.configClaudeChromeEnabled = parsed;
          opts.action = "config";
          break;
        }
        case "--official-plugins": {
          const parsed = parseBooleanSettingToken(value);
          if (parsed === null) {
            throw new Error(`Invalid --official-plugins value: ${value} (expected on or off)`);
          }
          opts.configEnableOfficialPlugins = parsed;
          opts.action = "config";
          break;
        }
        case "--auto-archive": {
          const parsed = parseBooleanSettingToken(value);
          if (parsed === null) {
            throw new Error(`Invalid --auto-archive value: ${value} (expected on or off)`);
          }
          opts.configAutoArchiveSessions = parsed;
          opts.action = "config";
          break;
        }
        case "--context":
          opts.contextWindow = value;
          break;
        case "--autocompact":
          opts.autoCompactTokens = value;
          break;
        case "--disable-timeout":
          opts.action = "disable-timeout";
          opts.disableTimeoutRunId = value;
          break;
        case "--prompt":
          if (value === "-") {
            opts.promptFromStdin = true;
          } else {
            opts.prompt = value;
          }
          break;
        case "--status":
          opts.action = "status";
          opts.statusRunId = value;
          break;
        case "--kill":
          opts.action = "kill";
          opts.killRunId = value;
          break;
        case "--wait": {
          opts.action = "wait";
          for (const part of String(value).split(",")) {
            const trimmed = part.trim();
            if (trimmed) opts.waitRunIds.push(trimmed);
          }
          break;
        }
        case "--wait-mode": {
          const modeVal = String(value).trim().toLowerCase();
          if (modeVal !== "any" && modeVal !== "all") {
            throw new Error(`Invalid --wait-mode value: ${value} (expected any or all)`);
          }
          opts.waitMode = modeVal;
          break;
        }
        case "--answer":
          opts.action = "answer";
          opts.answerRunId = value.trim();
          break;
        case "--steer":
          opts.action = "steer";
          opts.steerRunId = value.trim();
          break;
        case "--text":
          if (value === "-") {
            opts.answerFromStdin = true;
          } else {
            opts.answerText = value;
          }
          break;
        case "--question-id":
          opts.questionId = value.trim();
          break;
        case "--cleanup-worktree":
          opts.action = "cleanup-worktree";
          opts.cleanupWorktreeRunId = value.trim();
          break;
        case "--export-md":
          opts.action = "export-md";
          opts.exportMdRunId = value.trim();
          break;
        default:
          throw new Error(`Unknown option: ${arg}`);
      }
      continue;
    }
    positionals.push(arg);
  }

  if (opts.action === "doctor") {
    if (positionals.length > 1) throw new Error("--doctor accepts at most one agent.");
    opts.agent = positionals.length ? requireAgent(positionals[0]) : "";
    return opts;
  }
  if (opts.doctorLive) throw new Error("--live requires --doctor.");

  if (opts.action === "answer" || opts.action === "steer") {
    if (!opts.answerText && !opts.answerFromStdin && positionals.length > 0) {
      opts.answerText = positionals.join(" ").trim();
    }
    return opts;
  }

  if (opts.action !== "run") {
    return opts;
  }

  if (positionals.length === 0) {
    throw new SwarmError("UNKNOWN_AGENT", "Missing target agent. Expected one of: " + PROVIDER_ORDER.join(", ") + ".");
  }
  opts.agent = requireAgent(positionals[0]);
  if (!opts.modeExplicit && (opts.uncommitted || opts.base)) {
    opts.mode = "review";
  }
  opts.mode = String(opts.mode).trim().toLowerCase();
  if (!VALID_MODES.has(opts.mode)) {
    throw new SwarmError("MODE_UNSUPPORTED", `Invalid --mode "${opts.mode}". Expected readonly, write, or review.`, { agent: opts.agent });
  }
  if (opts.base && opts.uncommitted) {
    throw new Error("Cannot specify both --base and --uncommitted in review mode.");
  }
  opts.effort = String(opts.effort || "").trim().toLowerCase();
  if (opts.effort && !VALID_EFFORTS.has(opts.effort)) {
    throw new SwarmError("MODE_UNSUPPORTED", `Invalid --effort "${opts.effort}". Expected low, medium, high, xhigh, or max.`, { agent: opts.agent });
  }

  if (!opts.prompt && !opts.promptFromStdin && positionals.length > 1) {
    opts.prompt = positionals.slice(1).join(" ").trim();
  }

  opts.cwd = path.resolve(opts.cwd);
  if (!fs.existsSync(opts.cwd) || !fs.statSync(opts.cwd).isDirectory()) {
    throw new Error(`Target --cwd directory does not exist: ${opts.cwd}`);
  }

  if (!opts.prompt && !opts.promptFromStdin && opts.mode !== "review" && !opts.resume) {
    throw new Error("Prompt is required (pass via `-- \"...\"` or `--prompt \"...\"`).");
  }

  return opts;
}

function formatTreeNodes(nodes, indent = 0, out = []) {
  const prefix = indent > 0 ? `${"  ".repeat(indent)}└─ ` : "";
  for (const node of nodes) {
    const r = node.run;
    out.push(
      `${prefix}${r.runId} [${r.agent}:${r.status}] depth=${r.depth ?? 0} ${r.title}`,
    );
    if (Array.isArray(node.children) && node.children.length > 0) {
      formatTreeNodes(node.children, indent + 1, out);
    }
  }
  return out;
}

async function printAgents(settings, json) {
  const opts = { overrides: settings.agentOverrides };
  const discovered = discoverProviderModels(opts);
  const agents = listProviders().map((provider) => {
    const { id, label, experimental, readonlyEnforcement } = provider;
    const { available, bin, source } = findProviderBin(id, opts);
    const override = settings.agentOverrides[id] ?? null;
    const defaultModel = discovered.defaults[id] ?? null;
    return {
      id, label, enabled: settings.enabledAgents[id], enabledSource: settings.enabledAgentsSource[id],
      available, bin, binSource: source, experimental, readonlyEnforcement,
      override, defaultModel, defaultModelSource: override?.defaultModel ? "override" : defaultModel ? "cli" : null,
      defaultEffort: override?.defaultEffort ?? null, defaultServiceTier: override?.defaultServiceTier ?? null,
      models: discovered[id], mcp: getProviderMcpStatus(id, opts),
      ...(id === "grok" ? { flavor: available ? getCachedGrokFlavor(bin, opts) : null } : {}),
    };
  });
  if (json) return writeOut(JSON.stringify({ ok: true, agents }, null, 2));
  const rows = [["Agent", "Enabled", "Installed", "MCP", "Default model", "Source", "Default effort", "Default tier", "Binary"],
    ...agents.map((a) => [a.id, a.enabled ? "yes" : "no", a.available ? "yes" : "no",
      a.mcp.stale ? "stale" : a.mcp.registered ? "registered" : "not registered",
      a.defaultModel ?? "-", a.defaultModelSource ?? "-", a.defaultEffort ?? "-", a.defaultServiceTier ?? "-", a.bin || "-"])];
  const widths = rows[0].map((_, index) => Math.max(...rows.map((row) => row[index].length)));
  return writeOut(rows.map((row) => row.map((cell, i) => i === row.length - 1 ? cell : cell.padEnd(widths[i])).join("  ")).join("\n"));
}

async function runDoctor(opts) {
  const settings = readSettings();
  const mode = opts.doctorLive ? "live" : "version";
  const agents = opts.agent ? [opts.agent] : PROVIDER_ORDER.filter((id) => settings.enabledAgents[id]);
  const results = [];
  for (const id of agents) {
    const res = await testProvider(id, { mode, agentOverrides: settings.agentOverrides });
    results.push({
      ...res, enabled: Boolean(settings.enabledAgents[id]),
      mcp: getProviderMcpStatus(id, { overrides: settings.agentOverrides }),
    });
  }
  const ok = results.every((result) => result.ok);
  if (opts.json) {
    await writeOut(JSON.stringify({ ok, mode, results }, null, 2));
  } else {
    const rows = [
      ["Agent", "Status", "Version/Model", "Latency", "MCP", "Notes/Fix"],
      ...results.map(({ agent, ok, version, model, elapsedMs, mcp, diagnosis, enabled, output }) => [
        agent, ok ? "OK" : "Failed", version || model || "-", elapsedMs + " ms",
        mcp.stale ? "stale" : mcp.registered ? "registered" : "not registered",
        [!enabled ? "Disabled" : "", diagnosis?.fix || output].filter(Boolean).join("; ") || "-",
      ]),
    ];
    const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
    await writeOut(rows.map((row) => row.map((cell, column) =>
      column === row.length - 1 ? cell : cell.padEnd(widths[column])).join("  ")).join("\n"));
  }
  process.exitCode = ok ? 0 : 1;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.action === "help") {
    await printUsage();
    process.exit(0);
  }

  if (opts.action === "doctor") return runDoctor(opts);
  if (opts.action === "check-update" || opts.action === "update") {
    const options = { pluginRoot: getPluginRoot(), swarmRoot: getSwarmRoot(), env: process.env };
    if (opts.action === "check-update") {
      const result = await checkForUpdates({ ...options, force: true });
      await writeOut(opts.json ? JSON.stringify({ ok: result.status !== "error", ...result }, null, 2)
        : ["Update check: " + result.status, result.latestVersion, result.blockedReason, result.diagnostic].filter(Boolean).join(" — "));
      process.exitCode = result.status === "error" ? 1 : 0;
    } else {
      const result = await applyUpdate(options);
      await writeOut(opts.json ? JSON.stringify({ ok: true, ...result }, null, 2)
        : "Updated " + result.previousVersion + " -> " + result.newVersion + " (" + result.installMode + "). Restart the sidecar.");
    }
    return;
  }

  if (opts.action === "config") {
    const hasActivation = Object.keys(opts.enabledAgents).length > 0;
    const hasOverrides = Object.keys(opts.agentOverrides).length > 0;
    const hasUpdate = hasActivation || hasOverrides ||
      opts.configAutoTimeout !== undefined ||
      opts.configDefaultTimeoutSec !== undefined ||
      opts.configClaudeContextWindow !== undefined ||
      opts.configCodexContextWindow !== undefined ||
      opts.configCodexAutoCompactTokens !== undefined ||
      opts.configDefaultFullAccess !== undefined ||
      opts.configClaudeChromeEnabled !== undefined ||
      opts.configEnableOfficialPlugins !== undefined ||
      opts.configAutoArchiveSessions !== undefined ||
      opts.configHostContextEnabled !== undefined ||
      opts.configReset;
    const settings = hasUpdate
      ? updateSettings({
          autoTimeoutEnabled: opts.configAutoTimeout,
          defaultTimeoutSec: opts.configDefaultTimeoutSec,
          claudeContextWindow: opts.configClaudeContextWindow,
          codexContextWindow: opts.configCodexContextWindow,
          codexAutoCompactTokens: opts.configCodexAutoCompactTokens,
          defaultFullAccess: opts.configDefaultFullAccess,
          claudeChromeEnabled: opts.configClaudeChromeEnabled,
          enableOfficialPlugins: opts.configEnableOfficialPlugins,
          autoArchiveSessions: opts.configAutoArchiveSessions,
          hostContextEnabled: opts.configHostContextEnabled,
          reset: opts.configReset,
          ...(hasActivation ? { enabledAgents: opts.enabledAgents } : {}),
          ...(hasOverrides ? { agentOverrides: opts.agentOverrides } : {}),
        })
      : readSettings();
    if (opts.showAgents) {
      await printAgents(settings, opts.json);
      return;
    }
    if (opts.json) {
      await writeOut(JSON.stringify({ ok: true, settings }, null, 2));
    } else {
      const modeText = settings.autoTimeoutEnabled
        ? `ON (${settings.defaultTimeoutSec}s)`
        : "OFF (unlimited)";
      const lines = [
        `External Swarm auto-timeout: ${modeText}`,
        `Default timeout: ${settings.defaultTimeoutSec}s`,
        `Claude default context: ${settings.claudeContextWindow}`,
        `Codex/GPT default context: ${settings.codexContextWindow || "default"} (auto-compact: ${settings.codexAutoCompactTokens || "default"})`,
        `Default full access: ${settings.defaultFullAccess ? "ON" : "OFF"}`,
        `Browser & official plugins: ${settings.enableOfficialPlugins ? "ON" : "OFF"} (Claude --chrome: ${settings.claudeChromeEnabled ? "ON" : "OFF"})`,
        `Auto-archive Codex sessions: ${settings.autoArchiveSessions ? "ON" : "OFF"}`,
        `Host context: ${settings.hostContextEnabled ? "ON" : "OFF"} (${settings.hostContextSource})`,
        `Host context sources: ${JSON.stringify(settings.hostContextSources)}`,
        `Settings file: ${settings.settingsPath}`,
      ];
      const activeEnv = Object.fromEntries(
        Object.entries(settings.envOverrides || {}).filter(([, v]) => v !== null),
      );
      if (Object.keys(activeEnv).length > 0) {
        lines.push(`Active env overrides: ${JSON.stringify(activeEnv)}`);
      }
      await writeOut(lines.join("\n"));
    }
    process.exit(0);
  }

  if (opts.action === "archive-finished") {
    const res = await archiveExternalSwarmCodexThreads({ cwd: opts.cwd });
    if (opts.json) {
      await writeOut(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      await writeOut(
        `Archived ${res.archivedCount} completed External Swarm Codex thread${res.archivedCount === 1 ? "" : "s"}.`,
      );
    } else {
      await writeErr(`Failed to archive External Swarm Codex threads: ${res.reason || "unknown error"}`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (opts.action === "disable-timeout") {
    const res = disableRunTimeout(opts.disableTimeoutRunId);
    if (opts.json) {
      await writeOut(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      await writeOut(`${opts.disableTimeoutRunId}: ${res.reason}`);
    } else {
      await writeErr(`Failed to disable timeout for ${opts.disableTimeoutRunId}: ${res.reason}`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (opts.action === "list") {
    const scopeConvId =
      opts.conversationId ||
      (opts.thisChat
        ? String(
            process.env.EXTERNAL_SWARM_CONVERSATION_ID ||
              process.env.ANTIGRAVITY_CONVERSATION_ID ||
              "",
          ).trim()
        : "");
    const treeData = listRunsTree({ conversationId: scopeConvId });
    if (opts.json) {
      await writeOut(JSON.stringify({ ...treeData, conversationId: scopeConvId || null }, null, 2));
    } else {
      const s = treeData.summary;
      const lines = [
        `Runs${scopeConvId ? ` (chat=${scopeConvId})` : ""}: total=${s.total} running=${s.running} done=${s.done} stopped=${s.stopped ?? 0} failed=${s.failed}`,
      ];
      if (treeData.tree.length === 0) {
        lines.push("(no runs)");
      } else {
        formatTreeNodes(treeData.tree, 0, lines);
      }
      await writeOut(lines.join("\n"));
    }
    process.exit(0);
  }

  if (opts.action === "clear") {
    const scopeConvId =
      opts.conversationId ||
      (opts.thisChat
        ? String(
            process.env.EXTERNAL_SWARM_CONVERSATION_ID ||
              process.env.ANTIGRAVITY_CONVERSATION_ID ||
              "",
          ).trim()
        : "");
    if (opts.thisChat && !scopeConvId) {
      throw new Error(
        "--this-chat requires ANTIGRAVITY_CONVERSATION_ID or EXTERNAL_SWARM_CONVERSATION_ID to be set.",
      );
    }
    if (scopeConvId && !isValidConversationId(scopeConvId)) {
      throw new Error(`Invalid conversationId: ${scopeConvId}`);
    }
    for (const id of opts.targetRunIds) {
      if (!isValidRunId(id)) {
        throw new Error(`Invalid --run-id value: ${id}`);
      }
    }
    const olderThanMs =
      opts.olderThanHours !== null ? opts.olderThanHours * 3600 * 1000 : null;
    const res = clearFinishedRunsDetailed({
      conversationId: scopeConvId,
      olderThanMs,
      keepLatest: opts.keepLatest,
      runIds: opts.targetRunIds.length > 0 ? opts.targetRunIds : null,
    });
    const out = {
      ...res,
      conversationId: scopeConvId || null,
    };
    if (opts.json) {
      await writeOut(JSON.stringify(out, null, 2));
    } else {
      await writeOut(
        `Cleared ${out.removed} finished run${out.removed === 1 ? "" : "s"}${scopeConvId ? ` in chat ${scopeConvId}` : ""} (skippedActive=${out.skippedActive}, remaining=${out.remaining}).`,
      );
    }
    process.exit(0);
  }

  if (opts.action === "status") {
    const run = readRun(opts.statusRunId, { reconcileStale: true });
    if (!run) {
      if (opts.json) {
        await writeOut(
          JSON.stringify({ ok: false, error: "Run not found", runId: opts.statusRunId }, null, 2),
        );
      } else {
        await writeErr(`Run not found: ${opts.statusRunId}`);
      }
      process.exit(1);
    }
    const events = readRunEvents(opts.statusRunId, { maxEvents: 50 });
    if (opts.json) {
      await writeOut(JSON.stringify({ ok: true, run, events }, null, 2));
    } else {
      const lines = [
        `${run.runId} [${run.agent}:${run.status}] mode=${run.mode} depth=${run.depth ?? 0}`,
        `Title: ${run.title}`,
      ];
      if (run.parentRunId) lines.push(`Parent: ${run.parentRunId} (root: ${run.rootRunId})`);
      if (run.sessionId) lines.push(`Session: ${run.sessionId}`);
      if (run.lastEvent) lines.push(`Last: ${run.lastEvent}`);
      if (events.length > 0) {
        lines.push(`--- Recent Events (${events.length}) ---`);
        for (const ev of events.slice(-10)) {
          lines.push(`[${ev.label || ev.kind}] ${ev.text}`);
        }
      }
      await writeOut(lines.join("\n"));
    }
    process.exit(0);
  }

  if (opts.action === "kill") {
    const res = killRun(opts.killRunId, { cascade: opts.cascade });
    if (process.platform !== "win32" && res.ok) {
      const pids = [
        ...new Set(
          (Array.isArray(res.signaledPids) ? res.signaledPids : []).filter(
            (pid) => Number.isInteger(pid) && pid > 0,
          ),
        ),
      ];
      if (pids.length > 0) {
        const start = Date.now();
        let escalated = false;
        while (pids.some((pid) => isPidAlive(pid)) && Date.now() - start < 2000) {
          if (!escalated && Date.now() - start >= 1500) {
            escalated = true;
            for (const pid of pids) {
              if (!isPidAlive(pid)) continue;
              try {
                process.kill(-pid, "SIGKILL");
              } catch {
                try {
                  process.kill(pid, "SIGKILL");
                } catch {
                  // ignore already-exited race
                }
              }
            }
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
    if (opts.json) {
      await writeOut(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      await writeOut(
        `Killed ${opts.killRunId}: ${res.reason} (affected: ${(res.killedIds || [opts.killRunId]).join(", ")})`,
      );
    } else {
      await writeErr(`Failed to kill ${opts.killRunId}: ${res.reason}`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (opts.action === "wait") {
    const uniqueIds = [...new Set(opts.waitRunIds)];
    if (uniqueIds.length === 0) {
      throw new Error("--wait requires at least one runId.");
    }
    for (const id of uniqueIds) {
      if (!isValidRunId(id)) {
        throw new Error(`Invalid runId for --wait: ${id}`);
      }
    }
    const timeoutMs =
      opts.timeoutSec !== null ? Math.max(1, Math.round(opts.timeoutSec * 1000)) : 300000;
    const res = await waitForRuns(uniqueIds, {
      mode: opts.waitMode,
      timeoutMs,
    });
    const out = {
      ok: Boolean(res?.ok),
      mode: opts.waitMode,
      completed: Array.isArray(res?.completed) ? res.completed : [],
      pending: Array.isArray(res?.pending) ? res.pending : [],
      needsInput: Array.isArray(res?.needsInput) ? res.needsInput : [],
      timedOut: Boolean(res?.timedOut),
      ...(res?.reason ? { reason: res.reason } : {}),
    };
    if (opts.json) {
      await writeOut(JSON.stringify(out, null, 2));
    } else {
      const completedIds = out.completed.map((r) => (typeof r === "string" ? r : r?.runId)).filter(Boolean);
      const pendingIds = out.pending.map((r) => (typeof r === "string" ? r : r?.runId)).filter(Boolean);
      const needsInputIds = out.needsInput.map((r) => (typeof r === "string" ? r : r?.runId)).filter(Boolean);
      const lines = [
        `Wait (${out.mode}): timedOut=${out.timedOut} completed=${completedIds.length} needsInput=${needsInputIds.length} pending=${pendingIds.length}`,
      ];
      if (completedIds.length > 0) lines.push(`Completed: ${completedIds.join(", ")}`);
      if (needsInputIds.length > 0) lines.push(`Needs input: ${needsInputIds.join(", ")}`);
      if (pendingIds.length > 0) lines.push(`Pending: ${pendingIds.join(", ")}`);
      await writeOut(lines.join("\n"));
    }
    process.exit(out.ok && !out.timedOut ? 0 : 1);
  }

  if (opts.action === "answer") {
    if (!isValidRunId(opts.answerRunId)) {
      throw new Error(`Invalid runId for --answer: ${opts.answerRunId}`);
    }
    if (opts.answerFromStdin) {
      opts.answerText = (await readStdinText()).trim();
    }
    const reply = String(opts.answerText || "").trim();
    if (!reply) {
      throw new Error("--answer requires reply text (pass via --text \"...\" or after `--`).");
    }
    const res = answerRunQuestion(opts.answerRunId, {
      answer: reply,
      questionId: opts.questionId || "",
      answeredBy: "cli",
    });
    if (opts.json) {
      await writeOut(JSON.stringify(res, null, 2));
    } else if (res?.ok) {
      await writeOut(`Answered ${opts.answerRunId}${res.question?.id ? ` (${res.question.id})` : ""}.`);
    } else {
      await writeErr(`Failed to answer ${opts.answerRunId}: ${res?.reason || "unknown error"}`);
    }
    process.exit(res?.ok ? 0 : 1);
  }

  if (opts.action === "steer") {
    if (!isValidRunId(opts.steerRunId)) {
      throw new Error(`Invalid runId for --steer: ${opts.steerRunId}`);
    }
    if (opts.answerFromStdin) {
      opts.answerText = (await readStdinText()).trim();
    }
    const steerMsg = String(opts.answerText || "").trim();
    if (!steerMsg) {
      throw new Error("--steer requires message text (pass via --text \"...\" or after `--`).");
    }
    const sender =
      opts.caller ||
      String(process.env.EXTERNAL_SWARM_CALLER || "").trim() ||
      (process.env.ANTIGRAVITY_CONVERSATION_ID ? "antigravity" : "cli");
    const res = await steerRun(opts.steerRunId, {
      message: steerMsg,
      sender,
      mode: opts.steerInterrupt ? "interrupt" : "steer",
    });
    if (opts.json) {
      await writeOut(JSON.stringify(res, null, 2));
    } else if (res?.ok) {
      const stateText = res.delivered
        ? `delivered live via ${res.deliveryMethod || "live-channel"}`
        : `queued (${res.deliveryMethod || "inbox-only"})`;
      await writeOut(`Steered ${opts.steerRunId}: ${stateText}. Delivery mode: ${res.deliveryMode}.${res.warning ? "\nWarning: " + res.warning : ""}`);
    } else {
      await writeErr(`Failed to steer ${opts.steerRunId}: ${res?.reason || "unknown error"}. Delivery mode: ${res.deliveryMode}.${res.warning ? "\nWarning: " + res.warning : ""}`);
    }
    process.exit(res?.ok ? 0 : 1);
  }

  if (opts.action === "cleanup-worktree") {
    if (!isValidRunId(opts.cleanupWorktreeRunId)) {
      throw new Error(`Invalid runId for --cleanup-worktree: ${opts.cleanupWorktreeRunId}`);
    }
    const run = readRun(opts.cleanupWorktreeRunId, { reconcileStale: true });
    if (!run) {
      const payload = { ok: false, error: "Run not found", runId: opts.cleanupWorktreeRunId };
      if (opts.json) {
        await writeOut(JSON.stringify(payload, null, 2));
      } else {
        await writeErr(`Run not found: ${opts.cleanupWorktreeRunId}`);
      }
      process.exit(1);
    }
    if (!run.worktree || !run.worktree.managed) {
      const payload = {
        ok: false,
        error: "Run does not have a managed worktree",
        runId: run.runId,
      };
      if (opts.json) {
        await writeOut(JSON.stringify(payload, null, 2));
      } else {
        await writeErr(`Run ${run.runId} does not have a managed worktree.`);
      }
      process.exit(1);
    }
    if (run.status === "running" || run.status === "starting") {
      const payload = {
        ok: false,
        error: "Cannot clean worktree while run is active",
        runId: run.runId,
        status: run.status,
      };
      if (opts.json) {
        await writeOut(JSON.stringify(payload, null, 2));
      } else {
        await writeErr(
          `Cannot clean worktree for ${run.runId}: run is currently ${run.status}.`,
        );
      }
      process.exit(1);
    }
    if (run.worktree.cleaned) {
      const out = {
        ok: true,
        alreadyCleaned: true,
        removedWorktree: false,
        deletedBranch: false,
        reason: "Worktree already cleaned",
        runId: run.runId,
        run,
      };
      if (opts.json) {
        await writeOut(JSON.stringify(out, null, 2));
      } else {
        await writeOut(`Worktree for ${run.runId} is already cleaned.`);
      }
      process.exit(0);
    }
    const runsDir = getRunsDir();
    const activeHolders = findActiveRunsUsingWorktree(
      run.worktree.path,
      run.worktree.branch || "",
      { runsDir },
    );
    if (Array.isArray(activeHolders) && activeHolders.length > 0) {
      const activeRunIds = activeHolders.map((r) => r.runId).filter(Boolean);
      const errMsg = `Cannot clean worktree while active run(s) are using it: ${activeRunIds.join(", ")}`;
      const payload = {
        ok: false,
        error: errMsg,
        runId: run.runId,
        activeRunIds,
      };
      if (opts.json) {
        await writeOut(JSON.stringify(payload, null, 2));
      } else {
        await writeErr(errMsg);
      }
      process.exit(1);
    }
    const cleanupRes = cleanupManagedWorktree({
      repoRoot: run.worktree.repoRoot,
      worktreePath: run.worktree.path,
      branch: run.worktree.branch,
      swarmRoot: getSwarmRoot(),
      force: opts.force,
    });
    let updatedRun = run;
    if (cleanupRes?.ok) {
      const marked = markWorktreeCleaned(run.runId);
      if (marked?.run) {
        updatedRun = marked.run;
      }
    }
    const out = {
      ...cleanupRes,
      runId: run.runId,
      run: updatedRun,
    };
    if (opts.json) {
      await writeOut(JSON.stringify(out, null, 2));
    } else if (out.ok) {
      await writeOut(
        `Cleaned worktree for ${run.runId} (removedWorktree=${Boolean(out.removedWorktree)}, deletedBranch=${Boolean(out.deletedBranch)}).`,
      );
    } else {
      await writeErr(
        `Failed to clean worktree for ${run.runId}: ${out.reason || out.error || "unknown error"}`,
      );
    }
    process.exit(out.ok ? 0 : 1);
  }

  if (opts.action === "export-md") {
    if (!isValidRunId(opts.exportMdRunId)) {
      throw new Error(`Invalid runId for --export-md: ${opts.exportMdRunId}`);
    }
    const run = readRun(opts.exportMdRunId, { reconcileStale: true });
    if (!run) {
      const payload = { ok: false, error: "Run not found", runId: opts.exportMdRunId };
      if (opts.json) {
        await writeOut(JSON.stringify(payload, null, 2));
      } else {
        await writeErr(`Run not found: ${opts.exportMdRunId}`);
      }
      process.exit(1);
    }
    const markdown = buildTreeMarkdown(opts.exportMdRunId);
    if (opts.json) {
      await writeOut(JSON.stringify({ ok: true, runId: opts.exportMdRunId, markdown }, null, 2));
    } else {
      await writeOut(markdown);
    }
    process.exit(0);
  }

  if (opts.promptFromStdin) {
    opts.prompt = (await readStdinText()).trim();
    if (!opts.prompt && opts.mode !== "review" && !opts.resume) {
      throw new Error("Prompt from stdin was empty.");
    }
  }

  const result = await spawnRun({
    agent: opts.agent,
    cwd: opts.cwd,
    mode: opts.mode,
    model: opts.model,
    effort: opts.effort,
    serviceTier: opts.serviceTier || undefined,
    includeHostContext: opts.includeHostContext,
    title: opts.title,
    resume: opts.resume,
    conversationId: opts.conversationId || undefined,
    parentRunId: opts.parentRunId || undefined,
    caller: opts.caller || undefined,
    base: opts.base,
    uncommitted: opts.uncommitted,
    timeoutSec: opts.timeoutSec,
    noTimeout: opts.noTimeout,
    prompt: opts.prompt,
    dangerFullAccess: opts.dangerFullAccess,
    contextWindow: opts.contextWindow,
    autoCompactTokens: opts.autoCompactTokens,
    enableChrome: opts.enableChrome,
    enableOfficialPlugins: opts.enableOfficialPlugins,
    autoArchiveSessions: opts.autoArchiveSessions,
    worktree: opts.worktree,
    wait: true,
  });

  const payload = {
    ok: result.ok,
    runId: result.runId,
    rootRunId: result.rootRunId,
    parentRunId: result.parentRunId,
    conversationId: result.conversationId || result.meta?.conversationId || null,
    depth: result.depth,
    agent: result.agent,
    mode: result.mode,
    dangerFullAccess: Boolean(result.dangerFullAccess),
    contextWindow: result.contextWindow || result.meta?.contextWindow || null,
    cwd: result.cwd,
    model: result.model,
    effort: result.effort || result.meta?.effort || "",
    serviceTier: result.serviceTier || result.meta?.resolvedServiceTier || result.meta?.serviceTier || "",
    defaultsApplied: result.defaultsApplied,
    hostContext: result.hostContext,
    sessionId: result.sessionId,
    sessionArchived: Boolean(result.sessionArchived ?? result.meta?.sessionArchived),
    exitCode: result.exitCode,
    status: result.status ?? result.meta?.status,
    needsInput: Boolean(result.needsInput),
    timedOut: result.timedOut,
    timeoutSec: result.timeoutSec ?? result.meta?.timeoutSec ?? null,
    noTimeout: Boolean(result.noTimeout ?? result.meta?.noTimeout),
    durationMs: result.durationMs,
    usage: result.usage,
    costUsd: result.costUsd,
    worktree: result.worktree ?? result.meta?.worktree ?? null,
    changedFiles: Array.isArray(result.changedFiles)
      ? result.changedFiles
      : Array.isArray(result.meta?.changedFiles)
        ? result.meta.changedFiles
        : [],
    text: result.text,
    stderrTail: result.stderrTail,
  };

  if (opts.json) {
    await writeOut(JSON.stringify(payload, null, 2));
  } else {
    const header = [
      `[${payload.agent}:${payload.mode}]`,
      `ok=${payload.ok}`,
      `exit=${payload.exitCode}`,
      `duration=${(payload.durationMs / 1000).toFixed(1)}s`,
      payload.model ? `model=${payload.model}` : "",
      payload.effort ? `effort=${payload.effort}` : "",
      payload.serviceTier && payload.serviceTier !== "default" ? `tier=${payload.serviceTier}` : "",
      payload.sessionId ? `sessionId=${payload.sessionId}` : "",
      payload.worktree?.branch ? `branch=${payload.worktree.branch}` : "",
      payload.changedFiles.length > 0 ? `changed=${payload.changedFiles.length}` : "",
      `runId=${payload.runId}`,
    ]
      .filter(Boolean)
      .join(" ");
    const outLines = [header];
    if (payload.text) {
      outLines.push("", payload.text);
    }
    await writeOut(outLines.join("\n"));
    if (!payload.ok && payload.stderrTail) {
      await writeErr(`\n--- stderr ---\n${payload.stderrTail}`);
    }
  }

  process.exit(result.ok ? 0 : (result.exitCode || 1));
}

main().catch(async (err) => {
  const args = process.argv.slice(2);
  const delimiter = args.indexOf("--");
  const json = (delimiter === -1 ? args : args.slice(0, delimiter)).includes("--json");
  const message = err instanceof Error ? err.message : String(err);
  if (isSwarmError(err)) {
    if (json) {
      await writeOut(JSON.stringify(err.toJSON(), null, 2));
    } else {
      await writeErr("delegate.mjs error [" + err.code + "]: " + message + (err.fix ? "\nFix: " + err.fix : ""));
    }
  } else {
    await writeErr("delegate.mjs error: " + message);
  }
  process.exit(1);
});
