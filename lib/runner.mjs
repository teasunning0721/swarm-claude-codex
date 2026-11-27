import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createStreamParser } from "./parsers.mjs";
import {
  findClaudeBin,
  findCodexBin,
  getHostConfigPaths,
  getPluginRoot,
  getRunsDir,
  getSwarmRoot,
  needsShellForBin,
} from "./paths.mjs";
import {
  DEFAULT_TIMEOUT_SEC,
  appendEvent,
  compactText,
  createRun,
  isPidAlive,
  isValidConversationId,
  isValidRunId,
  readRun,
  readSettings,
  runDir,
  updateRun,
  writeJsonAtomic,
} from "./store.mjs";

export { DEFAULT_TIMEOUT_SEC };
export const DEFAULT_MAX_DELEGATION_DEPTH = 4;
export const UNLIMITED_MCP_TOOL_TIMEOUT_SEC = 86400;
export const VALID_AGENTS = new Set(["claude", "codex"]);
export const VALID_MODES = new Set(["readonly", "write", "review"]);
export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const MAX_SET_TIMEOUT_MS = 2147483000;

export function getDefaultTimeoutSec(env = process.env) {
  const raw = env?.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const parsed = Number.parseFloat(String(raw));
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_TIMEOUT_SEC;
}

export function resolveRunTimeout(options = {}, env = process.env, swarmRoot = "") {
  const hasExplicitTimeout =
    options.timeoutSec !== undefined &&
    options.timeoutSec !== null &&
    options.timeoutSec !== "";
  const noTimeoutRequested = options.noTimeout === true;

  if (options.noTimeout !== undefined && typeof options.noTimeout !== "boolean") {
    throw new Error(`Invalid noTimeout value: ${options.noTimeout}`);
  }
  if (noTimeoutRequested && hasExplicitTimeout) {
    throw new Error("Cannot specify both timeoutSec and noTimeout.");
  }
  if (noTimeoutRequested) {
    return {
      timeoutSec: null,
      noTimeout: true,
      timeoutSource: "explicit-disabled",
    };
  }
  if (hasExplicitTimeout) {
    if (typeof options.timeoutSec === "boolean") {
      throw new Error(`Invalid timeoutSec value: ${options.timeoutSec}`);
    }
    const parsed = Number(options.timeoutSec);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Invalid timeoutSec value: ${options.timeoutSec}`);
    }
    return {
      timeoutSec: parsed,
      noTimeout: false,
      timeoutSource: "explicit",
    };
  }

  const settings = readSettings({
    swarmRoot,
    runsDir: options.runsDir || "",
    env,
  });
  if (!settings.autoTimeoutEnabled) {
    return {
      timeoutSec: null,
      noTimeout: true,
      timeoutSource: "default",
    };
  }
  return {
    timeoutSec: settings.defaultTimeoutSec,
    noTimeout: false,
    timeoutSource: "default",
  };
}

const CLAUDE_MCP_ALLOWED_TOOLS = [
  "mcp__external_swarm__external_swarm_spawn",
  "mcp__external_swarm__external_swarm_followup",
  "mcp__external_swarm__external_swarm_status",
  "mcp__external_swarm__external_swarm_list",
  "mcp__external_swarm__external_swarm_kill",
  "mcp__external_swarm__external_swarm_settings",
].join(",");

const CLAUDE_READONLY_ALLOWED_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
].join(",");

const CLAUDE_READONLY_DISALLOWED_TOOLS = [
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "PowerShell",
].join(",");

function mergeCommaTools(...lists) {
  const seen = new Set();
  for (const raw of lists) {
    for (const item of String(raw || "").split(",")) {
      const trimmed = item.trim();
      if (trimmed) seen.add(trimmed);
    }
  }
  return Array.from(seen).join(",");
}

export function getMaxDelegationDepth(env = process.env) {
  const raw = env?.AGY_MAX_DELEGATION_DEPTH;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const parsed = Number.parseInt(String(raw), 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return DEFAULT_MAX_DELEGATION_DEPTH;
}

function tomlStr(value) {
  return JSON.stringify(String(value));
}

function tomlInlineTable(obj) {
  const entries = Object.entries(obj || {}).filter(
    ([, v]) => v !== undefined && v !== null && String(v) !== "",
  );
  return `{${entries.map(([k, v]) => `${k}=${tomlStr(v)}`).join(",")}}`;
}

function parseTomlStringToken(rawValue) {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"""')) {
    let i = 3;
    let foundClose = -1;
    while (i < trimmed.length) {
      if (trimmed[i] === "\\") {
        i += 2;
        continue;
      }
      if (trimmed.startsWith('"""', i)) {
        let end = i + 3;
        while (end < trimmed.length && trimmed[end] === '"' && end - (i + 3) < 2) {
          end += 1;
        }
        foundClose = end;
        break;
      }
      i += 1;
    }
    if (foundClose < 0) return "";
    const rest = trimmed.slice(foundClose).trim();
    if (rest && !rest.startsWith("#")) return "";
    const inner = trimmed.slice(3, foundClose - 3);
    const jsonReady = inner.replace(/\\.|"/g, (m) => (m === '"' ? '\\"' : m));
    try {
      const parsed = JSON.parse(`"${jsonReady}"`);
      return typeof parsed === "string" ? parsed : "";
    } catch {
      return inner;
    }
  }
  if (trimmed.startsWith("'''")) {
    const closeIdx = trimmed.indexOf("'''", 3);
    if (closeIdx < 0) return "";
    let closeEnd = closeIdx + 3;
    while (closeEnd < trimmed.length && trimmed[closeEnd] === "'" && closeEnd - (closeIdx + 3) < 2) {
      closeEnd += 1;
    }
    const rest = trimmed.slice(closeEnd).trim();
    if (rest && !rest.startsWith("#")) return "";
    return trimmed.slice(3, closeEnd - 3);
  }
  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const rest = trimmed.slice(i + 1).trim();
        if (rest && !rest.startsWith("#")) return "";
        try {
          const parsed = JSON.parse(trimmed.slice(0, i + 1));
          return typeof parsed === "string" ? parsed : "";
        } catch {
          return "";
        }
      }
    }
    return "";
  }
  if (trimmed.startsWith("'")) {
    const closeIdx = trimmed.indexOf("'", 1);
    if (closeIdx < 0) return "";
    const rest = trimmed.slice(closeIdx + 1).trim();
    if (rest && !rest.startsWith("#")) return "";
    return trimmed.slice(1, closeIdx);
  }
  return "";
}

function advanceTomlLineState(line, initialState) {
  let multilineMode = initialState.multilineMode;
  let bracketDepth = initialState.bracketDepth;
  let i = 0;
  while (i < line.length) {
    if (multilineMode === '"') {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        i += 3;
        while (i < line.length && line[i] === '"') i += 1;
        multilineMode = null;
        continue;
      }
      i += 1;
      continue;
    }
    if (multilineMode === "'") {
      if (line.startsWith("'''", i)) {
        i += 3;
        while (i < line.length && line[i] === "'") i += 1;
        multilineMode = null;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = line[i];
    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      multilineMode = '"';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      multilineMode = "'";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < line.length && line[i] !== "'") {
        i += 1;
      }
      if (i < line.length && line[i] === "'") i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    }
    i += 1;
  }
  return { multilineMode, bracketDepth };
}

function parseTopLevelTomlStrings(tomlText, targetKeys) {
  const result = {};
  const lines = String(tomlText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  let lineState = { multilineMode: null, bracketDepth: 0 };

  for (const rawLine of lines) {
    if (lineState.multilineMode === null && lineState.bracketDepth === 0) {
      const trimmed = rawLine.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        if (trimmed.startsWith("[")) break;

        const eqIdx = trimmed.indexOf("=");
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim().replace(/^['"]|['"]$/g, "");
          if (targetKeys.has(key)) {
            const value = parseTomlStringToken(trimmed.slice(eqIdx + 1));
            if (value) {
              result[key] = value;
            }
          }
        }
      }
    }
    lineState = advanceTomlLineState(rawLine, lineState);
  }
  return result;
}

function expandTildePath(rawPath, env = process.env, homeDir = "") {
  const s = String(rawPath || "");
  if (!s) return s;
  if (s === "~") {
    return homeDir || env?.HOME || env?.USERPROFILE || os.homedir();
  }
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    const baseHome = homeDir || env?.HOME || env?.USERPROFILE || os.homedir();
    return path.join(baseHome, s.slice(2));
  }
  return s;
}

function readCatalogSlugs(catalogPath) {
  try {
    if (!catalogPath || !fs.existsSync(catalogPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    const slugs = new Set();
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.models)
        ? parsed.models
        : parsed?.models && typeof parsed.models === "object"
          ? Object.entries(parsed.models).map(([k, v]) =>
              v && typeof v === "object" ? { slug: v.slug || v.id || k } : k,
            )
          : [];
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) {
        slugs.add(entry.trim());
      } else if (entry && typeof entry === "object") {
        const id = entry.slug || entry.id || entry.model || entry.name;
        if (typeof id === "string" && id.trim()) {
          slugs.add(id.trim());
        }
      }
    }
    return slugs;
  } catch {
    return null;
  }
}

export function resolveCodexReviewModelFromHostConfig(
  env = process.env,
  platform = process.platform,
  homeDir = "",
) {
  try {
    const resolvedHome =
      homeDir || env?.HOME || env?.USERPROFILE || os.homedir();
    const { codexConfig } = getHostConfigPaths(env, platform, resolvedHome);
    if (!codexConfig || !fs.existsSync(codexConfig)) return "";
    const tomlText = fs.readFileSync(codexConfig, "utf8");
    const parsed = parseTopLevelTomlStrings(
      tomlText,
      new Set(["model", "review_model", "model_provider", "model_catalog_json"]),
    );
    const model = parsed.model || "";
    if (!model) return "";

    const reviewModel = parsed.review_model || "";
    const modelProvider = parsed.model_provider || "";
    const catalogRaw = parsed.model_catalog_json || "";

    const hasCustomProvider = Boolean(
      modelProvider && modelProvider.toLowerCase() !== "openai",
    );
    if (!hasCustomProvider && !catalogRaw) {
      return "";
    }

    if (catalogRaw) {
      const expandedCatalog = expandTildePath(catalogRaw, env, resolvedHome);
      const catalogPath = path.isAbsolute(expandedCatalog)
        ? expandedCatalog
        : path.resolve(path.dirname(codexConfig), expandedCatalog);
      const slugs = readCatalogSlugs(catalogPath);
      if (slugs && slugs.size > 0) {
        if (slugs.has(model) && (!reviewModel || !slugs.has(reviewModel))) {
          return model;
        }
        return "";
      }
    }

    if (hasCustomProvider && !reviewModel) {
      return model;
    }

    return "";
  } catch {
    return "";
  }
}

function buildMcpEnv(agent, context = {}) {
  const envSrc = context.env || process.env;
  const mcpEnv = {};
  if (context.parentRunId) {
    mcpEnv.EXTERNAL_SWARM_PARENT_RUN_ID = String(context.parentRunId);
  }
  if (context.rootRunId || context.parentRunId) {
    mcpEnv.EXTERNAL_SWARM_ROOT_RUN_ID = String(
      context.rootRunId || context.parentRunId,
    );
  }
  if (context.caller || agent) {
    mcpEnv.EXTERNAL_SWARM_CALLER = String(context.caller || agent);
  }
  if (context.depth !== undefined && context.depth !== null) {
    mcpEnv.AGY_DELEGATION_DEPTH = String(context.depth);
  }
  const convId =
    context.conversationId ||
    envSrc?.EXTERNAL_SWARM_CONVERSATION_ID ||
    envSrc?.ANTIGRAVITY_CONVERSATION_ID ||
    "";
  if (isValidConversationId(convId)) {
    mcpEnv.EXTERNAL_SWARM_CONVERSATION_ID = String(convId).trim();
  }
  const swarmRoot = context.swarmRoot || getSwarmRoot(envSrc);
  if (swarmRoot) {
    mcpEnv.AGY_SWARM_CONSOLE_DIR = String(swarmRoot);
  }
  for (const key of [
    "CLAUDE_BIN",
    "CODEX_BIN",
    "AGY_MAX_DELEGATION_DEPTH",
    "EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC",
    "EXTERNAL_SWARM_AUTO_TIMEOUT",
  ]) {
    const val = envSrc?.[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      mcpEnv[key] = String(val);
    }
  }
  return mcpEnv;
}

export function buildMcpInjectionArgs(agent, context = {}) {
  if (context.injectMcp === false) return [];
  const serverPath =
    context.mcpServerPath || path.join(getPluginRoot(), "lib", "mcp-server.mjs");
  if (!fs.existsSync(serverPath)) {
    return [];
  }

  const nodeBin = context.nodeBin || process.execPath;
  const mcpEnv = buildMcpEnv(agent, context);

  if (agent === "claude") {
    const config = {
      mcpServers: {
        external_swarm: {
          type: "stdio",
          command: nodeBin,
          args: [serverPath],
          env: mcpEnv,
        },
      },
    };
    const args = [
      "--mcp-config",
      context.mcpConfigPath || JSON.stringify(config),
    ];
    if (context.autoAllowMcpTools !== false) {
      args.push("--allowedTools", CLAUDE_MCP_ALLOWED_TOOLS);
    }
    return args;
  }

  if (agent === "codex") {
    const envSrc = context.env || process.env;
    const settings = context.swarmRoot
      ? readSettings({ swarmRoot: context.swarmRoot, env: envSrc })
      : null;
    const isUnlimited =
      context.noTimeout === true ||
      (context.timeoutSec == null && settings && !settings.autoTimeoutEnabled);
    const defaultTimeout = settings
      ? settings.defaultTimeoutSec
      : getDefaultTimeoutSec(envSrc);
    const rawTimeout = Number(context.timeoutSec || defaultTimeout);
    const toolTimeoutSec = isUnlimited
      ? UNLIMITED_MCP_TOOL_TIMEOUT_SEC
      : Math.max(
          600,
          Math.ceil(
            (Number.isFinite(rawTimeout) && rawTimeout > 0
              ? rawTimeout
              : defaultTimeout) + 60,
          ),
        );
    return [
      "-c",
      `mcp_servers.external_swarm.command=${tomlStr(nodeBin)}`,
      "-c",
      `mcp_servers.external_swarm.args=[${tomlStr(serverPath)}]`,
      "-c",
      `mcp_servers.external_swarm.env=${tomlInlineTable(mcpEnv)}`,
      "-c",
      "mcp_servers.external_swarm.enabled=true",
      "-c",
      "mcp_servers.external_swarm.startup_timeout_sec=30",
      "-c",
      `mcp_servers.external_swarm.tool_timeout_sec=${toolTimeoutSec}`,
      "-c",
      'mcp_servers.external_swarm.default_tools_approval_mode="auto"',
    ];
  }

  return [];
}

function resolveBinOrThrow(agent, opts) {
  if (opts.bin) return opts.bin;
  const env = opts.env || process.env;
  if (agent === "claude") {
    const found = findClaudeBin(env);
    if (!found) {
      throw new Error(
        "Unable to locate claude executable. Ensure Claude Code is installed or set CLAUDE_BIN.",
      );
    }
    return found.bin;
  }
  const found = findCodexBin(env);
  if (!found) {
    throw new Error(
      "Unable to locate codex executable. Ensure Codex CLI is installed or set CODEX_BIN.",
    );
  }
  return found.bin;
}

export function buildClaudeInvocation(opts = {}) {
  const mode = opts.mode || "readonly";
  let finalPrompt = String(opts.prompt || "");
  if (mode === "review") {
    if (opts.base && opts.uncommitted) {
      throw new Error("Cannot specify both --base and --uncommitted in review mode.");
    }
    const scopeHint = opts.base
      ? `Review the repository changes against base ref "${opts.base}".`
      : "Review the current uncommitted repository changes (and recent relevant diff if clean).";
    finalPrompt = finalPrompt
      ? `${scopeHint} Focus on bugs, regressions, edge cases, and architecture.\n\nAdditional instructions:\n${finalPrompt}`
      : `${scopeHint} Focus on bugs, regressions, edge cases, and architecture. Be concise and cite file paths and lines.`;
  }

  const isReadOnlyMode = !opts.dangerFullAccess && mode !== "write";
  const permissionMode = opts.dangerFullAccess
    ? "bypassPermissions"
    : mode === "write"
      ? "acceptEdits"
      : "dontAsk";

  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permissionMode,
  ];

  if (opts.model) {
    args.push("--model", opts.model);
  }
  if (opts.effort) {
    args.push("--effort", opts.effort);
  }
  if (opts.resume) {
    args.push("--resume", opts.resume);
  }
  if (isReadOnlyMode) {
    args.push("--disallowedTools", CLAUDE_READONLY_DISALLOWED_TOOLS);
  }

  const mcpArgs = Array.isArray(opts.mcpArgs)
    ? [...opts.mcpArgs]
    : buildMcpInjectionArgs("claude", opts.mcpContext || opts);
  if (isReadOnlyMode) {
    const allowedIdx = mcpArgs.indexOf("--allowedTools");
    if (allowedIdx >= 0 && allowedIdx + 1 < mcpArgs.length) {
      mcpArgs[allowedIdx + 1] = mergeCommaTools(
        CLAUDE_READONLY_ALLOWED_TOOLS,
        mcpArgs[allowedIdx + 1],
      );
    } else {
      const eqIdx = mcpArgs.findIndex((a) => String(a).startsWith("--allowedTools="));
      if (eqIdx >= 0) {
        const existing = String(mcpArgs[eqIdx]).slice("--allowedTools=".length);
        mcpArgs[eqIdx] = `--allowedTools=${mergeCommaTools(
          CLAUDE_READONLY_ALLOWED_TOOLS,
          existing,
        )}`;
      } else {
        mcpArgs.push("--allowedTools", CLAUDE_READONLY_ALLOWED_TOOLS);
      }
    }
  }
  if (mcpArgs.length > 0) {
    args.push(...mcpArgs);
  }

  return {
    bin: resolveBinOrThrow("claude", opts),
    args,
    stdinText: finalPrompt,
    tempOutputFile: "",
  };
}

export function buildCodexInvocation(opts = {}) {
  const mode = opts.mode || "readonly";
  const prompt = String(opts.prompt || "");
  if (opts.base && opts.uncommitted) {
    throw new Error("Cannot specify both --base and --uncommitted in review mode.");
  }

  const tempOutputFile = path.join(
    opts.tempDir || os.tmpdir(),
    `agy-codex-out-${process.pid}-${crypto.randomUUID()}.txt`,
  );

  const mcpArgs = Array.isArray(opts.mcpArgs)
    ? opts.mcpArgs
    : buildMcpInjectionArgs("codex", opts.mcpContext || opts);

  const args = ["exec"];
  let stdinText = null;

  if (opts.resume) {
    args.push(
      "resume",
      "--json",
      "--disable",
      "hooks",
      "--skip-git-repo-check",
      "-o",
      tempOutputFile,
    );
    if (opts.dangerFullAccess) {
      args.push("-c", 'sandbox_mode="danger-full-access"');
    } else if (mode === "write") {
      args.push("-c", 'sandbox_mode="workspace-write"');
    } else {
      args.push("-c", 'sandbox_mode="read-only"');
    }
    if (opts.model) {
      args.push("-m", opts.model);
    }
    if (opts.effort) {
      args.push("-c", `model_reasoning_effort="${opts.effort}"`);
    }
    if (mcpArgs.length > 0) {
      args.push(...mcpArgs);
    }
    args.push(opts.resume);
    if (prompt) {
      args.push("-");
      stdinText = prompt;
    }
  } else if (mode === "review") {
    const hasScopedFlag = Boolean(opts.base || opts.uncommitted);
    if (hasScopedFlag && prompt) {
      // `codex exec review` rejects combining --base/--uncommitted with a prompt.
      // Route to `codex exec -s read-only` with synthesized review instructions.
      const scopeHint = opts.base
        ? `Review the repository changes against base ref "${opts.base}".`
        : "Review the current uncommitted repository changes.";
      const sandbox = opts.dangerFullAccess ? "danger-full-access" : "read-only";
      args.push(
        "--json",
        "--disable",
        "hooks",
        "-s",
        sandbox,
        "--skip-git-repo-check",
        "-C",
        opts.cwd || process.cwd(),
        "-o",
        tempOutputFile,
      );
      if (opts.model) {
        args.push("-m", opts.model);
      }
      if (opts.effort) {
        args.push("-c", `model_reasoning_effort="${opts.effort}"`);
      }
      if (mcpArgs.length > 0) {
        args.push(...mcpArgs);
      }
      args.push("-");
      stdinText = `${scopeHint} Focus on bugs, regressions, edge cases, and architecture.\n\nAdditional instructions:\n${prompt}`;
    } else {
      args.push(
        "review",
        "--json",
        "--disable",
        "hooks",
        "--skip-git-repo-check",
        "-o",
        tempOutputFile,
      );
      if (opts.dangerFullAccess) {
        args.push("-c", 'sandbox_mode="danger-full-access"');
      }
      if (opts.base) {
        args.push("--base", opts.base);
      } else if (opts.uncommitted || !prompt) {
        args.push("--uncommitted");
      }
      const effectiveReviewModel = opts.reviewModel || opts.model;
      if (opts.model) {
        args.push("-m", opts.model);
      }
      if (effectiveReviewModel) {
        args.push("-c", `review_model=${tomlStr(effectiveReviewModel)}`);
      }
      if (opts.effort) {
        args.push("-c", `model_reasoning_effort="${opts.effort}"`);
      }
      if (mcpArgs.length > 0) {
        args.push(...mcpArgs);
      }
      if (prompt) {
        args.push("-");
        stdinText = prompt;
      }
    }
  } else {
    const sandbox = opts.dangerFullAccess
      ? "danger-full-access"
      : mode === "write"
        ? "workspace-write"
        : "read-only";
    args.push(
      "--json",
      "--disable",
      "hooks",
      "-s",
      sandbox,
      "--skip-git-repo-check",
      "-C",
      opts.cwd || process.cwd(),
      "-o",
      tempOutputFile,
    );
    if (opts.model) {
      args.push("-m", opts.model);
    }
    if (opts.effort) {
      args.push("-c", `model_reasoning_effort="${opts.effort}"`);
    }
    if (mcpArgs.length > 0) {
      args.push(...mcpArgs);
    }
    if (prompt) {
      args.push("-");
      stdinText = prompt;
    }
  }

  return {
    bin: resolveBinOrThrow("codex", opts),
    args,
    stdinText,
    tempOutputFile,
  };
}

function quoteCmdBin(bin) {
  const s = String(bin);
  if (/[\r\n\0"]/.test(s)) {
    throw new Error(
      "Executable path contains unsupported characters for Windows .cmd/.bat shim.",
    );
  }
  return `"${s}"`;
}

function escapeCmdMeta(value) {
  return value.replace(/([()%!^"<>&|])/g, "^$1");
}

function quoteCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n\0]/.test(s)) {
    throw new Error(
      "CLI argument contains unsupported CR/LF/NUL character for Windows .cmd/.bat shim.",
    );
  }
  // Quote for CRT / CommandLineToArgvW, then double-escape cmd.exe metacharacters
  // (including % and ") so `cmd.exe /d /s /c` and `.cmd` `%*` forwarding preserve literal values.
  const quoted = `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  return escapeCmdMeta(escapeCmdMeta(quoted));
}

function terminateChildTree(child) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    return;
  }

  let signaledGroup = false;
  try {
    process.kill(-pid, "SIGTERM");
    signaledGroup = true;
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (!isPidAlive(pid)) return;
    try {
      if (signaledGroup) {
        try {
          process.kill(-pid, "SIGKILL");
          return;
        } catch {
          // fallback below
        }
      }
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 3000).unref();
}

