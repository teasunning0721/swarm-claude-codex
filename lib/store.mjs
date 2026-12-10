import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { getRunsDir, getSwarmRoot, realpathNativeSafe } from "./paths.mjs";
import { normalizeAgentId, PROVIDERS, PROVIDER_ORDER, SwarmError } from "./providers.mjs";

export { SwarmError };

export const SWARM_ROOT = getSwarmRoot();
export const RUNS_DIR = getRunsDir();
export const DEFAULT_TIMEOUT_SEC = 3600;
export const DEFAULT_AUTO_TIMEOUT_ENABLED = true;
export const DEFAULT_CLAUDE_CONTEXT_WINDOW = "1m";
export const DEFAULT_CODEX_CONTEXT_WINDOW = 666000;
export const DEFAULT_CODEX_AUTOCOMPACT_TOKENS = 580000;
export const DEFAULT_FULL_ACCESS = true;
export const DEFAULT_CLAUDE_CHROME_ENABLED = true;
export const DEFAULT_OFFICIAL_PLUGINS_ENABLED = true;
export const DEFAULT_AUTO_ARCHIVE_SESSIONS = true;
export const DEFAULT_HOST_CONTEXT_ENABLED = true;
export const HOST_CONTEXT_SOURCE_KEYS = Object.freeze(["workspaceInstructions", "hostMemory", "sessionHistory", "siblingRuns"]);
export const DEFAULT_HOST_CONTEXT_SOURCES = Object.freeze({
  workspaceInstructions: true, hostMemory: true, sessionHistory: true, siblingRuns: true,
});
export const MAX_HOST_CONTEXT_DIGEST_BYTES = 24576;
export const AGENT_OVERRIDE_FIELDS = Object.freeze(["bin", "homeDir", "profile", "defaultModel", "defaultEffort", "defaultServiceTier"]);

const RUN_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTIVE_STATUSES = new Set(["running", "starting"]);
const STOPPED_STATUSES = new Set(["timeout", "killed", "interrupted"]);
const DISABLED_TIMEOUT_TOKENS = new Set([
  "0",
  "false",
  "off",
  "no",
  "none",
  "disabled",
  "disable",
  "infinite",
  "infinity",
  "unlimited",
]);
const ENABLED_TIMEOUT_TOKENS = new Set([
  "1",
  "true",
  "on",
  "yes",
  "enabled",
  "enable",
]);
const STALE_GRACE_MS = 6000;
const LOCK_STALE_AGE_MS = 30000;
const LOCK_CORRUPT_GRACE_MS = 100;
const MAX_FINAL_OUTPUT_CHARS = 16384;
const MAX_SET_TIMEOUT_MS = 2147483000;
const WAIT_POLL_INTERVAL_MS = 500;
const IS_POSIX = process.platform !== "win32";
const SECURE_DIR_MODE = 0o700;
const SECURE_FILE_MODE = 0o600;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_SAB = new SharedArrayBuffer(4);
const SLEEP_INT32 = new Int32Array(SLEEP_SAB);

function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(SLEEP_INT32, 0, 0, ms);
}

function isSymlinkPath(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertNotSymlink(targetPath) {
  if (isSymlinkPath(targetPath)) {
    throw new Error(`Refusing to access symlink target: ${targetPath}`);
  }
}

function isSystemSharedDir(dirPath) {
  const resolved = path.resolve(String(dirPath || ""));
  if (path.dirname(resolved) === resolved) return true;
  const cmp = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const systemDirs = [
    os.tmpdir(),
    realpathNativeSafe(os.tmpdir()),
    os.homedir(),
    "/tmp",
    "/var",
    "/var/tmp",
    "/private/tmp",
    "/private/var",
    "/private/var/tmp",
  ].filter(Boolean);
  for (const sysDir of systemDirs) {
    if (!sysDir) continue;
    const norm = path.resolve(sysDir);
    if (cmp === (process.platform === "win32" ? norm.toLowerCase() : norm)) {
      return true;
    }
  }
  return false;
}

function hasSymlinkWithinBase(targetPath, baseDir) {
  const resolvedBase = path.resolve(String(baseDir));
  const resolvedTarget = path.resolve(String(targetPath));
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return true;
  }
  if (isSymlinkPath(resolvedBase)) {
    return true;
  }
  if (!rel) return false;
  const parts = rel.split(path.sep).filter(Boolean);
  let curr = resolvedBase;
  for (const part of parts) {
    curr = path.join(curr, part);
    if (isSymlinkPath(curr)) {
      return true;
    }
  }
  return false;
}

function assertSafeWithinBase(targetPath, baseDir) {
  if (hasSymlinkWithinBase(targetPath, baseDir)) {
    throw new Error(
      `Refusing symlink or unsafe path inside managed directory: ${targetPath}`,
    );
  }
}

function mkdirSecure(dirPath, { chmodLeaf = false } = {}) {
  fs.mkdirSync(
    dirPath,
    IS_POSIX ? { recursive: true, mode: SECURE_DIR_MODE } : { recursive: true },
  );
  if (IS_POSIX && chmodLeaf) {
    try {
      fs.chmodSync(dirPath, SECURE_DIR_MODE);
    } catch {
      // best-effort POSIX directory hardening
    }
  }
}

function resolveRunsDir(runsDir) {
  return runsDir ? path.resolve(String(runsDir)) : getRunsDir();
}

function resolveSettingsPath({ swarmRoot = "", runsDir = "", env = process.env } = {}) {
  if (swarmRoot) {
    return path.join(path.resolve(String(swarmRoot)), "settings.json");
  }
  if (runsDir) {
    return path.join(path.dirname(path.resolve(String(runsDir))), "settings.json");
  }
  return path.join(getSwarmRoot(env), "settings.json");
}

export function isDisableTimeoutToken(value) {
  return DISABLED_TIMEOUT_TOKENS.has(String(value ?? "").trim().toLowerCase());
}

export function parseBooleanSettingToken(value) {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null) return null;
  const token = String(value).trim().toLowerCase();
  if (!token) return null;
  if (DISABLED_TIMEOUT_TOKENS.has(token)) return false;
  if (ENABLED_TIMEOUT_TOKENS.has(token)) return true;
  return null;
}

export function parseContextTokens(value) {
  if (value === undefined || value === null || typeof value === "boolean") {
    return NaN;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return NaN;
    return Math.trunc(value);
  }
  const raw = String(value).trim().toLowerCase();
  if (!raw) return NaN;
  if (raw === "default" || raw === "off" || raw === "none" || raw === "0") {
    return 0;
  }
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
  if (!match) return NaN;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num < 0) return NaN;
  const unit = (match[2] || "").toLowerCase();
  const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  return Math.round(num * mult);
}

export function normalizeClaudeContextWindow(value) {
  if (value === undefined || value === null || typeof value === "boolean") {
    return null;
  }
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (raw === "default" || raw === "off" || raw === "none" || raw === "auto") {
    return "default";
  }
  const tokens = parseContextTokens(raw);
  if (!Number.isFinite(tokens)) return null;
  if (tokens === 0) return "default";
  if (tokens < 100_000 || tokens > 1_000_000) return null;
  if (tokens === 1_000_000) return "1m";
  return `${Math.round(tokens / 1000)}k`;
}

export function computeDefaultCodexAutoCompact(contextTokens) {
  const n = Number(contextTokens);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (Math.trunc(n) === DEFAULT_CODEX_CONTEXT_WINDOW) {
    return DEFAULT_CODEX_AUTOCOMPACT_TOKENS;
  }
  return Math.max(1, Math.min(Math.trunc(n) - 1000, Math.round(n * 0.87)));
}

function agentMap(fn) {
  return Object.fromEntries(PROVIDER_ORDER.map((id) => [id, fn(id)]));
}

function isSettingsObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configuredAgent(raw) {
  const id = normalizeAgentId(raw);
  if (!id) throw new SwarmError("UNKNOWN_AGENT", `Unsupported agent "${raw}".`);
  return id;
}

function overrideError(agent, field, reason) {
  return new SwarmError("INVALID_OVERRIDE", `Invalid agentOverrides.${agent}.${field}: ${reason}`, { agent });
}

function validateOverridePath(agent, field, value, platform, checkFilesystem) {
  const impl = platform === "win32" ? path.win32 : path.posix;
  if (/^[\\/]{2}/.test(value) || !impl.isAbsolute(value) ||
      (platform === "win32" && !/^[A-Za-z]:[\\/]/.test(value))) {
    throw overrideError(agent, field, "expected a local absolute path.");
  }
  if (field === "bin" && platform === "win32" && !/\.(?:exe|cmd|bat|js|mjs)$/i.test(value)) {
    throw overrideError(agent, field, "unsupported Windows executable extension.");
  }
  if (!checkFilesystem) return value;
  try {
    const st = fs.lstatSync(value);
    if (field === "homeDir") {
      if (!st.isDirectory()) throw new Error();
    } else {
      if (!st.isFile()) throw new Error();
      if (platform !== "win32" && !/\.(?:js|mjs)$/i.test(value)) {
        if (!(st.mode & 0o111)) throw new Error();
        if (IS_POSIX) fs.accessSync(value, fs.constants.X_OK);
      }
    }
  } catch {
    throw overrideError(agent, field, field === "homeDir"
      ? "expected an existing directory (not a symlink)."
      : "expected an existing runnable file (not a symlink).");
  }
  return value;
}

function normalizeAgentOverrideField(agentId, key, value, platform, checkFilesystem) {
  const id = configuredAgent(agentId);
  if (!AGENT_OVERRIDE_FIELDS.includes(key)) {
    throw overrideError(id, key, "unsupported field.");
  }
  if (value === null) return null;
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(
    key === "defaultEffort" || key === "defaultServiceTier" ? value.trim() : value,
  )) {
    throw overrideError(id, key, "expected a string without control characters.");
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (key === "defaultEffort") {
    const effort = trimmed.toLowerCase();
    const provider = PROVIDERS[id];
    if (!provider.capabilities.supportsEffort || !provider.efforts.includes(effort)) {
      throw overrideError(id, key, "unsupported reasoning effort.");
    }
    return effort;
  }
  if (key === "defaultServiceTier") {
    if (id !== "codex" || trimmed.toLowerCase() !== "fast") {
      throw overrideError(id, key, 'only Codex supports the "fast" default service tier.');
    }
    return "fast";
  }
  if (key === "bin" || key === "homeDir") return validateOverridePath(id, key, trimmed, platform, checkFilesystem);
  if (key === "profile" && (!/^[A-Za-z0-9._-]{1,64}$/.test(trimmed) || trimmed === "." || trimmed.includes(".."))) {
    throw overrideError(id, key, "expected a safe profile name.");
  }
  if (key === "defaultModel" && trimmed.length > 200) {
    throw overrideError(id, key, "expected a non-empty model name of at most 200 characters.");
  }
  return trimmed;
}

export function validateAgentOverrideField(agentId, key, value, { platform = process.platform } = {}) {
  return normalizeAgentOverrideField(agentId, key, value, platform, true);
}

export function validateAgentOverride(agentId, rawOverride, opts = {}) {
  const id = configuredAgent(agentId);
  if (!isSettingsObject(rawOverride)) throw overrideError(id, "*", "expected an object.");
  return Object.fromEntries(Object.entries(rawOverride)
    .map(([key, value]) => [key, validateAgentOverrideField(id, key, value, opts)])
    .filter(([, value]) => value !== null));
}

function readAgentSettings(raw, platform) {
  const enabledAgents = {};
  const agentOverrides = {};
  const overrideWarnings = {};
  if (isSettingsObject(raw?.enabledAgents)) {
    for (const [key, value] of Object.entries(raw.enabledAgents)) {
      const id = normalizeAgentId(key);
      if (id && typeof value === "boolean") enabledAgents[id] = value;
    }
  }
  if (isSettingsObject(raw?.agentOverrides)) {
    for (const [key, fields] of Object.entries(raw.agentOverrides)) {
      const id = normalizeAgentId(key);
      if (!id || !isSettingsObject(fields)) continue;
      for (const [field, value] of Object.entries(fields)) {
        try {
          // Keep a configured bin even if it has disappeared. Discovery must
          // report it unavailable rather than silently selecting a different executable.
          const valid = normalizeAgentOverrideField(id, field, value, platform, field !== "bin");
          if (valid !== null) (agentOverrides[id] ??= {})[field] = valid;
        } catch {
          // Ignore unsafe persisted values; reject them explicitly on writes.
          if (field === "defaultEffort") {
            (overrideWarnings[id] ??= []).push("Ignoring invalid or unsupported persisted defaultEffort for " + id + ".");
          }
        }
      }
    }
  }
  return { enabledAgents, agentOverrides, overrideWarnings };
}

function mergeAgentSettings(persisted, patch, platform, allowOverrides) {
  const enabledAgents = patch.reset === true ? {} : { ...persisted.enabledAgents };
  const agentOverrides = allowOverrides && patch.reset === true ? {} : { ...persisted.agentOverrides };
  if (patch.enabledAgents !== undefined) {
    if (!isSettingsObject(patch.enabledAgents)) throw new SwarmError("INVALID_SETTINGS", "enabledAgents must be an object.");
    for (const [key, value] of Object.entries(patch.enabledAgents)) {
      const id = configuredAgent(key);
      if (value === null) delete enabledAgents[id];
      else if (typeof value === "boolean") enabledAgents[id] = value;
      else throw new SwarmError("INVALID_SETTINGS", `enabledAgents.${id} must be a boolean or null.`, { agent: id });
    }
  }
  if (patch.agentOverrides !== undefined) {
    if (!isSettingsObject(patch.agentOverrides)) throw new SwarmError("INVALID_OVERRIDE", "agentOverrides must be an object.");
    for (const [key, fields] of Object.entries(patch.agentOverrides)) {
      const id = configuredAgent(key);
      if (fields === null) {
        delete agentOverrides[id];
        continue;
      }
      if (!isSettingsObject(fields)) throw overrideError(id, "*", "expected an object or null.");
      if (!Object.keys(fields).length) {
        delete agentOverrides[id];
        continue;
      }
      const merged = { ...agentOverrides[id] };
      for (const [field, value] of Object.entries(fields)) {
        const valid = validateAgentOverrideField(id, field, value, { platform });
        if (valid === null) delete merged[field];
        else merged[field] = valid;
      }
      if (Object.keys(merged).length) agentOverrides[id] = merged;
      else delete agentOverrides[id];
    }
  }
  if (!PROVIDER_ORDER.some((id) => enabledAgents[id] ?? PROVIDERS[id].defaultEnabled)) {
    throw new SwarmError("INVALID_SETTINGS", "At least one agent must remain enabled.");
  }
  return { enabledAgents, agentOverrides };
}

