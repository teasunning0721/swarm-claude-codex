import { StringDecoder } from "node:string_decoder";
import { getProvider } from "./providers.mjs";
import { compactText } from "./store.mjs";

function parseInputMaybe(input) {
  if (input && typeof input === "object") return input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // Fall back to string representation below.
      }
    }
    return trimmed;
  }
  return null;
}

function baseToolName(name) {
  const raw = String(name || "");
  if (raw.startsWith("mcp__")) {
    const parts = raw.split("__");
    if (parts.length >= 3) {
      return parts.slice(2).join("__");
    }
  }
  const scoped = raw.match(/^[\w.-]+?__(.+)$/);
  if (scoped) return scoped[1];
  const dotIdx = raw.indexOf(".");
  if (dotIdx > 0 && dotIdx < raw.length - 1) {
    return raw.slice(dotIdx + 1);
  }
  return raw;
}

function classifyToolCall(name, hasServer = false) {
  const raw = String(name || "");
  const base = baseToolName(raw);
  if (base === "external_swarm_spawn" || raw === "Agent" || raw === "Task") {
    return { label: "SPAWN", role: "spawn" };
  }
  if (base === "external_swarm_followup") {
    return { label: "FOLLOW", role: "follow" };
  }
  if (base === "external_swarm_steer") {
    return { label: "STEER", role: "steer" };
  }
  if (["external_swarm_wait", "external_swarm_note", "external_swarm_ask"].includes(base)) {
    return { label: base.slice("external_swarm_".length).toUpperCase(), role: "mcp" };
  }
  if (
    base.startsWith("external_swarm_") || /^[\w.-]+?__.+$/.test(raw) ||
    raw.startsWith("mcp__") ||
    hasServer
  ) {
    return { label: "MCP", role: "mcp" };
  }
  return { label: "TOOL", role: "tool" };
}

function formatToolInput(name, rawInput, maxLen = 220) {
  const input = parseInputMaybe(rawInput);
  if (!input) return "";
  if (typeof input === "string") return compactText(input, maxLen);

  const base = baseToolName(name);
  if (base === "external_swarm_spawn") {
    const agent = input.agent || "subagent";
    const modePart = input.mode ? ` (${input.mode})` : "";
    const titlePart = input.title ? `${compactText(input.title, 60)} — ` : "";
    const promptPart = input.prompt ? compactText(input.prompt, maxLen) : "";
    return `[${agent}]${modePart} ${titlePart}${promptPart}`.trim();
  }
  if (base === "external_swarm_followup") {
    const rid = input.runId || "?";
    const promptPart = input.prompt ? `: ${compactText(input.prompt, maxLen)}` : "";
    return `run=${rid}${promptPart}`;
  }
  if (base === "external_swarm_steer") {
    const rid = input.runId || "?";
    const modePart = input.mode === "interrupt" ? " [interrupt]" : "";
    const msgPart = input.message ? `: ${compactText(input.message, maxLen)}` : "";
    return `run=${rid}${modePart}${msgPart}`;
  }
  if (base === "external_swarm_kill") {
    return `run=${input.runId || "?"}${input.cascade ? " (cascade)" : ""}`;
  }
  if (base === "external_swarm_status") {
    return `run=${input.runId || "?"}`;
  }
  if (base === "external_swarm_list") {
    const filters = [];
    if (input.status) filters.push(`status=${input.status}`);
    if (input.rootRunId) filters.push(`root=${input.rootRunId}`);
    if (input.limit) filters.push(`limit=${input.limit}`);
    return filters.join(" ") || "all";
  }
  if (name === "Agent" || name === "Task") {
    const sub = input.subagent_type ? `[${input.subagent_type}] ` : "";
    const desc = input.description ? `${compactText(input.description, 60)} — ` : "";
    const promptPart = input.prompt ? compactText(input.prompt, maxLen) : "";
    return `${sub}${desc}${promptPart}`.trim();
  }

  if (typeof input.command === "string") return `$ ${compactText(input.command, maxLen)}`;
  if (typeof input.file_path === "string") return compactText(input.file_path, maxLen);
  if (typeof input.path === "string") return compactText(input.path, maxLen);
  if (typeof input.pattern === "string") return compactText(input.pattern, maxLen);
  if (typeof input.query === "string") return compactText(input.query, maxLen);
  if (typeof input.prompt === "string") return compactText(input.prompt, maxLen);
  try {
    return compactText(JSON.stringify(input), maxLen);
  } catch {
    return "";
  }
}

function formatToolResultSnippet(rawResult, maxLen = 900) {
  if (rawResult === undefined || rawResult === null) return "";
  if (typeof rawResult === "string") {
    const trimmed = rawResult.trim();
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
  }
  if (typeof rawResult === "object") {
    if (Array.isArray(rawResult.content)) {
      const joined = rawResult.content
        .map((c) => (typeof c === "string" ? c : c?.text || ""))
        .filter(Boolean)
        .join(" ")
        .trim();
      if (joined) {
        return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
      }
    }
    try {
      const s = JSON.stringify(rawResult);
      return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
    } catch {
      return "";
    }
  }
  return String(rawResult);
}

function readCodexItemText(item, phase = "completed") {
  let text;
  if (item?.type === "agentMessage" || item?.type === "agent_message") {
    text = item.text;
  } else if (item?.type === "exitedReviewMode" && phase === "completed") {
    text = item.review;
  }
  return typeof text === "string" ? text.trim() : "";
}

