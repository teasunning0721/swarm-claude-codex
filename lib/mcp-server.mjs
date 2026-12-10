import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { findProviderBin, getRunsDir, getSwarmRoot, realpathNativeSafe, resolveHomeDir } from "./paths.mjs";
import { discoverProviderModels } from "./models.mjs";
import { getCachedGrokFlavor, getProviderMcpStatus } from "./host-mcp.mjs";
import { isSwarmError, listProviders, normalizeAgentId, normalizeCaller, PROVIDER_ORDER, SwarmError } from "./providers.mjs";
import { followUpRun, spawnRun, steerRun } from "./runner.mjs";
import {
  appendRunNote,
  askRunQuestion,
  closeRunQuestion,
  compactText,
  disableRunTimeout,
  isValidConversationId,
  isValidRunId,
  killRun,
  listRuns,
  listRunsTree,
  readPendingSteers,
  readRun,
  readRunEvents,
  readSettings,
  updateSettings,
  waitForQuestionAnswer,
  waitForRuns,
} from "./store.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const FALLBACK_PROTOCOL_VERSION = "2025-03-26";
function readServerVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to embedded release version
  }
  return "2.6.0";
}

const SERVER_INFO = {
  name: "external-swarm",
  version: readServerVersion(),
};

export const SERVER_VERSION = SERVER_INFO.version;