function scheduleLongTimeout(callback, delayMs) {
  let cancelled = false;
  let timer = null;
  let remaining = delayMs;

  function step() {
    if (cancelled) return;
    const chunk = Math.min(remaining, MAX_SET_TIMEOUT_MS);
    remaining -= chunk;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) return;
      if (remaining > 0) {
        step();
      } else {
        callback();
      }
    }, chunk);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  step();

  return {
    cancel() {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

function launchSubprocess({
  bin,
  args,
  cwd,
  env,
  stdinText,
  timeoutMs,
  shouldTimeoutNow,
  signal,
  onStdout,
  onStderr,
}) {
  if (signal?.aborted) {
    return {
      pid: null,
      promise: Promise.resolve({
        exitCode: 1,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        stdout: "",
        stderr: "Aborted before launch.",
      }),
    };
  }

  const startedAt = Date.now();
  const hasStdin = stdinText !== null && stdinText !== undefined;
  const stdio = [hasStdin ? "pipe" : "ignore", "pipe", "pipe"];
  const useCmdShim = needsShellForBin(bin, process.platform);

  let child;
  try {
    if (useCmdShim) {
      const cmdLine = [quoteCmdBin(bin), ...args.map(quoteCmdArg)].join(" ");
      const comSpec = env?.ComSpec || process.env.ComSpec || "cmd.exe";
      child = spawn(comSpec, ["/d", "/s", "/c", `"${cmdLine}"`], {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio,
      });
    } else {
      child = spawn(bin, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio,
      });
    }
  } catch (err) {
    return {
      pid: null,
      promise: Promise.resolve({
        exitCode: 1,
        timedOut: false,
        aborted: false,
        durationMs: 0,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      }),
    };
  }

  if (hasStdin && child.stdin) {
    child.stdin.on("error", () => {});
    try {
      child.stdin.end(String(stdinText), "utf8");
    } catch {
      // ignore closed stdin errors
    }
  }

  let stdout = "";
  let stderr = "";
  let timedOut = false;

  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (onStdout) onStdout(chunk);
    });
  }

  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (onStderr) onStderr(chunk);
    });
  }

  const promise = new Promise((resolve) => {
    let settled = false;
    let aborted = false;
    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      terminateChildTree(child);
    };
    let timerHandle = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timerHandle) {
        timerHandle.cancel();
        timerHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // ignore
        }
      }
      resolve(res);
    };

    if (
      timeoutMs !== null &&
      timeoutMs !== undefined &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0
    ) {
      timerHandle = scheduleLongTimeout(() => {
        if (settled) return;
        if (typeof shouldTimeoutNow === "function" && !shouldTimeoutNow()) {
          return;
        }
        timedOut = true;
        terminateChildTree(child);
      }, timeoutMs);
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (err) => {
      finish({
        exitCode: 1,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });

    child.on("close", (code) => {
      finish({
        exitCode: timedOut ? 124 : (code ?? 1),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    });
  });

  return { pid: child.pid ?? null, promise };
}

function tailLines(text, maxLines = 15) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  return lines.slice(-maxLines).join("\n");
}

