import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { getRunsDir, getSwarmRoot } from "./paths.mjs";

export const SWARM_ROOT = getSwarmRoot();
export const RUNS_DIR = getRunsDir();
export const DEFAULT_TIMEOUT_SEC = 3600;
export const DEFAULT_AUTO_TIMEOUT_ENABLED = true;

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
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_SAB = new SharedArrayBuffer(4);
const SLEEP_INT32 = new Int32Array(SLEEP_SAB);

function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(SLEEP_INT32, 0, 0, ms);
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

export function parseEnvTimeoutOverrides(env = process.env) {
  let autoTimeout = null;
  let defaultTimeoutSec = null;

  const rawToggle = env?.EXTERNAL_SWARM_AUTO_TIMEOUT;
  if (rawToggle !== undefined && rawToggle !== null && String(rawToggle).trim() !== "") {
    const token = String(rawToggle).trim().toLowerCase();
    if (DISABLED_TIMEOUT_TOKENS.has(token)) {
      autoTimeout = false;
    } else if (ENABLED_TIMEOUT_TOKENS.has(token)) {
      autoTimeout = true;
    }
  }

  const rawDefault = env?.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;
  if (rawDefault !== undefined && rawDefault !== null && String(rawDefault).trim() !== "") {
    const token = String(rawDefault).trim().toLowerCase();
    if (
      token === "off" ||
      token === "none" ||
      token === "false" ||
      token === "disabled" ||
      token === "disable" ||
      token === "infinite" ||
      token === "infinity" ||
      token === "unlimited"
    ) {
      if (autoTimeout === null) {
        autoTimeout = false;
      }
    } else {
      const parsed = Number.parseFloat(String(rawDefault));
      if (Number.isFinite(parsed) && parsed > 0) {
        defaultTimeoutSec = parsed;
      }
    }
  }

  return { autoTimeout, defaultTimeoutSec };
}

export function readSettings({ swarmRoot = "", runsDir = "", env = process.env } = {}) {
  const settingsPath = resolveSettingsPath({ swarmRoot, runsDir, env });
  const raw = readJsonSafe(settingsPath);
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
  const persistedUpdatedAt = finiteNumOr(raw?.updatedAt, null);

  const envOverrides = parseEnvTimeoutOverrides(env);
  const autoTimeoutEnabled =
    envOverrides.autoTimeout !== null ? envOverrides.autoTimeout : persistedAuto;
  const defaultTimeoutSec =
    envOverrides.defaultTimeoutSec !== null
      ? envOverrides.defaultTimeoutSec
      : persistedSec;

  return {
    autoTimeoutEnabled,
    defaultTimeoutSec,
    effectiveTimeoutSec: autoTimeoutEnabled ? defaultTimeoutSec : null,
    persisted: {
      autoTimeoutEnabled: persistedAuto,
      defaultTimeoutSec: persistedSec,
      updatedAt: persistedUpdatedAt,
    },
    envOverrides,
    settingsPath,
  };
}

export function updateSettings(
  patch = {},
  { swarmRoot = "", runsDir = "", env = process.env } = {},
) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Settings patch must be an object.");
  }
  const current = readSettings({ swarmRoot, runsDir, env });
  let nextAuto = current.persisted.autoTimeoutEnabled;
  let nextSec = current.persisted.defaultTimeoutSec;

  if (patch.reset === true) {
    nextAuto = DEFAULT_AUTO_TIMEOUT_ENABLED;
    nextSec = DEFAULT_TIMEOUT_SEC;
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

  const record = {
    autoTimeoutEnabled: nextAuto,
    defaultTimeoutSec: nextSec,
    updatedAt: Date.now(),
  };
  writeJsonAtomic(current.settingsPath, record);
  return readSettings({ swarmRoot, runsDir, env });
}

