import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createStreamParser } from "./parsers.mjs";
import {
  expandTildePath,
  parseTopLevelTomlStrings,
  readCatalogSlugs,
} from "./models.mjs";
import {
  findClaudeBin,
  findCodexBin,
  getHostConfigPaths,
  getPluginRoot,
  getRunsDir,
  getSwarmRoot,
  needsShellForBin,
  realpathNativeSafe,
} from "./paths.mjs";
import {
  DEFAULT_TIMEOUT_SEC,
  appendEvent,
  askRunQuestion,
  closeRunQuestion,
  compactText,
  computeDefaultCodexAutoCompact,
  createRun,
  expirePendingSteers,
  isPidAlive,
  isValidConversationId,
  isValidRunId,
  markRunSteerStatus,
  normalizeClaudeContextWindow,
  parseBooleanSettingToken,
  parseContextTokens,
  queueRunSteer,
  readPendingSteers,
  readRun,
  readSettings,
  runDir,
  updateRun,
  waitForQuestionAnswer,
  waitForSteerDelivery,
  writeJsonAtomic,
} from "./store.mjs";
import {
  createManagedWorktree,
  inspectChangedFiles,
  isGitRepo,
} from "./worktree.mjs";

export { DEFAULT_TIMEOUT_SEC };
export const DEFAULT_MAX_DELEGATION_DEPTH = 4;
export const UNLIMITED_MCP_TOOL_TIMEOUT_SEC = 86400;
export const VALID_AGENTS = new Set(["claude", "codex"]);
export const VALID_MODES = new Set(["readonly", "write", "review"]);
export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
export const VALID_SERVICE_TIERS = new Set(["fast", "priority", "flex", "default"]);
const MAX_SET_TIMEOUT_MS = 2147483000;
const MAX_FINAL_OUTPUT_CHARS = 16384;
const MAX_SUBPROCESS_BUFFER_CHARS = 256 * 1024;
const MAX_ARCHIVE_STDERR_CHARS = 4096;
const DEFAULT_CODEX_USER_INPUT_TIMEOUT_MS = 300000;
const STRICT_BOOLEAN_OPTION_KEYS = [
  "dangerFullAccess",
  "noTimeout",
  "autoArchiveSessions",
  "enableChrome",
  "enableOfficialPlugins",
  "worktree",
];

function validateStrictBooleanOptions(options = {}) {
  for (const key of STRICT_BOOLEAN_OPTION_KEYS) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw new Error(
        `Invalid ${key} value: expected boolean, got ${typeof options[key]}`,
      );
    }
  }
}

function appendBoundedTail(current, chunk, maxChars = MAX_SUBPROCESS_BUFFER_CHARS) {
  const piece = String(chunk ?? "");
  if (!piece) return current;
  if (piece.length >= maxChars) {
    return piece.slice(-maxChars);
  }
  const combined = current + piece;
  if (combined.length <= maxChars) {
    return combined;
  }
  return combined.slice(-maxChars);
}

function boundFinalOutput(text, maxChars = MAX_FINAL_OUTPUT_CHARS) {
  const str = String(text ?? "").trim();
  if (!str) return "";
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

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
  "mcp__external_swarm__external_swarm_wait",
  "mcp__external_swarm__external_swarm_note",
  "mcp__external_swarm__external_swarm_ask",
  "mcp__external_swarm__external_swarm_steer",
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

const CODEX_OFFICIAL_PLUGIN_FEATURES = [
  "features.plugins=true",
  "features.browser_use=true",
  "features.browser_use_external=true",
  "features.browser_use_full_cdp_access=true",
  "features.computer_use=true",
];

const SAFE_MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CLAUDE_1M_MODEL_RE =
  /^(?:claude-[a-z0-9._-]+|opus|sonnet|opusplan|default|best)$/i;

export function normalizeClaudeModelForContext(model, contextWindow) {
  const clean = String(model || "").trim();
  if (!clean) return "";
  const tokens = parseContextTokens(contextWindow);
  if (Number.isFinite(tokens) && tokens >= 1_000_000) {
    if (/\[[^\]]+\]\s*$/.test(clean)) return clean;
    if (/haiku/i.test(clean)) return clean;
    if (!CLAUDE_1M_MODEL_RE.test(clean)) return clean;
    return `${clean}[1m]`;
  }
  return clean;
}

export function formatClaudeAutocompactArg(contextWindow) {
  const norm = normalizeClaudeContextWindow(contextWindow);
  if (!norm || norm === "default") return "";
  if (norm === "1m") return "1M";
  return norm;
}

export function formatContextBadge(agent, contextWindow) {
  if (agent === "claude") {
    const norm = normalizeClaudeContextWindow(contextWindow);
    if (!norm || norm === "default") return "";
    return norm.toUpperCase();
  }
  const tokens = parseContextTokens(contextWindow);
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

function readJsonBoundedSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeStdioMcpSpec(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.command !== "string" || !raw.command.trim()) return null;
  const args = Array.isArray(raw.args)
    ? raw.args.filter((a) => typeof a === "string")
    : [];
  const env =
    raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? Object.fromEntries(
          Object.entries(raw.env).filter(
            ([k, v]) => typeof k === "string" && k.trim() && v !== undefined && v !== null,
          ),
        )
      : {};
  return { command: raw.command.trim(), args, env };
}