function buildMcpConfigFileIfNeeded(agent, runMeta, depth, swarmRoot, opts, runsDir) {
  const mcpServerPath =
    opts.mcpServerPath || path.join(getPluginRoot(), "lib", "mcp-server.mjs");
  if (opts.injectMcp === false || !fs.existsSync(mcpServerPath)) {
    return { injected: false, mcpContext: { injectMcp: false } };
  }

  const mcpContext = {
    injectMcp: true,
    mcpServerPath,
    autoAllowMcpTools: opts.autoAllowMcpTools,
    nodeBin: opts.nodeBin,
    env: opts.env || process.env,
    parentRunId: runMeta.runId,
    rootRunId: runMeta.rootRunId,
    conversationId: runMeta.conversationId || "",
    caller: agent,
    depth: depth + 1,
    swarmRoot,
    timeoutSec: opts.timeoutSec,
    noTimeout: Boolean(opts.noTimeout),
  };

  if (agent === "claude") {
    const configPath = path.join(runDir(runMeta.runId, runsDir), "mcp-config.json");
    const configPayload = {
      mcpServers: {
        external_swarm: {
          type: "stdio",
          command: opts.nodeBin || process.execPath,
          args: [mcpServerPath],
          env: buildMcpEnv(agent, mcpContext),
        },
      },
    };
    writeJsonAtomic(configPath, configPayload);
    mcpContext.mcpConfigPath = configPath;
  }

  return { injected: true, mcpContext };
}

