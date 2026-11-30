import { StringDecoder } from "node:string_decoder";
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
  if (
    base.startsWith("external_swarm_") ||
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

  if (type === "agent_message" || type === "agentMessage") {
    const txt = String(item.text || "").trim();
    if (!txt) return null;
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
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let stdoutBuffer = "";
  let stderrBuffer = "";
  const state = {
    sessionId: "",
    model: "",
    effort: "",
    serviceTier: "",
    finalText: "",
    lastAssistantText: "",
    isError: false,
    usage: null,
    costUsd: null,
    toolCount: 0,
  };
  let hasAssistantModel = false;

  function handleCodexLine(line, emit) {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (!trimmed.startsWith("{")) {
      const sm = trimmed.match(/session id:\s*([0-9a-f-]{36})/i);
      if (sm) state.sessionId = sm[1];
      const mm = trimmed.match(/^model:\s*(.+)$/i);
      if (mm) state.model = mm[1].trim();
      emit({
        kind: "text",
        label: "OUT",
        text: trimmed,
        summary: compactText(trimmed, 95),
      });
      return;
    }

    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      emit({
        kind: "text",
        label: "OUT",
        text: trimmed,
        summary: compactText(trimmed, 95),
      });
      return;
    }

    if (typeof onRawMessage === "function") {
      try {
        onRawMessage(ev);
      } catch {
        // Ignore raw observer callback errors.
      }
    }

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
            if ((it?.type === "agentMessage" || it?.type === "agent_message") && typeof it.text === "string" && it.text.trim()) {
              state.lastAssistantText = it.text.trim();
              state.finalText = it.text.trim();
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

  function handleClaudeLine(line, emit) {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (!trimmed.startsWith("{")) {
      emit({
        kind: "text",
        label: "OUT",
        text: trimmed,
        summary: compactText(trimmed, 95),
      });
      return;
    }

    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      emit({
        kind: "text",
        label: "OUT",
        text: trimmed,
        summary: compactText(trimmed, 95),
      });
      return;
    }

    if (typeof onRawMessage === "function") {
      try {
        onRawMessage(ev);
      } catch {
        // Ignore raw observer callback errors.
      }
    }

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

  function feedStdout(chunk, emit) {
    const text =
      Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)
        ? stdoutDecoder.write(chunk)
        : String(chunk ?? "");
    stdoutBuffer += text;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (agent === "codex") handleCodexLine(line, emit);
      else handleClaudeLine(line, emit);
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
      if (agent === "codex") {
        const sm = trimmed.match(/session id:\s*([0-9a-f-]{36})/i);
        if (sm) state.sessionId = sm[1];
        const mm = trimmed.match(/^\s*model:\s*(.+)$/i);
        if (mm) state.model = mm[1].trim();
      }
      if (trimmed === "Reading additional input from stdin...") continue;
      if (trimmed.includes("mcp.figma.com") && trimmed.includes("AuthRequired")) continue;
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
        if (agent === "codex") handleCodexLine(line, emit);
        else handleClaudeLine(line, emit);
      }
    } else {
      stdoutBuffer = "";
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