function summarizeCodexItem(item, phase) {
  if (!item || typeof item !== "object") return null;
  const type = String(item.type || "");

  if (type === "reasoning") {
    let txt = typeof item.text === "string" ? item.text : "";
    if (!txt && Array.isArray(item.summary)) {
      txt = item.summary
        .map((s) => {
          if (typeof s === "string") return s;
          if (s && typeof s === "object") {
            return s.text || s.summary_text || s.content || "";
          }
          return "";
        })
        .filter(Boolean)
        .join(" ");
    } else if (!txt && typeof item.summary === "string") {
      txt = item.summary;
    } else if (!txt && Array.isArray(item.content)) {
      txt = item.content
        .map((c) => (typeof c === "string" ? c : c?.text || ""))
        .filter(Boolean)
        .join(" ");
    }
    if (!txt) return null;
    return {
      kind: "think",
      label: "THINK",
      text: String(txt).trim(),
      summary: `Thinking: ${compactText(txt, 90)}`,
    };
  }

  if (type === "command_execution" || type === "commandExecution") {
    const rawCmd = String(item.command || "").trim();
    const cmdText = rawCmd.length > 600 ? `${rawCmd.slice(0, 599)}…` : rawCmd;
    const cmdShort = compactText(rawCmd, 110);
    if (phase === "started") {
      return {
        kind: "tool",
        label: "CMD▶",
        text: `$ ${cmdText}`,
        summary: `Running: ${cmdShort}`,
        isTool: true,
      };
    }
    const exitCodeVal =
      item.exit_code !== undefined && item.exit_code !== null
        ? item.exit_code
        : item.exitCode !== undefined && item.exitCode !== null
          ? item.exitCode
          : null;
    const exitPart = exitCodeVal !== null ? ` [exit=${exitCodeVal}]` : "";
    const rawOut = item.aggregated_output ?? item.aggregatedOutput ?? "";
    const outSnippet = rawOut
      ? `\n${String(rawOut).trim().slice(-1200)}`
      : "";
    return {
      kind: exitCodeVal && exitCodeVal !== 0 ? "warn" : "tool",
      label: "CMD✓",
      text: `$ ${cmdText}${exitPart}${outSnippet}`,
      summary: `Finished${exitPart}: ${cmdShort}`,
      isTool: false,
    };
  }

  if (type === "file_change" || type === "fileChange") {
    const changes = Array.isArray(item.changes)
      ? item.changes
          .map((c) => {
            if (typeof c === "string") return c;
            if (c && typeof c === "object") {
              const kindStr =
                typeof c.kind === "string"
                  ? c.kind
                  : c.kind?.type || "edit";
              return `${kindStr}:${c.path || ""}`;
            }
            return "";
          })
          .filter(Boolean)
          .join(", ")
      : compactText(JSON.stringify(item), 180);
    return {
      kind: "tool",
      label: "FILE",
      text: changes || "(file change)",
      summary: `File change: ${compactText(changes || "(file change)", 90)}`,
      isTool: phase === "started" || phase === "completed",
    };
  }

  if (
    type === "mcp_tool_call" ||
    type === "mcpToolCall" ||
    type === "web_search" ||
    type === "webSearch" ||
    type === "function_call" ||
    type === "dynamicToolCall"
  ) {
    const rawTool = String(item.tool || item.name || type);
    const server = item.server ? String(item.server) : "";
    const toolLabel =
      server && !rawTool.startsWith(`${server}.`) ? `${server}.${rawTool}` : rawTool;
    const cls = classifyToolCall(toolLabel, Boolean(server));
    const detail = item.query || formatToolInput(toolLabel, item.arguments ?? item.input, 260);

    if (phase === "started") {
      return {
        kind: "tool",
        label: cls.label,
        text: `${toolLabel}${detail ? ` ${detail}` : ""}`,
        summary: `${cls.label === "SPAWN" ? "Spawn" : cls.label === "FOLLOW" ? "Follow-up" : cls.label === "STEER" ? "Steer" : "Tool"} ${toolLabel}${detail ? `: ${compactText(detail, 70)}` : ""}`,
        isTool: true,
      };
    }

    if (item.error) {
      const errMsg =
        typeof item.error === "string"
          ? item.error
          : item.error?.message || JSON.stringify(item.error);
      return {
        kind: "warn",
        label: "M-ERR",
        text: `${toolLabel}: ${compactText(errMsg, 600)}`,
        summary: `${toolLabel} error: ${compactText(errMsg, 75)}`,
        isTool: false,
      };
    }

    const resVal =
      item.result !== undefined
        ? item.result
        : item.output !== undefined
          ? item.output
          : item.contentItems !== undefined
            ? { content: item.contentItems }
            : undefined;
    if (resVal !== undefined && resVal !== null) {
      const resSnippet = formatToolResultSnippet(resVal, 900);
      return {
        kind: "tool",
        label: "M-OK",
        text: `${toolLabel}${resSnippet ? `: ${resSnippet}` : ""}`,
        summary: `${toolLabel} completed${resSnippet ? `: ${compactText(resSnippet, 75)}` : ""}`,
        isTool: false,
      };
    }

    return {
      kind: "tool",
      label: type === "web_search" || type === "webSearch" ? "TOOL" : "M-OK",
      text: `${toolLabel}${detail ? ` ${detail}` : ""}`,
      summary: `${toolLabel}${detail ? `: ${compactText(detail, 70)}` : ""}`,
      isTool: false,
    };
  }

  if (type === "collabAgentToolCall") {
    const toolName = String(item.tool || "collab");
    const promptPart = item.prompt ? `: ${compactText(item.prompt, 180)}` : "";
    return {
      kind: "tool",
      label: toolName === "spawnAgent" ? "SPAWN" : "TOOL",
      text: `collab.${toolName}${promptPart}`,
      summary: `Collab ${toolName}${promptPart ? `: ${compactText(item.prompt, 70)}` : ""}`,
      isTool: phase === "started",
    };
  }

  const txt = readCodexItemText(item, phase);
  if (txt) {
    return {
      kind: "text",
      label: "MSG",
      text: txt,
      summary: compactText(txt, 100),
      agentText: txt,
    };
  }

  if (type === "error") {
    const msg = String(item.message || "").trim();
    if (!msg) return null;
    return {
      kind: "warn",
      label: "WARN",
      text: msg,
      summary: compactText(msg, 95),
    };
  }

  return null;
}

