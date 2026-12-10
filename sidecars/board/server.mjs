import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  findProviderBin,
  getPluginRoot,
  getRunsDir,
  getSwarmRoot,
  realpathNativeSafe,
} from "../../lib/paths.mjs";
import {
  AGENT_OVERRIDE_FIELDS,
  answerRunQuestion,
  buildTreeMarkdown,
  clearFinishedRunsDetailed,
  countRunEvents,
  disableRunTimeout,
  ensureDirs,
  findActiveRunsUsingWorktree,
  isValidConversationId,
  isValidRunId,
  killRun,
  listRuns,
  listRunsTree,
  markWorktreeCleaned,
  readRun,
  readRunEvents,
  readRunHostContext,
  readSettings,
  updateSettings,
} from "../../lib/store.mjs";
import { discoverProviderModels, refreshAgyModelsAsync } from "../../lib/models.mjs";
import { getCachedGrokFlavor, getProviderMcpStatus, removeProviderMcp, resolveProviderMcpPaths,
  resolveProviderMcpTarget, syncProviderMcp } from "../../lib/host-mcp.mjs";
import { isSwarmError, listProviders, normalizeAgentId, normalizeCaller, PROVIDER_ORDER, SwarmError } from "../../lib/providers.mjs";
import { cleanupManagedWorktree } from "../../lib/worktree.mjs";
import {
  ackUpdateResult, applyUpdate, checkForUpdates, DEFAULT_CHECK_TTL_MS,
  getLocalUpdateSnapshot, isAutoCheckDisabled,
} from "../../lib/updater.mjs";
import {
  DEFAULT_TIMEOUT_SEC,
  followUpRun,
  getMaxDelegationDepth,
  getCachedProviderVersion,
  spawnRun,
  steerRun,
  testProvider,
} from "../../lib/runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = "127.0.0.1";
const UI_TOKEN = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "";
const MAX_BODY_BYTES = 64 * 1024;
const HARD_BODY_CAP_BYTES = 256 * 1024;

function readPackageVersion() {
  for (const rel of ["../../package.json", "../../plugin.json", "package.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, rel), "utf8"));
      if (typeof parsed?.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next metadata file
    }
  }
  return "2.6.0";
}

const PKG_VERSION = readPackageVersion();
const BOOT_ID = randomUUID();
const IS_LAUNCHER_MANAGED = process.env.EXTERNAL_SWARM_INTERNAL_WORKER === "1" && typeof process.send === "function";
const SHOULD_HOT_SWAP = IS_LAUNCHER_MANAGED && process.env.EXTERNAL_SWARM_UPDATE_NO_RESTART !== "1";

const FALLBACK_PRELOAD_JS = `(function() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token');
  const conversationId = params.get('conversationId') || '';
  let workspaceUris = [];
  const workspaceListeners = new Set();
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change' && data.payload && data.payload.cssVariables) {
      for (const [k, v] of Object.entries(data.payload.cssVariables)) {
        document.documentElement.style.setProperty(k, v);
      }
    } else if (data.type === 'workspace-change' && data.payload && Array.isArray(data.payload.workspaceUris)) {
      workspaceUris = [...data.payload.workspaceUris];
      for (const cb of [...workspaceListeners]) {
        try { cb([...workspaceUris]); } catch {}
      }
    }
  });
  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    if (token) headers.set('X-Sidecar-Token', token);
    return fetch(url, { ...options, headers });
  }
  window.sidecar = {
    conversationId,
    fetch: secureFetch,
    async getWorkspaceUris() { return [...workspaceUris]; },
    onWorkspaceChange(cb) {
      if (typeof cb !== 'function') return () => {};
      workspaceListeners.add(cb);
      return () => workspaceListeners.delete(cb);
    },
    ui: {
      toggleAuxPane() {},
      toggleConversation() {},
    },
  };
})();
`;

function loadHostPreloadJs() {
  const candidates = [];

  try {
    if (typeof import.meta.resolve === "function") {
      const resolvedUrl = import.meta.resolve("sidecar_sdk");
      if (resolvedUrl && resolvedUrl.startsWith("file:")) {
        const sdkDir = path.dirname(fileURLToPath(resolvedUrl));
        candidates.push(path.join(sdkDir, "preload.js"));
        candidates.push(path.join(sdkDir, "..", "preload.js"));
      }
    }
  } catch {
    // Standalone launch outside Antigravity register_loader.js
  }

  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== path.dirname(d); d = path.dirname(d)) {
      if (path.basename(d) === "sidecar_data") {
        candidates.push(
          path.join(path.dirname(d), "lib", "node_modules", "sidecar_sdk", "preload.js"),
        );
        break;
      }
    }
  }

  candidates.push(
    path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js"),
  );

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, "utf8");
      }
    } catch {
      // Try next candidate
    }
  }

  return FALLBACK_PRELOAD_JS;
}

const PRELOAD_JS = loadHostPreloadJs();

const STATIC_ASSETS = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/graph.js", { file: "graph.js", type: "application/javascript; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }],
  ["/icons.js", { file: "icons.js", type: "application/javascript; charset=utf-8" }],
  ["/logo.png", { file: "../../assets/logo.png", type: "image/png", binary: true }],
  ["/favicon.ico", { file: "../../assets/logo.png", type: "image/png", binary: true }],
]);

const UI_WATCH_FILES = ["index.html", "styles.css", "graph.js", "app.js", "icons.js"];