export function parseEnvTimeoutOverrides(env = process.env) {
  let autoTimeout = null;
  let defaultTimeoutSec = null;
  let claudeContextWindow = null;
  let codexContextWindow = null;
  let codexAutoCompactTokens = null;
  let defaultFullAccess = null;
  let claudeChromeEnabled = null;
  let enableOfficialPlugins = null;
  let autoArchiveSessions = null;

  const rawToggle = env?.EXTERNAL_SWARM_AUTO_TIMEOUT;
  if (rawToggle !== undefined && rawToggle !== null && String(rawToggle).trim() !== "") {
    const parsedToggle = parseBooleanSettingToken(rawToggle);
    if (parsedToggle !== null) {
      autoTimeout = parsedToggle;
    }
  }

  let envLockedTimeoutSource = autoTimeout !== null ? "EXTERNAL_SWARM_AUTO_TIMEOUT" : null;
  const rawDefault = env?.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;
  if (rawDefault !== undefined && rawDefault !== null && String(rawDefault).trim() !== "") {
    const token = String(rawDefault).trim().toLowerCase();
    if (DISABLED_TIMEOUT_TOKENS.has(token)) {
      if (autoTimeout === null) {
        autoTimeout = false;
        envLockedTimeoutSource = "EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC";
      }
    } else {
      const parsed = Number.parseFloat(String(rawDefault));
      if (Number.isFinite(parsed) && parsed > 0) {
        defaultTimeoutSec = parsed;
        envLockedTimeoutSource ??= "EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC";
      }
    }
  }

  const rawClaudeCtx = env?.EXTERNAL_SWARM_CLAUDE_CONTEXT_WINDOW;
  if (rawClaudeCtx !== undefined && rawClaudeCtx !== null && String(rawClaudeCtx).trim() !== "") {
    const norm = normalizeClaudeContextWindow(rawClaudeCtx);
    if (norm !== null) claudeContextWindow = norm;
  }

  const rawCodexCtx = env?.EXTERNAL_SWARM_CODEX_CONTEXT_WINDOW;
  if (rawCodexCtx !== undefined && rawCodexCtx !== null && String(rawCodexCtx).trim() !== "") {
    const parsed = parseContextTokens(rawCodexCtx);
    if (Number.isFinite(parsed) && parsed >= 0) codexContextWindow = parsed;
  }

  const rawCodexCompact = env?.EXTERNAL_SWARM_CODEX_AUTOCOMPACT;
  if (rawCodexCompact !== undefined && rawCodexCompact !== null && String(rawCodexCompact).trim() !== "") {
    const parsed = parseContextTokens(rawCodexCompact);
    if (Number.isFinite(parsed) && parsed >= 0) codexAutoCompactTokens = parsed;
  }

  const rawFullAccess = env?.EXTERNAL_SWARM_FULL_ACCESS;
  if (rawFullAccess !== undefined && rawFullAccess !== null && String(rawFullAccess).trim() !== "") {
    const parsed = parseBooleanSettingToken(rawFullAccess);
    if (parsed !== null) defaultFullAccess = parsed;
  }

  const rawClaudeChrome = env?.EXTERNAL_SWARM_CLAUDE_CHROME;
  if (rawClaudeChrome !== undefined && rawClaudeChrome !== null && String(rawClaudeChrome).trim() !== "") {
    const parsed = parseBooleanSettingToken(rawClaudeChrome);
    if (parsed !== null) claudeChromeEnabled = parsed;
  }

  const rawPlugins = env?.EXTERNAL_SWARM_OFFICIAL_PLUGINS;
  if (rawPlugins !== undefined && rawPlugins !== null && String(rawPlugins).trim() !== "") {
    const parsed = parseBooleanSettingToken(rawPlugins);
    if (parsed !== null) enableOfficialPlugins = parsed;
  }

  const rawArchive = env?.EXTERNAL_SWARM_AUTO_ARCHIVE;
  if (rawArchive !== undefined && rawArchive !== null && String(rawArchive).trim() !== "") {
    const parsed = parseBooleanSettingToken(rawArchive);
    if (parsed !== null) autoArchiveSessions = parsed;
  }

  const allowed = new Set(
    String(env?.EXTERNAL_SWARM_ENABLED_AGENTS ?? "").split(",").map(normalizeAgentId).filter(Boolean),
  );
  return {
    enabledAgents: allowed.size ? agentMap((id) => allowed.has(id)) : null,
    hostContextEnabled: parseBooleanSettingToken(env?.EXTERNAL_SWARM_HOST_CONTEXT),
    autoTimeout,
    envLockedTimeoutSource,
    defaultTimeoutSec,
    claudeContextWindow,
    codexContextWindow,
    codexAutoCompactTokens,
    defaultFullAccess,
    claudeChromeEnabled,
    enableOfficialPlugins,
    autoArchiveSessions,
  };
}

function readSettingsFileStatus(filePath) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      let st;
      try {
        st = fs.lstatSync(filePath);
      } catch (err) {
        if (err?.code === "ENOENT") {
          return { exists: false, corrupt: false, data: null };
        }
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        return { exists: true, corrupt: true, data: null };
      }
      const raw = fs.readFileSync(filePath, "utf8");
      if (!raw.trim()) {
        if (attempt < 9) {
          sleepSync(4 + attempt * 2);
          continue;
        }
        return { exists: true, corrupt: true, data: null };
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { exists: true, corrupt: true, data: null };
      }
      return { exists: true, corrupt: false, data: parsed };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { exists: false, corrupt: false, data: null };
      }
      const retryable =
        RETRYABLE_FS_CODES.has(err?.code) || err instanceof SyntaxError;
      if (retryable && attempt < 9) {
        sleepSync(4 + attempt * 2);
        continue;
      }
      return { exists: true, corrupt: true, data: null };
    }
  }
  return { exists: true, corrupt: true, data: null };
}

export function readSettings({ swarmRoot = "", runsDir = "", env = process.env, platform = process.platform } = {}) {
  const settingsPath = resolveSettingsPath({ swarmRoot, runsDir, env });
  const settingsDir = path.dirname(settingsPath);
  const fileStatus =
    !isSystemSharedDir(settingsDir) && isSymlinkPath(settingsDir)
      ? { exists: false, corrupt: false, data: null }
      : readSettingsFileStatus(settingsPath);
  const raw = fileStatus.data;
  const settingsCorrupt = Boolean(fileStatus.corrupt);
  const persistedAuto =
    typeof raw?.autoTimeoutEnabled === "boolean"
      ? raw.autoTimeoutEnabled
      : DEFAULT_AUTO_TIMEOUT_ENABLED;
  const parsedPersistedSec =
    raw?.defaultTimeoutSec !== undefined &&
    raw?.defaultTimeoutSec !== null &&
    typeof raw?.defaultTimeoutSec !== "boolean"
      ? Number(raw.defaultTimeoutSec)
      : NaN;
  const persistedSec =
    Number.isFinite(parsedPersistedSec) && parsedPersistedSec > 0
      ? parsedPersistedSec
      : DEFAULT_TIMEOUT_SEC;

  const persistedClaudeCtx =
    normalizeClaudeContextWindow(raw?.claudeContextWindow) ??
    DEFAULT_CLAUDE_CONTEXT_WINDOW;
  const parsedCodexCtx = parseContextTokens(raw?.codexContextWindow);
  const persistedCodexCtx =
    Number.isFinite(parsedCodexCtx) && parsedCodexCtx >= 0
      ? parsedCodexCtx
      : DEFAULT_CODEX_CONTEXT_WINDOW;
  const parsedCodexCompact = parseContextTokens(raw?.codexAutoCompactTokens);
  let persistedCodexCompact =
    Number.isFinite(parsedCodexCompact) && parsedCodexCompact >= 0
      ? parsedCodexCompact
      : computeDefaultCodexAutoCompact(persistedCodexCtx);
  if (persistedCodexCtx === 0) {
    persistedCodexCompact = 0;
  } else if (persistedCodexCompact >= persistedCodexCtx) {
    persistedCodexCompact = computeDefaultCodexAutoCompact(persistedCodexCtx);
  }

  const persistedFullAccess =
    typeof raw?.defaultFullAccess === "boolean"
      ? raw.defaultFullAccess
      : DEFAULT_FULL_ACCESS;
  const persistedClaudeChrome =
    typeof raw?.claudeChromeEnabled === "boolean"
      ? raw.claudeChromeEnabled
      : DEFAULT_CLAUDE_CHROME_ENABLED;
  const persistedOfficialPlugins =
    typeof raw?.enableOfficialPlugins === "boolean"
      ? raw.enableOfficialPlugins
      : DEFAULT_OFFICIAL_PLUGINS_ENABLED;
  const persistedAutoArchive =
    typeof raw?.autoArchiveSessions === "boolean"
      ? raw.autoArchiveSessions
      : DEFAULT_AUTO_ARCHIVE_SESSIONS;
  const persistedUpdatedAt = finiteNumOr(raw?.updatedAt, null);

  const { overrideWarnings, ...persistedAgents } = readAgentSettings(raw, platform);
  const hasPersistedHostContext = typeof raw?.hostContextEnabled === "boolean";
  const persistedHostContextEnabled = hasPersistedHostContext ? raw.hostContextEnabled : DEFAULT_HOST_CONTEXT_ENABLED;
  const persistedHostContextSources = Object.fromEntries(HOST_CONTEXT_SOURCE_KEYS
    .filter((key) => typeof raw?.hostContextSources?.[key] === "boolean")
    .map((key) => [key, raw.hostContextSources[key]]));
  const envOverrides = parseEnvTimeoutOverrides(env);
  const hostContextSource = envOverrides.hostContextEnabled !== null ? "env" : hasPersistedHostContext ? "persisted" : "default";
  const enabledAgents = envOverrides.enabledAgents ?? agentMap(
    (id) => persistedAgents.enabledAgents[id] ?? PROVIDERS[id].defaultEnabled,
  );
  const enabledAgentsSource = agentMap((id) => envOverrides.enabledAgents ? "env"
    : Object.hasOwn(persistedAgents.enabledAgents, id) ? "persisted" : "default");
  const agentOverrides = persistedAgents.agentOverrides;
  const autoTimeoutEnabled =
    envOverrides.autoTimeout !== null ? envOverrides.autoTimeout : persistedAuto;
  const defaultTimeoutSec =
    envOverrides.defaultTimeoutSec !== null
      ? envOverrides.defaultTimeoutSec
      : persistedSec;
  const claudeContextWindow =
    envOverrides.claudeContextWindow !== null
      ? envOverrides.claudeContextWindow
      : persistedClaudeCtx;
  const codexContextWindow =
    envOverrides.codexContextWindow !== null
      ? envOverrides.codexContextWindow
      : persistedCodexCtx;
  let codexAutoCompactTokens =
    envOverrides.codexAutoCompactTokens !== null
      ? envOverrides.codexAutoCompactTokens
      : envOverrides.codexContextWindow !== null
        ? computeDefaultCodexAutoCompact(codexContextWindow)
        : persistedCodexCompact;
  if (codexContextWindow === 0) {
    codexAutoCompactTokens = 0;
  } else if (codexAutoCompactTokens >= codexContextWindow) {
    codexAutoCompactTokens = computeDefaultCodexAutoCompact(codexContextWindow);
  }
  const defaultFullAccess =
    envOverrides.defaultFullAccess !== null
      ? envOverrides.defaultFullAccess
      : persistedFullAccess;
  const claudeChromeEnabled =
    envOverrides.claudeChromeEnabled !== null
      ? envOverrides.claudeChromeEnabled
      : persistedClaudeChrome;
  const enableOfficialPlugins =
    envOverrides.enableOfficialPlugins !== null
      ? envOverrides.enableOfficialPlugins
      : persistedOfficialPlugins;
  const autoArchiveSessions =
    envOverrides.autoArchiveSessions !== null
      ? envOverrides.autoArchiveSessions
      : persistedAutoArchive;

  return {
    autoTimeoutEnabled,
    defaultTimeoutSec,
    envLockedTimeoutSource: envOverrides.envLockedTimeoutSource,
    effectiveTimeoutSec: autoTimeoutEnabled ? defaultTimeoutSec : null,
    claudeContextWindow,
    codexContextWindow,
    codexAutoCompactTokens,
    defaultFullAccess,
    claudeChromeEnabled,
    enableOfficialPlugins,
    autoArchiveSessions,
    enabledAgents,
    enabledAgentsSource,
    agentOverrides,
    overrideWarnings,
    hostContextEnabled: envOverrides.hostContextEnabled ?? persistedHostContextEnabled,
    hostContextSource,
    hostContextSources: { ...DEFAULT_HOST_CONTEXT_SOURCES, ...persistedHostContextSources },
    persisted: {
      ...persistedAgents,
      hostContextEnabled: persistedHostContextEnabled,
      hostContextSources: persistedHostContextSources,
      autoTimeoutEnabled: persistedAuto,
      defaultTimeoutSec: persistedSec,
      claudeContextWindow: persistedClaudeCtx,
      codexContextWindow: persistedCodexCtx,
      codexAutoCompactTokens: persistedCodexCompact,
      defaultFullAccess: persistedFullAccess,
      claudeChromeEnabled: persistedClaudeChrome,
      enableOfficialPlugins: persistedOfficialPlugins,
      autoArchiveSessions: persistedAutoArchive,
      updatedAt: persistedUpdatedAt,
    },
    envOverrides,
    settingsPath,
    settingsCorrupt,
  };
}