export async function spawnRun(options = {}) {
  const agent = String(options.agent || "").trim().toLowerCase();
  if (!VALID_AGENTS.has(agent)) {
    throw new Error(`Unsupported agent "${options.agent}". Expected "claude" or "codex".`);
  }

  const mode = String(options.mode || "readonly").trim().toLowerCase();
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid --mode "${options.mode}". Expected readonly, write, or review.`);
  }

  const effort = String(options.effort || "").trim().toLowerCase();
  if (effort && !VALID_EFFORTS.has(effort)) {
    throw new Error(`Invalid --effort "${options.effort}". Expected low, medium, high, or xhigh.`);
  }

  if (options.base && options.uncommitted) {
    throw new Error("Cannot specify both --base and --uncommitted in review mode.");
  }

  const cwd = path.resolve(options.cwd || process.cwd());
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Target cwd directory does not exist: ${cwd}`);
  }

  const prompt = String(options.prompt || "");
  if (!prompt && mode !== "review" && !options.resume) {
    throw new Error("Prompt is required.");
  }

  const env = options.env || process.env;
  const runsDir = options.runsDir || getRunsDir(env);
  const swarmRoot = options.swarmRoot || path.dirname(path.resolve(runsDir));
  const resolvedTimeout = resolveRunTimeout(options, env, swarmRoot);
  const timeoutSec = resolvedTimeout.timeoutSec;
  const noTimeout = resolvedTimeout.noTimeout;

  const rawParentRunId =
    options.parentRunId !== undefined
      ? options.parentRunId
      : env.EXTERNAL_SWARM_PARENT_RUN_ID || null;
  const parentRunId = isValidRunId(rawParentRunId) ? rawParentRunId : null;
  const parentMeta = parentRunId
    ? readRun(parentRunId, { reconcileStale: false, runsDir })
    : null;

  const envDepth = Number.parseInt(String(env.AGY_DELEGATION_DEPTH || "0"), 10) || 0;
  const depth =
    Number.isInteger(options.depth) && options.depth >= 0
      ? options.depth
      : Math.max(
          envDepth,
          parentMeta && Number.isInteger(parentMeta.depth)
            ? parentMeta.depth + 1
            : parentRunId
              ? 1
              : 0,
        );

  const maxDepth = getMaxDelegationDepth(env);
  if (!options.bypassDepthGuard && depth >= maxDepth) {
    throw new Error(
      `Delegation recursion guard triggered (depth=${depth} >= ${maxDepth}).`,
    );
  }

  const resolvedBin = resolveBinOrThrow(agent, { ...options, env });

  const mcpServerPath =
    options.mcpServerPath || path.join(getPluginRoot(), "lib", "mcp-server.mjs");
  const mcpWillInject =
    options.injectMcp !== false && fs.existsSync(mcpServerPath);

  const rawConversationId =
    options.conversationId !== undefined &&
    options.conversationId !== null &&
    String(options.conversationId).trim() !== ""
      ? String(options.conversationId).trim()
      : parentMeta?.conversationId ||
        String(env.EXTERNAL_SWARM_CONVERSATION_ID || "").trim() ||
        String(env.ANTIGRAVITY_CONVERSATION_ID || "").trim() ||
        "";
  const conversationId = isValidConversationId(rawConversationId)
    ? rawConversationId
    : "";

  const runMeta = createRun({
    agent,
    model: options.model || "",
    effort,
    mode: options.dangerFullAccess ? `${mode}+full` : mode,
    cwd,
    title: options.title || "",
    prompt,
    resume: options.resume || "",
    conversationId,
    parentPid: process.pid,
    parentRunId,
    rootRunId:
      options.rootRunId ||
      parentMeta?.rootRunId ||
      parentRunId ||
      env.EXTERNAL_SWARM_ROOT_RUN_ID ||
      "",
    caller: options.caller || env.EXTERNAL_SWARM_CALLER || parentMeta?.agent || "cli",
    callerRunId: options.callerRunId ?? parentRunId,
    depth,
    mcpInjected: mcpWillInject,
    timeoutSec,
    noTimeout,
    runsDir,
  });

  const { mcpContext } = buildMcpConfigFileIfNeeded(
    agent,
    runMeta,
    depth,
    swarmRoot,
    { ...options, timeoutSec, noTimeout },
    runsDir,
  );

  const resolvedReviewModel =
    agent === "codex" && mode === "review" && !options.model && !options.reviewModel
      ? resolveCodexReviewModelFromHostConfig(env)
      : "";

  const invocationOpts = {
    ...options,
    bin: resolvedBin,
    mode,
    effort,
    cwd,
    prompt,
    reviewModel: options.reviewModel || resolvedReviewModel || "",
    mcpContext,
  };

  let invocation;
  try {
    invocation =
      agent === "claude"
        ? buildClaudeInvocation(invocationOpts)
        : buildCodexInvocation(invocationOpts);
  } catch (err) {
    updateRun(
      runMeta.runId,
      {
        status: "failed",
        finishedAt: Date.now(),
        lastEvent: compactText(err instanceof Error ? err.message : String(err), 120),
        stderrTail: err instanceof Error ? err.message : String(err),
      },
      { runsDir },
    );
    throw err;
  }

  const parser = createStreamParser(agent);

  const emitToStore = (ev) => {
    const appended = appendEvent(
      runMeta.runId,
      {
        kind: ev.kind,
        label: ev.label,
        text: ev.text,
      },
      { runsDir },
    );
    const st = parser.getState();
    updateRun(
      runMeta.runId,
      (curr) => {
        const patch = {
          sessionId: st.sessionId || curr.sessionId || runMeta.sessionId,
          resolvedModel: st.model || options.model || curr.resolvedModel || runMeta.resolvedModel,
          eventCount: (curr.eventCount || 0) + (appended ? 1 : 0),
          toolCount: st.toolCount,
          lastEvent: compactText(ev.summary || ev.text, 120),
        };
        if (st.usage) patch.usage = st.usage;
        if (st.costUsd !== null && st.costUsd !== undefined) patch.costUsd = st.costUsd;
        return patch;
      },
      { runsDir },
    );

    if (typeof options.onEvent === "function") {
      try {
        options.onEvent(ev, st);
      } catch {
        // Ignore observer callback errors.
      }
    }
  };

  const startAppended = appendEvent(
    runMeta.runId,
    {
      kind: "system",
      label: "START",
      text: `Spawning ${agent} (mode=${mode}, model=${options.model || "default"}, effort=${effort || "default"}, depth=${depth}, timeout=${noTimeout ? "infinite" : `${timeoutSec}s`})`,
    },
    { runsDir },
  );
  if (startAppended) {
    updateRun(
      runMeta.runId,
      (curr) => ({
        eventCount: (curr.eventCount || 0) + 1,
      }),
      { runsDir },
    );
  }

  const childEnv = {
    ...env,
    EXTERNAL_SWARM_PARENT_RUN_ID: runMeta.runId,
    EXTERNAL_SWARM_ROOT_RUN_ID: runMeta.rootRunId,
    EXTERNAL_SWARM_CALLER: agent,
    AGY_DELEGATION_DEPTH: String(depth + 1),
    AGY_SWARM_CONSOLE_DIR: swarmRoot,
  };
  if (runMeta.conversationId) {
    childEnv.EXTERNAL_SWARM_CONVERSATION_ID = runMeta.conversationId;
  }

  const spawned = launchSubprocess({
    bin: invocation.bin,
    args: invocation.args,
    cwd,
    env: childEnv,
    stdinText: invocation.stdinText,
    timeoutMs: noTimeout ? null : Math.round(timeoutSec * 1000),
    shouldTimeoutNow: () => {
      const fresh = readRun(runMeta.runId, { reconcileStale: false, runsDir });
      if (fresh?.noTimeout) {
        return false;
      }
      if (resolvedTimeout.timeoutSource === "default") {
        const currentSettings = readSettings({ swarmRoot, runsDir, env });
        if (!currentSettings.autoTimeoutEnabled) {
          const appended = appendEvent(
            runMeta.runId,
            {
              kind: "system",
              label: "TIMEOUT",
              text: "Auto-timeout disabled globally while running; continuing without timeout.",
            },
            { runsDir },
          );
          updateRun(
            runMeta.runId,
            (curr) => ({
              noTimeout: true,
              timeoutSec: null,
              eventCount: (curr.eventCount || 0) + (appended ? 1 : 0),
            }),
            { runsDir },
          );
          return false;
        }
      }
      return true;
    },
    signal: options.signal,
    onStdout: (chunk) => parser.feedStdout(chunk, emitToStore),
    onStderr: (chunk) => parser.feedStderr(chunk, emitToStore),
  });

  let activeMeta = runMeta;
  if (spawned.pid) {
    activeMeta =
      updateRun(
        runMeta.runId,
        {
          status: "running",
          pid: spawned.pid,
          lastEvent: `Running (PID ${spawned.pid})...`,
        },
        { runsDir },
      ) || runMeta;
  }

  const completionPromise = spawned.promise
    .then(async (procResult) => {
      parser.flush(emitToStore);
      const streamState = parser.getState();

      let finalText = streamState.finalText || streamState.lastAssistantText || "";
      if (
        agent === "codex" &&
        invocation.tempOutputFile &&
        fs.existsSync(invocation.tempOutputFile)
      ) {
        try {
          const fromFile = fs.readFileSync(invocation.tempOutputFile, "utf8").trim();
          if (fromFile) finalText = fromFile;
        } catch {
          // ignore
        } finally {
          try {
            fs.unlinkSync(invocation.tempOutputFile);
          } catch {
            // ignore
          }
        }
      }

      const wasAborted = Boolean(procResult.aborted || options.signal?.aborted);
      let latest = readRun(runMeta.runId, { reconcileStale: false, runsDir });
      if (!procResult.timedOut && !wasAborted && procResult.exitCode !== 0 && latest?.status !== "killed") {
        // Yield briefly so an external process calling killRun() finishes persisting status="killed"
        // after terminating the child PID, avoiding a cross-process race overwriting "killed" with "failed".
        await new Promise((r) => setTimeout(r, 80));
        latest = readRun(runMeta.runId, { reconcileStale: false, runsDir });
      }
      const wasKilled = !procResult.timedOut && (latest?.status === "killed" || wasAborted);
      const ok =
        !procResult.timedOut &&
        !wasKilled &&
        procResult.exitCode === 0 &&
        !streamState.isError;
      const stderrTail = ok ? "" : tailLines(procResult.stderr);

      const status = procResult.timedOut
        ? "timeout"
        : wasKilled
          ? "killed"
          : ok
            ? "done"
            : "failed";

      const patch = {
        status,
        finishedAt: latest?.finishedAt || Date.now(),
        durationMs: procResult.durationMs,
        exitCode: procResult.exitCode,
        timedOut: procResult.timedOut,
        sessionId: streamState.sessionId || options.resume || "",
        resolvedModel: streamState.model || options.model || "",
        toolCount: streamState.toolCount,
        usage: streamState.usage,
        costUsd: streamState.costUsd,
        finalTextPreview: compactText(finalText, 240),
        stderrTail,
      };
      if (!wasKilled) {
        patch.lastEvent = ok
          ? `Completed: ${compactText(finalText, 95) || "OK"}`
          : procResult.timedOut
            ? `Timed out after ${timeoutSec}s`
            : `Failed (exit=${procResult.exitCode}): ${compactText(stderrTail || finalText, 85)}`;
      } else if (wasAborted && latest?.status !== "killed") {
        patch.lastEvent = "Cancelled by caller";
      }

      const finalMeta = updateRun(runMeta.runId, patch, { runsDir }) || latest || activeMeta;

      return {
        ok,
        runId: runMeta.runId,
        rootRunId: runMeta.rootRunId,
        parentRunId: runMeta.parentRunId,
        conversationId: runMeta.conversationId || null,
        depth: runMeta.depth,
        pid: spawned.pid,
        agent,
        mode,
        cwd,
        model: options.model || streamState.model || "",
        sessionId: streamState.sessionId || options.resume || "",
        exitCode: procResult.exitCode,
        timedOut: procResult.timedOut,
        timeoutSec: finalMeta?.timeoutSec ?? timeoutSec,
        noTimeout: Boolean(finalMeta?.noTimeout ?? noTimeout),
        durationMs: procResult.durationMs,
        usage: streamState.usage,
        costUsd: streamState.costUsd,
        text: finalText,
        stderrTail,
        meta: finalMeta,
      };
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      const finalMeta = updateRun(
        runMeta.runId,
        {
          status: "failed",
          finishedAt: Date.now(),
          stderrTail: msg,
          lastEvent: `Failed: ${compactText(msg, 95)}`,
        },
        { runsDir },
      );
      return {
        ok: false,
        runId: runMeta.runId,
        rootRunId: runMeta.rootRunId,
        parentRunId: runMeta.parentRunId,
        conversationId: runMeta.conversationId || null,
        depth: runMeta.depth,
        pid: spawned.pid,
        agent,
        mode,
        cwd,
        model: options.model || "",
        sessionId: options.resume || "",
        exitCode: 1,
        timedOut: false,
        durationMs: 0,
        usage: null,
        costUsd: null,
        text: "",
        stderrTail: msg,
        meta: finalMeta || activeMeta,
      };
    });

  if (options.wait === false) {
    return {
      runId: runMeta.runId,
      rootRunId: runMeta.rootRunId,
      parentRunId: runMeta.parentRunId,
      conversationId: runMeta.conversationId || null,
      depth: runMeta.depth,
      pid: spawned.pid,
      meta: activeMeta,
      promise: completionPromise,
    };
  }

  const result = await completionPromise;
  return {
    ...result,
    promise: completionPromise,
  };
}