function computeUiAssetVersion() {
  const parts = [PKG_VERSION, BOOT_ID];
  for (const file of UI_WATCH_FILES) {
    try {
      const st = fs.statSync(path.join(__dirname, file));
      parts.push(`${file}:${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {
      parts.push(`${file}:0:0`);
    }
  }
  return parts.join("|");
}

let uiAssetVersion = computeUiAssetVersion();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const ALLOWED_WEBVIEW_ORIGIN_RE = /^(?:sidecar|vscode-webview|antigravity):\/\//i;

function isAllowedLoopbackHost(rawHost) {
  if (typeof rawHost !== "string") return false;
  const trimmed = rawHost.trim();
  const match = LOOPBACK_HOST_RE.exec(trimmed);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function isAllowedOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string") return false;
  const trimmed = rawOrigin.trim();
  if (!trimmed) return false;
  if (trimmed === "null") return true;
  if (ALLOWED_WEBVIEW_ORIGIN_RE.test(trimmed)) return true;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function validateToken(req, url) {
  if (!UI_TOKEN) return true;
  const provided = req.headers["x-sidecar-token"] || url.searchParams.get("token");
  return provided === UI_TOKEN;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let overflow = false;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        overflow = true;
        chunks.length = 0;
        if (totalBytes > HARD_BODY_CAP_BYTES) {
          settled = true;
          reject(new HttpError(413, "Request body too large"));
          req.destroy();
        }
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (overflow) {
        reject(new HttpError(413, "Request body too large"));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJsonBody(req, { required = false } = {}) {
  const raw = await readRequestBody(req);
  if (!raw || !raw.trim()) {
    if (required) {
      throw new HttpError(400, "JSON body is required");
    }
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return parsed;
}

function decodeRunIdParam(rawParam) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawParam);
  } catch {
    throw new HttpError(400, "Invalid runId");
  }
  if (!isValidRunId(decoded)) {
    throw new HttpError(400, "Invalid runId");
  }
  return decoded;
}

function findTreeNode(nodes, targetRunId) {
  for (const node of nodes || []) {
    if (node.runId === targetRunId) return node;
    const found = findTreeNode(node.children, targetRunId);
    if (found) return found;
  }
  return null;
}

function parseOptionalConversationId(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new HttpError(400, "Invalid conversationId");
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (!isValidConversationId(trimmed)) {
    throw new HttpError(400, "Invalid conversationId");
  }
  return trimmed;
}

function parseOptionalNonNegativeNumber(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean" || (typeof raw !== "number" && typeof raw !== "string")) {
    throw new HttpError(400, `Invalid ${fieldName} (expected non-negative number)`);
  }
  if (typeof raw === "string" && raw.trim() === "") {
    throw new HttpError(400, `Invalid ${fieldName} (expected non-negative number)`);
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new HttpError(400, `Invalid ${fieldName} (must be a finite number >= 0)`);
  }
  return parsed;
}

function parseOptionalNonNegativeInt(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean" || (typeof raw !== "number" && typeof raw !== "string")) {
    throw new HttpError(400, `Invalid ${fieldName} (expected non-negative integer)`);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new HttpError(400, `Invalid ${fieldName} (expected non-negative integer)`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new HttpError(400, `Invalid ${fieldName} (expected non-negative integer)`);
    }
    return parsed;
  }
  if (!Number.isSafeInteger(raw) || raw < 0) {
    throw new HttpError(400, `Invalid ${fieldName} (expected non-negative integer)`);
  }
  return raw;
}

function buildRunsPayload(limit = 200, { conversationId = "" } = {}) {
  const runsDir = getRunsDir();
  const swarmRoot = getSwarmRoot();
  const settings = readSettings({ swarmRoot, runsDir });
  const validConvId = isValidConversationId(conversationId)
    ? conversationId.trim()
    : "";
  const data = listRunsTree({
    limit,
    reconcileStale: true,
    runsDir,
    conversationId: validConvId,
  });
  let otherRunsCount = 0;
  if (validConvId) {
    const allCount = listRuns({
      limit: 0,
      reconcileStale: false,
      runsDir,
    }).length;
    otherRunsCount = Math.max(0, allCount - data.summary.total);
  }
  const { updateAvailable, latestVersion, status, canAutoUpdate } = getUpdateSnapshot();
  return {
    runs: data.runs,
    roots: data.roots,
    tree: data.tree,
    summary: data.summary,
    settings,
    conversationId: validConvId || null,
    otherRunsCount,
    runsDir,
    update: { updateAvailable, latestVersion, status, canAutoUpdate },
    updatedAt: Date.now(),
  };
}

function settingsSignature(settings) {
  if (!settings) return "";
  const { enabledAgents, enabledAgentsSource, agentOverrides, ...rest } = settings;
  const providers = PROVIDER_ORDER.map((id) => [
    id, enabledAgents?.[id], enabledAgentsSource?.[id],
    ...AGENT_OVERRIDE_FIELDS.map((field) => agentOverrides?.[id]?.[field]),
  ]);
  const { enabledAgents: persistedEnabled, agentOverrides: persistedOverrides, ...persisted } = rest.persisted ?? {};
  return createHash("sha256").update(JSON.stringify([
    { ...rest, persisted }, providers,
    PROVIDER_ORDER.map((id) => persistedEnabled?.[id]),
    PROVIDER_ORDER.map((id) => AGENT_OVERRIDE_FIELDS.map((field) => persistedOverrides?.[id]?.[field])),
  ])).digest("hex");
}

function runsSignature(payload) {
  const settingsSig = settingsSignature(payload.settings);
  const runsSig = payload.runs
    .map((r) => {
      const childLen = Array.isArray(r.childRunIds) ? r.childRunIds.length : 0;
      const changedLen = Array.isArray(r.changedFiles) ? r.changedFiles.length : 0;
      const wtSig = r.worktree
        ? `${r.worktree.branch || ""}:${r.worktree.cleaned ? 1 : 0}`
        : "";
      const qSig = `${r.needsInput ? 1 : 0}:${r.pendingQuestion?.id || ""}:${r.pendingQuestion?.answeredAt || ""}`;
      const steerLen = Array.isArray(r.steerQueue) ? r.steerQueue.length : 0;
      const steerDelivered = Array.isArray(r.steerQueue)
        ? r.steerQueue.filter((s) => s.status === "delivered").length
        : 0;
      const steerSig = `${r.steerChannel?.protocol || ""}:${steerLen}:${steerDelivered}`;
      const tierSig = `${r.effort || ""}:${r.resolvedServiceTier || r.serviceTier || ""}`;
      const contextSig = `${r.hostContext?.injected ? 1 : 0}:${r.hostContext?.itemCount || 0}`;
      return `${r.runId}:${r.status}:${r.updatedAt}:${r.eventCount}:${r.toolCount}:${r.parentRunId || ""}:${childLen}:${r.noTimeout ? 1 : 0}:${r.timeoutSec ?? ""}:${r.timeoutSource || ""}:${tierSig}:${qSig}:${steerSig}:${wtSig}:${changedLen}:${contextSig}:${r.lastEvent || ""}`;
    })
    .join("|");
  const { updateAvailable, latestVersion, status, canAutoUpdate } = payload.update;
  return `${settingsSig}#${runsSig}#${JSON.stringify([updateAvailable, latestVersion, status, canAutoUpdate])}`;
}

function sendApiError(res, err) {
  if (isSwarmError(err)) return sendJson(res, err.status, err.toJSON());
  sendJson(res, err instanceof HttpError ? err.status : 400, {
    ok: false, error: err instanceof Error ? err.message : String(err),
  });
}

const CAPABILITIES_CACHE_TTL_MS = 10_000;
let capabilitiesCache = null;

function invalidateCapabilities() {
  capabilitiesCache = null;
}

function buildCapabilities({ refresh = false } = {}) {
  const runsDir = getRunsDir();
  const settings = readSettings({ swarmRoot: getSwarmRoot(), runsDir });
  const settingsSig = settingsSignature(settings);
  const { updateResult, ...update } = getUpdateSnapshot();
  const updateKey = JSON.stringify([update, updateResult]);
  if (!refresh && capabilitiesCache?.settingsSig === settingsSig &&
      capabilitiesCache.uiVersion === uiAssetVersion && capabilitiesCache.updateKey === updateKey &&
      Date.now() < capabilitiesCache.expiresAt) {
    return capabilitiesCache.payload;
  }

  const opts = { env: process.env, platform: process.platform, homeDir: os.homedir(), overrides: settings.agentOverrides };
  const agy = findProviderBin("agy", opts);
  const agyBin = agy.available ? agy.bin : null;
  const discovered = discoverProviderModels({ ...opts, agyBin });
  if (refresh && agyBin) {
    void refreshAgyModelsAsync({ bin: agyBin, env: process.env, timeoutMs: 5000, force: true })
      .then((result) => { if (result.ok) invalidateCapabilities(); })
      .catch(() => {});
  }
  const legacyBins = {};
  const agents = listProviders().map(({
    id, aliases, label, shortLabel, experimental, readonlyEnforcement,
    efforts, modes, capabilities, installHint, loginHint, brand,
  }) => {
    const { available, bin, source: binSource, rawSource } = id === "agy" ? agy : findProviderBin(id, opts);
    const { registered, stale, path: configPath, reason } = getProviderMcpStatus(id, opts);
    if (id === "claude" || id === "codex") {
      legacyBins[id] = { available, bin, source: rawSource ?? binSource };
    }
    return {
      id, aliases, label, shortLabel, experimental, readonlyEnforcement,
      enabled: settings.enabledAgents[id], enabledSource: settings.enabledAgentsSource[id],
      available, bin, binSource, models: discovered[id], defaultModel: discovered.defaults[id],
      defaultModelSource: settings.agentOverrides[id]?.defaultModel ? "override" : discovered.defaults[id] ? "cli" : null,
      defaultEffort: settings.agentOverrides[id]?.defaultEffort ?? null,
      defaultServiceTier: settings.agentOverrides[id]?.defaultServiceTier ?? null,
      modelMeta: discovered.modelMeta[id], resolvedHomeDir: discovered.resolvedHomeDirs[id] ?? null,
      profiles: id === "dsh" ? discovered.dshProfiles : [],
      version: available ? getCachedProviderVersion(id, bin) : null,
      ...(id === "grok" ? { flavor: available ? getCachedGrokFlavor(bin, opts) : null } : {}),
      efforts, modes, capabilities, installHint, loginHint, brand,
      override: settings.agentOverrides[id] ? { ...settings.agentOverrides[id] } : {},
      mcp: { registered, stale, path: configPath, ...(reason ? { reason } : {}) },
    };
  });

  const payload = {
    platform: process.platform, defaultCwd: process.cwd(), runsDir, version: PKG_VERSION,
    bootId: BOOT_ID, update, updateResult,
    uiVersion: uiAssetVersion, ...legacyBins, agents,
    maxDelegationDepth: getMaxDelegationDepth(process.env),
    defaultTimeoutSec: settings.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC,
    autoTimeoutEnabled: settings.autoTimeoutEnabled, settings,
    hostContextEnabled: settings.hostContextEnabled,
    hostContextSource: settings.hostContextSource,
    hostContextSources: settings.hostContextSources,
    models: {
      claude: discovered.claude, codex: discovered.codex,
      defaults: { claude: discovered.defaults.claude, codex: discovered.defaults.codex },
    },
    modes: ["readonly", "write", "review"],
    efforts: ["low", "medium", "high", "xhigh"],
    serviceTiers: ["fast", "priority", "flex", "default"],
  };
  capabilitiesCache = { payload, settingsSig, updateKey, uiVersion: uiAssetVersion, expiresAt: Date.now() + CAPABILITIES_CACHE_TTL_MS };
  return payload;
}

const mcpFileLocks = new Map();
function mcpFileLockKey(file) {
  const target = path.join(realpathNativeSafe(path.dirname(file)), path.basename(file));
  return process.platform === "win32" ? target.toLowerCase() : target;
}

async function withMcpFileLock(key, fn) {
  const before = mcpFileLocks.get(key) ?? Promise.resolve();
  const pending = before.catch(() => {}).then(fn);
  mcpFileLocks.set(key, pending);
  try { return await pending; } finally {
    if (mcpFileLocks.get(key) === pending) mcpFileLocks.delete(key);
  }
}

function withMcpFileLocks(files, fn) {
  const targets = [...new Set(files.map(mcpFileLockKey))].sort();
  return targets.reduceRight((next, file) => () => withMcpFileLock(file, next), fn)();
}

function decodeProviderId(raw) {
  let value;
  try { value = decodeURIComponent(raw); } catch { /* Treat malformed URL escapes as unknown. */ }
  const id = normalizeAgentId(value);
  if (!id) throw new SwarmError("UNKNOWN_AGENT", `Unknown agent "${value ?? raw}".`);
  return id;
}

// ---------------------------------------------------------------------------
// SSE live broadcast with recursive fs.watch + signature fallback
// ---------------------------------------------------------------------------
const sseClients = new Map();
const MAX_SSE_CLIENTS = (() => {
  const parsed = Number.parseInt(process.env.EXTERNAL_SWARM_MAX_SSE_CLIENTS || "4", 10);
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 32) : 4;
})();
let fsWatcher = null;
let settingsWatcher = null;
let uiWatcher = null;
let uiWatchTimer = null;
let broadcastTimer = null;
let changeEpoch = 0;
let updateStartupTimer = null;
let updateIntervalTimer = null;
let lastManualUpdateCheck = -Infinity;
let manualCheckInFlight = false;
let updateSnapshot = null;
let isDraining = false;
let isShuttingDown = false;
let updateQueued = false;
let updateApplying = false;
const ownedActiveRuns = new Set();

function updaterOptions() {
  return {
    pluginRoot: getPluginRoot(), swarmRoot: getSwarmRoot(), env: process.env,
    runningVersion: PKG_VERSION, bootIdOld: BOOT_ID,
    activeRunCount: ownedActiveRuns.size, hotSwapSupported: SHOULD_HOT_SWAP,
  };
}

function getUpdateSnapshot() {
  const local = getLocalUpdateSnapshot(updaterOptions());
  if (!updateSnapshot || local.status === "restart_pending" || !local.enabled) return local;
  const { activeRunCount, diskVersion, hotSwapSupported, updateResult } = local;
  return {
    ...updateSnapshot, activeRunCount, diskVersion, hotSwapSupported, updateResult,
    canAutoUpdate: updateSnapshot.canAutoUpdate && local.canAutoUpdate,
    blockedReason: updateSnapshot.blockedReason || local.blockedReason,
  };
}

function publishUpdateState() {
  invalidateCapabilities();
  changeEpoch++;
  broadcastSnapshot({ force: true });
}

async function refreshUpdate(force, { background = false } = {}) {
  // A background check that started first must not overwrite a manual result.
  if (background && manualCheckInFlight) return;
  const manualAtStart = lastManualUpdateCheck;
  const checked = await checkForUpdates({ ...updaterOptions(), force });
  if (!isDraining && !isShuttingDown && (!background || manualAtStart === lastManualUpdateCheck)) {
    // Run-count suppression is local and must clear as soon as a run settles.
    updateSnapshot = checked.blockedReason === "ACTIVE_RUNS"
      ? { ...checked, blockedReason: null, canAutoUpdate: checked.status !== "error" } : checked;
    publishUpdateState();
  }
}

function requestHotSwap() {
  setTimeout(() => {
    if (process.connected && !isDraining && !isShuttingDown) {
      process.send({ type: "hot-reload" }, () => {});
    }
  }, 50).unref();
}

async function installUpdate(res) {
  if (updateApplying) throw new SwarmError("UPDATE_IN_PROGRESS", "An update is already in progress.", { status: 409 });
  updateApplying = true;
  try {
    const result = await applyUpdate({
      ...updaterOptions(), beforeWrite: pauseUiWatcher, onWriteFailed: resumeUiWatcher,
    });
    updateSnapshot = null;
    if (!SHOULD_HOT_SWAP) resumeUiWatcher();
    publishUpdateState();
    if (SHOULD_HOT_SWAP) {
      if (res && !res.destroyed) {
        const reload = () => {
          res.off("finish", reload);
          res.off("close", reload);
          requestHotSwap();
        };
        res.once("finish", reload);
        res.once("close", reload);
      } else requestHotSwap();
    }
    return {
      ok: true, previousVersion: result.previousVersion, newVersion: result.newVersion,
      installMode: result.installMode, skillsSynced: result.skillsSynced, skillsSkipped: result.skillsSkipped,
      hostReloadRecommended: result.hostReloadRecommended, hotSwapping: SHOULD_HOT_SWAP,
      restarting: SHOULD_HOT_SWAP, restartRequired: !SHOULD_HOT_SWAP, bootId: BOOT_ID,
    };
  } catch (err) {
    resumeUiWatcher();
    throw err;
  } finally {
    updateApplying = false;
  }
}

function releaseOwnedRun(ticket) {
  ownedActiveRuns.delete(ticket);
  if (isShuttingDown) return;
  if (isDraining) {
    if (!ownedActiveRuns.size) process.exit(0);
    return;
  }
  if (updateQueued && !ownedActiveRuns.size) {
    updateQueued = false;
    void installUpdate().catch(() => publishUpdateState());
  }
  publishUpdateState();
}

async function startOwnedRun(start, label) {
  if (isDraining || isShuttingDown || (!IS_LAUNCHER_MANAGED && updateApplying)) {
    throw new SwarmError("UPDATE_IN_PROGRESS", "Worker is not accepting new runs.", { status: 409 });
  }
  const ticket = Symbol(label);
  ownedActiveRuns.add(ticket);
  try {
    const spawned = await start();
    void spawned.promise.catch((err) => console.error("[sidecar] " + label + " error:", err))
      .finally(() => releaseOwnedRun(ticket));
    return spawned;
  } catch (err) {
    releaseOwnedRun(ticket);
    throw err;
  }
}

async function handleUpdateApi(req, res, url, method) {
  if (!validateToken(req, url)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  const origin = req.headers.origin;
  const route = url.pathname;
  const applying = method === "POST" && route === "/api/update/apply";
  if (applying && String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
  }
  if ((applying && typeof origin === "string" && origin.trim() === "null") ||
      ((applying || origin !== undefined) && !isAllowedOrigin(origin))) {
    return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
  }
  try {
    if (method === "GET" && route === "/api/update") {
      return sendJson(res, 200, { ok: true, ...getUpdateSnapshot() });
    }
    if (method === "POST" && route === "/api/update/check") {
      const body = await readJsonBody(req);
      const now = Date.now();
      const throttled = now - lastManualUpdateCheck < 10_000;
      if (!throttled) {
        lastManualUpdateCheck = now;
        manualCheckInFlight = true;
        try { await refreshUpdate(body.force !== false); }
        finally { manualCheckInFlight = false; }
      }
      return sendJson(res, 200, { ok: true, throttled, ...getUpdateSnapshot() });
    }
    if (applying) {
      const { queueIfBusy } = await readJsonBody(req);
      if (queueIfBusy !== undefined && typeof queueIfBusy !== "boolean") throw new HttpError(400, "queueIfBusy must be a boolean.");
      const activeRunCount = ownedActiveRuns.size;
      if (activeRunCount) {
        if (queueIfBusy === true) {
          updateQueued = true;
          return sendJson(res, 202, { ok: true, queued: true, activeRunCount });
        }
        if (!IS_LAUNCHER_MANAGED) {
          return sendJson(res, 409, { ok: false, code: "ACTIVE_RUNS", error: "Wait for active runs before updating.", activeRunCount });
        }
      }
      return sendJson(res, 200, await installUpdate(res));
    }
    if (method === "POST" && route === "/api/update/ack") {
      ackUpdateResult({ swarmRoot: getSwarmRoot() });
      publishUpdateState();
      return sendJson(res, 200, { ok: true, acknowledged: true });
    }
    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    return sendApiError(res, err);
  }
}

function writeSseEvent(res, eventName, dataObj) {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function broadcastSnapshot({ force = false } = {}) {
  if (sseClients.size === 0) return;
  const cacheByConv = new Map();
  for (const [client, clientState] of [...sseClients.entries()]) {
    const convId = clientState?.conversationId || "";
    let entry = cacheByConv.get(convId);
    if (!entry) {
      const payload = buildRunsPayload(200, { conversationId: convId });
      const sig = `${changeEpoch}#${convId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      entry = { payload, sig };
      cacheByConv.set(convId, entry);
    }
    if (!force && entry.sig === clientState?.sig) continue;
    const ok = writeSseEvent(client, "runs", {
      ...entry.payload,
      sig: entry.sig,
      epoch: changeEpoch,
    });
    if (ok) {
      sseClients.set(client, { sig: entry.sig, conversationId: convId });
    } else {
      sseClients.delete(client);
      try {
        client.end();
      } catch {
        // ignore
      }
    }
  }
}

function scheduleBroadcast(bumpEpoch = false) {
  if (bumpEpoch) changeEpoch += 1;
  if (sseClients.size === 0) return;
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcastSnapshot({ force: bumpEpoch });
  }, 120);
  broadcastTimer.unref();
}

function isTransientWatchArtifact(filename) {
  if (!filename) return false;
  const norm = String(filename).replace(/\\/g, "/").trim();
  if (!norm || norm === "." || norm === "./") return true;
  const base = norm.split("/").pop() || "";
  return (
    !base ||
    base === ".DS_Store" ||
    base.endsWith(".lock") ||
    base.includes(".tmp")
  );
}

function shouldBumpRunsEpoch(watchRunsDir, filename) {
  if (filename) {
    const norm = String(filename).replace(/\\/g, "/").trim();
    if (isTransientWatchArtifact(norm) || norm === path.basename(watchRunsDir)) {
      return false;
    }
  }
  // If runsDir is empty (e.g. delayed macOS FSEvents mkdir notification),
  // no run events.jsonl could have changed; deletions already alter runsSignature.
  try {
    const entries = fs.readdirSync(watchRunsDir);
    if (entries.length === 0) return false;
  } catch {
    return false;
  }
  return true;
}

function startRunsWatcher() {
  ensureDirs();
  const runsDir = getRunsDir();
  const swarmRoot = getSwarmRoot();
  try {
    const watchRunsDir = realpathNativeSafe(runsDir) || runsDir;
    fsWatcher = fs.watch(watchRunsDir, { recursive: true }, (_ev, filename) => {
      scheduleBroadcast(shouldBumpRunsEpoch(watchRunsDir, filename));
    });
    fsWatcher.on("error", () => {
      // Periodic timer below keeps clients synchronized if fs.watch errors.
    });
  } catch {
    fsWatcher = null;
  }
  try {
    const watchSwarmRoot = realpathNativeSafe(swarmRoot) || swarmRoot;
    settingsWatcher = fs.watch(watchSwarmRoot, { recursive: false }, (_ev, filename) => {
      const name = filename ? String(filename) : "";
      if (name === "settings.json" || name === "update-result.json") {
        invalidateCapabilities();
        scheduleBroadcast(true);
      } else if (!name) {
        invalidateCapabilities();
        if (fs.existsSync(path.join(watchSwarmRoot, "settings.json"))) scheduleBroadcast(false);
      }
    });
    settingsWatcher.on("error", () => {
      // Ignore watcher errors; polling keeps settings synchronized.
    });
  } catch {
    settingsWatcher = null;
  }
  resumeUiWatcher();
}

function pauseUiWatcher() {
  clearTimeout(uiWatchTimer);
  uiWatchTimer = null;
  uiWatcher?.close();
  uiWatcher = null;
}

function resumeUiWatcher() {
  if (isDraining || isShuttingDown || uiWatcher) return;
  uiAssetVersion = computeUiAssetVersion();
  try {
    const uiSet = new Set(UI_WATCH_FILES);
    const watchUiDir = realpathNativeSafe(__dirname) || __dirname;
    uiWatcher = fs.watch(watchUiDir, { recursive: false }, (_ev, filename) => {
      const name = filename ? String(filename) : "";
      if (name && !uiSet.has(name)) return;
      if (uiWatchTimer) clearTimeout(uiWatchTimer);
      uiWatchTimer = setTimeout(() => {
        uiWatchTimer = null;
        const nextVer = computeUiAssetVersion();
        if (nextVer !== uiAssetVersion) {
          uiAssetVersion = nextVer;
          scheduleBroadcast(true);
        }
      }, 100);
      uiWatchTimer.unref();
    });
    uiWatcher.on("error", () => {
      // Ignore UI watcher errors on unsupported filesystems.
    });
  } catch {
    uiWatcher = null;
  }
}

const pollFallbackTimer = setInterval(() => {
  if (sseClients.size === 0) return;
  broadcastSnapshot({ force: false });
}, 1500);
pollFallbackTimer.unref();

const keepaliveTimer = setInterval(() => {
  for (const client of [...sseClients.keys()]) {
    try {
      client.write(": keepalive\n\n");
    } catch {
      sseClients.delete(client);
    }
  }
}, 20000);
keepaliveTimer.unref();

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const rawHostHeader = req.headers.host;
  if (rawHostHeader !== undefined && !isAllowedLoopbackHost(rawHostHeader)) {
    sendJson(res, 403, { ok: false, error: "Forbidden host" });
    return;
  }
  const host = rawHostHeader || `${BIND_HOST}`;
  let url;
  try {
    url = new URL(req.url || "/", `http://${host}`);
  } catch {
    sendJson(res, 400, { ok: false, error: "Bad request URL" });
    return;
  }

  const pathname = url.pathname;
  const method = (req.method || "GET").toUpperCase();

  if (pathname === "/api/update" || pathname.startsWith("/api/update/")) {
    await handleUpdateApi(req, res, url, method);
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    const rawOriginHeader = req.headers.origin;
    if (rawOriginHeader !== undefined && !isAllowedOrigin(rawOriginHeader)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    if (!validateToken(req, url)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
  }

  // Host preload.js endpoint
  if (method === "GET" && pathname === "/preload.js") {
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(PRELOAD_JS);
    return;
  }

  // Static frontend assets
  if (method === "GET" && STATIC_ASSETS.has(pathname)) {
    const { file, type, binary } = STATIC_ASSETS.get(pathname);
    try {
      const assetPath = path.resolve(__dirname, file);
      const content = binary === true ? fs.readFileSync(assetPath) : fs.readFileSync(assetPath, "utf8");
      res.writeHead(200, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(content);
    } catch (err) {
      if (err?.code === "ENOENT") sendJson(res, 404, { ok: false, error: "Asset not found" });
      else sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "Failed to read asset" });
    }
    return;
  }

  // Compatibility stub for preload.js eager conversation metadata lookup
  if (method === "POST" && pathname === "/_sidecar/get-conversation-metadata") {
    try {
      await readRequestBody(req);
    } catch {
      // ignore
    }
    sendJson(res, 200, {});
    return;
  }

  // GET /api/capabilities
  if (method === "GET" && pathname === "/api/capabilities") {
    const refresh = ["1", "true"].includes(url.searchParams.get("refresh"));
    sendJson(res, 200, buildCapabilities({ refresh }));
    return;
  }

  if (method === "POST" && pathname === "/api/providers/sync-all-mcp") {
    try {
      const { includeAgy = false, dryRun = false } = await readJsonBody(req);
      if (typeof includeAgy !== "boolean" || typeof dryRun !== "boolean") {
        throw new HttpError(400, "includeAgy and dryRun must be booleans.");
      }
      const settings = readSettings({ swarmRoot: getSwarmRoot(), runsDir: getRunsDir() });
      const opts = { env: process.env, platform: process.platform, homeDir: os.homedir(), overrides: settings.agentOverrides };
      const results = [];
      for (const id of PROVIDER_ORDER) {
        const reason = !settings.enabledAgents[id] ? "disabled"
          : !findProviderBin(id, opts).available ? "not_installed"
          : id === "agy" && !includeAgy ? "requires_confirm" : null;
        if (reason) {
          results.push({ id, ok: true, changed: false, skipped: true, reason });
          continue;
        }
        const target = resolveProviderMcpTarget(id, { ...opts, allowProbe: true });
        const result = await withMcpFileLocks([target.path],
          () => syncProviderMcp(id, { ...opts, flavor: target.flavor, dryRun, confirm: id === "agy" && includeAgy }));
        const { ok, changed, path: configPath, backupPath, error } = result;
        results.push({
          id, ok: Boolean(ok), changed: Boolean(changed),
          ...(configPath ? { path: configPath } : {}), ...(backupPath ? { backupPath } : {}), ...(error ? { error } : {}),
        });
      }
      const syncedCount = results.filter((r) => !r.skipped && r.ok).length;
      const skippedCount = results.filter((r) => r.skipped).length;
      const failedCount = results.length - syncedCount - skippedCount;
      if (!dryRun && results.some((r) => !r.skipped && r.changed)) {
        invalidateCapabilities();
        changeEpoch += 1;
        broadcastSnapshot({ force: true });
      }
      sendJson(res, 200, { ok: failedCount === 0, syncedCount, skippedCount, failedCount, results });
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  const providerTestMatch = pathname.match(/^\/api\/providers\/([^/]+)\/test$/);
  if (method === "POST" && providerTestMatch) {
    try {
      const agent = decodeProviderId(providerTestMatch[1]);
      const { mode = "version" } = await readJsonBody(req);
      if (mode !== "version" && mode !== "live") {
        throw new HttpError(400, 'mode must be "version" or "live".');
      }
      const result = await testProvider(agent, { mode, env: process.env, runsDir: getRunsDir(), swarmRoot: getSwarmRoot() });
      if (mode === "version" && (result.version || result.flavor)) invalidateCapabilities();
      sendJson(res, 200, result);
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  const providerMcpMatch = pathname.match(/^\/api\/providers\/([^/]+)\/(mcp-status|sync-mcp|unsync-mcp)$/);
  if (providerMcpMatch && ((method === "GET" && providerMcpMatch[2] === "mcp-status") ||
      (method === "POST" && providerMcpMatch[2] !== "mcp-status"))) {
    try {
      const agent = decodeProviderId(providerMcpMatch[1]);
      const { dryRun = false, confirm = false } = method === "POST" ? await readJsonBody(req) : {};
      if (typeof dryRun !== "boolean" || typeof confirm !== "boolean") {
        throw new HttpError(400, "dryRun and confirm must be booleans.");
      }
      const { agentOverrides: overrides } = readSettings({ swarmRoot: getSwarmRoot(), runsDir: getRunsDir() });
      const opts = { env: process.env, platform: process.platform, homeDir: os.homedir(), overrides };
      if (method === "GET") {
        sendJson(res, 200, { ok: true, agent, ...getProviderMcpStatus(agent, opts) });
      } else {
        const unsync = providerMcpMatch[2] === "unsync-mcp";
        const target = resolveProviderMcpTarget(agent, { ...opts, allowProbe: true });
        const files = unsync ? resolveProviderMcpPaths(agent, opts) : [target.path];
        const updateMcp = unsync ? removeProviderMcp : syncProviderMcp;
        const result = await withMcpFileLocks(files, () => updateMcp(agent, { ...opts, flavor: target.flavor, dryRun, confirm }));
        if (result.ok && !dryRun) {
          invalidateCapabilities();
          changeEpoch += 1;
          broadcastSnapshot({ force: true });
        }
        sendJson(res, result.ok ? 200 : 409, { agent, ...result });
      }
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  // GET /api/settings
  if (method === "GET" && pathname === "/api/settings") {
    const settings = readSettings({ swarmRoot: getSwarmRoot(), runsDir: getRunsDir() });
    sendJson(res, 200, { ok: true, settings });
    return;
  }

  // POST /api/settings
  if (method === "POST" && pathname === "/api/settings") {
    try {
      const body = await readJsonBody(req, { required: true });
      const { clientSeq } = body;
      if (clientSeq !== undefined && typeof clientSeq !== "string" && !Number.isFinite(clientSeq)) {
        throw new HttpError(400, "Invalid clientSeq (expected a finite number or string)");
      }
      const contentType = req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      const origin = req.headers.origin?.trim();
      const canModifyOverrides = contentType === "application/json" && Boolean(origin && origin !== "null" && isAllowedOrigin(origin));
      const protectedField = ["agentOverrides", "hostContextEnabled", "hostContextSources"].find((key) => body[key] !== undefined);
      if (protectedField && !canModifyOverrides) {
        if (contentType !== "application/json") throw new HttpError(415, protectedField + " requires application/json");
        throw new HttpError(403, protectedField + " requires an allowed, non-null Origin");
      }
      if (
        body.autoTimeoutEnabled !== undefined &&
        typeof body.autoTimeoutEnabled !== "boolean"
      ) {
        throw new HttpError(400, "Invalid autoTimeoutEnabled (expected boolean)");
      }
      if (body.reset !== undefined && typeof body.reset !== "boolean") {
        throw new HttpError(400, "Invalid reset (expected boolean)");
      }
      for (const boolKey of [
        "defaultFullAccess",
        "claudeChromeEnabled",
        "enableOfficialPlugins",
        "autoArchiveSessions",
        "hostContextEnabled",
      ]) {
        if (body[boolKey] !== undefined && typeof body[boolKey] !== "boolean") {
          throw new HttpError(400, `Invalid ${boolKey} (expected boolean)`);
        }
      }
      if (body.defaultTimeoutSec !== undefined) {
        if (
          body.defaultTimeoutSec === null ||
          body.defaultTimeoutSec === "" ||
          typeof body.defaultTimeoutSec === "boolean"
        ) {
          throw new HttpError(400, "Invalid defaultTimeoutSec");
        }
        const parsed = Number(body.defaultTimeoutSec);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new HttpError(400, "Invalid defaultTimeoutSec (must be > 0)");
        }
      }
      const settings = updateSettings(
        {
          autoTimeoutEnabled: body.autoTimeoutEnabled,
          defaultTimeoutSec: body.defaultTimeoutSec,
          claudeContextWindow: body.claudeContextWindow,
          codexContextWindow: body.codexContextWindow,
          codexAutoCompactTokens: body.codexAutoCompactTokens,
          defaultFullAccess: body.defaultFullAccess,
          claudeChromeEnabled: body.claudeChromeEnabled,
          enableOfficialPlugins: body.enableOfficialPlugins,
          autoArchiveSessions: body.autoArchiveSessions,
          enabledAgents: body.enabledAgents,
          agentOverrides: body.agentOverrides,
          hostContextEnabled: body.hostContextEnabled,
          hostContextSources: body.hostContextSources,
          reset: body.reset === true,
        },
        { swarmRoot: getSwarmRoot(), runsDir: getRunsDir(), allowOverrides: canModifyOverrides },
      );
      invalidateCapabilities();
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      sendJson(res, 200, { ok: true, settings, ...(clientSeq !== undefined ? { clientSeq } : {}) });
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  // GET /api/runs
  if (method === "GET" && pathname === "/api/runs") {
    let conversationId = "";
    try {
      conversationId = parseOptionalConversationId(url.searchParams.get("conversationId"));
    } catch (err) {
      sendJson(res, err instanceof HttpError ? err.status : 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid conversationId",
      });
      return;
    }
    const rawLimit = url.searchParams.get("limit");
    let limit = 200;
    if (rawLimit !== null && rawLimit !== "") {
      const parsed = Number.parseInt(rawLimit, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        limit = Math.min(parsed, 1000);
      }
    }
    const payload = buildRunsPayload(limit, { conversationId });
    const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
    const clientSig = url.searchParams.get("sig");
    if (clientSig && clientSig === sig) {
      sendJson(res, 200, { unchanged: true, sig, uiVersion: uiAssetVersion, updatedAt: payload.updatedAt });
      return;
    }
    sendJson(res, 200, { ...payload, sig, uiVersion: uiAssetVersion });
    return;
  }

  // GET /api/events (SSE)
  if (method === "GET" && pathname === "/api/events") {
    let conversationId = "";
    try {
      conversationId = parseOptionalConversationId(url.searchParams.get("conversationId"));
    } catch (err) {
      sendJson(res, err instanceof HttpError ? err.status : 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid conversationId",
      });
      return;
    }

    // Cap concurrent SSE streams below Chromium's 6-connection HTTP/1.1 per-origin limit
    // so stale or excessive streams can never starve document/API requests.
    while (sseClients.size >= MAX_SSE_CLIENTS) {
      const oldest = sseClients.keys().next().value;
      if (!oldest) break;
      sseClients.delete(oldest);
      try {
        oldest.end();
      } catch {
        // ignore
      }
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 2000\n\n");
    const initial = buildRunsPayload(200, { conversationId });
    const initialSig = `${changeEpoch}#${conversationId}#${runsSignature(initial)}#${initial.otherRunsCount ?? 0}`;
    sseClients.set(res, { sig: initialSig, conversationId });
    writeSseEvent(res, "runs", { ...initial, sig: initialSig, epoch: changeEpoch });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sseClients.delete(res);
    };
    req.on("close", cleanup);
    req.socket?.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    return;
  }

  // POST /api/runs/spawn
  if (method === "POST" && pathname === "/api/runs/spawn") {
    try {
      const body = await readJsonBody(req, { required: true });

      let parentRunId = "";
      if (body.parentRunId !== undefined && body.parentRunId !== null && String(body.parentRunId).trim() !== "") {
        const candidate = String(body.parentRunId).trim();
        if (!isValidRunId(candidate)) {
          throw new HttpError(400, "Invalid parentRunId");
        }
        parentRunId = candidate;
      }

      if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== "string") {
        throw new HttpError(400, "Invalid cwd");
      }
      if (body.prompt !== undefined && body.prompt !== null && typeof body.prompt !== "string") {
        throw new HttpError(400, "Invalid prompt");
      }
      if (body.mode !== undefined && body.mode !== null && typeof body.mode !== "string") {
        throw new HttpError(400, "Invalid mode");
      }
      if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
        throw new HttpError(400, "Invalid model");
      }
      if (body.effort !== undefined && body.effort !== null && typeof body.effort !== "string") {
        throw new HttpError(400, "Invalid effort");
      }
      if (
        body.serviceTier !== undefined &&
        body.serviceTier !== null &&
        typeof body.serviceTier !== "string"
      ) {
        throw new HttpError(400, "Invalid serviceTier");
      }
      if (body.noTimeout !== undefined && typeof body.noTimeout !== "boolean") {
        throw new HttpError(400, "Invalid noTimeout");
      }
      if (body.includeHostContext !== undefined && typeof body.includeHostContext !== "boolean") {
        throw new HttpError(400, "Invalid includeHostContext (expected boolean)");
      }
      if (body.worktree !== undefined && typeof body.worktree !== "boolean") {
        throw new HttpError(400, "Invalid worktree (expected boolean)");
      }
      if (body.dangerFullAccess !== undefined && typeof body.dangerFullAccess !== "boolean") {
        throw new HttpError(400, "Invalid dangerFullAccess (expected boolean)");
      }
      if (body.enableChrome !== undefined && typeof body.enableChrome !== "boolean") {
        throw new HttpError(400, "Invalid enableChrome (expected boolean)");
      }
      if (body.enableOfficialPlugins !== undefined && typeof body.enableOfficialPlugins !== "boolean") {
        throw new HttpError(400, "Invalid enableOfficialPlugins (expected boolean)");
      }
      if (body.autoArchiveSessions !== undefined && typeof body.autoArchiveSessions !== "boolean") {
        throw new HttpError(400, "Invalid autoArchiveSessions (expected boolean)");
      }
      if (
        body.contextWindow !== undefined &&
        body.contextWindow !== null &&
        typeof body.contextWindow !== "string" &&
        typeof body.contextWindow !== "number"
      ) {
        throw new HttpError(400, "Invalid contextWindow");
      }
      if (
        body.autoCompactTokens !== undefined &&
        body.autoCompactTokens !== null &&
        typeof body.autoCompactTokens !== "string" &&
        typeof body.autoCompactTokens !== "number"
      ) {
        throw new HttpError(400, "Invalid autoCompactTokens");
      }

      const conversationId = parseOptionalConversationId(body.conversationId);

      const resolvedCaller = normalizeCaller(body.caller, "panel");

      const bypassDepthGuard =
        body.bypassDepthGuard !== undefined
          ? Boolean(body.bypassDepthGuard)
          : resolvedCaller === "panel" && !parentRunId;

      const spawned = await startOwnedRun(() => spawnRun({
        agent: body.agent,
        prompt: typeof body.prompt === "string" ? body.prompt : undefined,
        cwd: typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined,
        mode: typeof body.mode === "string" ? body.mode : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
        effort: typeof body.effort === "string" ? body.effort : undefined,
        serviceTier: typeof body.serviceTier === "string" ? body.serviceTier : undefined,
        includeHostContext: body.includeHostContext,
        title: typeof body.title === "string" ? body.title : undefined,
        timeoutSec: body.timeoutSec,
        noTimeout: body.noTimeout,
        worktree: Boolean(body.worktree),
        dangerFullAccess: body.dangerFullAccess,
        contextWindow: body.contextWindow ?? undefined,
        autoCompactTokens: body.autoCompactTokens ?? undefined,
        enableChrome: body.enableChrome,
        enableOfficialPlugins: body.enableOfficialPlugins,
        autoArchiveSessions: body.autoArchiveSessions,
        conversationId: conversationId || undefined,
        parentRunId: parentRunId || undefined,
        caller: resolvedCaller,
        bypassDepthGuard,
        injectMcp: body.injectMcp !== false,
        wait: false,
      }), "spawnRun");

      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      sendJson(res, 201, { ok: true, run: spawned.meta });
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  // POST /api/runs/clear
  if (method === "POST" && pathname === "/api/runs/clear") {
    try {
      const body = await readJsonBody(req, { required: false });
      const conversationId = parseOptionalConversationId(body.conversationId);
      const parsedOlderThanMs = parseOptionalNonNegativeNumber(body.olderThanMs, "olderThanMs");
      const parsedOlderThanHours = parseOptionalNonNegativeNumber(
        body.olderThanHours,
        "olderThanHours",
      );
      const olderThanMs =
        parsedOlderThanMs !== null
          ? parsedOlderThanMs
          : parsedOlderThanHours !== null
            ? parsedOlderThanHours * 3600 * 1000
            : null;
      if (olderThanMs !== null && !Number.isFinite(olderThanMs)) {
        throw new HttpError(400, "Invalid olderThanHours (overflow)");
      }
      const keepLatest = parseOptionalNonNegativeInt(body.keepLatest, "keepLatest");
      let runIds = null;
      if (body.runIds !== undefined && body.runIds !== null) {
        if (!Array.isArray(body.runIds)) {
          throw new HttpError(400, "Invalid runIds (expected array of runId strings)");
        }
        runIds = [];
        for (const item of body.runIds) {
          if (typeof item !== "string" || !isValidRunId(item.trim())) {
            throw new HttpError(400, `Invalid runId in runIds: ${String(item)}`);
          }
          runIds.push(item.trim());
        }
      }

      const clearRes = clearFinishedRunsDetailed({
        runsDir: getRunsDir(),
        conversationId,
        olderThanMs,
        keepLatest,
        runIds,
      });
      const payload = buildRunsPayload(200, { conversationId });
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      sendJson(res, 200, {
        ok: true,
        removed: clearRes.removed,
        removedIds: clearRes.removedIds,
        failedIds: clearRes.failedIds || [],
        skippedActive: clearRes.skippedActive,
        ...payload,
        sig,
      });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // POST /api/runs/:runId/followup
  const followUpMatch = pathname.match(/^\/api\/runs\/([^/]+)\/followup$/);
  if (method === "POST" && followUpMatch) {
    try {
      const runId = decodeRunIdParam(followUpMatch[1]);
      const body = await readJsonBody(req, { required: true });
      if (body.prompt !== undefined && body.prompt !== null && typeof body.prompt !== "string") {
        throw new HttpError(400, "Invalid prompt");
      }
      if (body.mode !== undefined && body.mode !== null && typeof body.mode !== "string") {
        throw new HttpError(400, "Invalid mode");
      }
      if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
        throw new HttpError(400, "Invalid model");
      }
      if (body.effort !== undefined && body.effort !== null && typeof body.effort !== "string") {
        throw new HttpError(400, "Invalid effort");
      }
      if (
        body.serviceTier !== undefined &&
        body.serviceTier !== null &&
        typeof body.serviceTier !== "string"
      ) {
        throw new HttpError(400, "Invalid serviceTier");
      }
      if (body.noTimeout !== undefined && typeof body.noTimeout !== "boolean") {
        throw new HttpError(400, "Invalid noTimeout");
      }
      if (body.dangerFullAccess !== undefined && typeof body.dangerFullAccess !== "boolean") {
        throw new HttpError(400, "Invalid dangerFullAccess (expected boolean)");
      }
      if (body.enableChrome !== undefined && typeof body.enableChrome !== "boolean") {
        throw new HttpError(400, "Invalid enableChrome (expected boolean)");
      }
      if (body.enableOfficialPlugins !== undefined && typeof body.enableOfficialPlugins !== "boolean") {
        throw new HttpError(400, "Invalid enableOfficialPlugins (expected boolean)");
      }
      if (body.autoArchiveSessions !== undefined && typeof body.autoArchiveSessions !== "boolean") {
        throw new HttpError(400, "Invalid autoArchiveSessions (expected boolean)");
      }
      if (
        body.contextWindow !== undefined &&
        body.contextWindow !== null &&
        typeof body.contextWindow !== "string" &&
        typeof body.contextWindow !== "number"
      ) {
        throw new HttpError(400, "Invalid contextWindow");
      }
      if (
        body.autoCompactTokens !== undefined &&
        body.autoCompactTokens !== null &&
        typeof body.autoCompactTokens !== "string" &&
        typeof body.autoCompactTokens !== "number"
      ) {
        throw new HttpError(400, "Invalid autoCompactTokens");
      }
      const resolvedCaller = normalizeCaller(body.caller, "panel");

      if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== "string") {
        throw new HttpError(400, "Invalid cwd");
      }
      const spawned = await startOwnedRun(() => followUpRun(runId, {
        cwd: typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined,
        prompt: typeof body.prompt === "string" ? body.prompt : undefined,
        mode: typeof body.mode === "string" ? body.mode : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
        effort: typeof body.effort === "string" ? body.effort : undefined,
        serviceTier: typeof body.serviceTier === "string" ? body.serviceTier : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        timeoutSec: body.timeoutSec,
        noTimeout: body.noTimeout,
        dangerFullAccess: body.dangerFullAccess,
        contextWindow: body.contextWindow ?? undefined,
        autoCompactTokens: body.autoCompactTokens ?? undefined,
        enableChrome: body.enableChrome,
        enableOfficialPlugins: body.enableOfficialPlugins,
        autoArchiveSessions: body.autoArchiveSessions,
        caller: resolvedCaller,
        wait: false,
      }), "followUpRun");

      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      sendJson(res, 201, { ok: true, run: spawned.meta });
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  // POST /api/runs/:runId/steer
  const steerMatch = pathname.match(/^\/api\/runs\/([^/]+)\/steer$/);
  if (method === "POST" && steerMatch) {
    try {
      const runId = decodeRunIdParam(steerMatch[1]);
      const body = await readJsonBody(req, { required: true });
      if (typeof body.message !== "string" || !body.message.trim()) {
        throw new HttpError(400, "message must be a non-empty string");
      }
      if (
        body.mode !== undefined &&
        body.mode !== null &&
        (typeof body.mode !== "string" ||
          !["steer", "interrupt"].includes(body.mode.trim().toLowerCase()))
      ) {
        throw new HttpError(400, "Invalid mode (expected 'steer' or 'interrupt')");
      }
      const mode =
        typeof body.mode === "string" && body.mode.trim()
          ? body.mode.trim().toLowerCase()
          : "steer";
      const sender =
        typeof body.sender === "string" && body.sender.trim()
          ? body.sender.trim()
          : "panel";
      const conversationId = parseOptionalConversationId(body.conversationId);
      const runsDir = getRunsDir();
      const result = await steerRun(
        runId,
        {
          message: body.message.trim(),
          sender,
          mode,
          waitForDeliveryMs: 1500,
        },
        { runsDir },
      );
      if (!result?.ok) {
        const reason = result?.reason || "Unable to steer run";
        const status = /not found/i.test(reason) ? 404 : 409;
        sendJson(res, status, { ok: false, error: reason, run: result?.run || null });
        return;
      }
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      const payload = buildRunsPayload(200, { conversationId });
      const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      sendJson(res, 200, { ok: true, ...result, ...payload, sig });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // POST /api/runs/:runId/timeout
  const timeoutMatch = pathname.match(/^\/api\/runs\/([^/]+)\/timeout$/);
  if (method === "POST" && timeoutMatch) {
    try {
      const runId = decodeRunIdParam(timeoutMatch[1]);
      const body = await readJsonBody(req, { required: false });
      if (body.noTimeout !== undefined && body.noTimeout !== true) {
        throw new HttpError(400, "Only disabling timeout (noTimeout: true) is supported for active runs");
      }
      const conversationId = parseOptionalConversationId(body.conversationId);
      const result = disableRunTimeout(runId, { runsDir: getRunsDir() });
      if (!result.ok) {
        const status = result.reason === "Run not found" ? 404 : 409;
        sendJson(res, status, { ok: false, error: result.reason, run: result.run || null });
        return;
      }
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      const payload = buildRunsPayload(200, { conversationId });
      const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      sendJson(res, 200, { ...result, ...payload, sig });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // POST /api/runs/:runId/kill
  const killMatch = pathname.match(/^\/api\/runs\/([^/]+)\/kill$/);
  if (method === "POST" && killMatch) {
    try {
      const runId = decodeRunIdParam(killMatch[1]);
      const body = await readJsonBody(req, { required: false });
      const conversationId = parseOptionalConversationId(body.conversationId);
      const result = killRun(runId, {
        cascade: Boolean(body.cascade),
        runsDir: getRunsDir(),
      });
      if (!result.ok && result.reason === "Run not found") {
        sendJson(res, 404, { ok: false, error: result.reason });
        return;
      }
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      const payload = buildRunsPayload(200, { conversationId });
      const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      sendJson(res, result.ok ? 200 : 500, { ...result, ...payload, sig });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // POST /api/runs/:runId/answer
  const answerMatch = pathname.match(/^\/api\/runs\/([^/]+)\/answer$/);
  if (method === "POST" && answerMatch) {
    try {
      const runId = decodeRunIdParam(answerMatch[1]);
      const body = await readJsonBody(req, { required: true });
      if (typeof body.answer !== "string" || !body.answer.trim()) {
        throw new HttpError(400, "answer must be a non-empty string");
      }
      if (
        body.questionId !== undefined &&
        body.questionId !== null &&
        typeof body.questionId !== "string"
      ) {
        throw new HttpError(400, "Invalid questionId");
      }
      const conversationId = parseOptionalConversationId(body.conversationId);
      const runsDir = getRunsDir();
      const result = answerRunQuestion(
        runId,
        {
          answer: body.answer.trim(),
          questionId: typeof body.questionId === "string" ? body.questionId.trim() : "",
          answeredBy: "panel",
        },
        { runsDir },
      );
      if (!result?.ok) {
        const reason = result?.reason || "Unable to answer question";
        const status = /not found/i.test(reason) ? 404 : 409;
        sendJson(res, status, { ok: false, error: reason, run: result?.run || null });
        return;
      }
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      const payload = buildRunsPayload(200, { conversationId });
      const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      sendJson(res, 200, { ok: true, ...result, ...payload, sig });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // POST /api/runs/:runId/worktree/cleanup
  const worktreeCleanupMatch = pathname.match(/^\/api\/runs\/([^/]+)\/worktree\/cleanup$/);
  if (method === "POST" && worktreeCleanupMatch) {
    try {
      const runId = decodeRunIdParam(worktreeCleanupMatch[1]);
      const body = await readJsonBody(req, { required: false });
      if (body.force !== undefined && typeof body.force !== "boolean") {
        throw new HttpError(400, "Invalid force (expected boolean)");
      }
      const conversationId = parseOptionalConversationId(body.conversationId);
      const runsDir = getRunsDir();
      const swarmRoot = getSwarmRoot();
      const run = readRun(runId, { reconcileStale: true, runsDir });
      if (!run) {
        sendJson(res, 404, { ok: false, error: "Run not found" });
        return;
      }
      if (run.status === "running" || run.status === "starting") {
        sendJson(res, 409, { ok: false, error: "Cannot clean worktree while run is active", run });
        return;
      }
      if (!run.worktree || !run.worktree.managed) {
        sendJson(res, 409, { ok: false, error: "Run does not have a managed worktree", run });
        return;
      }
      if (run.worktree.cleaned) {
        const payload = buildRunsPayload(200, { conversationId });
        const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
        sendJson(res, 200, {
          ok: true,
          alreadyCleaned: true,
          run,
          ...payload,
          sig,
        });
        return;
      }
      const activeHolders = findActiveRunsUsingWorktree(
        run.worktree.path,
        run.worktree.branch || "",
        { runsDir },
      );
      if (Array.isArray(activeHolders) && activeHolders.length > 0) {
        const activeRunIds = activeHolders.map((r) => r.runId).filter(Boolean);
        sendJson(res, 409, {
          ok: false,
          error: `Cannot clean worktree while active run(s) are using it: ${activeRunIds.join(", ")}`,
          activeRunIds,
          run,
        });
        return;
      }
      const cleanupResult = cleanupManagedWorktree({
        repoRoot: run.worktree.repoRoot,
        worktreePath: run.worktree.path,
        branch: run.worktree.branch,
        swarmRoot,
        force: Boolean(body.force),
      });
      if (!cleanupResult?.ok) {
        sendJson(res, 409, {
          ok: false,
          error: cleanupResult?.reason || "Failed to clean managed worktree",
          cleanup: cleanupResult || null,
          run,
        });
        return;
      }
      const marked = markWorktreeCleaned(runId, { runsDir });
      changeEpoch += 1;
      broadcastSnapshot({ force: true });
      const payload = buildRunsPayload(200, { conversationId });
      const sig = `${changeEpoch}#${conversationId}#${runsSignature(payload)}#${payload.otherRunsCount ?? 0}`;
      sendJson(res, 200, {
        ok: true,
        cleanup: cleanupResult,
        run: marked?.run || readRun(runId, { reconcileStale: false, runsDir }),
        ...payload,
        sig,
      });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // GET /api/runs/:runId/export
  const exportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
  if (method === "GET" && exportMatch) {
    let runId;
    try {
      runId = decodeRunIdParam(exportMatch[1]);
    } catch (err) {
      sendJson(res, err instanceof HttpError ? err.status : 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid runId",
      });
      return;
    }
    const runsDir = getRunsDir();
    const run = readRun(runId, { reconcileStale: true, runsDir });
    if (!run) {
      sendJson(res, 404, { ok: false, error: "Run not found" });
      return;
    }
    const markdown = String(buildTreeMarkdown(runId, { runsDir }) || "");
    if (url.searchParams.get("format") === "raw") {
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(markdown);
      return;
    }
    sendJson(res, 200, { ok: true, runId, markdown });
    return;
  }

  // GET /api/runs/:runId/host-context
  const hostContextMatch = pathname.match(/^\/api\/runs\/([^/]+)\/host-context$/);
  if (method === "GET" && hostContextMatch) {
    try {
      const runId = decodeRunIdParam(hostContextMatch[1]);
      if ([...url.searchParams.keys()].some((key) => key !== "format" && key !== "token")) {
        throw new HttpError(400, "Unsupported host context query parameter");
      }
      if (!validateToken(req, url)) throw new HttpError(401, "unauthorized");
      const runsDir = getRunsDir();
      const run = readRun(runId, { reconcileStale: false, runsDir });
      if (!run) throw new HttpError(404, "Run not found");
      const { exists: available, markdown, bytes } = readRunHostContext(runId, { runsDir });
      if (url.searchParams.get("format") === "raw") {
        if (!available) throw new HttpError(404, "Host context digest not available");
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(markdown);
      } else {
        sendJson(res, 200, { ok: true, runId, available, meta: run.hostContext ?? null, markdown, bytes });
      }
    } catch (err) {
      sendApiError(res, err);
    }
    return;
  }

  // GET /api/runs/:runId
  const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (method === "GET" && runMatch) {
    let runId;
    try {
      runId = decodeRunIdParam(runMatch[1]);
    } catch (err) {
      sendJson(res, err instanceof HttpError ? err.status : 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid runId",
      });
      return;
    }

    const runsDir = getRunsDir();
    const run = readRun(runId, { reconcileStale: true, runsDir });
    if (!run) {
      sendJson(res, 404, { ok: false, error: "Run not found" });
      return;
    }

    const requestedMax = Number.parseInt(url.searchParams.get("maxEvents") || "1000", 10);
    const maxEvents = Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.min(requestedMax, 3000)
      : 1000;
    const events = readRunEvents(runId, { maxEvents, runsDir });
    const totalEvents = Math.max(events.length, countRunEvents(runId, { runsDir }));

    const parent = run.parentRunId
      ? readRun(run.parentRunId, { reconcileStale: false, runsDir })
      : null;
    const fullTree = listRunsTree({ limit: 0, reconcileStale: false, runsDir });
    const treeNode = findTreeNode(fullTree.tree, runId);
    const children = treeNode ? treeNode.children.map((n) => n.run) : [];

    sendJson(res, 200, {
      run,
      events,
      totalEvents,
      parent,
      children,
      treeNode,
      updatedAt: Date.now(),
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
});

function resolvePort() {
  const raw =
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ??
    process.env.EXTERNAL_SWARM_PORT ??
    process.env.PORT ??
    "0";
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

startRunsWatcher();

if (!isAutoCheckDisabled(process.env)) {
  const backgroundCheck = () => { void refreshUpdate(false, { background: true }).catch(() => {}); };
  updateStartupTimer = setTimeout(backgroundCheck, 2000);
  updateStartupTimer.unref();
  updateIntervalTimer = setInterval(backgroundCheck, DEFAULT_CHECK_TTL_MS);
  updateIntervalTimer.unref();
}

const listenPort = IS_LAUNCHER_MANAGED ? 0 : resolvePort();
server.listen(listenPort, BIND_HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : listenPort;
  if (IS_LAUNCHER_MANAGED) process.send({ type: "ready", port: actualPort, version: PKG_VERSION, bootId: BOOT_ID }, () => {});
  else console.log("[sidecar] listening on " + BIND_HOST + ":" + actualPort);
});

function closeWorkerResources() {
  clearInterval(pollFallbackTimer);
  clearInterval(keepaliveTimer);
  clearTimeout(broadcastTimer);
  clearTimeout(updateStartupTimer);
  clearInterval(updateIntervalTimer);
  fsWatcher?.close();
  fsWatcher = null;
  settingsWatcher?.close();
  settingsWatcher = null;
  pauseUiWatcher();
  for (const client of sseClients.keys()) client.end();
  sseClients.clear();
}

function drain() {
  if (isDraining || isShuttingDown) return;
  isDraining = true;
  closeWorkerResources();
  server.close();
  server.closeAllConnections?.();
  if (!ownedActiveRuns.size) process.exit(0);
}

function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  closeWorkerResources();
  setTimeout(() => process.exit(0), 800).unref();
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
}

if (IS_LAUNCHER_MANAGED) {
  process.on("message", (message) => {
    if (message?.type === "drain") drain();
    if (message?.type === "shutdown") shutdown();
  });
  process.once("disconnect", shutdown);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
