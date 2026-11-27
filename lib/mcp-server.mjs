import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { getRunsDir, getSwarmRoot } from "./paths.mjs";
import { followUpRun, spawnRun } from "./runner.mjs";
import {
  compactText,
  disableRunTimeout,
  isValidConversationId,
  isValidRunId,
  killRun,
  listRunsTree,
  readRun,
  readRunEvents,
  readSettings,
  updateSettings,
} from "./store.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const FALLBACK_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = {
  name: "external-swarm",
  version: "2.0.0",
};

export const TOOL_DEFINITIONS = [
  {
    name: "external_swarm_spawn",
    description:
      "Spawn a Claude Code (`claude`) or Codex (`codex`) child subagent linked to the current External Swarm task tree.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        agent: {
          type: "string",
          enum: ["claude", "codex"],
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
          enum: ["low", "medium", "high", "xhigh"],
          description: "Optional reasoning effort override.",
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
          default: false,
          description: "Opt-in unsandboxed execution when explicitly required.",
        },
      },
      required: ["agent", "prompt"],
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
          enum: ["low", "medium", "high", "xhigh"],
          description: "Optional effort override.",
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
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function inferCallerFromClientInfo(clientInfo) {
  const name = String(clientInfo?.name || "").toLowerCase();
  if (name.includes("claude")) return "claude";
  if (name.includes("codex")) return "codex";
  return "";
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
    agent: result.agent,
    mode: result.mode,
    cwd: result.cwd,
    model: result.model,
    sessionId: result.sessionId,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    timeoutSec: result.timeoutSec ?? result.meta?.timeoutSec ?? null,
    noTimeout: Boolean(result.noTimeout ?? result.meta?.noTimeout),
    durationMs: result.durationMs,
    usage: result.usage,
    costUsd: result.costUsd,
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
    status: handle.meta?.status || "running",
    agent: handle.meta?.agent || fallbackAgent,
    mode: handle.meta?.mode || fallbackMode,
    cwd: handle.meta?.cwd || fallbackCwd,
  };
}

export function createMcpDispatcher({
  env = process.env,
  cwd = process.cwd(),
  notify = () => {},
  trackBackgroundPromise = () => {},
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
      const parentRunId =
        explicitParent || getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim() || undefined;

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
        explicitRoot || getEnvValue("EXTERNAL_SWARM_ROOT_RUN_ID").trim() || undefined;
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
        explicitConversationId ||
        getEnvValue("EXTERNAL_SWARM_CONVERSATION_ID").trim() ||
        getEnvValue("ANTIGRAVITY_CONVERSATION_ID").trim() ||
        undefined;
      const caller =
        (args.caller && String(args.caller).trim()) ||
        getEnvValue("EXTERNAL_SWARM_CALLER").trim() ||
        inferredClientCaller ||
        "mcp";
      const targetCwd = args.cwd ? String(args.cwd) : cwd;

      const handleOrResult = await spawnRun({
        agent: args.agent,
        prompt: args.prompt,
        cwd: targetCwd,
        mode: args.mode,
        model: args.model,
        effort: args.effort,
        title: args.title,
        base: args.base,
        uncommitted: args.uncommitted,
        timeoutSec: args.timeoutSec,
        noTimeout: args.noTimeout,
        dangerFullAccess: args.dangerFullAccess,
        parentRunId,
        rootRunId,
        conversationId,
        caller,
        callerRunId: parentRunId,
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
          args.agent,
          args.mode || "readonly",
          targetCwd,
        );
      }

      return formatRunCompletionPayload(handleOrResult);
    }

    if (name === "external_swarm_followup") {
      const wait = args.wait !== false;
      const caller =
        (args.caller && String(args.caller).trim()) ||
        getEnvValue("EXTERNAL_SWARM_CALLER").trim() ||
        inferredClientCaller ||
        "mcp";
      const callerRunId = getEnvValue("EXTERNAL_SWARM_PARENT_RUN_ID").trim() || undefined;

      const handleOrResult = await followUpRun(args.runId, {
        prompt: args.prompt,
        mode: args.mode,
        model: args.model,
        effort: args.effort,
        title: args.title,
        timeoutSec: args.timeoutSec,
        noTimeout: args.noTimeout,
        dangerFullAccess: args.dangerFullAccess,
        caller,
        callerRunId,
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
      return { ok: true, run, events };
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
        args.autoTimeoutEnabled !== undefined ||
        args.defaultTimeoutSec !== undefined ||
        args.reset === true;
      const settings = hasGlobalPatch
        ? updateSettings(
            {
              autoTimeoutEnabled: args.autoTimeoutEnabled,
              defaultTimeoutSec: args.defaultTimeoutSec,
              reset: args.reset === true,
            },
            { swarmRoot, runsDir, env },
          )
        : readSettings({ swarmRoot, runsDir, env });

      return {
        ok: true,
        settings,
        ...(runResult ? { runId: runResult.run?.runId || args.runId, run: runResult.run, reason: runResult.reason } : {}),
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
            "External Swarm MCP bridge for spawning, inspecting, following up, and killing Claude Code and Codex subagents within a shared parent-child task tree.",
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
          result: formatToolResult({ ok: false, error: messageText }),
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
  if (!p) return "";
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  realpathSafe(process.argv[1]) === realpathSafe(fileURLToPath(import.meta.url));

if (isMainModule) {
  startStdioMcpServer();
}