export function updateSettings(
  patch = {},
  { swarmRoot = "", runsDir = "", env = process.env, allowOverrides = true, platform = process.platform } = {},
) {
  if (!isSettingsObject(patch)) {
    throw new SwarmError("INVALID_SETTINGS", "Settings patch must be an object.");
  }
  const protectedField = ["agentOverrides", "hostContextEnabled", "hostContextSources"]
    .find((key) => patch[key] !== undefined);
  if (!allowOverrides && protectedField) {
    throw new SwarmError("INVALID_OVERRIDE", "Modifying " + protectedField + " is not permitted.", { status: 403 });
  }
  const settingsPath = resolveSettingsPath({ swarmRoot, runsDir, env });
  const settingsDir = path.dirname(settingsPath);
  const isSharedParent = isSystemSharedDir(settingsDir);
  if (!isSharedParent) {
    assertNotSymlink(settingsDir);
  }
  assertNotSymlink(settingsPath);
  const lockPath = `${settingsPath}.lock`;
  assertNotSymlink(lockPath);
  mkdirSecure(settingsDir, { chmodLeaf: !isSharedParent });

  return withFileLock(
    lockPath,
    () => {
      const current = readSettings({ swarmRoot, runsDir, env, platform });
      if (current.settingsCorrupt && patch.reset !== true) {
        throw new Error(
          "Refusing to overwrite corrupt settings.json (fix file or pass reset: true)",
        );
      }
      let nextAuto = current.persisted.autoTimeoutEnabled;
      let nextSec = current.persisted.defaultTimeoutSec;
      let nextClaudeCtx = current.persisted.claudeContextWindow;
      let nextCodexCtx = current.persisted.codexContextWindow;
      let nextCodexCompact = current.persisted.codexAutoCompactTokens;
      let nextFullAccess = current.persisted.defaultFullAccess;
      let nextClaudeChrome = current.persisted.claudeChromeEnabled;
      let nextOfficialPlugins = current.persisted.enableOfficialPlugins;
      let nextAutoArchive = current.persisted.autoArchiveSessions;
      const resetOverrides = allowOverrides && patch.reset === true;
      const hostContextEnabled = patch.hostContextEnabled ??
        (resetOverrides ? DEFAULT_HOST_CONTEXT_ENABLED : current.persisted.hostContextEnabled);
      const hostContextSources = resetOverrides ? {} : { ...current.persisted.hostContextSources };
      if (patch.hostContextEnabled !== undefined && typeof patch.hostContextEnabled !== "boolean") {
        throw new SwarmError("INVALID_SETTINGS", "hostContextEnabled must be a boolean.");
      }
      if (patch.hostContextSources !== undefined) {
        const sources = patch.hostContextSources;
        if (!isSettingsObject(sources) || ![null, Object.prototype].includes(Object.getPrototypeOf(sources))) {
          throw new SwarmError("INVALID_SETTINGS", "hostContextSources must be a plain object.");
        }
        for (const key of Reflect.ownKeys(sources)) {
          if (!HOST_CONTEXT_SOURCE_KEYS.includes(key) || (sources[key] !== null && typeof sources[key] !== "boolean")) {
            throw new SwarmError("INVALID_SETTINGS", "hostContextSources requires known keys and boolean or null values.");
          }
          if (sources[key] === null) delete hostContextSources[key];
          else hostContextSources[key] = sources[key];
        }
      }

      if (patch.reset === true) {
        nextAuto = DEFAULT_AUTO_TIMEOUT_ENABLED;
        nextSec = DEFAULT_TIMEOUT_SEC;
        nextClaudeCtx = DEFAULT_CLAUDE_CONTEXT_WINDOW;
        nextCodexCtx = DEFAULT_CODEX_CONTEXT_WINDOW;
        nextCodexCompact = DEFAULT_CODEX_AUTOCOMPACT_TOKENS;
        nextFullAccess = DEFAULT_FULL_ACCESS;
        nextClaudeChrome = DEFAULT_CLAUDE_CHROME_ENABLED;
        nextOfficialPlugins = DEFAULT_OFFICIAL_PLUGINS_ENABLED;
        nextAutoArchive = DEFAULT_AUTO_ARCHIVE_SESSIONS;
      }

      if (patch.autoTimeoutEnabled !== undefined) {
        if (typeof patch.autoTimeoutEnabled !== "boolean") {
          throw new Error("autoTimeoutEnabled must be a boolean.");
        }
        nextAuto = patch.autoTimeoutEnabled;
      }

      if (patch.defaultTimeoutSec !== undefined) {
        if (
          patch.defaultTimeoutSec === null ||
          patch.defaultTimeoutSec === "" ||
          typeof patch.defaultTimeoutSec === "boolean"
        ) {
          throw new Error(`Invalid defaultTimeoutSec value: ${patch.defaultTimeoutSec}`);
        }
        const parsed = Number(patch.defaultTimeoutSec);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid defaultTimeoutSec value: ${patch.defaultTimeoutSec}`);
        }
        nextSec = parsed;
      }

      if (patch.claudeContextWindow !== undefined) {
        const norm = normalizeClaudeContextWindow(patch.claudeContextWindow);
        if (norm === null) {
          throw new Error(`Invalid claudeContextWindow value: ${patch.claudeContextWindow}`);
        }
        nextClaudeCtx = norm;
      }

      let codexCtxChanged = false;
      if (patch.codexContextWindow !== undefined) {
        const parsed = parseContextTokens(patch.codexContextWindow);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error(`Invalid codexContextWindow value: ${patch.codexContextWindow}`);
        }
        nextCodexCtx = parsed;
        codexCtxChanged = true;
      }

      if (patch.codexAutoCompactTokens !== undefined) {
        const parsed = parseContextTokens(patch.codexAutoCompactTokens);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error(`Invalid codexAutoCompactTokens value: ${patch.codexAutoCompactTokens}`);
        }
        nextCodexCompact = parsed;
      } else if (codexCtxChanged) {
        nextCodexCompact = computeDefaultCodexAutoCompact(nextCodexCtx);
      }

      if (nextCodexCtx === 0) {
        nextCodexCompact = 0;
      } else if (nextCodexCompact >= nextCodexCtx) {
        nextCodexCompact = computeDefaultCodexAutoCompact(nextCodexCtx);
      }

      if (patch.defaultFullAccess !== undefined) {
        if (typeof patch.defaultFullAccess !== "boolean") {
          throw new Error("defaultFullAccess must be a boolean.");
        }
        nextFullAccess = patch.defaultFullAccess;
      }

      if (patch.claudeChromeEnabled !== undefined) {
        if (typeof patch.claudeChromeEnabled !== "boolean") {
          throw new Error("claudeChromeEnabled must be a boolean.");
        }
        nextClaudeChrome = patch.claudeChromeEnabled;
      }

      if (patch.enableOfficialPlugins !== undefined) {
        if (typeof patch.enableOfficialPlugins !== "boolean") {
          throw new Error("enableOfficialPlugins must be a boolean.");
        }
        nextOfficialPlugins = patch.enableOfficialPlugins;
      }

      if (patch.autoArchiveSessions !== undefined) {
        if (typeof patch.autoArchiveSessions !== "boolean") {
          throw new Error("autoArchiveSessions must be a boolean.");
        }
        nextAutoArchive = patch.autoArchiveSessions;
      }

      const agentSettings = mergeAgentSettings(current.persisted, patch, platform, allowOverrides);
      const record = {
        ...agentSettings,
        hostContextEnabled,
        hostContextSources,
        autoTimeoutEnabled: nextAuto,
        defaultTimeoutSec: nextSec,
        claudeContextWindow: nextClaudeCtx,
        codexContextWindow: nextCodexCtx,
        codexAutoCompactTokens: nextCodexCompact,
        defaultFullAccess: nextFullAccess,
        claudeChromeEnabled: nextClaudeChrome,
        enableOfficialPlugins: nextOfficialPlugins,
        autoArchiveSessions: nextAutoArchive,
        updatedAt: Date.now(),
      };
      if (!isSharedParent) {
        assertNotSymlink(settingsDir);
      }
      assertNotSymlink(current.settingsPath);
      mkdirSecure(settingsDir, { chmodLeaf: !isSharedParent });
      writeJsonAtomic(current.settingsPath, record);
      return readSettings({ swarmRoot, runsDir, env, platform });
    },
    { timeoutMs: 5000, label: "settings.json" },
  );
}

export function ensureDirs(runsDir = getRunsDir()) {
  const resolved = resolveRunsDir(runsDir);
  const parentDir = path.dirname(resolved);
  const isManagedParent =
    path.basename(resolved) === "runs" && !isSystemSharedDir(parentDir);
  if (isManagedParent) {
    assertNotSymlink(parentDir);
  }
  assertNotSymlink(resolved);
  mkdirSecure(resolved, { chmodLeaf: true });
  if (IS_POSIX && isManagedParent) {
    try {
      fs.chmodSync(parentDir, SECURE_DIR_MODE);
    } catch {
      // best-effort hardening on swarmRoot
    }
  }
}

export function isValidRunId(runId) {
  return typeof runId === "string" && RUN_ID_RE.test(runId);
}

export function isValidConversationId(conversationId) {
  return (
    typeof conversationId === "string" &&
    CONVERSATION_ID_RE.test(conversationId.trim())
  );
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function writeJsonAtomic(filePath, data) {
  assertNotSymlink(filePath);
  const dir = path.dirname(filePath);
  mkdirSecure(dir, { chmodLeaf: false });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(
    tmpPath,
    JSON.stringify(data, null, 2),
    IS_POSIX ? { encoding: "utf8", mode: SECURE_FILE_MODE } : "utf8",
  );
  if (IS_POSIX) {
    try {
      fs.chmodSync(tmpPath, SECURE_FILE_MODE);
    } catch {
      // best-effort POSIX file hardening
    }
  }
  let lastErr = null;
  try {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        assertNotSymlink(filePath);
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_FS_CODES.has(err?.code)) {
          throw err;
        }
        sleepSync(Math.min(20, 2 + attempt));
      }
    }
    throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

export function readJsonSafe(filePath) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      let st;
      try {
        st = fs.lstatSync(filePath);
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const raw = fs.readFileSync(filePath, "utf8");
      if (!raw) {
        if (attempt < 9) {
          sleepSync(4 + attempt * 2);
          continue;
        }
        return null;
      }
      return JSON.parse(raw);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      const retryable =
        RETRYABLE_FS_CODES.has(err?.code) || err instanceof SyntaxError;
      if (retryable && attempt < 9) {
        sleepSync(4 + attempt * 2);
        continue;
      }
      return null;
    }
  }
  return null;
}

function parseLockPayload(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        pid: parsed.pid,
        ts: finiteNumOr(parsed.ts, null),
        token: parsed.token,
      };
    }
  } catch {
    // invalid/corrupt lock JSON
  }
  return null;
}

function withFileLock(
  lockPath,
  fn,
  { timeoutMs = 5000, staleAgeMs = LOCK_STALE_AGE_MS, label = lockPath, onMissingParent = null } = {},
) {
  assertNotSymlink(lockPath);
  const parentDir = path.dirname(lockPath);
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(8).toString("hex");
  let attempt = 0;

  while (true) {
    try {
      const fd = IS_POSIX
        ? fs.openSync(lockPath, "wx", SECURE_FILE_MODE)
        : fs.openSync(lockPath, "wx");
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          ts: Date.now(),
          token,
        });
        fs.writeSync(fd, payload, null, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err?.code === "ENOENT") {
        if (!fs.existsSync(parentDir)) {
          if (typeof onMissingParent === "function") {
            return onMissingParent();
          }
          throw err;
        }
      } else if (err?.code !== "EEXIST" && !RETRYABLE_FS_CODES.has(err?.code)) {
        throw err;
      }

      let lockSymlinkErr = null;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink()) {
          lockSymlinkErr = new Error(
            `Refusing to access symlink lock: ${lockPath}`,
          );
        } else {
          const ageMs = Date.now() - st.mtimeMs;
          let isStale = false;
          let content = "";
          try {
            content = fs.readFileSync(lockPath, "utf8");
          } catch {
            content = "";
          }
          const parsed = parseLockPayload(content);
          if (!parsed) {
            if (ageMs >= LOCK_CORRUPT_GRACE_MS) {
              isStale = true;
            }
          } else if (parsed.pid !== process.pid && !isPidAlive(parsed.pid)) {
            isStale = true;
          } else if (ageMs > staleAgeMs) {
            isStale = true;
          }
          if (isStale) {
            try {
              fs.unlinkSync(lockPath);
              continue;
            } catch {
              // Another contender unlinked or holds handle
            }
          }
        }
      } catch {
        // Lock disappeared between openSync and lstatSync
      }
      if (lockSymlinkErr) {
        throw lockSymlinkErr;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring lock for ${label}`);
      }
      attempt += 1;
      sleepSync(2 + (attempt % 5) * 2);
    }
  }

  try {
    return fn();
  } finally {
    for (let i = 0; i < 5; i += 1) {
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) break;
        const current = parseLockPayload(fs.readFileSync(lockPath, "utf8"));
        if (!current || current.token !== token) {
          break;
        }
        fs.unlinkSync(lockPath);
        break;
      } catch (err) {
        if (err?.code === "ENOENT") break;
        if (!RETRYABLE_FS_CODES.has(err?.code)) break;
        sleepSync(2);
      }
    }
  }
}

function withRunLock(runId, resolvedDir, fn, timeoutMs = 5000) {
  const dir = runDir(runId, resolvedDir);
  assertSafeWithinBase(dir, resolvedDir);
  if (!fs.existsSync(dir)) return null;
  const lockPath = path.join(dir, ".meta.lock");
  return withFileLock(lockPath, fn, {
    timeoutMs,
    staleAgeMs: LOCK_STALE_AGE_MS,
    label: `metadata lock for run ${runId}`,
    onMissingParent: () => null,
  });
}

export function runDir(runId, runsDir = getRunsDir()) {
  if (!isValidRunId(runId)) {
    throw new Error(`Invalid runId: ${String(runId)}`);
  }
  return path.join(resolveRunsDir(runsDir), runId);
}

export function metaPath(runId, runsDir = getRunsDir()) {
  return path.join(runDir(runId, runsDir), "meta.json");
}

export function hostContextPath(runId, runsDir = getRunsDir()) {
  return path.join(runDir(runId, runsDir), "host-context.md");
}

export function readRunHostContext(runId, { runsDir = getRunsDir() } = {}) {
  const base = resolveRunsDir(runsDir);
  const file = hostContextPath(runId, base);
  const absent = { exists: false, markdown: "", bytes: 0 };
  try {
    assertSafeWithinBase(file, base);
  } catch {
    return absent;
  }
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HOST_CONTEXT_DIGEST_BYTES) return absent;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) return absent;
    const buffer = Buffer.alloc(MAX_HOST_CONTEXT_DIGEST_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = fs.readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (!n) break;
      bytes += n;
    }
    if (bytes > MAX_HOST_CONTEXT_DIGEST_BYTES) return absent;
    return { exists: true, markdown: buffer.toString("utf8", 0, bytes), bytes };
  } catch (err) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(err?.code)) return absent;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function eventsPath(runId, runsDir = getRunsDir()) {
  return path.join(runDir(runId, runsDir), "events.jsonl");
}

export function steersPath(runId, runsDir = getRunsDir()) {
  return path.join(runDir(runId, runsDir), "steers.jsonl");
}