export async function followUpRun(runId, options = {}) {
  const env = options.env || process.env;
  const runsDir = options.runsDir || getRunsDir(env);
  const existing = readRun(runId, { reconcileStale: true, runsDir });
  if (!existing) {
    throw new Error(`Run not found: ${runId}`);
  }
  if (existing.status === "running" || existing.status === "starting") {
    throw new Error(
      `Run ${runId} is currently ${existing.status}; wait for it to finish or kill it before sending a follow-up.`,
    );
  }
  if (!existing.sessionId) {
    throw new Error(`Run ${runId} has no sessionId to resume.`);
  }
  const prompt = String(options.prompt || "").trim();
  if (!prompt) {
    throw new Error("Follow-up prompt is required.");
  }

  const rawMode = String(existing.mode || "readonly");
  const existingBaseMode = rawMode.replace(/\+full$/, "");
  let baseMode = existingBaseMode;
  if (
    options.mode !== undefined &&
    options.mode !== null &&
    String(options.mode).trim() !== ""
  ) {
    const requestedMode = String(options.mode).trim().toLowerCase();
    if (!VALID_MODES.has(requestedMode)) {
      throw new Error(
        `Invalid --mode "${options.mode}". Expected readonly, write, or review.`,
      );
    }
    baseMode = requestedMode;
  } else if (!VALID_MODES.has(baseMode)) {
    baseMode = "readonly";
  }

  const dangerFullAccess =
    options.dangerFullAccess !== undefined
      ? Boolean(options.dangerFullAccess)
      : rawMode.endsWith("+full");

  const caller = options.caller || env.EXTERNAL_SWARM_CALLER || "cli";
  const bypassDepthGuard =
    options.bypassDepthGuard ?? (caller === "panel" || caller === "cli");

  return spawnRun({
    ...options,
    agent: existing.agent,
    cwd: options.cwd || existing.cwd,
    mode: baseMode,
    dangerFullAccess,
    model: options.model !== undefined ? options.model : existing.model,
    effort: options.effort !== undefined ? options.effort : existing.effort,
    title: options.title || `Follow-up: ${existing.title}`,
    prompt,
    resume: existing.sessionId,
    conversationId: options.conversationId || existing.conversationId || "",
    parentRunId: runId,
    rootRunId: existing.rootRunId || existing.runId,
    depth: Number.isInteger(options.depth) ? options.depth : (existing.depth ?? 0) + 1,
    caller,
    callerRunId: options.callerRunId,
    bypassDepthGuard,
    runsDir,
  });
}