export function discoverHostMcpServers({
  env = process.env,
  platform = process.platform,
  homeDir = "",
} = {}) {
  const claudeServerNames = [];
  const codexServerNames = [];
  let chromeDevtoolsSpec = null;

  try {
    const resolvedHome =
      homeDir || env?.HOME || env?.USERPROFILE || os.homedir() || "";
    const hostPaths = getHostConfigPaths(env, platform, resolvedHome);

    const claudeCfg = readJsonBoundedSafe(hostPaths.claudeConfig);
    if (claudeCfg?.mcpServers && typeof claudeCfg.mcpServers === "object") {
      for (const [name, spec] of Object.entries(claudeCfg.mcpServers)) {
        if (SAFE_MCP_SERVER_NAME_RE.test(name)) {
          claudeServerNames.push(name);
        }
        if (name === "chrome-devtools" && !chromeDevtoolsSpec) {
          chromeDevtoolsSpec = normalizeStdioMcpSpec(spec);
        }
      }
    }

    if (!chromeDevtoolsSpec && hostPaths.antigravityConfigDir) {
      const agyMcpPath = path.join(hostPaths.antigravityConfigDir, "mcp_config.json");
      const agyCfg = readJsonBoundedSafe(agyMcpPath);
      if (agyCfg?.mcpServers && typeof agyCfg.mcpServers === "object") {
        chromeDevtoolsSpec = normalizeStdioMcpSpec(agyCfg.mcpServers["chrome-devtools"]);
      }
    }

    if (hostPaths.codexConfig && fs.existsSync(hostPaths.codexConfig)) {
      const st = fs.statSync(hostPaths.codexConfig);
      if (st.isFile() && st.size <= 2 * 1024 * 1024) {
        const tomlText = fs.readFileSync(hostPaths.codexConfig, "utf8");
        const seen = new Set();
        for (const line of tomlText.split(/\r?\n/)) {
          const m = line.match(
            /^\s*\[mcp_servers\.(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/,
          );
          const name = m ? m[1] || m[2] || m[3] : "";
          if (name && SAFE_MCP_SERVER_NAME_RE.test(name) && !seen.has(name)) {
            seen.add(name);
            codexServerNames.push(name);
          }
        }
      }
    }
  } catch {
    // Best-effort host MCP discovery
  }

  return {
    claudeServerNames,
    codexServerNames,
    chromeDevtoolsSpec,
  };
}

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
    const model = (parsed.model || "").trim();
    if (!model) return "";

    const reviewModel = (parsed.review_model || "").trim();
    const modelProvider = (parsed.model_provider || "").trim();
    const catalogRaw = (parsed.model_catalog_json || "").trim();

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
    "EXTERNAL_SWARM_CLAUDE_CONTEXT_WINDOW",
    "EXTERNAL_SWARM_CODEX_CONTEXT_WINDOW",
    "EXTERNAL_SWARM_CODEX_AUTOCOMPACT",
    "EXTERNAL_SWARM_FULL_ACCESS",
    "EXTERNAL_SWARM_CLAUDE_CHROME",
    "EXTERNAL_SWARM_OFFICIAL_PLUGINS",
    "EXTERNAL_SWARM_AUTO_ARCHIVE",
    "EXTERNAL_SWARM_LIVE_STEER",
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
    const codexMcpArgs = [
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

    if (context.enableOfficialPlugins === true) {
      const hostMcp = discoverHostMcpServers({ env: envSrc });
      for (const srvName of hostMcp.codexServerNames) {
        if (srvName === "external_swarm") continue;
        codexMcpArgs.push(
          "-c",
          `mcp_servers.${srvName}.default_tools_approval_mode="auto"`,
        );
      }
      if (!hostMcp.codexServerNames.includes("chrome-devtools") && hostMcp.chromeDevtoolsSpec) {
        const spec = hostMcp.chromeDevtoolsSpec;
        codexMcpArgs.push(
          "-c",
          `mcp_servers.chrome-devtools.command=${tomlStr(spec.command)}`,
          "-c",
          `mcp_servers.chrome-devtools.args=[${spec.args.map(tomlStr).join(",")}]`,
          "-c",
          "mcp_servers.chrome-devtools.enabled=true",
          "-c",
          "mcp_servers.chrome-devtools.startup_timeout_sec=30",
          "-c",
          "mcp_servers.chrome-devtools.tool_timeout_sec=120",
          "-c",
          'mcp_servers.chrome-devtools.default_tools_approval_mode="auto"',
        );
        if (Object.keys(spec.env).length > 0) {
          codexMcpArgs.push(
            "-c",
            `mcp_servers.chrome-devtools.env=${tomlInlineTable(spec.env)}`,
          );
        }
      }
    }

    return codexMcpArgs;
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

const LIVE_STEER_CAPABILITY_CACHE = new Map();

function isNativeExecutableHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  // Windows PE ("MZ")
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true;
  // Linux/BSD ELF ("\x7fELF")
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
  // macOS Mach-O (32/64/universal big & little endian)
  const magic = buf.readUInt32BE(0);
  if (
    magic === 0xfeedface ||
    magic === 0xfeedfacf ||
    magic === 0xcefaedfe ||
    magic === 0xcffaedfe ||
    magic === 0xcafebabe ||
    magic === 0xbebafeca
  ) {
    return true;
  }
  return false;
}

function isOfficialCliBinaryOrWrapper(agent, binPath) {
  if (!binPath || typeof binPath !== "string" || /[\0\r\n]/.test(binPath)) {
    return false;
  }
  try {
    const st = fs.statSync(binPath);
    if (!st.isFile()) return false;
    const fd = fs.openSync(binPath, "r");
    try {
      const sample = Buffer.alloc(Math.min(2048, st.size));
      const readBytes = fs.readSync(fd, sample, 0, sample.length, 0);
      const slice = sample.subarray(0, readBytes);
      if (isNativeExecutableHeader(slice)) return true;
      const text = slice.toString("utf8");
      if (/\.impl\.mjs|mock-(?:claude|codex)/i.test(text)) return false;
      if (agent === "claude") {
        return /@anthropic-ai[\\/]+claude-code|claude-code[\\/]+cli\.js/i.test(text);
      }
      if (agent === "codex") {
        return /@openai[\\/]+codex|codex[\\/]+bin[\\/]+codex\.js/i.test(text);
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function buildSanitizedProbeEnv(env = process.env) {
  const out = {};
  for (const key of [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "ComSpec",
    "WINDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    if (env && env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

export function detectLiveSteerProtocol(agent, binPath, opts = {}) {
  const env = opts.env || process.env;
  if (opts.liveSteer === false) return null;
  if (opts.liveSteer === true) {
    return agent === "claude" ? "claude-stream-json" : "codex-app-server";
  }

  const rawEnv = env?.EXTERNAL_SWARM_LIVE_STEER;
  if (rawEnv !== undefined && rawEnv !== null && String(rawEnv).trim() !== "") {
    const parsed = parseBooleanSettingToken(rawEnv);
    if (parsed === false) return null;
    if (parsed === true) {
      return agent === "claude" ? "claude-stream-json" : "codex-app-server";
    }
  }

  if (!isOfficialCliBinaryOrWrapper(agent, binPath)) {
    return null;
  }

  let cacheKey = `${agent}:${binPath}`;
  try {
    const st = fs.statSync(binPath);
    cacheKey = `${agent}:${binPath}:${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return null;
  }

  if (LIVE_STEER_CAPABILITY_CACHE.has(cacheKey)) {
    return LIVE_STEER_CAPABILITY_CACHE.get(cacheKey);
  }

  let detected = null;
  try {
    const probeArgs = agent === "claude" ? ["--help"] : ["app-server", "--help"];
    const useShell = needsShellForBin(binPath, process.platform);
    const res = useShell
      ? spawnSync(
          env?.ComSpec || process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", `"${[quoteCmdBin(binPath), ...probeArgs.map(quoteCmdArg)].join(" ")}"`],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 3000,
            windowsHide: true,
            windowsVerbatimArguments: true,
            env: buildSanitizedProbeEnv(env),
          },
        )
      : spawnSync(binPath, probeArgs, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 3000,
          windowsHide: true,
          shell: false,
          env: buildSanitizedProbeEnv(env),
        });
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (res.status === 0) {
      if (agent === "claude" && combined.includes("--input-format") && combined.includes("stream-json")) {
        detected = "claude-stream-json";
      } else if (agent === "codex" && combined.includes("--stdio")) {
        detected = "codex-app-server";
      }
    }
  } catch {
    detected = null;
  }

  LIVE_STEER_CAPABILITY_CACHE.set(cacheKey, detected);
  return detected;
}

export function formatClaudeStreamJsonUserMessage(text, mode = "steer") {
  const clean = String(text ?? "");
  const content =
    mode === "interrupt"
      ? `[URGENT LIVE STEER / REDIRECT — adjust your current plan immediately]\n${clean}`
      : clean;
  return `${JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content,
    },
  })}\n`;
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

  const useLiveSteer = opts.liveSteer === true;
  const args = [
    "-p",
    ...(useLiveSteer
      ? ["--input-format", "stream-json", "--replay-user-messages"]
      : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permissionMode,
  ];

  const effectiveModel = opts.model
    ? normalizeClaudeModelForContext(opts.model, opts.contextWindow)
    : "";
  if (effectiveModel) {
    args.push("--model", effectiveModel);
  }
  const autocompactArg = formatClaudeAutocompactArg(opts.contextWindow);
  if (autocompactArg) {
    args.push("--autocompact", autocompactArg);
  }
  if (opts.enableChrome === true) {
    args.push("--chrome");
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
  const extraAllowed = mergeCommaTools(
    isReadOnlyMode ? CLAUDE_READONLY_ALLOWED_TOOLS : "",
    opts.extraAllowedTools || "",
  );
  if (extraAllowed) {
    const allowedIdx = mcpArgs.indexOf("--allowedTools");
    if (allowedIdx >= 0 && allowedIdx + 1 < mcpArgs.length) {
      mcpArgs[allowedIdx + 1] = mergeCommaTools(
        extraAllowed,
        mcpArgs[allowedIdx + 1],
      );
    } else {
      const eqIdx = mcpArgs.findIndex((a) => String(a).startsWith("--allowedTools="));
      if (eqIdx >= 0) {
        const existing = String(mcpArgs[eqIdx]).slice("--allowedTools=".length);
        mcpArgs[eqIdx] = `--allowedTools=${mergeCommaTools(
          extraAllowed,
          existing,
        )}`;
      } else {
        mcpArgs.push("--allowedTools", extraAllowed);
      }
    }
  }
  if (mcpArgs.length > 0) {
    args.push(...mcpArgs);
  }

  return {
    bin: resolveBinOrThrow("claude", opts),
    args,
    stdinText: useLiveSteer
      ? formatClaudeStreamJsonUserMessage(finalPrompt, "steer")
      : finalPrompt,
    keepStdinOpen: useLiveSteer,
    liveSteerProtocol: useLiveSteer ? "claude-stream-json" : null,
    tempOutputFile: "",
  };
}

function pushCodexRuntimeConfigArgs(args, opts) {
  if (opts.dangerFullAccess) {
    args.push("-c", 'approval_policy="never"');
  }
  if (opts.serviceTier) {
    args.push("-c", `service_tier=${tomlStr(opts.serviceTier)}`);
  }
  const ctxTokens = parseContextTokens(opts.contextWindow);
  if (Number.isFinite(ctxTokens) && ctxTokens > 0) {
    args.push("-c", `model_context_window=${ctxTokens}`);
    let compactTokens = parseContextTokens(opts.autoCompactTokens);
    if (!Number.isFinite(compactTokens) || compactTokens <= 0 || compactTokens >= ctxTokens) {
      compactTokens = computeDefaultCodexAutoCompact(ctxTokens);
    }
    if (compactTokens > 0 && compactTokens < ctxTokens) {
      args.push("-c", `model_auto_compact_token_limit=${compactTokens}`);
    }
  }
  if (opts.enableOfficialPlugins === true) {
    for (const feat of CODEX_OFFICIAL_PLUGIN_FEATURES) {
      args.push("-c", feat);
    }
  }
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
    pushCodexRuntimeConfigArgs(args, opts);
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
      pushCodexRuntimeConfigArgs(args, opts);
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
      pushCodexRuntimeConfigArgs(args, opts);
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
    pushCodexRuntimeConfigArgs(args, opts);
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
    keepStdinOpen: false,
    liveSteerProtocol: null,
    tempOutputFile,
  };
}

export function buildCodexAppServerInvocation(opts = {}) {
  const mode = opts.mode || "readonly";
  const prompt = String(opts.prompt || "");
  if (opts.base && opts.uncommitted) {
    throw new Error("Cannot specify both --base and --uncommitted in review mode.");
  }

  const sandbox = opts.dangerFullAccess
    ? "danger-full-access"
    : mode === "write"
      ? "workspace-write"
      : "read-only";
  const approvalPolicy = opts.dangerFullAccess ? "never" : "on-request";

  const mcpArgs = Array.isArray(opts.mcpArgs)
    ? opts.mcpArgs
    : buildMcpInjectionArgs("codex", opts.mcpContext || opts);

  const args = [
    "app-server",
    "--stdio",
    "--disable",
    "hooks",
    "-c",
    `sandbox_mode=${tomlStr(sandbox)}`,
  ];
  pushCodexRuntimeConfigArgs(args, opts);

  const effectiveReviewModel = opts.reviewModel || opts.model;
  if (mode === "review" && effectiveReviewModel) {
    args.push("-c", `review_model=${tomlStr(effectiveReviewModel)}`);
  }
  if (opts.effort) {
    args.push("-c", `model_reasoning_effort=${tomlStr(opts.effort)}`);
  }
  if (mcpArgs.length > 0) {
    args.push(...mcpArgs);
  }

  const hasScopedFlag = Boolean(opts.base || opts.uncommitted);
  let turnPlan;
  if (mode === "review" && !opts.resume) {
    if (hasScopedFlag && prompt) {
      const scopeHint = opts.base
        ? `Review the repository changes against base ref "${opts.base}".`
        : "Review the current uncommitted repository changes.";
      turnPlan = {
        kind: "turn",
        prompt: `${scopeHint} Focus on bugs, regressions, edge cases, and architecture.\n\nAdditional instructions:\n${prompt}`,
      };
    } else {
      const target = opts.base
        ? { type: "baseBranch", branch: opts.base }
        : opts.uncommitted || !prompt
          ? { type: "uncommittedChanges" }
          : { type: "custom", instructions: prompt };
      turnPlan = { kind: "review", target };
    }
  } else {
    turnPlan = { kind: "turn", prompt };
  }

  return {
    bin: resolveBinOrThrow("codex", opts),
    args,
    stdinText: null,
    keepStdinOpen: true,
    liveSteerProtocol: "codex-app-server",
    tempOutputFile: "",
    appServerConfig: {
      cwd: opts.cwd || process.cwd(),
      model: opts.model || null,
      effort: opts.effort || null,
      serviceTier: opts.serviceTier || null,
      sandbox,
      approvalPolicy,
      resume: opts.resume || "",
      dangerFullAccess: Boolean(opts.dangerFullAccess),
      autoArchiveSessions: opts.autoArchiveSessions !== false,
      turnPlan,
    },
  };
}

function runCodexSessionArchiveAction(
  action,
  binPath,
  sessionId,
  { env = process.env, cwd = process.cwd(), force = false } = {},
) {
  const cleanId = String(sessionId || "").trim();
  if (!cleanId || !binPath || (action !== "archive" && action !== "unarchive")) {
    return false;
  }
  if (!force && !isOfficialCliBinaryOrWrapper("codex", binPath)) {
    return false;
  }
  try {
    const args = [action, cleanId];
    const useShell = needsShellForBin(binPath, process.platform);
    const res = useShell
      ? spawnSync(
          env?.ComSpec || process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", `"${[quoteCmdBin(binPath), ...args.map(quoteCmdArg)].join(" ")}"`],
          {
            cwd,
            env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 5000,
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : spawnSync(binPath, args, {
          cwd,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 5000,
          windowsHide: true,
          shell: false,
        });
    return res.status === 0;
  } catch {
    return false;
  }
}

export async function archiveExternalSwarmCodexThreads({
  bin = "",
  env = process.env,
  cwd = process.cwd(),
  runsDir = getRunsDir(env),
} = {}) {
  const resolvedBin = bin || findCodexBin(env)?.bin || "";
  if (!resolvedBin) {
    return {
      ok: false,
      reason: "Codex executable not found",
      archivedCount: 0,
      archivedIds: [],
      failedIds: [],
    };
  }

  const resolvedDir = path.resolve(runsDir);

  const collectActiveCodexSessions = () => {
    const active = new Set();
    try {
      if (fs.existsSync(resolvedDir)) {
        for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const run = readRun(entry.name, { reconcileStale: true, runsDir: resolvedDir });
          if (
            run &&
            run.agent === "codex" &&
            run.sessionId &&
            (run.status === "running" || run.status === "starting")
          ) {
            active.add(run.sessionId);
          }
        }
      }
    } catch {
      // Best-effort active run inspection
    }
    return active;
  };

  // Never archive threads currently belonging to an active External Swarm run.
  // Only include finished runs in knownFinishedCodexSessions when auto-archive
  // was not opted out and the run did not externally resume a non-swarm thread.
  const activeSessionIds = new Set();
  const knownFinishedCodexSessions = new Map();
  const finishedRunIdsBySession = new Map();
  try {
    if (fs.existsSync(resolvedDir)) {
      for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const run = readRun(entry.name, { reconcileStale: true, runsDir: resolvedDir });
        if (!run || run.agent !== "codex" || !run.sessionId) continue;
        if (run.status === "running" || run.status === "starting") {
          activeSessionIds.add(run.sessionId);
        } else {
          const allList = finishedRunIdsBySession.get(run.sessionId) || [];
          allList.push(run.runId);
          finishedRunIdsBySession.set(run.sessionId, allList);
          if (run.autoArchiveSessions !== false && !run.externalResume) {
            const eligibleList = knownFinishedCodexSessions.get(run.sessionId) || [];
            eligibleList.push(run.runId);
            knownFinishedCodexSessions.set(run.sessionId, eligibleList);
          }
        }
      }
    }
  } catch {
    // Best-effort run-store inspection
  }

  return new Promise((resolve) => {
    const useShell = needsShellForBin(resolvedBin, process.platform);
    const args = ["app-server", "--stdio", "--disable", "hooks"];
    let child;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = useShell
        ? spawn(
            env?.ComSpec || process.env.ComSpec || "cmd.exe",
            ["/d", "/s", "/c", `"${[quoteCmdBin(resolvedBin), ...args.map(quoteCmdArg)].join(" ")}"`],
            { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: true },
          )
        : spawn(resolvedBin, args, {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
            windowsHide: true,
          });
    } catch (err) {
      settle({
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        archivedCount: 0,
        archivedIds: [],
        failedIds: [],
      });
      return;
    }

    let reqSeq = 0;
    const pending = new Map();
    const failPending = (err) => {
      for (const entry of pending.values()) {
        entry.rej(err);
      }
      pending.clear();
    };
    child.on("error", (err) => {
      failPending(err);
    });
    child.on("close", () => {
      failPending(new Error("Codex app-server exited before completing archive request"));
    });
    child.stdin?.on("error", () => {});

    // Always drain stderr (bounded 4KB tail) so the OS pipe can never fill and deadlock JSON-RPC.
    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderrTail = appendBoundedTail(stderrTail, chunk, MAX_ARCHIVE_STDERR_CHARS);
    });

    const req = (method, params) =>
      new Promise((res, rej) => {
        const id = ++reqSeq;
        pending.set(id, { res, rej });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, "utf8");
        } catch (err) {
          pending.delete(id);
          rej(err);
        }
      });

    let buf = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.res(msg.result);
        }
      }
    });

    const safetyTimer = setTimeout(() => {
      terminateChildTree(child);
    }, 15000);
    if (typeof safetyTimer.unref === "function") safetyTimer.unref();

    (async () => {
      const archivedIds = [];
      const failedIds = [];
      try {
        await req("initialize", {
          clientInfo: { name: "external-swarm", version: "2.2.0" },
          capabilities: {},
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`, "utf8");

        const targetIds = new Set();
        let cursor = null;
        for (let page = 0; page < 10; page += 1) {
          const list = await req("thread/list", {
            archived: false,
            sourceKinds: ["vscode", "exec", "cli", "appServer", "unknown"],
            limit: 100,
            ...(cursor ? { cursor } : {}),
          });
          for (const t of list?.data || []) {
            if (!t?.id || activeSessionIds.has(t.id)) continue;
            const orig = String(t.originator || "").trim();
            if (orig === "external-swarm" || knownFinishedCodexSessions.has(t.id)) {
              targetIds.add(t.id);
            }
          }
          cursor = list?.nextCursor || null;
          if (!cursor) break;
        }

        for (const tid of targetIds) {
          // Re-check active runs right before archiving to avoid archiving a newly resumed thread.
          if (collectActiveCodexSessions().has(tid)) {
            continue;
          }
          try {
            await req("thread/archive", { threadId: tid });
            archivedIds.push(tid);
            const matchedRunIds = finishedRunIdsBySession.get(tid);
            if (Array.isArray(matchedRunIds)) {
              for (const rid of matchedRunIds) {
                try {
                  updateRun(rid, { sessionArchived: true }, { runsDir });
                } catch {
                  // Ignore store update failures
                }
              }
            }
          } catch {
            failedIds.push(tid);
          }
        }

        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        await new Promise((done) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            done();
            return;
          }
          const t = setTimeout(done, 500);
          if (typeof t.unref === "function") t.unref();
          child.once("close", () => {
            clearTimeout(t);
            done();
          });
        });
        clearTimeout(safetyTimer);
        settle({
          ok: true,
          archivedCount: archivedIds.length,
          archivedIds,
          failedIds,
        });
      } catch (err) {
        clearTimeout(safetyTimer);
        terminateChildTree(child);
        const baseReason = err instanceof Error ? err.message : String(err);
        const cleanStderr = stderrTail.trim();
        const reason =
          cleanStderr && !baseReason.includes(cleanStderr)
            ? `${baseReason} (${compactText(cleanStderr, 240)})`
            : baseReason;
        settle({
          ok: false,
          reason,
          archivedCount: archivedIds.length,
          archivedIds,
          failedIds,
        });
      }
    })();
  });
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
  keepStdinOpen = false,
  timeoutMs,
  shouldTimeoutNow,
  signal,
  onStdout,
  onStderr,
}) {
  if (signal?.aborted) {
    return {
      pid: null,
      writeStdin: () => false,
      endStdin: () => {},
      terminate: () => {},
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
  const hasStdin = keepStdinOpen || (stdinText !== null && stdinText !== undefined);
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
      writeStdin: () => false,
      endStdin: () => {},
      terminate: () => {},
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

  let stdinEnded = false;
  if (hasStdin && child.stdin) {
    child.stdin.on("error", () => {});
    if (stdinText !== null && stdinText !== undefined) {
      try {
        if (keepStdinOpen) {
          child.stdin.write(String(stdinText), "utf8");
        } else {
          stdinEnded = true;
          child.stdin.end(String(stdinText), "utf8");
        }
      } catch {
        // ignore closed stdin errors
      }
    } else if (!keepStdinOpen) {
      stdinEnded = true;
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    }
  }

  const writeStdin = (text) => {
    if (stdinEnded || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(String(text), "utf8");
      return true;
    } catch {
      return false;
    }
  };

  const endStdin = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    if (!child.stdin || child.stdin.destroyed) return;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
  };

  const terminate = () => {
    terminateChildTree(child);
  };

  let stdout = "";
  let stderr = "";
  let timedOut = false;

  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = appendBoundedTail(stdout, chunk, MAX_SUBPROCESS_BUFFER_CHARS);
      if (onStdout) onStdout(chunk);
    });
  }

  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = appendBoundedTail(stderr, chunk, MAX_SUBPROCESS_BUFFER_CHARS);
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

  return { pid: child.pid ?? null, promise, writeStdin, endStdin, terminate };
}