export const TOOL_DEFINITIONS = [
  {
    name: "external_swarm_spawn",
    description:
      "Spawn a supported CLI child subagent linked to the current External Swarm task tree.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        agent: {
          type: "string",
          enum: [...PROVIDER_ORDER],
          description: "Target subagent CLI to invoke.",
        },
        prompt: {
          type: "string",
          description: "Task prompt for the child subagent (optional in review mode).",
        },
        cwd: {
          type: "string",
          description: "Target working directory (defaults to current working directory).",
        },
        mode: {
          type: "string",
          enum: ["readonly", "write", "review"],
          default: "readonly",
          description: "Execution sandbox/permission mode.",
        },
        model: {
          type: "string",
          description: "Optional model identifier override.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional reasoning effort override.",
        },
        serviceTier: {
          type: "string",
          enum: ["fast", "priority", "flex", "default"],
          description: 'Optional Codex speed tier override. "default" explicitly disables Codex default Fast mode.',
        },
        includeHostContext: {
          type: "boolean",
          description: "Set to false to opt out of host context for this run. True cannot override a disabled host context setting.",
        },
        title: {
          type: "string",
          description: "Short human-readable task title displayed in External Swarm.",
        },
        base: {
          type: "string",
          description: "Base git branch/ref when mode is review.",
        },
        uncommitted: {
          type: "boolean",
          description: "Review uncommitted working tree changes when mode is review.",
        },
        timeoutSec: {
          type: "number",
          description:
            "Subprocess timeout in seconds (default: 3600, or configured auto-timeout setting / EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC).",
        },
        noTimeout: {
          type: "boolean",
          default: false,
          description:
            "Disable automatic timeout for this run (run indefinitely until completion or manual kill).",
        },
        wait: {
          type: "boolean",
          default: true,
          description:
            "Wait for subagent completion and return final text (true), or launch asynchronously and return runId immediately (false).",
        },
        parentRunId: {
          type: "string",
          description:
            "Optional parent runId override (defaults to EXTERNAL_SWARM_PARENT_RUN_ID).",
        },
        rootRunId: {
          type: "string",
          description:
            "Optional root runId override (defaults to EXTERNAL_SWARM_ROOT_RUN_ID).",
        },
        caller: {
          type: "string",
          description: "Optional caller label override.",
        },
        conversationId: {
          type: "string",
          description:
            "Optional host conversationId override (defaults to parent/environment conversationId).",
        },
        dangerFullAccess: {
          type: "boolean",
          description:
            "Override unsandboxed full-access execution (defaults to External Swarm settings: true).",
        },
        contextWindow: {
          type: ["string", "number"],
          description:
            "Optional context window override (defaults to Claude 1M / Codex 666K via External Swarm settings).",
        },
        autoCompactTokens: {
          type: ["string", "number"],
          description:
            "Optional Codex auto-compact token limit override (default: 580000).",
        },
        enableChrome: {
          type: "boolean",
          description:
            "Override Claude in Chrome browser integration (--chrome, defaults to settings: true).",
        },
        enableOfficialPlugins: {
          type: "boolean",
          description:
            "Override automatic browser & official plugin bridging (defaults to settings: true).",
        },
        autoArchiveSessions: {
          type: "boolean",
          description:
            "Automatically archive completed Codex sessions so they do not clutter the Codex Desktop sidebar (defaults to settings: true; follow-up auto-unarchives seamlessly).",
        },
        worktree: {
          type: "boolean",
          default: false,
          description:
            "Create an isolated git worktree branch for this run under the External Swarm managed worktrees directory.",
        },
      },
      required: ["agent"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_followup",
    description:
      "Send a follow-up prompt to resume an existing External Swarm subagent session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runId: {
          type: "string",
          description: "Existing runId whose sessionId should be resumed.",
        },
        prompt: {
          type: "string",
          description: "Follow-up prompt to send to the resumed session.",
        },
        mode: {
          type: "string",
          enum: ["readonly", "write", "review"],
          description: "Optional mode override for the follow-up turn.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional effort override.",
        },
        serviceTier: {
          type: "string",
          enum: ["fast", "priority", "flex", "default"],
          description: "Optional Codex speed tier override.",
        },
        title: {
          type: "string",
          description: "Optional title override.",
        },
        timeoutSec: {
          type: "number",
          description: "Subprocess timeout in seconds.",
        },
        noTimeout: {
          type: "boolean",
          default: false,
          description:
            "Disable automatic timeout for this follow-up run (unlimited runtime).",
        },
        wait: {
          type: "boolean",
          default: true,
          description: "Wait for completion (true) or return immediately (false).",
        },
        dangerFullAccess: {
          type: "boolean",
          description: "Optional unsandboxed execution override.",
        },
        contextWindow: {
          type: ["string", "number"],
          description: "Optional context window override for this follow-up turn.",
        },
        enableChrome: {
          type: "boolean",
          description: "Optional Claude --chrome override.",
        },
        enableOfficialPlugins: {
          type: "boolean",
          description: "Optional browser & official plugin bridging override.",
        },
        autoArchiveSessions: {
          type: "boolean",
          description:
            "Optional Codex auto-archive override after the follow-up completes (defaults to settings: true).",
        },
        caller: {
          type: "string",
          description: "Optional caller label override.",
        },
      },
      required: ["runId", "prompt"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_status",
    description:
      "Inspect the current metadata and recent timeline events of an External Swarm run.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runId: {
          type: "string",
          description: "Run identifier to inspect.",
        },
        tailEvents: {
          type: "integer",
          default: 25,
          minimum: 0,
          maximum: 500,
          description: "Maximum number of trailing events to return (default 25, max 500).",
        },
      },
      required: ["runId"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_list",
    description:
      "List External Swarm runs and parent-child call trees, optionally filtered by rootRunId or status.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: "integer",
          default: 50,
          minimum: 1,
          maximum: 500,
          description: "Maximum number of runs/roots to return (default 50).",
        },
        rootRunId: {
          type: "string",
          description: "Optional rootRunId filter.",
        },
        status: {
          type: "string",
          description: "Optional status filter (starting, running, done, failed, killed, timeout, interrupted).",
        },
        conversationId: {
          type: "string",
          description: "Optional conversationId filter to restrict results to one Antigravity chat.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_kill",
    description:
      "Terminate an active External Swarm run (and optionally all descendant child runs).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runId: {
          type: "string",
          description: "Target runId to terminate.",
        },
        cascade: {
          type: "boolean",
          default: false,
          description: "When true, terminate active descendant runs bottom-up as well.",
        },
      },
      required: ["runId"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_settings",
    description:
      "Read or update External Swarm runtime settings: enable/disable automatic timeout (unlimited runtime), set the default timeout duration in seconds, or disable auto-timeout on a specific active run.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabledAgents: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(PROVIDER_ORDER.map((agent) => [agent, { type: ["boolean", "null"] }])),
          description: "Partial provider activation settings; null restores the provider default.",
        },
        autoTimeoutEnabled: {
          type: "boolean",
          description:
            "Set to false to disable automatic timeout globally (unlimited runtime), or true to re-enable.",
        },
        defaultTimeoutSec: {
          type: "number",
          description:
            "Set the persistent default timeout in seconds when auto-timeout is enabled (default: 3600).",
        },
        claudeContextWindow: {
          type: ["string", "number"],
          description:
            "Set default Claude context window (default: '1m'; supports '1m', '200k', 'default').",
        },
        codexContextWindow: {
          type: ["string", "number"],
          description:
            "Set default Codex/GPT context window in tokens (default: 666000 / '666k'; 0 disables override).",
        },
        codexAutoCompactTokens: {
          type: ["string", "number"],
          description:
            "Set default Codex auto-compact token limit (default: 580000).",
        },
        defaultFullAccess: {
          type: "boolean",
          description:
            "Set default full-access execution for spawned Claude/Codex runs (default: true).",
        },
        claudeChromeEnabled: {
          type: "boolean",
          description:
            "Set default Claude --chrome browser integration flag (default: true).",
        },
        enableOfficialPlugins: {
          type: "boolean",
          description:
            "Set default automatic browser & official plugin bridging (default: true).",
        },
        autoArchiveSessions: {
          type: "boolean",
          description:
            "Automatically archive completed Codex sessions so they do not clutter the Codex Desktop sidebar (default: true).",
        },
        runId: {
          type: "string",
          description:
            "Optional active runId whose auto-timeout should be disabled when disableRunTimeout is true.",
        },
        disableRunTimeout: {
          type: "boolean",
          description:
            "When true together with runId, disables automatic timeout for that currently running subagent.",
        },
        reset: {
          type: "boolean",
          description:
            "Reset persisted timeout settings back to built-in defaults (enabled, 3600s).",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_wait",
    description:
      "Wait efficiently (event-driven) until any or all specified External Swarm runs reach a terminal state or request input.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runIds: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "List of runIds to wait on.",
        },
        mode: {
          type: "string",
          enum: ["any", "all"],
          default: "any",
          description:
            "Wait until any run completes/needs input ('any', default) or all runs complete ('all').",
        },
        timeoutSec: {
          type: "number",
          default: 300,
          description: "Maximum wait duration in seconds (default: 300).",
        },
      },
      required: ["runIds"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_note",
    description:
      "Append a structured progress note or milestone event to an External Swarm run timeline.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: {
          type: "string",
          description: "Note or milestone message to record on the timeline.",
        },
        level: {
          type: "string",
          enum: ["info", "warn", "milestone"],
          default: "info",
          description: "Severity or category of the note (info, warn, or milestone).",
        },
        runId: {
          type: "string",
          description:
            "Optional target runId (defaults to EXTERNAL_SWARM_PARENT_RUN_ID).",
        },
      },
      required: ["text"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_ask",
    description:
      "Ask a question to the user or orchestrator from an active External Swarm run and optionally wait for the reply.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: {
          type: "string",
          description: "Question prompt to display in External Swarm.",
        },
        choices: {
          type: "array",
          items: { type: "string" },
          description: "Optional suggested answer choices.",
        },
        wait: {
          type: "boolean",
          default: true,
          description:
            "Wait for an answer before returning (true, default) or return immediately with questionId (false).",
        },
        timeoutSec: {
          type: "number",
          default: 300,
          description: "Maximum seconds to wait for an answer when wait is true (default: 300).",
        },
        runId: {
          type: "string",
          description:
            "Optional target runId (defaults to EXTERNAL_SWARM_PARENT_RUN_ID).",
        },
      },
      required: ["prompt"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "external_swarm_steer",
    description:
      "Send a live mid-run steering or interjection message to a currently running Claude or Codex subagent without killing or restarting it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        runId: {
          type: "string",
          description: "Target active runId to steer.",
        },
        message: {
          type: "string",
          description: "Live steering instruction or guidance to inject into the running subagent.",
        },
        mode: {
          type: "string",
          enum: ["steer", "interrupt"],
          default: "steer",
          description:
            "Delivery mode: 'steer' (default) injects smoothly mid-turn; 'interrupt' interrupts the active step first before steering.",
        },
        sender: {
          type: "string",
          description: "Optional sender label override (defaults to caller/agent).",
        },
      },
      required: ["runId", "message"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function inferCallerFromClientInfo(clientInfo) {
  const name = String(clientInfo?.name || "").trim().toLowerCase();
  for (const [pattern, label] of [
    [/antigravity[-_ ]cli|\bagy\b/, "agy"],
    [/antigravity/, "antigravity"],
    [/claude/, "claude"],
    [/codex/, "codex"],
    [/minimax|mcode/, "minimax"],
    [/deepseek|\bdsh\b/, "dsh"],
    [/kimi/, "kimi"],
    [/grok/, "grok"],
  ]) {
    if (pattern.test(name)) return normalizeCaller(label, "");
  }
  return "";
}

function readParentPid(pid) {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const end = stat.lastIndexOf(")");
      return end === -1 ? null : Number(stat.slice(end + 1).trim().split(/\s+/)[1]);
    } catch { return null; } // The process may have exited.
  }
  if (process.platform === "darwin") {
    const result = spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8", timeout: 1500,
    });
    return result.status === 0 ? Number(result.stdout.trim()) : null;
  }
  return null;
}