export function ensureDirs(runsDir = getRunsDir()) {
  fs.mkdirSync(resolveRunsDir(runsDir), { recursive: true });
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
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  let lastErr = null;
  try {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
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
      if (!fs.existsSync(filePath)) return null;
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

function withRunLock(runId, resolvedDir, fn, timeoutMs = 5000) {
  const dir = runDir(runId, resolvedDir);
  if (!fs.existsSync(dir)) return null;
  const lockPath = path.join(dir, ".meta.lock");
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, `${process.pid}\n${Date.now()}`, null, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err?.code === "ENOENT") {
        if (!fs.existsSync(dir)) return null;
      } else if (err?.code !== "EEXIST" && !RETRYABLE_FS_CODES.has(err?.code)) {
        throw err;
      }

      try {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        let isStale = ageMs > 10000;
        if (!isStale && ageMs > 500) {
          const content = fs.readFileSync(lockPath, "utf8").trim();
          const firstLine = (content.split(/\r?\n/)[0] || "").trim();
          const ownerPid = /^[1-9]\d*$/.test(firstLine)
            ? Number.parseInt(firstLine, 10)
            : NaN;
          const hasValidOwnerPid = Number.isInteger(ownerPid) && ownerPid > 0;
          if (!content || !hasValidOwnerPid) {
            if (ageMs > 2000) {
              isStale = true;
            }
          } else if (ownerPid !== process.pid && !isPidAlive(ownerPid)) {
            isStale = true;
          }
        }
        if (isStale) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch {
            // Another contender unlinked or holds handle
          }
        }
      } catch {
        // Lock disappeared between openSync and statSync
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring metadata lock for run ${runId}`);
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

export function runDir(runId, runsDir = getRunsDir()) {
  if (!isValidRunId(runId)) {
    throw new Error(`Invalid runId: ${String(runId)}`);
  }
  return path.join(resolveRunsDir(runsDir), runId);
}

export function metaPath(runId, runsDir = getRunsDir()) {
  return path.join(runDir(runId, runsDir), "meta.json");
}

export function eventsPath(runId, runsDir = getRunsDir()) {
  return path.join(runDir(runId, runsDir), "events.jsonl");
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

  return {
    ...meta,
    conversationId,
    parentRunId,
    rootRunId,
    caller,
    callerRunId,
    depth,
    childRunIds,
    mcpInjected: Boolean(meta.mcpInjected),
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
  model = "",
  effort = "",
  mode = "readonly",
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
  fs.mkdirSync(runDir(runId, resolvedDir), { recursive: true });

  const validParentId = isValidRunId(parentRunId) ? parentRunId : null;
  const rawParent = validParentId
    ? readJsonSafe(metaPath(validParentId, resolvedDir))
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
  const meta = {
    runId,
    agent,
    model,
    resolvedModel: model,
    effort,
    mode,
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
    eventCount: 0,
    toolCount: 0,
    lastEvent: "Initializing subagent...",
    usage: null,
    costUsd: null,
    finalTextPreview: "",
    stderrTail: "",
  };

  writeJsonAtomic(metaPath(runId, resolvedDir), meta);
  fs.writeFileSync(eventsPath(runId, resolvedDir), "", "utf8");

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
  const raw = readJsonSafe(metaPath(runId, resolvedDir));
  if (!raw || !raw.runId) return null;
  return reconcileStale
    ? reconcileMeta(raw, Date.now(), resolvedDir)
    : normalizeRunMeta(raw);
}

export function updateRun(runId, patchOrFn, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return null;
  const resolvedDir = resolveRunsDir(runsDir);
  const mp = metaPath(runId, resolvedDir);
  if (!fs.existsSync(mp)) return null;
  return withRunLock(runId, resolvedDir, () => {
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
  const ep = eventsPath(runId, runsDir);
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
  try {
    fs.appendFileSync(ep, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  } catch {
    // ignore transient append errors
    return null;
  }
}

export function countRunEvents(runId, { runsDir = getRunsDir() } = {}) {
  if (!isValidRunId(runId)) return 0;
  const ep = eventsPath(runId, runsDir);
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
  const ep = eventsPath(runId, runsDir);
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
    const raw = readJsonSafe(metaPath(entry.name, resolvedDir));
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
  for (const run of runs) {
    if (ACTIVE_STATUSES.has(run.status)) running += 1;
    else if (run.status === "done") done += 1;
    else if (STOPPED_STATUSES.has(run.status)) stopped += 1;
    else failed += 1;
  }
  return { running, done, stopped, failed, total: runs.length };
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
  const resolvedDir = resolveRunsDir(runsDir);
  const allRuns = listRuns({
    limit: 0,
    reconcileStale: true,
    runsDir: resolvedDir,
  });

  const filterConvId = isValidConversationId(conversationId)
    ? conversationId.trim()
    : "";
  const idFilter =
    Array.isArray(runIds) && runIds.length > 0
      ? new Set(runIds.filter((id) => isValidRunId(id)))
      : null;

  const hasOlderThan =
    olderThanMs !== null &&
    olderThanMs !== undefined &&
    Number.isFinite(Number(olderThanMs)) &&
    Number(olderThanMs) >= 0;
  const cutoffMs = hasOlderThan ? Date.now() - Number(olderThanMs) : null;

  const parsedKeep =
    keepLatest !== null && keepLatest !== undefined ? Number(keepLatest) : null;
  const keepCount =
    parsedKeep !== null && Number.isInteger(parsedKeep) && parsedKeep > 0
      ? parsedKeep
      : 0;

  let skippedActive = 0;
  const candidates = [];
  for (const run of allRuns) {
    if (idFilter && !idFilter.has(run.runId)) continue;
    if (!idFilter && filterConvId && run.conversationId !== filterConvId) continue;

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
  for (const run of toDelete) {
    try {
      fs.rmSync(runDir(run.runId, resolvedDir), { recursive: true, force: true });
      removedIds.push(run.runId);
    } catch {
      // ignore locked/vanished run folders
    }
  }

  return {
    ok: true,
    removed: removedIds.length,
    removedIds,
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
  const raw = readJsonSafe(metaPath(runId, resolvedDir));
  if (!raw) return { ok: false, reason: "Run not found" };
  const meta = normalizeRunMeta(raw);

  if (!ACTIVE_STATUSES.has(meta.status)) {
    return { ok: true, reason: `Run already ${meta.status}`, run: meta };
  }

  // Never fall back to meta.parentPid (caller/sidecar/test runner).
  const targetPid = meta.pid;
  if (!targetPid || !isPidAlive(targetPid)) {
    const updated = updateRun(
      runId,
      {
        status: "killed",
        finishedAt: meta.finishedAt || Date.now(),
        lastEvent: "Marked killed (process already exited)",
      },
      { runsDir: resolvedDir },
    );
    return { ok: true, reason: "Process already exited", run: updated };
  }

  try {
    terminatePidTree(targetPid);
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
    return { ok: true, reason: `Killed PID ${targetPid}`, run: updated };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function killRun(
  runId,
  { cascade = false, runsDir = getRunsDir() } = {},
) {
  if (!isValidRunId(runId)) return { ok: false, reason: "Invalid runId" };
  const resolvedDir = resolveRunsDir(runsDir);
  const rootMeta = readJsonSafe(metaPath(runId, resolvedDir));
  if (!rootMeta) return { ok: false, reason: "Run not found" };

  const killedIds = [];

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
      }
    }
  }

  const rootResult = killSingleRun(runId, resolvedDir);
  if (rootResult.ok) {
    killedIds.push(runId);
  }
  return {
    ...rootResult,
    killedIds,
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
  if (existing.noTimeout && existing.timeoutSec === null) {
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