export function createStreamParser(agent, { onRawMessage } = {}) {
  const protocol = getProvider(agent)?.parserProtocol ?? "claude-stream-json";
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let stdoutBuffer = "";
  let grokJsonFallback = "";
  let stderrBuffer = "";
  const state = {
    sessionId: "",
    model: "",
    effort: "",
    serviceTier: "",
    finalText: "",
    lastAssistantText: "",
    isError: false,
    terminalStatus: null,
    hasTerminalResult: false,
    needsInput: false,
    timedOut: false,
    protocolError: "",
    usage: null,
    costUsd: null,
    toolCount: 0,
  };
  let hasAssistantModel = false;

  function handleCodexLine(ev, emit) {
    // Codex app-server JSON-RPC responses & notifications
    if (ev && typeof ev === "object" && ("method" in ev || ("id" in ev && !("type" in ev)))) {
      if (!ev.method) {
        // JSON-RPC response handled by runner controller
        const resModel = ev.result?.model || ev.result?.thread?.model;
        if (typeof resModel === "string" && resModel.trim()) {
          state.model = resModel.trim();
        }
        const resEffort = ev.result?.reasoningEffort || ev.result?.thread?.reasoningEffort;
        if (typeof resEffort === "string" && resEffort.trim()) {
          state.effort = resEffort.trim();
        }
        const resServiceTier = ev.result?.serviceTier || ev.result?.thread?.serviceTier;
        if (typeof resServiceTier === "string" && resServiceTier.trim()) {
          state.serviceTier = resServiceTier.trim();
        }
        const resThreadId = ev.result?.thread?.id || ev.result?.threadId;
        if (typeof resThreadId === "string" && resThreadId.trim() && !state.sessionId) {
          state.sessionId = resThreadId.trim();
        }
        return;
      }

      const method = String(ev.method);
      const params = ev.params && typeof ev.params === "object" ? ev.params : {};

      if (method === "thread/started") {
        const tid = params.thread?.id || params.threadId;
        if (typeof tid === "string" && tid.trim()) {
          state.sessionId = tid.trim();
        }
        const tm = params.thread?.model;
        if (typeof tm === "string" && tm.trim()) {
          state.model = tm.trim();
        }
        const tst = params.thread?.serviceTier || params.serviceTier;
        if (typeof tst === "string" && tst.trim()) {
          state.serviceTier = tst.trim();
        }
        emit({
          kind: "system",
          label: "INIT",
          text: `Codex thread started (${state.sessionId || "ephemeral"})`,
          summary: "Thread started",
        });
        return;
      }

      if (method === "turn/started") {
        emit({
          kind: "system",
          label: "TURN",
          text: "Turn started — reasoning & inspecting...",
          summary: "Turn started",
        });
        return;
      }

      if (method === "item/started" || method === "item/completed") {
        const phase = method === "item/started" ? "started" : "completed";
        const parsed = summarizeCodexItem(params.item, phase);
        if (!parsed) return;
        if (parsed.isTool) state.toolCount += 1;
        if (parsed.agentText) {
          state.lastAssistantText = parsed.agentText;
          state.finalText = parsed.agentText;
        }
        emit(parsed);
        return;
      }

      if (method === "thread/tokenUsage/updated") {
        const total = params.tokenUsage?.total;
        if (total && typeof total === "object") {
          state.usage = {
            inputTokens: total.inputTokens ?? 0,
            cachedInputTokens: total.cachedInputTokens ?? 0,
            outputTokens: total.outputTokens ?? 0,
            reasoningTokens: total.reasoningOutputTokens ?? 0,
          };
        }
        return;
      }

      if (method === "turn/completed") {
        const turn = params.turn && typeof params.turn === "object" ? params.turn : {};
        const turnStatus = String(turn.status || "completed").toLowerCase();
        if (Array.isArray(turn.items)) {
          for (const it of turn.items) {
            const text = readCodexItemText(it);
            if (text) {
              state.lastAssistantText = text;
              state.finalText = text;
            }
          }
        }
        if (turnStatus === "failed") {
          const errMsg = turn.error?.message || turn.error || "Codex turn failed";
          state.isError = true;
          emit({
            kind: "error",
            label: "ERR",
            text: String(errMsg),
            summary: `Error: ${compactText(String(errMsg), 90)}`,
          });
          return;
        }
        if (turnStatus === "interrupted") {
          emit({
            kind: "system",
            label: "INTERRUPT",
            text: "Turn interrupted for live steering redirect...",
            summary: "Turn interrupted",
          });
          return;
        }
        const u = state.usage;
        const usageStr = u
          ? `in=${u.inputTokens} (cached=${u.cachedInputTokens}) out=${u.outputTokens} reason=${u.reasoningTokens}`
          : "completed";
        emit({
          kind: "final",
          label: "DONE",
          text: `Turn completed (${usageStr})`,
          summary: `Turn completed (${usageStr})`,
        });
        return;
      }

      if (method === "error" || method === "turn/failed") {
        const msg = params.error?.message || params.message || JSON.stringify(params);
        if (params.willRetry !== true) {
          state.isError = true;
        }
        emit({
          kind: params.willRetry === true ? "warn" : "error",
          label: params.willRetry === true ? "WARN" : "ERR",
          text: String(msg),
          summary: `${params.willRetry === true ? "Warning" : "Error"}: ${compactText(String(msg), 90)}`,
        });
        return;
      }

      if (method === "mcpServer/startupStatus/updated" && params.status === "failed") {
        const errMsg = params.error || params.failureReason || "failed to start";
        emit({
          kind: "warn",
          label: "WARN",
          text: `MCP server ${params.name || "?"}: ${compactText(String(errMsg), 220)}`,
          summary: `MCP ${params.name || "?"} failed`,
        });
      }
      return;
    }

    if (ev.type === "thread.started") {
      if (ev.thread_id) state.sessionId = ev.thread_id;
      emit({
        kind: "system",
        label: "INIT",
        text: `Codex thread started (${state.sessionId || "ephemeral"})`,
        summary: "Thread started",
      });
      return;
    }

    if (ev.type === "turn.started") {
      emit({
        kind: "system",
        label: "TURN",
        text: "Turn started — reasoning & inspecting...",
        summary: "Turn started",
      });
      return;
    }

    if (ev.type === "item.started" || ev.type === "item.completed") {
      const phase = ev.type === "item.started" ? "started" : "completed";
      const parsed = summarizeCodexItem(ev.item, phase);
      if (!parsed) return;
      if (parsed.isTool) state.toolCount += 1;
      if (parsed.agentText) {
        state.lastAssistantText = parsed.agentText;
        state.finalText = parsed.agentText;
      }
      emit(parsed);
      return;
    }

    if (ev.type === "turn.completed") {
      if (ev.usage) {
        if (!state.usage) {
          state.usage = {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          };
        }
        state.usage.inputTokens += ev.usage.input_tokens ?? 0;
        state.usage.cachedInputTokens += ev.usage.cached_input_tokens ?? 0;
        state.usage.outputTokens += ev.usage.output_tokens ?? 0;
        state.usage.reasoningTokens += ev.usage.reasoning_output_tokens ?? 0;
      }
      const u = state.usage;
      const usageStr = u
        ? `in=${u.inputTokens} (cached=${u.cachedInputTokens}) out=${u.outputTokens} reason=${u.reasoningTokens}`
        : "completed";
      emit({
        kind: "final",
        label: "DONE",
        text: `Turn completed (${usageStr})`,
        summary: `Turn completed (${usageStr})`,
      });
      return;
    }

    if (ev.type === "turn.failed" || ev.type === "error") {
      const msg = ev.error?.message || ev.message || JSON.stringify(ev);
      state.isError = true;
      emit({
        kind: "error",
        label: "ERR",
        text: String(msg),
        summary: `Error: ${compactText(msg, 90)}`,
      });
    }
  }

  function handleClaudeLine(ev, emit) {
    if (typeof ev.session_id === "string" && ev.session_id) {
      state.sessionId = ev.session_id;
    }

    if (ev.type === "system") {
      if (ev.subtype === "init") {
        const initModel = typeof ev.model === "string" ? ev.model.trim() : "";
        if (initModel && initModel !== "<synthetic>" && !state.model) {
          state.model = initModel;
        }
        emit({
          kind: "system",
          label: "INIT",
          text: `Claude session initialized (${state.sessionId || "new"})`,
          summary: "Session initialized",
        });
      } else if (ev.subtype === "informational" && ev.content) {
        emit({
          kind: "warn",
          label: "INFO",
          text: compactText(ev.content, 240),
          summary: compactText(ev.content, 95),
        });
      }
      return;
    }

    if (ev.type === "assistant" && ev.message) {
      const msgModel =
        ev.message.model !== undefined && ev.message.model !== null
          ? String(ev.message.model).trim()
          : "";
      if (
        ev.is_api_error_message !== true &&
        msgModel &&
        msgModel !== "<synthetic>"
      ) {
        state.model = msgModel;
        hasAssistantModel = true;
      }
      const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && block.thinking) {
          emit({
            kind: "think",
            label: "THINK",
            text: String(block.thinking).trim(),
            summary: `Thinking: ${compactText(block.thinking, 90)}`,
          });
        } else if (block.type === "tool_use") {
          state.toolCount += 1;
          const tName = block.name || "tool";
          const cls = classifyToolCall(tName, false);
          const detail = formatToolInput(tName, block.input, 320);
          emit({
            kind: "tool",
            label: cls.label,
            text: `${tName}${detail ? ` ${detail}` : ""}`,
            summary: `${cls.label === "SPAWN" ? "Spawn" : cls.label === "FOLLOW" ? "Follow-up" : "Tool"} ${tName}${detail ? `: ${compactText(detail, 70)}` : ""}`,
          });
        } else if (block.type === "text" && block.text) {
          const txt = String(block.text).trim();
          if (txt) {
            state.lastAssistantText = txt;
            emit({
              kind: "text",
              label: "MSG",
              text: txt,
              summary: compactText(txt, 100),
            });
          }
        }
      }
      return;
    }

    if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
      for (const block of ev.message.content) {
        if (block && block.type === "tool_result") {
          const contentStr =
            typeof block.content === "string"
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((c) => {
                      if (typeof c === "string") return c;
                      if (c && typeof c === "object") return c.text || "";
                      return "";
                    })
                    .filter(Boolean)
                    .join(" ")
                : "";
          const trimmedResult = contentStr.trim();
          if (trimmedResult) {
            emit({
              kind: block.is_error ? "warn" : "tool",
              label: block.is_error ? "T-ERR" : "T-OK",
              text: trimmedResult.length > 1000 ? `${trimmedResult.slice(0, 999)}…` : trimmedResult,
              summary: `Tool result: ${compactText(trimmedResult, 85)}`,
            });
          }
        }
      }
      return;
    }

    if (ev.type === "result") {
      state.isError = Boolean(ev.is_error);
      if (typeof ev.result === "string" && ev.result.trim()) {
        state.finalText = ev.result.trim();
      } else if (state.lastAssistantText) {
        state.finalText = state.lastAssistantText;
      }
      if (
        ev.modelUsage &&
        typeof ev.modelUsage === "object" &&
        (!state.model || !hasAssistantModel)
      ) {
        for (const [key, entry] of Object.entries(ev.modelUsage)) {
          const cleanKey = String(key || "").trim();
          if (!cleanKey || cleanKey === "<synthetic>") continue;
          const canonical =
            typeof entry?.canonicalModel === "string"
              ? entry.canonicalModel.trim()
              : "";
          const candidate =
            canonical && canonical !== "<synthetic>" ? canonical : cleanKey;
          if (candidate) {
            state.model = candidate;
            break;
          }
        }
      }
      if (typeof ev.total_cost_usd === "number") {
        state.costUsd = ev.total_cost_usd;
      } else if (ev.modelUsage && typeof ev.modelUsage === "object") {
        let summed = 0;
        let hasCost = false;
        for (const entry of Object.values(ev.modelUsage)) {
          const val = entry?.costUSD ?? entry?.cost_usd;
          if (typeof val === "number" && Number.isFinite(val)) {
            summed += val;
            hasCost = true;
          }
        }
        if (hasCost) state.costUsd = summed;
      }
      if (ev.usage) {
        state.usage = {
          inputTokens: ev.usage.input_tokens ?? 0,
          cachedInputTokens: ev.usage.cache_read_input_tokens ?? 0,
          outputTokens: ev.usage.output_tokens ?? 0,
          reasoningTokens: ev.usage.output_tokens_details?.thinking_tokens ?? 0,
        };
      }
      const costPart =
        typeof state.costUsd === "number" ? ` cost=$${state.costUsd.toFixed(4)}` : "";
      emit({
        kind: state.isError ? "error" : "final",
        label: state.isError ? "FAIL" : "DONE",
        text: `Result ${ev.subtype || "completed"} (turns=${ev.num_turns ?? 1}${costPart})`,
        summary: `Completed (turns=${ev.num_turns ?? 1}${costPart})`,
      });
    }
  }


  function show(emit, kind, label, text) {
    emit({ kind, label, text, summary: compactText(text, 100) });
  }

  function messageText(value) {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(messageText).join("");
    return typeof value?.text === "string" ? value.text : "";
  }

  function errorText(error, fallback) {
    return messageText(error?.message ?? error?.reason ?? error) ||
      (error && typeof error === "object" ? JSON.stringify(error) : fallback);
  }

  function fail(emit, message, label = "FAIL") {
    state.isError = true;
    state.terminalStatus = "failed";
    state.protocolError = message;
    show(emit, "error", label, message);
  }

  function captureSession(ev) {
    state.sessionId = ev.sessionId || ev.session_id || ev.sessionID || ev.session?.id || state.sessionId;
    const model = ev.model || ev.session?.model;
    const modelId = typeof model === "string" ? model : model?.modelId;
    if (modelId) {
      state.model = model?.providerId && !modelId.startsWith(model.providerId + "/")
        ? model.providerId + "/" + modelId : modelId;
    }
  }

  function readUsage(usage, accumulate = false) {
    if (!usage || typeof usage !== "object") return;
    const fields = {
      inputTokens: [usage.inputTokens, usage.input_tokens, usage.prompt_tokens],
      cachedInputTokens: [usage.cachedInputTokens, usage.cacheReadTokens, usage.cache_read_tokens,
        usage.cached_input_tokens, usage.cache_read_input_tokens, usage.prompt_tokens_details?.cached_tokens],
      outputTokens: [usage.outputTokens, usage.output_tokens, usage.completion_tokens],
      reasoningTokens: [usage.reasoningTokens, usage.reasoningOutputTokens, usage.thinking_tokens,
        usage.reasoning_tokens, usage.reasoning_output_tokens, usage.completion_tokens_details?.reasoning_tokens,
        usage.output_tokens_details?.thinking_tokens],
    };
    if (protocol === "grok-jsonl") {
      for (const [key, values] of Object.entries({
        totalTokens: [usage.totalTokens, usage.total_tokens],
        cacheCreationInputTokens: [usage.cache_creation_input_tokens],
      })) {
        if (values.some(Number.isFinite) || (accumulate && Number.isFinite(state.usage?.[key]))) fields[key] = values;
      }
    }
    const counts = Object.entries(fields).map(([key, values]) => [key, values.find(Number.isFinite)]);
    if (!counts.some(([, value]) => value !== undefined)) return;
    state.usage = Object.fromEntries(counts.map(([key, value]) =>
      [key, (accumulate ? state.usage?.[key] ?? 0 : 0) + (value ?? 0)],
    ));
  }

  const toolNames = new Map();

  function recordTool(id, name) {
    if (id != null && toolNames.has(id)) return false;
    if (id != null) toolNames.set(id, name);
    state.toolCount += 1;
    return true;
  }

  function showTool(emit, name, input, hasServer = false) {
    const detail = formatToolInput(name, input, 260);
    show(emit, "tool", classifyToolCall(name, hasServer).label, detail ? name + " " + detail : name);
  }

  function showToolResult(emit, name, result, failed) {
    const detail = formatToolResultSnippet(result);
    show(emit, failed ? "warn" : "tool", failed ? "T-ERR" : "T-OK", detail ? name + ": " + detail : name);
  }

  function showThinking(emit, value) {
    const text = messageText(value);
    if (text) show(emit, "think", "THINK", text);
  }

  function handleAgyLine(ev, emit) {
    if (ev.event === "error" || ev.type === "error") {
      fail(emit, errorText(ev.error || ev.message, "Antigravity CLI error"));
      return;
    }
    if (ev.event === "init") {
      state.sessionId = ev.conversation_id || state.sessionId;
      state.model = ev.init?.model || state.model;
      show(emit, "system", "INIT", "Antigravity CLI session initialized");
      return;
    }
    if (ev.event === "step_update") {
      const su = ev.step_update || ev;
      state.sessionId ||= su.conversation_id || "";
      readUsage(su.usage);
      showThinking(emit, su.thinking || su.thought);
      if (su.step_type === "agent_response") {
        const text = messageText(su.text_delta || su.text);
        if (text) {
          state.lastAssistantText += text;
          show(emit, "text", "MSG", text);
        }
      } else if (su.step_type === "tool" || su.tool_name || su.tool_info) {
        const info = su.tool_info || {};
        const name = su.tool_name || info.name || "tool";
        const phase = String(su.state || "").toUpperCase();
        recordTool(su.step_index, name);
        if (phase === "ACTIVE") showTool(emit, name, info.parameters ?? info.input ?? su.input);
        if (phase === "DONE") showToolResult(emit, name, info.result, false);
        if (phase === "ERROR") showToolResult(emit, name, errorText(info.error, "Tool failed"), true);
      }
      return;
    }
    if (ev.event !== "result") return;
    const res = ev.result || ev;
    state.sessionId = res.conversation_id || state.sessionId;
    readUsage(res.usage);
    state.finalText = messageText(res.response) || state.lastAssistantText;
    if (res.finished_reason === "print_timeout") {
      state.timedOut = true;
      fail(emit, errorText(res.error, "Antigravity CLI print_timeout"), "TIMEOUT");
      return;
    }
    const status = String(res.status || "").toUpperCase();
    switch (status) {
      case "SUCCESS":
        state.isError = false;
        state.terminalStatus = "done";
        state.protocolError = "";
        if (Array.isArray(res.denied_actions) && res.denied_actions.length) show(emit, "warn", "DENIED", "Antigravity CLI denied actions: " +
          res.denied_actions.map((action) => action?.display_name || action?.action || String(action)).join(", "));
        show(emit, "final", "DONE", "Antigravity CLI completed");
        break;
      case "CANCELED":
      case "INTERRUPTED":
        state.isError = true;
        state.terminalStatus = "stopped";
        show(emit, "warn", "STOP", "Antigravity CLI " + status.toLowerCase());
        break;
      case "WAITING":
        state.isError = true;
        state.terminalStatus = "failed";
        state.needsInput = true;
        show(emit, "warn", "WAIT", "Antigravity CLI needs input");
        break;
      default:
        fail(emit, errorText(res.error, "Antigravity CLI result: " + (status || "unknown status")));
    }
  }

  function applyProtocolStop(emit, provider, reason) {
    const status = String(reason?.kind ?? reason ?? "").toLowerCase();
    if (status === "timeout") {
      state.timedOut = true;
      fail(emit, provider + " timed out", "TIMEOUT");
      return true;
    }
    if (["canceled", "cancelled"].includes(status)) {
      state.terminalStatus = "stopped";
      show(emit, "warn", "STOP", provider + " cancelled");
      return true;
    }
    return false;
  }

  const minimaxTextById = new Map();

  function handleMinimaxLine(ev, emit) {
    if (ev.schemaVersion != null && ev.schemaVersion !== 1) return;
    const type = ev.type || ev.event;
    switch (type) {
      case "exec.started":
      case "session.started":
      case "session.resumed":
        captureSession(ev);
        show(emit, "system", "INIT", "MiniMax " + type);
        break;
      case "turn.started":
        show(emit, "system", "TURN", "MiniMax turn started");
        break;
      case "item.started":
      case "item.updated":
      case "item.completed": {
        const item = ev.item || ev;
        const id = item.id ?? item.callId ?? item.call_id ?? ev.itemId;
        const delta = messageText(item.contentDelta ?? item.textDelta ?? item.text_delta ?? item.delta ?? ev.delta);
        if (["reasoning", "thinking", "agent_message", "assistant_message", "message"].includes(item.type)) {
          const previous = minimaxTextById.get(id) || "";
          const text = messageText(item.text ?? item.content ?? item.thinking ?? item.summary) || previous + delta;
          if (id != null && text) minimaxTextById.set(id, text);
          if (item.type === "reasoning" || item.type === "thinking") {
            if (text !== previous) showThinking(emit, delta || text);
          } else if (text) {
            state.lastAssistantText = text;
            if (text !== previous) show(emit, "text", "MSG", delta || text);
          }
        } else if (["tool_call", "command_execution", "mcp_tool_call", "file_change"].includes(item.type)) {
          const call = item.toolCall || item;
          const rawName = call.tool || call.name || call.toolName || item.type;
          const name = call.server ? call.server + "." + rawName : rawName;
          if (recordTool(id ?? call.id, name)) {
            const input = call.input ?? call.arguments ?? (call.command ? { command: call.command } : call.changes);
            showTool(emit, name, input, Boolean(call.server));
          }
          if (type === "item.completed") {
            showToolResult(emit, name, call.error ?? call.result ?? call.output,
              Boolean(call.error) || ["failed", "error"].includes(call.status) || Boolean(call.exitCode ?? call.exit_code));
          }
        }
        break;
      }
      case "turn.completed":
        captureSession(ev);
        if (ev.turn) captureSession(ev.turn);
        readUsage(ev.usage ?? ev.turn?.usage, true);
        applyProtocolStop(emit, "MiniMax", ev.status ?? ev.turn?.status ?? ev.reason ?? ev.turn?.reason);
        break;
      case "turn.failed":
      case "exec.failed":
      case "error":
        if (!applyProtocolStop(emit, "MiniMax", ev.status ?? ev.turn?.status ?? ev.reason ?? ev.turn?.reason ?? ev.error?.code)) {
          fail(emit, errorText(ev.error || ev.message || ev.turn?.error, "MiniMax " + type));
        }
        break;
      case "exec.result":
      case "exec.completed": {
        const res = ev.result && typeof ev.result === "object" ? ev.result : ev;
        captureSession(ev);
        captureSession(res);
        readUsage(res.usage ?? ev.usage);
        const output = res.output ?? ev.output;
        state.finalText = messageText(res.result || res.finalMessage || res.text || res.answer ||
          (typeof ev.result === "string" ? ev.result : ev.finalMessage || ev.text)) ||
          (output && typeof output === "object" ? JSON.stringify(output, null, 2) : messageText(output));
        const status = String(res.status ?? ev.status ?? "").toLowerCase();
        if (applyProtocolStop(emit, "MiniMax", status || res.reason || ev.reason) || state.timedOut || state.terminalStatus === "stopped") break;
        const error = res.error || ev.error;
        if (state.isError || error || (res.ok ?? ev.ok) === false ||
            (status && !["success", "succeeded", "completed", "done", "ok"].includes(status))) {
          fail(emit, errorText(error, state.protocolError || "MiniMax execution failed" + (status ? ": " + status : "")));
        } else {
          state.terminalStatus = "done";
          show(emit, "final", "DONE", "MiniMax completed");
        }
        break;
      }
    }
  }

  function handleDshLine(ev, emit) {
    switch (ev.type) {
      case "session":
        captureSession(ev);
        show(emit, "system", "INIT", "DeepSeek Harness session initialized");
        break;
      case "status":
        if (ev.phase === "turn_start") show(emit, "system", "TURN", "DeepSeek Harness turn started");
        if (ev.phase === "step_start") show(emit, "system", "STEP", "DeepSeek Harness step " + ev.step);
        if (ev.phase === "step_end") readUsage(ev.usage, true);
        if (applyProtocolStop(emit, "DeepSeek Harness", ev.reason ?? ev.status)) break;
        if (ev.phase === "turn_end" && ev.reason?.kind !== "completed") {
          show(emit, "warn", "TURN", "DeepSeek Harness turn ended: " + (ev.reason?.kind || "unknown"));
        }
        break;
      case "thinking":
        showThinking(emit, ev.text);
        break;
      case "text":
        if (ev.text) {
          state.lastAssistantText = ev.text;
          show(emit, "text", "MSG", ev.text);
        }
        break;
      case "tool_call":
        recordTool(ev.callId, ev.tool);
        showTool(emit, ev.tool || "tool", ev.input);
        break;
      case "tool_result":
        showToolResult(emit, toolNames.get(ev.callId) || ev.callId || "tool", ev.error ?? ev.result, ev.status === "error");
        break;
      case "final":
        captureSession(ev);
        state.finalText = messageText(ev.text);
        if (applyProtocolStop(emit, "DeepSeek Harness", ev.reason ?? ev.status) || state.timedOut || state.terminalStatus === "stopped") break;
        if (ev.reason?.kind === "completed") {
          state.terminalStatus = "done";
          show(emit, "final", "DONE", "DeepSeek Harness completed");
        } else if (["aborted", "interrupted"].includes(ev.reason?.kind)) {
          state.isError = true;
          state.terminalStatus = "stopped";
          show(emit, "warn", "STOP", "DeepSeek Harness " + ev.reason.kind);
        } else {
          fail(emit, errorText(ev.reason?.error ?? ev.reason?.message,
            "DeepSeek Harness turn ended: " + (ev.reason?.kind || "unknown")));
        }
        break;
      case "error":
        if (!applyProtocolStop(emit, "DeepSeek Harness", ev.reason ?? ev.status ?? ev.error?.code)) {
          fail(emit, errorText(ev.message ?? ev.error, "DeepSeek Harness error"));
        }
        break;
    }
  }

  let grokStepText = "";

  function showGrokText(emit, value, step = false) {
    const text = messageText(value);
    if (!text) return;
    state.lastAssistantText += text;
    if (step) grokStepText += text;
    show(emit, "text", "MSG", text);
  }

  function reportGrokToolCall(emit, call) {
    const id = call.toolCallId ?? call.id ?? call.callId;
    const name = call.toolName || call.title || call.name || "tool";
    if (recordTool(id, name)) showTool(emit, name, call.rawInput ?? call.input ?? call.args ?? call.arguments);
    return name;
  }

  function finishGrok(emit, reason) {
    state.hasTerminalResult = true;
    if (applyProtocolStop(emit, "Grok CLI", reason) || state.isError) return;
    state.terminalStatus = "done";
    show(emit, "final", "DONE", "Grok CLI completed");
  }

  function handleGrokLine(ev, emit) {
    captureSession(ev);
    switch (ev.type) {
      case "step_start":
        grokStepText = "";
        break;
      case "thought":
        showThinking(emit, ev.data ?? ev.text ?? ev.thought);
        break;
      case "text":
        showGrokText(emit, ev.data ?? ev.text, true);
        break;
      case "tool_call":
        reportGrokToolCall(emit, ev);
        break;
      case "tool_use": {
        const call = ev.toolCall ?? ev;
        const name = reportGrokToolCall(emit, call);
        const result = ev.toolResult;
        if (result != null) showToolResult(emit, name,
          result.error ?? result.output ?? result.result ?? result.content ?? result,
          Boolean(result.error || result.isError || result.is_error || ["error", "failed"].includes(result.status)));
        break;
      }
      case "tool_call_update":
        if (["completed", "failed", "error"].includes(ev.status)) {
          showToolResult(emit, toolNames.get(ev.toolCallId) || ev.toolName || ev.title || ev.name || "tool",
            ev.rawOutput ?? ev.content ?? ev.output, ev.status !== "completed");
        }
        break;
      case "usage":
        readUsage(ev.usage, true);
        break;
      case "step_finish":
        readUsage(ev.usage, true);
        state.hasTerminalResult = true;
        if (ev.finishReason === "stop") {
          state.finalText ||= grokStepText || state.lastAssistantText;
          finishGrok(emit, ev.finishReason);
        } else {
          applyProtocolStop(emit, "Grok CLI", ev.finishReason ?? ev.status);
        }
        break;
      case "end":
        readUsage(ev.usage, false);
        state.finalText ||= state.lastAssistantText;
        finishGrok(emit, ev.stopReason ?? ev.stop_reason ?? ev.status);
        break;
      case "result":
        readUsage(ev.usage, false);
        state.finalText = messageText(ev.result) || state.finalText || state.lastAssistantText;
        if (ev.is_error || String(ev.subtype ?? "").startsWith("error")) {
          fail(emit, errorText(ev.message ?? ev.error ?? ev.result, "Grok Build execution failed"));
        }
        finishGrok(emit, ev.stop_reason ?? ev.stopReason ?? ev.status);
        break;
      case "assistant":
      case "user": {
        const content = ev.message?.content ?? ev.content;
        for (const block of Array.isArray(content) ? content : [{ type: "text", text: content }]) {
          if (block?.type === "tool_use") reportGrokToolCall(emit, block);
          else if (block?.type === "tool_result") {
            showToolResult(emit, toolNames.get(block.tool_use_id) || "tool", block.content, Boolean(block.is_error));
          } else if (ev.type === "assistant") {
            if (block?.type === "text") showGrokText(emit, block.text);
            else if (block?.type === "thinking") showThinking(emit, block.thinking);
          }
        }
        break;
      }
      case "error":
        state.hasTerminalResult = true;
        if (!applyProtocolStop(emit, "Grok CLI", ev.stopReason ?? ev.stop_reason ?? ev.reason ?? ev.status)) {
          fail(emit, errorText(ev.message || ev.error, "Grok CLI error"));
        }
        break;
      case "timeout":
      case "cancelled":
      case "canceled":
        finishGrok(emit, ev.type);
        break;
      default:
        if (!ev.type && typeof ev.text === "string" && typeof ev.stopReason === "string") {
          showThinking(emit, ev.thought);
          showGrokText(emit, ev.text);
          state.finalText = ev.text;
          readUsage(ev.usage, false);
          finishGrok(emit, ev.stopReason);
        }
    }
  }

  function handleKimiLine(ev, emit) {
    if (ev.role === "meta") {
      const type = String(ev.type || "");
      if (type === "system.version") {
        show(emit, "system", "INIT", ("Kimi Code " + (ev.version || "")).trim());
      } else if (type === "session.resume_hint") {
        captureSession(ev);
        show(emit, "system", "SESSION", "Kimi Code session ready to resume");
      } else if (type === "turn.step.retrying") {
        show(emit, "warn", "RETRY", errorText(ev.content || ev.message, "Kimi Code is retrying"));
      } else if (/(?:^|[._])error(?:[._]|$)/i.test(type) || ev.error) {
        fail(emit, errorText(ev.error || ev.content || ev.message, type || "Kimi Code error"));
      }
    } else if (ev.role === "assistant") {
      showThinking(emit, ev.reasoning_content || ev.thinking);
      const calls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
      for (const call of calls) {
        const name = call.function?.name || call.name || "tool";
        if (recordTool(call.id, name)) showTool(emit, name, call.function?.arguments ?? call.arguments);
      }
      const text = messageText(ev.content);
      if (text) {
        if (calls.length === 0) state.finalText = state.lastAssistantText = text;
        show(emit, "text", "MSG", text);
      }
    } else if (ev.role === "tool") {
      showToolResult(emit, toolNames.get(ev.tool_call_id) || ev.name || ev.tool_call_id || "tool",
        ev.error ?? ev.content, Boolean(ev.error || ev.is_error || ev.status === "error"));
    }
    readUsage(ev.usage ?? ev.token_usage ?? ev.message?.usage, true);
  }

  const handlers = {
    "claude-stream-json": handleClaudeLine,
    "codex-jsonl": handleCodexLine,
    "agy-stream-json": handleAgyLine,
    "minimax-stream-json": handleMinimaxLine,
    "dsh-jsonl": handleDshLine,
    "kimi-stream-json": handleKimiLine,
    "grok-jsonl": handleGrokLine,
  };
  const handleEvent = handlers[protocol] || handleClaudeLine;

  function handleStdoutLine(line, emit) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    if (trimmed.startsWith("{")) {
      try { ev = JSON.parse(trimmed); } catch { /* Non-JSON CLI output. */ }
    }
    if (!ev || typeof ev !== "object") {
      if (protocol === "codex-jsonl") readCodexBanner(trimmed);
      show(emit, "text", "OUT", trimmed);
      return;
    }
    try { onRawMessage?.(ev); } catch { /* Ignore raw observer callback errors. */ }
    handleEvent(ev, emit);
  }

  function handleStdoutRecord(line, emit) {
    if (protocol === "grok-jsonl") {
      // A single JSON result may be pretty-printed; normal NDJSON stays streaming.
      if (!grokJsonFallback && line.trim() === "{") {
        grokJsonFallback = line + "\n";
        return;
      }
      if (grokJsonFallback) {
        if (grokJsonFallback.length + line.length > 256 * 1024) {
          grokJsonFallback = "";
        } else {
          grokJsonFallback += line + "\n";
          const indent = grokJsonFallback.match(/^[ \t]*/)[0];
          if (line.trimEnd() === indent + "}") {
            const record = grokJsonFallback;
            grokJsonFallback = "";
            handleStdoutLine(record, emit);
          }
          return;
        }
      }
    }
    handleStdoutLine(line, emit);
  }

  function readCodexBanner(line) {
    const sm = line.match(/session id:\s*([0-9a-f-]{36})/i);
    if (sm) state.sessionId = sm[1];
    const mm = line.match(/^model:\s*(.+)$/i);
    if (mm) state.model = mm[1].trim();
  }

  function feedStdout(chunk, emit) {
    const text =
      Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)
        ? stdoutDecoder.write(chunk)
        : String(chunk ?? "");
    stdoutBuffer += text;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      handleStdoutRecord(line, emit);
    }
  }

  function feedStderr(chunk, emit) {
    const text =
      Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)
        ? stderrDecoder.write(chunk)
        : String(chunk ?? "");
    stderrBuffer += text;
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (protocol === "codex-jsonl") {
        readCodexBanner(trimmed);
        if (trimmed === "Reading additional input from stdin...") continue;
        if (trimmed.includes("mcp.figma.com") && trimmed.includes("AuthRequired")) continue;
      }
      if (/error|fatal|failed|exception|denied/i.test(trimmed)) {
        emit({
          kind: "warn",
          label: "STDERR",
          text: compactText(trimmed, 300),
          summary: `stderr: ${compactText(trimmed, 85)}`,
        });
      }
    }
  }

  function flush(emit) {
    const remOut = stdoutDecoder.end();
    if (remOut) stdoutBuffer += remOut;
    if (stdoutBuffer.trim()) {
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = "";
      for (const line of lines) {
        if (!line.trim()) continue;
        handleStdoutRecord(line, emit);
      }
    } else {
      stdoutBuffer = "";
    }
    if (grokJsonFallback) {
      handleStdoutLine(grokJsonFallback, emit);
      grokJsonFallback = "";
    }
    const remErr = stderrDecoder.end();
    if (remErr) stderrBuffer += remErr;
    if (stderrBuffer.trim()) {
      feedStderr("\n", emit);
    } else {
      stderrBuffer = "";
    }
  }

  return {
    feedStdout,
    feedStderr,
    flush,
    getState: () => ({ ...state }),
  };
}