function readWindowsParentPids(startPid, maxDepth) {
  // Batch the chain in one Windows PowerShell process, not one startup per hop.
  const script = "$p=" + startPid + "; $seen=@{}; for($i=0;$i -lt " + maxDepth +
    " -and $p -gt 0 -and !$seen.ContainsKey($p);$i++){" +
    "$seen[$p]=$true; $w=Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId='+$p) " +
    "-Property ParentProcessId -ErrorAction Stop; if(!$w){break}; $p=[int]$w.ParentProcessId; $p}";
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 4500,
  });
  const parents = result.stdout?.trim().split(/\s+/).map(Number) || [];
  return new Map(parents.map((pid, index) => [index === 0 ? startPid : parents[index - 1], pid]));
}

export function resolveParentRunFromProcessTree({
  env = process.env, parentRunId, runsDir = getRunsDir(env), startPid = process.ppid,
  maxDepth = 6, getParentPid, listRunsFn = listRuns,
} = {}) {
  if (parentRunId || String(env?.EXTERNAL_SWARM_PARENT_RUN_ID || "").trim()) return null;
  const isPid = (pid) => Number.isSafeInteger(pid) && pid > 0;
  if (!isPid(startPid) || (listRunsFn === listRuns && !fs.existsSync(runsDir))) return null;
  const active = new Map();
  for (const run of listRunsFn({ runsDir, limit: 0, reconcileStale: false })) {
    if ((run.status === "running" || run.status === "starting") && isPid(run.pid) && !active.has(run.pid)) {
      active.set(run.pid, run);
    }
  }
  if (!active.size) return null;
  const limit = Math.min(6, Math.max(0, Math.trunc(maxDepth)));
  const visited = new Set();
  let lookup = getParentPid;
  let pid = startPid;
  for (let depth = 0; depth <= limit && isPid(pid) && !visited.has(pid); depth += 1) {
    const parent = active.get(pid);
    if (parent) {
      return {
        parentRunId: parent.runId, rootRunId: parent.rootRunId || parent.runId,
        conversationId: parent.conversationId, depth: (parent.depth ?? 0) + 1, caller: parent.agent,
      };
    }
    if (depth === limit) break;
    visited.add(pid);
    if (!lookup) {
      if (process.platform === "win32") {
        const parents = readWindowsParentPids(startPid, limit);
        lookup = (childPid) => parents.get(childPid);
      } else {
        lookup = readParentPid;
      }
    }
    try { pid = lookup(pid); } catch { break; }
  }
  return null;
}

function treeNodeMatchesStatus(node, status) {
  if (!node) return false;
  if (node.run?.status === status) return true;
  if (Array.isArray(node.children)) {
    return node.children.some((child) => treeNodeMatchesStatus(child, status));
  }
  return false;
}

function formatToolResult(payload) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError: !payload?.ok,
  };
}