function createCodexAppServerController({
  appServerConfig,
  runId = "",
  runsDir = "",
  questionTimeoutMs = DEFAULT_CODEX_USER_INPUT_TIMEOUT_MS,
  writeStdin,
  endStdin,
  terminate,
  hasPendingStoreSteers,
  onDrainStoreSteers,
  onSessionId,
  onProtocolError,
}) {
  let reqSeq = 0;
  const pendingRpc = new Map();
  let threadId = "";
  let activeTurnId = "";
  let startingTurnCount = 0;
  let initialTurnStarted = false;
  const completedTurnIds = new Set();
  let closing = false;
  let disposed = false;
  let gracefulComplete = false;
  let archivedInSession = false;
  let closeTimer = null;
  let shutdownKillTimer = null;
  let interruptedForSteer = false;
  let drainingPostTurnSteer = false;
  const queuedBeforeReady = [];
  const postTurnSteers = [];
  const activeQuestionAborts = new Set();

  function sendJson(obj) {
    return writeStdin(`${JSON.stringify(obj)}\n`);
  }

  function sendRequest(method, params) {
    const id = ++reqSeq;
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { method, resolve, reject });
      const ok = sendJson({ jsonrpc: "2.0", id, method, params });
      if (!ok) {
        pendingRpc.delete(id);
        reject(new Error(`Failed to write Codex app-server request (${method}): stdin closed`));
      }
    });
  }

  function sendNotification(method, params) {
    sendJson({ jsonrpc: "2.0", method, params });
  }

  function sendResponse(id, result) {
    sendJson({ jsonrpc: "2.0", id, result });
  }

  function clearTimers() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (shutdownKillTimer) {
      clearTimeout(shutdownKillTimer);
      shutdownKillTimer = null;
    }
  }

  function abortActiveQuestions() {
    for (const ctrl of activeQuestionAborts) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    activeQuestionAborts.clear();
  }

  function isIdleForClose() {
    return (
      !activeTurnId &&
      startingTurnCount === 0 &&
      queuedBeforeReady.length === 0 &&
      postTurnSteers.length === 0
    );
  }

  function scheduleCloseIfIdle() {
    if (closing || disposed || !isIdleForClose()) return;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (closing || disposed || !isIdleForClose()) return;
      try {
        if (typeof hasPendingStoreSteers === "function" && hasPendingStoreSteers()) {
          if (typeof onDrainStoreSteers === "function") onDrainStoreSteers();
          return;
        }
      } catch {
        // Ignore transient store read errors when checking idle close
      }
      beginGracefulClose();
    }, 80);
    if (typeof closeTimer.unref === "function") closeTimer.unref();
  }

  function beginGracefulClose() {
    if (closing || disposed || !isIdleForClose()) return;
    closing = true;
    gracefulComplete = true;

    const finalizeClose = () => {
      endStdin();
      shutdownKillTimer = setTimeout(() => {
        try {
          terminate();
        } catch {
          // ignore
        }
      }, 2500);
      if (typeof shutdownKillTimer.unref === "function") shutdownKillTimer.unref();
    };

    if (appServerConfig.autoArchiveSessions !== false && threadId && !archivedInSession) {
      let archiveTimedOut = false;
      const archiveGuard = setTimeout(() => {
        archiveTimedOut = true;
        finalizeClose();
      }, 2500);
      if (typeof archiveGuard.unref === "function") archiveGuard.unref();

      sendRequest("thread/archive", { threadId })
        .then(() => {
          archivedInSession = true;
        })
        .catch(() => {
          // Best-effort inline archive; post-exit CLI fallback handles failures if needed
        })
        .finally(() => {
          clearTimeout(archiveGuard);
          if (!archiveTimedOut) finalizeClose();
        });
      return;
    }

    finalizeClose();
  }

  function failProtocol(errMsg) {
    disposed = true;
    clearTimers();
    abortActiveQuestions();
    for (const entry of pendingRpc.values()) {
      entry.reject(new Error(errMsg));
    }
    pendingRpc.clear();
    for (const item of queuedBeforeReady.splice(0)) {
      item.resolve({ ok: false, error: errMsg });
    }
    for (const item of postTurnSteers.splice(0)) {
      item.resolve({ ok: false, error: errMsg });
    }
    if (typeof onProtocolError === "function") {
      onProtocolError(errMsg);
    }
    closing = true;
    endStdin();
  }

  function startTurnWithPrompt(text) {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    const params = {
      threadId,
      input: [{ type: "text", text: String(text || "") }],
    };
    if (appServerConfig.effort) params.effort = appServerConfig.effort;
    if (appServerConfig.model) params.model = appServerConfig.model;
    if (appServerConfig.serviceTier) params.serviceTier = appServerConfig.serviceTier;
    startingTurnCount += 1;
    let alreadyCompleted = false;
    return sendRequest("turn/start", params)
      .then((res) => {
        const tid = res?.turn?.id || res?.turnId || "";
        if (tid) {
          if (completedTurnIds.has(tid)) {
            alreadyCompleted = true;
          } else {
            activeTurnId = tid;
          }
        }
        return res;
      })
      .finally(() => {
        startingTurnCount = Math.max(0, startingTurnCount - 1);
        if (alreadyCompleted && !closing && !disposed && isIdleForClose()) {
          scheduleCloseIfIdle();
        }
      });
  }

  function drainPostTurnSteers() {
    if (closing || disposed || activeTurnId || startingTurnCount > 0 || drainingPostTurnSteer) {
      return false;
    }
    if (postTurnSteers.length === 0) {
      return false;
    }
    drainingPostTurnSteer = true;
    const next = postTurnSteers.shift();
    startTurnWithPrompt(next.steer.message)
      .then(() => {
        drainingPostTurnSteer = false;
        next.resolve({ ok: true, deliveryMethod: "codex-app-server:interrupt-turn" });
        flushPreReadySteers();
        if (!activeTurnId && startingTurnCount === 0 && !closing && !disposed) {
          if (postTurnSteers.length > 0) {
            drainPostTurnSteers();
          } else {
            scheduleCloseIfIdle();
          }
        }
      })
      .catch((err) => {
        drainingPostTurnSteer = false;
        next.resolve({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        flushPreReadySteers();
        if (!closing && !disposed && !activeTurnId && startingTurnCount === 0) {
          if (postTurnSteers.length > 0) {
            drainPostTurnSteers();
          } else {
            scheduleCloseIfIdle();
          }
        }
      });
    return true;
  }

  async function deliverSteerNow(steer) {
    if (closing || disposed) {
      return { ok: false, error: "Run is already finishing" };
    }
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (!threadId || !initialTurnStarted || (startingTurnCount > 0 && !activeTurnId)) {
      return new Promise((resolve) => {
        queuedBeforeReady.push({ steer, resolve });
      });
    }

    const mode = steer.mode === "interrupt" ? "interrupt" : "steer";
    if (activeTurnId && mode === "interrupt") {
      return new Promise((resolve) => {
        postTurnSteers.push({ steer, resolve });
        if (!interruptedForSteer) {
          interruptedForSteer = true;
          sendRequest("turn/interrupt", {
            threadId,
            turnId: activeTurnId,
          }).catch(() => {
            interruptedForSteer = false;
            if (!activeTurnId && !closing && !disposed) {
              drainPostTurnSteers();
            }
          });
        }
      });
    }

    if (activeTurnId) {
      try {
        await sendRequest("turn/steer", {
          threadId,
          expectedTurnId: activeTurnId,
          input: [{ type: "text", text: steer.message }],
        });
        return { ok: true, deliveryMethod: "codex-app-server" };
      } catch {
        // Turn may have just finished between check and steer; start a fresh turn on the same live thread.
        if (closing || disposed) {
          return { ok: false, error: "Turn completed before steer could be delivered" };
        }
        try {
          await startTurnWithPrompt(steer.message);
          flushPreReadySteers();
          return { ok: true, deliveryMethod: "codex-app-server:turn-start" };
        } catch (err2) {
          flushPreReadySteers();
          if (!activeTurnId && startingTurnCount === 0 && !closing && !disposed) {
            scheduleCloseIfIdle();
          }
          return {
            ok: false,
            error: err2 instanceof Error ? err2.message : String(err2),
          };
        }
      }
    }

    // No active turn right now (between turns before close) -> start a new turn on the same thread
    try {
      await startTurnWithPrompt(steer.message);
      flushPreReadySteers();
      return { ok: true, deliveryMethod: "codex-app-server:turn-start" };
    } catch (err) {
      flushPreReadySteers();
      if (!activeTurnId && startingTurnCount === 0 && !closing && !disposed) {
        scheduleCloseIfIdle();
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function flushPreReadySteers() {
    if (!threadId || !initialTurnStarted || (startingTurnCount > 0 && !activeTurnId)) return;
    while (queuedBeforeReady.length > 0) {
      const next = queuedBeforeReady.shift();
      deliverSteerNow(next.steer).then(next.resolve);
    }
  }

  async function handleUserInputRequest(reqId, params) {
    const rawQuestions = Array.isArray(params?.questions)
      ? params.questions
      : params && (params.question || params.prompt)
        ? [{ id: params.id || "q_0", question: params.question || params.prompt, options: params.options, choices: params.choices }]
        : [];
    if (!runId || !runsDir || rawQuestions.length === 0) {
      if (!closing && !disposed) {
        sendResponse(reqId, { answers: {} });
      }
      return;
    }

    const answers = {};
    const abortCtrl = new AbortController();
    activeQuestionAborts.add(abortCtrl);

    try {
      for (let i = 0; i < rawQuestions.length; i += 1) {
        if (closing || disposed || abortCtrl.signal.aborted) break;
        const q = rawQuestions[i] || {};
        const qKey = String(q.id || `q_${i}`).trim() || `q_${i}`;
        const header = typeof q.header === "string" ? q.header.trim() : "";
        const body = String(q.question || q.prompt || q.text || "").trim();
        const promptText =
          header && body && !body.startsWith(header)
            ? `${header}: ${body}`
            : body || header || "Codex requested user input";
        const rawChoices = Array.isArray(q.options)
          ? q.options
          : Array.isArray(q.choices)
            ? q.choices
            : [];
        const choices = rawChoices
          .map((opt) => {
            if (typeof opt === "string") return opt.trim();
            if (opt && typeof opt === "object") {
              return String(opt.label || opt.value || opt.text || "").trim();
            }
            return "";
          })
          .filter(Boolean);

        let asked = null;
        try {
          asked = askRunQuestion(
            runId,
            { prompt: promptText, choices },
            { runsDir },
          );
        } catch {
          asked = null;
        }
        if (!asked?.ok || !asked.question?.id) {
          continue;
        }

        const storeQuestionId = asked.question.id;
        const waited = await waitForQuestionAnswer(runId, storeQuestionId, {
          timeoutMs: questionTimeoutMs,
          runsDir,
          signal: abortCtrl.signal,
        });

        if (waited?.answered && waited.answer !== null && waited.answer !== undefined) {
          answers[qKey] = { answers: [String(waited.answer)] };
        } else {
          try {
            closeRunQuestion(runId, storeQuestionId, {
              reason: waited?.timedOut
                ? "Timed out waiting for user input"
                : "User input request closed",
              runsDir,
            });
          } catch {
            // Ignore cleanup errors
          }
        }
      }
    } catch {
      // Respond with collected answers (or {}) so app-server never deadlocks
    } finally {
      activeQuestionAborts.delete(abortCtrl);
    }

    if (!closing && !disposed) {
      sendResponse(reqId, { answers });
    }
  }

  async function startSession() {
    try {
      await sendRequest("initialize", {
        clientInfo: { name: "external-swarm", version: "2.2.0" },
        capabilities: {},
      });
      sendNotification("initialized", {});

      let threadRes;
      if (appServerConfig.resume) {
        const resumeParams = {
          threadId: appServerConfig.resume,
          cwd: appServerConfig.cwd,
          sandbox: appServerConfig.sandbox,
          approvalPolicy: appServerConfig.approvalPolicy,
        };
        if (appServerConfig.model) resumeParams.model = appServerConfig.model;
        if (appServerConfig.serviceTier) resumeParams.serviceTier = appServerConfig.serviceTier;
        try {
          threadRes = await sendRequest("thread/resume", resumeParams);
        } catch (resumeErr) {
          const msg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
          if (/archived/i.test(msg)) {
            await sendRequest("thread/unarchive", { threadId: appServerConfig.resume });
            threadRes = await sendRequest("thread/resume", resumeParams);
          } else {
            throw resumeErr;
          }
        }
      } else {
        const startParams = {
          cwd: appServerConfig.cwd,
          sandbox: appServerConfig.sandbox,
          approvalPolicy: appServerConfig.approvalPolicy,
        };
        if (appServerConfig.model) startParams.model = appServerConfig.model;
        if (appServerConfig.serviceTier) startParams.serviceTier = appServerConfig.serviceTier;
        threadRes = await sendRequest("thread/start", startParams);
      }

      threadId = threadRes?.thread?.id || threadRes?.threadId || appServerConfig.resume || "";
      if (threadId && typeof onSessionId === "function") {
        onSessionId(threadId);
      }

      if (appServerConfig.turnPlan?.kind === "review") {
        startingTurnCount += 1;
        let reviewAlreadyCompleted = false;
        await sendRequest("review/start", {
          threadId,
          delivery: "inline",
          target: appServerConfig.turnPlan.target,
        })
          .then((revRes) => {
            const tid = revRes?.turn?.id || revRes?.turnId || "";
            if (tid) {
              if (completedTurnIds.has(tid)) {
                reviewAlreadyCompleted = true;
              } else {
                activeTurnId = tid;
              }
            }
            return revRes;
          })
          .finally(() => {
            startingTurnCount = Math.max(0, startingTurnCount - 1);
          });
        initialTurnStarted = true;
        flushPreReadySteers();
        if (typeof onDrainStoreSteers === "function") {
          onDrainStoreSteers();
        }
        if (reviewAlreadyCompleted && !closing && !disposed && isIdleForClose()) {
          scheduleCloseIfIdle();
        }
        return;
      } else if (appServerConfig.turnPlan?.prompt) {
        await startTurnWithPrompt(appServerConfig.turnPlan.prompt);
        initialTurnStarted = true;
      } else {
        initialTurnStarted = true;
        if (queuedBeforeReady.length > 0) {
          flushPreReadySteers();
        } else {
          beginGracefulClose();
        }
        return;
      }

      flushPreReadySteers();
      if (typeof onDrainStoreSteers === "function") {
        onDrainStoreSteers();
      }
    } catch (err) {
      failProtocol(err instanceof Error ? err.message : String(err));
    }
  }

  function handleTurnFinished() {
    activeTurnId = "";
    interruptedForSteer = false;

    if (drainPostTurnSteers()) {
      return;
    }

    scheduleCloseIfIdle();
  }

  function handleRawMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    // 1. JSON-RPC response to our outgoing request
    if (msg.id !== undefined && !msg.method) {
      const entry = pendingRpc.get(msg.id);
      if (entry) {
        pendingRpc.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server-initiated JSON-RPC request -> dispatch user input vs approval prompt
    if (msg.id !== undefined && msg.method) {
      if (/requestUserInput/i.test(String(msg.method))) {
        handleUserInputRequest(msg.id, msg.params);
        return;
      }
      const decision = appServerConfig.dangerFullAccess ? "accept" : "decline";
      sendResponse(msg.id, { decision });
      return;
    }

    // 3. Notifications
    if (msg.method === "thread/started") {
      const tid = msg.params?.thread?.id || msg.params?.threadId;
      if (tid && !threadId) {
        threadId = tid;
        if (typeof onSessionId === "function") onSessionId(threadId);
        flushPreReadySteers();
      }
      return;
    }

    if (msg.method === "turn/started") {
      const tid = msg.params?.turn?.id || msg.params?.turnId;
      if (tid && !completedTurnIds.has(tid)) {
        activeTurnId = tid;
      }
      initialTurnStarted = true;
      flushPreReadySteers();
      return;
    }

    if (msg.method === "turn/completed") {
      const finishedTid = msg.params?.turn?.id || msg.params?.turnId || "";
      if (finishedTid) completedTurnIds.add(finishedTid);
      initialTurnStarted = true;
      if (!finishedTid || !activeTurnId || activeTurnId === finishedTid) {
        handleTurnFinished();
      }
      flushPreReadySteers();
    }
  }

  function cleanup() {
    disposed = true;
    clearTimers();
    abortActiveQuestions();
    for (const entry of pendingRpc.values()) {
      entry.reject(new Error("Codex app-server exited"));
    }
    pendingRpc.clear();
    for (const item of queuedBeforeReady.splice(0)) {
      item.resolve({ ok: false, error: "Codex app-server exited before steer delivery" });
    }
    for (const item of postTurnSteers.splice(0)) {
      item.resolve({ ok: false, error: "Codex app-server exited before steer delivery" });
    }
  }

  return {
    startSession,
    handleRawMessage,
    deliverSteer: deliverSteerNow,
    cleanup,
    didGracefullyComplete: () => gracefulComplete,
    wasSessionArchived: () => archivedInSession,
  };
}

function startRunSteerWatcher(runId, runsDir, onWake) {
  let watcher = null;
  let closed = false;
  const wake = () => {
    if (closed) return;
    try {
      onWake();
    } catch {
      // ignore watcher callback errors
    }
  };

  try {
    const targetDir = runDir(runId, runsDir);
    if (fs.existsSync(targetDir)) {
      const watchDir = realpathNativeSafe(targetDir) || targetDir;
      watcher = fs.watch(watchDir, { persistent: false }, () => {
        wake();
      });
      watcher.on("error", () => {});
    }
  } catch {
    // Fall back to low-frequency polling below
  }

  const pollTimer = setInterval(wake, 250);
  if (typeof pollTimer.unref === "function") pollTimer.unref();

  return () => {
    closed = true;
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    clearInterval(pollTimer);
  };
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
    enableOfficialPlugins: opts.enableOfficialPlugins === true,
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

  const serviceTier = String(options.serviceTier || "").trim().toLowerCase();
  if (serviceTier && !VALID_SERVICE_TIERS.has(serviceTier)) {
    throw new Error(
      `Invalid --service-tier "${options.serviceTier}". Expected fast, priority, flex, or default.`,
    );
  }

  if (options.base && options.uncommitted) {
    throw new Error("Cannot specify both --base and --uncommitted in review mode.");
  }

  validateStrictBooleanOptions(options);
  const useWorktree = Boolean(options.worktree);
  const inheritedWorktree =
    !useWorktree &&
    options._reuseWorktree &&
    typeof options._reuseWorktree === "object"
      ? options._reuseWorktree
      : null;

  const cwd = path.resolve(options.cwd || process.cwd());
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Target cwd directory does not exist: ${cwd}`);
  }

  if (useWorktree && !isGitRepo(cwd)) {
    throw new Error(`Git worktree isolation requires a git repository: ${cwd}`);
  }

  const prompt = String(options.prompt || "");
  if (!prompt && mode !== "review" && !options.resume) {
    throw new Error("Prompt is required.");
  }

  const env = options.env || process.env;
  const runsDir = options.runsDir || getRunsDir(env);
  const swarmRoot = options.swarmRoot || path.dirname(path.resolve(runsDir));
  const settings = readSettings({ swarmRoot, runsDir, env });
  const resolvedTimeout = resolveRunTimeout(options, env, swarmRoot);
  const timeoutSec = resolvedTimeout.timeoutSec;
  const noTimeout = resolvedTimeout.noTimeout;

  const effectiveFullAccess =
    options.dangerFullAccess !== undefined
      ? options.dangerFullAccess
      : settings.defaultFullAccess;
  const effectiveOfficialPlugins =
    options.enableOfficialPlugins !== undefined
      ? options.enableOfficialPlugins
      : settings.enableOfficialPlugins;
  const effectiveEnableChrome =
    agent === "claude"
      ? options.enableChrome !== undefined
        ? options.enableChrome
        : settings.claudeChromeEnabled && effectiveOfficialPlugins
      : false;
  const effectiveAutoArchive =
    options.autoArchiveSessions !== undefined
      ? options.autoArchiveSessions
      : settings.autoArchiveSessions;
  const externalResume = Boolean(options.resume && !options.parentRunId);

  let effectiveContextWindow;
  let effectiveAutoCompactTokens = 0;
  if (agent === "claude") {
    if (
      options.contextWindow !== undefined &&
      options.contextWindow !== null &&
      String(options.contextWindow).trim() !== ""
    ) {
      const norm = normalizeClaudeContextWindow(options.contextWindow);
      if (norm === null) {
        throw new Error(`Invalid Claude contextWindow value: ${options.contextWindow}`);
      }
      effectiveContextWindow = norm;
    } else {
      effectiveContextWindow = settings.claudeContextWindow;
    }
  } else {
    if (
      options.contextWindow !== undefined &&
      options.contextWindow !== null &&
      String(options.contextWindow).trim() !== ""
    ) {
      const parsed = parseContextTokens(options.contextWindow);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid Codex contextWindow value: ${options.contextWindow}`);
      }
      effectiveContextWindow = parsed;
      effectiveAutoCompactTokens =
        options.autoCompactTokens !== undefined &&
        options.autoCompactTokens !== null &&
        String(options.autoCompactTokens).trim() !== ""
          ? parseContextTokens(options.autoCompactTokens)
          : computeDefaultCodexAutoCompact(parsed);
    } else {
      effectiveContextWindow = settings.codexContextWindow;
      effectiveAutoCompactTokens =
        options.autoCompactTokens !== undefined &&
        options.autoCompactTokens !== null &&
        String(options.autoCompactTokens).trim() !== ""
          ? parseContextTokens(options.autoCompactTokens)
          : settings.codexAutoCompactTokens;
    }
    if (!Number.isFinite(effectiveAutoCompactTokens) || effectiveAutoCompactTokens < 0) {
      throw new Error(`Invalid Codex autoCompactTokens value: ${options.autoCompactTokens}`);
    }
  }
  const contextBadge = formatContextBadge(agent, effectiveContextWindow);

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
  const liveSteerProtocol = detectLiveSteerProtocol(agent, resolvedBin, {
    ...options,
    env,
  });
  const steerChannel = liveSteerProtocol
    ? { supported: true, protocol: liveSteerProtocol }
    : { supported: false, protocol: "inbox-only" };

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
    serviceTier,
    mode: effectiveFullAccess ? `${mode}+full` : mode,
    contextWindow: contextBadge,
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
    autoArchiveSessions: effectiveAutoArchive,
    externalResume,
    worktree: inheritedWorktree,
    steerChannel,
    runsDir,
  });

  let effectiveCwd = cwd;
  let worktreeMeta = runMeta.worktree || inheritedWorktree || null;
  if (useWorktree) {
    const wtResult = createManagedWorktree({
      repoDir: cwd,
      runId: runMeta.runId,
      swarmRoot,
    });
    if (!wtResult.ok) {
      const errMsg = wtResult.error || "Failed to create managed git worktree.";
      updateRun(
        runMeta.runId,
        {
          status: "failed",
          finishedAt: Date.now(),
          lastEvent: compactText(errMsg, 120),
          stderrTail: errMsg,
        },
        { runsDir },
      );
      throw new Error(errMsg);
    }
    effectiveCwd = wtResult.worktreePath;
    worktreeMeta = {
      path: wtResult.worktreePath,
      branch: wtResult.branch,
      baseBranch: wtResult.baseBranch,
      repoRoot: wtResult.repoRoot,
      managed: true,
      cleaned: false,
    };
    const updatedWithWt = updateRun(
      runMeta.runId,
      {
        cwd: effectiveCwd,
        worktree: worktreeMeta,
      },
      { runsDir },
    );
    if (updatedWithWt) {
      runMeta.cwd = updatedWithWt.cwd;
      runMeta.worktree = updatedWithWt.worktree;
    } else {
      runMeta.cwd = effectiveCwd;
      runMeta.worktree = worktreeMeta;
    }
  }

  const { mcpContext } = buildMcpConfigFileIfNeeded(
    agent,
    runMeta,
    depth,
    swarmRoot,
    { ...options, timeoutSec, noTimeout, enableOfficialPlugins: effectiveOfficialPlugins },
    runsDir,
  );

  const resolvedReviewModel =
    agent === "codex" && mode === "review" && !options.model && !options.reviewModel
      ? resolveCodexReviewModelFromHostConfig(env)
      : "";

  let extraAllowedTools = "";
  if (agent === "claude" && effectiveOfficialPlugins && !effectiveFullAccess && mode === "write") {
    const hostMcp = discoverHostMcpServers({ env });
    const mcpWildcards = [
      "mcp__chrome-devtools__*",
      "mcp__claude-in-chrome__*",
      ...hostMcp.claudeServerNames
        .filter((name) => name !== "external_swarm")
        .map((name) => `mcp__${name}__*`),
    ];
    extraAllowedTools = mergeCommaTools(...mcpWildcards);
  }

  const invocationOpts = {
    ...options,
    bin: resolvedBin,
    mode,
    dangerFullAccess: effectiveFullAccess,
    contextWindow: effectiveContextWindow,
    autoCompactTokens: effectiveAutoCompactTokens,
    enableChrome: effectiveEnableChrome,
    enableOfficialPlugins: effectiveOfficialPlugins,
    autoArchiveSessions: effectiveAutoArchive && !externalResume,
    liveSteer: Boolean(liveSteerProtocol),
    extraAllowedTools,
    effort,
    serviceTier,
    cwd: effectiveCwd,
    prompt,
    reviewModel: options.reviewModel || resolvedReviewModel || "",
    mcpContext,
  };

  let invocation;
  try {
    invocation =
      agent === "claude"
        ? buildClaudeInvocation(invocationOpts)
        : liveSteerProtocol === "codex-app-server"
          ? buildCodexAppServerInvocation(invocationOpts)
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

  let codexController = null;
  let claudeCloseTimer = null;
  let claudeClosingStdin = false;
  let claudeResultReceived = false;
  let protocolFatalError = "";
  let confirmedSessionId = "";
  let stopSteerWatcher = () => {};
  const inFlightSteerIds = new Set();
  let drainSteersFn = () => {};

  const safeMarkRunSteerStatus = (steerId, statusPatch) => {
    try {
      markRunSteerStatus(runMeta.runId, steerId, statusPatch, { runsDir });
    } catch {
      // Ignore transient .meta.lock contention or disk errors during steer status update
    }
  };

  const parser = createStreamParser(agent, {
    onRawMessage: (rawMsg) => {
      if (codexController) {
        codexController.handleRawMessage(rawMsg);
      }
      if (
        liveSteerProtocol === "claude-stream-json" &&
        rawMsg &&
        rawMsg.type === "result"
      ) {
        claudeResultReceived = true;
        if (claudeCloseTimer) clearTimeout(claudeCloseTimer);
        claudeCloseTimer = setTimeout(() => {
          claudeCloseTimer = null;
          try {
            const pending = readPendingSteers(runMeta.runId, { runsDir }).filter(
              (s) => !inFlightSteerIds.has(s.id),
            );
            if (pending.length > 0) {
              drainSteersFn();
              return;
            }
          } catch {
            // Ignore transient store read errors before closing stdin
          }
          claudeClosingStdin = true;
          spawned.endStdin();
        }, 80);
        if (typeof claudeCloseTimer.unref === "function") claudeCloseTimer.unref();
      }
    },
  });

  const emitToStore = (ev) => {
    let appended = null;
    try {
      appended = appendEvent(
        runMeta.runId,
        {
          kind: ev.kind,
          label: ev.label,
          text: ev.text,
        },
        { runsDir },
      );
    } catch {
      // Ignore transient event append errors during streaming
    }
    const st = parser.getState();
    try {
      updateRun(
        runMeta.runId,
        (curr) => {
          const patch = {
            sessionId: st.sessionId || curr.sessionId || runMeta.sessionId,
            resolvedModel: st.model || options.model || curr.resolvedModel || runMeta.resolvedModel,
            effort: curr.effort || st.effort || runMeta.effort,
            resolvedServiceTier:
              st.serviceTier || serviceTier || curr.resolvedServiceTier || runMeta.resolvedServiceTier,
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
    } catch {
      // Ignore transient .meta.lock contention or disk errors during streaming
    }

    if (typeof options.onEvent === "function") {
      try {
        options.onEvent(ev, st);
      } catch {
        // Ignore observer callback errors.
      }
    }
  };

  const worktreeStartSuffix = worktreeMeta?.branch
    ? `, worktree=${worktreeMeta.branch}`
    : "";
  const ctxStartPart = contextBadge ? `, context=${contextBadge}` : "";
  const fullAccessPart = effectiveFullAccess ? ", fullAccess=on" : "";
  const steerStartPart = liveSteerProtocol ? `, steer=${liveSteerProtocol}` : "";
  const tierStartPart = serviceTier ? `, serviceTier=${serviceTier}` : "";
  const startAppended = appendEvent(
    runMeta.runId,
    {
      kind: "system",
      label: "START",
      text: `Spawning ${agent} (mode=${mode}, model=${options.model || "default"}${ctxStartPart}${fullAccessPart}${steerStartPart}${tierStartPart}, effort=${effort || "default"}, depth=${depth}, timeout=${noTimeout ? "infinite" : `${timeoutSec}s`}${worktreeStartSuffix})`,
    },
    { runsDir },
  );
  if (startAppended) {
    try {
      updateRun(
        runMeta.runId,
        (curr) => ({
          eventCount: (curr.eventCount || 0) + 1,
        }),
        { runsDir },
      );
    } catch {
      // Ignore transient store write errors during startup
    }
  }

  // P1-2: Check if an external killRun() already marked this run killed while starting.
  const preLaunchRun = readRun(runMeta.runId, { reconcileStale: false, runsDir });
  if (preLaunchRun?.status === "killed") {
    try {
      closeRunQuestion(runMeta.runId, "", { reason: "Run finished", runsDir });
    } catch {
      // Ignore cleanup errors
    }
    try {
      expirePendingSteers(
        runMeta.runId,
        "Run finished before steer was delivered",
        { runsDir },
      );
    } catch {
      // Ignore cleanup errors
    }
    const latestKilled =
      readRun(runMeta.runId, { reconcileStale: false, runsDir }) || preLaunchRun;
    const killedResult = {
      ok: false,
      runId: runMeta.runId,
      rootRunId: runMeta.rootRunId,
      parentRunId: runMeta.parentRunId,
      conversationId: runMeta.conversationId || null,
      depth: runMeta.depth,
      pid: null,
      agent,
      mode,
      dangerFullAccess: effectiveFullAccess,
      contextWindow: contextBadge || null,
      steerChannel,
      sessionArchived: false,
      cwd: effectiveCwd,
      model: options.model || "",
      effort: effort || latestKilled?.effort || "",
      serviceTier: serviceTier || latestKilled?.resolvedServiceTier || "",
      sessionId: latestKilled?.sessionId || options.resume || "",
      exitCode: 1,
      timedOut: false,
      timeoutSec: latestKilled?.timeoutSec ?? timeoutSec,
      noTimeout: Boolean(latestKilled?.noTimeout ?? noTimeout),
      durationMs: latestKilled?.durationMs || 0,
      usage: null,
      costUsd: null,
      worktree: latestKilled?.worktree ?? worktreeMeta ?? null,
      changedFiles: [],
      text: "",
      stderrTail: "",
      meta: latestKilled,
    };
    const killedPromise = Promise.resolve(killedResult);
    if (options.wait === false) {
      return {
        runId: runMeta.runId,
        rootRunId: runMeta.rootRunId,
        parentRunId: runMeta.parentRunId,
        conversationId: runMeta.conversationId || null,
        depth: runMeta.depth,
        pid: null,
        cwd: effectiveCwd,
        worktree: latestKilled?.worktree ?? worktreeMeta ?? null,
        meta: latestKilled,
        promise: killedPromise,
      };
    }
    return {
      ...killedResult,
      promise: killedPromise,
    };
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

  if (
    agent === "codex" &&
    options.resume &&
    liveSteerProtocol !== "codex-app-server" &&
    (parentMeta?.sessionArchived || options.unarchiveBeforeResume)
  ) {
    runCodexSessionArchiveAction("unarchive", resolvedBin, options.resume, {
      env,
      cwd: effectiveCwd,
    });
  }

  const spawned = launchSubprocess({
    bin: invocation.bin,
    args: invocation.args,
    cwd: effectiveCwd,
    env: childEnv,
    stdinText: invocation.stdinText,
    keepStdinOpen: Boolean(invocation.keepStdinOpen),
    timeoutMs: noTimeout ? null : Math.round(timeoutSec * 1000),
    shouldTimeoutNow: () => {
      try {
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
      } catch {
        // Ignore transient store errors when evaluating timeout
      }
      return true;
    },
    signal: options.signal,
    onStdout: (chunk) => parser.feedStdout(chunk, emitToStore),
    onStderr: (chunk) => parser.feedStderr(chunk, emitToStore),
  });

  // P1-2: Guard PID/running transition against concurrent killRun().
  let activeMeta = runMeta;
  let killedBeforeRunning = false;
  if (spawned.pid) {
    try {
      activeMeta =
        updateRun(
          runMeta.runId,
          (curr) => {
            if (curr.status === "killed") {
              killedBeforeRunning = true;
              return null;
            }
            return {
              status: "running",
              pid: spawned.pid,
              lastEvent: `Running (PID ${spawned.pid})...`,
            };
          },
          { runsDir },
        ) || runMeta;
    } catch {
      // Ignore transient store errors during startup
    }
    if (killedBeforeRunning) {
      spawned.terminate();
    }
  }

  if (invocation.keepStdinOpen && spawned.pid && !killedBeforeRunning) {
    if (liveSteerProtocol === "codex-app-server" && invocation.appServerConfig) {
      codexController = createCodexAppServerController({
        appServerConfig: invocation.appServerConfig,
        runId: runMeta.runId,
        runsDir,
        writeStdin: spawned.writeStdin,
        endStdin: spawned.endStdin,
        terminate: spawned.terminate,
        hasPendingStoreSteers: () => {
          try {
            return readPendingSteers(runMeta.runId, { runsDir }).some(
              (s) => !inFlightSteerIds.has(s.id),
            );
          } catch {
            return false;
          }
        },
        onDrainStoreSteers: () => drainSteersFn(),
        onSessionId: (tid) => {
          if (!tid) return;
          confirmedSessionId = tid;
          try {
            updateRun(runMeta.runId, { sessionId: tid }, { runsDir });
          } catch {
            // Ignore transient .meta.lock contention or disk errors during streaming
          }
        },
        onProtocolError: (errMsg) => {
          protocolFatalError = errMsg;
          emitToStore({
            kind: "error",
            label: "ERR",
            text: errMsg,
            summary: `Protocol error: ${compactText(errMsg, 90)}`,
          });
        },
      });
      codexController.startSession();
    }

    drainSteersFn = () => {
      let pending = [];
      try {
        pending = readPendingSteers(runMeta.runId, { runsDir });
      } catch {
        return;
      }
      for (const steer of pending) {
        if (inFlightSteerIds.has(steer.id)) continue;
        inFlightSteerIds.add(steer.id);

        if (liveSteerProtocol === "claude-stream-json") {
          if (claudeClosingStdin) {
            safeMarkRunSteerStatus(steer.id, {
              status: "failed",
              error: "Claude stdin already closing",
            });
            continue;
          }
          if (claudeCloseTimer) {
            clearTimeout(claudeCloseTimer);
            claudeCloseTimer = null;
          }
          const written = spawned.writeStdin(
            formatClaudeStreamJsonUserMessage(steer.message, steer.mode),
          );
          if (written) {
            safeMarkRunSteerStatus(steer.id, {
              status: "delivered",
              deliveryMethod: "claude-stream-json",
            });
          } else {
            safeMarkRunSteerStatus(steer.id, {
              status: "failed",
              error: "Claude stdin closed before steer write",
            });
          }
        } else if (codexController) {
          codexController
            .deliverSteer(steer)
            .then((res) => {
              if (res?.ok) {
                safeMarkRunSteerStatus(steer.id, {
                  status: "delivered",
                  deliveryMethod: res.deliveryMethod || "codex-app-server",
                });
              } else {
                safeMarkRunSteerStatus(steer.id, {
                  status: "failed",
                  error: res?.error || "Codex steer delivery failed",
                });
              }
            })
            .catch((err) => {
              safeMarkRunSteerStatus(steer.id, {
                status: "failed",
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
      }
    };

    stopSteerWatcher = startRunSteerWatcher(runMeta.runId, runsDir, drainSteersFn);
    drainSteersFn();
  }

  const completionPromise = spawned.promise
    .then(async (procResult) => {
      if (claudeCloseTimer) {
        clearTimeout(claudeCloseTimer);
        claudeCloseTimer = null;
      }
      stopSteerWatcher();
      const gracefulCodexDone = Boolean(codexController?.didGracefullyComplete?.());
      const archivedInCodexSession = Boolean(codexController?.wasSessionArchived?.());
      if (codexController) {
        codexController.cleanup();
      }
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
      const effectiveExitCode =
        (gracefulCodexDone || (claudeResultReceived && claudeClosingStdin)) &&
        !wasAborted &&
        !procResult.timedOut &&
        !protocolFatalError &&
        !streamState.isError
          ? 0
          : procResult.exitCode;
      let latest = readRun(runMeta.runId, { reconcileStale: false, runsDir });
      if (!procResult.timedOut && !wasAborted && effectiveExitCode !== 0 && latest?.status !== "killed") {
        // Yield briefly so an external process calling killRun() finishes persisting status="killed"
        // after terminating the child PID, avoiding a cross-process race overwriting "killed" with "failed".
        await new Promise((r) => setTimeout(r, 80));
        latest = readRun(runMeta.runId, { reconcileStale: false, runsDir });
      }
      const wasKilled =
        latest?.status === "killed" || (!procResult.timedOut && wasAborted);
      const ok =
        !procResult.timedOut &&
        !wasKilled &&
        !protocolFatalError &&
        effectiveExitCode === 0 &&
        !streamState.isError;
      const stderrTail = ok
        ? ""
        : tailLines([procResult.stderr, protocolFatalError].filter(Boolean).join("\n"));

      const status =
        latest?.status === "killed"
          ? "killed"
          : procResult.timedOut
            ? "timeout"
            : wasKilled
              ? "killed"
              : ok
                ? "done"
                : "failed";

      const shouldInspectFiles = mode === "write" || Boolean(worktreeMeta);
      const changedFiles = shouldInspectFiles
        ? inspectChangedFiles(effectiveCwd).files
        : [];

      const resolvedConfirmedSessionId =
        streamState.sessionId || confirmedSessionId || "";
      const resolvedSessionId =
        resolvedConfirmedSessionId || latest?.sessionId || options.resume || "";
      let sessionArchived = archivedInCodexSession;
      if (
        agent === "codex" &&
        effectiveAutoArchive &&
        !externalResume &&
        resolvedConfirmedSessionId &&
        !sessionArchived
      ) {
        sessionArchived = runCodexSessionArchiveAction(
          "archive",
          resolvedBin,
          resolvedConfirmedSessionId,
          {
            env,
            cwd: effectiveCwd,
          },
        );
      }

      const patch = {
        status,
        finishedAt: latest?.finishedAt || Date.now(),
        durationMs: procResult.durationMs,
        exitCode: effectiveExitCode,
        timedOut: procResult.timedOut,
        sessionId: resolvedSessionId,
        sessionArchived,
        resolvedModel: streamState.model || options.model || "",
        effort: effort || streamState.effort || latest?.effort || "",
        resolvedServiceTier:
          streamState.serviceTier || serviceTier || latest?.resolvedServiceTier || "",
        toolCount: streamState.toolCount,
        usage: streamState.usage,
        costUsd: streamState.costUsd,
        changedFiles,
        finalTextPreview: compactText(finalText, 240),
        finalOutput: boundFinalOutput(finalText, MAX_FINAL_OUTPUT_CHARS),
        stderrTail,
      };
      if (!wasKilled) {
        patch.lastEvent = ok
          ? `Completed: ${compactText(finalText, 95) || "OK"}`
          : procResult.timedOut
            ? `Timed out after ${timeoutSec}s`
            : `Failed (exit=${effectiveExitCode}): ${compactText(stderrTail || finalText, 85)}`;
      } else if (wasAborted && latest?.status !== "killed") {
        patch.lastEvent = "Cancelled by caller";
      }

      // Close any lingering unanswered question while status is transitioning to terminal.
      try {
        closeRunQuestion(runMeta.runId, "", { reason: "Run finished", runsDir });
      } catch {
        // Ignore question cleanup errors during completion
      }

      let persistedStatus = status;
      let finalMeta =
        updateRun(
          runMeta.runId,
          (curr) => {
            const preserveKilled = curr.status === "killed";
            const nextStatus = preserveKilled ? "killed" : status;
            persistedStatus = nextStatus;
            const nextPatch = {
              ...patch,
              status: nextStatus,
              finishedAt: curr.finishedAt || patch.finishedAt,
            };
            if (preserveKilled) {
              delete nextPatch.lastEvent;
            }
            return nextPatch;
          },
          { runsDir },
        ) ||
        latest ||
        activeMeta;

      try {
        const expired = expirePendingSteers(
          runMeta.runId,
          "Run finished before steer was delivered",
          { runsDir },
        );
        if (expired?.run) {
          finalMeta = expired.run;
        }
      } catch {
        // Ignore steer expiration errors during completion cleanup
      }

      const finalOk = ok && persistedStatus !== "killed";

      return {
        ok: finalOk,
        runId: runMeta.runId,
        rootRunId: runMeta.rootRunId,
        parentRunId: runMeta.parentRunId,
        conversationId: runMeta.conversationId || null,
        depth: runMeta.depth,
        pid: spawned.pid,
        agent,
        mode,
        dangerFullAccess: effectiveFullAccess,
        contextWindow: contextBadge || null,
        steerChannel,
        sessionArchived,
        cwd: effectiveCwd,
        model: options.model || streamState.model || "",
        effort: effort || streamState.effort || finalMeta?.effort || "",
        serviceTier:
          streamState.serviceTier || serviceTier || finalMeta?.resolvedServiceTier || "",
        sessionId: resolvedSessionId,
        exitCode: effectiveExitCode,
        timedOut: procResult.timedOut,
        timeoutSec: finalMeta?.timeoutSec ?? timeoutSec,
        noTimeout: Boolean(finalMeta?.noTimeout ?? noTimeout),
        durationMs: procResult.durationMs,
        usage: streamState.usage,
        costUsd: streamState.costUsd,
        worktree: finalMeta?.worktree ?? worktreeMeta ?? null,
        changedFiles: finalMeta?.changedFiles ?? changedFiles,
        text: finalText,
        stderrTail,
        meta: finalMeta,
      };
    })
    .catch((err) => {
      if (claudeCloseTimer) {
        clearTimeout(claudeCloseTimer);
        claudeCloseTimer = null;
      }
      stopSteerWatcher();
      if (codexController) {
        codexController.cleanup();
      }
      const msg = err instanceof Error ? err.message : String(err);
      try {
        closeRunQuestion(runMeta.runId, "", { reason: "Run finished", runsDir });
      } catch {
        // Ignore cleanup errors
      }
      let finalMeta = null;
      try {
        finalMeta = updateRun(
          runMeta.runId,
          (curr) => {
            const preserveKilled = curr.status === "killed";
            const nextPatch = {
              status: preserveKilled ? "killed" : "failed",
              finishedAt: curr.finishedAt || Date.now(),
              stderrTail: msg,
            };
            if (!preserveKilled) {
              nextPatch.lastEvent = `Failed: ${compactText(msg, 95)}`;
            }
            return nextPatch;
          },
          { runsDir },
        );
      } catch {
        // Ignore persistence errors in fatal catch
      }
      try {
        const expired = expirePendingSteers(
          runMeta.runId,
          "Run finished before steer was delivered",
          { runsDir },
        );
        if (expired?.run) {
          finalMeta = expired.run;
        }
      } catch {
        // Ignore cleanup errors
      }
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
        dangerFullAccess: effectiveFullAccess,
        contextWindow: contextBadge || null,
        cwd: effectiveCwd,
        model: options.model || "",
        sessionId: options.resume || "",
        exitCode: 1,
        timedOut: false,
        durationMs: 0,
        usage: null,
        costUsd: null,
        worktree: finalMeta?.worktree ?? worktreeMeta ?? null,
        changedFiles: [],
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
      cwd: effectiveCwd,
      worktree: activeMeta?.worktree ?? worktreeMeta ?? null,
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

  validateStrictBooleanOptions(options);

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
      ? options.dangerFullAccess
      : rawMode.endsWith("+full");

  const inheritedAutoArchiveSessions =
    options.autoArchiveSessions !== undefined
      ? options.autoArchiveSessions
      : typeof existing.autoArchiveSessions === "boolean"
        ? existing.autoArchiveSessions
        : undefined;
  const inheritedNoTimeout =
    options.noTimeout !== undefined
      ? options.noTimeout
      : options.timeoutSec === undefined && existing.noTimeout
        ? true
        : undefined;

  const caller = options.caller || env.EXTERNAL_SWARM_CALLER || "cli";
  const bypassDepthGuard =
    options.bypassDepthGuard ?? (caller === "panel" || caller === "cli");

  const hasExplicitCwd =
    options.cwd !== undefined &&
    options.cwd !== null &&
    String(options.cwd).trim() !== "";
  const parentWorktree = existing.worktree;
  const canReuseParentWorktree = Boolean(
    !hasExplicitCwd &&
      parentWorktree?.managed &&
      !parentWorktree.cleaned &&
      parentWorktree.path &&
      fs.existsSync(parentWorktree.path) &&
      fs.statSync(parentWorktree.path).isDirectory(),
  );
  let targetCwd = hasExplicitCwd ? options.cwd : existing.cwd;
  if (canReuseParentWorktree) {
    targetCwd = parentWorktree.path;
  } else if (
    !hasExplicitCwd &&
    (!targetCwd || !fs.existsSync(targetCwd)) &&
    parentWorktree?.repoRoot &&
    fs.existsSync(parentWorktree.repoRoot)
  ) {
    targetCwd = parentWorktree.repoRoot;
  }

  return spawnRun({
    ...options,
    agent: existing.agent,
    cwd: targetCwd,
    ...(canReuseParentWorktree && !options.worktree
      ? { _reuseWorktree: parentWorktree }
      : {}),
    mode: baseMode,
    dangerFullAccess,
    autoArchiveSessions: inheritedAutoArchiveSessions,
    noTimeout: inheritedNoTimeout,
    model: options.model !== undefined ? options.model : existing.model,
    effort: options.effort !== undefined ? options.effort : existing.effort,
    serviceTier:
      options.serviceTier !== undefined
        ? options.serviceTier
        : existing.serviceTier || existing.resolvedServiceTier || undefined,
    contextWindow:
      options.contextWindow !== undefined
        ? options.contextWindow
        : existing.contextWindow || undefined,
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

export async function steerRun(
  runId,
  {
    message,
    sender = "cli",
    mode = "steer",
    waitForDeliveryMs = 1500,
    signal,
  } = {},
  { runsDir = getRunsDir() } = {},
) {
  const queued = queueRunSteer(
    runId,
    { message, sender, mode },
    { runsDir },
  );
  if (!queued?.ok) {
    return queued || { ok: false, reason: "Failed to queue steer" };
  }

  const supportsLive = Boolean(queued.run?.steerChannel?.supported);
  const waitMs = Number.isFinite(Number(waitForDeliveryMs))
    ? Math.max(0, Number(waitForDeliveryMs))
    : 1500;

  if (supportsLive && waitMs > 0) {
    const waited = await waitForSteerDelivery(runId, queued.steer.id, {
      timeoutMs: waitMs,
      runsDir,
      signal,
    });
    const finalSteer = waited?.steer || queued.steer;
    const finalRun = waited?.run || queued.run;
    if (finalSteer.status === "failed" || finalSteer.status === "expired") {
      return {
        ok: false,
        delivered: false,
        deliveryMethod: finalSteer.deliveryMethod || finalSteer.status,
        reason: finalSteer.error || "Steer could not be delivered",
        steer: finalSteer,
        run: finalRun,
      };
    }
    if (
      finalSteer.status !== "delivered" &&
      finalRun &&
      finalRun.status !== "running" &&
      finalRun.status !== "starting"
    ) {
      return {
        ok: false,
        delivered: false,
        deliveryMethod: finalSteer.deliveryMethod || "expired",
        reason:
          finalSteer.error ||
          `Run finished (${finalRun.status}) before steer was delivered`,
        steer: finalSteer,
        run: finalRun,
      };
    }
    return {
      ok: true,
      delivered: finalSteer.status === "delivered",
      deliveryMethod:
        finalSteer.deliveryMethod ||
        (finalSteer.status === "delivered"
          ? queued.run.steerChannel.protocol
          : "queued"),
      steer: finalSteer,
      run: finalRun,
    };
  }

  return {
    ok: true,
    delivered: false,
    deliveryMethod: supportsLive ? "queued" : "inbox-only",
    steer: queued.steer,
    run: queued.run,
  };
}