export function compactText(text, maxLen = 140) {
  const single = String(text || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function deriveTitle({ title, agent, mode, prompt }) {
  if (title && String(title).trim()) {
    return compactText(title, 72);
  }
  const cleanPrompt = compactText(prompt, 64);
  if (cleanPrompt) return cleanPrompt;
  return `${agent} ${mode} task`;
}

function finiteNumOr(val, fallback) {
  if (val === null || val === undefined || val === "" || typeof val === "boolean") {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function positiveIntOrNull(val) {
  if (val === null || val === undefined || val === "" || typeof val === "boolean") {
    return null;
  }
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeFinalOutput(value) {
  if (typeof value !== "string") return "";
  if (value.length <= MAX_FINAL_OUTPUT_CHARS) return value;
  return value.slice(0, MAX_FINAL_OUTPUT_CHARS);
}

function canonicalWorktreePath(p) {
  const trimmed = typeof p === "string" ? p.trim() : "";
  if (!trimmed) return "";
  const resolved = realpathNativeSafe(trimmed) || path.resolve(trimmed);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeWorktree(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const worktreePath = typeof raw.path === "string" ? raw.path.trim() : "";
  const branch = typeof raw.branch === "string" ? raw.branch.trim() : "";
  const baseBranch = typeof raw.baseBranch === "string" ? raw.baseBranch.trim() : "";
  const repoRoot = typeof raw.repoRoot === "string" ? raw.repoRoot.trim() : "";
  if (!worktreePath && !branch && !repoRoot) return null;
  const cleanedAt = finiteNumOr(raw.cleanedAt, null);
  return {
    path: worktreePath,
    branch,
    baseBranch,
    repoRoot,
    managed: Boolean(raw.managed),
    cleaned: Boolean(raw.cleaned),
    ...(cleanedAt !== null ? { cleanedAt } : {}),
  };
}

function normalizeChangedFiles(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const filePath = typeof item.path === "string" ? item.path.trim() : "";
    if (!filePath) continue;
    const status =
      typeof item.status === "string" && item.status.trim()
        ? item.status.trim()
        : "?";
    out.push({ status, path: filePath });
  }
  return out;
}

function normalizePendingQuestion(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  if (!id && !prompt) return null;
  const choices = Array.isArray(raw.choices)
    ? raw.choices.map((c) => String(c ?? "").trim()).filter(Boolean)
    : [];
  const createdAt = finiteNumOr(raw.createdAt, null);
  const answeredAt = finiteNumOr(raw.answeredAt, null);
  const answer =
    raw.answer !== undefined && raw.answer !== null ? String(raw.answer) : null;
  const answeredBy =
    typeof raw.answeredBy === "string" && raw.answeredBy.trim()
      ? raw.answeredBy.trim()
      : null;
  const closedAt = finiteNumOr(raw.closedAt, null);
  const closeReason =
    typeof raw.closeReason === "string" && raw.closeReason.trim()
      ? raw.closeReason.trim()
      : null;
  return {
    id,
    prompt,
    choices,
    createdAt,
    answeredAt,
    answer,
    answeredBy,
    ...(closedAt !== null ? { closedAt } : {}),
    ...(closeReason !== null ? { closeReason } : {}),
  };
}

function normalizeSteerChannel(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const protocol =
    typeof raw.protocol === "string" && raw.protocol.trim()
      ? raw.protocol.trim()
      : null;
  return {
    supported: Boolean(raw.supported),
    protocol,
  };
}

function normalizeSteerQueue(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const message = typeof item.message === "string" ? item.message : "";
    if (!id || !message) continue;
    const mode = item.mode === "interrupt" ? "interrupt" : "steer";
    const status =
      item.status === "delivered" ||
      item.status === "failed" ||
      item.status === "expired"
        ? item.status
        : "queued";
    const sender =
      typeof item.sender === "string" && item.sender.trim()
        ? item.sender.trim()
        : "cli";
    const deliveryMethod =
      typeof item.deliveryMethod === "string" && item.deliveryMethod.trim()
        ? item.deliveryMethod.trim()
        : null;
    const error =
      typeof item.error === "string" && item.error.trim()
        ? item.error.trim()
        : null;
    const resolvedAt = finiteNumOr(item.resolvedAt, null);
    out.push({
      id,
      ts: finiteNumOr(item.ts, Date.now()),
      message,
      sender,
      mode,
      status,
      deliveredAt: finiteNumOr(item.deliveredAt, null),
      deliveryMethod,
      error,
      ...(resolvedAt !== null ? { resolvedAt } : {}),
    });
  }
  if (out.length <= 50) return out;
  let toDrop = out.length - 50;
  const compacted = [];
  for (const item of out) {
    if (toDrop > 0 && item.status !== "queued") {
      toDrop -= 1;
      continue;
    }
    compacted.push(item);
  }
  return compacted.length > 50 ? compacted.slice(-50) : compacted;
}

function normalizeErrorDiagnosis(raw) {
  if (!raw || !["auth", "quota", "model", "network", "binary", "timeout", "unknown"].includes(raw.category)
      || typeof raw.summary !== "string" || typeof raw.fix !== "string") return null;
  return {
    category: raw.category,
    summary: raw.summary,
    fix: raw.fix,
    loginCommand: typeof raw.loginCommand === "string" ? raw.loginCommand : null,
  };
}

function normalizeDefaultsApplied(value) {
  return isSettingsObject(value)
    ? { model: value.model === true, effort: value.effort === true, serviceTier: value.serviceTier === true }
    : null;
}

function normalizeHostContext(value) {
  if (!isSettingsObject(value)) return null;
  return {
    enabled: value.enabled === true,
    injected: value.injected === true,
    sources: Array.isArray(value.sources) ? HOST_CONTEXT_SOURCE_KEYS.filter((key) => value.sources.includes(key)) : [],
    itemCount: Math.max(0, Math.trunc(finiteNumOr(value.itemCount, 0))),
    inlineBytes: Math.max(0, Math.trunc(finiteNumOr(value.inlineBytes, 0))),
    digestAvailable: value.digestAvailable === true,
    ...(typeof value.error === "string" && value.error ? { error: value.error } : {}),
  };
}

function normalizeTimeoutSource(source) {
  return ["default", "explicit", "explicit-disabled"].includes(source) ? source : null;
}

export function normalizeRunMeta(meta) {
  if (!meta || typeof meta !== "object") return null;
  const runId = isValidRunId(meta.runId) ? meta.runId : "";
  const parentRunId =
    isValidRunId(meta.parentRunId) && meta.parentRunId !== runId
      ? meta.parentRunId
      : null;
  const rootRunId = isValidRunId(meta.rootRunId)
    ? meta.rootRunId
    : runId || parentRunId || "";
  const caller =
    typeof meta.caller === "string" && meta.caller.trim()
      ? meta.caller.trim()
      : "cli";
  const callerRunId = isValidRunId(meta.callerRunId)
    ? meta.callerRunId
    : parentRunId;
  const rawDepth = finiteNumOr(meta.depth, null);
  const depth =
    rawDepth !== null && Number.isInteger(rawDepth) && rawDepth >= 0
      ? rawDepth
      : parentRunId
        ? 1
        : 0;
  const childRunIds = Array.isArray(meta.childRunIds)
    ? [...new Set(meta.childRunIds.filter((id) => isValidRunId(id) && id !== runId))]
    : [];
  const conversationId = isValidConversationId(meta.conversationId)
    ? meta.conversationId.trim()
    : null;

  const startedAt = finiteNumOr(meta.startedAt, null);
  const updatedAt = finiteNumOr(meta.updatedAt, null);
  const finishedAt = finiteNumOr(meta.finishedAt, null);
  const durationMs = Math.max(0, finiteNumOr(meta.durationMs, 0));
  const eventCount = Math.max(0, Math.trunc(finiteNumOr(meta.eventCount, 0)));
  const toolCount = Math.max(0, Math.trunc(finiteNumOr(meta.toolCount, 0)));
  const exitCode = finiteNumOr(meta.exitCode, null);
  const pid = positiveIntOrNull(meta.pid);
  const parentPid = positiveIntOrNull(meta.parentPid);
  const costUsd = finiteNumOr(meta.costUsd, null);
  const rawTimeoutSec = finiteNumOr(meta.timeoutSec, null);
  const timeoutSec =
    rawTimeoutSec !== null && rawTimeoutSec > 0 ? rawTimeoutSec : null;
  const noTimeout = Boolean(meta.noTimeout);
  const contextWindow =
    typeof meta.contextWindow === "string" && meta.contextWindow.trim()
      ? meta.contextWindow.trim()
      : null;
  const serviceTier =
    typeof meta.serviceTier === "string" && meta.serviceTier.trim()
      ? meta.serviceTier.trim()
      : "";
  const resolvedServiceTier =
    typeof meta.resolvedServiceTier === "string" && meta.resolvedServiceTier.trim()
      ? meta.resolvedServiceTier.trim()
      : serviceTier;
  const worktree = normalizeWorktree(meta.worktree);
  const changedFiles = normalizeChangedFiles(meta.changedFiles);
  const pendingQuestion = normalizePendingQuestion(meta.pendingQuestion);
  const steerChannel = normalizeSteerChannel(meta.steerChannel);
  const steerQueue = normalizeSteerQueue(meta.steerQueue);
  const pendingSteerCount = steerQueue.filter((s) => s.status === "queued").length;
  const needsInput = Boolean(
    ACTIVE_STATUSES.has(meta.status) &&
      pendingQuestion &&
      !pendingQuestion.answeredAt &&
      !pendingQuestion.closedAt,
  );
  const finalOutput = normalizeFinalOutput(meta.finalOutput);
  const autoArchiveSessions =
    typeof meta.autoArchiveSessions === "boolean"
      ? meta.autoArchiveSessions
      : null;
  const externalResume = Boolean(meta.externalResume);

  return {
    ...meta,
    defaultsApplied: normalizeDefaultsApplied(meta.defaultsApplied),
    hostContext: normalizeHostContext(meta.hostContext),
    bin: typeof meta.bin === "string" ? meta.bin : null,
    binSource: typeof meta.binSource === "string" ? meta.binSource : null,
    permissionPreset: typeof meta.permissionPreset === "string" ? meta.permissionPreset : null,
    readonlyEnforcement: typeof meta.readonlyEnforcement === "string" ? meta.readonlyEnforcement : null,
    enableChrome: typeof meta.enableChrome === "boolean" ? meta.enableChrome : null,
    conversationId,
    parentRunId,
    rootRunId,
    caller,
    callerRunId,
    depth,
    childRunIds,
    mcpInjected: Boolean(meta.mcpInjected),
    errorDiagnosis: normalizeErrorDiagnosis(meta.errorDiagnosis),
    startedAt,
    updatedAt,
    finishedAt,
    durationMs,
    eventCount,
    toolCount,
    exitCode,
    pid,
    parentPid,
    costUsd,
    timeoutSec,
    noTimeout,
    timeoutSource: normalizeTimeoutSource(meta.timeoutSource),
    contextWindow,
    serviceTier,
    resolvedServiceTier,
    worktree,
    changedFiles,
    pendingQuestion,
    steerChannel,
    steerQueue,
    pendingSteerCount,
    sessionArchived: Boolean(meta.sessionArchived),
    autoArchiveSessions,
    externalResume,
    finalOutput,
    needsInput,
  };
}

function reconcileMeta(meta, now = Date.now(), runsDir = getRunsDir()) {
  const normalized = normalizeRunMeta(meta);
  if (!normalized || !ACTIVE_STATUSES.has(normalized.status)) return normalized;

  // If child PID is known, reconcile based on child PID alone so runs spawned
  // by long-lived parents (sidecar / MCP server) do not stay stuck "running".
  const isDead = normalized.pid
    ? !isPidAlive(normalized.pid)
    : !(normalized.parentPid && isPidAlive(normalized.parentPid));

  const staleMs = now - (normalized.updatedAt || normalized.startedAt || now);
  if (isDead && staleMs > STALE_GRACE_MS) {
    try {
      const updated = withRunLock(normalized.runId, runsDir, () => {
        const mp = metaPath(normalized.runId, runsDir);
        const freshRaw = readJsonSafe(mp);
        const fresh = normalizeRunMeta(freshRaw);
        if (!fresh || !ACTIVE_STATUSES.has(fresh.status)) return fresh || normalized;
        const freshDead = fresh.pid
          ? !isPidAlive(fresh.pid)
          : !(fresh.parentPid && isPidAlive(fresh.parentPid));
        const freshStale = now - (fresh.updatedAt || fresh.startedAt || now);
        if (!freshDead || freshStale <= STALE_GRACE_MS) return fresh;
        fresh.status = "interrupted";
        fresh.needsInput = false;
        fresh.finishedAt = fresh.updatedAt || now;
        fresh.durationMs = Math.max(
          0,
          fresh.finishedAt - (fresh.startedAt || now),
        );
        fresh.lastEvent = "Process ended unexpectedly (orphaned)";
        writeJsonAtomic(mp, fresh);
        return fresh;
      });
      if (updated) return updated;
    } catch {
      // ignore transient write errors during reconciliation
    }
    normalized.status = "interrupted";
    normalized.needsInput = false;
    normalized.finishedAt = normalized.updatedAt || now;
    normalized.durationMs = Math.max(
      0,
      normalized.finishedAt - (normalized.startedAt || now),
    );
    normalized.lastEvent = "Process ended unexpectedly (orphaned)";
  }
  return normalized;
}

export function createRun({
  agent,
  bin = null,
  binSource = null,
  permissionPreset = null,
  readonlyEnforcement = null,
  enableChrome = null,
  model = "",
  effort = "",
  serviceTier = "",
  defaultsApplied = null,
  hostContext = null,
  mode = "readonly",
  contextWindow = "",
  cwd = process.cwd(),
  title = "",
  prompt = "",
  resume = "",
  conversationId = "",
  parentPid = process.pid,
  parentRunId = null,
  rootRunId = "",
  caller = "",
  callerRunId = null,
  depth = null,
  mcpInjected = false,
  timeoutSec = null,
  noTimeout = false,
  timeoutSource = null,
  worktree = null,
  changedFiles = [],
  pendingQuestion = null,
  steerChannel = null,
  autoArchiveSessions = null,
  externalResume = false,
  finalOutput = "",
  runsDir = getRunsDir(),
}) {
  const resolvedDir = resolveRunsDir(runsDir);
  ensureDirs(resolvedDir);
  const now = Date.now();
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  let runId = `${stamp}-${agent}-${crypto.randomBytes(3).toString("hex")}`;
  while (fs.existsSync(runDir(runId, resolvedDir))) {
    runId = `${stamp}-${agent}-${crypto.randomBytes(3).toString("hex")}`;
  }
  const targetRunDir = runDir(runId, resolvedDir);
  assertSafeWithinBase(targetRunDir, resolvedDir);
  mkdirSecure(targetRunDir, { chmodLeaf: true });

  const validParentId = isValidRunId(parentRunId) ? parentRunId : null;
  const parentMp = validParentId ? metaPath(validParentId, resolvedDir) : "";
  const rawParent =
    validParentId && !hasSymlinkWithinBase(parentMp, resolvedDir)
      ? readJsonSafe(parentMp)
      : null;
  const parentMeta = rawParent ? normalizeRunMeta(rawParent) : null;

  const resolvedRootRunId = isValidRunId(rootRunId)
    ? rootRunId
    : parentMeta?.rootRunId && isValidRunId(parentMeta.rootRunId)
      ? parentMeta.rootRunId
      : parentMeta?.runId || validParentId || runId;

  const resolvedDepth =
    Number.isInteger(depth) && depth >= 0
      ? depth
      : parentMeta && Number.isInteger(parentMeta.depth)
        ? parentMeta.depth + 1
        : validParentId
          ? 1
          : 0;

  const resolvedCaller =
    (caller && String(caller).trim()) ||
    parentMeta?.agent ||
    "cli";

  const resolvedCallerRunId = isValidRunId(callerRunId)
    ? callerRunId
    : validParentId;

  const resolvedConversationId = isValidConversationId(conversationId)
    ? conversationId.trim()
    : parentMeta?.conversationId || null;

  const derivedTitle = deriveTitle({ title, agent, mode, prompt });
  const normalizedWorktree = normalizeWorktree(worktree);
  const normalizedChangedFiles = normalizeChangedFiles(changedFiles);
  const normalizedPendingQuestion = normalizePendingQuestion(pendingQuestion);
  const meta = {
    runId,
    agent,
    bin: typeof bin === "string" ? bin : null,
    binSource: typeof binSource === "string" ? binSource : null,
    permissionPreset: typeof permissionPreset === "string" ? permissionPreset : null,
    readonlyEnforcement: typeof readonlyEnforcement === "string" ? readonlyEnforcement : null,
    enableChrome: typeof enableChrome === "boolean" ? enableChrome : null,
    model,
    resolvedModel: model,
    effort,
    serviceTier: String(serviceTier || ""),
    resolvedServiceTier: String(serviceTier || ""),
    defaultsApplied: normalizeDefaultsApplied(defaultsApplied),
    hostContext: normalizeHostContext(hostContext),
    mode,
    contextWindow: String(contextWindow || ""),
    cwd,
    title: derivedTitle,
    prompt: String(prompt || ""),
    resume,
    conversationId: resolvedConversationId,
    status: "starting",
    pid: null,
    parentPid,
    parentRunId: validParentId,
    rootRunId: resolvedRootRunId,
    caller: resolvedCaller,
    callerRunId: resolvedCallerRunId,
    depth: resolvedDepth,
    childRunIds: [],
    mcpInjected: Boolean(mcpInjected),
    errorDiagnosis: null,
    sessionId: resume || "",
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    durationMs: 0,
    exitCode: null,
    timedOut: false,
    timeoutSec:
      !noTimeout && Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0
        ? Number(timeoutSec)
        : null,
    noTimeout: Boolean(noTimeout),
    timeoutSource: normalizeTimeoutSource(timeoutSource),
    worktree: normalizedWorktree,
    changedFiles: normalizedChangedFiles,
    pendingQuestion: normalizedPendingQuestion,
    steerChannel: normalizeSteerChannel(steerChannel),
    steerQueue: [],
    pendingSteerCount: 0,
    sessionArchived: false,
    autoArchiveSessions:
      typeof autoArchiveSessions === "boolean" ? autoArchiveSessions : null,
    externalResume: Boolean(externalResume),
    needsInput: Boolean(
      normalizedPendingQuestion &&
        !normalizedPendingQuestion.answeredAt &&
        !normalizedPendingQuestion.closedAt,
    ),
    eventCount: 0,
    toolCount: 0,
    lastEvent: "Initializing subagent...",
    usage: null,
    costUsd: null,
    finalTextPreview: "",
    finalOutput: normalizeFinalOutput(finalOutput),
    stderrTail: "",
  };

  const mp = metaPath(runId, resolvedDir);
  const ep = eventsPath(runId, resolvedDir);
  assertSafeWithinBase(mp, resolvedDir);
  assertSafeWithinBase(ep, resolvedDir);
  writeJsonAtomic(mp, meta);
  fs.writeFileSync(
    ep,
    "",
    IS_POSIX ? { encoding: "utf8", mode: SECURE_FILE_MODE } : "utf8",
  );
  if (IS_POSIX) {
    try {
      fs.chmodSync(ep, SECURE_FILE_MODE);
    } catch {
      // best-effort POSIX file hardening
    }
  }

  if (parentMeta && parentMeta.runId) {
    const appended = appendEvent(
      parentMeta.runId,
      {
        kind: "child_spawn",
        label: "SPAWN",
        text: `Spawned ${agent}: ${derivedTitle} (${runId})`,
        childRunId: runId,
        childAgent: agent,
      },
      { runsDir: resolvedDir },
    );
    updateRun(
      parentMeta.runId,
      (freshParent) => {
        const existingChildren = Array.isArray(freshParent.childRunIds)
          ? freshParent.childRunIds
          : [];
        return {
          childRunIds: [...new Set([...existingChildren, runId])],
          eventCount: (freshParent.eventCount || 0) + (appended ? 1 : 0),
          lastEvent: compactText(`Spawned ${agent}: ${derivedTitle}`, 120),
        };
      },
      { runsDir: resolvedDir },
    );
  }

  return meta;
}

export function readRun(
  runId,
  { reconcileStale = true, runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return null;
  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) return null;
  const raw = readJsonSafe(mp);
  if (!raw || !raw.runId) return null;
  return reconcileStale
    ? reconcileMeta(raw, Date.now(), resolvedDir)
    : normalizeRunMeta(raw);
}

export function updateRun(runId, patchOrFn, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return null;
  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  assertSafeWithinBase(mp, resolvedDir);
  if (!fs.existsSync(mp)) return null;
  return withRunLock(runId, resolvedDir, () => {
    assertSafeWithinBase(mp, resolvedDir);
    const current = readJsonSafe(mp);
    if (!current) return null;
    const normalizedCurrent = normalizeRunMeta(current) || current;
    const rawPatch =
      typeof patchOrFn === "function" ? patchOrFn(normalizedCurrent) : patchOrFn;
    if (!rawPatch || typeof rawPatch !== "object") {
      return normalizedCurrent;
    }
    const now = Date.now();
    const cleanPatch = {};
    for (const [k, v] of Object.entries(rawPatch)) {
      if (v !== undefined) cleanPatch[k] = v;
    }
    const next = normalizeRunMeta({
      ...current,
      ...cleanPatch,
      updatedAt: now,
    });
    if (next.finishedAt && next.startedAt && cleanPatch.durationMs === undefined) {
      next.durationMs = Math.max(0, next.finishedAt - next.startedAt);
    }
    writeJsonAtomic(mp, next);
    return next;
  });
}

export function appendEvent(runId, event, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return null;
  const resolvedDir = resolveRunsDir(runsDir);
  const ep = eventsPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(ep, resolvedDir)) return null;
  const entry = {
    ts: event.ts || Date.now(),
    kind: event.kind || "text",
    label: event.label || "",
    text: String(event.text || ""),
  };
  if (event.childRunId && isValidRunId(event.childRunId)) {
    entry.childRunId = event.childRunId;
  }
  if (event.childAgent) {
    entry.childAgent = String(event.childAgent);
  }
  if (event.level) {
    entry.level = String(event.level);
  }
  if (event.questionId) {
    entry.questionId = String(event.questionId);
  }
  if (Array.isArray(event.choices) && event.choices.length > 0) {
    entry.choices = event.choices.map((c) => String(c));
  }
  if (event.answeredBy) {
    entry.answeredBy = String(event.answeredBy);
  }
  try {
    fs.appendFileSync(
      ep,
      `${JSON.stringify(entry)}\n`,
      IS_POSIX ? { encoding: "utf8", mode: SECURE_FILE_MODE } : "utf8",
    );
    if (IS_POSIX) {
      try {
        fs.chmodSync(ep, SECURE_FILE_MODE);
      } catch {
        // best-effort POSIX file hardening
      }
    }
    return entry;
  } catch {
    // ignore transient append errors
    return null;
  }
}

export function countRunEvents(runId, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return 0;
  const resolvedDir = resolveRunsDir(runsDir);
  const ep = eventsPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(ep, resolvedDir)) return 0;
  if (!fs.existsSync(ep)) return 0;
  try {
    const raw = fs.readFileSync(ep, "utf8");
    return raw.split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

export function readRunEvents(
  runId,
  { maxEvents = 500, runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return [];
  const resolvedDir = resolveRunsDir(runsDir);
  const ep = eventsPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(ep, resolvedDir)) return [];
  if (!fs.existsSync(ep)) return [];
  try {
    const raw = fs.readFileSync(ep, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const slice =
      maxEvents > 0 && lines.length > maxEvents ? lines.slice(-maxEvents) : lines;
    const out = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // skip partial trailing line during concurrent write
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function listRuns({
  limit = 100,
  reconcileStale = true,
  runsDir = getRunsDir(),
  conversationId = "",
} = {}) {
  const resolvedDir = resolveRunsDir(runsDir);
  if (isSymlinkPath(resolvedDir)) return [];
  ensureDirs(resolvedDir);
  let entries = [];
  try {
    entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const filterConvId = isValidConversationId(conversationId)
    ? conversationId.trim()
    : "";
  const now = Date.now();
  const runs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidRunId(entry.name)) continue;
    const mp = metaPath(entry.name, resolvedDir);
    if (hasSymlinkWithinBase(mp, resolvedDir)) continue;
    const raw = readJsonSafe(mp);
    if (!raw || !raw.runId) continue;
    const meta = reconcileStale
      ? reconcileMeta(raw, now, resolvedDir)
      : normalizeRunMeta(raw);
    if (!meta) continue;
    if (filterConvId && meta.conversationId !== filterConvId) continue;
    runs.push(meta);
  }

  runs.sort((a, b) => {
    const aActive = ACTIVE_STATUSES.has(a.status) ? 0 : 1;
    const bActive = ACTIVE_STATUSES.has(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return (b.startedAt || 0) - (a.startedAt || 0);
  });

  return limit > 0 ? runs.slice(0, limit) : runs;
}

export function summarizeRuns(runs) {
  let running = 0;
  let done = 0;
  let stopped = 0;
  let failed = 0;
  let needsInput = 0;
  for (const run of runs) {
    if (ACTIVE_STATUSES.has(run.status)) {
      running += 1;
      if (run.needsInput === true) {
        needsInput += 1;
      }
    } else if (run.status === "done") {
      done += 1;
    } else if (STOPPED_STATUSES.has(run.status)) {
      stopped += 1;
    } else {
      failed += 1;
    }
  }
  return { running, done, stopped, failed, needsInput, total: runs.length };
}

export function listRunsTree({
  limit = 200,
  reconcileStale = true,
  runsDir = getRunsDir(),
  conversationId = "",
} = {}) {
  const resolvedDir = resolveRunsDir(runsDir);
  const effectiveLimit = limit == null ? 0 : limit;
  const fetchLimit = effectiveLimit === 0 ? 0 : Math.max(effectiveLimit, 500);
  const runs = listRuns({
    limit: fetchLimit,
    reconcileStale,
    runsDir: resolvedDir,
    conversationId,
  });

  const byId = new Map();
  const childrenMap = new Map();
  const parentOf = new Map();

  for (const run of runs) {
    byId.set(run.runId, run);
    childrenMap.set(run.runId, []);
  }

  // Primary edges from parentRunId
  for (const run of runs) {
    if (
      run.parentRunId &&
      run.parentRunId !== run.runId &&
      byId.has(run.parentRunId)
    ) {
      parentOf.set(run.runId, run.parentRunId);
      childrenMap.get(run.parentRunId).push(run.runId);
    }
  }

  // Secondary edges from parent.childRunIds when child lacks valid parentRunId
  for (const parent of runs) {
    for (const cid of parent.childRunIds || []) {
      if (cid === parent.runId || !byId.has(cid)) continue;
      if (!parentOf.has(cid)) {
        parentOf.set(cid, parent.runId);
        childrenMap.get(parent.runId).push(cid);
      }
    }
  }

  // Sort child lists chronologically (oldest first) and deduplicate
  for (const [pid, list] of childrenMap.entries()) {
    const deduped = [...new Set(list)];
    deduped.sort((aId, bId) => {
      const a = byId.get(aId);
      const b = byId.get(bId);
      return (a?.startedAt || 0) - (b?.startedAt || 0);
    });
    childrenMap.set(pid, deduped);
  }

  const visited = new Set();

  function buildNode(runId, ancestry = new Set()) {
    visited.add(runId);
    const run = byId.get(runId);
    const nextAncestry = new Set(ancestry);
    nextAncestry.add(runId);

    const childIds = childrenMap.get(runId) || [];
    const childNodes = [];
    for (const cid of childIds) {
      if (nextAncestry.has(cid) || visited.has(cid)) continue;
      childNodes.push(buildNode(cid, nextAncestry));
    }

    const totalUsage = {
      inputTokens: Number(run.usage?.inputTokens || 0),
      cachedInputTokens: Number(run.usage?.cachedInputTokens || 0),
      outputTokens: Number(run.usage?.outputTokens || 0),
      reasoningTokens: Number(run.usage?.reasoningTokens || 0),
    };
    let totalCostUsd =
      typeof run.costUsd === "number" && Number.isFinite(run.costUsd)
        ? run.costUsd
        : 0;
    let descendantCount = 0;
    let activeDescendantCount = 0;

    for (const child of childNodes) {
      descendantCount += 1 + child.descendantCount;
      activeDescendantCount +=
        (ACTIVE_STATUSES.has(child.run.status) ? 1 : 0) +
        child.activeDescendantCount;
      totalCostUsd += child.totalCostUsd;
      totalUsage.inputTokens += child.totalUsage.inputTokens;
      totalUsage.cachedInputTokens += child.totalUsage.cachedInputTokens;
      totalUsage.outputTokens += child.totalUsage.outputTokens;
      totalUsage.reasoningTokens += child.totalUsage.reasoningTokens;
    }

    const totalTokens = totalUsage.inputTokens + totalUsage.outputTokens;

    return {
      runId,
      run,
      children: childNodes,
      descendantCount,
      activeDescendantCount,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalTokens,
      totalUsage,
    };
  }

  const tree = [];
  // Build from explicit roots (no valid parent in byId)
  for (const run of runs) {
    if (!parentOf.has(run.runId) && !visited.has(run.runId)) {
      tree.push(buildNode(run.runId));
    }
  }

  // Promote any remaining cyclic components (e.g. A <-> B) deterministically
  const remaining = runs
    .filter((r) => !visited.has(r.runId))
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  for (const run of remaining) {
    if (!visited.has(run.runId)) {
      tree.push(buildNode(run.runId));
    }
  }

  function hasActiveInSubtree(node) {
    return ACTIVE_STATUSES.has(node.run.status) || node.activeDescendantCount > 0;
  }

  tree.sort((a, b) => {
    const aActive = hasActiveInSubtree(a) ? 0 : 1;
    const bActive = hasActiveInSubtree(b) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return (b.run.startedAt || 0) - (a.run.startedAt || 0);
  });

  const slicedTree = effectiveLimit > 0 ? tree.slice(0, effectiveLimit) : tree;
  const slicedRuns = effectiveLimit > 0 ? runs.slice(0, effectiveLimit) : runs;

  return {
    runs: slicedRuns,
    roots: slicedTree.map((node) => node.run),
    tree: slicedTree,
    summary: summarizeRuns(runs),
  };
}

export function clearFinishedRunsDetailed({
  runsDir = getRunsDir(),
  conversationId = "",
  olderThanMs = null,
  keepLatest = null,
  runIds = null,
} = {}) {
  let filterConvId = "";
  if (
    conversationId !== undefined &&
    conversationId !== null &&
    String(conversationId).trim() !== ""
  ) {
    if (!isValidConversationId(conversationId)) {
      throw new Error("Invalid conversationId");
    }
    filterConvId = conversationId.trim();
  }

  let cutoffMs = null;
  if (olderThanMs !== null && olderThanMs !== undefined) {
    if (
      typeof olderThanMs === "boolean" ||
      (typeof olderThanMs === "string" && olderThanMs.trim() === "") ||
      (typeof olderThanMs !== "number" && typeof olderThanMs !== "string")
    ) {
      throw new Error("Invalid olderThanMs");
    }
    const parsedOlder = Number(olderThanMs);
    if (!Number.isFinite(parsedOlder) || parsedOlder < 0) {
      throw new Error("Invalid olderThanMs");
    }
    cutoffMs = Date.now() - parsedOlder;
  }

  let keepCount = 0;
  if (keepLatest !== null && keepLatest !== undefined) {
    if (
      typeof keepLatest === "boolean" ||
      (typeof keepLatest === "string" && keepLatest.trim() === "") ||
      (typeof keepLatest !== "number" && typeof keepLatest !== "string")
    ) {
      throw new Error("Invalid keepLatest");
    }
    const parsedKeep = Number(keepLatest);
    if (!Number.isInteger(parsedKeep) || parsedKeep < 0) {
      throw new Error("Invalid keepLatest");
    }
    keepCount = parsedKeep;
  }

  let idFilter = null;
  let emptyRunIds = false;
  if (runIds !== null && runIds !== undefined) {
    if (!Array.isArray(runIds)) {
      throw new Error("Invalid runIds");
    }
    for (const id of runIds) {
      if (!isValidRunId(id)) {
        throw new Error("Invalid runId in runIds");
      }
    }
    if (runIds.length === 0) {
      emptyRunIds = true;
    } else {
      idFilter = new Set(runIds);
    }
  }

  const resolvedDir = resolveRunsDir(runsDir);
  const allRuns = listRuns({
    limit: 0,
    reconcileStale: true,
    runsDir: resolvedDir,
  });

  if (emptyRunIds) {
    return {
      ok: true,
      removed: 0,
      removedIds: [],
      failedIds: [],
      skippedActive: 0,
      remaining: allRuns.length,
    };
  }

  let skippedActive = 0;
  const candidates = [];
  for (const run of allRuns) {
    if (idFilter && !idFilter.has(run.runId)) continue;
    if (filterConvId && run.conversationId !== filterConvId) continue;

    if (ACTIVE_STATUSES.has(run.status)) {
      skippedActive += 1;
      continue;
    }

    const refTs = run.finishedAt || run.updatedAt || run.startedAt || 0;
    if (cutoffMs !== null && refTs > cutoffMs) {
      continue;
    }
    candidates.push(run);
  }

  candidates.sort((a, b) => {
    const aTs = a.finishedAt || a.updatedAt || a.startedAt || 0;
    const bTs = b.finishedAt || b.updatedAt || b.startedAt || 0;
    return bTs - aTs;
  });

  const toDelete = keepCount > 0 ? candidates.slice(keepCount) : candidates;
  const removedIds = [];
  const failedIds = [];
  for (const run of toDelete) {
    try {
      fs.rmSync(runDir(run.runId, resolvedDir), { recursive: true, force: true });
      removedIds.push(run.runId);
    } catch {
      failedIds.push(run.runId);
    }
  }

  return {
    ok: true,
    removed: removedIds.length,
    removedIds,
    failedIds,
    skippedActive,
    remaining: Math.max(0, allRuns.length - removedIds.length),
  };
}

export function clearFinishedRuns(options = {}) {
  return clearFinishedRunsDetailed(options).removed;
}

function terminatePidTree(targetPid) {
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(targetPid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // ignore taskkill invocation errors and attempt fallback below
    }
    if (isPidAlive(targetPid)) {
      try {
        process.kill(targetPid, "SIGKILL");
      } catch {
        // ignore already-exited race
      }
    }
    return;
  }

  let signaledGroup = false;
  try {
    process.kill(-targetPid, "SIGTERM");
    signaledGroup = true;
  } catch {
    try {
      process.kill(targetPid, "SIGTERM");
    } catch (err) {
      if (!err || err.code !== "ESRCH") {
        throw err;
      }
    }
  }

  setTimeout(() => {
    if (!isPidAlive(targetPid)) return;
    try {
      if (signaledGroup) {
        try {
          process.kill(-targetPid, "SIGKILL");
          return;
        } catch {
          // fallback to single pid kill below
        }
      }
      process.kill(targetPid, "SIGKILL");
    } catch {
      // ignore already-exited race
    }
  }, 1500).unref();
}

function killSingleRun(runId, resolvedDir) {
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) {
    return {
      ok: false,
      reason: "Refusing to access symlink target",
      signaled: false,
      signaledPid: null,
    };
  }
  const raw = readJsonSafe(mp);
  if (!raw) {
    return {
      ok: false,
      reason: "Run not found",
      signaled: false,
      signaledPid: null,
    };
  }
  const meta = normalizeRunMeta(raw);

  if (!ACTIVE_STATUSES.has(meta.status)) {
    return {
      ok: true,
      reason: `Run already ${meta.status}`,
      run: meta,
      signaled: false,
      signaledPid: null,
    };
  }

  // Never fall back to meta.parentPid (caller/sidecar/test runner).
  const targetPid = meta.pid;
  if (!targetPid || !isPidAlive(targetPid)) {
    try {
      const updated = updateRun(
        runId,
        {
          status: "killed",
          finishedAt: meta.finishedAt || Date.now(),
          lastEvent: "Marked killed (process already exited)",
        },
        { runsDir: resolvedDir },
      );
      return {
        ok: true,
        reason: "Process already exited",
        run: updated,
        signaled: false,
        signaledPid: null,
      };
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        signaled: false,
        signaledPid: null,
      };
    }
  }

  let didSignal = false;
  try {
    terminatePidTree(targetPid);
    didSignal = true;
    const appended = appendEvent(
      runId,
      {
        kind: "warn",
        label: "KILL",
        text: `Terminated by user from External Swarm (PID ${targetPid}).`,
      },
      { runsDir: resolvedDir },
    );
    const updated = updateRun(
      runId,
      (curr) => ({
        status: "killed",
        finishedAt: Date.now(),
        eventCount: (curr.eventCount || 0) + (appended ? 1 : 0),
        lastEvent: `Terminated by user (PID ${targetPid})`,
      }),
      { runsDir: resolvedDir },
    );
    return {
      ok: true,
      reason: `Killed PID ${targetPid}`,
      run: updated,
      signaled: true,
      signaledPid: targetPid,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      signaled: didSignal,
      signaledPid: didSignal ? targetPid : null,
    };
  }
}

export function killRun(
  runId,
  { cascade = false, runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) {
    return {
      ok: false,
      reason: "Invalid runId",
      killedIds: [],
      signaledIds: [],
      signaledPids: [],
    };
  }
  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) {
    return {
      ok: false,
      reason: "Refusing to access symlink target",
      killedIds: [],
      signaledIds: [],
      signaledPids: [],
    };
  }
  const rootMeta = readJsonSafe(mp);
  if (!rootMeta) {
    return {
      ok: false,
      reason: "Run not found",
      killedIds: [],
      signaledIds: [],
      signaledPids: [],
    };
  }

  const killedIds = [];
  const signaledIds = [];
  const signaledPids = [];

  if (cascade) {
    const allRuns = listRuns({
      limit: 0,
      reconcileStale: false,
      runsDir: resolvedDir,
    });
    const byId = new Map(allRuns.map((r) => [r.runId, r]));
    const childrenMap = new Map();
    for (const r of allRuns) {
      childrenMap.set(r.runId, []);
    }
    for (const r of allRuns) {
      if (r.parentRunId && r.parentRunId !== r.runId && childrenMap.has(r.parentRunId)) {
        childrenMap.get(r.parentRunId).push(r.runId);
      }
    }
    for (const parent of allRuns) {
      for (const cid of parent.childRunIds || []) {
        if (cid !== parent.runId && byId.has(cid)) {
          childrenMap.get(parent.runId).push(cid);
        }
      }
    }

    const postOrderDescendants = [];
    const visited = new Set([runId]);
    function collectDescendants(currId) {
      const children = [...new Set(childrenMap.get(currId) || [])];
      for (const cid of children) {
        if (visited.has(cid)) continue;
        visited.add(cid);
        collectDescendants(cid);
        postOrderDescendants.push(cid);
      }
    }
    collectDescendants(runId);

    for (const descId of postOrderDescendants) {
      const desc = byId.get(descId);
      if (!desc) continue;
      if (ACTIVE_STATUSES.has(desc.status)) {
        const res = killSingleRun(descId, resolvedDir);
        if (res.ok) killedIds.push(descId);
        if (res.signaled) {
          signaledIds.push(descId);
          if (Number.isInteger(res.signaledPid) && res.signaledPid > 0) {
            signaledPids.push(res.signaledPid);
          }
        }
      }
    }
  }

  const rootResult = killSingleRun(runId, resolvedDir);
  if (rootResult.ok) {
    killedIds.push(runId);
  }
  if (rootResult.signaled) {
    signaledIds.push(runId);
    if (Number.isInteger(rootResult.signaledPid) && rootResult.signaledPid > 0) {
      signaledPids.push(rootResult.signaledPid);
    }
  }
  return {
    ...rootResult,
    killedIds,
    signaledIds,
    signaledPids: [...new Set(signaledPids)],
  };
}

export function disableRunTimeout(runId, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const resolvedDir = resolveRunsDir(runsDir);
  const existing = readRun(runId, { reconcileStale: true, runsDir: resolvedDir });
  if (!existing) return { ok: false, reason: "Run not found" };
  if (!ACTIVE_STATUSES.has(existing.status)) {
    return {
      ok: false,
      reason: `Run ${runId} is already ${existing.status}`,
      run: existing,
    };
  }
  if (existing.noTimeout && existing.timeoutSec === null && existing.timeoutSource === "explicit-disabled") {
    return {
      ok: true,
      reason: "Auto-timeout already disabled for this run",
      run: existing,
    };
  }
  const appended = appendEvent(
    runId,
    {
      kind: "system",
      label: "TIMEOUT",
      text: "Auto-timeout disabled for this run (unlimited runtime).",
    },
    { runsDir: resolvedDir },
  );
  const updated = updateRun(
    runId,
    (curr) => ({
      noTimeout: true,
      timeoutSec: null,
      timeoutSource: "explicit-disabled",
      eventCount: (curr.eventCount || 0) + (appended ? 1 : 0),
    }),
    { runsDir: resolvedDir },
  );
  return {
    ok: true,
    reason: "Auto-timeout disabled for this run",
    run: updated,
  };
}

function scheduleRefTimeout(callback, delayMs) {
  let cancelled = false;
  let timer = null;
  let remaining = Math.max(0, Number(delayMs) || 0);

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

export function appendRunNote(
  runId,
  { text, level = "info", label = "NOTE" } = {},
  { runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const cleanText = String(text ?? "").trim();
  if (!cleanText) return { ok: false, reason: "Note text is required" };

  const normalizedLevel = ["info", "warn", "milestone"].includes(
    String(level || "").trim().toLowerCase(),
  )
    ? String(level).trim().toLowerCase()
    : "info";
  const cleanLabel = String(label || "NOTE").trim() || "NOTE";
  const resolvedDir = resolveRunsDir(runsDir);

  const existing = readRun(runId, { reconcileStale: false, runsDir: resolvedDir });
  if (!existing) return { ok: false, reason: "Run not found" };

  const appended = appendEvent(
    runId,
    {
      kind: normalizedLevel === "warn" ? "warn" : "note",
      label: cleanLabel,
      text: cleanText,
      level: normalizedLevel,
    },
    { runsDir: resolvedDir },
  );
  if (!appended) {
    return { ok: false, reason: "Failed to append note event" };
  }

  const updated = updateRun(
    runId,
    (curr) => ({
      eventCount: (curr.eventCount || 0) + 1,
      lastEvent: curr.needsInput
        ? curr.lastEvent
        : compactText(`${cleanLabel}: ${cleanText}`, 120),
    }),
    { runsDir: resolvedDir },
  );
  if (!updated) return { ok: false, reason: "Run not found" };
  return { ok: true, run: updated };
}

export function askRunQuestion(
  runId,
  { prompt, choices = [] } = {},
  { runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const cleanPrompt = String(prompt ?? "").trim();
  if (!cleanPrompt) return { ok: false, reason: "Question prompt is required" };

  const normalizedChoices = Array.isArray(choices)
    ? choices.map((c) => String(c ?? "").trim()).filter(Boolean)
    : [];
  const resolvedDir = resolveRunsDir(runsDir);

  const existing = readRun(runId, { reconcileStale: true, runsDir: resolvedDir });
  if (!existing) return { ok: false, reason: "Run not found" };
  if (!ACTIVE_STATUSES.has(existing.status)) {
    return {
      ok: false,
      reason: `Run ${runId} is not active (status=${existing.status})`,
      run: existing,
    };
  }

  const questionId = `q_${crypto.randomBytes(6).toString("hex")}`;
  const question = {
    id: questionId,
    prompt: cleanPrompt,
    choices: normalizedChoices,
    createdAt: Date.now(),
    answeredAt: null,
    answer: null,
    answeredBy: null,
  };

  const eventText =
    normalizedChoices.length > 0
      ? `${cleanPrompt} [${normalizedChoices.join(" / ")}]`
      : cleanPrompt;
  const appended = appendEvent(
    runId,
    {
      kind: "question",
      label: "ASK",
      text: eventText,
      questionId,
      choices: normalizedChoices,
    },
    { runsDir: resolvedDir },
  );
  if (!appended) {
    return { ok: false, reason: "Failed to append question event" };
  }

  const updated = updateRun(
    runId,
    (curr) => ({
      pendingQuestion: question,
      needsInput: true,
      eventCount: (curr.eventCount || 0) + 1,
      lastEvent: compactText(`Needs input: ${cleanPrompt}`, 120),
    }),
    { runsDir: resolvedDir },
  );
  if (!updated) return { ok: false, reason: "Run not found" };

  return {
    ok: true,
    question: updated.pendingQuestion,
    run: updated,
  };
}

export function answerRunQuestion(
  runId,
  { answer, questionId = "", answeredBy = "panel" } = {},
  { runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const cleanAnswer = String(answer ?? "").trim();
  if (!cleanAnswer) return { ok: false, reason: "Answer text is required" };

  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) {
    return { ok: false, reason: "Refusing to access symlink target" };
  }
  if (!fs.existsSync(mp)) {
    return { ok: false, reason: "Run not found" };
  }

  const expectedId = String(questionId || "").trim();
  const responder = String(answeredBy || "panel").trim() || "panel";

  const outcome = withRunLock(runId, resolvedDir, () => {
    const raw = readJsonSafe(mp);
    const fresh = normalizeRunMeta(raw);
    if (!fresh) {
      return { ok: false, reason: "Run not found" };
    }
    if (!fresh.pendingQuestion) {
      return { ok: false, reason: "Run has no pending question", run: fresh };
    }
    if (fresh.pendingQuestion.answeredAt) {
      return {
        ok: false,
        reason: "Question has already been answered",
        question: fresh.pendingQuestion,
        run: fresh,
      };
    }
    if (fresh.pendingQuestion.closedAt) {
      return {
        ok: false,
        reason: fresh.pendingQuestion.closeReason || "Question has already been closed",
        question: fresh.pendingQuestion,
        run: fresh,
      };
    }
    if (expectedId && fresh.pendingQuestion.id !== expectedId) {
      return {
        ok: false,
        reason: `Question ID mismatch (expected ${fresh.pendingQuestion.id})`,
        question: fresh.pendingQuestion,
        run: fresh,
      };
    }

    const answeredQuestion = {
      ...fresh.pendingQuestion,
      answeredAt: Date.now(),
      answer: cleanAnswer,
      answeredBy: responder,
    };

    const appended = appendEvent(
      runId,
      {
        kind: "system",
        label: "ANSWER",
        text: `[${responder}] ${cleanAnswer}`,
        questionId: answeredQuestion.id,
        answeredBy: responder,
      },
      { runsDir: resolvedDir },
    );

    const next = normalizeRunMeta({
      ...raw,
      pendingQuestion: answeredQuestion,
      needsInput: false,
      eventCount: (fresh.eventCount || 0) + (appended ? 1 : 0),
      lastEvent: compactText(`Answered: ${cleanAnswer}`, 120),
      updatedAt: Date.now(),
    });
    writeJsonAtomic(mp, next);

    return {
      ok: true,
      question: next.pendingQuestion,
      run: next,
    };
  });

  return outcome || { ok: false, reason: "Run not found" };
}

export function closeRunQuestion(
  runId,
  questionId = "",
  { reason = "Question closed", runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) {
    return { ok: false, closed: false, reason: "Invalid runId", run: null };
  }
  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) {
    return {
      ok: false,
      closed: false,
      reason: "Refusing to access symlink target",
      run: null,
    };
  }
  const expectedId = String(questionId || "").trim();
  const cleanReason =
    String(reason || "Question closed").trim() || "Question closed";

  let closed = false;
  const run = updateRun(
    runId,
    (curr) => {
      if (
        curr.pendingQuestion &&
        !curr.pendingQuestion.answeredAt &&
        !curr.pendingQuestion.closedAt &&
        (!expectedId || curr.pendingQuestion.id === expectedId) &&
        (curr.needsInput || !ACTIVE_STATUSES.has(curr.status))
      ) {
        closed = true;
        return {
          needsInput: false,
          pendingQuestion: {
            ...curr.pendingQuestion,
            closedAt: Date.now(),
            closeReason: cleanReason,
          },
        };
      }
      return null;
    },
    { runsDir: resolvedDir },
  );
  if (!run) {
    return { ok: false, closed: false, reason: "Run not found", run: null };
  }
  return { ok: true, closed, run };
}

export function queueRunSteer(
  runId,
  { message, sender = "cli", mode = "steer" } = {},
  { runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const cleanMessage = String(message ?? "").trim();
  if (!cleanMessage) return { ok: false, reason: "Steer message is required" };
  const normalizedMode = String(mode || "steer").trim().toLowerCase();
  if (normalizedMode !== "steer" && normalizedMode !== "interrupt") {
    return { ok: false, reason: `Invalid steer mode "${mode}". Expected "steer" or "interrupt".` };
  }

  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  const sp = steersPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir) || hasSymlinkWithinBase(sp, resolvedDir)) {
    return { ok: false, reason: "Refusing to access symlink target" };
  }
  if (!fs.existsSync(mp)) {
    return { ok: false, reason: "Run not found" };
  }

  const cleanSender = String(sender || "cli").trim() || "cli";

  const outcome = withRunLock(runId, resolvedDir, () => {
    const raw = readJsonSafe(mp);
    const fresh = normalizeRunMeta(raw);
    if (!fresh) {
      return { ok: false, reason: "Run not found" };
    }
    if (!ACTIVE_STATUSES.has(fresh.status)) {
      return {
        ok: false,
        reason: `Run ${runId} is not active (status=${fresh.status}); use follow-up instead.`,
        run: fresh,
      };
    }

    const existingQueue = Array.isArray(fresh.steerQueue)
      ? [...fresh.steerQueue]
      : [];
    if (existingQueue.length >= 50) {
      let toRemove = existingQueue.length - 49;
      const compacted = [];
      for (const item of existingQueue) {
        if (toRemove > 0 && item.status !== "queued") {
          toRemove -= 1;
          continue;
        }
        compacted.push(item);
      }
      if (compacted.length >= 50) {
        return {
          ok: false,
          reason: "Steer queue is full (50 pending messages)",
          run: fresh,
        };
      }
      existingQueue.length = 0;
      existingQueue.push(...compacted);
    }

    const steer = {
      id: `st_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      ts: Date.now(),
      message: cleanMessage,
      sender: cleanSender,
      mode: normalizedMode,
      status: "queued",
      deliveredAt: null,
      deliveryMethod: null,
      error: null,
    };

    const appended = appendEvent(
      runId,
      {
        kind: "steer",
        label: normalizedMode === "interrupt" ? "INT-STEER" : "STEER",
        text: `[${cleanSender}] ${cleanMessage}`,
        steerId: steer.id,
        sender: cleanSender,
        mode: normalizedMode,
      },
      { runsDir: resolvedDir },
    );

    const nextQueue = [...existingQueue, steer];
    const next = normalizeRunMeta({
      ...raw,
      steerQueue: nextQueue,
      eventCount: (fresh.eventCount || 0) + (appended ? 1 : 0),
      lastEvent: compactText(
        `${normalizedMode === "interrupt" ? "Interrupt-steer" : "Steer"} [${cleanSender}]: ${cleanMessage}`,
        120,
      ),
      updatedAt: Date.now(),
    });
    writeJsonAtomic(mp, next);

    try {
      assertSafeWithinBase(sp, resolvedDir);
      fs.appendFileSync(
        sp,
        `${JSON.stringify(steer)}\n`,
        IS_POSIX ? { encoding: "utf8", mode: SECURE_FILE_MODE } : "utf8",
      );
      if (IS_POSIX) {
        try {
          fs.chmodSync(sp, SECURE_FILE_MODE);
        } catch {
          // best-effort POSIX file hardening
        }
      }
    } catch {
      // meta.json already holds authoritative queue; wake file is best-effort
    }

    return {
      ok: true,
      steer,
      run: next,
    };
  });

  return outcome || { ok: false, reason: "Run not found" };
}

export function readPendingSteers(runId, { runsDir = getRunsDir() } = {}) {
  const run = readRun(runId, { reconcileStale: false, runsDir });
  if (!run || !Array.isArray(run.steerQueue)) return [];
  return run.steerQueue.filter((s) => s && s.status === "queued");
}

export function expirePendingSteers(
  runId,
  reason = "Run finished before steer was delivered",
  { runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) {
    return { ok: false, reason: "Invalid runId", expiredCount: 0, run: null };
  }
  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) {
    return {
      ok: false,
      reason: "Refusing to access symlink target",
      expiredCount: 0,
      run: null,
    };
  }
  if (!fs.existsSync(mp)) {
    return { ok: false, reason: "Run not found", expiredCount: 0, run: null };
  }

  const cleanReason =
    String(reason || "Run finished before steer was delivered").trim() ||
    "Run finished before steer was delivered";

  const outcome = withRunLock(runId, resolvedDir, () => {
    const raw = readJsonSafe(mp);
    const fresh = normalizeRunMeta(raw);
    if (!fresh) {
      return { ok: false, reason: "Run not found", expiredCount: 0, run: null };
    }

    const now = Date.now();
    let expiredCount = 0;
    const nextQueue = (fresh.steerQueue || []).map((item) => {
      if (item.status !== "queued" && item.status !== "pending") return item;
      expiredCount += 1;
      return {
        ...item,
        status: "expired",
        error: cleanReason,
        resolvedAt: now,
      };
    });

    if (expiredCount === 0) {
      return { ok: true, expiredCount: 0, run: fresh };
    }

    const next = normalizeRunMeta({
      ...raw,
      steerQueue: nextQueue,
      updatedAt: now,
    });
    writeJsonAtomic(mp, next);
    return { ok: true, expiredCount, run: next };
  });

  return outcome || { ok: false, reason: "Run not found", expiredCount: 0, run: null };
}

export function markRunSteerStatus(
  runId,
  steerId,
  { status = "delivered", deliveryMethod = "", error = "" } = {},
  { runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const targetId = String(steerId || "").trim();
  if (!targetId) return { ok: false, reason: "steerId is required" };
  const nextStatus =
    status === "failed"
      ? "failed"
      : status === "expired"
        ? "expired"
        : "delivered";

  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (hasSymlinkWithinBase(mp, resolvedDir)) {
    return { ok: false, reason: "Refusing to access symlink target" };
  }
  if (!fs.existsSync(mp)) {
    return { ok: false, reason: "Run not found" };
  }

  const outcome = withRunLock(runId, resolvedDir, () => {
    const raw = readJsonSafe(mp);
    const fresh = normalizeRunMeta(raw);
    if (!fresh) return { ok: false, reason: "Run not found" };

    const now = Date.now();
    let updatedSteer = null;
    const nextQueue = (fresh.steerQueue || []).map((item) => {
      if (item.id !== targetId) return item;
      updatedSteer = {
        ...item,
        status: nextStatus,
        deliveredAt: nextStatus === "delivered" ? now : item.deliveredAt,
        resolvedAt: now,
        deliveryMethod:
          String(deliveryMethod || "").trim() || item.deliveryMethod || null,
        error:
          nextStatus === "failed"
            ? String(error || "Delivery failed").trim()
            : nextStatus === "expired"
              ? String(error || "Steer expired").trim()
              : null,
      };
      return updatedSteer;
    });

    if (!updatedSteer) {
      return { ok: false, reason: `Steer not found: ${targetId}`, run: fresh };
    }

    let extraEvents = 0;
    if (nextStatus === "failed") {
      const appended = appendEvent(
        runId,
        {
          kind: "warn",
          label: "STEER-ERR",
          text: `Failed to deliver steer (${targetId}): ${updatedSteer.error || "unknown error"}`,
          steerId: targetId,
        },
        { runsDir: resolvedDir },
      );
      if (appended) extraEvents += 1;
    }

    const next = normalizeRunMeta({
      ...raw,
      steerQueue: nextQueue,
      eventCount: (fresh.eventCount || 0) + extraEvents,
      updatedAt: Date.now(),
    });
    writeJsonAtomic(mp, next);

    return { ok: true, steer: updatedSteer, run: next };
  });

  return outcome || { ok: false, reason: "Run not found" };
}

export function waitForSteerDelivery(
  runId,
  steerId,
  { timeoutMs = 1500, runsDir = getRunsDir(), signal } = {},
) {
  if (!isValidRunId(runId) || !String(steerId || "").trim()) {
    return Promise.resolve({
      ok: false,
      delivered: false,
      timedOut: false,
      steer: null,
      run: null,
    });
  }

  const resolvedDir = resolveRunsDir(runsDir);
  const targetId = String(steerId).trim();

  function evaluate() {
    const run = readRun(runId, { reconcileStale: false, runsDir: resolvedDir });
    if (!run) {
      return {
        done: true,
        result: { ok: false, delivered: false, timedOut: false, steer: null, run: null },
      };
    }
    const steer = (run.steerQueue || []).find((s) => s.id === targetId) || null;
    if (!steer) {
      return {
        done: true,
        result: { ok: false, delivered: false, timedOut: false, steer: null, run },
      };
    }
    if (steer.status === "delivered") {
      return {
        done: true,
        result: { ok: true, delivered: true, timedOut: false, steer, run },
      };
    }
    if (steer.status === "failed" || steer.status === "expired") {
      return {
        done: true,
        result: { ok: true, delivered: false, timedOut: false, steer, run },
      };
    }
    if (!ACTIVE_STATUSES.has(run.status)) {
      return {
        done: true,
        result: { ok: true, delivered: false, timedOut: false, steer, run },
      };
    }
    return { done: false, steer, run };
  }

  const initial = evaluate();
  if (initial.done) return Promise.resolve(initial.result);
  if (signal?.aborted) {
    return Promise.resolve({
      ok: true,
      delivered: false,
      timedOut: false,
      steer: initial.steer,
      run: initial.run,
    });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
    return Promise.resolve({
      ok: true,
      delivered: false,
      timedOut: true,
      steer: initial.steer,
      run: initial.run,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let timeoutHandle = null;

    const cleanup = () => {
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutHandle) {
        timeoutHandle.cancel();
        timeoutHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // ignore
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const check = () => {
      if (settled) return;
      const st = evaluate();
      if (st.done) finish(st.result);
    };

    const onAbort = () => {
      const st = evaluate();
      finish(
        st.done
          ? st.result
          : { ok: true, delivered: false, timedOut: false, steer: st.steer, run: st.run },
      );
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const targetDir = runDir(runId, resolvedDir);
      if (fs.existsSync(targetDir) && !hasSymlinkWithinBase(targetDir, resolvedDir)) {
        const watchDir = realpathNativeSafe(targetDir) || targetDir;
        watcher = fs.watch(watchDir, { persistent: false }, () => {
          check();
        });
        watcher.on("error", () => {});
      }
    } catch {
      // Fall back to short poll below
    }

    pollTimer = setInterval(check, 60);
    if (typeof pollTimer.unref === "function") pollTimer.unref();

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutHandle = scheduleRefTimeout(() => {
        const st = evaluate();
        finish(
          st.done
            ? st.result
            : { ok: true, delivered: false, timedOut: true, steer: st.steer, run: st.run },
        );
      }, timeoutMs);
    }

    check();
  });
}

export function waitForQuestionAnswer(
  runId,
  questionId = "",
  { timeoutMs = 300000, runsDir = getRunsDir(), signal } = {},
) {
  if (!isValidRunId(runId)) {
    return Promise.resolve({
      ok: false,
      answered: false,
      timedOut: false,
      answer: null,
      run: null,
    });
  }

  const resolvedDir = resolveRunsDir(runsDir);
  const expectedId = String(questionId || "").trim();

  function evaluate() {
    const run = readRun(runId, { reconcileStale: true, runsDir: resolvedDir });
    if (!run) {
      return {
        done: true,
        result: {
          ok: false,
          answered: false,
          timedOut: false,
          answer: null,
          run: null,
        },
      };
    }

    const pq = run.pendingQuestion;
    if (pq && pq.answeredAt && (!expectedId || pq.id === expectedId)) {
      return {
        done: true,
        result: {
          ok: true,
          answered: true,
          timedOut: false,
          answer: pq.answer,
          run,
        },
      };
    }

    if (pq && pq.closedAt && (!expectedId || pq.id === expectedId)) {
      return {
        done: true,
        result: {
          ok: false,
          answered: false,
          timedOut: false,
          answer: null,
          run,
        },
      };
    }

    if (expectedId && (!pq || pq.id !== expectedId)) {
      return {
        done: true,
        result: {
          ok: false,
          answered: false,
          timedOut: false,
          answer: null,
          run,
        },
      };
    }

    if (!ACTIVE_STATUSES.has(run.status)) {
      return {
        done: true,
        result: {
          ok: false,
          answered: false,
          timedOut: false,
          answer: null,
          run,
        },
      };
    }

    return { done: false, run };
  }

  const initial = evaluate();
  if (initial.done) {
    return Promise.resolve(initial.result);
  }
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      answered: false,
      timedOut: false,
      answer: null,
      run: initial.run,
    });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
    return Promise.resolve({
      ok: true,
      answered: false,
      timedOut: true,
      answer: null,
      run: initial.run,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let timeoutHandle = null;

    const cleanup = () => {
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutHandle) {
        timeoutHandle.cancel();
        timeoutHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // ignore
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const check = () => {
      if (settled) return;
      const state = evaluate();
      if (state.done) {
        finish(state.result);
      }
    };

    const onAbort = () => {
      const state = evaluate();
      finish(
        state.done
          ? state.result
          : {
              ok: false,
              answered: false,
              timedOut: false,
              answer: null,
              run: state.run,
            },
      );
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const targetDir = runDir(runId, resolvedDir);
      if (fs.existsSync(targetDir) && !hasSymlinkWithinBase(targetDir, resolvedDir)) {
        const watchDir = realpathNativeSafe(targetDir) || targetDir;
        watcher = fs.watch(watchDir, { persistent: false }, () => {
          check();
        });
        watcher.on("error", () => {});
      }
    } catch {
      // Fall back to polling interval below
    }

    pollTimer = setInterval(check, WAIT_POLL_INTERVAL_MS);

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutHandle = scheduleRefTimeout(() => {
        const state = evaluate();
        finish(
          state.done
            ? state.result
            : {
                ok: true,
                answered: false,
                timedOut: true,
                answer: null,
                run: state.run,
              },
        );
      }, timeoutMs);
    }

    // Check once more right after registering watchers to prevent missed race
    check();
  });
}

export function waitForRuns(
  runIds,
  { mode = "any", timeoutMs = 300000, runsDir = getRunsDir(), signal } = {},
) {
  const normalizedMode = String(mode || "any").trim().toLowerCase();
  if (normalizedMode !== "any" && normalizedMode !== "all") {
    return Promise.reject(
      new Error(`Invalid wait mode "${mode}". Expected "any" or "all".`),
    );
  }

  const ids = Array.isArray(runIds)
    ? [...new Set(runIds.map((id) => String(id || "").trim()).filter(isValidRunId))]
    : [];
  if (ids.length === 0) {
    return Promise.resolve({
      ok: false,
      completed: [],
      pending: [],
      needsInput: [],
      timedOut: false,
    });
  }

  const resolvedDir = resolveRunsDir(runsDir);

  function evaluate() {
    const completed = [];
    const pending = [];
    const needsInput = [];

    for (const id of ids) {
      const run = readRun(id, { reconcileStale: true, runsDir: resolvedDir });
      if (!run) {
        completed.push({ runId: id, status: "missing" });
        continue;
      }
      if (ACTIVE_STATUSES.has(run.status)) {
        pending.push(run);
        if (run.needsInput === true) {
          needsInput.push(run);
        }
      } else {
        completed.push(run);
      }
    }

    const done =
      normalizedMode === "all"
        ? pending.length === 0
        : completed.length > 0 || needsInput.length > 0;

    return {
      done,
      completed,
      pending,
      needsInput,
    };
  }

  const initial = evaluate();
  if (initial.done) {
    return Promise.resolve({
      ok: true,
      completed: initial.completed,
      pending: initial.pending,
      needsInput: initial.needsInput,
      timedOut: false,
    });
  }
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      completed: initial.completed,
      pending: initial.pending,
      needsInput: initial.needsInput,
      timedOut: false,
    });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
    return Promise.resolve({
      ok: true,
      completed: initial.completed,
      pending: initial.pending,
      needsInput: initial.needsInput,
      timedOut: true,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let rootWatcher = null;
    const runWatchers = new Map();
    let pollTimer = null;
    let timeoutHandle = null;

    const cleanup = () => {
      if (rootWatcher) {
        try {
          rootWatcher.close();
        } catch {
          // ignore
        }
        rootWatcher = null;
      }
      for (const w of runWatchers.values()) {
        try {
          w.close();
        } catch {
          // ignore
        }
      }
      runWatchers.clear();
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutHandle) {
        timeoutHandle.cancel();
        timeoutHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // ignore
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const syncRunWatchers = (pendingRuns) => {
      const activeIds = new Set(pendingRuns.map((r) => r.runId));
      for (const [watchedId, watcher] of runWatchers.entries()) {
        if (!activeIds.has(watchedId)) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
          runWatchers.delete(watchedId);
        }
      }
      for (const id of activeIds) {
        if (runWatchers.has(id)) continue;
        try {
          const dir = runDir(id, resolvedDir);
          if (fs.existsSync(dir) && !hasSymlinkWithinBase(dir, resolvedDir)) {
            const watchDir = realpathNativeSafe(dir) || dir;
            const w = fs.watch(watchDir, { persistent: false }, () => {
              check();
            });
            w.on("error", () => {
              try {
                w.close();
              } catch {
                // ignore
              }
              runWatchers.delete(id);
            });
            runWatchers.set(id, w);
          }
        } catch {
          // ignore per-run watch errors
        }
      }
    };

    const check = () => {
      if (settled) return;
      const state = evaluate();
      if (state.done) {
        finish({
          ok: true,
          completed: state.completed,
          pending: state.pending,
          needsInput: state.needsInput,
          timedOut: false,
        });
        return;
      }
      syncRunWatchers(state.pending);
    };

    const onAbort = () => {
      const state = evaluate();
      finish({
        ok: state.done,
        completed: state.completed,
        pending: state.pending,
        needsInput: state.needsInput,
        timedOut: false,
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      if (fs.existsSync(resolvedDir) && !isSymlinkPath(resolvedDir)) {
        const watchDir = realpathNativeSafe(resolvedDir) || resolvedDir;
        rootWatcher = fs.watch(watchDir, { persistent: false }, () => {
          check();
        });
        rootWatcher.on("error", () => {});
      }
    } catch {
      // ignore root watch errors
    }

    syncRunWatchers(initial.pending);
    pollTimer = setInterval(check, WAIT_POLL_INTERVAL_MS);

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutHandle = scheduleRefTimeout(() => {
        const state = evaluate();
        finish({
          ok: true,
          completed: state.completed,
          pending: state.pending,
          needsInput: state.needsInput,
          timedOut: !state.done,
        });
      }, timeoutMs);
    }

    // Re-check immediately after registering watchers to prevent missed race
    check();
  });
}

export function findActiveRunsUsingWorktree(
  worktreePath,
  branch = "",
  { runsDir = getRunsDir() } = {},
) {
  const targetPath = canonicalWorktreePath(worktreePath);
  const targetBranch = typeof branch === "string" ? branch.trim() : "";
  if (!targetPath && !targetBranch) return [];

  const resolvedDir = resolveRunsDir(runsDir);
  const runs = listRuns({
    limit: 0,
    reconcileStale: true,
    runsDir: resolvedDir,
  });

  const matches = [];
  for (const run of runs) {
    if (!ACTIVE_STATUSES.has(run.status)) continue;
    const wt = run.worktree;
    if (!wt || !wt.managed || wt.cleaned) continue;
    const runPath = canonicalWorktreePath(wt.path);
    const runBranch = typeof wt.branch === "string" ? wt.branch.trim() : "";
    const pathMatches = Boolean(targetPath && runPath && runPath === targetPath);
    const branchMatches = Boolean(
      targetBranch && runBranch && runBranch === targetBranch,
    );
    if (pathMatches || branchMatches) {
      matches.push(run);
    }
  }
  return matches;
}

export function markWorktreeCleaned(runId, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const resolvedDir = resolveRunsDir(runsDir);
  const existing = readRun(runId, { reconcileStale: false, runsDir: resolvedDir });
  if (!existing) return { ok: false, reason: "Run not found" };
  if (!existing.worktree) {
    return {
      ok: false,
      reason: "Run has no worktree metadata",
      run: existing,
    };
  }

  const cleanedAt = finiteNumOr(existing.worktree.cleanedAt, null) || Date.now();
  const labelTarget = existing.worktree.branch || existing.worktree.path || runId;
  const targetPath = canonicalWorktreePath(existing.worktree.path);
  const targetBranch =
    typeof existing.worktree.branch === "string"
      ? existing.worktree.branch.trim()
      : "";

  const updatedIds = [];
  let updated = existing;
  const wasAlreadyCleaned = Boolean(existing.worktree.cleaned);

  if (!wasAlreadyCleaned) {
    const appended = appendEvent(
      runId,
      {
        kind: "system",
        label: "WORKTREE",
        text: `Cleaned managed worktree (${labelTarget}).`,
      },
      { runsDir: resolvedDir },
    );
    updated = updateRun(
      runId,
      (curr) => ({
        worktree: curr.worktree
          ? { ...curr.worktree, cleaned: true, cleanedAt }
          : null,
        eventCount: (curr.eventCount || 0) + (appended ? 1 : 0),
      }),
      { runsDir: resolvedDir },
    );
    if (!updated) return { ok: false, reason: "Run not found" };
    updatedIds.push(runId);
  }

  if (existing.worktree.managed && (targetPath || targetBranch)) {
    const allRuns = listRuns({
      limit: 0,
      reconcileStale: false,
      runsDir: resolvedDir,
    });
    for (const other of allRuns) {
      if (!other || other.runId === runId) continue;
      const wt = other.worktree;
      if (!wt || !wt.managed || wt.cleaned) continue;
      const otherPath = canonicalWorktreePath(wt.path);
      const otherBranch = typeof wt.branch === "string" ? wt.branch.trim() : "";
      const pathMatches = Boolean(targetPath && otherPath && otherPath === targetPath);
      const branchMatches = Boolean(
        targetBranch && otherBranch && otherBranch === targetBranch,
      );
      if (!pathMatches && !branchMatches) continue;
      const sibAppended = appendEvent(
        other.runId,
        {
          kind: "system",
          label: "WORKTREE",
          text: `Managed worktree cleaned (${labelTarget}, synced from ${runId}).`,
        },
        { runsDir: resolvedDir },
      );
      const sibUpdated = updateRun(
        other.runId,
        (curr) => ({
          worktree: curr.worktree
            ? { ...curr.worktree, cleaned: true, cleanedAt }
            : null,
          eventCount: (curr.eventCount || 0) + (sibAppended ? 1 : 0),
        }),
        { runsDir: resolvedDir },
      );
      if (sibUpdated) {
        updatedIds.push(other.runId);
      }
    }
  }

  if (wasAlreadyCleaned) {
    return {
      ok: true,
      reason: "Worktree already marked cleaned",
      run: existing,
      updatedIds,
    };
  }
  return { ok: true, run: updated, updatedIds };
}

function isLifecycleFinalMarker(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  return (
    /^Turn completed\b/i.test(trimmed) ||
    /^Result(?:\s+\S+)?\s*\(/i.test(trimmed)
  );
}

function formatDurationHuman(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "0ms";
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m ${remSec}s`;
}

export function buildTreeMarkdown(
  runId,
  { runsDir = getRunsDir(), maxEventsPerRun = 40 } = {},
) {
  if (!isValidRunId(runId)) return "";
  const resolvedDir = resolveRunsDir(runsDir);
  const allRuns = listRuns({
    limit: 0,
    reconcileStale: true,
    runsDir: resolvedDir,
  });

  const byId = new Map();
  const childrenMap = new Map();
  for (const run of allRuns) {
    byId.set(run.runId, run);
    childrenMap.set(run.runId, []);
  }

  const rootRun = byId.get(runId);
  if (!rootRun) return "";

  for (const run of allRuns) {
    if (run.parentRunId && run.parentRunId !== run.runId && childrenMap.has(run.parentRunId)) {
      childrenMap.get(run.parentRunId).push(run.runId);
    }
  }
  for (const parent of allRuns) {
    for (const cid of parent.childRunIds || []) {
      if (cid !== parent.runId && byId.has(cid)) {
        childrenMap.get(parent.runId).push(cid);
      }
    }
  }

  for (const [pid, list] of childrenMap.entries()) {
    const deduped = [...new Set(list)];
    deduped.sort((aId, bId) => {
      const a = byId.get(aId);
      const b = byId.get(bId);
      return (a?.startedAt || 0) - (b?.startedAt || 0);
    });
    childrenMap.set(pid, deduped);
  }

  const orderedNodes = [];
  const visited = new Set();
  function traverse(currId, relDepth) {
    if (visited.has(currId)) return;
    const run = byId.get(currId);
    if (!run) return;
    visited.add(currId);
    orderedNodes.push({ run, relDepth });
    for (const cid of childrenMap.get(currId) || []) {
      traverse(cid, relDepth + 1);
    }
  }
  traverse(runId, 0);

  let totalCostUsd = 0;
  let totalInput = 0;
  let totalOutput = 0;
  for (const { run } of orderedNodes) {
    if (typeof run.costUsd === "number" && Number.isFinite(run.costUsd)) {
      totalCostUsd += run.costUsd;
    }
    totalInput += Number(run.usage?.inputTokens || 0);
    totalOutput += Number(run.usage?.outputTokens || 0);
  }

  const lines = [];
  lines.push(`# External Swarm Report: ${rootRun.title || rootRun.runId}`);
  lines.push("");
  lines.push(`- **Root Run**: \`${rootRun.runId}\``);
  lines.push(`- **Total Runs in Tree**: ${orderedNodes.length}`);
  if (totalInput + totalOutput > 0) {
    lines.push(
      `- **Total Tokens**: ${totalInput + totalOutput} (in: ${totalInput}, out: ${totalOutput})`,
    );
  }
  if (totalCostUsd > 0) {
    lines.push(`- **Total Cost**: $${totalCostUsd.toFixed(4)}`);
  }
  lines.push(`- **Exported At**: ${new Date().toISOString()}`);
  lines.push("");

  const safeMaxEvents =
    Number.isFinite(Number(maxEventsPerRun)) && Number(maxEventsPerRun) >= 0
      ? Math.trunc(Number(maxEventsPerRun))
      : 40;

  for (const { run, relDepth } of orderedNodes) {
    const heading = "#".repeat(Math.min(6, 2 + relDepth));
    lines.push(`${heading} ${run.title || run.runId} (\`${run.runId}\`)`);
    lines.push("");
    lines.push(
      `- **Agent**: ${run.agent} | **Mode**: ${run.mode || "readonly"} | **Status**: ${run.status} | **Model**: ${run.resolvedModel || run.model || "default"}`,
    );
    lines.push(
      `- **Caller**: ${run.caller || "cli"}${run.parentRunId ? ` | **Parent**: \`${run.parentRunId}\`` : ""}`,
    );
    if (run.cwd) {
      lines.push(`- **CWD**: \`${run.cwd}\``);
    }
    if (run.startedAt) {
      lines.push(
        `- **Started**: ${new Date(run.startedAt).toISOString()} | **Duration**: ${formatDurationHuman(run.durationMs)}`,
      );
    }
    if (run.sessionId) {
      lines.push(`- **Session ID**: \`${run.sessionId}\``);
    }
    if (typeof run.costUsd === "number" && Number.isFinite(run.costUsd)) {
      lines.push(`- **Cost**: $${run.costUsd.toFixed(4)}`);
    }
    lines.push("");

    if (run.worktree) {
      lines.push("**Worktree**");
      lines.push(
        `- Branch: \`${run.worktree.branch || "-"}\` (base: \`${run.worktree.baseBranch || "-"}\`) | Managed: ${run.worktree.managed ? "yes" : "no"} | Cleaned: ${run.worktree.cleaned ? "yes" : "no"}`,
      );
      if (run.worktree.path) {
        lines.push(`- Path: \`${run.worktree.path}\``);
      }
      lines.push("");
    }

    if (Array.isArray(run.changedFiles) && run.changedFiles.length > 0) {
      lines.push(`**Changed Files (${run.changedFiles.length})**`);
      for (const f of run.changedFiles) {
        lines.push(`- \`${f.status}\` \`${f.path}\``);
      }
      lines.push("");
    }

    if (run.pendingQuestion) {
      const pq = run.pendingQuestion;
      lines.push("**Question**");
      lines.push(`- Prompt: ${compactText(pq.prompt, 400)}`);
      if (pq.choices?.length > 0) {
        lines.push(`- Choices: ${pq.choices.join(", ")}`);
      }
      if (pq.answeredAt) {
        lines.push(
          `- Answer (${pq.answeredBy || "panel"}): ${compactText(pq.answer || "", 400)}`,
        );
      } else if (pq.closedAt) {
        lines.push(
          `- Status: Closed (${compactText(pq.closeReason || "Question closed", 200)})`,
        );
      } else {
        lines.push("- Status: Awaiting input");
      }
      lines.push("");
    }

    if (Array.isArray(run.steerQueue) && run.steerQueue.length > 0) {
      lines.push(`**Live Steers (${run.steerQueue.length})**`);
      for (const st of run.steerQueue) {
        const modeTag = st.mode === "interrupt" ? "interrupt" : "steer";
        const statusTag = st.deliveryMethod
          ? `${st.status} via ${st.deliveryMethod}`
          : st.status;
        lines.push(
          `- [${st.sender || "cli"} · ${modeTag} · ${statusTag}] ${compactText(st.message, 320)}`,
        );
      }
      lines.push("");
    }

    const events =
      safeMaxEvents > 0
        ? readRunEvents(run.runId, { maxEvents: safeMaxEvents, runsDir: resolvedDir })
        : [];
    let finalOutput =
      typeof run.finalOutput === "string" ? run.finalOutput.trim() : "";
    let usedPreviewFallback = false;

    if (!finalOutput) {
      const msgTextEvents = events.filter(
        (ev) =>
          ev.kind === "text" &&
          ev.label === "MSG" &&
          typeof ev.text === "string" &&
          ev.text.trim(),
      );
      const textEvents =
        msgTextEvents.length > 0
          ? msgTextEvents
          : events.filter(
              (ev) =>
                ev.kind === "text" &&
                typeof ev.text === "string" &&
                ev.text.trim(),
            );
      if (textEvents.length > 0) {
        finalOutput = textEvents[textEvents.length - 1].text.trim();
      }
    }

    if (!finalOutput) {
      const nonMarkerFinalEvents = events.filter(
        (ev) =>
          ev.kind === "final" &&
          typeof ev.text === "string" &&
          ev.text.trim() &&
          !isLifecycleFinalMarker(ev.text),
      );
      if (nonMarkerFinalEvents.length > 0) {
        finalOutput =
          nonMarkerFinalEvents[nonMarkerFinalEvents.length - 1].text.trim();
      }
    }

    if (!finalOutput) {
      const preview = String(
        run.finalTextPreview || run.finalPreview || "",
      ).trim();
      if (preview) {
        finalOutput = preview;
        usedPreviewFallback = true;
      }
    }

    if (finalOutput) {
      lines.push("**Final Output**");
      lines.push("");
      lines.push(
        usedPreviewFallback
          ? `${finalOutput}\n\n_(preview truncated)_`
          : finalOutput,
      );
      lines.push("");
    }

    if (run.stderrTail) {
      lines.push("**Stderr**");
      lines.push("```text");
      lines.push(run.stderrTail.trim());
      lines.push("```");
      lines.push("");
    }

    if (events.length > 0) {
      lines.push(`**Key Events (${events.length})**`);
      for (const ev of events) {
        const tsStr = ev.ts ? new Date(ev.ts).toISOString() : "";
        const tag = ev.label || ev.kind || "EVENT";
        const body = compactText(ev.text || "", 260);
        lines.push(`- [${tsStr}] **${tag}**: ${body}`);
      }
      lines.push("");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