function formatRunCompletionPayload(result) {
  return {
    ok: Boolean(result.ok),
    async: false,
    runId: result.runId,
    rootRunId: result.rootRunId,
    parentRunId: result.parentRunId,
    conversationId: result.conversationId || result.meta?.conversationId || null,
    depth: result.depth,
    pid: result.pid,
    caller: result.meta?.caller,
    callerRunId: result.meta?.callerRunId,
    agent: result.agent,
    mode: result.mode,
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
    timedOut: result.timedOut,
    needsInput: Boolean(result.needsInput),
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
}

function formatAsyncSpawnPayload(handle, fallbackAgent, fallbackMode, fallbackCwd) {
  return {
    ok: true,
    async: true,
    runId: handle.runId,
    rootRunId: handle.rootRunId,
    parentRunId: handle.parentRunId,
    conversationId: handle.conversationId || handle.meta?.conversationId || null,
    depth: handle.depth,
    pid: handle.pid,
    caller: handle.meta?.caller,
    callerRunId: handle.meta?.callerRunId,
    status: handle.meta?.status || "running",
    agent: handle.meta?.agent || fallbackAgent,
    mode: handle.meta?.mode || fallbackMode,
    cwd: handle.meta?.cwd || fallbackCwd,
    defaultsApplied: handle.defaultsApplied,
    hostContext: handle.hostContext,
    worktree: handle.worktree ?? handle.meta?.worktree ?? null,
  };
}

export function createMcpDispatcher({
  env = process.env,
  cwd = process.cwd(),
  notify = () => {},
  trackBackgroundPromise = () => {},
  resolveParentRun = resolveParentRunFromProcessTree,
  getParentPid,
} = {}) {
  let inferredClientCaller = "";
  const cancelledRequestIds = new Set();
  const activeControllers = new Map();

  function cancelRequest(requestId, { queue = false } = {}) {
    if (requestId === undefined || requestId === null) return;
    const ac = activeControllers.get(requestId);
    if (ac) {
      ac.abort();
      return;
    }
    if (queue) {
      cancelledRequestIds.add(requestId);
    }
  }

  function clearQueuedCancel(requestId) {
    if (requestId === undefined || requestId === null) return;
    cancelledRequestIds.delete(requestId);
  }

  function getEnvValue(key) {
    const val = env?.[key];
    return val !== undefined && val !== null ? String(val) : "";
  }

  async function inferParent(runsDir, explicitParent) {
    if (explicitParent || getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim()) return null;
    return await resolveParentRun({ runsDir, env, getParentPid });
  }

  function makeProgressCallback(progressToken) {
    if (progressToken === undefined || progressToken === null) {
      return undefined;
    }
    let count = 0;
    return (ev) => {
      count += 1;
      try {
        notify("notifications/progress", {
          progressToken,
          progress: count,
          message: compactText(ev?.summary || ev?.text || ev?.label || "working", 160),
        });
      } catch {
        // Ignore notification write errors.
      }
    };
  }

  async function executeTool(name, args, meta, signal) {
    const runsDir = getRunsDir(env);
    const swarmRoot = getSwarmRoot(env);
    const progressToken = meta?.progressToken;
    const onEvent = makeProgressCallback(progressToken);

    if (name === "external_swarm_spawn") {
      const agent = normalizeAgentId(args.agent);
      if (!agent) throw new SwarmError("UNKNOWN_AGENT",
        "Unsupported agent " + JSON.stringify(args.agent) + ". Expected one of: " + PROVIDER_ORDER.join(", ") + ".");
      for (const boolKey of [
        "dangerFullAccess",
        "noTimeout",
        "autoArchiveSessions",
        "enableChrome",
        "enableOfficialPlugins",
        "uncommitted",
        "wait",
        "worktree",
        "includeHostContext",
      ]) {
        if (args[boolKey] !== undefined && typeof args[boolKey] !== "boolean") {
          return { ok: false, error: `${boolKey} must be a boolean.` };
        }
      }
      const wait = args.wait !== false;
      const explicitParent =
        args.parentRunId !== undefined &&
        args.parentRunId !== null &&
        String(args.parentRunId).trim() !== ""
          ? String(args.parentRunId).trim()
          : "";
      if (explicitParent && !isValidRunId(explicitParent)) {
        return { ok: false, error: `Invalid parentRunId: ${explicitParent}` };
      }
      const envParent = getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim();
      const callerFromProcessTree = await inferParent(runsDir, "");
      const envParentMeta = isValidRunId(envParent)
        ? readRun(envParent, { runsDir, reconcileStale: false }) : null;
      const minCallerDepth = Math.max(
        callerFromProcessTree?.depth ?? 0,
        envParentMeta ? (envParentMeta.depth ?? 0) + 1 : 0,
        Number.parseInt(getEnvValue("AGY_DELEGATION_DEPTH"), 10) || 0,
      );
      // An explicit parent selects lineage, not the caller's recursion depth.
      const recovered = explicitParent ? null : callerFromProcessTree;
      const parentRunId = explicitParent || envParent || recovered?.parentRunId || undefined;

      const explicitRoot =
        args.rootRunId !== undefined &&
        args.rootRunId !== null &&
        String(args.rootRunId).trim() !== ""
          ? String(args.rootRunId).trim()
          : "";
      if (explicitRoot && !isValidRunId(explicitRoot)) {
        return { ok: false, error: `Invalid rootRunId: ${explicitRoot}` };
      }
      const rootRunId =
        explicitRoot || recovered?.rootRunId || getEnvValue("EXTERNAL_SWARM_ROOT_RUN_ID").trim() || undefined;
      const explicitConversationId =
        args.conversationId !== undefined &&
        args.conversationId !== null &&
        String(args.conversationId).trim() !== ""
          ? String(args.conversationId).trim()
          : "";
      if (explicitConversationId && !isValidConversationId(explicitConversationId)) {
        return { ok: false, error: `Invalid conversationId: ${explicitConversationId}` };
      }
      const conversationId =
        explicitConversationId || recovered?.conversationId ||
        getEnvValue("EXTERNAL_SWARM_CONVERSATION_ID").trim() ||
        getEnvValue("ANTIGRAVITY_CONVERSATION_ID").trim() ||
        undefined;
      const caller =
        (args.caller && String(args.caller).trim()) || recovered?.caller ||
        getEnvValue("EXTERNAL_SWARM_CALLER").trim() ||
        inferredClientCaller ||
        "mcp";
      const targetCwd = args.cwd ? String(args.cwd) : cwd;

      const handleOrResult = await spawnRun({
        agent,
        prompt: args.prompt,
        cwd: targetCwd,
        mode: args.mode,
        model: args.model,
        effort: args.effort,
        serviceTier: args.serviceTier,
        includeHostContext: args.includeHostContext === false ? false : undefined,
        title: args.title,
        base: args.base,
        uncommitted: args.uncommitted,
        timeoutSec: args.timeoutSec,
        noTimeout: args.noTimeout,
        dangerFullAccess: args.dangerFullAccess,
        contextWindow: args.contextWindow,
        autoCompactTokens: args.autoCompactTokens,
        enableChrome: args.enableChrome,
        enableOfficialPlugins: args.enableOfficialPlugins,
        autoArchiveSessions: args.autoArchiveSessions,
        worktree: Boolean(args.worktree),
        parentRunId,
        rootRunId,
        conversationId,
        caller,
        callerRunId: parentRunId,
        minCallerDepth,
        bypassDepthGuard: false,
        wait,
        signal,
        onEvent,
        env,
        runsDir,
        swarmRoot,
      });

      if (!wait) {
        if (handleOrResult?.promise) {
          const safeBg = handleOrResult.promise.catch(() => {});
          trackBackgroundPromise(safeBg);
        }
        return formatAsyncSpawnPayload(
          handleOrResult,
          agent,
          args.mode || "readonly",
          targetCwd,
        );
      }

      return formatRunCompletionPayload(handleOrResult);
    }

    if (name === "external_swarm_followup") {
      for (const boolKey of [
        "dangerFullAccess",
        "noTimeout",
        "autoArchiveSessions",
        "enableChrome",
        "enableOfficialPlugins",
        "uncommitted",
        "wait",
        "worktree",
      ]) {
        if (args[boolKey] !== undefined && typeof args[boolKey] !== "boolean") {
          return { ok: false, error: `${boolKey} must be a boolean.` };
        }
      }
      const wait = args.wait !== false;
      const recovered = await inferParent(runsDir, args.parentRunId);
      const caller =
        (args.caller && String(args.caller).trim()) || recovered?.caller ||
        getEnvValue("EXTERNAL_SWARM_CALLER").trim() ||
        inferredClientCaller ||
        "mcp";
      const envParent = getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim();
      const callerRunId = envParent || recovered?.parentRunId || undefined;
      const parentMeta = isValidRunId(envParent)
        ? readRun(envParent, { runsDir, reconcileStale: false }) : null;
      const minCallerDepth = Math.max(
        recovered?.depth ?? 0,
        parentMeta ? (parentMeta.depth ?? 0) + 1 : 0,
        Number.parseInt(getEnvValue("AGY_DELEGATION_DEPTH"), 10) || 0,
      );
      const conversationId = recovered?.conversationId ||
        getEnvValue("EXTERNAL_SWARM_CONVERSATION_ID").trim() ||
        getEnvValue("ANTIGRAVITY_CONVERSATION_ID").trim() || undefined;

      const handleOrResult = await followUpRun(args.runId, {
        prompt: args.prompt,
        mode: args.mode,
        model: args.model,
        effort: args.effort,
        serviceTier: args.serviceTier,
        title: args.title,
        timeoutSec: args.timeoutSec,
        noTimeout: args.noTimeout,
        dangerFullAccess: args.dangerFullAccess,
        contextWindow: args.contextWindow,
        enableChrome: args.enableChrome,
        enableOfficialPlugins: args.enableOfficialPlugins,
        autoArchiveSessions: args.autoArchiveSessions,
        caller,
        callerRunId,
        conversationId,
        minCallerDepth,
        bypassDepthGuard: false,
        wait,
        signal,
        onEvent,
        env,
        runsDir,
        swarmRoot,
      });

      if (!wait) {
        if (handleOrResult?.promise) {
          const safeBg = handleOrResult.promise.catch(() => {});
          trackBackgroundPromise(safeBg);
        }
        return formatAsyncSpawnPayload(handleOrResult, "", args.mode || "", cwd);
      }

      return formatRunCompletionPayload(handleOrResult);
    }

    if (name === "external_swarm_status") {
      const runId = String(args.runId || "").trim();
      if (!runId) {
        return { ok: false, error: "runId is required." };
      }
      const rawTail = args.tailEvents !== undefined ? Number(args.tailEvents) : 25;
      const tailEvents = Number.isFinite(rawTail)
        ? Math.min(500, Math.max(0, Math.trunc(rawTail)))
        : 25;
      const run = readRun(runId, { reconcileStale: true, runsDir });
      if (!run) {
        return { ok: false, error: `Run not found: ${runId}`, runId };
      }
      const events =
        tailEvents === 0 ? [] : readRunEvents(runId, { maxEvents: tailEvents, runsDir });
      const pendingSteers = readPendingSteers(runId, { runsDir });
      return {
        ok: true,
        run,
        events,
        ...(pendingSteers.length > 0 ? { pendingSteers } : {}),
      };
    }

    if (name === "external_swarm_list") {
      const rawLimit = args.limit !== undefined ? Number(args.limit) : 50;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(500, Math.trunc(rawLimit))
        : 50;
      const rootRunId = args.rootRunId ? String(args.rootRunId).trim() : "";
      const status = args.status ? String(args.status).trim() : "";
      const conversationId = args.conversationId ? String(args.conversationId).trim() : "";
      if (conversationId && !isValidConversationId(conversationId)) {
        return { ok: false, error: `Invalid conversationId: ${conversationId}` };
      }

      const data = listRunsTree({
        limit: 0,
        reconcileStale: true,
        runsDir,
        conversationId,
      });
      let filteredRuns = data.runs;
      let filteredTree = data.tree;

      if (rootRunId) {
        filteredRuns = filteredRuns.filter(
          (r) => r.rootRunId === rootRunId || r.runId === rootRunId,
        );
        filteredTree = filteredTree.filter(
          (node) => node.runId === rootRunId || node.run?.rootRunId === rootRunId,
        );
      }
      if (status) {
        filteredRuns = filteredRuns.filter((r) => r.status === status);
        filteredTree = filteredTree.filter((node) => treeNodeMatchesStatus(node, status));
      }

      const slicedRuns = filteredRuns.slice(0, limit);
      const slicedTree = filteredTree.slice(0, limit);
      return {
        ok: true,
        summary: data.summary,
        runs: slicedRuns,
        roots: slicedTree.map((node) => node.run),
        tree: slicedTree,
      };
    }

    if (name === "external_swarm_kill") {
      const runId = String(args.runId || "").trim();
      if (!runId) {
        return { ok: false, error: "runId is required." };
      }
      const res = killRun(runId, {
        cascade: Boolean(args.cascade),
        runsDir,
      });
      return {
        ok: Boolean(res.ok),
        runId,
        reason: res.reason,
        killedIds: res.killedIds || [],
        run: res.run || null,
      };
    }

    if (name === "external_swarm_settings") {
      const settingsOpts = { swarmRoot, runsDir, env, allowOverrides: false };
      if ([args.agentOverrides, args.hostContextEnabled, args.hostContextSources].some((field) => field !== undefined)) {
        updateSettings({
          agentOverrides: args.agentOverrides,
          hostContextEnabled: args.hostContextEnabled,
          hostContextSources: args.hostContextSources,
        }, settingsOpts);
      }
      let runResult = null;
      if (args.disableRunTimeout === true || args.runId !== undefined) {
        const targetRunId = String(args.runId || "").trim();
        if (!targetRunId) {
          return { ok: false, error: "runId is required when disabling run timeout." };
        }
        if (args.disableRunTimeout === false) {
          return {
            ok: false,
            error: "Re-enabling timeout on an already-running subagent is not supported; use autoTimeoutEnabled for future runs.",
          };
        }
        runResult = disableRunTimeout(targetRunId, { runsDir });
        if (!runResult.ok) {
          return {
            ok: false,
            error: runResult.reason || "Failed to disable run timeout",
            runId: targetRunId,
            run: runResult.run || null,
          };
        }
      }

      const hasGlobalPatch =
        args.enabledAgents !== undefined ||
        args.autoTimeoutEnabled !== undefined ||
        args.defaultTimeoutSec !== undefined ||
        args.claudeContextWindow !== undefined ||
        args.codexContextWindow !== undefined ||
        args.codexAutoCompactTokens !== undefined ||
        args.defaultFullAccess !== undefined ||
        args.claudeChromeEnabled !== undefined ||
        args.enableOfficialPlugins !== undefined ||
        args.autoArchiveSessions !== undefined ||
        args.reset === true;
      const settings = hasGlobalPatch
        ? updateSettings(
            {
              enabledAgents: args.enabledAgents,
              autoTimeoutEnabled: args.autoTimeoutEnabled,
              defaultTimeoutSec: args.defaultTimeoutSec,
              claudeContextWindow: args.claudeContextWindow,
              codexContextWindow: args.codexContextWindow,
              codexAutoCompactTokens: args.codexAutoCompactTokens,
              defaultFullAccess: args.defaultFullAccess,
              claudeChromeEnabled: args.claudeChromeEnabled,
              enableOfficialPlugins: args.enableOfficialPlugins,
              autoArchiveSessions: args.autoArchiveSessions,
              reset: args.reset === true,
            },
            settingsOpts,
          )
        : readSettings({ swarmRoot, runsDir, env });

      const platform = process.platform;
      const probeOpts = { env, platform, homeDir: resolveHomeDir(env, platform), overrides: settings.agentOverrides };
      const discovered = discoverProviderModels(probeOpts);
      const agents = listProviders().map(({ id, label, capabilities, readonlyEnforcement }) => {
        const { available, bin } = findProviderBin(id, probeOpts);
        const mcp = getProviderMcpStatus(id, probeOpts);
        return {
          id, label, enabled: Boolean(settings.enabledAgents?.[id]), available: Boolean(available),
          defaultModel: discovered.defaults[id] ?? null,
          defaultModelSource: settings.agentOverrides[id]?.defaultModel ? "override" : discovered.defaults[id] ? "cli" : null,
          defaultEffort: settings.agentOverrides[id]?.defaultEffort ?? null,
          defaultServiceTier: settings.agentOverrides[id]?.defaultServiceTier ?? null,
          liveSteer: Boolean(capabilities.liveSteerProtocol),
          mcpRegistered: Boolean(mcp.registered && !mcp.stale),
          ...(id === "grok" ? { flavor: available ? getCachedGrokFlavor(bin, probeOpts) : null } : {}),
          readonlyEnforcement,
        };
      });
      return {
        ok: true,
        settings,
        agents,
        ...(runResult ? { runId: runResult.run?.runId || args.runId, run: runResult.run, reason: runResult.reason } : {}),
      };
    }

    if (name === "external_swarm_wait") {
      if (!Array.isArray(args.runIds) || args.runIds.length === 0) {
        return { ok: false, error: "runIds must be a non-empty array of runId strings." };
      }
      const normalizedIds = [];
      const seen = new Set();
      for (const rawId of args.runIds) {
        const trimmed = typeof rawId === "string" ? rawId.trim() : "";
        if (!trimmed || !isValidRunId(trimmed)) {
          return { ok: false, error: `Invalid runId in runIds: ${String(rawId)}` };
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          normalizedIds.push(trimmed);
        }
      }
      const mode =
        args.mode !== undefined && args.mode !== null && String(args.mode).trim() !== ""
          ? String(args.mode).trim().toLowerCase()
          : "any";
      if (mode !== "any" && mode !== "all") {
        return { ok: false, error: `Invalid mode: ${String(args.mode)}. Expected "any" or "all".` };
      }
      let timeoutMs = 300000;
      if (args.timeoutSec !== undefined && args.timeoutSec !== null) {
        if (typeof args.timeoutSec === "boolean") {
          return { ok: false, error: `Invalid timeoutSec: ${String(args.timeoutSec)}` };
        }
        const parsedSec = Number(args.timeoutSec);
        if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
          return { ok: false, error: `Invalid timeoutSec: ${String(args.timeoutSec)}` };
        }
        timeoutMs = Math.max(1, Math.round(parsedSec * 1000));
      }
      const waited = await waitForRuns(normalizedIds, {
        mode,
        timeoutMs,
        runsDir,
        signal,
      });
      return {
        ok: Boolean(waited?.ok),
        mode,
        completed: Array.isArray(waited?.completed) ? waited.completed : [],
        pending: Array.isArray(waited?.pending) ? waited.pending : [],
        needsInput: Array.isArray(waited?.needsInput) ? waited.needsInput : [],
        timedOut: Boolean(waited?.timedOut),
        ...(waited?.reason ? { reason: waited.reason } : {}),
        ...(waited?.error ? { error: waited.error } : {}),
      };
    }

    if (name === "external_swarm_note") {
      const explicitRunId = String(args.runId ?? "").trim();
      const targetRunId = explicitRunId || getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim() ||
        (await inferParent(runsDir))?.parentRunId;
      if (!targetRunId) {
        return {
          ok: false,
          error: "runId is required (or set EXTERNAL_SWARM_PARENT_RUN_ID).",
        };
      }
      if (!isValidRunId(targetRunId)) {
        return { ok: false, error: `Invalid runId: ${targetRunId}` };
      }
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) {
        return { ok: false, error: "text is required and must be a non-empty string." };
      }
      const level =
        args.level !== undefined && args.level !== null && String(args.level).trim() !== ""
          ? String(args.level).trim().toLowerCase()
          : "info";
      if (!["info", "warn", "milestone"].includes(level)) {
        return {
          ok: false,
          error: `Invalid level: ${String(args.level)}. Expected "info", "warn", or "milestone".`,
        };
      }
      const res = appendRunNote(targetRunId, { text, level }, { runsDir });
      const pendingSteers = res?.ok ? readPendingSteers(targetRunId, { runsDir }) : [];
      return {
        ok: Boolean(res?.ok),
        runId: targetRunId,
        level,
        ...(res?.run ? { run: res.run } : {}),
        ...(pendingSteers.length > 0 ? { pendingSteers } : {}),
        ...(res?.reason ? { reason: res.reason } : {}),
        ...(!res?.ok ? { error: res?.reason || "Failed to append note." } : {}),
      };
    }

    if (name === "external_swarm_steer") {
      const targetRunId =
        args.runId !== undefined && args.runId !== null ? String(args.runId).trim() : "";
      if (!targetRunId) {
        return { ok: false, error: "runId is required." };
      }
      if (!isValidRunId(targetRunId)) {
        return { ok: false, error: `Invalid runId: ${targetRunId}` };
      }
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!message) {
        return { ok: false, error: "message is required and must be a non-empty string." };
      }
      const mode =
        args.mode !== undefined && args.mode !== null && String(args.mode).trim() !== ""
          ? String(args.mode).trim().toLowerCase()
          : "steer";
      if (mode !== "steer" && mode !== "interrupt") {
        return {
          ok: false,
          error: `Invalid mode: ${String(args.mode)}. Expected "steer" or "interrupt".`,
        };
      }
      const sender =
        (typeof args.sender === "string" && args.sender.trim()) ||
        getEnvValue("EXTERNAL_SWARM_CALLER").trim() ||
        inferredClientCaller ||
        "mcp";
      const res = await steerRun(
        targetRunId,
        { message, sender, mode, signal },
        { runsDir, env },
      );
      return {
        ok: Boolean(res?.ok),
        runId: targetRunId,
        delivered: Boolean(res?.delivered),
        deliveryMethod: res?.deliveryMethod || null,
        deliveryMode: res.deliveryMode,
        ...(res.warning ? { warning: res.warning } : {}),
        ...(res?.steer ? { steer: res.steer } : {}),
        ...(res?.run ? { run: res.run } : {}),
        ...(res?.reason ? { reason: res.reason } : {}),
        ...(!res?.ok ? { error: res?.reason || "Failed to steer run." } : {}),
      };
    }

    if (name === "external_swarm_ask") {
      const explicitRunId = String(args.runId ?? "").trim();
      const targetRunId = explicitRunId || getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim() ||
        (await inferParent(runsDir))?.parentRunId;
      if (!targetRunId) {
        return {
          ok: false,
          error: "runId is required (or set EXTERNAL_SWARM_PARENT_RUN_ID).",
        };
      }
      if (!isValidRunId(targetRunId)) {
        return { ok: false, error: `Invalid runId: ${targetRunId}` };
      }
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        return { ok: false, error: "prompt is required and must be a non-empty string." };
      }
      let choices = [];
      if (args.choices !== undefined && args.choices !== null) {
        if (!Array.isArray(args.choices)) {
          return { ok: false, error: "choices must be an array of strings." };
        }
        choices = args.choices
          .map((c) => (typeof c === "string" ? c.trim() : String(c ?? "").trim()))
          .filter(Boolean);
      }
      if (args.wait !== undefined && typeof args.wait !== "boolean") {
        return { ok: false, error: "wait must be a boolean." };
      }
      const wait = args.wait !== false;
      let timeoutMs = 300000;
      if (args.timeoutSec !== undefined && args.timeoutSec !== null) {
        if (typeof args.timeoutSec === "boolean") {
          return { ok: false, error: `Invalid timeoutSec: ${String(args.timeoutSec)}` };
        }
        const parsedSec = Number(args.timeoutSec);
        if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
          return { ok: false, error: `Invalid timeoutSec: ${String(args.timeoutSec)}` };
        }
        timeoutMs = Math.max(1, Math.round(parsedSec * 1000));
      }

      const asked = askRunQuestion(targetRunId, { prompt, choices }, { runsDir });
      if (!asked?.ok) {
        return {
          ok: false,
          runId: targetRunId,
          answered: false,
          answer: null,
          timedOut: false,
          questionId: null,
          error: asked?.reason || "Failed to record question.",
        };
      }
      const questionId = asked.question?.id || "";
      if (!wait) {
        return {
          ok: true,
          runId: targetRunId,
          answered: false,
          answer: null,
          timedOut: false,
          questionId,
          question: asked.question || null,
        };
      }
      let waited;
      try {
        waited = await waitForQuestionAnswer(targetRunId, questionId, {
          timeoutMs,
          runsDir,
          signal,
        });
      } catch (err) {
        try {
          closeRunQuestion(targetRunId, questionId, {
            reason: "Wait aborted",
            runsDir,
          });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
      if (waited?.answered !== true) {
        try {
          closeRunQuestion(targetRunId, questionId, {
            reason: waited?.timedOut ? "Timed out waiting for answer" : "Wait aborted",
            runsDir,
          });
        } catch {
          // ignore cleanup failure
        }
      }
      return {
        ok: Boolean(waited?.ok),
        runId: targetRunId,
        answered: Boolean(waited?.answered),
        answer: waited?.answer ?? null,
        timedOut: Boolean(waited?.timedOut),
        questionId,
        ...(waited?.reason ? { reason: waited.reason } : {}),
      };
    }

    throw new Error(`Unsupported tool: ${name}`);
  }

  async function dispatch(message) {
    if (!isPlainObject(message)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const hasId = "id" in message && message.id !== undefined;
    const id = message.id;
    const method = message.method;
    const params = message.params;

    if (!hasId) {
      if (method === "notifications/cancelled" && params?.requestId !== undefined) {
        cancelRequest(params.requestId);
      }
      return null;
    }

    if (typeof method !== "string" || !method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" },
      };
    }

    if (method === "initialize") {
      const reqVersion = String(params?.protocolVersion || "");
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(reqVersion)
        ? reqVersion
        : FALLBACK_PROTOCOL_VERSION;
      const inferred = inferCallerFromClientInfo(params?.clientInfo);
      if (inferred) {
        inferredClientCaller = inferred;
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
          instructions:
            "External Swarm MCP bridge for spawning, waiting on, noting, asking questions from, inspecting, following up, and killing supported CLI subagents within a shared parent-child task tree.",
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOL_DEFINITIONS,
        },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      if (typeof toolName !== "string" || !TOOL_MAP.has(toolName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Unknown tool: ${String(toolName)}`,
          },
        };
      }

      const rawArgs = params?.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(rawArgs)) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: "Invalid params: tool arguments must be a JSON object.",
          },
        };
      }

      if (cancelledRequestIds.has(id)) {
        cancelledRequestIds.delete(id);
        return {
          jsonrpc: "2.0",
          id,
          result: formatToolResult({ ok: false, error: "Request cancelled." }),
        };
      }

      const ac = new AbortController();
      activeControllers.set(id, ac);
      try {
        const payload = await executeTool(toolName, rawArgs, params?._meta, ac.signal);
        if (ac.signal.aborted || cancelledRequestIds.has(id)) {
          cancelledRequestIds.delete(id);
          return {
            jsonrpc: "2.0",
            id,
            result: formatToolResult({ ok: false, error: "Request cancelled." }),
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: formatToolResult(payload),
        };
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: formatToolResult(isSwarmError(err) ? err.toJSON() : { ok: false, error: messageText }),
        };
      } finally {
        activeControllers.delete(id);
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  }

  dispatch.cancelRequest = cancelRequest;
  dispatch.clearQueuedCancel = clearQueuedCancel;
  return dispatch;
}

export function startStdioMcpServer({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  cwd = process.cwd(),
  exitOnClose = true,
} = {}) {
  const activePromises = new Set();

  function trackPromise(p) {
    if (!p || typeof p.then !== "function") return;
    activePromises.add(p);
    p.finally(() => {
      activePromises.delete(p);
    });
  }

  function writeJsonLine(msg) {
    if (!msg) return;
    try {
      stdout.write(`${JSON.stringify(msg)}\n`);
    } catch (err) {
      try {
        stderr.write(
          `[external-swarm-mcp] stdout write error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      } catch {
        // ignore
      }
    }
  }

  const dispatch = createMcpDispatcher({
    env,
    cwd,
    notify: (method, params) => {
      writeJsonLine({ jsonrpc: "2.0", method, params });
    },
    trackBackgroundPromise: trackPromise,
  });

  let rxBuffer = Buffer.alloc(0);
  let closed = false;

  function parseLineBuffer(lineBuf) {
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    const line = lineBuf.toString("utf8").trim();
    if (!line) return null;

    try {
      return { ok: true, parsed: JSON.parse(line) };
    } catch {
      return { ok: false };
    }
  }

  function dispatchParsedItems(items) {
    // Pre-register any notifications/cancelled in the current chunk synchronously
    // for requests present in the same chunk so same-chunk cancellation is deterministic
    // without leaving stale IDs in cancelledRequestIds.
    const chunkToolCallIds = new Set();
    for (const item of items) {
      if (!item?.ok) continue;
      const msg = item.parsed;
      if (
        isPlainObject(msg) &&
        "id" in msg &&
        msg.id !== undefined &&
        msg.method === "tools/call"
      ) {
        chunkToolCallIds.add(msg.id);
      }
    }

    for (const item of items) {
      if (!item?.ok) continue;
      const msg = item.parsed;
      if (
        isPlainObject(msg) &&
        !("id" in msg && msg.id !== undefined) &&
        msg.method === "notifications/cancelled" &&
        msg.params?.requestId !== undefined
      ) {
        const reqId = msg.params.requestId;
        dispatch.cancelRequest(reqId, { queue: chunkToolCallIds.has(reqId) });
      }
    }

    for (const item of items) {
      if (!item) continue;
      if (!item.ok) {
        writeJsonLine({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        continue;
      }
      const parsed = item.parsed;
      const reqPromise = Promise.resolve(dispatch(parsed))
        .then((response) => {
          if (response) writeJsonLine(response);
        })
        .catch((err) => {
          try {
            stderr.write(
              `[external-swarm-mcp] dispatch error: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          } catch {
            // ignore
          }
          if (parsed && typeof parsed === "object" && "id" in parsed && parsed.id !== undefined) {
            writeJsonLine({
              jsonrpc: "2.0",
              id: parsed.id,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : "Internal error",
              },
            });
          }
        });

      trackPromise(reqPromise);
    }

    for (const qid of chunkToolCallIds) {
      dispatch.clearQueuedCancel(qid);
    }
  }

  function onData(chunk) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    rxBuffer = rxBuffer.length === 0 ? buf : Buffer.concat([rxBuffer, buf]);

    const items = [];
    while (true) {
      const nlIdx = rxBuffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineBuf = rxBuffer.subarray(0, nlIdx);
      rxBuffer = rxBuffer.subarray(nlIdx + 1);
      const item = parseLineBuffer(lineBuf);
      if (item) items.push(item);
    }
    if (items.length > 0) {
      dispatchParsedItems(items);
    }
  }

  async function onClose() {
    if (closed) return;
    closed = true;
    stdin.off("data", onData);
    if (rxBuffer.length > 0) {
      const trailing = rxBuffer;
      rxBuffer = Buffer.alloc(0);
      const item = parseLineBuffer(trailing);
      if (item) dispatchParsedItems([item]);
    }
    while (activePromises.size > 0) {
      await Promise.allSettled([...activePromises]);
    }
    if (exitOnClose) {
      process.exit(0);
    }
  }

  stdin.on("data", onData);
  stdin.once("end", onClose);
  stdin.once("close", onClose);
  stdin.resume();

  return {
    stop() {
      stdin.off("data", onData);
      stdin.off("end", onClose);
      stdin.off("close", onClose);
    },
  };
}

function realpathSafe(p) {
  return realpathNativeSafe(p);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  realpathSafe(process.argv[1]) === realpathSafe(fileURLToPath(import.meta.url));

if (isMainModule) {
  startStdioMcpServer();
}
