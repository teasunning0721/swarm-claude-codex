(() => {
  const $ = (id) => document.getElementById(id);

  const ACTIVE_STATUSES = new Set(["running", "starting"]);
  const STOPPED_STATUSES = new Set(["timeout", "killed", "interrupted"]);
  const VALID_TABS = new Set(["overview", "tree", "graph", "raw"]);
  const PROVIDER_ORDER = window.SwarmIcons?.PROVIDER_ORDER || [
    "claude",
    "codex",
    "agy",
    "minimax",
    "dsh",
    "kimi",
    "grok",
  ];
  const POLL_ACTIVE_MS = 700;
  const POLL_IDLE_MS = 1500;
  const POLL_STALE_MS = 6000;
  const UPDATE_RELOAD_POLL_MS = 400;
  const UPDATE_RELOAD_TIMEOUT_MS = 15000;
  const MAX_DETAIL_EVENTS = 1500;
  const SHIMMER_CYCLE_MS = 1900;
  const HOT_RELOAD_STORAGE_KEY = "external_swarm_hot_reload_v1";
  const LAST_SPAWN_STORAGE_KEY = "external_swarm_last_spawn_v1";
  const COLLAPSIBLE_WARN_LABELS = new Set(["CMD✓", "CMD▶", "CMD✕", "T-ERR", "M-ERR"]);
  const TOOL_RESULT_LABELS = new Set(["T-OK", "T-ERR", "M-OK", "M-ERR"]);

  function resolveInitialTab() {
    try {
      const t = new URLSearchParams(window.location.search).get("tab");
      if (t && VALID_TABS.has(t)) return t;
    } catch {
      // ignore
    }
    return "overview";
  }

  function resolveHostConversationId() {
    try {
      const fromBridge = String(window.sidecar?.conversationId || "").trim();
      if (fromBridge) return fromBridge;
      const fromUrl = String(new URLSearchParams(window.location.search).get("conversationId") || "").trim();
      if (fromUrl) return fromUrl;
    } catch {
      // ignore
    }
    return "";
  }

  const hostConversationId = resolveHostConversationId();

  const state = {
    view: "board", // "board" | "detail"
    activeTab: resolveInitialTab(),
    conversationId: hostConversationId,
    scope: hostConversationId ? "chat" : "all", // "chat" | "all"
    otherRunsCount: 0,
    runsReqSeq: 0,
    runs: [],
    runsById: new Map(),
    tree: [],
    roots: [],
    runsDir: "",
    summary: { running: 0, done: 0, stopped: 0, failed: 0, needsInput: 0, total: 0 },
    statusFilter: "all", // "all" | "running" | "done" | "stopped" | "failed"
    agentFilter: "all", // "all" | "claude" | "codex" | "agy" | "minimax" | "dsh" | "kimi" | "grok"
    search: "",
    collapsedNodes: new Set(),
    selectedRunId: null,
    detailRun: null,
    detailParent: null,
    detailChildren: [],
    detailTreeNode: null,
    detailEvents: [],
    detailTotalEvents: 0,
    detailEventFilter: "all", // "all" | "think" | "tool" | "text" | "warn" | "child_spawn"
    detailDensity: "detailed", // "compact" | "detailed"
    renderedFilteredSigs: [],
    renderedCoalescedKeys: [],
    renderedFilter: "all",
    renderedDensity: "detailed",
    renderedQuestionKey: "",
    autoFollow: true,
    expandedEvents: new Set(),
    expandedTools: new Set(),
    expandedChatter: new Set(),
    renderedCollapsibleText: new Map(),
    hostContextOpen: false,
    hostContextCache: new Map(),
    uiVersion: "",
    bootId: "",
    pendingReload: false,
    update: null,
    updateSummarySig: "",
    updateResult: null,
    updatePhase: "idle", // "idle" | "checking" | "applying" | "reloading"
    updateReloading: false,
    updateReqSeq: 0,
    updateAckedKey: "",
    lastUpdateError: "",
    detailKey: "",
    boardKey: "",
    treeKey: "",
    lastSig: "",
    lastOk: 0,
    capabilities: null,
    agents: [],
    agentMap: new Map(),
    providerSettingsSig: "",
    capabilitiesReqSeq: 0,
    capabilitiesInFlight: false,
    settings: {
      autoTimeoutEnabled: true,
      defaultTimeoutSec: 3600,
      effectiveTimeoutSec: 3600,
      envLockedTimeoutSource: null,
      claudeContextWindow: "1m",
      codexContextWindow: 666000,
      codexAutoCompactTokens: 580000,
      defaultFullAccess: true,
      claudeChromeEnabled: true,
      enableOfficialPlugins: true,
      hostContextEnabled: true,
      hostContextSource: "default",
      hostContextSources: {
        workspaceInstructions: true,
        hostMemory: true,
        sessionHistory: true,
        siblingRuns: true,
      },
      enabledAgents: {},
      enabledAgentsSource: {},
      agentOverrides: {},
      envOverrides: { autoTimeout: null, defaultTimeoutSec: null },
    },
    workspaceUris: [],
    spawnModalOpen: false,
    spawnModalOrigin: "spawn", // "spawn" | "child" | "rerun"
    providersModalOpen: false,
    expandedProviderConfigs: new Set(),
    dirtyProviderForms: new Set(),
    hostContextBusy: false,
    pendingAgyMcpAction: null, // null | "sync" | "unsync"
    syncAllBusy: false,
    busyProviders: new Set(),
    providerTestPending: new Map(), // agentId -> "version" | "live"
    providerTestResults: new Map(), // agentId -> result object
    providerVersions: new Map(), // agentId -> version string
    providerOverrideErrors: new Map(),
    settingsClientSeq: 0,
    latestAgentSeq: new Map(),
    inFlightAgentToggles: new Set(),
    latestTimeoutSeq: 0,
    timeoutSettingsInFlight: 0,
    undoToastState: null,
    exportModalOpen: false,
    exportMarkdownText: "",
    exportRunId: "",
    graph: {
      selectedRootId: "all",
      zoom: 1,
      replayIdx: null, // null = live
      replayAnchor: null, // { runId, kind } | null
      playing: false,
      timer: null,
      steps: [],
    },
    raw: {
      runId: "all",
      kind: "meta", // "meta" | "events"
      cache: new Map(), // runId -> { run, events, updatedAt }
    },
  };

  // -------------------------------------------------------------------------
  // Host theme luminance detection (matches native Swarm Board)
  // -------------------------------------------------------------------------
  function syncScheme() {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;color:var(--background, #f7f7f8)";
    document.documentElement.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const nums = (computed.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = computed.startsWith("color(") ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? "dark" : "light";
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });

  // Track sticky header height for sticky sub-toolbar
  const boardEl = $("view-board");
  const boardHeaderEl = boardEl?.querySelector(".header");
  if (typeof ResizeObserver !== "undefined" && boardEl && boardHeaderEl) {
    const updateHeaderHeight = () => {
      boardEl.style.setProperty("--header-h", `${Math.round(boardHeaderEl.getBoundingClientRect().height)}px`);
    };
    updateHeaderHeight();
    new ResizeObserver(updateHeaderHeight).observe(boardHeaderEl);
  }

  // -------------------------------------------------------------------------
  // Network & Path helpers
  // -------------------------------------------------------------------------
  const activeControllers = new Set();
  const pendingFollowUpRuns = new Set();
  const pendingSteerRuns = new Set();
  const pendingAnswerRuns = new Set();

  async function apiFetch(url, options = {}) {
    const fetcher = window.sidecar?.fetch
      ? window.sidecar.fetch.bind(window.sidecar)
      : fetch;
    const ac = typeof AbortController !== "undefined" && !options.signal ? new AbortController() : null;
    if (ac) activeControllers.add(ac);
    try {
      const reqOptions = { ...options };
      if (reqOptions.body !== undefined && reqOptions.body !== null) {
        const headers = new Headers(reqOptions.headers || {});
        if (!headers.has("Content-Type")) {
          headers.set("Content-Type", "application/json");
        }
        reqOptions.headers = headers;
      }
      if (ac) reqOptions.signal = ac.signal;
      const res = await fetcher(url, reqOptions);
      if (!res.ok) {
        let msg = `${res.status}`;
        let code = "";
        let fix = "";
        try {
          const body = await res.json();
          if (body?.error || body?.reason) msg = body.error || body.reason;
          if (body?.code) code = String(body.code);
          if (body?.fix) fix = String(body.fix);
        } catch {
          // ignore
        }
        const err = new Error(msg);
        err.status = res.status;
        if (code) err.code = code;
        if (fix) err.fix = fix;
        throw err;
      }
      return res.json();
    } finally {
      if (ac) activeControllers.delete(ac);
    }
  }

  function uriToFsPath(uri) {
    const raw = String(uri || "").trim();
    if (!raw) return "";
    if (!/^file:\/\//i.test(raw)) return raw;
    try {
      const u = new URL(raw);
      let p = decodeURIComponent(u.pathname || "");
      const host = decodeURIComponent(u.hostname || "");
      if (host && host.toLowerCase() !== "localhost") {
        const uncPath = p.replace(/\//g, "\\");
        return `\\\\${host}${uncPath.startsWith("\\") ? uncPath : `\\${uncPath}`}`;
      }
      if (/^\/[A-Za-z]:(?:\/|$)/.test(p)) {
        p = p.slice(1).replace(/\//g, "\\");
      }
      return p;
    } catch {
      return raw.replace(/^file:\/\//i, "");
    }
  }

  function resolveDefaultCwd() {
    if (Array.isArray(state.workspaceUris) && state.workspaceUris.length > 0) {
      const p = uriToFsPath(state.workspaceUris[0]);
      if (p) return p;
    }
    if (state.detailRun?.cwd) return state.detailRun.cwd;
    const recentWithCwd = state.runs.find((r) => r.cwd);
    if (recentWithCwd?.cwd) return recentWithCwd.cwd;
    return state.capabilities?.defaultCwd || "";
  }

  // -------------------------------------------------------------------------
  // Formatting & safe HTML helpers
  // -------------------------------------------------------------------------
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);

  function finiteNumOrEmpty(val) {
    if (val === null || val === undefined || val === "" || typeof val === "boolean") return "";
    const n = Number(val);
    return Number.isFinite(n) ? String(n) : "";
  }

  function finiteNumOrZero(val) {
    if (val === null || val === undefined || val === "" || typeof val === "boolean") return 0;
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function shimmerStyle() {
    return `style="animation-delay:-${Date.now() % SHIMMER_CYCLE_MS}ms"`;
  }

  const timeFormat = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const shortClockFormat = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dateClockFormat = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const fullFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  });

  function isSameDay(a, b) {
    return (
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate()
    );
  }

  function fmtTs(ms) {
    if (!Number.isFinite(ms)) return "";
    return timeFormat.format(new Date(ms));
  }

  function fmtStarted(ms) {
    if (!Number.isFinite(ms)) return "";
    const d = new Date(ms);
    return (isSameDay(d, new Date()) ? shortClockFormat : dateClockFormat).format(d);
  }

  function fmtFull(ms) {
    if (!Number.isFinite(ms)) return "";
    return fullFormat.format(new Date(ms));
  }

  function fmtDuration(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins < 60) return `${mins}m ${String(secs).padStart(2, "0")}s`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, "0")}m`;
  }

  function fmtTimeoutSec(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n >= 3600 && n % 3600 === 0) return `${n / 3600}h`;
    if (n >= 3600) {
      const h = Math.floor(n / 3600);
      const m = Math.round((n % 3600) / 60);
      return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
    if (n >= 60 && n % 60 === 0) return `${n / 60}m`;
    return `${Math.round(n)}s`;
  }

  function runElapsedMs(run) {
    if (!run) return 0;
    const startedAt = Number(run.startedAt);
    const finishedAt = Number(run.finishedAt);
    if (ACTIVE_STATUSES.has(run.status) && Number.isFinite(startedAt) && startedAt > 0) {
      return Math.max(0, Date.now() - startedAt);
    }
    if (Number.isFinite(run.durationMs) && run.durationMs > 0) return run.durationMs;
    if (Number.isFinite(finishedAt) && Number.isFinite(startedAt) && finishedAt > 0 && startedAt > 0) {
      return Math.max(0, finishedAt - startedAt);
    }
    return 0;
  }

  function fmtTokens(n) {
    if (!Number.isFinite(n)) return "0";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
  }

  function fmtUsageBrief(usage) {
    if (!usage) return "";
    const inTok = usage.inputTokens ?? 0;
    const outTok = usage.outputTokens ?? 0;
    return `${fmtTokens(inTok)} in · ${fmtTokens(outTok)} out`;
  }

  function fmtUsageDetail(usage) {
    if (!usage) return "—";
    const parts = [`${fmtTokens(usage.inputTokens ?? 0)} in`];
    if (usage.cachedInputTokens) parts.push(`${fmtTokens(usage.cachedInputTokens)} cached`);
    parts.push(`${fmtTokens(usage.outputTokens ?? 0)} out`);
    if (usage.reasoningTokens) parts.push(`${fmtTokens(usage.reasoningTokens)} reason`);
    return parts.join(" · ");
  }

  function fmtCost(costUsd) {
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd)) return "";
    return costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(3)}`;
  }

  function fmtVersionBadge(ver) {
    const raw = String(ver || "").trim();
    if (!raw) return "";
    return /^v/i.test(raw) ? raw : `v${raw}`;
  }

  function fmtTestElapsed(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return "";
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(1)}s`;
  }

  const DIAGNOSIS_CATEGORY_META = {
    auth: { label: "Auth Required", tone: "warn" },
    quota: { label: "Quota / Limit", tone: "warn" },
    timeout: { label: "Timed Out", tone: "warn" },
    model: { label: "Model Error", tone: "err" },
    network: { label: "Network Error", tone: "err" },
    binary: { label: "CLI Missing", tone: "err" },
    unknown: { label: "Failure", tone: "err" },
  };

  function escWithInlineCode(text) {
    return esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");
  }

  function diagnosisCategoryMeta(category) {
    const key = String(category || "unknown").trim().toLowerCase();
    return DIAGNOSIS_CATEGORY_META[key] || DIAGNOSIS_CATEGORY_META.unknown;
  }

  function normalizeSpawnMode(rawMode) {
    const raw = String(rawMode || "").trim().toLowerCase();
    const hasFull = raw.endsWith("+full");
    const base = hasFull ? raw.slice(0, -5) : raw;
    const mode = ["readonly", "write", "review"].includes(base) ? base : "readonly";
    return { mode, hasFull };
  }

  function loadLastSpawnPrefs() {
    try {
      const raw = localStorage.getItem(LAST_SPAWN_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveLastSpawnPrefs(prefs) {
    try {
      localStorage.setItem(LAST_SPAWN_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Sandboxed iframe or restricted storage — safe fallback
    }
  }

  function getProviderMcpPresentation(agent) {
    const mcp = agent?.mcp || {};
    const label = mcp.stale
      ? "Harness MCP: Stale"
      : mcp.registered
        ? "Harness MCP: On"
        : "Harness MCP: Off";
    const cls = mcp.stale ? "warn" : mcp.registered ? "ok" : "";
    const statusWord = mcp.stale ? "Stale" : mcp.registered ? "On" : "Off";
    const perRun = Boolean(agent?.capabilities?.supportsPerRunMcp);
    const name = agent?.label || agent?.id || "Provider";
    const tooltip = perRun
      ? `Single-run dispatch auto-injects External Swarm MCP for ${name}.\nGlobal Harness MCP (${statusWord}) enables host-level mutual calls & inbox outside delegated runs.`
      : `Host-level Harness MCP (${statusWord}): required for cross-harness mutual calls & run inbox.\n${name} relies on global config registration rather than per-run MCP injection.`;
    const desc = perRun
      ? "Auto-injected on delegated runs · Sync global config for standalone host mutual calls & inbox."
      : "Global host registration · Required for cross-harness mutual calls & run inbox.";
    const showSync = !mcp.registered || Boolean(mcp.stale);
    const showUnsync = Boolean(mcp.registered) || Boolean(mcp.stale);
    return { label, cls, tooltip, desc, showSync, showUnsync, perRun };
  }

  function buildModelDatalistOptionsHtml(agentObj, fallbackModels = []) {
    const meta =
      Array.isArray(agentObj?.modelMeta) && agentObj.modelMeta.length > 0
        ? agentObj.modelMeta
        : (Array.isArray(agentObj?.models) ? agentObj.models : fallbackModels).map((id) => ({
            id,
            source: "",
          }));
    return meta
      .map((item) => {
        const id = typeof item === "string" ? item : String(item?.id || "").trim();
        const source = typeof item === "string" ? "" : String(item?.source || "").trim();
        if (!id) return "";
        if (source) {
          const optLabel = `${id} (${source})`;
          return `<option value="${esc(id)}" label="${esc(optLabel)}" data-source="${esc(source)}">${esc(optLabel)}</option>`;
        }
        return `<option value="${esc(id)}"></option>`;
      })
      .join("");
  }

  function isRunSteerUnreachable(run) {
    if (!run || !ACTIVE_STATUSES.has(run.status)) return false;
    if (run.steerChannel?.supported) return false;
    if (run.mcpInjected) return false;
    const provider = getAgentCapability(run.agent);
    if (provider?.mcp?.registered && !provider?.mcp?.stale) return false;
    return true;
  }

  function statusCategory(status) {
    if (ACTIVE_STATUSES.has(status)) return "running";
    if (status === "done") return "done";
    if (STOPPED_STATUSES.has(status)) return "stopped";
    return "failed";
  }

  function statusLabel(status) {
    const map = {
      starting: "Starting",
      running: "Running",
      done: "Done",
      failed: "Failed",
      timeout: "Timed Out",
      killed: "Killed",
      interrupted: "Interrupted",
    };
    return map[status] || status || "Unknown";
  }

  function normalizeAgentKey(raw) {
    if (window.SwarmIcons?.normalizeAgentKey) {
      return window.SwarmIcons.normalizeAgentKey(raw);
    }
    return String(raw || "").trim().toLowerCase();
  }

  function getAgentCapability(agent) {
    const key = normalizeAgentKey(agent);
    return key ? state.agentMap.get(key) || null : null;
  }

  function isAgentDisabled(agent) {
    const cap = getAgentCapability(agent);
    return Boolean(cap && cap.enabled === false);
  }

  function agentIconHtml(agent, size = 14, opts) {
    if (window.SwarmIcons?.renderAgentIcon) {
      return window.SwarmIcons.renderAgentIcon(agent, size, opts);
    }
    return "";
  }

  function agentShortLabel(agent) {
    const cap = getAgentCapability(agent);
    if (cap?.shortLabel) return cap.shortLabel;
    if (window.SwarmIcons?.getAgentMeta) {
      return window.SwarmIcons.getAgentMeta(agent).shortLabel;
    }
    return String(agent || "CLI").toUpperCase();
  }

  function agentDisplayLabel(agent) {
    const cap = getAgentCapability(agent);
    if (cap?.label) return cap.label;
    if (window.SwarmIcons?.getAgentMeta) {
      return window.SwarmIcons.getAgentMeta(agent).label;
    }
    return String(agent || "CLI");
  }

  function agentBadgeHtml(agent, { text = "", size = 12 } = {}) {
    const key = normalizeAgentKey(agent) || "cli";
    const shown = text || agentShortLabel(agent);
    return `<span class="badge badge-agent ${esc(key)}" data-agent="${esc(key)}">${agentIconHtml(agent, size)}<span class="badge-text">${esc(shown)}</span></span>`;
  }

  function callerDisplay(caller) {
    if (window.SwarmIcons?.normalizeCallerDisplay) {
      return window.SwarmIcons.normalizeCallerDisplay(caller);
    }
    const raw = String(caller || "cli").trim();
    return { key: raw.toLowerCase() || "cli", label: raw || "CLI", iconId: null };
  }

  function callerLabel(caller) {
    return callerDisplay(caller).label;
  }

  function callerBadgeHtml(caller) {
    if (!caller) return "";
    const info = callerDisplay(caller);
    const iconHtml = info.iconId ? agentIconHtml(info.key, 11) : "";
    return `<span class="badge badge-caller" data-caller="${esc(info.key)}" title="Called via ${esc(info.label)}">${iconHtml}<span class="badge-text">via ${esc(info.label)}</span></span>`;
  }

  function computeProviderSettingsSig(settings) {
    if (!settings || typeof settings !== "object") return "";
    const enabled = settings.enabledAgents || {};
    const source = settings.enabledAgentsSource || {};
    const overrides = settings.agentOverrides || {};
    const hcSources = settings.hostContextSources || {};
    return JSON.stringify([
      PROVIDER_ORDER.map((id) => [
        id,
        enabled[id] ?? null,
        source[id] ?? null,
        overrides[id]?.bin ?? "",
        overrides[id]?.homeDir ?? "",
        overrides[id]?.profile ?? "",
        overrides[id]?.defaultModel ?? "",
        overrides[id]?.defaultEffort ?? "",
        overrides[id]?.defaultServiceTier ?? "",
      ]),
      settings.hostContextEnabled ?? null,
      settings.hostContextSource ?? null,
      hcSources.workspaceInstructions ?? null,
      hcSources.hostMemory ?? null,
      hcSources.sessionHistory ?? null,
      hcSources.siblingRuns ?? null,
    ]);
  }

  function computeAgentDefaultsSig(agentId) {
    const id = normalizeAgentKey(agentId);
    if (!id) return "||";
    const a = getAgentCapability(id);
    const ov = a?.override || state.settings?.agentOverrides?.[id] || {};
    const defaultModel = String(ov.defaultModel || a?.defaultModel || "").trim();
    const defaultEffort = String(ov.defaultEffort || a?.defaultEffort || "").trim();
    const defaultServiceTier = String(ov.defaultServiceTier || a?.defaultServiceTier || "").trim();
    return `${defaultModel}|${defaultEffort}|${defaultServiceTier}`;
  }

  function fmtBytesCompact(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${Math.round(n)} B`;
  }

  function modelBadgeText(run) {
    const model = run.resolvedModel || run.model || "default";
    return run.effort ? `${model} (${run.effort})` : model;
  }

  function serviceTierBadgeHtml(run) {
    const tier = String(run?.resolvedServiceTier || run?.serviceTier || "").trim().toLowerCase();
    if (!tier || tier === "default" || tier === "standard" || tier === "unset") return "";
    if (tier === "fast" || tier === "priority") {
      return `<span class="badge badge-fast" title="Fast speed tier (${esc(tier)})">⚡ Fast</span>`;
    }
    return `<span class="badge badge-context" title="Service tier: ${esc(tier)}">${esc(tier)}</span>`;
  }

  function eventFilterBucket(ev) {
    const kind = ev?.kind || "text";
    if (kind === "think") return "think";
    if (kind === "tool") return "tool";
    if (kind === "text" || kind === "final" || kind === "note" || kind === "steer") return "text";
    if (kind === "warn" || kind === "error" || kind === "question") return "warn";
    if (kind === "child_spawn") return "child_spawn";
    return "system";
  }

  function eventMatchesDensity(ev, density) {
    if (density !== "compact") return true;
    const kind = ev?.kind || "text";
    if (
      kind === "final" ||
      kind === "text" ||
      kind === "note" ||
      kind === "steer" ||
      kind === "question" ||
      kind === "warn" ||
      kind === "error" ||
      kind === "child_spawn"
    ) {
      return true;
    }
    if (kind === "system") {
      const label = String(ev?.label || "").toUpperCase();
      return (
        label === "ANSWER" ||
        label === "NOTE" ||
        label === "MILESTONE" ||
        label === "INTERRUPT" ||
        label === "TIMEOUT"
      );
    }
    return false;
  }

  function eventMatchesFilter(ev, filter) {
    if (filter === "all") return true;
    return eventFilterBucket(ev) === filter;
  }

  // Escape-first lightweight Markdown renderer
  function renderMarkdown(src) {
    const lines = String(src || "").replace(/\r\n/g, "\n").split("\n");
    let out = "";
    let inCode = false;
    let codeLines = [];
    let listTag = "";
    let i = 0;

    const inline = (text) =>
      esc(text)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:]|$)/g, "$1<em>$2</em>");

    const closeList = () => {
      if (listTag) {
        out += `</${listTag}>`;
        listTag = "";
      }
    };

    const isTableSep = (line) =>
      /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
    const splitRow = (line) =>
      line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());

    while (i < lines.length) {
      const line = lines[i];

      if (line.trim().startsWith("```")) {
        if (inCode) {
          out += `<pre><code>${esc(codeLines.join("\n"))}</code></pre>`;
          codeLines = [];
          inCode = false;
        } else {
          closeList();
          inCode = true;
        }
        i += 1;
        continue;
      }

      if (inCode) {
        codeLines.push(line);
        i += 1;
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        closeList();
        const headers = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        out += `<div class="md-table-wrap"><table><thead><tr>${headers
          .map((h) => `<th>${inline(h)}</th>`)
          .join("")}</tr></thead><tbody>${rows
          .map(
            (r) =>
              `<tr>${headers
                .map((_, idx) => `<td>${inline(r[idx] ?? "")}</td>`)
                .join("")}</tr>`,
          )
          .join("")}</tbody></table></div>`;
        continue;
      }

      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        const lvl = heading[1].length;
        out += `<h${lvl}>${inline(heading[2])}</h${lvl}>`;
        i += 1;
        continue;
      }

      const ul = line.match(/^\s*[-*]\s+(.*)$/);
      if (ul) {
        if (listTag !== "ul") {
          closeList();
          out += "<ul>";
          listTag = "ul";
        }
        out += `<li>${inline(ul[1])}</li>`;
        i += 1;
        continue;
      }

      const ol = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ol) {
        if (listTag !== "ol") {
          closeList();
          out += "<ol>";
          listTag = "ol";
        }
        out += `<li>${inline(ol[1])}</li>`;
        i += 1;
        continue;
      }

      closeList();
      if (line.trim()) {
        out += `<p>${inline(line)}</p>`;
      }
      i += 1;
    }

    if (inCode) {
      out += `<pre><code>${esc(codeLines.join("\n"))}</code></pre>`;
    }
    closeList();
    return out;
  }

  // -------------------------------------------------------------------------
  // Toast & Clipboard (with sandboxed iframe textarea fallback)
  // -------------------------------------------------------------------------
  let toastTimer = null;
  function hideUndoToast() {
    if (state.undoToastState?.timer) {
      clearTimeout(state.undoToastState.timer);
    }
    state.undoToastState = null;
    const el = $("swarm-toast");
    if (el) {
      el.classList.add("hidden");
      el.innerHTML = "";
    }
  }

  function toast(message, { durationMs = 2400 } = {}) {
    hideUndoToast();
    const el = $("toast");
    if (!el) return;
    el.textContent = message;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
  }

  function showSwarmToast(message, { actionLabel = "", agentId = "", prevEnabled = null, durationMs = 3600 } = {}) {
    clearTimeout(toastTimer);
    $("toast")?.classList.add("hidden");
    hideUndoToast();
    const el = $("swarm-toast");
    if (!el) {
      toast(message);
      return;
    }
    const actionHtml = actionLabel
      ? `<button type="button" class="swarm-toast-undo" data-testid="swarm-toast-undo" data-undo-agent="${esc(agentId)}">${esc(actionLabel)}</button>`
      : "";
    el.innerHTML = `<span class="swarm-toast-msg">${esc(message)}</span>${actionHtml}`;
    el.classList.remove("hidden");
    const timer = setTimeout(() => {
      hideUndoToast();
    }, durationMs);
    state.undoToastState = actionLabel
      ? { agentId, prevEnabled, timer }
      : { agentId: "", prevEnabled: null, timer };
  }

  function showUndoToast({ message, agentId, prevEnabled }) {
    showSwarmToast(message, {
      actionLabel: "Undo",
      agentId,
      prevEnabled,
      durationMs: 4000,
    });
  }

  async function copyText(text, label = "Copied", { silent = false } = {}) {
    const str = String(text ?? "");
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        if (!silent) toast(label);
        return true;
      }
    } catch {
      // Fall through to textarea fallback
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (!silent) toast(ok ? label : "Clipboard unavailable");
      return Boolean(ok);
    } catch {
      if (!silent) toast("Clipboard unavailable");
      return false;
    }
  }

  function updateLiveIndicator() {
    const pill = $("live-pill");
    const label = $("live-label");
    if (state.lastOk > 0 && Date.now() - state.lastOk <= POLL_STALE_MS) {
      pill.classList.remove("stale", "polling");
      label.textContent = "Live";
      pill.title = "Live updates active";
    } else {
      pill.classList.remove("polling");
      pill.classList.add("stale");
      label.textContent = "Reconnecting";
      pill.title = "Reconnecting to External Swarm sidecar...";
    }
  }

  // -------------------------------------------------------------------------
  // Tab & View Navigation
  // -------------------------------------------------------------------------
  function switchTab(tabName) {
    if (!VALID_TABS.has(tabName)) return;
    state.activeTab = tabName;

    document.querySelectorAll(".tabs .tab[data-tab]").forEach((btn) => {
      const on = btn.dataset.tab === tabName;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
    });

    for (const name of VALID_TABS) {
      const panel = $(`tab-${name}`);
      if (panel) panel.classList.toggle("hidden", name !== tabName);
    }

    const toolbar = $("board-toolbar");
    if (toolbar) {
      toolbar.classList.toggle("hidden", tabName !== "overview" && tabName !== "tree");
    }

    if (tabName !== "graph") {
      stopReplayPlayback();
    }

    renderAgentFilterBanner();
    renderActiveBoardTab({ force: true });
  }

  function showBoard() {
    state.view = "board";
    state.selectedRunId = null;
    state.detailRun = null;
    state.detailParent = null;
    state.detailChildren = [];
    state.detailTreeNode = null;
    state.detailEvents = [];
    state.detailTotalEvents = 0;
    state.detailDensity = "detailed";
    state.renderedFilteredSigs = [];
    state.renderedCoalescedKeys = [];
    state.renderedFilter = "all";
    state.renderedDensity = "detailed";
    state.renderedQuestionKey = "";
    state.detailKey = "";
    state.expandedEvents.clear();
    state.expandedTools.clear();
    state.expandedChatter.clear();
    state.renderedCollapsibleText.clear();
    state.hostContextOpen = false;
    if ($("timeline")) $("timeline").innerHTML = "";
    $("btn-toggle-all-events")?.classList.add("hidden");
    $("timeline-empty")?.classList.add("hidden");
    $("timeline-cap-banner")?.classList.add("hidden");
    $("detail-diagnosis-card")?.classList.add("hidden");
    $("steer-unreachable-banner")?.classList.add("hidden");
    closeExportModal();
    $("view-detail").classList.add("hidden");
    $("view-board").classList.remove("hidden");
    $("btn-jump-latest").classList.add("hidden");
    switchTab(state.activeTab);
  }

  async function openRunDetail(runId) {
    if (!runId) return;
    stopReplayPlayback();
    closeExportModal();
    state.runsReqSeq += 1;
    state.view = "detail";
    state.selectedRunId = runId;
    state.detailEventFilter = "all";
    state.detailDensity = "detailed";
    state.detailEvents = [];
    state.detailTotalEvents = 0;
    state.renderedFilteredSigs = [];
    state.renderedCoalescedKeys = [];
    state.renderedFilter = "all";
    state.renderedDensity = "detailed";
    state.renderedQuestionKey = "";
    state.detailKey = "";
    state.expandedEvents.clear();
    state.expandedTools.clear();
    state.expandedChatter.clear();
    state.renderedCollapsibleText.clear();
    state.hostContextOpen = false;
    if ($("timeline")) $("timeline").innerHTML = "";
    $("btn-toggle-all-events")?.classList.add("hidden");
    $("timeline-empty")?.classList.add("hidden");
    $("timeline-cap-banner")?.classList.add("hidden");
    $("detail-diagnosis-card")?.classList.add("hidden");
    $("steer-unreachable-banner")?.classList.add("hidden");
    $("prompt-section").open = false;
    if ($("detail-changed-files")) $("detail-changed-files").open = false;
    $("followup-prompt").value = "";
    if ($("question-answer-input")) $("question-answer-input").value = "";

    const cached = state.runsById.get(runId) || state.runs.find((r) => r.runId === runId);
    const isActive = cached ? ACTIVE_STATUSES.has(cached.status) : true;
    state.autoFollow = isActive;
    $("toggle-follow").checked = isActive;

    if (cached) {
      state.detailRun = cached;
      state.detailParent = cached.parentRunId ? state.runsById.get(cached.parentRunId) || null : null;
      state.detailChildren = state.runs.filter((r) => r.parentRunId === runId);
      state.detailTreeNode = findTreeNodeById(state.tree, runId);
      renderDetailView(cached);
    }

    $("view-board").classList.add("hidden");
    $("view-detail").classList.remove("hidden");
    window.scrollTo({ top: 0 });
    await fetchRunDetail(runId, { forceRender: true });
  }

  function findTreeNodeById(nodes, targetId) {
    for (const node of nodes || []) {
      if (node.runId === targetId) return node;
      const found = findTreeNodeById(node.children, targetId);
      if (found) return found;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Filtering helpers
  // -------------------------------------------------------------------------
  function setAgentFilter(nextAgent) {
    const normalized = nextAgent && nextAgent !== "all" ? normalizeAgentKey(nextAgent) : "all";
    const resolved =
      normalized && normalized !== "all" && state.agentFilter === normalized
        ? "all"
        : normalized || "all";
    if (state.agentFilter === resolved) return;
    state.agentFilter = resolved;
    state.boardKey = "";
    state.treeKey = "";
    renderProviderStrip();
    renderAgentFilterBanner();
    renderActiveBoardTab({ force: true });
  }

  function clearAllBoardFilters() {
    state.agentFilter = "all";
    state.statusFilter = "all";
    state.search = "";
    const searchEl = $("board-search");
    if (searchEl) searchEl.value = "";
    state.boardKey = "";
    state.treeKey = "";
    renderProviderStrip();
    renderAgentFilterBanner();
    renderActiveBoardTab({ force: true });
  }

  function renderAgentFilterBanner() {
    const banner = $("agent-filter-banner");
    if (!banner) return;
    const show =
      state.agentFilter !== "all" &&
      (state.activeTab === "tree" || state.activeTab === "graph");
    banner.classList.toggle("hidden", !show);
    if (!show) {
      banner.innerHTML = "";
      delete banner.dataset.agent;
      return;
    }
    const id = state.agentFilter;
    const matchingCount = getFilteredRuns().length;
    banner.dataset.agent = id;
    banner.innerHTML = `
      <span class="provider-filter-summary">
        ${agentIconHtml(id, 13)}
        <span>Filtering by <strong>${esc(agentDisplayLabel(id))}</strong> · ${matchingCount} matching ${matchingCount === 1 ? "run" : "runs"}</span>
      </span>
      <button type="button" class="provider-filter-clear" data-clear-agent-filter="1" data-testid="agent-filter-banner-clear" title="Clear AI filter">Clear ×</button>
    `;
  }

  function runMatchesFilter(run) {
    if (state.agentFilter !== "all" && normalizeAgentKey(run.agent) !== state.agentFilter) {
      return false;
    }
    if (state.statusFilter !== "all" && statusCategory(run.status) !== state.statusFilter) {
      return false;
    }
    const q = state.search.trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      run.title,
      run.agent,
      run.resolvedModel,
      run.model,
      run.mode,
      run.caller,
      run.lastEvent,
      run.cwd,
      run.runId,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  }

  function getFilteredRuns() {
    return state.runs.filter(runMatchesFilter);
  }

  function hasActiveBoardFilter() {
    return state.agentFilter !== "all" || state.statusFilter !== "all" || Boolean(state.search.trim());
  }

  function filterTreeNodes(nodes) {
    const out = [];
    for (const node of nodes || []) {
      const selfMatches = runMatchesFilter(node.run);
      const filteredChildren = filterTreeNodes(node.children);
      if (selfMatches || filteredChildren.length > 0) {
        out.push({
          ...node,
          children: filteredChildren,
          _filterContextOnly: !selfMatches,
        });
      }
    }
    return out;
  }

  function getFilteredTreeRoots() {
    if (!hasActiveBoardFilter()) return state.tree;
    return filterTreeNodes(state.tree);
  }

  function countTreeNodes(nodes) {
    let count = 0;
    for (const n of nodes || []) {
      count += 1 + countTreeNodes(n.children);
    }
    return count;
  }

  // -------------------------------------------------------------------------
  // Overview Tab Rendering
  // -------------------------------------------------------------------------
  function renderOverviewMetrics() {
    const el = $("overview-metrics");
    if (!el) return;
    if (state.runs.length === 0) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }
    let totalTokens = 0;
    let totalCost = 0;
    for (const t of state.tree) {
      totalTokens += Number(t.totalTokens || 0);
      totalCost += Number(t.totalCostUsd || 0);
    }
    el.classList.remove("hidden");
    el.innerHTML = `
      <div class="ov-metric"><span class="ov-metric-k">Active</span><span class="ov-metric-v">${state.summary.running ?? 0}</span></div>
      <div class="ov-metric"><span class="ov-metric-k">Call Trees</span><span class="ov-metric-v">${state.tree.length}</span></div>
      <div class="ov-metric"><span class="ov-metric-k">Tokens</span><span class="ov-metric-v">${esc(fmtTokens(totalTokens))}</span></div>
      <div class="ov-metric"><span class="ov-metric-k">Est. Cost</span><span class="ov-metric-v">${esc(totalCost > 0 ? fmtCost(totalCost) : "$0.000")}</span></div>
    `;
  }

  function renderActiveWorkstreams(visible = getFilteredRuns()) {
    const el = $("overview-active");
    if (!el) return false;
    if (state.statusFilter !== "all") {
      el.classList.add("hidden");
      el.innerHTML = "";
      return false;
    }
    const activeRuns = visible.filter((r) => ACTIVE_STATUSES.has(r.status));
    if (activeRuns.length === 0 || activeRuns.length === visible.length) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return false;
    }
    el.classList.remove("hidden");
    const rows = activeRuns.map((run) => {
      const route = `${callerLabel(run.caller)} -> ${agentShortLabel(run.agent)}`;
      const needsInputBadge = run.needsInput
        ? `<span class="badge badge-needs-input" data-testid="badge-needs-input">Needs Input</span>`
        : "";
      return `
        <div class="active-row ${run.needsInput ? "is-needs-input" : ""}" data-run-id="${esc(run.runId)}" tabindex="0" role="button">
          <div class="active-row-main">
            <div class="active-row-top">
              <span class="st-indicator"><span class="st-spinner"></span></span>
              ${agentBadgeHtml(run.agent, { text: route, size: 12 })}
              <span class="badge badge-depth">D${esc(finiteNumOrZero(run.depth))}</span>
              ${needsInputBadge}
              <span class="active-row-title">${esc(run.title || run.runId)}</span>
            </div>
            <div class="card-activity animate-shimmer-text" ${shimmerStyle()}>${esc(run.lastEvent || statusLabel(run.status))}</div>
          </div>
          <div class="active-row-actions">
            <span class="live-duration mono" data-started-at="${esc(finiteNumOrEmpty(run.startedAt))}">${fmtDuration(runElapsedMs(run))}</span>
            <button type="button" class="danger-btn xs" data-kill-id="${esc(run.runId)}">Kill</button>
          </div>
        </div>
      `;
    });
    el.innerHTML = `<div class="section-heading">Active Workstreams (${activeRuns.length})</div><div class="active-strip">${rows.join("")}</div>`;
    return true;
  }

  function renderRunCardHtml(run) {
    const active = ACTIVE_STATUSES.has(run.status);
    const cat = statusCategory(run.status);
    const cardClass = [
      active
        ? "is-active"
        : cat === "failed"
          ? "is-failed"
          : cat === "stopped"
            ? "is-stopped"
            : "",
      run.needsInput ? "is-needs-input" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const statusPillHtml =
      cat === "stopped" || cat === "failed"
        ? `<span class="badge badge-status ${cat}">${esc(statusLabel(run.status))}</span>`
        : "";
    const needsInputPillHtml = run.needsInput
      ? `<span class="badge badge-needs-input" data-testid="badge-needs-input">Needs Input</span>`
      : "";
    const worktreePillHtml =
      run.worktree?.branch && !run.worktree.cleaned
        ? `<span class="badge badge-worktree" title="Worktree: ${esc(run.worktree.branch)}">wt</span>`
        : "";
    const modeClass = String(run.mode || "").includes("full")
      ? "danger"
      : String(run.mode || "").startsWith("write")
        ? "write"
        : "";
    const indicatorHtml = active
      ? `<span class="st-indicator" title="${esc(statusLabel(run.status))}"><span class="st-spinner"></span></span>`
      : `<span class="st-indicator" title="${esc(statusLabel(run.status))}"><span class="st-dot ${esc(run.status)}"></span></span>`;
    const durationHtml = active
      ? `<span class="live-duration" data-started-at="${esc(finiteNumOrEmpty(run.startedAt))}">${fmtDuration(runElapsedMs(run))}</span>`
      : `<span>${fmtDuration(runElapsedMs(run))}</span>`;
    const usageText = fmtUsageBrief(run.usage);
    const costText = fmtCost(run.costUsd);
    const childCount = Array.isArray(run.childRunIds) ? run.childRunIds.length : 0;

    const metrics = [
      `<span class="metric-item"><strong>${esc(finiteNumOrZero(run.toolCount))}</strong> tools</span>`,
      `<span class="metric-item"><strong>${esc(finiteNumOrZero(run.eventCount))}</strong> events</span>`,
    ];
    if (childCount > 0) {
      metrics.push(`<span class="metric-item"><strong>${childCount}</strong> child${childCount === 1 ? "" : "ren"}</span>`);
    }
    if (usageText) {
      metrics.push(`<span class="metric-item" title="${esc(fmtUsageDetail(run.usage))}">${esc(usageText)}</span>`);
    }
    if (costText) {
      metrics.push(`<span class="metric-item"><strong>${esc(costText)}</strong></span>`);
    }
    if (run.startedAt) {
      metrics.push(`<span class="metric-item" title="Started ${esc(fmtFull(run.startedAt))}">${esc(fmtStarted(run.startedAt))}</span>`);
    }

    const footActionHtml = active
      ? `<button type="button" class="danger-btn xs card-kill" data-kill-id="${esc(run.runId)}" title="Kill running subagent">Kill</button>`
      : cat === "failed" || cat === "stopped"
        ? `<button type="button" class="ghost-btn xs card-rerun" data-rerun-id="${esc(run.runId)}" data-testid="card-rerun-${esc(run.runId)}" title="Re-run with the same settings and prompt">Re-run</button>`
        : "";

    const shimmerCls = active ? "animate-shimmer-text" : "";
    const shimmerAttr = active ? shimmerStyle() : "";

    return `
      <article class="run-card ${cardClass}" role="listitem" tabindex="0" data-run-id="${esc(run.runId)}">
        <div class="card-top">
          <div class="card-badges">
            ${indicatorHtml}
            ${agentBadgeHtml(run.agent, { size: 12 })}
            <span class="badge badge-model" title="${esc(modelBadgeText(run))}">${esc(modelBadgeText(run))}</span>
            ${serviceTierBadgeHtml(run)}
            ${run.contextWindow ? `<span class="badge badge-context" title="Context window: ${esc(run.contextWindow)}">${esc(run.contextWindow)} ctx</span>` : ""}
            <span class="badge badge-mode ${modeClass}">${esc(run.mode || "readonly")}</span>
            ${needsInputPillHtml}
            ${worktreePillHtml}
            ${statusPillHtml}
            ${run.caller ? callerBadgeHtml(run.caller) : ""}
            ${finiteNumOrZero(run.depth) > 0 ? `<span class="badge badge-depth">D${esc(finiteNumOrZero(run.depth))}</span>` : ""}
          </div>
          <div class="card-right">
            ${durationHtml}
            <svg class="icon card-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6 3.5 10.5 8 6 12.5"/>
            </svg>
          </div>
        </div>
        <h2 class="card-title">${esc(run.title || run.runId)}</h2>
        <div class="card-activity ${shimmerCls}" ${shimmerAttr} title="${esc(run.lastEvent || "")}">${esc(run.lastEvent || statusLabel(run.status))}</div>
        <div class="card-foot">
          <div class="card-metrics">${metrics.join("")}</div>
          ${footActionHtml}
        </div>
      </article>
    `;
  }

  function activeConversationScope() {
    return state.scope === "chat" && state.conversationId ? state.conversationId : "";
  }

  function renderScopeBar() {
    const bar = $("scope-bar");
    if (!bar) return;
    if (!state.conversationId) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    bar.querySelectorAll(".scope-btn[data-scope]").forEach((btn) => {
      const active = btn.dataset.scope === state.scope;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    const badge = $("scope-other-badge");
    if (badge) {
      const showOther = state.scope === "chat" && state.otherRunsCount > 0;
      badge.classList.toggle("hidden", !showOther);
      if (showOther) {
        badge.textContent = `+${state.otherRunsCount}`;
      }
    }
  }

  function switchScope(nextScope) {
    const normalized = nextScope === "all" || !state.conversationId ? "all" : "chat";
    if (state.scope === normalized) return;
    state.scope = normalized;
    state.lastSig = "";
    state.boardKey = "";
    state.treeKey = "";
    renderScopeBar();
    void fetchRuns({ force: true }).finally(() => {
      scheduleNextPoll();
    });
  }

  function syncAgentsFromSettings(settings) {
    if (!settings || !Array.isArray(state.agents) || state.agents.length === 0) return;
    const enabled = settings.enabledAgents || {};
    const source = settings.enabledAgentsSource || {};
    const overrides = settings.agentOverrides || {};
    for (const agent of state.agents) {
      if (state.inFlightAgentToggles.has(agent.id)) continue;
      if (typeof enabled[agent.id] === "boolean") {
        agent.enabled = enabled[agent.id];
      }
      if (typeof source[agent.id] === "string") {
        agent.enabledSource = source[agent.id];
      }
      if (overrides && typeof overrides === "object") {
        const ov = overrides[agent.id] ? { ...overrides[agent.id] } : {};
        agent.override = ov;
        agent.defaultEffort = ov.defaultEffort || null;
        agent.defaultServiceTier = ov.defaultServiceTier || null;
        if (ov.defaultModel) {
          agent.defaultModel = ov.defaultModel;
          agent.defaultModelSource = "override";
        } else if (agent.defaultModelSource === "override") {
          agent.defaultModelSource = agent.defaultModel ? "cli" : null;
        }
      }
    }
    state.agentMap = new Map(state.agents.map((a) => [a.id, a]));
  }

  function normalizeHostContextSources(raw, fallback) {
    const prev = fallback || {
      workspaceInstructions: true,
      hostMemory: true,
      sessionHistory: true,
      siblingRuns: true,
    };
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      workspaceInstructions:
        typeof src.workspaceInstructions === "boolean"
          ? src.workspaceInstructions
          : prev.workspaceInstructions !== false,
      hostMemory:
        typeof src.hostMemory === "boolean"
          ? src.hostMemory
          : prev.hostMemory !== false,
      sessionHistory:
        typeof src.sessionHistory === "boolean"
          ? src.sessionHistory
          : prev.sessionHistory !== false,
      siblingRuns:
        typeof src.siblingRuns === "boolean"
          ? src.siblingRuns
          : prev.siblingRuns !== false,
    };
  }

  function applySettings(settings, { fromCapabilities = false, forceTimeout = false } = {}) {
    if (!settings || typeof settings !== "object") return;
    const nextProvSig = computeProviderSettingsSig(settings);
    const prevProvSig = state.providerSettingsSig;
    const prevEnabledAgents = state.settings.enabledAgents || {};
    const mergedEnabledAgents = settings.enabledAgents
      ? { ...settings.enabledAgents }
      : { ...prevEnabledAgents };
    for (const id of state.inFlightAgentToggles) {
      if (typeof prevEnabledAgents[id] === "boolean") {
        mergedEnabledAgents[id] = prevEnabledAgents[id];
      }
    }
    const preserveInFlightTimeout = state.timeoutSettingsInFlight > 0 && !forceTimeout;
    const nextAutoTimeout = preserveInFlightTimeout
      ? state.settings.autoTimeoutEnabled
      : settings.autoTimeoutEnabled !== false;
    const nextDefaultTimeoutSec = preserveInFlightTimeout
      ? state.settings.defaultTimeoutSec
      : Number.isFinite(Number(settings.defaultTimeoutSec)) && Number(settings.defaultTimeoutSec) > 0
        ? Number(settings.defaultTimeoutSec)
        : 3600;
    const nextEffectiveTimeoutSec = preserveInFlightTimeout
      ? state.settings.effectiveTimeoutSec
      : settings.effectiveTimeoutSec ?? (nextAutoTimeout ? nextDefaultTimeoutSec : null);
    const nextEnvLockedTimeoutSource = preserveInFlightTimeout
      ? state.settings.envLockedTimeoutSource ?? null
      : typeof settings.envLockedTimeoutSource === "string" && settings.envLockedTimeoutSource.trim()
        ? settings.envLockedTimeoutSource.trim()
        : null;
    const incomingEnvOverrides = settings.envOverrides || { autoTimeout: null, defaultTimeoutSec: null };
    const nextEnvOverrides = preserveInFlightTimeout
      ? {
          ...incomingEnvOverrides,
          autoTimeout: state.settings.envOverrides?.autoTimeout ?? null,
          defaultTimeoutSec: state.settings.envOverrides?.defaultTimeoutSec ?? null,
        }
      : incomingEnvOverrides;
    state.settings = {
      autoTimeoutEnabled: nextAutoTimeout,
      defaultTimeoutSec: nextDefaultTimeoutSec,
      effectiveTimeoutSec: nextEffectiveTimeoutSec,
      envLockedTimeoutSource: nextEnvLockedTimeoutSource,
      claudeContextWindow:
        typeof settings.claudeContextWindow === "string" && settings.claudeContextWindow.trim()
          ? settings.claudeContextWindow.trim()
          : "1m",
      codexContextWindow:
        Number.isFinite(Number(settings.codexContextWindow)) && Number(settings.codexContextWindow) >= 0
          ? Number(settings.codexContextWindow)
          : 666000,
      codexAutoCompactTokens:
        Number.isFinite(Number(settings.codexAutoCompactTokens)) && Number(settings.codexAutoCompactTokens) >= 0
          ? Number(settings.codexAutoCompactTokens)
          : 580000,
      defaultFullAccess: settings.defaultFullAccess !== false,
      claudeChromeEnabled: settings.claudeChromeEnabled !== false,
      enableOfficialPlugins: settings.enableOfficialPlugins !== false,
      hostContextEnabled:
        typeof settings.hostContextEnabled === "boolean"
          ? settings.hostContextEnabled
          : state.settings.hostContextEnabled !== false,
      hostContextSource:
        typeof settings.hostContextSource === "string" && settings.hostContextSource.trim()
          ? settings.hostContextSource.trim()
          : state.settings.hostContextSource || "default",
      hostContextSources: normalizeHostContextSources(
        settings.hostContextSources,
        state.settings.hostContextSources,
      ),
      enabledAgents: mergedEnabledAgents,
      enabledAgentsSource: settings.enabledAgentsSource
        ? { ...settings.enabledAgentsSource }
        : state.settings.enabledAgentsSource || {},
      agentOverrides: settings.agentOverrides ? { ...settings.agentOverrides } : state.settings.agentOverrides || {},
      envOverrides: nextEnvOverrides,
    };
    syncAgentsFromSettings(state.settings);
    renderTimeoutControl();
    renderProviderUiAll({ preserveInputs: true });

    if (nextProvSig && nextProvSig !== prevProvSig) {
      state.providerSettingsSig = nextProvSig;
      if (!fromCapabilities && state.inFlightAgentToggles.size === 0) {
        void fetchCapabilities({ refresh: true });
      }
    }
  }

  function renderTimeoutControl() {
    const toggle = $("toggle-auto-timeout");
    const select = $("select-default-timeout");
    const badge = $("timeout-unlimited-badge");
    if (!toggle || !select || !badge) return;

    const s = state.settings;
    const enabled = s.autoTimeoutEnabled !== false;
    const sec = s.defaultTimeoutSec || 3600;
    const envLockedToggle = s.envOverrides?.autoTimeout !== null && s.envOverrides?.autoTimeout !== undefined;
    const envLockedDuration = s.envOverrides?.defaultTimeoutSec !== null && s.envOverrides?.defaultTimeoutSec !== undefined;
    const toggleLockVar =
      s.envLockedTimeoutSource === "EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC"
        ? "EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC"
        : "EXTERNAL_SWARM_AUTO_TIMEOUT";

    toggle.checked = enabled;
    toggle.disabled = envLockedToggle;

    const presets = [1800, 3600, 7200, 14400];
    const hasCustom = !presets.includes(sec);
    const existingCustom = select.querySelector("option[data-custom='1']");
    if (hasCustom) {
      if (existingCustom) {
        existingCustom.value = String(sec);
        existingCustom.textContent = fmtTimeoutSec(sec);
      } else {
        const opt = document.createElement("option");
        opt.value = String(sec);
        opt.textContent = fmtTimeoutSec(sec);
        opt.dataset.custom = "1";
        select.appendChild(opt);
      }
    } else if (existingCustom) {
      existingCustom.remove();
    }
    select.value = String(sec);
    select.disabled = !enabled || envLockedDuration;
    select.classList.toggle("hidden", !enabled);
    badge.classList.toggle("hidden", enabled);

    const switchLabel = toggle.closest(".timeout-switch");
    if (switchLabel) {
      switchLabel.title = envLockedToggle
        ? `Controlled by ${toggleLockVar} environment variable`
        : enabled
          ? `Auto-stop active (${fmtTimeoutSec(sec)}). Turn off for unlimited runtime.`
          : "Auto-stop disabled (unlimited runtime). Turn on to re-enable auto-stop.";
    }
    select.title = envLockedDuration
      ? "Controlled by EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC environment variable"
      : `Default auto-stop timeout (${fmtTimeoutSec(sec)})`;
    badge.title = envLockedToggle && !enabled
      ? `Auto-stop disabled by ${toggleLockVar} environment variable (unlimited runtime)`
      : "Auto-stop disabled: subagents run indefinitely until completion or manual kill";

    const spawnTimeoutSel = $("spawn-timeout");
    if (spawnTimeoutSel && spawnTimeoutSel.options[0]) {
      spawnTimeoutSel.options[0].textContent = enabled
        ? `Default (${fmtTimeoutSec(sec)})`
        : "Default (∞ Unlimited)";
    }
  }

  function renderHeaderCountsAndButtons() {
    renderScopeBar();
    renderTimeoutControl();
    renderProvidersHeaderButton();
    const s = state.summary;
    $("count-total").textContent = String(s.total ?? 0);
    $("count-running").textContent = String(s.running ?? 0);
    $("count-done").textContent = String(s.done ?? 0);
    const stoppedEl = $("count-stopped");
    if (stoppedEl) stoppedEl.textContent = String(s.stopped ?? 0);
    $("count-failed").textContent = String(s.failed ?? 0);

    const finishedCount = (s.done ?? 0) + (s.stopped ?? 0) + (s.failed ?? 0);
    const clearBtn = $("btn-clear");
    clearBtn.disabled = finishedCount === 0;
    const scopeHint = activeConversationScope() ? " in this chat" : "";
    clearBtn.title =
      finishedCount > 0
        ? `Clear ${finishedCount} finished run${finishedCount === 1 ? "" : "s"}${scopeHint}`
        : `No finished runs to clear${scopeHint}`;

    document.querySelectorAll(".stat-pill").forEach((btn) => {
      const isSelected = btn.dataset.filter === state.statusFilter;
      btn.classList.toggle("active", isSelected);
      btn.setAttribute("aria-pressed", String(isSelected));
    });
  }

  function renderOverview({ force = false } = {}) {
    const visible = getFilteredRuns();
    const sig =
      `${state.scope}|${state.otherRunsCount}|${state.statusFilter}|${state.agentFilter}|${state.search}|${state.providerSettingsSig}|` +
      visible
        .map(
          (r) =>
            `${r.runId}:${r.status}:${r.updatedAt}:${r.eventCount}:${r.toolCount}:${r.effort || ""}:${r.resolvedServiceTier || r.serviceTier || ""}:${r.needsInput ? 1 : 0}:${r.pendingQuestion?.id || ""}:${r.worktree?.cleaned ? 1 : 0}:${(r.changedFiles || []).length}:${r.lastEvent}:${(r.childRunIds || []).length}`,
        )
        .join(";");

    if (!force && sig === state.boardKey) return;
    state.boardKey = sig;

    renderProviderStrip();
    renderOverviewMetrics();
    const showActiveStrip = renderActiveWorkstreams(visible);
    const listHeading = $("runs-list-heading");
    if (listHeading) {
      const showHeading = showActiveStrip && visible.length > 0;
      listHeading.classList.toggle("hidden", !showHeading);
      if (showHeading) {
        listHeading.textContent = `All Runs (${visible.length})`;
      }
    }

    const listEl = $("runs-list");
    const emptyEl = $("empty-state");
    const viewAllBtn = $("btn-empty-view-all");
    const clearFiltersBtn = $("btn-empty-clear-filters");

    if (visible.length === 0) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
      if (state.runs.length === 0) {
        if (clearFiltersBtn) clearFiltersBtn.classList.add("hidden");
        if (activeConversationScope()) {
          $("empty-title").textContent = "No external subagents in this chat yet";
          $("empty-body").innerHTML =
            state.otherRunsCount > 0
              ? `Subagents launched in this Antigravity chat appear here isolated from other chats. There ${state.otherRunsCount === 1 ? "is" : "are"} <strong>${state.otherRunsCount}</strong> run${state.otherRunsCount === 1 ? "" : "s"} in other chats.`
              : "Subagents dispatched from this Antigravity chat via <code>delegate.mjs</code>, MCP, or Spawn appear here live with isolated task trees.";
          if (viewAllBtn) {
            const showSwitch = state.otherRunsCount > 0;
            viewAllBtn.classList.toggle("hidden", !showSwitch);
            if (showSwitch) {
              viewAllBtn.textContent = `View all chats (${state.otherRunsCount})`;
            }
          }
        } else {
          $("empty-title").textContent = "No external subagents yet";
          $("empty-body").innerHTML =
            "Subagents dispatched via Antigravity, MCP, or <code>delegate.mjs</code> (Claude, Codex, AGY, MiniMax, DSH, Kimi, Grok) appear here live with multi-level call trees and real-time timelines.";
          if (viewAllBtn) viewAllBtn.classList.add("hidden");
        }
      } else {
        $("empty-title").textContent = "No matching subagents";
        $("empty-body").textContent =
          state.agentFilter !== "all"
            ? `No runs match the ${agentDisplayLabel(state.agentFilter)} filter and current criteria.`
            : "Try clearing the search query or switching status filter.";
        if (viewAllBtn) viewAllBtn.classList.add("hidden");
        if (clearFiltersBtn) clearFiltersBtn.classList.toggle("hidden", !hasActiveBoardFilter());
      }
      return;
    }

    if (viewAllBtn) viewAllBtn.classList.add("hidden");
    if (clearFiltersBtn) clearFiltersBtn.classList.add("hidden");
    emptyEl.classList.add("hidden");
    listEl.innerHTML = visible.map(renderRunCardHtml).join("");
  }

  // -------------------------------------------------------------------------
  // Tree Tab Rendering
  // -------------------------------------------------------------------------
  function nodeOrDescendantMatches(node) {
    if (runMatchesFilter(node.run)) return true;
    return (node.children || []).some(nodeOrDescendantMatches);
  }

  function renderTreeNodeHtml(node, depth = 0) {
    if (!nodeOrDescendantMatches(node)) return "";
    const r = node.run;
    const active = ACTIVE_STATUSES.has(r.status);
    const cat = statusCategory(r.status);
    const cardClass = [
      active
        ? "is-active"
        : cat === "failed"
          ? "is-failed"
          : cat === "stopped"
            ? "is-stopped"
            : "",
      r.needsInput ? "is-needs-input" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const statusPillHtml =
      cat === "stopped" || cat === "failed"
        ? `<span class="badge badge-status ${cat}">${esc(statusLabel(r.status))}</span>`
        : "";
    const needsInputPillHtml = r.needsInput
      ? `<span class="badge badge-needs-input" data-testid="badge-needs-input">Needs Input</span>`
      : "";
    const worktreePillHtml =
      r.worktree?.branch && !r.worktree.cleaned
        ? `<span class="badge badge-worktree" title="Worktree: ${esc(r.worktree.branch)}">wt</span>`
        : "";
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const isCollapsed = state.collapsedNodes.has(r.runId);
    const hasActiveSubtree = active || (node.activeDescendantCount || 0) > 0;

    const toggleHtml = hasChildren
      ? `<button type="button" class="tree-toggle" data-tree-toggle="${esc(r.runId)}" aria-expanded="${String(!isCollapsed)}" title="${isCollapsed ? "Expand children" : "Collapse children"}">
           <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>
         </button>`
      : `<span class="tree-leaf-spacer" aria-hidden="true"></span>`;

    const indicatorHtml = active
      ? `<span class="st-indicator"><span class="st-spinner"></span></span>`
      : `<span class="st-indicator"><span class="st-dot ${esc(r.status)}"></span></span>`;

    const rollupParts = [`${fmtDuration(runElapsedMs(r))}`];
    if (node.descendantCount > 0) {
      rollupParts.push(`${node.descendantCount} desc`);
    }
    if (node.totalTokens > 0) {
      rollupParts.push(`${fmtTokens(node.totalTokens)} tok`);
    }
    if (node.totalCostUsd > 0) {
      rollupParts.push(fmtCost(node.totalCostUsd));
    }

    const actions = [
      `<button type="button" class="ghost-btn xs" data-inspect-id="${esc(r.runId)}">Inspect</button>`,
      `<button type="button" class="ghost-btn xs" data-spawn-parent="${esc(r.runId)}">+ Child</button>`,
    ];
    if (!active && r.sessionId) {
      const disabledAgent = isAgentDisabled(r.agent);
      const fuTitle = disabledAgent
        ? `${agentDisplayLabel(r.agent)} is disabled. Re-enable in AI Providers to send follow-ups.`
        : "Resume this session with a follow-up";
      actions.push(
        `<button type="button" class="ghost-btn xs" data-followup-id="${esc(r.runId)}"${disabledAgent ? " disabled" : ""} title="${esc(fuTitle)}">Follow-up</button>`,
      );
    }
    if (active) {
      actions.push(`<button type="button" class="danger-btn xs" data-kill-id="${esc(r.runId)}">Kill</button>`);
    }
    if (hasChildren && hasActiveSubtree) {
      actions.push(`<button type="button" class="danger-btn xs" data-kill-tree-id="${esc(r.runId)}">Kill Tree</button>`);
    }

    const childrenHtml =
      hasChildren && !isCollapsed
        ? `<div class="tree-children" role="group">${node.children.map((c) => renderTreeNodeHtml(c, depth + 1)).join("")}</div>`
        : "";

    const shimmerCls = active ? "animate-shimmer-text" : "";
    const shimmerAttr = active ? shimmerStyle() : "";

    return `
      <div class="tree-node" role="treeitem" aria-expanded="${hasChildren ? String(!isCollapsed) : "false"}" data-tree-run-id="${esc(r.runId)}">
        <div class="tree-card ${cardClass}" tabindex="0" data-run-id="${esc(r.runId)}">
          <div class="tree-card-head">
            <div class="tree-card-left">
              ${toggleHtml}
              ${indicatorHtml}
              <span class="badge badge-depth">D${esc(finiteNumOrZero(r.depth ?? depth))}</span>
              ${agentBadgeHtml(r.agent, { size: 12 })}
              ${serviceTierBadgeHtml(r)}
              ${r.caller ? callerBadgeHtml(r.caller) : ""}
              <span class="badge badge-mode">${esc(r.mode || "readonly")}</span>
              ${needsInputPillHtml}
              ${worktreePillHtml}
              ${statusPillHtml}
            </div>
            <span class="card-right">${esc(rollupParts.join(" · "))}</span>
          </div>
          <div class="card-title">${esc(r.title || r.runId)}</div>
          <div class="card-activity ${shimmerCls}" ${shimmerAttr}>${esc(r.lastEvent || statusLabel(r.status))}</div>
          <div class="card-foot">
            <span class="mono">${esc(r.runId)}</span>
            <div class="tree-actions">${actions.join("")}</div>
          </div>
        </div>
        ${childrenHtml}
      </div>
    `;
  }

  function renderTree({ force = false } = {}) {
    const visibleRoots = state.tree.filter(nodeOrDescendantMatches);
    const collapsedSig = [...state.collapsedNodes].sort().join(",");
    const sig =
      `${state.statusFilter}|${state.agentFilter}|${state.search}|${collapsedSig}|${state.providerSettingsSig}|` +
      state.runs
        .map(
          (r) =>
            `${r.runId}:${r.status}:${r.updatedAt}:${r.effort || ""}:${r.resolvedServiceTier || r.serviceTier || ""}:${r.needsInput ? 1 : 0}:${r.pendingQuestion?.id || ""}:${r.worktree?.cleaned ? 1 : 0}:${(r.changedFiles || []).length}:${r.lastEvent}:${(r.childRunIds || []).length}`,
        )
        .join(";");

    if (!force && sig === state.treeKey) return;
    state.treeKey = sig;

    const matchingRuns = getFilteredRuns().length;
    $("tree-summary-label").textContent = hasActiveBoardFilter()
      ? `${visibleRoots.length} call tree${visibleRoots.length === 1 ? "" : "s"} · ${matchingRuns}/${state.runs.length} matching`
      : `${visibleRoots.length} call tree${visibleRoots.length === 1 ? "" : "s"} · ${state.runs.length} total run${state.runs.length === 1 ? "" : "s"}`;

    const listEl = $("tree-list");
    const emptyEl = $("tree-empty");

    if (visibleRoots.length === 0) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    listEl.innerHTML = visibleRoots.map((node) => renderTreeNodeHtml(node, 0)).join("");
  }

  // -------------------------------------------------------------------------
  // Graph & Replay Tab Rendering
  // -------------------------------------------------------------------------
  function syncGraphRootOptions(treeRoots = getFilteredTreeRoots()) {
    const sel = $("graph-root-select");
    if (!sel) return;
    const prev = state.graph.selectedRootId || "all";
    const opts = [`<option value="all">All call trees (${treeRoots.length})</option>`];
    for (const root of treeRoots) {
      const r = root.run;
      const desc = countTreeNodes(root.children);
      const descLabel = desc > 0 ? ` (${1 + desc} nodes)` : "";
      opts.push(`<option value="${esc(r.runId)}">${esc(r.title || r.runId)}${esc(descLabel)}</option>`);
    }
    sel.innerHTML = opts.join("");
    if (prev === "all" || treeRoots.some((n) => n.runId === prev)) {
      sel.value = prev;
      state.graph.selectedRootId = prev;
    } else {
      sel.value = "all";
      state.graph.selectedRootId = "all";
    }
  }

  function stopReplayPlayback() {
    state.graph.playing = false;
    if (state.graph.timer) {
      clearInterval(state.graph.timer);
      state.graph.timer = null;
    }
    updateReplayButtons();
  }

  function updateReplayButtons() {
    const playBtn = $("replay-play");
    const liveBtn = $("replay-live");
    const slider = $("replay-slider");
    const total = state.graph.steps.length;
    const isLive = state.graph.replayIdx === null;

    if (liveBtn) {
      liveBtn.classList.toggle("on", isLive);
    }
    if (playBtn) {
      playBtn.innerHTML = state.graph.playing
        ? `<svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="3.5" width="3" height="9"/><rect x="9" y="3.5" width="3" height="9"/></svg>`
        : `<svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><polygon points="5,3.5 12.5,8 5,12.5"/></svg>`;
    }
    if (slider) {
      const max = Math.max(0, total - 1);
      slider.max = String(max);
      const val = isLive ? max : Math.max(0, Math.min(state.graph.replayIdx, max));
      slider.value = String(val);
      const pct = max > 0 ? Math.round((val / max) * 100) : 100;
      slider.style.setProperty("--pct", `${pct}%`);
      slider.disabled = total === 0;
    }
  }

  function setReplayStep(idx) {
    if (idx === null || idx === undefined) {
      state.graph.replayIdx = null;
      state.graph.replayAnchor = null;
      return;
    }
    const steps = state.graph.steps || [];
    if (steps.length === 0) {
      state.graph.replayIdx = null;
      state.graph.replayAnchor = null;
      return;
    }
    const clamped = Math.max(0, Math.min(Math.trunc(Number(idx) || 0), steps.length - 1));
    state.graph.replayIdx = clamped;
    const step = steps[clamped];
    state.graph.replayAnchor = step ? { runId: step.runId, kind: step.kind } : null;
  }

  function renderGraph() {
    const filteredTree = getFilteredTreeRoots();
    syncGraphRootOptions(filteredTree);
    const svgEl = $("graph-svg");
    const viewportEl = $("graph-viewport");
    const emptyEl = $("graph-empty");
    const captionEl = $("graph-caption");

    if (!window.ExternalSwarmGraph) return;

    if (filteredTree.length === 0) {
      svgEl.innerHTML = "";
      viewportEl.classList.add("hidden");
      emptyEl.classList.remove("hidden");
      emptyEl.textContent =
        state.tree.length > 0 && hasActiveBoardFilter()
          ? "No runs match the current filter."
          : "No runs to visualize in call graph yet.";
      captionEl.classList.add("hidden");
      state.graph.steps = [];
      state.graph.replayIdx = null;
      state.graph.replayAnchor = null;
      stopReplayPlayback();
      $("replay-label").textContent = state.tree.length > 0 ? "No matching runs" : "No runs";
      updateReplayButtons();
      return;
    }

    viewportEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");

    const targetRoots = window.ExternalSwarmGraph.selectRoots
      ? window.ExternalSwarmGraph.selectRoots(filteredTree, state.graph.selectedRootId)
      : filteredTree;
    const nextSteps = window.ExternalSwarmGraph.buildTimelineSteps
      ? window.ExternalSwarmGraph.buildTimelineSteps(targetRoots)
      : [];
    if (state.graph.replayIdx !== null) {
      if (nextSteps.length === 0) {
        state.graph.replayIdx = null;
        state.graph.replayAnchor = null;
        stopReplayPlayback();
      } else {
        let resolvedIdx = state.graph.replayIdx;
        if (state.graph.replayAnchor) {
          const anchoredIdx = nextSteps.findIndex(
            (st) =>
              st.runId === state.graph.replayAnchor.runId &&
              st.kind === state.graph.replayAnchor.kind,
          );
          if (anchoredIdx >= 0) {
            resolvedIdx = anchoredIdx;
          }
        }
        resolvedIdx = Math.max(0, Math.min(Math.trunc(Number(resolvedIdx) || 0), nextSteps.length - 1));
        state.graph.replayIdx = resolvedIdx;
        const anchoredStep = nextSteps[resolvedIdx];
        state.graph.replayAnchor = anchoredStep
          ? { runId: anchoredStep.runId, kind: anchoredStep.kind }
          : null;
      }
    } else {
      state.graph.replayAnchor = null;
    }

    const fitWidth = viewportEl.clientWidth ? viewportEl.clientWidth - 18 : 360;
    const res = window.ExternalSwarmGraph.renderSvgGraph({
      svgEl,
      treeRoots: filteredTree,
      selectedRootId: state.graph.selectedRootId,
      replayIdx: state.graph.replayIdx,
      zoom: state.graph.zoom,
      fitWidth,
      onSelectRun: (runId) => {
        void openRunDetail(runId);
      },
    });

    state.graph.steps = res.steps || [];
    state.graph.replayIdx = res.clampedIdx ?? null;
    if (res.activeStep) {
      state.graph.replayAnchor = { runId: res.activeStep.runId, kind: res.activeStep.kind };
    } else {
      state.graph.replayAnchor = null;
    }
    updateReplayButtons();

    if (res.activeStep && state.graph.replayIdx !== null) {
      const stepNum = state.graph.replayIdx + 1;
      const total = state.graph.steps.length;
      const verb = res.activeStep.kind === "start" ? "Spawned" : `Finished (${statusLabel(res.activeStep.run.status)})`;
      $("replay-label").innerHTML = `Step <b>${stepNum}/${total}</b> · ${esc(verb)} <b>${esc(res.activeStep.run.title || res.activeStep.runId)}</b>`;
      captionEl.classList.remove("hidden");
      captionEl.innerHTML = `<strong>${esc(res.activeStep.run.title || res.activeStep.runId)}</strong> (${esc(res.activeStep.run.agent)}) — ${esc(verb)} at ${esc(fmtTs(res.activeStep.ts) || "—")}`;
    } else {
      const shownNodes = countTreeNodes(filteredTree);
      $("replay-label").innerHTML = `<b>Live</b> · ${shownNodes} run${shownNodes === 1 ? "" : "s"} across ${filteredTree.length} tree${filteredTree.length === 1 ? "" : "s"}`;
      captionEl.classList.add("hidden");
      captionEl.textContent = "";
    }
  }

  // -------------------------------------------------------------------------
  // Raw Tab Rendering
  // -------------------------------------------------------------------------
  function syncRawRunSelect() {
    const sel = $("raw-run-select");
    if (!sel) return;
    const prev = state.raw.runId || "all";
    const opts = [`<option value="all">All runs snapshot (/api/runs)</option>`];
    for (const r of state.runs) {
      opts.push(`<option value="${esc(r.runId)}">${esc(r.title || r.runId)} (${esc(r.agent)})</option>`);
    }
    sel.innerHTML = opts.join("");
    if (prev === "all" || state.runsById.has(prev)) {
      sel.value = prev;
      state.raw.runId = prev;
    } else {
      sel.value = "all";
      state.raw.runId = "all";
    }
  }

  async function renderRaw() {
    syncRawRunSelect();
    const preEl = $("raw-json");
    const pathEl = $("raw-path");
    const sizeEl = $("raw-size");
    const kindGroup = $("raw-kind-group");

    document.querySelectorAll("#raw-kind-group .raw-btn").forEach((btn) => {
      btn.classList.toggle("on", btn.dataset.raw === state.raw.kind);
    });

    if (state.raw.runId === "all") {
      if (kindGroup) kindGroup.style.opacity = "0.5";
      const payload = {
        summary: state.summary,
        runs: state.runs,
        tree: state.tree,
      };
      const text = JSON.stringify(payload, null, 2);
      if (preEl.textContent !== text) preEl.textContent = text;
      pathEl.textContent = state.runsDir || "/api/runs";
      sizeEl.textContent = `${state.runs.length} runs · ${text.length} chars`;
      return;
    }

    if (kindGroup) kindGroup.style.opacity = "1";
    const runId = state.raw.runId;
    let entry = state.raw.cache.get(runId);
    const latestMeta = state.runsById.get(runId);

    if (!entry || (latestMeta && entry.updatedAt !== latestMeta.updatedAt)) {
      try {
        const data = await apiFetch(`/api/runs/${encodeURIComponent(runId)}?maxEvents=1500`, { method: "GET" });
        entry = {
          run: data.run,
          events: data.events || [],
          updatedAt: data.run?.updatedAt || Date.now(),
        };
        state.raw.cache.set(runId, entry);
      } catch {
        entry = entry || { run: latestMeta || {}, events: [], updatedAt: 0 };
      }
    }

    if (state.activeTab !== "raw" || state.raw.runId !== runId) return;

    const text =
      state.raw.kind === "events"
        ? entry.events.map((ev) => JSON.stringify(ev)).join("\n")
        : JSON.stringify(entry.run, null, 2);
    const shown = text || (state.raw.kind === "events" ? "(no events)" : "{}");
    if (preEl.textContent !== shown) preEl.textContent = shown;
    const baseDir = state.runsDir ? `${state.runsDir}/${runId}` : runId;
    pathEl.textContent = `${baseDir}/${state.raw.kind === "events" ? "events.jsonl" : "meta.json"}`;
    sizeEl.textContent =
      state.raw.kind === "events"
        ? `${entry.events.length} events`
        : `${shown.length} chars`;
  }

  function renderActiveBoardTab({ force = false } = {}) {
    renderHeaderCountsAndButtons();
    renderAgentFilterBanner();
    if (state.activeTab === "overview") {
      renderOverview({ force });
    } else if (state.activeTab === "tree") {
      renderTree({ force });
    } else if (state.activeTab === "graph") {
      renderGraph();
    } else if (state.activeTab === "raw") {
      void renderRaw();
    }
  }

  // -------------------------------------------------------------------------
  // Detail View Rendering (Lineage, Children, Follow-up, Timeline)
  // -------------------------------------------------------------------------
  function collectAncestors(run) {
    const chain = [];
    const seen = new Set([run.runId]);
    let currId = run.parentRunId;
    while (currId && !seen.has(currId)) {
      seen.add(currId);
      const found = state.runsById.get(currId) || (state.detailParent?.runId === currId ? state.detailParent : null);
      if (!found) break;
      chain.unshift(found);
      currId = found.parentRunId;
    }
    return chain;
  }

  function hasActiveDescendant(treeNode) {
    if (!treeNode) return false;
    return (treeNode.activeDescendantCount || 0) > 0;
  }

  function renderDetailView(run) {
    const active = ACTIVE_STATUSES.has(run.status);
    const children = state.detailChildren || [];
    const treeNode = state.detailTreeNode || findTreeNodeById(state.tree, run.runId);
    const showKillTree = children.length > 0 && (active || hasActiveDescendant(treeNode));

    $("detail-title").textContent = run.title || run.runId;

    const stBadge = $("detail-status-badge");
    stBadge.className = `status-badge ${run.status || ""}`;
    if (active) {
      stBadge.innerHTML = `<span class="st-spinner xs" aria-hidden="true"></span><span>${esc(statusLabel(run.status))}</span>`;
    } else {
      stBadge.textContent = statusLabel(run.status);
    }

    const runBanner = $("detail-running-banner");
    if (runBanner) {
      runBanner.classList.toggle("hidden", !active);
      if (active) {
        $("detail-running-state").textContent =
          run.status === "starting" ? "Starting…" : "Running…";
        const elapsedEl = $("detail-running-elapsed");
        elapsedEl.dataset.startedAt = finiteNumOrEmpty(run.startedAt);
        elapsedEl.textContent = fmtDuration(runElapsedMs(run));
        $("detail-running-pid").textContent = run.pid ? `PID ${run.pid}` : "";
        const actEl = $("detail-running-activity");
        actEl.textContent = run.lastEvent || "Subagent is actively working...";
        actEl.style.animationDelay = `-${Date.now() % SHIMMER_CYCLE_MS}ms`;
      }
    }

    // Pending Question / Needs Input Direct Answer Card
    const qCard = $("detail-question-card");
    const pq = run.needsInput && run.pendingQuestion && !run.pendingQuestion.answeredAt
      ? run.pendingQuestion
      : null;
    if (qCard) {
      if (pq) {
        qCard.classList.remove("hidden");
        const qChoices = Array.isArray(pq.choices)
          ? pq.choices.map((c) => String(c ?? "")).filter(Boolean)
          : [];
        const qKey = `${run.runId}:${pq.id || ""}:${pq.prompt || ""}:${JSON.stringify(qChoices)}`;
        if ($("question-meta")) {
          $("question-meta").textContent = pq.createdAt
            ? `Asked ${fmtStarted(pq.createdAt)}`
            : "Awaiting response";
        }
        if (qKey !== state.renderedQuestionKey) {
          state.renderedQuestionKey = qKey;
          $("question-prompt").textContent = String(pq.prompt || "Subagent is waiting for your input.");
          const choicesEl = $("question-choices");
          if (qChoices.length > 0) {
            choicesEl.classList.remove("hidden");
            choicesEl.innerHTML = qChoices
              .map(
                (choice, idx) =>
                  `<button type="button" class="choice-chip" data-choice-idx="${idx}">${esc(choice)}</button>`,
              )
              .join("");
          } else {
            choicesEl.classList.add("hidden");
            choicesEl.innerHTML = "";
          }
          const ansInput = $("question-answer-input");
          const ansBtn = $("btn-answer-question");
          const ansBusy = pendingAnswerRuns.has(run.runId);
          if (ansInput) ansInput.disabled = ansBusy;
          if (ansBtn) ansBtn.disabled = ansBusy;
        }
      } else {
        qCard.classList.add("hidden");
        state.renderedQuestionKey = "";
      }
    }

    const liveFooter = $("timeline-live-footer");
    if (liveFooter) {
      liveFooter.classList.toggle("hidden", !active);
      if (active) {
        const liveText = $("timeline-live-text");
        liveText.textContent =
          run.status === "starting"
            ? "Starting subagent — waiting for first event…"
            : "Running — streaming live events…";
        liveText.style.animationDelay = `-${Date.now() % SHIMMER_CYCLE_MS}ms`;
      }
    }

    const isDefaultActiveTimeout = active && run.timeoutSource === "default" && !run.noTimeout;
    const globalAutoOff = state.settings.autoTimeoutEnabled === false;
    const globalSec = Number(state.settings.defaultTimeoutSec);
    const runSec = Number(run.timeoutSec);
    const isGlobalDisabledForRun = isDefaultActiveTimeout && globalAutoOff;
    const isGlobalExtendedForRun =
      isDefaultActiveTimeout &&
      !globalAutoOff &&
      Number.isFinite(globalSec) &&
      Number.isFinite(runSec) &&
      runSec > 0 &&
      globalSec > runSec;

    const canDisableTimeout =
      active &&
      !run.noTimeout &&
      !isGlobalDisabledForRun &&
      Number.isFinite(runSec) &&
      runSec > 0;
    const disableTimeoutBtn = $("btn-disable-timeout");
    if (disableTimeoutBtn) {
      disableTimeoutBtn.classList.toggle("hidden", !canDisableTimeout);
    }
    $("btn-rerun")?.classList.toggle("hidden", active);
    $("btn-kill").classList.toggle("hidden", !active);
    $("btn-kill-tree").classList.toggle("hidden", !showKillTree);

    // Failure Diagnosis Card (shown for failed / timed-out runs with errorDiagnosis)
    const diagCard = $("detail-diagnosis-card");
    const diag = !active && run.errorDiagnosis && typeof run.errorDiagnosis === "object"
      ? run.errorDiagnosis
      : null;
    if (diagCard) {
      if (diag && (diag.summary || diag.fix || diag.category)) {
        const catMeta = diagnosisCategoryMeta(diag.category);
        diagCard.className = `diagnosis-card ${catMeta.tone === "warn" ? "tone-warn" : "tone-err"}`;
        const loginCmdHtml = diag.loginCommand
          ? `
            <div class="diagnosis-cmd">
              <code>${esc(diag.loginCommand)}</code>
              <button type="button" class="ghost-btn xs" data-copy="${esc(diag.loginCommand)}" data-copy-label="Login command copied" data-testid="diagnosis-copy-login">Copy</button>
            </div>
          `
          : "";
        diagCard.innerHTML = `
          <div class="diagnosis-head">
            <span class="diagnosis-cat" data-testid="diagnosis-category">${esc(catMeta.label)}</span>
            ${diag.summary ? `<span class="diagnosis-summary">${esc(diag.summary)}</span>` : ""}
          </div>
          ${diag.fix ? `<div class="diagnosis-fix">${escWithInlineCode(diag.fix)}</div>` : ""}
          ${loginCmdHtml}
        `;
      } else {
        diagCard.className = "diagnosis-card hidden";
        diagCard.innerHTML = "";
      }
    }

    // Breadcrumbs
    const ancestors = collectAncestors(run);
    const rootOrigin = ancestors[0]?.caller || run.caller || "antigravity";
    const rootOriginInfo = callerDisplay(rootOrigin);
    const rootOriginIcon = rootOriginInfo.iconId ? `${agentIconHtml(rootOriginInfo.key, 12)} ` : "";
    const crumbs = [`<span class="crumb-sep">${rootOriginIcon}${esc(rootOriginInfo.label)}</span>`];
    for (let i = 0; i < ancestors.length; i += 1) {
      const anc = ancestors[i];
      const isDirectParent = i === ancestors.length - 1;
      const prefix = isDirectParent ? "Parent: " : "";
      crumbs.push(`<span class="crumb-sep">/</span>`);
      crumbs.push(
        `<button type="button" class="crumb-btn" data-run-id="${esc(anc.runId)}" title="${esc(anc.title || anc.runId)}">${esc(prefix)}${esc(anc.title || anc.runId)}</button>`,
      );
    }
    crumbs.push(`<span class="crumb-sep">/</span>`);
    crumbs.push(`<span class="crumb-current">${esc(run.title || run.runId)}</span>`);
    $("detail-breadcrumbs").innerHTML = crumbs.join("");

    // Badges
    const modeClass = String(run.mode || "").includes("full")
      ? "danger"
      : String(run.mode || "").startsWith("write")
        ? "write"
        : "";
    $("detail-badges").innerHTML = `
      ${agentBadgeHtml(run.agent, { size: 12 })}
      <span class="badge badge-model">${esc(modelBadgeText(run))}</span>
      ${serviceTierBadgeHtml(run)}
      ${run.contextWindow ? `<span class="badge badge-context" title="Context window: ${esc(run.contextWindow)}">${esc(run.contextWindow)} ctx</span>` : ""}
      <span class="badge badge-mode ${modeClass}">${esc(run.mode || "readonly")}</span>
      <span class="badge badge-depth">D${esc(finiteNumOrZero(run.depth))}</span>
      ${run.needsInput ? `<span class="badge badge-needs-input" data-testid="badge-needs-input">Needs Input</span>` : ""}
      ${run.worktree?.branch ? `<span class="badge badge-worktree" data-testid="detail-worktree-badge" title="${esc(run.worktree.path || run.worktree.branch)}">wt: ${esc(run.worktree.branch)}${run.worktree.cleaned ? " (cleaned)" : ""}</span>` : ""}
      ${run.caller ? callerBadgeHtml(run.caller) : ""}
      ${run.mcpInjected ? `<span class="badge">MCP Bridge</span>` : ""}
      ${run.exitCode !== null && run.exitCode !== undefined ? `<span class="badge">exit=${esc(run.exitCode)}</span>` : ""}
    `;

    // Metadata Grid
    const durationCell = active
      ? `<span class="meta-v mono live-duration" data-started-at="${esc(finiteNumOrEmpty(run.startedAt))}">${fmtDuration(runElapsedMs(run))}</span>`
      : `<span class="meta-v mono">${fmtDuration(runElapsedMs(run))}</span>`;

    let timeoutText = "—";
    let timeoutTitle = "";
    if (run.noTimeout) {
      timeoutText = "∞ Unlimited";
      timeoutTitle =
        run.timeoutSource === "explicit-disabled"
          ? "Timeout explicitly disabled for this run"
          : "Auto-stop disabled for this run";
    } else if (isGlobalDisabledForRun) {
      timeoutText = "∞ Unlimited (global OFF)";
      timeoutTitle = "Global Auto-stop is currently OFF — this default-timeout run will continue without stopping";
    } else if (isGlobalExtendedForRun) {
      timeoutText = `${fmtTimeoutSec(globalSec)} (extended)`;
      timeoutTitle = `Extended from ${fmtTimeoutSec(runSec)} to ${fmtTimeoutSec(globalSec)} by global Auto-stop setting`;
    } else if (Number.isFinite(runSec) && runSec > 0) {
      timeoutText = fmtTimeoutSec(runSec);
      timeoutTitle =
        run.timeoutSource === "explicit"
          ? `Explicit run timeout (${fmtTimeoutSec(runSec)})`
          : `Auto-stop timeout (${fmtTimeoutSec(runSec)})`;
    }

    const cells = [
      `<div class="meta-cell"><span class="meta-k">Duration</span>${durationCell}</div>`,
      `<div class="meta-cell"><span class="meta-k">Auto-stop</span><span class="meta-v mono" data-testid="ext-swarm-detail-timeout"${timeoutTitle ? ` title="${esc(timeoutTitle)}"` : ""}>${esc(timeoutText)}</span></div>`,
      `<div class="meta-cell"><span class="meta-k">Tools / Events</span><span class="meta-v mono">${esc(finiteNumOrZero(run.toolCount))} tools · ${esc(finiteNumOrZero(run.eventCount))} ev</span></div>`,
      `<div class="meta-cell"><span class="meta-k">PID</span><span class="meta-v mono">${run.pid ? esc(run.pid) : "—"}</span></div>`,
      `<div class="meta-cell"><span class="meta-k">Started</span><span class="meta-v mono" title="${esc(fmtFull(run.startedAt))}">${esc(fmtStarted(run.startedAt) || "—")}</span></div>`,
    ];

    if (treeNode && treeNode.descendantCount > 0) {
      cells.push(
        `<div class="meta-cell"><span class="meta-k">Subtree</span><span class="meta-v mono">${treeNode.descendantCount} child${treeNode.descendantCount === 1 ? "" : "ren"} · ${fmtTokens(treeNode.totalTokens)} tok${treeNode.totalCostUsd > 0 ? ` · ${fmtCost(treeNode.totalCostUsd)}` : ""}</span></div>`,
      );
    }

    if (run.usage) {
      cells.push(
        `<div class="meta-cell wide"><span class="meta-k">Tokens</span><span class="meta-v mono">${esc(fmtUsageDetail(run.usage))}${run.costUsd !== null && run.costUsd !== undefined ? ` · ${esc(fmtCost(run.costUsd))}` : ""}</span></div>`,
      );
    } else if (typeof run.costUsd === "number") {
      cells.push(
        `<div class="meta-cell"><span class="meta-k">Cost</span><span class="meta-v mono">${esc(fmtCost(run.costUsd))}</span></div>`,
      );
    }

    if (run.sessionId) {
      cells.push(`
        <div class="meta-cell wide">
          <span class="meta-k">Session ID</span>
          <div class="meta-copy-row">
            <span class="meta-v mono" title="${esc(run.sessionId)}">${esc(run.sessionId)}</span>
            <button type="button" class="ghost-btn xs" data-copy="${esc(run.sessionId)}" data-copy-label="Session ID copied" title="Copy session ID">Copy</button>
          </div>
        </div>
      `);
    }

    if (run.cwd) {
      cells.push(`
        <div class="meta-cell wide">
          <span class="meta-k">Working Directory</span>
          <div class="meta-copy-row">
            <span class="meta-v mono" title="${esc(run.cwd)}">${esc(run.cwd)}</span>
            <button type="button" class="ghost-btn xs" data-copy="${esc(run.cwd)}" data-copy-label="Working directory copied" title="Copy working directory">Copy</button>
          </div>
        </div>
      `);
    }

    if (run.worktree) {
      const wt = run.worktree;
      const canCleanWt = !active && Boolean(wt.managed) && !wt.cleaned;
      const wtBranchText = wt.branch || "managed-worktree";
      const wtStatusHtml = wt.cleaned
        ? `<span class="badge" data-testid="worktree-cleaned-badge">Cleaned</span>`
        : canCleanWt
          ? `<button type="button" id="btn-clean-worktree" class="ghost-btn xs" data-clean-worktree="${esc(run.runId)}" data-testid="btn-clean-worktree" title="Remove managed git worktree and branch">Clean Worktree</button>`
          : "";
      cells.push(`
        <div class="meta-cell wide">
          <span class="meta-k">Git Worktree</span>
          <div class="meta-worktree-row">
            <span class="badge badge-worktree" title="${esc(wtBranchText)}">${esc(wtBranchText)}</span>
            ${wt.path ? `<span class="meta-v mono meta-worktree-path" title="${esc(wt.path)}">${esc(wt.path)}</span>` : ""}
            ${wtStatusHtml}
          </div>
        </div>
      `);
    }

    if (run.hostContext?.injected) {
      const hc = run.hostContext;
      const srcList = Array.isArray(hc.sources) ? hc.sources.filter(Boolean) : [];
      const srcCount = srcList.length || finiteNumOrZero(hc.itemCount);
      const isHcOpen = state.hostContextOpen && state.selectedRunId === run.runId;
      const cachedHc = state.hostContextCache.get(run.runId) || null;
      const summaryParts = [];
      if (srcList.length > 0) summaryParts.push(srcList.join(", "));
      if (Number(hc.inlineBytes) > 0) summaryParts.push(`${fmtBytesCompact(hc.inlineBytes)} inline`);
      let previewInnerHtml = "";
      if (isHcOpen) {
        if (!cachedHc || cachedHc.loading) {
          previewInnerHtml = `<div class="host-context-preview-status">Loading redacted host context digest…</div>`;
        } else if (cachedHc.error) {
          previewInnerHtml = `<div class="host-context-preview-status">Failed to load host context: ${esc(cachedHc.error)}</div>`;
        } else if (cachedHc.available && cachedHc.markdown) {
          previewInnerHtml = `
            <div class="host-context-preview-head">
              <span>Redacted Digest · ${esc(fmtBytesCompact(cachedHc.bytes || cachedHc.markdown.length))}</span>
              <button type="button" class="ghost-btn xs" data-copy-host-context="${esc(run.runId)}" data-testid="detail-host-context-copy">Copy</button>
            </div>
            <div class="host-context-preview-body md">${renderMarkdown(cachedHc.markdown)}</div>
          `;
        } else {
          previewInnerHtml = `<div class="host-context-preview-status">Host context digest file is not available for this run.</div>`;
        }
      }
      cells.push(`
        <div class="meta-cell wide host-context-meta-cell" data-testid="detail-host-context-cell">
          <span class="meta-k">Host Context</span>
          <div class="meta-host-context-row">
            <button type="button" class="badge-host-context" data-toggle-host-context="${esc(run.runId)}" data-testid="detail-host-context-badge" aria-expanded="${isHcOpen ? "true" : "false"}" title="Click to preview redacted host context digest">
              <svg class="icon chevron" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6 3.5 10.5 8 6 12.5"/>
              </svg>
              <span>Context · ${srcCount} ${srcCount === 1 ? "source" : "sources"}</span>
            </button>
            ${summaryParts.length ? `<span class="meta-v mono host-context-summary" title="${esc(summaryParts.join(" · "))}">${esc(summaryParts.join(" · "))}</span>` : ""}
          </div>
          <div id="detail-host-context-preview" class="host-context-preview${isHcOpen ? "" : " hidden"}" data-testid="detail-host-context-preview">
            ${previewInnerHtml}
          </div>
        </div>
      `);
    }

    $("detail-meta").innerHTML = cells.join("");

    // Collapsible Changed Files Summary
    const changedSec = $("detail-changed-files");
    const changedListEl = $("changed-files-list");
    const changedCountEl = $("changed-files-count");
    const changedFiles = Array.isArray(run.changedFiles) ? run.changedFiles : [];
    if (changedSec && changedListEl && changedCountEl) {
      if (changedFiles.length > 0) {
        changedSec.classList.remove("hidden");
        changedCountEl.textContent = String(changedFiles.length);
        changedListEl.innerHTML = changedFiles
          .map((item) => {
            const rawStatus = String(item?.status || "M").trim() || "M";
            const filePath = String(item?.path || "").trim();
            const upper = rawStatus.toUpperCase();
            const stClass =
              upper === "??" || upper.includes("A")
                ? "status-add"
                : upper.includes("D")
                  ? "status-del"
                  : upper.includes("R") || upper.includes("C")
                    ? "status-ren"
                    : "status-mod";
            return `
              <li class="changed-file-item">
                <span class="git-st ${stClass}">${esc(rawStatus)}</span>
                <span class="changed-file-path mono" title="${esc(filePath)}">${esc(filePath)}</span>
              </li>
            `;
          })
          .join("");
      } else {
        changedSec.classList.add("hidden");
        changedListEl.innerHTML = "";
        changedCountEl.textContent = "0";
      }
    }

    renderDensityToggle();

    // Children Strip
    const childrenSec = $("detail-children");
    if (children.length > 0) {
      childrenSec.classList.remove("hidden");
      const chips = children.map((child) => {
        const childActive = ACTIVE_STATUSES.has(child.status);
        return `
          <button type="button" class="child-chip" data-run-id="${esc(child.runId)}">
            <span class="child-chip-left">
              ${agentBadgeHtml(child.agent, { size: 12 })}
              <span class="child-chip-title">${esc(child.title || child.runId)}</span>
            </span>
            <span class="status-badge ${esc(child.status)}">${childActive ? `<span class="st-spinner xs" aria-hidden="true"></span>` : ""}${esc(statusLabel(child.status))}${childActive ? "…" : ""}</span>
          </button>
        `;
      });
      childrenSec.innerHTML = `<div class="detail-children-head">Child Subagents (${children.length})</div><div class="detail-children-list">${chips.join("")}</div>`;
    } else {
      childrenSec.classList.add("hidden");
      childrenSec.innerHTML = "";
    }

    // Prompt section
    const promptText = String(run.prompt || "").trim();
    const promptSec = $("prompt-section");
    if (promptText) {
      promptSec.classList.remove("hidden");
      const firstLine = promptText.replace(/\s+/g, " ").slice(0, 96);
      $("prompt-preview").textContent =
        promptText.length > 96 ? `${firstLine}… (${promptText.length} chars)` : firstLine;
      $("prompt-full").textContent = promptText;
    } else {
      promptSec.classList.add("hidden");
    }

    // Stderr banner
    const stderrText = String(run.stderrTail || "").trim();
    const stderrBanner = $("stderr-banner");
    if (stderrText) {
      stderrBanner.classList.remove("hidden");
      $("stderr-body").textContent = stderrText;
    } else {
      stderrBanner.classList.add("hidden");
    }

    // Follow-up / Live Steer dual-mode composer state
    const fuForm = $("followup-form");
    const fuLabel = $("followup-label");
    const fuInput = $("followup-prompt");
    const fuBtn = $("btn-followup-send");
    const fuHint = $("followup-hint");
    const fuOpts = $("followup-opts");
    const steerIntWrap = $("steer-interrupt-wrap");
    const steerUnreachBanner = $("steer-unreachable-banner");
    if (active) {
      const unreachable = isRunSteerUnreachable(run);
      fuForm?.classList.add("is-steer-mode");
      fuForm?.classList.toggle("is-steer-unreachable", unreachable);
      fuForm?.setAttribute("data-composer-mode", "steer");
      fuForm?.setAttribute("data-steer-reachable", unreachable ? "false" : "true");
      if (fuLabel) fuLabel.textContent = "Live Steer";
      fuOpts?.classList.add("hidden");
      if (unreachable) {
        if (steerUnreachBanner) {
          steerUnreachBanner.classList.remove("hidden");
          steerUnreachBanner.innerHTML = `
            <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6"/>
              <path d="M8 5.2v3.3M8 10.8h.01"/>
            </svg>
            <span class="steer-unreachable-copy">No live steer or Harness MCP inbox attached — wait for completion to Follow-up, or enable Harness MCP in AI Providers for future runs.</span>
          `;
        }
        fuInput.disabled = true;
        fuBtn.disabled = true;
        fuBtn.textContent = "Send Steer";
        fuBtn.title = "No live steer channel or Harness MCP inbox attached for this run";
        fuInput.placeholder = "Live steer unavailable — wait for completion to Follow-up";
        steerIntWrap?.classList.add("hidden");
        fuHint.textContent = "Unreachable · no live channel or Harness MCP";
      } else {
        if (steerUnreachBanner) {
          steerUnreachBanner.classList.add("hidden");
          steerUnreachBanner.innerHTML = "";
        }
        fuInput.disabled = false;
        fuBtn.disabled = pendingSteerRuns.has(run.runId);
        fuBtn.title = "Send a live steering message";
        fuInput.placeholder = "Steer or interject while running (Ctrl/Cmd+Enter)...";
        fuBtn.textContent = "Send Steer";
        steerIntWrap?.classList.remove("hidden");
        const proto = run.steerChannel?.protocol || "";
        if (run.steerChannel?.supported) {
          const protoLabel =
            proto === "claude-stream-json"
              ? "Claude live stream"
              : proto === "codex-app-server"
                ? "Codex live steer"
                : proto || "live channel";
          fuHint.textContent = `Live channel · ${protoLabel}`;
        } else {
          fuHint.textContent = "Harness MCP inbox · delivered on next check";
        }
      }
    } else {
      const disabledAgent = isAgentDisabled(run.agent);
      const canFollowUp = Boolean(run.sessionId) && !disabledAgent;
      fuForm?.classList.remove("is-steer-mode", "is-steer-unreachable");
      fuForm?.setAttribute("data-composer-mode", "followup");
      fuForm?.removeAttribute("data-steer-reachable");
      if (steerUnreachBanner) {
        steerUnreachBanner.classList.add("hidden");
        steerUnreachBanner.innerHTML = "";
      }
      if (fuLabel) fuLabel.textContent = "Send Follow-up";
      fuInput.disabled = !canFollowUp;
      fuBtn.disabled = !canFollowUp || pendingFollowUpRuns.has(run.runId);
      fuInput.placeholder = disabledAgent
        ? `${agentDisplayLabel(run.agent)} is disabled. Re-enable it in AI Providers to resume this session.`
        : "Send a follow-up instruction to resume this session (Ctrl/Cmd+Enter)...";
      fuBtn.textContent = "Send Follow-up";
      fuBtn.title = disabledAgent
        ? `${agentDisplayLabel(run.agent)} is disabled. Re-enable it in AI Providers to send follow-ups.`
        : !run.sessionId
          ? "No sessionId captured for resume"
          : "Send follow-up to resume session";
      fuOpts?.classList.remove("hidden");
      steerIntWrap?.classList.add("hidden");
      if (disabledAgent) {
        fuHint.textContent = `${agentDisplayLabel(run.agent)} is disabled — re-enable in AI Providers to resume`;
      } else if (!run.sessionId) {
        fuHint.textContent = "No sessionId captured for --resume";
      } else {
        fuHint.textContent = `Resumes session ${run.sessionId.slice(0, 14)}`;
      }
    }
  }

  function isCollapsibleToolEvent(ev) {
    const kind = ev?.kind || "text";
    if (kind === "tool") return true;
    if (kind === "warn") {
      const label = String(ev?.label || "").trim();
      if (COLLAPSIBLE_WARN_LABELS.has(label)) return true;
    }
    return false;
  }

  function fnv1aHex(str) {
    let hash = 0x811c9dc5;
    const s = String(str || "");
    for (let i = 0; i < s.length; i += 1) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
  }

  function toolEventKey(ev, index) {
    if (!ev || typeof ev !== "object") return `idx:${index}`;
    return `${ev.ts ?? index}:${fnv1aHex(eventFingerprint(ev))}`;
  }

  function stripOuterShellQuotes(str) {
    const s = String(str || "").trim();
    if (s.length >= 2) {
      if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).trim();
      if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).trim();
    }
    if (s.length >= 2 && (s.startsWith("'") || s.startsWith('"')) && s.endsWith("…")) {
      return s.slice(1).trim();
    }
    return s;
  }

  function unwrapShellCommand(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";

    let prefix = "";
    let body = trimmed;
    if (body.startsWith("Bash $ ")) {
      prefix = "$ ";
      body = body.slice(7).trim();
    } else if (body.startsWith("$ ")) {
      prefix = "$ ";
      body = body.slice(2).trim();
    } else {
      return trimmed.replace(/\s+/g, " ");
    }

    const envAdjusted = body.replace(/^(?:\/usr\/bin\/)?env\s+/i, "");

    let inner = null;
    const psMatch = envAdjusted.match(
      /^(?:"[^"]*?(?:pwsh|powershell)(?:\.exe)?"|(?:[^\s]*?[/\\])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-[A-Za-z]+(?:\s+(?:Bypass|RemoteSigned|Unrestricted|AllSigned|Default|UTF8))?)\s+)*-(?:Command|c)\s+([\s\S]+)$/i,
    );
    if (psMatch) {
      inner = stripOuterShellQuotes(psMatch[1]);
    } else {
      const shMatch = envAdjusted.match(
        /^(?:"[^"]*?(?:ba|z|da|k|a)?sh(?:\.exe)?"|(?:[^\s]*?[/\\])?(?:ba|z|da|k|a)?sh(?:\.exe)?)\s+-[a-zA-Z]*c\s+([\s\S]+)$/i,
      );
      if (shMatch) {
        inner = stripOuterShellQuotes(shMatch[1]);
      } else {
        const cmdMatch = envAdjusted.match(
          /^(?:"[^"]*?cmd(?:\.exe)?"|(?:[^\s]*?[/\\])?cmd(?:\.exe)?)\s+(?:\/[A-Za-z]\s+)*\/c\s+([\s\S]+)$/i,
        );
        if (cmdMatch) {
          inner = stripOuterShellQuotes(cmdMatch[1]);
        }
      }
    }

    const clean = (inner || body).replace(/\s+/g, " ").trim();
    return `${prefix}${clean}`;
  }

  function parseToolEvent(ev) {
    const kind = ev?.kind || "tool";
    const rawLabel = String(ev?.label || kind.toUpperCase()).trim();
    const text = String(ev?.text || "");
    const isCmdStart = rawLabel === "CMD▶";
    const isCmdEnd = rawLabel === "CMD✓" || rawLabel === "CMD✕";
    const isResultOnly = TOOL_RESULT_LABELS.has(rawLabel);

    let rawCommand = "";
    let output = "";
    let exitCode = null;
    let displayLabel = rawLabel;
    let primarySectionLabel = "Command";
    let outputSectionLabel = "Output";

    if (isCmdStart) {
      rawCommand = text;
      primarySectionLabel = "Command";
    } else if (isCmdEnd) {
      const exitMatch = text.match(/\s+\[exit=(-?\d+)\](?=\r?\n|$)/);
      if (exitMatch && typeof exitMatch.index === "number") {
        rawCommand = text.slice(0, exitMatch.index);
        exitCode = Number(exitMatch[1]);
        const afterExit = text.slice(exitMatch.index + exitMatch[0].length);
        output = afterExit.replace(/^\r?\n/, "");
      } else {
        const nlIdx = text.indexOf("\n");
        if (nlIdx >= 0) {
          rawCommand = text.slice(0, nlIdx);
          output = text.slice(nlIdx + 1);
        } else {
          rawCommand = text;
        }
      }
      if (exitCode !== null && exitCode !== 0 && displayLabel === "CMD✓") {
        displayLabel = "CMD✕";
      }
      primarySectionLabel = "Command";
    } else if (isResultOnly) {
      output = text;
      primarySectionLabel = "";
      outputSectionLabel = kind === "warn" ? "Error" : "Result";
    } else {
      const nlIdx = text.indexOf("\n");
      if (nlIdx >= 0) {
        rawCommand = text.slice(0, nlIdx);
        output = text.slice(nlIdx + 1);
      } else {
        rawCommand = text;
      }
      primarySectionLabel =
        rawLabel === "FILE"
          ? "Changes"
          : rawCommand.startsWith("Bash $ ") || rawCommand.startsWith("$ ")
            ? "Command"
            : "Tool";
    }

    const trimmedCommand = rawCommand.replace(/\s+$/, "");
    const trimmedOutput = output.replace(/\s+$/, "");
    const hasOutput = trimmedOutput.length > 0;
    const outputLines = hasOutput
      ? trimmedOutput.replace(/\r\n/g, "\n").split("\n").length
      : 0;
    const cmdLines = trimmedCommand
      ? trimmedCommand.replace(/\r\n/g, "\n").split("\n").length
      : 0;

    let preview = "";
    if (isResultOnly) {
      const firstNonEmpty =
        trimmedOutput
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) || "(empty result)";
      preview = firstNonEmpty.replace(/\s+/g, " ");
    } else {
      preview = unwrapShellCommand(trimmedCommand) || "(empty)";
    }

    const isError =
      kind === "warn" ||
      kind === "error" ||
      (exitCode !== null && exitCode !== 0);

    return {
      kind,
      displayLabel,
      rawCommand: trimmedCommand,
      output: trimmedOutput,
      hasOutput,
      outputLines,
      cmdLines,
      exitCode,
      preview,
      isError,
      isCmdStart,
      isResultOnly,
      primarySectionLabel,
      outputSectionLabel,
    };
  }

  function updateToggleAllEventsButton() {
    const btn = $("btn-toggle-all-events");
    const container = $("timeline");
    if (!btn || !container) return;
    const rows = container.querySelectorAll(".ev-row.ev-collapsible[data-collapse-key]");
    if (rows.length === 0) {
      btn.classList.add("hidden");
      return;
    }
    btn.classList.remove("hidden");
    let openCount = 0;
    rows.forEach((row) => {
      if (row.classList.contains("is-open")) openCount += 1;
    });
    const allOpen = openCount === rows.length;
    btn.textContent = allOpen ? "Collapse all" : "Expand all";
    btn.dataset.action = allOpen ? "collapse" : "expand";
  }

  function joinStreamFragments(acc, next) {
    const a = String(acc ?? "");
    const b = String(next ?? "");
    if (!a) return b;
    if (!b) return a;
    if (/\s$/.test(a) || /^\s/.test(b)) {
      return a + b;
    }
    if (
      /(?:[.!?。！？:：]|\*\*)$/.test(a) &&
      /^(?:#{1,4}\s|\*\*|[-*]\s|\d+\.\s)/.test(b)
    ) {
      return `${a}\n${b}`;
    }
    if (a.length >= 24 && /[.!?。！？]$/.test(a) && /^[A-Z\u4e00-\u9fff]/.test(b)) {
      return a.includes("\n") ? `${a}\n${b}` : `${a} ${b}`;
    }
    return a + b;
  }

  function firstLinePreview(text) {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    const first = lines.map((l) => l.trim()).find(Boolean) || "(empty)";
    return first.replace(/\s+/g, " ");
  }

  function normalizedChatterLabel(ev) {
    const kind = ev?.kind || "text";
    const raw = String(ev?.label || "").trim();
    if (raw) return raw.toUpperCase();
    return kind === "think" ? "THINK" : "MSG";
  }

  function canCoalesceAdjacent(prevEv, nextEv) {
    if (!prevEv || !nextEv) return false;
    const prevKind = prevEv.kind || "text";
    const nextKind = nextEv.kind || "text";
    if (prevKind !== nextKind) return false;
    if (prevKind === "think") return true;
    if (prevKind === "text") {
      const prevLabel = normalizedChatterLabel(prevEv);
      const nextLabel = normalizedChatterLabel(nextEv);
      if (prevLabel === "RESULT" || nextLabel === "RESULT") return false;
      return prevLabel === nextLabel;
    }
    return false;
  }

  function coalesceTimelineEvents(rawEvents, runStatus = "") {
    const list = Array.isArray(rawEvents) ? rawEvents : [];
    const coalesced = [];
    const anchorCounts = new Map();

    for (let i = 0; i < list.length; i += 1) {
      const ev = list[i];
      if (!ev || typeof ev !== "object") continue;
      const last = coalesced.length > 0 ? coalesced[coalesced.length - 1] : null;
      if (last && canCoalesceAdjacent(last, ev)) {
        last.text = joinStreamFragments(last.text, ev.text ?? "");
        last._lastTs = ev.ts ?? last._lastTs;
        last._chunkCount += 1;
        last._rawEndIdx = i;
        continue;
      }

      const kind = ev.kind || "text";
      const label = ev.label || (kind === "think" ? "THINK" : kind.toUpperCase());
      let collapseKey = "";
      if (kind === "think" || kind === "text") {
        const firstTextPrefix = String(ev.text ?? "").slice(0, 64);
        const baseAnchor = `${kind}:${ev.ts ?? i}:${fnv1aHex(`${kind}\x00${label}\x00${firstTextPrefix}`)}`;
        const occ = anchorCounts.get(baseAnchor) || 0;
        anchorCounts.set(baseAnchor, occ + 1);
        collapseKey = `${baseAnchor}:${occ}`;
      }
      coalesced.push({
        ...ev,
        kind,
        label,
        text: String(ev.text ?? ""),
        _lastTs: ev.ts ?? null,
        _chunkCount: 1,
        _rawStartIdx: i,
        _rawEndIdx: i,
        _collapseKey: collapseKey,
        _isCollapsibleChatter: false,
      });
    }

    const hasFinalEvent = coalesced.some((e) => e.kind === "final");
    const runIsTerminal = hasFinalEvent || (Boolean(runStatus) && !ACTIVE_STATUSES.has(runStatus));
    const SUBSTANTIVE_NEXT_KINDS = new Set([
      "tool",
      "think",
      "text",
      "child_spawn",
      "question",
      "steer",
      "warn",
    ]);

    for (let k = 0; k < coalesced.length; k += 1) {
      const ev = coalesced[k];
      if (ev.kind === "think") {
        ev._isCollapsibleChatter = true;
        continue;
      }
      if (ev.kind === "text") {
        const upperLabel = String(ev.label || "").trim().toUpperCase();
        if (upperLabel === "RESULT") {
          ev._isCollapsibleChatter = false;
          continue;
        }
        let hasLaterWork = false;
        for (let m = k + 1; m < coalesced.length; m += 1) {
          if (SUBSTANTIVE_NEXT_KINDS.has(coalesced[m].kind)) {
            hasLaterWork = true;
            break;
          }
        }
        const trimmed = ev.text.trim();
        const lineCount = trimmed ? trimmed.replace(/\r\n/g, "\n").split("\n").length : 0;
        const isLongInProgress = !runIsTerminal && (lineCount > 3 || trimmed.length > 180);
        ev._isCollapsibleChatter = hasLaterWork || isLongInProgress;
      }
    }

    return coalesced;
  }

  function coalescedEventFingerprint(ev) {
    if (!ev || typeof ev !== "object") return "";
    return `${eventFingerprint(ev)}\x00${ev._chunkCount || 1}\x00${ev._isCollapsibleChatter ? 1 : 0}\x00${ev._collapseKey || ""}`;
  }

  function buildCollapsibleChatterNode(ev, index) {
    const kind = ev.kind || "think";
    const label = ev.label || (kind === "think" ? "THINK" : "MSG");
    const text = String(ev.text || "");
    const trimmed = text.replace(/\s+$/, "");
    const cKey = ev._collapseKey || `${kind}:${ev.ts ?? index}:${fnv1aHex(eventFingerprint(ev))}`;
    const isOpen = state.expandedChatter.has(cKey);
    state.renderedCollapsibleText.set(cKey, trimmed);

    const preview = firstLinePreview(trimmed);
    const lineCount = trimmed ? trimmed.replace(/\r\n/g, "\n").split("\n").length : 0;
    const charCount = trimmed.length;
    const statsText =
      lineCount > 1
        ? `${lineCount} ln · ${charCount} ch`
        : `${charCount} ch`;

    const el = document.createElement("article");
    const rowClasses = ["ev-row", `kind-${kind}`, "ev-collapsible", "ev-chatter"];
    if (isOpen) rowClasses.push("is-open");
    el.className = rowClasses.join(" ");
    el.dataset.evIndex = String(index);
    el.dataset.collapseKey = cKey;
    el.dataset.chatterKey = cKey;
    el.dataset.chatterKind = kind;

    const sectionTitle = kind === "think" ? "Thinking" : "Message";
    const sectionMeta =
      lineCount > 1
        ? `${sectionTitle} · ${lineCount} lines · ${charCount} chars`
        : `${sectionTitle} · ${charCount} chars`;
    const bodyHtml =
      kind === "think"
        ? `<div class="ev-body think-body ev-chatter-body">${esc(trimmed)}</div>`
        : `<div class="ev-body md ev-chatter-body">${renderMarkdown(trimmed)}</div>`;

    el.innerHTML = `
      <button type="button" class="ev-cmd-toggle" data-toggle-chatter="${esc(cKey)}" aria-expanded="${isOpen ? "true" : "false"}" title="${esc(preview)}">
        <svg class="icon ev-chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3.5 10.5 8 6 12.5"/>
        </svg>
        <span class="ev-badge ${esc(kind)}">${esc(label)}</span>
        <span class="ev-cmd-preview ev-chatter-preview">${esc(preview)}</span>
        <span class="ev-cmd-meta">
          <span class="ev-cmd-pill lines">${esc(statsText)}</span>
          <span class="ev-ts" title="${esc(fmtFull(ev.ts))}">${esc(fmtTs(ev.ts))}</span>
        </span>
      </button>
      <div class="ev-cmd-detail"${isOpen ? "" : " hidden"}>
        <div class="ev-cmd-section">
          <div class="ev-cmd-section-head">
            <span class="ev-cmd-section-label">${esc(sectionMeta)}</span>
            <button type="button" class="ghost-btn xs ev-copy-btn" data-copy-target="chatter" data-copy-key="${esc(cKey)}" title="Copy full ${esc(sectionTitle.toLowerCase())}">Copy</button>
          </div>
          ${bodyHtml}
        </div>
      </div>
    `;
    return el;
  }

  function buildCollapsibleToolNode(ev, index) {
    const parsed = parseToolEvent(ev);
    const tKey = toolEventKey(ev, index);
    const isOpen = state.expandedTools.has(tKey);
    const el = document.createElement("article");
    const rowClasses = ["ev-row", `kind-${parsed.kind}`, "ev-collapsible"];
    if (isOpen) rowClasses.push("is-open");
    if (parsed.isError) rowClasses.push("is-err");
    if (parsed.isCmdStart) rowClasses.push("is-cmd-start");
    el.className = rowClasses.join(" ");
    el.dataset.evIndex = String(index);
    el.dataset.collapseKey = tKey;
    el.dataset.toolKey = tKey;

    const exitPillHtml =
      parsed.exitCode !== null && Number.isFinite(parsed.exitCode)
        ? `<span class="ev-cmd-pill ${parsed.exitCode === 0 ? "ok" : "err"}">exit ${parsed.exitCode}</span>`
        : "";

    let linesBadgeCount = 0;
    if (parsed.hasOutput && (!parsed.isResultOnly || parsed.outputLines > 1)) {
      linesBadgeCount = parsed.outputLines;
    } else if (!parsed.hasOutput && parsed.cmdLines > 1) {
      linesBadgeCount = parsed.cmdLines;
    }
    const linesPillHtml =
      linesBadgeCount > 0
        ? `<span class="ev-cmd-pill lines">${linesBadgeCount} ln</span>`
        : "";

    const detailSections = [];
    if (parsed.rawCommand) {
      detailSections.push(`
        <div class="ev-cmd-section">
          <div class="ev-cmd-section-head">
            <span class="ev-cmd-section-label">${esc(parsed.primarySectionLabel)}</span>
            <button type="button" class="ghost-btn xs ev-copy-btn" data-copy-target="cmd" title="Copy ${esc(parsed.primarySectionLabel.toLowerCase())}">Copy</button>
          </div>
          <pre class="ev-cmd-full">${esc(parsed.rawCommand)}</pre>
        </div>
      `);
    }
    if (parsed.hasOutput) {
      const outHeading =
        parsed.outputLines > 1
          ? `${parsed.outputSectionLabel} · ${parsed.outputLines} lines`
          : parsed.outputSectionLabel;
      detailSections.push(`
        <div class="ev-cmd-section">
          <div class="ev-cmd-section-head">
            <span class="ev-cmd-section-label">${esc(outHeading)}</span>
            <button type="button" class="ghost-btn xs ev-copy-btn" data-copy-target="out" title="Copy ${esc(parsed.outputSectionLabel.toLowerCase())}">Copy</button>
          </div>
          <pre class="ev-code">${esc(parsed.output)}</pre>
        </div>
      `);
    }

    const badgeTone = parsed.isError ? "error" : parsed.kind;
    el.innerHTML = `
      <button type="button" class="ev-cmd-toggle" data-toggle-tool="${esc(tKey)}" aria-expanded="${isOpen ? "true" : "false"}" title="${esc(parsed.preview)}">
        <svg class="icon ev-chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3.5 10.5 8 6 12.5"/>
        </svg>
        <span class="ev-badge ${esc(badgeTone)}">${esc(parsed.displayLabel)}</span>
        <span class="ev-cmd-preview">${esc(parsed.preview)}</span>
        <span class="ev-cmd-meta">
          ${exitPillHtml}
          ${linesPillHtml}
          <span class="ev-ts" title="${esc(fmtFull(ev.ts))}">${esc(fmtTs(ev.ts))}</span>
        </span>
      </button>
      <div class="ev-cmd-detail"${isOpen ? "" : " hidden"}>
        ${detailSections.join("")}
      </div>
    `;
    return el;
  }

  function buildEventNode(ev, index) {
    if (isCollapsibleToolEvent(ev)) {
      return buildCollapsibleToolNode(ev, index);
    }
    if (ev?._isCollapsibleChatter) {
      return buildCollapsibleChatterNode(ev, index);
    }

    const kind = ev.kind || "text";
    const label = ev.label || kind.toUpperCase();
    const text = String(ev.text || "");
    const el = document.createElement("article");
    el.className = `ev-row kind-${kind}`;
    el.dataset.evIndex = String(index);

    let bodyHtml = "";
    if (kind === "child_spawn") {
      const childId = ev.childRunId || "";
      const childIcon = ev.childAgent ? agentIconHtml(ev.childAgent, 12) : "";
      const childLabel = ev.childAgent ? `${agentShortLabel(ev.childAgent)} (${childId})` : childId;
      bodyHtml = `
        <div class="ev-body sys-body">${esc(text)}</div>
        ${childId ? `<button type="button" class="ev-child-link" data-open-run="${esc(childId)}">${childIcon}<span>Open child run: ${esc(childLabel)}</span></button>` : ""}
      `;
    } else if (kind === "think") {
      const isLong = text.length > 420;
      const isOpen = state.expandedEvents.has(index);
      bodyHtml = `<div class="ev-body think-body ${isLong ? "clamped" : ""} ${isOpen ? "open" : ""}">${esc(text)}</div>`;
      if (isLong) {
        bodyHtml += `<button type="button" class="ev-expand-btn" data-expand-idx="${index}">${isOpen ? "Collapse" : "Show full thinking"}</button>`;
      }
    } else if (kind === "text") {
      const isLong = text.length > 900 || text.split("\n").length > 14;
      const isOpen = state.expandedEvents.has(index);
      bodyHtml = `<div class="ev-body md ${isLong ? "clamped" : ""} ${isOpen ? "open" : ""}">${renderMarkdown(text)}</div>`;
      if (isLong) {
        bodyHtml += `<button type="button" class="ev-expand-btn" data-expand-idx="${index}">${isOpen ? "Collapse message" : "Show full message"}</button>`;
      }
    } else if (kind === "system" || kind === "final") {
      bodyHtml = `<div class="ev-body sys-body">${esc(text)}</div>`;
    } else if (kind === "question" || kind === "note" || kind === "steer") {
      bodyHtml = `<div class="ev-body">${esc(text)}</div>`;
    } else {
      bodyHtml = `<div class="ev-body"><pre class="ev-code">${esc(text)}</pre></div>`;
    }

    el.innerHTML = `
      <div class="ev-head">
        <span class="ev-badge ${esc(kind)}">${esc(label)}</span>
        <span class="ev-ts" title="${esc(fmtFull(ev.ts))}">${esc(fmtTs(ev.ts))}</span>
      </div>
      ${bodyHtml}
    `;
    return el;
  }

  function updateEventFilterCounts(events) {
    const counts = { all: events.length, think: 0, tool: 0, text: 0, warn: 0, child_spawn: 0 };
    for (const ev of events) {
      const b = eventFilterBucket(ev);
      if (b in counts) counts[b] += 1;
    }
    $("ev-count-all").textContent = String(counts.all);
    $("ev-count-think").textContent = String(counts.think);
    $("ev-count-tool").textContent = String(counts.tool);
    $("ev-count-text").textContent = String(counts.text);
    $("ev-count-warn").textContent = String(counts.warn);
    $("ev-count-child").textContent = String(counts.child_spawn);

    document.querySelectorAll(".ev-filter").forEach((btn) => {
      const selected = btn.dataset.evFilter === state.detailEventFilter;
      btn.classList.toggle("active", selected);
      btn.setAttribute("aria-selected", String(selected));
    });
  }

  function eventFingerprint(ev) {
    if (!ev || typeof ev !== "object") return "";
    return `${ev.ts ?? ""}\x00${ev.kind ?? ""}\x00${ev.label ?? ""}\x00${ev.text ?? ""}\x00${ev.childRunId ?? ""}`;
  }

  function renderDensityToggle() {
    const toggle = $("detail-density-toggle");
    if (!toggle) return;
    toggle.querySelectorAll(".density-btn[data-density]").forEach((btn) => {
      const on = btn.dataset.density === state.detailDensity;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
    });
  }

  function renderTimeline(events, { forceRebuild = false } = {}) {
    renderDensityToggle();
    const coalesced = coalesceTimelineEvents(events, state.detailRun?.status || "");
    const densityVisible = [];
    for (let i = 0; i < coalesced.length; i += 1) {
      if (eventMatchesDensity(coalesced[i], state.detailDensity)) {
        densityVisible.push({ ev: coalesced[i], idx: i });
      }
    }
    updateEventFilterCounts(densityVisible.map((item) => item.ev));

    const capBanner = $("timeline-cap-banner");
    if (events.length >= MAX_DETAIL_EVENTS || state.detailTotalEvents > events.length) {
      capBanner.classList.remove("hidden");
      capBanner.textContent =
        state.detailTotalEvents > events.length
          ? `Showing latest ${events.length} of ${state.detailTotalEvents} timeline events.`
          : `Showing latest ${events.length} timeline events.`;
    } else {
      capBanner.classList.add("hidden");
    }

    const container = $("timeline");
    container.classList.toggle("is-compact", state.detailDensity === "compact");
    const emptyEl = $("timeline-empty");
    const filtered = [];
    for (const item of densityVisible) {
      if (eventMatchesFilter(item.ev, state.detailEventFilter)) {
        filtered.push(item);
      }
    }

    if (filtered.length === 0) {
      container.innerHTML = "";
      state.renderedFilteredSigs = [];
      state.renderedCoalescedKeys = [];
      state.renderedFilter = state.detailEventFilter;
      state.renderedDensity = state.detailDensity;
      emptyEl.classList.remove("hidden");
      updateToggleAllEventsButton();
      return;
    }
    emptyEl.classList.add("hidden");

    const nextSigs = filtered.map((item) => coalescedEventFingerprint(item.ev));
    const nextKeys = filtered.map((item) => item.ev._collapseKey || "");
    const existingCount = container.children.length;
    const sameContext =
      !forceRebuild &&
      state.renderedFilter === state.detailEventFilter &&
      state.renderedDensity === state.detailDensity &&
      existingCount > 0 &&
      filtered.length >= existingCount &&
      state.renderedFilteredSigs.length === existingCount &&
      Number(container.lastElementChild?.dataset.evIndex) === filtered[existingCount - 1]?.idx;

    let prefixMatchesAllButLast = sameContext;
    if (prefixMatchesAllButLast) {
      for (let i = 0; i < existingCount - 1; i += 1) {
        if (state.renderedFilteredSigs[i] !== nextSigs[i]) {
          prefixMatchesAllButLast = false;
          break;
        }
      }
    }

    const lastExactMatch =
      prefixMatchesAllButLast &&
      state.renderedFilteredSigs[existingCount - 1] === nextSigs[existingCount - 1];
    const lastStreamUpdate =
      prefixMatchesAllButLast &&
      !lastExactMatch &&
      Boolean(nextKeys[existingCount - 1]) &&
      state.renderedCoalescedKeys[existingCount - 1] === nextKeys[existingCount - 1];

    if (lastExactMatch) {
      if (filtered.length === existingCount) return;
      const frag = document.createDocumentFragment();
      for (let i = existingCount; i < filtered.length; i += 1) {
        frag.appendChild(buildEventNode(filtered[i].ev, filtered[i].idx));
      }
      container.appendChild(frag);
    } else if (lastStreamUpdate) {
      const updatedLast = buildEventNode(
        filtered[existingCount - 1].ev,
        filtered[existingCount - 1].idx,
      );
      updatedLast.style.animation = "none";
      container.lastElementChild.replaceWith(updatedLast);
      if (filtered.length > existingCount) {
        const frag = document.createDocumentFragment();
        for (let i = existingCount; i < filtered.length; i += 1) {
          frag.appendChild(buildEventNode(filtered[i].ev, filtered[i].idx));
        }
        container.appendChild(frag);
      }
    } else {
      const frag = document.createDocumentFragment();
      for (const item of filtered) {
        frag.appendChild(buildEventNode(item.ev, item.idx));
      }
      container.innerHTML = "";
      container.appendChild(frag);
    }

    state.renderedFilteredSigs = nextSigs;
    state.renderedCoalescedKeys = nextKeys;
    state.renderedFilter = state.detailEventFilter;
    state.renderedDensity = state.detailDensity;
    updateToggleAllEventsButton();

    if (state.autoFollow) {
      scrollToBottom();
    } else {
      updateJumpButton();
    }
  }

  function scrollToBottom() {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "auto" });
    $("btn-jump-latest").classList.add("hidden");
  }

  function isNearBottom() {
    const remaining =
      document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
    return remaining <= 56;
  }

  function updateJumpButton() {
    if (state.view !== "detail") {
      $("btn-jump-latest").classList.add("hidden");
      return;
    }
    const show = !state.autoFollow && !isNearBottom();
    $("btn-jump-latest").classList.toggle("hidden", !show);
  }

  // -------------------------------------------------------------------------
  // AI Providers Strip, Header Count Badge & Providers Modal (cc-switch UI)
  // -------------------------------------------------------------------------
  function ensureAgentsInitialized() {
    if (Array.isArray(state.agents) && state.agents.length > 0) return state.agents;
    state.agents = PROVIDER_ORDER.map((id) => {
      const meta = window.SwarmIcons?.getAgentMeta
        ? window.SwarmIcons.getAgentMeta(id)
        : { id, label: id, shortLabel: id.toUpperCase() };
      const enabled = state.settings?.enabledAgents?.[id] !== false;
      const enabledSource = state.settings?.enabledAgentsSource?.[id] || "default";
      return {
        id,
        label: meta.label,
        shortLabel: meta.shortLabel,
        enabled,
        enabledSource,
        available: Boolean(state.capabilities?.[id]?.available),
        bin: state.capabilities?.[id]?.bin || null,
        binSource: state.capabilities?.[id]?.source || null,
        experimental: id === "minimax",
        readonlyEnforcement: id === "minimax" ? "prompt-only" : id === "kimi" || id === "grok" ? "tool-filtered" : "native",
        models: state.capabilities?.models?.[id] || [],
        modelMeta: [],
        resolvedHomeDir: null,
        profiles: [],
        version: state.providerVersions.get(id) || null,
        ...(id === "grok" ? { flavor: null } : {}),
        loginHint: "",
        defaultModel: state.capabilities?.models?.defaults?.[id] || null,
        defaultModelSource: null,
        defaultEffort: state.settings?.agentOverrides?.[id]?.defaultEffort || null,
        defaultServiceTier: state.settings?.agentOverrides?.[id]?.defaultServiceTier || null,
        efforts: ["low", "medium", "high", "xhigh", ...(id === "claude" || id === "agy" || id === "kimi" || id === "grok" ? ["max"] : [])],
        modes: ["readonly", "write", "review"],
        capabilities: {
          supportsResume: true,
          supportsReview: true,
          supportsWorktree: true,
          supportsEffort: true,
          supportsContextWindow: id === "claude" || id === "codex",
          supportsServiceTier: id === "codex",
          supportsPerRunMcp: id === "claude" || id === "codex" || id === "dsh",
          supportsChrome: id === "claude",
          supportsOfficialPlugins: id === "claude" || id === "codex",
        },
        installHint: {},
        override: state.settings?.agentOverrides?.[id] || {},
        mcp: { registered: false, stale: false, path: null },
      };
    });
    state.agentMap = new Map(state.agents.map((a) => [a.id, a]));
    return state.agents;
  }

  function getAgentsList() {
    return ensureAgentsInitialized();
  }

  function renderProvidersHeaderButton() {
    const btn = $("btn-providers");
    if (!btn) return;
    const agents = getAgentsList();
    const enabledCount = agents.filter((a) => a.enabled).length;
    const installedCount = agents.filter((a) => a.available).length;
    const label = `AI Providers (${enabledCount}/${agents.length} active)`;
    btn.setAttribute("aria-label", label);
    btn.title = `${label} · ${installedCount} installed`;
  }

  function renderProviderStrip() {
    const strip = $("provider-strip");
    if (!strip) return;
    const agents = getAgentsList();
    const runCounts = new Map();
    for (const r of state.runs) {
      const k = normalizeAgentKey(r.agent);
      if (k) runCounts.set(k, (runCounts.get(k) || 0) + 1);
    }
    const isFiltering = state.agentFilter !== "all";
    strip.classList.toggle("has-filter", isFiltering);

    const lockSvg = `<span class="provider-pill-lock" aria-hidden="true"><svg class="icon" width="10" height="10" viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg></span>`;
    const pills = agents.map((a) => {
      const isEnvLocked = a.enabledSource === "env";
      const isFiltered = state.agentFilter === a.id;
      const count = runCounts.get(a.id) || 0;
      const cls = [
        "provider-pill",
        a.enabled ? "is-enabled" : "is-disabled",
        a.available ? "is-available" : "is-missing",
        isFiltered ? "is-filtered" : "",
        isEnvLocked ? "is-locked" : "",
      ]
        .filter(Boolean)
        .join(" ");

      let tipStatus = "";
      if (!a.enabled) {
        tipStatus = `Disabled in AI Providers${isEnvLocked ? " (env)" : ""} · ${isFiltered ? "Filtering history (click to clear)" : "Click to filter history"}`;
      } else if (!a.available) {
        tipStatus = `Active (Not installed)${isEnvLocked ? " (env)" : ""} · ${isFiltered ? "Filtering runs (click to clear)" : "Click to filter runs"}`;
      } else {
        tipStatus = `Active${isEnvLocked ? " (env)" : ""} · ${isFiltered ? "Filtering runs (click to clear)" : "Click to filter runs"}`;
      }

      return `
        <button type="button"
          class="${cls}"
          data-agent="${esc(a.id)}"
          data-provider-filter="${esc(a.id)}"
          data-testid="provider-strip-${esc(a.id)}"
          aria-pressed="${isFiltered ? "true" : "false"}"
          title="${esc(`${a.label} · ${tipStatus}`)}">
          ${agentIconHtml(a.id, 13)}
          <span class="provider-pill-label">${esc(a.shortLabel)}</span>
          ${!a.enabled ? `<span class="provider-pill-off">Off</span>` : ""}
          ${count > 0 ? `<span class="provider-pill-count">${count}</span>` : ""}
          ${isEnvLocked ? lockSvg : `<span class="provider-pill-dot" aria-hidden="true"></span>`}
        </button>
      `;
    });

    let filterBarHtml = "";
    if (isFiltering) {
      const filteredCount = getFilteredRuns().length;
      filterBarHtml = `
        <div class="provider-strip-filterbar" data-agent="${esc(state.agentFilter)}" data-testid="provider-strip-filterbar">
          <span class="provider-filter-summary">
            ${agentIconHtml(state.agentFilter, 12)}
            <span>Filtered: <strong>${esc(agentDisplayLabel(state.agentFilter))}</strong> · ${filteredCount} ${filteredCount === 1 ? "run" : "runs"}</span>
          </span>
          <button type="button" class="provider-filter-clear" data-clear-agent-filter="1" data-testid="provider-strip-clear" title="Clear AI filter">Clear ×</button>
        </div>
      `;
    }

    strip.innerHTML = `
      <div class="provider-strip-top">
        <div class="provider-strip-pills">${pills.join("")}</div>
        <button type="button" class="icon-btn provider-strip-gear" data-open-providers="1" data-testid="provider-strip-settings" aria-label="Manage AI Providers" title="Manage AI Providers, toggles, paths & Harness MCP">
          <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="2.3"/>
            <path d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1"/>
          </svg>
        </button>
      </div>
      ${filterBarHtml}
    `;
  }

  function isEditingInsideProvidersModal() {
    if (!state.providersModalOpen) return false;
    if (state.dirtyProviderForms.size > 0) return true;
    const active = document.activeElement;
    if (!active) return false;
    const modal = $("providers-modal");
    return Boolean(
      modal?.contains(active) &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT"),
    );
  }

  function formatProviderDefaultsSummary(agent) {
    const ov = agent?.override || {};
    const model = String(ov.defaultModel || agent?.defaultModel || "").trim();
    const modelSource = ov.defaultModel
      ? "override"
      : agent?.defaultModelSource || (model ? "cli" : "");
    const effort = String(ov.defaultEffort || agent?.defaultEffort || "").trim();
    const fast =
      agent?.id === "codex" &&
      String(ov.defaultServiceTier || agent?.defaultServiceTier || "").trim().toLowerCase() === "fast";
    const hasCustom = Boolean(ov.defaultModel || effort || fast);
    const htmlParts = [];
    const plainParts = [];
    if (model) {
      htmlParts.push(esc(model));
      plainParts.push(model);
    }
    if (effort) {
      htmlParts.push(esc(effort));
      plainParts.push(effort);
    }
    if (fast) {
      htmlParts.push(`<span class="provider-defaults-fast">⚡Fast</span>`);
      plainParts.push("⚡Fast");
    }
    if (htmlParts.length === 0) {
      return {
        html: "CLI default",
        text: "CLI default",
        isCustom: false,
        title: "Using CLI built-in defaults",
      };
    }
    const tipParts = [
      `Model: ${model ? `${model} (${modelSource === "override" ? "override" : "CLI default"})` : "CLI default"}`,
      `Effort: ${effort || "CLI default"}`,
    ];
    if (agent?.id === "codex") {
      tipParts.push(`Fast mode: ${fast ? "On (default)" : "Off"}`);
    }
    return {
      html: htmlParts.join(" · "),
      text: plainParts.join(" · "),
      isCustom: hasCustom,
      title: tipParts.join("\n"),
    };
  }

  const HOST_CONTEXT_SOURCE_ITEMS = [
    { key: "workspaceInstructions", label: "Workspace rules (AGENTS.md / CLAUDE.md)" },
    { key: "hostMemory", label: "Host memory" },
    { key: "sessionHistory", label: "Session history" },
    { key: "siblingRuns", label: "Related swarm runs" },
  ];

  function renderProvidersHostContextPanel() {
    const el = $("providers-host-context");
    if (!el) return;
    const enabled = state.settings.hostContextEnabled !== false;
    const isEnvLocked = state.settings.hostContextSource === "env";
    const sources = normalizeHostContextSources(state.settings.hostContextSources);
    const busy = state.hostContextBusy;
    const sourcesDisabled = !enabled || busy;

    const itemsHtml = HOST_CONTEXT_SOURCE_ITEMS.map((item) => {
      const checked = sources[item.key] !== false;
      return `
        <label class="host-context-source-item${sourcesDisabled ? " is-disabled" : ""}">
          <input type="checkbox"
            data-host-context-source="${esc(item.key)}"
            data-testid="host-context-src-${esc(item.key)}"
            ${checked ? " checked" : ""}
            ${sourcesDisabled ? " disabled" : ""}>
          <span>${esc(item.label)}</span>
        </label>
      `;
    }).join("");

    el.innerHTML = `
      <div class="host-context-head">
        <div class="host-context-title-wrap">
          <span class="host-context-title">Host Context &amp; Memory</span>
          ${isEnvLocked ? `<span class="provider-pill-tag env" data-testid="host-context-env-badge" title="Controlled by EXTERNAL_SWARM_HOST_CONTEXT">Overridden by env</span>` : ""}
        </div>
        <button type="button"
          class="sw-switch"
          role="switch"
          data-host-context-master="1"
          data-testid="host-context-master-switch"
          aria-checked="${enabled ? "true" : "false"}"
          aria-label="Share host context &amp; memory by default"
          title="${esc(isEnvLocked ? "Overridden by env (EXTERNAL_SWARM_HOST_CONTEXT)" : "Share host context & memory with new subagents by default")}"
          ${isEnvLocked || busy ? " disabled" : ""}></button>
      </div>
      <div class="host-context-desc">
        Share host context &amp; memory by default — pass selected workspace rules, project memory, recent chat excerpts, and sibling runs to new subagents (auto-redacted).
      </div>
      <div class="host-context-sources${!enabled ? " is-disabled" : ""}">
        ${itemsHtml}
      </div>
    `;
  }

  function providerInstallCommand(agent) {
    const hints = agent?.installHint || {};
    const platform = state.capabilities?.platform || (navigator.platform?.toLowerCase().includes("win") ? "win32" : "posix");
    if (platform === "win32") return hints.win32 || hints.posix || "";
    return hints.posix || hints.win32 || "";
  }

  function renderProviderTestResultHtml(agentId, result) {
    if (!result) return "";
    const elapsed = fmtTestElapsed(result.elapsedMs);
    if (result.ok) {
      const modeTitle = result.mode === "live" ? "Live Test OK" : "CLI Ready";
      const metaParts = [];
      if (result.version) metaParts.push(fmtVersionBadge(result.version));
      if (result.model) metaParts.push(result.model);
      if (elapsed) metaParts.push(elapsed);
      const outSnippet = result.mode === "live" && result.output
        ? `<div class="provider-test-output" title="${esc(result.output)}">Reply: ${esc(result.output)}</div>`
        : "";
      return `
        <div class="provider-test-result is-ok" data-testid="provider-test-result-${esc(agentId)}">
          <div class="provider-test-result-head">
            <svg class="icon provider-test-ok-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.2 8.4 6.4 11.5 12.8 4.8"/>
            </svg>
            <span class="provider-test-status">${esc(modeTitle)}</span>
            ${metaParts.length ? `<span class="provider-test-meta">${esc(metaParts.join(" · "))}</span>` : ""}
          </div>
          ${outSnippet}
        </div>
      `;
    }

    const diag = result.diagnosis && typeof result.diagnosis === "object" ? result.diagnosis : null;
    const catMeta = diagnosisCategoryMeta(diag?.category);
    const toneCls = catMeta.tone === "warn" ? "is-warn" : "is-err";
    const summary = diag?.summary || result.error || "Check failed";
    const fix = diag?.fix || "";
    const loginCmd = diag?.loginCommand || "";
    return `
      <div class="provider-test-result ${toneCls}" data-testid="provider-test-result-${esc(agentId)}">
        <div class="provider-test-result-head">
          <span class="provider-test-cat">${esc(catMeta.label)}</span>
          <span class="provider-test-status">${esc(summary)}</span>
          ${elapsed ? `<span class="provider-test-meta">${esc(elapsed)}</span>` : ""}
        </div>
        ${fix ? `<div class="provider-test-fix">${escWithInlineCode(fix)}</div>` : ""}
        ${
          loginCmd
            ? `
          <div class="diagnosis-cmd">
            <code>${esc(loginCmd)}</code>
            <button type="button" class="ghost-btn xs" data-copy="${esc(loginCmd)}" data-copy-label="Login command copied" data-testid="provider-test-copy-login-${esc(agentId)}">Copy</button>
          </div>
        `
            : ""
        }
      </div>
    `;
  }

  function renderProvidersModal({ preserveInputs = false } = {}) {
    if (!state.providersModalOpen) return;
    const listEl = $("providers-list");
    const summaryEl = $("providers-modal-summary");
    const envBanner = $("providers-env-banner");
    const syncAllBtn = $("btn-providers-sync-all");
    if (!listEl) return;

    if (syncAllBtn) {
      syncAllBtn.disabled = state.syncAllBusy;
      syncAllBtn.textContent = state.syncAllBusy ? "Syncing…" : "Sync All";
    }

    const agents = getAgentsList();
    const enabledCount = agents.filter((a) => a.enabled).length;
    const installedCount = agents.filter((a) => a.available).length;
    if (summaryEl) {
      summaryEl.textContent = `${enabledCount}/${agents.length} active · ${installedCount} installed`;
    }

    const hasEnvOverride = agents.some((a) => a.enabledSource === "env");
    if (envBanner) {
      envBanner.classList.toggle("hidden", !hasEnvOverride);
      if (hasEnvOverride) {
        envBanner.textContent =
          "Overridden by env: EXTERNAL_SWARM_ENABLED_AGENTS controls active providers. Clear that environment variable to toggle switches in UI.";
      }
    }

    if (preserveInputs && isEditingInsideProvidersModal()) {
      renderProvidersHostContextPanel();
      renderProvidersUpdateSection();
      return;
    }

    const rows = agents.map((a) => {
      const isExpanded = state.expandedProviderConfigs.has(a.id);
      const isEnvLocked = a.enabledSource === "env";
      const isLastEnabled = a.enabled && enabledCount <= 1;
      const isBusy = state.busyProviders.has(a.id) || state.syncAllBusy;
      const testPending = state.providerTestPending.get(a.id) || null;
      const testResult = state.providerTestResults.get(a.id) || null;
      const versionText = fmtVersionBadge(a.version || state.providerVersions.get(a.id) || "");
      const overrideErr = state.providerOverrideErrors.get(a.id) || "";
      const mcp = a.mcp || {};
      const mcpInfo = getProviderMcpPresentation(a);
      const installCmd = providerInstallCommand(a);
      const ov = a.override || {};
      const defaultEffortVal = String(ov.defaultEffort || a.defaultEffort || "").trim();
      const isFastDefault =
        a.id === "codex" &&
        String(ov.defaultServiceTier || a.defaultServiceTier || "").trim().toLowerCase() === "fast";
      const hasOverride = Boolean(
        ov.bin || ov.homeDir || ov.profile || ov.defaultModel || ov.defaultEffort || ov.defaultServiceTier,
      );
      const hasInvocationOverride = Boolean(ov.defaultModel || ov.defaultEffort || ov.defaultServiceTier);
      const modelSourceTag = ov.defaultModel
        ? { text: "override", isOverride: true }
        : a.defaultModelSource === "cli" || a.defaultModel
          ? { text: "CLI default", isOverride: false }
          : { text: "CLI default", isOverride: false };
      const supportsEffort = a.capabilities?.supportsEffort !== false;
      const efforts = Array.isArray(a.efforts) && a.efforts.length > 0
        ? a.efforts
        : ["low", "medium", "high", "xhigh"];
      const effortOptionsHtml = [
        `<option value="">CLI default</option>`,
        ...efforts.map(
          (ef) => `<option value="${esc(ef)}"${defaultEffortVal === ef ? " selected" : ""}>${esc(ef)}</option>`,
        ),
      ].join("");
      const defaultsSummary = formatProviderDefaultsSummary(a);
      const modelOptions = buildModelDatalistOptionsHtml(a);
      const profiles = Array.isArray(a.profiles) ? a.profiles : [];
      const hasProfileList = a.id === "dsh" || profiles.length > 0;
      const profileListId = a.id === "dsh" ? "dsh-profiles-list" : `provider-profiles-${a.id}`;
      const profileOptions = profiles.map((p) => `<option value="${esc(p)}"></option>`).join("");
      const homePlaceholder = a.resolvedHomeDir || "Default CLI home dir";

      let agyConfirmHtml = "";
      if (a.id === "agy" && state.pendingAgyMcpAction === "sync") {
        agyConfirmHtml = `
          <div class="provider-mcp-confirm" data-testid="agy-mcp-confirm" data-confirm-mode="sync">
            <div><strong>Confirm shared Antigravity config:</strong> AGY shares <code>~/.gemini/config/mcp_config.json</code> with Antigravity App/IDE. Register <code>external_swarm</code> MCP server there?</div>
            <div class="provider-mcp-confirm-actions">
              <button type="button" class="ghost-btn xs" data-provider-mcp-cancel="agy">Cancel</button>
              <button type="button" class="primary-btn xs" data-provider-sync-confirm="agy" data-testid="agy-mcp-confirm-btn"${isBusy ? " disabled" : ""}>Confirm Sync</button>
            </div>
          </div>
        `;
      } else if (a.id === "agy" && state.pendingAgyMcpAction === "unsync") {
        agyConfirmHtml = `
          <div class="provider-mcp-confirm" data-testid="agy-mcp-confirm" data-confirm-mode="unsync">
            <div><strong>Confirm shared Antigravity config:</strong> AGY shares <code>~/.gemini/config/mcp_config.json</code> with Antigravity App/IDE. Remove <code>external_swarm</code> MCP server from that file?</div>
            <div class="provider-mcp-confirm-actions">
              <button type="button" class="ghost-btn xs" data-provider-mcp-cancel="agy">Cancel</button>
              <button type="button" class="danger-btn xs" data-provider-unsync-confirm="agy" data-testid="agy-mcp-unsync-confirm-btn"${isBusy ? " disabled" : ""}>Confirm Unsync</button>
            </div>
          </div>
        `;
      }

      const mcpButtons = [];
      if (mcpInfo.showSync) {
        mcpButtons.push(
          `<button type="button" class="ghost-btn xs" data-provider-sync-mcp="${esc(a.id)}" data-testid="provider-sync-mcp-${esc(a.id)}"${isBusy ? " disabled" : ""}>${isBusy ? "Syncing…" : "Sync MCP"}</button>`,
        );
      }
      if (mcpInfo.showUnsync) {
        mcpButtons.push(
          `<button type="button" class="ghost-btn xs provider-unsync-btn" data-provider-unsync-mcp="${esc(a.id)}" data-testid="provider-unsync-mcp-${esc(a.id)}"${isBusy ? " disabled" : ""}>${isBusy ? "Working…" : "Unsync MCP"}</button>`,
        );
      }

      const codexFastRowHtml =
        a.id === "codex"
          ? `
            <div class="provider-fast-row" data-testid="provider-fast-row-codex">
              <div class="provider-fast-copy">
                <span class="provider-fast-title">⚡ Default Fast Mode</span>
                <span class="provider-fast-hint">Codex only · auto-applies when using default/unspecified model; override per run with Standard (--no-fast).</span>
              </div>
              <input type="hidden" name="defaultServiceTier" value="${isFastDefault ? "fast" : ""}">
              <button type="button"
                class="sw-switch provider-fast-switch"
                role="switch"
                data-provider-fast-toggle="codex"
                data-testid="provider-default-fast-codex"
                aria-checked="${isFastDefault ? "true" : "false"}"
                aria-label="Default Fast Mode for Codex"
                title="${isFastDefault ? "Disable Default Fast Mode for Codex" : "Enable Default Fast Mode for Codex"}"
                ${isBusy ? " disabled" : ""}></button>
            </div>
          `
          : "";

      const drawerHtml = isExpanded
        ? `
          <div class="provider-config-drawer" data-testid="provider-config-${esc(a.id)}">
            <form class="provider-override-form" data-provider-override-form="${esc(a.id)}">
              <div class="provider-invocation-box" data-testid="provider-invocation-${esc(a.id)}">
                <div class="provider-sub-head">
                  <span class="provider-sub-label">Default Invocation</span>
                  <span class="provider-field-source${hasInvocationOverride ? " is-override" : ""}">${hasInvocationOverride ? "override" : "CLI default"}</span>
                </div>
                <div class="provider-config-grid">
                  <label class="field">
                    <span class="provider-field-head">
                      <span class="field-label">Default Model</span>
                      <span class="provider-field-source${modelSourceTag.isOverride ? " is-override" : ""}" data-testid="provider-model-source-${esc(a.id)}">${esc(modelSourceTag.text)}</span>
                    </span>
                    <input type="text" name="defaultModel" list="provider-models-${esc(a.id)}" value="${esc(ov.defaultModel || "")}" placeholder="${esc(a.defaultModel || "CLI default")}" autocomplete="off">
                    <datalist id="provider-models-${esc(a.id)}">${modelOptions}</datalist>
                  </label>
                  <label class="field">
                    <span class="field-label">Default Effort</span>
                    <select name="defaultEffort" data-testid="provider-default-effort-${esc(a.id)}"${supportsEffort ? "" : " disabled"}>
                      ${effortOptionsHtml}
                    </select>
                  </label>
                </div>
                ${codexFastRowHtml}
              </div>
              <div class="provider-runtime-box" style="margin-top:8px">
                <div class="provider-sub-head">
                  <span class="provider-sub-label">CLI Path &amp; Environment</span>
                  ${a.id === "grok" && a.flavor ? `<span class="provider-flavor-badge" data-testid="provider-flavor-grok" title="Detected Grok CLI implementation flavor">Flavor: ${esc(a.flavor)}</span>` : ""}
                </div>
                <div class="provider-config-detected">
                  ${a.available ? `Detected: ${esc(a.bin || "(ok)")} (${esc(a.binSource || "path")})` : "Binary not detected automatically. Set an executable path below or install the CLI."}
                </div>
                <div class="provider-config-grid">
                  <label class="field">
                    <span class="field-label">Executable Path (bin)</span>
                    <input type="text" name="bin" value="${esc(ov.bin || "")}" placeholder="${esc(a.bin || "Auto-detect")}" autocomplete="off">
                  </label>
                  <label class="field">
                    <span class="field-label">Home / Config Dir (homeDir)</span>
                    <input type="text" name="homeDir" value="${esc(ov.homeDir || "")}" placeholder="${esc(homePlaceholder)}" title="${esc(a.resolvedHomeDir ? `Effective dir: ${a.resolvedHomeDir}` : "Default CLI home dir")}" autocomplete="off">
                    ${a.id === "grok" ? `<span class="field-hint provider-homedir-hint" data-testid="provider-homedir-hint-grok">Only <code>grok-build</code> reads <code>GROK_HOME</code>; <code>grok-cli</code> always uses <code>~/.grok</code>.</span>` : ""}
                  </label>
                  <label class="field">
                    <span class="field-label">Profile</span>
                    <input type="text" name="profile"${hasProfileList ? ` list="${esc(profileListId)}"` : ""} value="${esc(ov.profile || "")}" placeholder="${esc(profiles.length > 0 ? `Select or type (${profiles.length} found)` : "Optional profile")}" autocomplete="off">
                    ${hasProfileList ? `<datalist id="${esc(profileListId)}">${profileOptions}</datalist>` : ""}
                  </label>
                </div>
              </div>
              ${overrideErr ? `<div class="form-error" role="alert" style="margin-top:7px">${esc(overrideErr)}</div>` : ""}
              <div class="provider-config-actions" style="margin-top:8px">
                <div class="provider-config-btn-group">
                  <button type="submit" class="primary-btn xs" data-testid="provider-save-${esc(a.id)}"${isBusy ? " disabled" : ""}>Save Overrides</button>
                  <button type="button" class="ghost-btn xs" data-provider-clear-override="${esc(a.id)}"${!hasOverride || isBusy ? " disabled" : ""}>Clear Overrides</button>
                </div>
              </div>
            </form>
            <div class="provider-doctor-box" data-testid="provider-doctor-${esc(a.id)}">
              <div class="provider-sub-head">
                <span class="provider-sub-label">Connectivity &amp; Health</span>
                <div class="provider-config-btn-group">
                  <button type="button" class="ghost-btn xs" data-provider-test-cli="${esc(a.id)}" data-testid="provider-check-cli-${esc(a.id)}" title="Verify CLI executable and detect version (3s)"${isBusy || Boolean(testPending) ? " disabled" : ""}>
                    ${testPending === "version" ? `<span class="st-spinner xs" aria-hidden="true"></span><span>Checking…</span>` : "Check CLI"}
                  </button>
                  <button type="button" class="ghost-btn xs" data-provider-test-live="${esc(a.id)}" data-testid="provider-live-test-${esc(a.id)}" title="Run isolated 'Reply OK' connectivity probe (does not pollute runs)"${isBusy || Boolean(testPending) ? " disabled" : ""}>
                    ${testPending === "live" ? `<span class="st-spinner xs" aria-hidden="true"></span><span>Testing…</span>` : "Live Test"}
                  </button>
                </div>
              </div>
              ${renderProviderTestResultHtml(a.id, testResult)}
            </div>
            ${
              installCmd
                ? `
              <div class="provider-install-box">
                <div class="provider-sub-head">
                  <span class="provider-sub-label">Official Install Command</span>
                </div>
                <div class="provider-install-cmd">
                  <code>${esc(installCmd)}</code>
                  <button type="button" class="ghost-btn xs" data-copy="${esc(installCmd)}" data-copy-label="Install command copied">Copy</button>
                </div>
              </div>
            `
                : ""
            }
            <div class="provider-mcp-box">
              <div class="provider-sub-head">
                <span class="provider-sub-label">Harness MCP Registration</span>
                <span class="provider-pill-tag ${mcpInfo.cls}" data-testid="provider-mcp-pill-${esc(a.id)}" title="${esc(mcpInfo.tooltip)}">${esc(mcpInfo.label)}</span>
              </div>
              <div class="provider-mcp-desc">${esc(mcpInfo.desc)}</div>
              ${mcp.path ? `<div class="provider-mcp-path">${esc(mcp.path)}</div>` : ""}
              ${mcp.reason ? `<div class="field-hint">${esc(mcp.reason)}</div>` : ""}
              ${agyConfirmHtml}
              <div class="provider-config-actions">
                <div class="provider-config-btn-group">${mcpButtons.join("")}</div>
              </div>
            </div>
          </div>
        `
        : "";

      return `
        <article class="provider-row ${a.enabled ? "is-enabled" : "is-disabled"}" data-agent="${esc(a.id)}" data-testid="provider-row-${esc(a.id)}">
          <div class="provider-row-head">
            <div class="provider-row-left">
              <div class="provider-ico-box" data-agent="${esc(a.id)}">${agentIconHtml(a.id, 20)}</div>
              <div class="provider-row-info">
                <div class="provider-row-name-line">
                  <span class="provider-row-name">${esc(a.label)}</span>
                  <span class="provider-row-id">${esc(a.id)}</span>
                  ${versionText ? `<span class="provider-version-badge mono" data-testid="provider-version-${esc(a.id)}" title="Detected CLI version">${esc(versionText)}</span>` : ""}
                </div>
                <div class="provider-row-pills">
                  <span class="provider-pill-tag ${a.available ? "ok" : "missing"}" title="${esc(a.bin || "Not found")}">${a.available ? "Installed" : "Not found"}</span>
                  ${a.experimental ? `<span class="provider-pill-tag warn" title="Experimental adapter based on upstream CLI contract">Experimental</span>` : ""}
                  <span class="provider-pill-tag ${mcpInfo.cls}" data-testid="provider-row-mcp-${esc(a.id)}" title="${esc(mcpInfo.tooltip)}">${esc(mcpInfo.label)}</span>
                  ${isEnvLocked ? `<span class="provider-pill-tag env" title="Controlled by EXTERNAL_SWARM_ENABLED_AGENTS">Overridden by env</span>` : ""}
                </div>
                <div class="provider-defaults-row">
                  <span class="provider-defaults-pill${defaultsSummary.isCustom ? " is-custom" : ""}" data-testid="provider-defaults-${esc(a.id)}" title="${esc(defaultsSummary.title)}">${defaultsSummary.html}</span>
                </div>
              </div>
            </div>
            <div class="provider-row-right">
              <button type="button" class="provider-expand-btn" data-provider-expand="${esc(a.id)}" data-testid="provider-expand-${esc(a.id)}" aria-expanded="${isExpanded ? "true" : "false"}">
                <svg class="icon chevron" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>
                <span>Config</span>
              </button>
              <button type="button"
                class="sw-switch"
                role="switch"
                data-agent="${esc(a.id)}"
                data-provider-toggle="${esc(a.id)}"
                data-testid="provider-switch-${esc(a.id)}"
                data-last-enabled="${isLastEnabled ? "true" : "false"}"
                aria-checked="${a.enabled ? "true" : "false"}"
                aria-label="Toggle ${esc(a.label)}"
                title="${esc(isEnvLocked ? "Overridden by env (EXTERNAL_SWARM_ENABLED_AGENTS)" : isLastEnabled ? "At least one AI provider must remain active" : `${a.enabled ? "Disable" : "Enable"} ${a.label}`)}"
                ${isEnvLocked ? " disabled" : ""}></button>
            </div>
          </div>
          ${drawerHtml}
        </article>
      `;
    });

    listEl.innerHTML = rows.join("");
    renderProvidersHostContextPanel();
    renderProvidersUpdateSection();
  }

  // -------------------------------------------------------------------------
  // Silent Update Detection, One-Click Update Capsule & Hot-Swap Reload
  // -------------------------------------------------------------------------
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function describeUpdateBlockedReason(reason) {
    switch (String(reason || "").trim()) {
      case "ACTIVE_RUNS":
        return "active runs in progress";
      case "DIRTY_WORKTREE":
        return "uncommitted git changes in plugin folder";
      case "DIVERGED":
        return "local git branch diverged from upstream";
      case "NO_UPSTREAM":
        return "git branch has no upstream tracking branch";
      case "DETACHED_HEAD":
        return "git repository is in detached HEAD state";
      case "NON_GITHUB":
        return "non-GitHub git remote";
      case "GIT_UNAVAILABLE":
        return "git executable is unavailable";
      case "GIT_UNSAFE_DIR":
        return "git safe.directory check failed";
      default:
        return reason ? String(reason) : "auto-update unavailable";
    }
  }

  function formatUpdateErrorMessage(err) {
    const code = String(err?.code || "").trim();
    switch (code) {
      case "ACTIVE_RUNS":
        return "Cannot update while runs are active — wait for active runs to finish and retry";
      case "DIRTY_WORKTREE":
        return "Update blocked: uncommitted git changes in plugin folder";
      case "DIVERGED":
        return "Update blocked: local git branch has diverged from upstream";
      case "NO_UPSTREAM":
        return "Update blocked: git branch has no upstream tracking branch";
      case "DETACHED_HEAD":
        return "Update blocked: git repository is in detached HEAD state";
      case "GIT_UNAVAILABLE":
        return "Update blocked: git executable is unavailable";
      case "GIT_UNSAFE_DIR":
        return "Update blocked: git safe.directory check failed";
      case "UPDATE_IN_PROGRESS":
        return "An update is already in progress";
      default:
        return `Update failed: ${err?.message || "unexpected error"}`;
    }
  }

  function computeUpdateSummarySig(u) {
    if (!u || typeof u !== "object") return "";
    return JSON.stringify([
      Boolean(u.updateAvailable),
      u.latestVersion ?? null,
      u.status ?? null,
      u.canAutoUpdate ?? null,
    ]);
  }

  function extractUpdateFields(raw) {
    if (!raw || typeof raw !== "object") return null;
    const { ok: _ok, throttled: _throttled, updateResult: _res, ...rest } = raw;
    return rest;
  }

  function renderUpdateButton() {
    const btn = $("btn-update");
    if (!btn) return;

    if (state.updatePhase === "applying" || state.updatePhase === "reloading") {
      const label = state.updatePhase === "reloading" ? "Reloading…" : "Updating…";
      btn.className = "update-pill is-busy";
      btn.disabled = true;
      btn.dataset.updateState = state.updatePhase;
      btn.innerHTML = `<span class="st-spinner xs" aria-hidden="true"></span><span class="update-pill-text">${esc(label)}</span>`;
      btn.title =
        state.updatePhase === "reloading"
          ? "Waiting for updated External Swarm worker to become ready"
          : "Downloading and installing External Swarm update";
      btn.setAttribute("aria-label", btn.title);
      return;
    }

    const u = state.update;
    const isRestartPending = u?.status === "restart_pending";
    const shouldShow = Boolean(
      u &&
      u.enabled !== false &&
      u.status !== "disabled" &&
      (u.updateAvailable === true || isRestartPending),
    );

    if (!shouldShow) {
      btn.className = "update-pill hidden";
      btn.disabled = false;
      btn.textContent = "";
      btn.title = "";
      btn.removeAttribute("aria-label");
      delete btn.dataset.updateState;
      return;
    }

    const ver = fmtVersionBadge(u.latestVersion || u.diskVersion || "");
    if (isRestartPending) {
      const label = ver ? `↻ Reload ${ver}` : "↻ Reload";
      btn.className = "update-pill is-ready";
      btn.disabled = false;
      btn.dataset.updateState = "restart_pending";
      btn.innerHTML = `<span class="update-pill-dot" aria-hidden="true"></span><span class="update-pill-text">${esc(label)}</span>`;
      btn.title = ver
        ? `External Swarm ${ver} is installed on disk — click to reload`
        : "Updated version is installed on disk — click to reload";
      btn.setAttribute("aria-label", btn.title);
      return;
    }

    if (u.canAutoUpdate === false) {
      const label = ver ? `↑ ${ver}` : "↑ Update";
      const reasonText = describeUpdateBlockedReason(u.blockedReason);
      btn.className = "update-pill is-blocked";
      btn.disabled = false;
      btn.dataset.updateState = "blocked";
      btn.innerHTML = `<span class="update-pill-dot" aria-hidden="true"></span><span class="update-pill-text">${esc(label)}</span>`;
      btn.title = `Update ${ver || "available"} (${reasonText}) — click for details`;
      btn.setAttribute("aria-label", btn.title);
      return;
    }

    const label = ver ? `↑ ${ver} Update` : "↑ Update";
    const modeSuffix = u.installMode ? ` (${u.installMode})` : "";
    btn.className = "update-pill is-available";
    btn.disabled = false;
    btn.dataset.updateState = "available";
    btn.innerHTML = `<span class="update-pill-dot" aria-hidden="true"></span><span class="update-pill-text">${esc(label)}</span>`;
    btn.title = `Update External Swarm to ${ver || "latest"}${modeSuffix}`;
    btn.setAttribute("aria-label", btn.title);
  }

  function renderProvidersUpdateSection() {
    const el = $("providers-update-section");
    if (!el) return;

    const u = state.update || state.capabilities?.update || null;
    const currentVer = fmtVersionBadge(u?.currentVersion || state.capabilities?.version || "2.6.0");
    const installMode = String(u?.installMode || "").trim();
    const isRestartPending = u?.status === "restart_pending";
    const isAvailable = Boolean(u && u.enabled !== false && u.status !== "disabled" && (u.updateAvailable === true || isRestartPending));
    const canInstall = isRestartPending || (isAvailable && u?.canAutoUpdate !== false);
    const targetVer = fmtVersionBadge(u?.latestVersion || u?.diskVersion || "");
    const busy = state.updatePhase !== "idle";

    let panelTone = "";
    let statusTone = "";
    let statusText = "Ready to check for updates";

    if (state.updatePhase === "applying") {
      panelTone = "has-update";
      statusTone = "is-available";
      statusText = targetVer ? `Installing ${targetVer}…` : "Installing update…";
    } else if (state.updatePhase === "reloading") {
      panelTone = "is-ready";
      statusTone = "is-ok";
      statusText = targetVer ? `Reloading into ${targetVer}…` : "Reloading updated sidecar…";
    } else if (state.updatePhase === "checking") {
      statusText = "Checking for updates…";
    } else if (!u) {
      statusText = "Ready to check for updates";
    } else if (u.enabled === false || u.status === "disabled") {
      statusText = "Auto-check disabled (EXTERNAL_SWARM_UPDATE_CHECK=0)";
    } else if (isRestartPending) {
      panelTone = "is-ready";
      statusTone = "is-ok";
      statusText = targetVer
        ? `${targetVer} installed on disk — click Reload to activate.`
        : "Update installed on disk — click Reload to activate.";
    } else if (isAvailable && u.canAutoUpdate === false) {
      panelTone = "is-blocked";
      statusTone = "is-warn";
      statusText = `${targetVer || "Update"} available — ${describeUpdateBlockedReason(u.blockedReason)}`;
    } else if (isAvailable) {
      panelTone = "has-update";
      statusTone = "is-available";
      const checkedSuffix = u.checkedAt ? ` · checked ${fmtStarted(u.checkedAt)}` : "";
      statusText = `${targetVer || "Update"} available${checkedSuffix}`;
    } else if (u.status === "up_to_date") {
      statusTone = "is-ok";
      const checkedSuffix = u.checkedAt ? ` · checked ${fmtStarted(u.checkedAt)}` : "";
      statusText = `Up to date${checkedSuffix}`;
    } else if (u.status === "blocked") {
      panelTone = "is-blocked";
      statusTone = "is-warn";
      statusText = `Auto-update unavailable: ${describeUpdateBlockedReason(u.blockedReason)}`;
    } else if (u.status === "error") {
      panelTone = "is-error";
      statusTone = "is-err";
      statusText = u.diagnostic ? `Check failed: ${u.diagnostic}` : "Update check failed";
    } else if (u.status === "unknown") {
      panelTone = "is-blocked";
      statusTone = "is-warn";
      statusText = u.diagnostic || "Upstream reachable; version could not be determined";
    }

    el.className = ["plugin-update-panel", panelTone].filter(Boolean).join(" ");

    const showApplyBtn = state.updatePhase === "applying" || state.updatePhase === "reloading" || canInstall;
    const applyLabel =
      state.updatePhase === "reloading"
        ? "Reloading…"
        : state.updatePhase === "applying"
          ? "Updating…"
          : isRestartPending
            ? targetVer ? `Reload ${targetVer}` : "Reload"
            : targetVer ? `Update to ${targetVer}` : "Update";

    const applyBtnHtml = showApplyBtn
      ? `
        <button type="button"
          class="primary-btn xs"
          data-providers-apply-update="1"
          data-testid="providers-apply-update"
          ${busy ? " disabled" : ""}>
          ${state.updatePhase === "applying" || state.updatePhase === "reloading" ? `<span class="st-spinner xs" aria-hidden="true"></span><span>${esc(applyLabel)}</span>` : esc(applyLabel)}
        </button>
      `
      : "";

    const checkBtnHtml = `
      <button type="button"
        id="btn-providers-check-updates"
        class="ghost-btn xs"
        data-providers-check-updates="1"
        data-testid="providers-check-updates"
        title="Check for External Swarm plugin updates"
        ${busy ? " disabled" : ""}>
        ${state.updatePhase === "checking" ? `<span class="st-spinner xs" aria-hidden="true"></span><span>Checking…</span>` : "Check updates"}
      </button>
    `;

    el.innerHTML = `
      <div class="plugin-update-head">
        <div class="plugin-update-meta">
          <span class="plugin-update-title">Plugin Updates</span>
          <span class="provider-version-badge mono" data-testid="providers-update-version" title="Running plugin version">${esc(currentVer)}</span>
          ${installMode ? `<span class="provider-pill-tag" data-testid="providers-update-mode" title="Installation mode">${esc(installMode)}</span>` : ""}
        </div>
        <div class="plugin-update-actions">
          ${checkBtnHtml}
          ${applyBtnHtml}
        </div>
      </div>
      <div class="plugin-update-status ${statusTone}" data-testid="providers-update-status">${esc(statusText)}</div>
      ${state.lastUpdateError ? `<div class="plugin-update-error" role="alert" data-testid="providers-update-error">${esc(state.lastUpdateError)}</div>` : ""}
    `;
  }

  function maybeConsumeUpdateResult(fallbackVersion = "") {
    if (!state.updateResult || state.updateReloading) return;
    const res = state.updateResult;
    const key = `${res.from || ""}|${res.to || ""}|${res.at || ""}|${res.bootIdOld || ""}`;
    if (key === state.updateAckedKey) return;
    state.updateAckedKey = key;

    const toVer = fmtVersionBadge(res.to || fallbackVersion || "");
    let msg = toVer ? `✓ Updated to ${toVer}` : "✓ Updated External Swarm";
    if (res.hostReloadRecommended === true) {
      msg += " · Reload Antigravity if manifests changed";
    }
    toast(msg, { durationMs: res.hostReloadRecommended ? 6500 : 4800 });

    void apiFetch("/api/update/ack", {
      method: "POST",
      body: JSON.stringify({}),
    })
      .then(() => {
        state.updateResult = null;
      })
      .catch(() => {
        // Silent ignore
      });
  }

  function syncUpdateFromCapabilities(cap, { skipUpdate = false } = {}) {
    if (!cap || typeof cap !== "object") return;
    if (typeof cap.bootId === "string" && cap.bootId.trim()) {
      state.bootId = cap.bootId.trim();
    }
    if (!skipUpdate && state.updatePhase === "idle" && cap.update && typeof cap.update === "object") {
      state.update = { ...cap.update };
      state.updateSummarySig = computeUpdateSummarySig(state.update);
    }
    if (cap.updateResult && typeof cap.updateResult === "object") {
      state.updateResult = { ...cap.updateResult };
    } else if (cap.updateResult === null) {
      state.updateResult = null;
    }
    renderUpdateButton();
    if (state.providersModalOpen) {
      renderProvidersUpdateSection();
    }
    maybeConsumeUpdateResult(cap.version || "");
  }

  function syncUpdateFromRuns(runsUpdate) {
    if (!runsUpdate || typeof runsUpdate !== "object" || state.updateReloading || state.updatePhase !== "idle") {
      return;
    }
    const nextSig = computeUpdateSummarySig(runsUpdate);
    const prev = state.update && typeof state.update === "object" ? state.update : {};
    const merged = { ...prev, ...runsUpdate };
    if (runsUpdate.status === "disabled") {
      merged.enabled = false;
    } else if (runsUpdate.status && merged.enabled === undefined) {
      merged.enabled = true;
    }
    state.update = merged;
    const changed = nextSig !== state.updateSummarySig;
    if (changed) {
      state.updateSummarySig = nextSig;
    }
    renderUpdateButton();
    if (state.providersModalOpen) {
      renderProvidersUpdateSection();
    }
    if (changed && state.updatePhase === "idle") {
      void fetchUpdateStatus();
    }
  }

  async function fetchUpdateStatus() {
    if (state.updateReloading || state.updatePhase !== "idle") return null;
    const startSeq = state.updateReqSeq;
    try {
      const res = await apiFetch("/api/update", { method: "GET" });
      if (state.updateReloading || state.updatePhase !== "idle" || startSeq !== state.updateReqSeq) return null;
      const fields = extractUpdateFields(res);
      if (fields) {
        state.update = fields;
        state.updateSummarySig = computeUpdateSummarySig(state.update);
      }
      if (res?.updateResult && typeof res.updateResult === "object") {
        state.updateResult = { ...res.updateResult };
      } else if (res?.updateResult === null) {
        state.updateResult = null;
      }
      renderUpdateButton();
      if (state.providersModalOpen) {
        renderProvidersUpdateSection();
      }
      maybeConsumeUpdateResult(state.update?.currentVersion || "");
      return res;
    } catch {
      return null;
    }
  }

  async function handleCheckUpdates() {
    if (state.updatePhase !== "idle" || state.updateReloading) return;
    state.updateReqSeq += 1;
    state.updatePhase = "checking";
    state.lastUpdateError = "";
    renderProvidersUpdateSection();
    try {
      const res = await apiFetch("/api/update/check", {
        method: "POST",
        body: JSON.stringify({ force: true }),
      });
      const fields = extractUpdateFields(res);
      if (fields) {
        state.update = fields;
        state.updateSummarySig = computeUpdateSummarySig(state.update);
      }
      if (res?.updateResult && typeof res.updateResult === "object") {
        state.updateResult = { ...res.updateResult };
      }
      if (res?.throttled) {
        toast("Checked recently — wait a few seconds before checking again");
      } else if (res?.status === "restart_pending") {
        toast(`Update ${fmtVersionBadge(res.latestVersion)} ready — click Reload`);
      } else if (res?.updateAvailable) {
        toast(`Update available: ${fmtVersionBadge(res.latestVersion)}`);
      } else if (res?.status === "up_to_date") {
        toast(`Up to date (${fmtVersionBadge(res.currentVersion || state.capabilities?.version || "")})`);
      } else if (res?.status === "disabled" || res?.enabled === false) {
        toast("Update checks are disabled (EXTERNAL_SWARM_UPDATE_CHECK=0)");
      } else if (res?.status === "blocked") {
        toast(`Auto-update blocked: ${describeUpdateBlockedReason(res.blockedReason)}`);
      } else if (res?.status === "error") {
        toast(res.diagnostic ? `Update check failed: ${res.diagnostic}` : "Update check failed");
      } else {
        toast("Update check complete");
      }
    } catch (err) {
      const msg = err?.message || "Update check failed";
      state.lastUpdateError = msg;
      toast(`Update check failed: ${msg}`);
    } finally {
      if (state.updatePhase === "checking") {
        state.updatePhase = "idle";
      }
      renderUpdateButton();
      renderProvidersUpdateSection();
      maybeConsumeUpdateResult(state.update?.currentVersion || "");
    }
  }

  async function waitForHotSwapAndReload({ prevBootId = "", targetVersion = "" } = {}) {
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const deadline = Date.now() + UPDATE_RELOAD_TIMEOUT_MS;
    await sleep(550);
    while (Date.now() < deadline) {
      try {
        const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), 2500) : null;
        try {
          const res = await fetcher("/api/capabilities", {
            method: "GET",
            cache: "no-store",
            ...(ac ? { signal: ac.signal } : {}),
          });
          if (res.ok) {
            const cap = await res.json();
            if (cap?.bootId && (!prevBootId || cap.bootId !== prevBootId)) {
              const rootRes = await fetcher("/", {
                method: "GET",
                cache: "no-store",
                ...(ac ? { signal: ac.signal } : {}),
              });
              if (rootRes.ok) {
                clearPollTimer();
                performUiHotReload();
                return;
              }
            }
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch {
        // Transient network hiccup while worker swaps — keep polling until deadline
      }
      if (Date.now() >= deadline) break;
      await sleep(UPDATE_RELOAD_POLL_MS);
    }

    // Timeout fallback: never blindly reload — restore polling and guide the user cleanly
    state.updateReloading = false;
    state.updatePhase = "idle";
    if (targetVersion && state.update) {
      state.update = {
        ...state.update,
        status: "restart_pending",
        updateAvailable: true,
        latestVersion: targetVersion.replace(/^v/i, ""),
      };
      state.updateSummarySig = computeUpdateSummarySig(state.update);
    }
    renderUpdateButton();
    renderProvidersUpdateSection();
    scheduleNextPoll();
    toast(
      `Updated to ${targetVersion || "the latest version"} — reopen panel to load the new version`,
      { durationMs: 6000 },
    );
  }

  async function handleUpdateAction({ fromModal = false } = {}) {
    if (state.updatePhase === "applying" || state.updatePhase === "reloading" || state.updateReloading) {
      return;
    }

    const u = state.update;
    if (u && u.status !== "restart_pending" && u.canAutoUpdate === false) {
      const ver = fmtVersionBadge(u.latestVersion || "");
      const reasonText = describeUpdateBlockedReason(u.blockedReason);
      const msg = ver
        ? `Update ${ver} cannot auto-apply: ${reasonText}`
        : `Auto-update blocked: ${reasonText}`;
      if (!fromModal) {
        openProvidersModal({ scrollToUpdate: true });
      }
      toast(msg, { durationMs: 4500 });
      return;
    }

    const prevBootId = state.bootId || state.capabilities?.bootId || "";
    state.updateReqSeq += 1;
    state.updatePhase = "applying";
    state.lastUpdateError = "";
    clearPollTimer();
    renderUpdateButton();
    renderProvidersUpdateSection();

    try {
      const res = await apiFetch("/api/update/apply", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const targetVer = fmtVersionBadge(res?.newVersion || state.update?.latestVersion || "");

      if (res?.hotSwapping || res?.restarting) {
        state.updateReloading = true;
        state.updatePhase = "reloading";
        clearPollTimer();
        renderUpdateButton();
        renderProvidersUpdateSection();
        void waitForHotSwapAndReload({
          prevBootId: String(res.bootId || prevBootId || ""),
          targetVersion: targetVer,
        });
        return;
      }

      if (res?.queued) {
        state.updatePhase = "idle";
        renderUpdateButton();
        renderProvidersUpdateSection();
        scheduleNextPoll();
        toast(`Update queued — will apply after ${res.activeRunCount || 1} active run(s) finish`, {
          durationMs: 4500,
        });
        return;
      }

      state.updatePhase = "idle";
      if (res?.restartRequired) {
        if (state.update) {
          state.update = {
            ...state.update,
            status: "restart_pending",
            updateAvailable: true,
            latestVersion: (res.newVersion || state.update.latestVersion || "").replace(/^v/i, ""),
          };
          state.updateSummarySig = computeUpdateSummarySig(state.update);
        }
        renderUpdateButton();
        renderProvidersUpdateSection();
        scheduleNextPoll();
        toast(`Updated to ${targetVer || "the latest version"} — restart panel to apply`, {
          durationMs: 5500,
        });
        return;
      }

      await fetchUpdateStatus();
      renderUpdateButton();
      renderProvidersUpdateSection();
      scheduleNextPoll();
      toast(targetVer ? `✓ Updated to ${targetVer}` : "✓ Updated External Swarm", { durationMs: 4200 });
    } catch (err) {
      const msg = formatUpdateErrorMessage(err);
      state.updatePhase = "idle";
      state.updateReloading = false;
      state.lastUpdateError = msg;
      renderUpdateButton();
      renderProvidersUpdateSection();
      scheduleNextPoll();
      toast(msg, { durationMs: 4500 });
      void fetchUpdateStatus();
    }
  }

  function renderProviderUiAll({ preserveInputs = false } = {}) {
    renderProvidersHeaderButton();
    renderProviderStrip();
    if (state.providersModalOpen) {
      renderProvidersModal({ preserveInputs });
    }
    if (state.spawnModalOpen) {
      syncSpawnAgentOptions({ allowKeepCurrent: true });
      updateSpawnCapabilityHint();
      updateSpawnModelList();
    } else {
      syncSpawnAgentOptions({ allowKeepCurrent: true });
    }
    if (state.view === "detail" && state.detailRun) {
      renderDetailView(state.detailRun);
    }
  }

  function openProvidersModal({ scrollToUpdate = false } = {}) {
    state.providersModalOpen = true;
    state.pendingAgyMcpAction = null;
    renderProvidersModal();
    $("providers-modal")?.classList.remove("hidden");
    void fetchCapabilities({ refresh: true });
    if (scrollToUpdate) {
      requestAnimationFrame(() => {
        $("providers-update-section")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
  }

  function closeProvidersModal() {
    state.providersModalOpen = false;
    state.pendingAgyMcpAction = null;
    state.lastUpdateError = "";
    state.dirtyProviderForms.clear();
    $("providers-modal")?.classList.add("hidden");
    maybeFlushPendingReload();
  }

  async function toggleProviderEnabled(agentId, nextEnabled, { isUndo = false } = {}) {
    const id = normalizeAgentKey(agentId);
    const agent = state.agentMap.get(id) || getAgentsList().find((a) => a.id === id);
    if (!agent) return;

    if (agent.enabledSource === "env") {
      toast("Overridden by env (EXTERNAL_SWARM_ENABLED_AGENTS)");
      return;
    }

    const agents = getAgentsList();
    const enabledCount = agents.filter((a) => a.enabled).length;
    if (!nextEnabled && agent.enabled && enabledCount <= 1) {
      toast("At least one AI provider must remain active");
      return;
    }

    const prevEnabled = Boolean(agent.enabled);
    const prevSource = agent.enabledSource || "default";
    if (prevEnabled === nextEnabled) return;

    const seq = ++state.settingsClientSeq;
    state.latestAgentSeq.set(id, seq);
    state.inFlightAgentToggles.add(id);
    hideUndoToast();

    // Optimistic update
    agent.enabled = nextEnabled;
    agent.enabledSource = "persisted";
    if (!state.settings.enabledAgents) state.settings.enabledAgents = {};
    state.settings.enabledAgents[id] = nextEnabled;
    state.agentMap.set(id, agent);
    renderProviderUiAll({ preserveInputs: true });
    if (state.view === "board" && state.activeTab === "tree") {
      renderTree({ force: true });
    }

    try {
      const res = await apiFetch("/api/settings", {
        method: "POST",
        body: JSON.stringify({
          enabledAgents: { [id]: nextEnabled },
          clientSeq: seq,
        }),
      });
      if (state.latestAgentSeq.get(id) !== seq) {
        return; // Discard stale out-of-order response
      }
      state.inFlightAgentToggles.delete(id);
      if (seq === state.settingsClientSeq) {
        if (res?.settings) {
          applySettings(res.settings, { fromCapabilities: true });
          state.providerSettingsSig = computeProviderSettingsSig(res.settings);
        }
        if (isUndo) {
          hideUndoToast();
          toast(`Restored ${agent.label}`);
        } else {
          showUndoToast({
            message: `${agent.label} ${nextEnabled ? "enabled" : "disabled"}`,
            agentId: id,
            prevEnabled,
          });
        }
      }
      void fetchCapabilities({ refresh: true });
    } catch (err) {
      if (state.latestAgentSeq.get(id) !== seq) return;
      state.inFlightAgentToggles.delete(id);
      // Rollback optimistic change
      agent.enabled = prevEnabled;
      agent.enabledSource = prevSource;
      state.settings.enabledAgents[id] = prevEnabled;
      state.agentMap.set(id, agent);
      renderProviderUiAll({ preserveInputs: true });
      toast(err.message || `Failed to update ${agent.label}`);
    }
  }

  async function handleSaveProviderOverrides(agentId, formEl) {
    const id = normalizeAgentKey(agentId);
    if (!id || !formEl) return;
    const fields = {
      bin: String(formEl.querySelector('input[name="bin"]')?.value || "").trim(),
      homeDir: String(formEl.querySelector('input[name="homeDir"]')?.value || "").trim(),
      profile: String(formEl.querySelector('input[name="profile"]')?.value || "").trim(),
      defaultModel: String(formEl.querySelector('input[name="defaultModel"]')?.value || "").trim(),
      defaultEffort: String(formEl.querySelector('select[name="defaultEffort"]')?.value || "").trim(),
    };
    if (id === "codex") {
      const tierVal = String(formEl.querySelector('input[name="defaultServiceTier"]')?.value || "")
        .trim()
        .toLowerCase();
      fields.defaultServiceTier = tierVal === "fast" ? "fast" : "";
    }
    state.busyProviders.add(id);
    state.providerOverrideErrors.delete(id);
    renderProvidersModal();
    try {
      const seq = ++state.settingsClientSeq;
      const res = await apiFetch("/api/settings", {
        method: "POST",
        body: JSON.stringify({
          agentOverrides: { [id]: fields },
          clientSeq: seq,
        }),
      });
      state.dirtyProviderForms.delete(id);
      if (res?.settings) {
        applySettings(res.settings, { fromCapabilities: true });
        state.providerSettingsSig = computeProviderSettingsSig(res.settings);
      }
      await fetchCapabilities({ refresh: true });
      toast(`Saved overrides for ${agentDisplayLabel(id)}`);
    } catch (err) {
      state.providerOverrideErrors.set(id, err.message || "Failed to save overrides");
    } finally {
      state.busyProviders.delete(id);
      renderProvidersModal();
    }
  }

  async function handleClearProviderOverrides(agentId) {
    const id = normalizeAgentKey(agentId);
    if (!id) return;
    state.busyProviders.add(id);
    state.providerOverrideErrors.delete(id);
    renderProvidersModal();
    try {
      const seq = ++state.settingsClientSeq;
      const clearFields = {
        bin: "",
        homeDir: "",
        profile: "",
        defaultModel: "",
        defaultEffort: "",
      };
      if (id === "codex") clearFields.defaultServiceTier = "";
      const res = await apiFetch("/api/settings", {
        method: "POST",
        body: JSON.stringify({
          agentOverrides: { [id]: clearFields },
          clientSeq: seq,
        }),
      });
      state.dirtyProviderForms.delete(id);
      if (res?.settings) {
        applySettings(res.settings, { fromCapabilities: true });
        state.providerSettingsSig = computeProviderSettingsSig(res.settings);
      }
      await fetchCapabilities({ refresh: true });
      toast(`Cleared overrides for ${agentDisplayLabel(id)}`);
    } catch (err) {
      state.providerOverrideErrors.set(id, err.message || "Failed to clear overrides");
    } finally {
      state.busyProviders.delete(id);
      renderProvidersModal();
    }
  }

  async function handleUpdateHostContextSettings(patch, successMessage) {
    if (state.hostContextBusy) return;
    state.hostContextBusy = true;
    renderProvidersHostContextPanel();
    try {
      const seq = ++state.settingsClientSeq;
      const res = await apiFetch("/api/settings", {
        method: "POST",
        body: JSON.stringify({ ...patch, clientSeq: seq }),
      });
      if (res?.settings) {
        applySettings(res.settings, { fromCapabilities: true });
        state.providerSettingsSig = computeProviderSettingsSig(res.settings);
      }
      if (successMessage) toast(successMessage);
    } catch (err) {
      toast(err.message || "Failed to update host context settings");
    } finally {
      state.hostContextBusy = false;
      renderProvidersHostContextPanel();
    }
  }

  async function handleToggleDetailHostContext(runId) {
    if (!runId || state.selectedRunId !== runId) return;
    state.hostContextOpen = !state.hostContextOpen;
    if (state.detailRun) renderDetailView(state.detailRun);
    if (!state.hostContextOpen) return;

    const existing = state.hostContextCache.get(runId);
    if (existing && !existing.loading && !existing.error) return;

    state.hostContextCache.set(runId, { loading: true, error: "", available: false, markdown: "", bytes: 0 });
    if (state.detailRun && state.selectedRunId === runId) {
      renderDetailView(state.detailRun);
    }
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/host-context`, { method: "GET" });
      state.hostContextCache.set(runId, {
        loading: false,
        error: "",
        available: Boolean(res?.available),
        markdown: String(res?.markdown || ""),
        bytes: Number(res?.bytes || 0),
        meta: res?.meta || null,
      });
    } catch (err) {
      state.hostContextCache.set(runId, {
        loading: false,
        error: err?.message || "Unable to load host context",
        available: false,
        markdown: "",
        bytes: 0,
      });
    }
    if (state.view === "detail" && state.selectedRunId === runId && state.detailRun) {
      renderDetailView(state.detailRun);
    }
  }

  async function handleSyncProviderMcp(agentId, { confirm = false } = {}) {
    const id = normalizeAgentKey(agentId);
    if (!id) return;
    if (id === "agy" && !confirm) {
      state.pendingAgyMcpAction = "sync";
      renderProvidersModal();
      return;
    }
    state.pendingAgyMcpAction = null;
    state.busyProviders.add(id);
    renderProvidersModal();
    try {
      const res = await apiFetch(`/api/providers/${encodeURIComponent(id)}/sync-mcp`, {
        method: "POST",
        body: JSON.stringify({ confirm }),
      });
      await fetchCapabilities({ refresh: true });
      showSwarmToast(
        res?.changed
          ? `Harness MCP synced for ${agentDisplayLabel(id)}`
          : `Harness MCP already on for ${agentDisplayLabel(id)}`,
      );
    } catch (err) {
      if (id === "agy" && err?.code === "CONFIRM_REQUIRED") {
        state.pendingAgyMcpAction = "sync";
      } else {
        toast(`Harness MCP sync failed: ${err.message || "error"}`);
      }
    } finally {
      state.busyProviders.delete(id);
      renderProvidersModal();
    }
  }

  async function handleUnsyncProviderMcp(agentId, { confirm = false } = {}) {
    const id = normalizeAgentKey(agentId);
    if (!id) return;
    if (id === "agy" && !confirm) {
      state.pendingAgyMcpAction = "unsync";
      renderProvidersModal();
      return;
    }
    state.pendingAgyMcpAction = null;
    state.busyProviders.add(id);
    renderProvidersModal();
    try {
      const res = await apiFetch(`/api/providers/${encodeURIComponent(id)}/unsync-mcp`, {
        method: "POST",
        body: JSON.stringify({ confirm }),
      });
      await fetchCapabilities({ refresh: true });
      showSwarmToast(
        res?.changed
          ? `Harness MCP removed for ${agentDisplayLabel(id)}`
          : `Harness MCP already off for ${agentDisplayLabel(id)}`,
      );
    } catch (err) {
      if (id === "agy" && err?.code === "CONFIRM_REQUIRED") {
        state.pendingAgyMcpAction = "unsync";
      } else {
        toast(`Harness MCP unsync failed: ${err.message || "error"}`);
      }
    } finally {
      state.busyProviders.delete(id);
      renderProvidersModal();
    }
  }

  async function handleSyncAllProvidersMcp() {
    if (state.syncAllBusy) return;
    state.syncAllBusy = true;
    renderProvidersModal();
    try {
      const res = await apiFetch("/api/providers/sync-all-mcp", {
        method: "POST",
        body: JSON.stringify({ includeAgy: false }),
      });
      await fetchCapabilities({ refresh: true });
      const synced = Number(res?.syncedCount || 0);
      const skipped = Number(res?.skippedCount || 0);
      const failed = Number(res?.failedCount || 0);
      const agySkipped = Array.isArray(res?.results)
        && res.results.some((r) => r.id === "agy" && r.skipped && r.reason === "requires_confirm");
      const parts = [`${synced} synced`, `${skipped} skipped`];
      if (failed > 0) parts.push(`${failed} failed`);
      const suffix = agySkipped ? " (AGY requires confirm)" : "";
      showSwarmToast(`Sync All: ${parts.join(" · ")}${suffix}`, { durationMs: 4200 });
    } catch (err) {
      toast(`Sync All failed: ${err.message || "error"}`);
    } finally {
      state.syncAllBusy = false;
      renderProvidersModal();
    }
  }

  async function handleTestProvider(agentId, mode = "version") {
    const id = normalizeAgentKey(agentId);
    if (!id || state.providerTestPending.has(id)) return;
    const normMode = mode === "live" ? "live" : "version";
    state.providerTestPending.set(id, normMode);
    renderProvidersModal();
    try {
      const res = await apiFetch(`/api/providers/${encodeURIComponent(id)}/test`, {
        method: "POST",
        body: JSON.stringify({ mode: normMode }),
      });
      state.providerTestResults.set(id, { ...res, mode: res?.mode || normMode, testedAt: Date.now() });
      if (res?.version) {
        state.providerVersions.set(id, String(res.version));
        const agent = state.agentMap.get(id);
        if (agent) agent.version = String(res.version);
      }
      if (res?.flavor) {
        const agent = state.agentMap.get(id);
        if (agent) agent.flavor = String(res.flavor);
      }
      if (normMode === "version" && (res?.version || res?.flavor)) {
        void fetchCapabilities({ refresh: false });
      }
    } catch (err) {
      state.providerTestResults.set(id, {
        ok: false,
        mode: normMode,
        agent: id,
        error: err.message || "Test request failed",
        diagnosis: {
          category: "unknown",
          summary: err.message || "Provider check failed",
          fix: err.fix || "Verify the provider CLI configuration and retry.",
          loginCommand: null,
        },
        testedAt: Date.now(),
      });
    } finally {
      state.providerTestPending.delete(id);
      renderProvidersModal();
    }
  }

  // -------------------------------------------------------------------------
  // Spawn Modal (fully data-driven via capabilities.agents[])
  // -------------------------------------------------------------------------
  function syncSpawnAgentCardsSelection() {
    const sel = $("spawn-agent");
    const cardsEl = $("spawn-agent-cards");
    if (!sel || !cardsEl) return;
    const current = sel.value;
    cardsEl.querySelectorAll(".spawn-agent-card[data-spawn-agent]").forEach((btn) => {
      const on = btn.dataset.spawnAgent === current;
      btn.classList.toggle("is-selected", on);
      btn.setAttribute("aria-checked", String(on));
    });
  }

  function syncSpawnAgentOptions({ preferredAgent = "", allowKeepCurrent = true } = {}) {
    const sel = $("spawn-agent");
    const cardsEl = $("spawn-agent-cards");
    if (!sel) return;

    const agents = getAgentsList();
    const enabledAgents = agents.filter((a) => a.enabled);
    const list = enabledAgents.length > 0 ? enabledAgents : agents;
    const prevVal = sel.value;

    sel.innerHTML = list
      .map((a) => {
        const suffix = a.available ? "" : " (not installed)";
        return `<option value="${esc(a.id)}"${a.available ? "" : " disabled"}>${esc(a.label)} (${esc(a.id)})${suffix}</option>`;
      })
      .join("");

    const prefKey = normalizeAgentKey(preferredAgent);
    const prefObj = prefKey ? list.find((a) => a.id === prefKey) : null;
    const prevObj = allowKeepCurrent && prevVal ? list.find((a) => a.id === prevVal) : null;
    const firstAvailable = list.find((a) => a.available) || null;
    const chosen =
      (prefObj && prefObj.available ? prefObj : null) ||
      (prevObj && prevObj.available ? prevObj : null) ||
      firstAvailable ||
      (prevObj || list[0] || null);

    if (chosen) {
      sel.value = chosen.id;
    }

    if (cardsEl) {
      cardsEl.innerHTML = list
        .map((a) => {
          const selected = chosen && a.id === chosen.id;
          const unavail = !a.available;
          const cls = [
            "spawn-agent-card",
            selected ? "is-selected" : "",
            unavail ? "is-unavailable" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `
            <button type="button"
              class="${cls}"
              role="radio"
              aria-checked="${selected ? "true" : "false"}"
              data-agent="${esc(a.id)}"
              data-spawn-agent="${esc(a.id)}"
              data-testid="spawn-card-${esc(a.id)}"
              title="${esc(unavail ? `${a.label} is not installed` : `Select ${a.label}`)}"
              ${unavail ? " disabled" : ""}>
              ${agentIconHtml(a.id, 14)}
              <span>${esc(a.shortLabel)}</span>
            </button>
          `;
        })
        .join("");
    }
  }

  function updateSpawnAgentNotices() {
    const noticesEl = $("spawn-agent-notices");
    if (!noticesEl) return;
    const agentId = $("spawn-agent")?.value || "";
    const mode = $("spawn-mode")?.value || "readonly";
    const agentObj = getAgentCapability(agentId);
    if (!agentObj) {
      noticesEl.classList.add("hidden");
      noticesEl.innerHTML = "";
      return;
    }

    const notices = [];
    if (!agentObj.available) {
      notices.push({
        tone: "err",
        text: `${agentObj.label} CLI was not detected. Open AI Providers to configure a custom executable path or copy the install command.`,
      });
    }
    if (agentObj.experimental) {
      notices.push({
        tone: "warn",
        text: `Experimental provider: ${agentObj.label} adapter is built from upstream CLI contract and may require verifying local CLI version.`,
      });
    }
    if (mode === "readonly" && agentObj.readonlyEnforcement === "prompt-only") {
      notices.push({
        tone: "warn",
        text: `Readonly note: ${agentObj.label} lacks a native read-only sandbox; readonly mode enforces prompt-only guardrails.`,
      });
    } else if (mode === "readonly" && agentObj.readonlyEnforcement === "tool-filtered") {
      const detailText =
        agentObj.id === "grok"
          ? agentObj.flavor === "grok-cli"
            ? `Readonly note: ${agentObj.label} (grok-cli) enforces prompt-only read-only guardrails.`
            : `Readonly note: ${agentObj.label} restricts tools via --tools in grok-build (prompt-only in grok-cli).`
          : `Readonly note: ${agentObj.label} restricts tools via a read-only agent profile on fresh runs (prompt-only on resume).`;
      notices.push({
        tone: "info",
        text: detailText,
      });
    }

    if (notices.length === 0) {
      noticesEl.classList.add("hidden");
      noticesEl.innerHTML = "";
      return;
    }
    noticesEl.classList.remove("hidden");
    noticesEl.innerHTML = notices
      .map((n) => `<div class="spawn-notice ${esc(n.tone)}">${esc(n.text)}</div>`)
      .join("");
  }

  function updateSpawnModelList() {
    const datalist = $("spawn-model-list");
    const modelInput = $("spawn-model");
    if (!datalist) return;
    const agentId = $("spawn-agent")?.value || "claude";
    const agentObj = getAgentCapability(agentId);
    const caps = agentObj?.capabilities || {};
    const ov = agentObj?.override || state.settings?.agentOverrides?.[agentId] || {};
    const models = agentObj?.models || state.capabilities?.models?.[agentId];
    const defaultModel = ov.defaultModel || agentObj?.defaultModel || state.capabilities?.models?.defaults?.[agentId];
    const defaultModelSource = ov.defaultModel ? "override" : agentObj?.defaultModelSource || (defaultModel ? "cli" : "");
    const defaultEffort = String(ov.defaultEffort || agentObj?.defaultEffort || "").trim();
    const defaultServiceTier = String(ov.defaultServiceTier || agentObj?.defaultServiceTier || "").trim().toLowerCase();
    const list = Array.isArray(models) ? models : [];
    datalist.innerHTML = buildModelDatalistOptionsHtml(agentObj, list);
    if (modelInput) {
      if (defaultModel) {
        modelInput.placeholder =
          defaultModelSource === "override"
            ? `Provider default (${defaultModel})`
            : `default (${defaultModel})`;
      } else {
        modelInput.placeholder = "default";
      }
    }

    const defaultsSummaryEl = $("spawn-defaults-summary");
    if (defaultsSummaryEl) {
      const summary = formatProviderDefaultsSummary(agentObj || { id: agentId, override: ov });
      defaultsSummaryEl.textContent = `Defaults: ${summary.text}`;
      defaultsSummaryEl.title = summary.title;
    }

    // Modes
    const modeSel = $("spawn-mode");
    if (modeSel && Array.isArray(agentObj?.modes) && agentObj.modes.length > 0) {
      const prevMode = modeSel.value;
      const desired = agentObj.modes;
      const existingVals = [...modeSel.options].map((o) => o.value);
      if (existingVals.join(",") !== desired.join(",")) {
        modeSel.innerHTML = desired.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");
      }
      if (desired.includes(prevMode)) {
        modeSel.value = prevMode;
      }
    }

    // Efforts
    const effortSel = $("spawn-effort");
    const effortField = effortSel?.closest('[data-spawn-field="effort"]');
    if (effortSel) {
      const supportsEffort = caps.supportsEffort !== false;
      const efforts = Array.isArray(agentObj?.efforts) && agentObj.efforts.length > 0
        ? agentObj.efforts
        : ["low", "medium", "high", "xhigh"];
      const prevEffort = effortSel.value;
      const defaultEffortOptLabel = defaultEffort ? `Provider default (${defaultEffort})` : "default";
      effortSel.innerHTML = [
        `<option value="">${esc(defaultEffortOptLabel)}</option>`,
        ...efforts.map((ef) => `<option value="${esc(ef)}">${esc(ef)}</option>`),
      ].join("");
      effortSel.value = efforts.includes(prevEffort) ? prevEffort : "";
      effortSel.disabled = !supportsEffort;
      effortField?.classList.toggle("is-disabled", !supportsEffort);
    }

    // Context Window
    const ctxInput = $("spawn-context");
    const ctxField = ctxInput?.closest('[data-spawn-field="contextWindow"]');
    if (ctxInput) {
      const supportsCtx = caps.supportsContextWindow ?? (agentId === "claude" || agentId === "codex");
      ctxInput.disabled = !supportsCtx;
      ctxField?.classList.toggle("hidden", !supportsCtx);
      if (!supportsCtx) {
        ctxInput.value = "";
        ctxInput.placeholder = "Managed by CLI";
      } else if (agentId === "claude") {
        const cCtx = String(state.settings?.claudeContextWindow || "1m").toUpperCase();
        ctxInput.placeholder = cCtx === "DEFAULT" ? "Default (CLI)" : `Default (${cCtx})`;
      } else {
        const gCtx = Number(state.settings?.codexContextWindow ?? 666000);
        const label = gCtx > 0 ? (gCtx >= 1000 ? `${Math.round(gCtx / 1000)}K` : String(gCtx)) : "CLI";
        ctxInput.placeholder = `Default (${label})`;
      }
    }

    // Service Tier
    const tierSel = $("spawn-service-tier");
    const tierField = tierSel?.closest('[data-spawn-field="serviceTier"]');
    if (tierSel) {
      const supportsTier = caps.supportsServiceTier ?? (agentId === "codex");
      tierSel.disabled = !supportsTier;
      tierField?.classList.toggle("hidden", !supportsTier);
      const isDefaultFast = supportsTier && defaultServiceTier === "fast";
      const emptyOpt = tierSel.querySelector('option[value=""]');
      if (emptyOpt) {
        emptyOpt.textContent = isDefaultFast ? "Provider default (⚡Fast)" : "Provider default";
      }
      if (!supportsTier) tierSel.value = "";
    }

    // Official Plugins / Chrome
    const pluginsCb = $("spawn-official-plugins");
    const pluginsField = pluginsCb?.closest('[data-spawn-field="officialPlugins"]');
    if (pluginsCb) {
      const supportsPlugins = caps.supportsOfficialPlugins ?? (agentId === "claude" || agentId === "codex");
      pluginsCb.disabled = !supportsPlugins;
      pluginsField?.classList.toggle("hidden", !supportsPlugins);
    }

    syncSpawnAgentCardsSelection();
    updateSpawnAgentNotices();
  }

  function updateSpawnCapabilityHint() {
    const hintEl = $("spawn-cap-hint");
    if (!hintEl) return;
    const agentId = $("spawn-agent")?.value || "";
    const agentObj = getAgentCapability(agentId);
    const legacyCap = state.capabilities?.[agentId];
    if (agentObj) {
      hintEl.textContent = agentObj.available
        ? `Detected (${agentObj.binSource || "ok"})`
        : `${agentObj.label} binary not found (configure in AI Providers)`;
      return;
    }
    if (!legacyCap) {
      hintEl.textContent = "";
      return;
    }
    hintEl.textContent = legacyCap.available
      ? `Detected (${legacyCap.source || "ok"})`
      : `${agentId} binary not found (override via env or install CLI)`;
  }

  function selectOptionIfPresent(selectEl, val) {
    if (!selectEl || !val) return false;
    const str = String(val);
    if ([...selectEl.options].some((o) => o.value === str && !o.disabled)) {
      selectEl.value = str;
      return true;
    }
    return false;
  }

  function openSpawnModal({ parentRunId = "", cwd = "", rerunFrom = null } = {}) {
    state.spawnModalOpen = true;
    state.spawnModalOrigin = rerunFrom ? "rerun" : parentRunId ? "child" : "spawn";
    const modalTitle = $("spawn-modal-title");
    if (modalTitle) {
      modalTitle.textContent = rerunFrom
        ? "Re-run Subagent"
        : parentRunId
          ? "Spawn Child Subagent"
          : "Spawn External Subagent";
    }
    $("spawn-error").classList.add("hidden");
    $("spawn-error").textContent = "";
    $("spawn-title").value = "";
    $("spawn-prompt").value = "";
    $("spawn-model").value = "";
    $("spawn-effort").value = "";
    if ($("spawn-service-tier")) {
      $("spawn-service-tier").value = "";
    }
    $("spawn-mode").value = state.settings.defaultFullAccess !== false ? "write" : "readonly";
    $("spawn-cwd").value = cwd || resolveDefaultCwd();
    if ($("spawn-context")) {
      $("spawn-context").value = "";
    }
    const spawnTimeoutSel = $("spawn-timeout");
    if (spawnTimeoutSel) {
      spawnTimeoutSel.querySelectorAll('option[data-custom-rerun="1"]').forEach((opt) => opt.remove());
      spawnTimeoutSel.value = "";
    }
    if ($("spawn-full-access")) {
      $("spawn-full-access").checked = state.settings.defaultFullAccess !== false;
    }
    if ($("spawn-official-plugins")) {
      $("spawn-official-plugins").checked = state.settings.enableOfficialPlugins !== false;
    }
    if ($("spawn-worktree")) {
      $("spawn-worktree").checked = false;
    }
    if ($("spawn-include-host-context")) {
      $("spawn-include-host-context").checked = state.settings.hostContextEnabled !== false;
    }
    renderTimeoutControl();

    const parentSel = $("spawn-parent");
    const opts = [`<option value="">None (Root / Antigravity)</option>`];
    for (const r of state.runs) {
      opts.push(`<option value="${esc(r.runId)}">${esc(r.title || r.runId)} (${esc(r.agent)}, D${esc(finiteNumOrZero(r.depth))})</option>`);
    }
    parentSel.innerHTML = opts.join("");
    parentSel.value = rerunFrom ? "" : parentRunId || "";

    const lastPrefs = !rerunFrom && !parentRunId ? loadLastSpawnPrefs() : null;
    const parentRun = parentRunId
      ? state.runsById.get(parentRunId) || (state.detailRun?.runId === parentRunId ? state.detailRun : null)
      : null;
    const preferredAgent = rerunFrom
      ? rerunFrom.agent || ""
      : parentRun
        ? parentRun.agent || ""
        : lastPrefs?.agent || "";
    syncSpawnAgentOptions({ preferredAgent, allowKeepCurrent: false });

    updateSpawnCapabilityHint();
    updateSpawnModelList();

    const selectedAgent = $("spawn-agent")?.value || "";
    if (rerunFrom) {
      const sameAgent = !rerunFrom.agent || normalizeAgentKey(rerunFrom.agent) === selectedAgent;
      const { mode: normMode, hasFull } = normalizeSpawnMode(rerunFrom.mode);
      selectOptionIfPresent($("spawn-mode"), normMode);
      const srcModel = rerunFrom.model || rerunFrom.resolvedModel || "";
      if (sameAgent && srcModel) $("spawn-model").value = srcModel;
      if (rerunFrom.effort) selectOptionIfPresent($("spawn-effort"), rerunFrom.effort);
      const srcTier = rerunFrom.serviceTier || rerunFrom.resolvedServiceTier || "";
      if (sameAgent && srcTier && $("spawn-service-tier") && !$("spawn-service-tier").disabled) {
        selectOptionIfPresent($("spawn-service-tier"), srcTier);
      }
      if (sameAgent && rerunFrom.contextWindow && $("spawn-context") && !$("spawn-context").disabled) {
        $("spawn-context").value = String(rerunFrom.contextWindow);
      }
      $("spawn-cwd").value = rerunFrom.cwd || resolveDefaultCwd();
      $("spawn-title").value = rerunFrom.title || "";
      $("spawn-prompt").value = rerunFrom.prompt || "";
      if ($("spawn-full-access")) {
        $("spawn-full-access").checked = hasFull || rerunFrom.dangerFullAccess === true;
      }
      if ($("spawn-include-host-context") && rerunFrom.hostContext?.enabled !== undefined) {
        $("spawn-include-host-context").checked = Boolean(rerunFrom.hostContext.enabled);
      }
      if (spawnTimeoutSel) {
        const srcTimeoutSource = String(rerunFrom.timeoutSource || "").trim();
        const srcTimeoutSec = Number(rerunFrom.timeoutSec);
        if (
          srcTimeoutSource === "explicit-disabled" ||
          (rerunFrom.noTimeout && srcTimeoutSource !== "default")
        ) {
          spawnTimeoutSel.value = "none";
        } else if (
          srcTimeoutSource === "explicit" &&
          Number.isFinite(srcTimeoutSec) &&
          srcTimeoutSec > 0
        ) {
          const secVal = Number.isInteger(srcTimeoutSec) ? String(srcTimeoutSec) : String(Math.round(srcTimeoutSec));
          if (!selectOptionIfPresent(spawnTimeoutSel, secVal)) {
            const customOpt = document.createElement("option");
            customOpt.value = secVal;
            customOpt.textContent = `${fmtTimeoutSec(srcTimeoutSec)} (custom)`;
            customOpt.dataset.customRerun = "1";
            spawnTimeoutSel.appendChild(customOpt);
            spawnTimeoutSel.value = secVal;
          }
        } else {
          spawnTimeoutSel.value = "";
        }
      }
      updateSpawnAgentNotices();
    } else if (!parentRunId && lastPrefs) {
      if (lastPrefs.mode) selectOptionIfPresent($("spawn-mode"), lastPrefs.mode);
      if (typeof lastPrefs.cwd === "string" && lastPrefs.cwd.trim()) {
        $("spawn-cwd").value = lastPrefs.cwd.trim();
      }
      if (selectedAgent && normalizeAgentKey(lastPrefs.agent) === selectedAgent) {
        const currentSig = computeAgentDefaultsSig(selectedAgent);
        const savedSigs = lastPrefs.defaultsSig && typeof lastPrefs.defaultsSig === "object" ? lastPrefs.defaultsSig : null;
        const hasSavedSig = Boolean(savedSigs && Object.prototype.hasOwnProperty.call(savedSigs, selectedAgent));
        const ov = state.settings?.agentOverrides?.[selectedAgent] || {};
        const hasExplicitOverride = Boolean(ov.defaultModel || ov.defaultEffort || ov.defaultServiceTier);
        const defaultsChanged = hasSavedSig
          ? savedSigs[selectedAgent] !== currentSig
          : hasExplicitOverride;
        if (defaultsChanged) {
          saveLastSpawnPrefs({
            ...lastPrefs,
            model: "",
            effort: "",
            serviceTier: "",
            defaultsSig: { ...(savedSigs || {}), [selectedAgent]: currentSig },
          });
        } else {
          if (typeof lastPrefs.model === "string") $("spawn-model").value = lastPrefs.model;
          if (lastPrefs.effort) selectOptionIfPresent($("spawn-effort"), lastPrefs.effort);
          if (lastPrefs.serviceTier && $("spawn-service-tier") && !$("spawn-service-tier").disabled) {
            selectOptionIfPresent($("spawn-service-tier"), lastPrefs.serviceTier);
          }
        }
      }
      updateSpawnAgentNotices();
    }

    $("spawn-modal").classList.remove("hidden");
    $("spawn-prompt").focus();
  }

  function resetSpawnDefaults() {
    const agent = $("spawn-agent")?.value || "";
    if ($("spawn-model")) $("spawn-model").value = "";
    if ($("spawn-effort")) $("spawn-effort").value = "";
    if ($("spawn-service-tier")) $("spawn-service-tier").value = "";
    if ($("spawn-context")) $("spawn-context").value = "";
    const spawnTimeoutSel = $("spawn-timeout");
    if (spawnTimeoutSel) {
      spawnTimeoutSel.querySelectorAll('option[data-custom-rerun="1"]').forEach((opt) => opt.remove());
      spawnTimeoutSel.value = "";
    }
    if ($("spawn-include-host-context")) {
      $("spawn-include-host-context").checked = state.settings.hostContextEnabled !== false;
    }
    const prev = loadLastSpawnPrefs();
    if (prev && agent) {
      const prevSigs = prev.defaultsSig && typeof prev.defaultsSig === "object" ? { ...prev.defaultsSig } : {};
      prevSigs[agent] = computeAgentDefaultsSig(agent);
      saveLastSpawnPrefs({
        ...prev,
        agent,
        model: "",
        effort: "",
        serviceTier: "",
        defaultsSig: prevSigs,
      });
    }
    toast("Reset to provider defaults");
  }

  function closeSpawnModal() {
    state.spawnModalOpen = false;
    $("spawn-modal").classList.add("hidden");
    maybeFlushPendingReload();
  }

  async function submitSpawnModal() {
    const errEl = $("spawn-error");
    const submitBtn = $("btn-spawn-submit");
    errEl.classList.add("hidden");
    errEl.textContent = "";

    const agent = $("spawn-agent").value;
    const agentObj = getAgentCapability(agent);
    const caps = agentObj?.capabilities || {};
    const mode = $("spawn-mode").value;
    const model = $("spawn-model").value.trim();
    const effort = $("spawn-effort").value.trim();
    const serviceTier = $("spawn-service-tier") ? $("spawn-service-tier").value.trim() : "";
    const title = $("spawn-title").value.trim();
    const cwd = $("spawn-cwd").value.trim();
    const parentRunId = $("spawn-parent").value.trim();
    const contextWindow = $("spawn-context") ? $("spawn-context").value.trim() : "";
    const timeoutChoice = $("spawn-timeout") ? $("spawn-timeout").value.trim() : "";
    const dangerFullAccess = $("spawn-full-access")
      ? Boolean($("spawn-full-access").checked)
      : state.settings.defaultFullAccess !== false;
    const enableOfficialPlugins = $("spawn-official-plugins")
      ? Boolean($("spawn-official-plugins").checked)
      : state.settings.enableOfficialPlugins !== false;
    const worktree = Boolean($("spawn-worktree")?.checked);
    const includeHostContext = $("spawn-include-host-context")
      ? Boolean($("spawn-include-host-context").checked)
      : undefined;
    const prompt = $("spawn-prompt").value;

    if (!agent) {
      errEl.textContent = "No active AI provider selected.";
      errEl.classList.remove("hidden");
      return;
    }

    if (!prompt.trim() && mode !== "review") {
      errEl.textContent = "Prompt is required unless mode is review.";
      errEl.classList.remove("hidden");
      return;
    }

    const supportsTier = caps.supportsServiceTier ?? (agent === "codex");
    const supportsCtx = caps.supportsContextWindow ?? (agent === "claude" || agent === "codex");
    const supportsPlugins = caps.supportsOfficialPlugins ?? (agent === "claude" || agent === "codex");
    const supportsChrome = caps.supportsChrome ?? (agent === "claude");

    const spawnPayload = {
      agent,
      mode,
      model: model || undefined,
      effort: effort || undefined,
      serviceTier: supportsTier && serviceTier ? serviceTier : undefined,
      title: title || undefined,
      cwd: cwd || undefined,
      parentRunId: parentRunId || undefined,
      conversationId: state.conversationId || undefined,
      contextWindow: supportsCtx && contextWindow ? contextWindow : undefined,
      dangerFullAccess,
      enableOfficialPlugins: supportsPlugins ? enableOfficialPlugins : undefined,
      enableChrome: supportsChrome ? enableOfficialPlugins && state.settings.claudeChromeEnabled !== false : undefined,
      worktree,
      includeHostContext,
      prompt,
      caller: "panel",
    };
    if (timeoutChoice === "none") {
      spawnPayload.noTimeout = true;
    } else if (timeoutChoice) {
      const parsedSec = Number(timeoutChoice);
      if (Number.isFinite(parsedSec) && parsedSec > 0) {
        spawnPayload.timeoutSec = parsedSec;
      }
    }

    submitBtn.disabled = true;
    try {
      const res = await apiFetch("/api/runs/spawn", {
        method: "POST",
        body: JSON.stringify(spawnPayload),
      });
      if (state.spawnModalOrigin === "spawn") {
        const prevPrefs = loadLastSpawnPrefs() || {};
        const prevSigs =
          prevPrefs.defaultsSig && typeof prevPrefs.defaultsSig === "object"
            ? { ...prevPrefs.defaultsSig }
            : {};
        prevSigs[agent] = computeAgentDefaultsSig(agent);
        saveLastSpawnPrefs({
          agent,
          model,
          effort,
          mode,
          cwd,
          serviceTier: supportsTier ? serviceTier : "",
          defaultsSig: prevSigs,
        });
      }
      closeSpawnModal();
      toast(`Spawned ${agentShortLabel(agent)}: ${res.run?.title || res.run?.runId || "started"}`);
      await fetchRuns({ force: true });
      scheduleNextPoll();
      if (state.view === "detail" && state.selectedRunId) {
        await fetchRunDetail(state.selectedRunId, { forceRender: true });
      }
    } catch (err) {
      errEl.textContent = err.message || "Spawn failed";
      errEl.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // Data fetching & conditional live polling
  // -------------------------------------------------------------------------
  function isUiBusyForReload() {
    if (state.spawnModalOpen || state.providersModalOpen || state.exportModalOpen) return true;
    const fu = $("followup-prompt")?.value?.trim();
    const qa = $("question-answer-input")?.value?.trim();
    return Boolean(fu || qa);
  }

  function performUiHotReload() {
    try {
      sessionStorage.setItem(
        HOT_RELOAD_STORAGE_KEY,
        JSON.stringify({
          view: state.view,
          activeTab: state.activeTab,
          selectedRunId: state.selectedRunId,
          scope: state.scope,
          savedAt: Date.now(),
        }),
      );
    } catch {
      // Sandboxed iframe may disallow sessionStorage
    }
    window.location.reload();
  }

  function checkUiHotReload(nextVersion) {
    if (state.updateReloading || state.updatePhase === "applying") return;
    const ver = typeof nextVersion === "string" ? nextVersion.trim() : "";
    if (!ver) return;
    if (!state.uiVersion) {
      state.uiVersion = ver;
      return;
    }
    if (ver === state.uiVersion) return;
    if (isUiBusyForReload()) {
      if (!state.pendingReload) {
        state.pendingReload = true;
        toast("Plugin UI updated — reloading when idle");
      }
      return;
    }
    state.pendingReload = false;
    performUiHotReload();
  }

  function maybeFlushPendingReload() {
    if (state.pendingReload && !isUiBusyForReload()) {
      state.pendingReload = false;
      performUiHotReload();
    }
  }

  function consumeHotReloadState() {
    try {
      const raw = sessionStorage.getItem(HOT_RELOAD_STORAGE_KEY);
      if (!raw) return null;
      sessionStorage.removeItem(HOT_RELOAD_STORAGE_KEY);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      if (Date.now() - Number(parsed.savedAt || 0) > 15000) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function applyCapabilities(cap, { skipUpdate = false } = {}) {
    if (!cap || typeof cap !== "object") return;
    state.capabilities = cap;
    if (Array.isArray(cap.agents) && cap.agents.length > 0) {
      const nextAgents = cap.agents.map((a) => {
        const copy = { ...a };
        const prev = state.agentMap.get(copy.id);
        if (copy.version) {
          state.providerVersions.set(copy.id, String(copy.version));
        } else if (prev && prev.bin === copy.bin && state.providerVersions.has(copy.id)) {
          copy.version = state.providerVersions.get(copy.id);
        }
        if (copy.id === "grok" && !copy.flavor && prev && prev.bin === copy.bin && prev.flavor) {
          copy.flavor = prev.flavor;
        }
        if (state.inFlightAgentToggles.has(copy.id)) {
          if (prev) {
            copy.enabled = prev.enabled;
            copy.enabledSource = prev.enabledSource;
          }
        }
        return copy;
      });
      state.agents = nextAgents;
      state.agentMap = new Map(nextAgents.map((a) => [a.id, a]));
    }
    if (cap.uiVersion) {
      checkUiHotReload(cap.uiVersion);
    }
    syncUpdateFromCapabilities(cap, { skipUpdate });
    if (cap.settings) {
      applySettings(cap.settings, { fromCapabilities: true });
    } else {
      if (typeof cap.hostContextEnabled === "boolean") {
        state.settings.hostContextEnabled = cap.hostContextEnabled;
      }
      if (typeof cap.hostContextSource === "string") {
        state.settings.hostContextSource = cap.hostContextSource;
      }
      if (cap.hostContextSources && typeof cap.hostContextSources === "object") {
        state.settings.hostContextSources = normalizeHostContextSources(
          cap.hostContextSources,
          state.settings.hostContextSources,
        );
      }
      renderProviderUiAll({ preserveInputs: true });
    }
    updateSpawnCapabilityHint();
    updateSpawnModelList();
  }

  async function fetchCapabilities({ refresh = false } = {}) {
    if (state.capabilitiesInFlight && !refresh) return;
    const reqSeq = ++state.capabilitiesReqSeq;
    const startUpdateSeq = state.updateReqSeq;
    state.capabilitiesInFlight = true;
    try {
      const url = refresh ? "/api/capabilities?refresh=1" : "/api/capabilities";
      const cap = await apiFetch(url, { method: "GET" });
      if (reqSeq !== state.capabilitiesReqSeq) return;
      applyCapabilities(cap, { skipUpdate: startUpdateSeq !== state.updateReqSeq });
    } catch {
      // Ignore transient capabilities errors
    } finally {
      if (reqSeq === state.capabilitiesReqSeq) {
        state.capabilitiesInFlight = false;
      }
    }
  }

  let runsInFlightCount = 0;
  async function fetchRuns({ force = false } = {}) {
    if (state.updateReloading || state.updatePhase === "applying") return;
    if (runsInFlightCount > 0 && !force) return;
    const reqSeq = ++state.runsReqSeq;
    const reqScope = activeConversationScope();
    const startSettingsSeq = state.settingsClientSeq;
    runsInFlightCount += 1;
    try {
      const params = new URLSearchParams();
      if (reqScope) {
        params.set("conversationId", reqScope);
      }
      if (!force && state.lastSig) {
        params.set("sig", state.lastSig);
      }
      const qs = params.toString();
      const query = qs ? `/api/runs?${qs}` : "/api/runs";
      const data = await apiFetch(query, { method: "GET" });
      if (reqSeq !== state.runsReqSeq || reqScope !== activeConversationScope()) {
        return;
      }
      if (data?.uiVersion) {
        checkUiHotReload(data.uiVersion);
      }
      if (data && data.unchanged === true) {
        state.lastOk = Date.now();
        if (typeof data.sig === "string") state.lastSig = data.sig;
        updateLiveIndicator();
        return;
      }
      if (state.updateReloading || state.updatePhase === "applying") return;
      applyRunsSnapshot(data, { skipSettings: startSettingsSeq !== state.settingsClientSeq });
    } catch {
      updateLiveIndicator();
    } finally {
      runsInFlightCount = Math.max(0, runsInFlightCount - 1);
    }
  }

  function applyRunsSnapshot(data, { skipSettings = false } = {}) {
    if (!data || !Array.isArray(data.runs)) return;
    state.lastOk = Date.now();
    state.lastSig = typeof data.sig === "string" ? data.sig : "";
    state.otherRunsCount = Number(data.otherRunsCount || 0);
    state.runs = data.runs;
    state.runsById = new Map(data.runs.map((r) => [r.runId, r]));
    state.tree = Array.isArray(data.tree) ? data.tree : [];
    state.roots = Array.isArray(data.roots) ? data.roots : [];
    if (data.runsDir) state.runsDir = data.runsDir;
    if (data.update) syncUpdateFromRuns(data.update);
    if (data.settings && !skipSettings) applySettings(data.settings);
    state.summary = data.summary || { running: 0, done: 0, stopped: 0, failed: 0, total: data.runs.length };
    updateLiveIndicator();
    renderHeaderCountsAndButtons();

    if (state.view === "board") {
      renderActiveBoardTab();
    } else if (state.selectedRunId) {
      const found = state.runsById.get(state.selectedRunId);
      if (!found) {
        const isExhaustiveUnfiltered =
          !data.conversationId &&
          Number(data.otherRunsCount || 0) === 0 &&
          data.runs.length < 200 &&
          (data.summary?.total ?? data.runs.length) <= data.runs.length;
        if (isExhaustiveUnfiltered && state.detailRun?.runId === state.selectedRunId) {
          toast("Run was removed");
          showBoard();
          return;
        }
        void fetchRunDetail(state.selectedRunId);
        return;
      }
      const nextKey = `${found.status}:${found.updatedAt}:${found.eventCount}:${found.toolCount}:${(found.childRunIds || []).length}:${found.noTimeout ? 1 : 0}:${found.timeoutSec ?? ""}:${found.timeoutSource || ""}:${found.needsInput ? 1 : 0}:${found.pendingQuestion?.id || ""}:${found.pendingQuestion?.answeredAt || ""}:${found.worktree?.cleaned ? 1 : 0}:${(found.changedFiles || []).length}:${found.errorDiagnosis?.category || ""}:${found.mcpInjected ? 1 : 0}:${found.hostContext?.injected ? 1 : 0}:${found.hostContext?.itemCount || 0}:${data.epoch ?? ""}`;
      if (nextKey !== state.detailKey) {
        void fetchRunDetail(state.selectedRunId);
      }
    }
  }

  let detailReqSeq = 0;
  let detailInFlightCount = 0;
  async function fetchRunDetail(runId, { forceRender = false } = {}) {
    if (detailInFlightCount > 0 && !forceRender) return;
    const reqSeq = ++detailReqSeq;
    detailInFlightCount += 1;
    try {
      const data = await apiFetch(`/api/runs/${encodeURIComponent(runId)}?maxEvents=${MAX_DETAIL_EVENTS}`, {
        method: "GET",
      });
      if (reqSeq !== detailReqSeq || state.view !== "detail" || state.selectedRunId !== runId) return;
      state.lastOk = Date.now();
      state.detailRun = data.run;
      state.detailParent = data.parent || null;
      state.detailChildren = Array.isArray(data.children) ? data.children : [];
      state.detailTreeNode = data.treeNode || findTreeNodeById(state.tree, runId);
      const prevLen = state.detailEvents.length;
      state.detailEvents = Array.isArray(data.events) ? data.events : [];
      state.detailTotalEvents = data.totalEvents ?? state.detailEvents.length;
      state.detailKey = `${data.run.status}:${data.run.updatedAt}:${data.run.eventCount}:${data.run.toolCount}:${state.detailChildren.length}:${state.detailEvents.length}:${data.run.noTimeout ? 1 : 0}:${data.run.timeoutSec ?? ""}:${data.run.timeoutSource || ""}:${data.run.needsInput ? 1 : 0}:${data.run.pendingQuestion?.id || ""}:${data.run.pendingQuestion?.answeredAt || ""}:${data.run.worktree?.cleaned ? 1 : 0}:${(data.run.changedFiles || []).length}:${data.run.errorDiagnosis?.category || ""}:${data.run.mcpInjected ? 1 : 0}:${data.run.hostContext?.injected ? 1 : 0}:${data.run.hostContext?.itemCount || 0}`;
      renderDetailView(data.run);
      renderTimeline(state.detailEvents, { forceRebuild: forceRender || state.detailEvents.length < prevLen });
    } catch (err) {
      if (
        err?.status === 404 &&
        reqSeq === detailReqSeq &&
        state.view === "detail" &&
        state.selectedRunId === runId
      ) {
        toast("Run was removed");
        showBoard();
      }
    } finally {
      detailInFlightCount = Math.max(0, detailInFlightCount - 1);
    }
  }

  async function handleUpdateSettings(patch) {
    if (!patch || typeof patch !== "object") return;
    const touchesTimeout =
      patch.autoTimeoutEnabled !== undefined || patch.defaultTimeoutSec !== undefined;
    const prevAuto = state.settings.autoTimeoutEnabled;
    const prevSec = state.settings.defaultTimeoutSec;
    const prevEff = state.settings.effectiveTimeoutSec;
    const seq = ++state.settingsClientSeq;

    if (touchesTimeout) {
      state.latestTimeoutSeq = seq;
      state.timeoutSettingsInFlight += 1;

      const envLockedToggle =
        state.settings.envOverrides?.autoTimeout !== null &&
        state.settings.envOverrides?.autoTimeout !== undefined;
      const envLockedDuration =
        state.settings.envOverrides?.defaultTimeoutSec !== null &&
        state.settings.envOverrides?.defaultTimeoutSec !== undefined;

      if (patch.autoTimeoutEnabled !== undefined && !envLockedToggle) {
        state.settings.autoTimeoutEnabled = Boolean(patch.autoTimeoutEnabled);
      }
      if (
        patch.defaultTimeoutSec !== undefined &&
        !envLockedDuration &&
        Number.isFinite(Number(patch.defaultTimeoutSec)) &&
        Number(patch.defaultTimeoutSec) > 0
      ) {
        state.settings.defaultTimeoutSec = Number(patch.defaultTimeoutSec);
      }
      state.settings.effectiveTimeoutSec = state.settings.autoTimeoutEnabled
        ? state.settings.defaultTimeoutSec
        : null;
      renderTimeoutControl();
      if (state.view === "detail" && state.detailRun) {
        renderDetailView(state.detailRun);
      }
    }

    try {
      const res = await apiFetch("/api/settings", {
        method: "POST",
        body: JSON.stringify({ ...patch, clientSeq: seq }),
      });
      if (touchesTimeout) {
        state.timeoutSettingsInFlight = Math.max(0, state.timeoutSettingsInFlight - 1);
        if (state.latestTimeoutSeq !== seq) {
          return; // Discard stale out-of-order response
        }
      }
      if (res?.settings) {
        applySettings(res.settings, { forceTimeout: touchesTimeout });
        const s = res.settings;
        toast(
          s.autoTimeoutEnabled
            ? `Auto-stop enabled (${fmtTimeoutSec(s.defaultTimeoutSec)})`
            : "Auto-stop disabled (∞ Unlimited)",
        );
      }
    } catch (err) {
      if (touchesTimeout) {
        state.timeoutSettingsInFlight = Math.max(0, state.timeoutSettingsInFlight - 1);
        if (state.latestTimeoutSeq !== seq) {
          return;
        }
        state.settings.autoTimeoutEnabled = prevAuto;
        state.settings.defaultTimeoutSec = prevSec;
        state.settings.effectiveTimeoutSec = prevEff;
        if (state.view === "detail" && state.detailRun) {
          renderDetailView(state.detailRun);
        }
      }
      renderTimeoutControl();
      toast(`Settings update failed: ${err.message}`);
    }
  }

  async function handleDisableRunTimeout(runId) {
    if (!runId) return;
    try {
      const convScope = activeConversationScope();
      const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/timeout`, {
        method: "POST",
        body: JSON.stringify({
          noTimeout: true,
          conversationId: convScope || undefined,
        }),
      });
      if (Array.isArray(res.runs) && convScope === activeConversationScope()) {
        state.runsReqSeq += 1;
        applyRunsSnapshot(res);
      }
      toast("Auto-stop disabled for this run (∞ Unlimited)");
      if (state.view === "detail" && state.selectedRunId === runId) {
        await fetchRunDetail(runId, { forceRender: true });
      }
    } catch (err) {
      toast(`Disable timeout failed: ${err.message}`);
    }
  }

  async function handleKillRun(runId, { cascade = false } = {}) {
    try {
      const convScope = activeConversationScope();
      const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/kill`, {
        method: "POST",
        body: JSON.stringify({
          cascade,
          conversationId: convScope || undefined,
        }),
      });
      if (Array.isArray(res.runs) && convScope === activeConversationScope()) {
        state.runsReqSeq += 1;
        applyRunsSnapshot(res);
      } else {
        await fetchRuns({ force: true });
      }
      toast(res.reason || (cascade ? "Terminated run tree" : "Terminated subagent"));
      if (state.view === "detail" && state.selectedRunId === runId) {
        await fetchRunDetail(runId, { forceRender: true });
      }
    } catch (err) {
      toast(`Kill failed: ${err.message}`);
    }
  }

  async function handleClearFinished() {
    try {
      const convScope = activeConversationScope();
      const res = await apiFetch("/api/runs/clear", {
        method: "POST",
        body: JSON.stringify(convScope ? { conversationId: convScope } : {}),
      });
      state.raw.cache.clear();
      if (convScope === activeConversationScope()) {
        state.runsReqSeq += 1;
        applyRunsSnapshot(res);
      } else {
        await fetchRuns({ force: true });
      }
      const scopeSuffix = convScope ? " in this chat" : "";
      toast(`Cleared ${res.removed ?? 0} finished run${res.removed === 1 ? "" : "s"}${scopeSuffix}`);
    } catch (err) {
      toast(`Clear failed: ${err.message}`);
    }
  }

  async function handleFollowUpSubmit() {
    const targetRunId = state.selectedRunId;
    if (!targetRunId) return;
    const isActive = Boolean(state.detailRun && ACTIVE_STATUSES.has(state.detailRun.status));
    if (isActive) {
      return handleSteerSubmit();
    }
    if (pendingFollowUpRuns.has(targetRunId)) return;
    const inputEl = $("followup-prompt");
    const btn = $("btn-followup-send");
    const submittedText = inputEl.value.trim();
    if (!submittedText) {
      toast("Enter a follow-up prompt");
      return;
    }

    const mode = $("followup-mode").value;
    const effort = $("followup-effort").value;
    pendingFollowUpRuns.add(targetRunId);
    btn.disabled = true;
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(targetRunId)}/followup`, {
        method: "POST",
        body: JSON.stringify({
          prompt: submittedText,
          mode: mode || undefined,
          effort: effort || undefined,
          caller: "panel",
        }),
      });
      if (state.selectedRunId === targetRunId && inputEl.value.trim() === submittedText) {
        inputEl.value = "";
      }
      toast(`Follow-up started: ${res.run?.runId || "ok"}`);
      await fetchRuns({ force: true });
      scheduleNextPoll();
      if (state.view === "detail" && state.selectedRunId === targetRunId) {
        if (res.run?.runId) {
          await openRunDetail(res.run.runId);
        } else {
          await fetchRunDetail(targetRunId, { forceRender: true });
        }
      }
    } catch (err) {
      toast(`Follow-up failed: ${err.message}`);
    } finally {
      pendingFollowUpRuns.delete(targetRunId);
      if (state.view === "detail" && state.selectedRunId === targetRunId && state.detailRun) {
        const stillActive = ACTIVE_STATUSES.has(state.detailRun.status);
        btn.disabled = stillActive
          ? pendingSteerRuns.has(targetRunId)
          : !state.detailRun.sessionId || isAgentDisabled(state.detailRun.agent);
      }
    }
  }

  async function handleSteerSubmit() {
    const targetRunId = state.selectedRunId;
    if (!targetRunId) return;
    if (isRunSteerUnreachable(state.detailRun)) {
      toast("Live steer unavailable — no live channel or Harness MCP inbox attached");
      return;
    }
    if (pendingSteerRuns.has(targetRunId)) return;
    const inputEl = $("followup-prompt");
    const btn = $("btn-followup-send");
    const intEl = $("steer-interrupt");
    const submittedText = inputEl.value.trim();
    if (!submittedText) {
      toast("Enter a steering message");
      inputEl.focus();
      return;
    }

    const mode = intEl?.checked ? "interrupt" : "steer";
    const convScope = activeConversationScope();
    pendingSteerRuns.add(targetRunId);
    btn.disabled = true;
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(targetRunId)}/steer`, {
        method: "POST",
        body: JSON.stringify({
          message: submittedText,
          mode,
          sender: "panel",
          conversationId: convScope || undefined,
        }),
      });
      if (state.selectedRunId === targetRunId && inputEl.value.trim() === submittedText) {
        inputEl.value = "";
        if (intEl) intEl.checked = false;
      }
      if (Array.isArray(res.runs) && convScope === activeConversationScope()) {
        state.runsReqSeq += 1;
        applyRunsSnapshot(res);
      }
      if (res.deliveryMode === "unreachable") {
        toast(res.warning || "Steer inbox unreachable — wait for completion to Follow-up");
      } else {
        toast(
          res.delivered
            ? `Steer delivered live (${res.deliveryMethod || "live"})`
            : "Steer queued in Harness MCP inbox",
        );
      }
      if (state.view === "detail" && state.selectedRunId === targetRunId) {
        await fetchRunDetail(targetRunId, { forceRender: true });
      }
    } catch (err) {
      toast(`Steer failed: ${err.message}`);
    } finally {
      pendingSteerRuns.delete(targetRunId);
      if (state.view === "detail" && state.selectedRunId === targetRunId && state.detailRun) {
        const stillActive = ACTIVE_STATUSES.has(state.detailRun.status);
        btn.disabled = stillActive
          ? isRunSteerUnreachable(state.detailRun)
          : !state.detailRun.sessionId || isAgentDisabled(state.detailRun.agent) || pendingFollowUpRuns.has(targetRunId);
      }
    }
  }

  async function handleAnswerQuestion() {
    const targetRunId = state.selectedRunId;
    if (!targetRunId) return;
    if (pendingAnswerRuns.has(targetRunId)) return;
    const inputEl = $("question-answer-input");
    const btnEl = $("btn-answer-question");
    const submittedText = String(inputEl?.value || "").trim();
    if (!submittedText) {
      toast("Enter an answer first");
      inputEl?.focus();
      return;
    }
    const questionId = state.detailRun?.pendingQuestion?.id || undefined;
    const convScope = activeConversationScope();
    pendingAnswerRuns.add(targetRunId);
    if (btnEl) btnEl.disabled = true;
    if (inputEl) inputEl.disabled = true;
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(targetRunId)}/answer`, {
        method: "POST",
        body: JSON.stringify({
          answer: submittedText,
          questionId,
          conversationId: convScope || undefined,
        }),
      });
      if (inputEl && state.selectedRunId === targetRunId && inputEl.value.trim() === submittedText) {
        inputEl.value = "";
      }
      if (state.selectedRunId === targetRunId) {
        state.renderedQuestionKey = "";
      }
      if (Array.isArray(res.runs) && convScope === activeConversationScope()) {
        state.runsReqSeq += 1;
        applyRunsSnapshot(res);
      }
      toast("Answer sent to subagent");
      if (state.view === "detail" && state.selectedRunId === targetRunId) {
        await fetchRunDetail(targetRunId, { forceRender: true });
      }
    } catch (err) {
      toast(`Answer failed: ${err.message}`);
    } finally {
      pendingAnswerRuns.delete(targetRunId);
      if (state.view === "detail" && state.selectedRunId === targetRunId) {
        if (btnEl) btnEl.disabled = false;
        if (inputEl) inputEl.disabled = false;
      }
    }
  }

  async function handleCleanWorktree(runId) {
    if (!runId) return;
    const btn = $("btn-clean-worktree");
    if (btn) btn.disabled = true;
    try {
      const convScope = activeConversationScope();
      const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/worktree/cleanup`, {
        method: "POST",
        body: JSON.stringify({
          conversationId: convScope || undefined,
        }),
      });
      if (Array.isArray(res.runs) && convScope === activeConversationScope()) {
        state.runsReqSeq += 1;
        applyRunsSnapshot(res);
      }
      toast(res.alreadyCleaned ? "Worktree already cleaned" : "Managed worktree cleaned");
      if (state.view === "detail" && state.selectedRunId === runId) {
        await fetchRunDetail(runId, { forceRender: true });
      }
    } catch (err) {
      toast(`Worktree cleanup failed: ${err.message}`);
      if (btn) btn.disabled = false;
    }
  }

  function openExportModal(runId, markdown) {
    state.exportModalOpen = true;
    state.exportRunId = runId || "external-swarm";
    state.exportMarkdownText = String(markdown || "");
    const preview = $("export-md-preview");
    if (preview) {
      preview.value = state.exportMarkdownText;
    }
    $("export-modal")?.classList.remove("hidden");
    preview?.focus();
    preview?.select();
  }

  function closeExportModal() {
    state.exportModalOpen = false;
    $("export-modal")?.classList.add("hidden");
    maybeFlushPendingReload();
  }

  function downloadExportMarkdown() {
    const text = state.exportMarkdownText || $("export-md-preview")?.value || "";
    if (!text) return;
    const filename = `${(state.exportRunId || "external-swarm").replace(/[^A-Za-z0-9._-]/g, "_")}.md`;
    try {
      const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      toast(`Downloaded ${filename}`);
    } catch {
      toast("Download unavailable");
    }
  }

  async function handleExportMarkdown(runId) {
    if (!runId) return;
    const btn = $("btn-export-md");
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/export`, {
        method: "GET",
      });
      const markdown = String(res?.markdown || "");
      const copied = await copyText(markdown, "Markdown report copied", { silent: true });
      if (copied) {
        toast("Markdown report copied");
      } else {
        openExportModal(runId, markdown);
        toast("Export ready (clipboard unavailable)");
      }
    } catch (err) {
      toast(`Export failed: ${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // Visibility-aware conditional polling (matches official Swarm Board and avoids
  // exhausting Chromium's 6-connection-per-origin HTTP/1.1 pool across host panes).
  let pollTimer = null;
  function clearPollTimer() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function currentPollDelay() {
    const hasActive =
      (state.summary?.running || 0) > 0 ||
      (state.view === "detail" && ACTIVE_STATUSES.has(state.detailRun?.status));
    return hasActive ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  function scheduleNextPoll() {
    clearPollTimer();
    if (document.hidden || state.updateReloading || state.updatePhase === "applying") return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPollTick();
    }, currentPollDelay());
  }

  async function runPollTick({ force = false } = {}) {
    if (document.hidden || state.updateReloading || state.updatePhase === "applying") return;
    await fetchRuns({ force });
    if (state.updateReloading || state.updatePhase === "applying") return;
    if (
      state.view === "detail" &&
      state.selectedRunId &&
      (ACTIVE_STATUSES.has(state.detailRun?.status) || !state.runsById.has(state.selectedRunId))
    ) {
      await fetchRunDetail(state.selectedRunId);
    }
    scheduleNextPoll();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearPollTimer();
    } else if (!state.updateReloading && state.updatePhase !== "applying") {
      clearPollTimer();
      void runPollTick();
    }
  });

  window.addEventListener("focus", () => {
    if (!document.hidden && !state.updateReloading && state.updatePhase !== "applying" && runsInFlightCount === 0) {
      clearPollTimer();
      void runPollTick();
    }
  });

  function abortActiveRequests() {
    clearPollTimer();
    for (const ac of [...activeControllers]) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }
    activeControllers.clear();
  }

  window.addEventListener("pagehide", abortActiveRequests);
  window.addEventListener("beforeunload", abortActiveRequests);

  setInterval(() => {
    document.querySelectorAll(".live-duration[data-started-at]").forEach((el) => {
      const startedAt = Number(el.dataset.startedAt);
      if (Number.isFinite(startedAt)) {
        el.textContent = fmtDuration(Date.now() - startedAt);
      }
    });
  }, 1000);

  // -------------------------------------------------------------------------
  // DOM Event Wiring
  // -------------------------------------------------------------------------
  document.querySelectorAll(".tabs .tab[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchTab(btn.dataset.tab);
    });
  });

  $("view-board").querySelector(".tabs")?.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const tabs = [...document.querySelectorAll(".tabs .tab[data-tab]")];
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const next = tabs[(idx + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    switchTab(next.dataset.tab);
  });

  document.querySelectorAll(".scope-btn[data-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchScope(btn.dataset.scope);
    });
  });

  $("btn-empty-view-all")?.addEventListener("click", () => {
    switchScope("all");
  });

  $("btn-empty-clear-filters")?.addEventListener("click", () => {
    clearAllBoardFilters();
  });

  $("agent-filter-banner")?.addEventListener("click", (e) => {
    const clearBtn = e.target.closest("[data-clear-agent-filter]");
    if (clearBtn) {
      setAgentFilter("all");
    }
  });

  $("toggle-auto-timeout")?.addEventListener("change", (e) => {
    void handleUpdateSettings({ autoTimeoutEnabled: Boolean(e.target.checked) });
  });

  $("select-default-timeout")?.addEventListener("change", (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val > 0) {
      void handleUpdateSettings({ autoTimeoutEnabled: true, defaultTimeoutSec: val });
    }
  });

  document.querySelectorAll(".stat-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.statusFilter = btn.dataset.filter || "all";
      renderActiveBoardTab({ force: true });
    });
  });

  $("board-search").addEventListener("input", (e) => {
    state.search = e.target.value || "";
    renderActiveBoardTab({ force: true });
  });

  $("btn-providers")?.addEventListener("click", () => openProvidersModal());
  $("btn-update")?.addEventListener("click", () => {
    void handleUpdateAction({ fromModal: false });
  });
  $("btn-providers-close")?.addEventListener("click", closeProvidersModal);
  $("btn-providers-done")?.addEventListener("click", closeProvidersModal);
  $("btn-providers-sync-all")?.addEventListener("click", () => {
    void handleSyncAllProvidersMcp();
  });
  $("btn-providers-refresh")?.addEventListener("click", () => {
    void fetchCapabilities({ refresh: true }).then(() => {
      renderProvidersModal();
      toast("Refreshed AI providers");
    });
  });
  $("providers-modal")?.addEventListener("click", (e) => {
    if (e.target === $("providers-modal")) closeProvidersModal();
  });

  $("provider-strip")?.addEventListener("click", (e) => {
    const gearBtn = e.target.closest("[data-open-providers]");
    if (gearBtn) {
      openProvidersModal();
      return;
    }
    const clearBtn = e.target.closest("[data-clear-agent-filter]");
    if (clearBtn) {
      setAgentFilter("all");
      return;
    }
    const pill = e.target.closest("[data-provider-filter]");
    if (!pill) return;
    const id = pill.dataset.providerFilter;
    if (!id) return;
    setAgentFilter(id);
  });

  $("providers-list")?.addEventListener("click", (e) => {
    const copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
      e.stopPropagation();
      void copyText(copyBtn.dataset.copy, copyBtn.dataset.copyLabel || "Copied");
      return;
    }
    const toggleBtn = e.target.closest("[data-provider-toggle]");
    if (toggleBtn) {
      e.stopPropagation();
      const id = toggleBtn.dataset.providerToggle;
      const agent = getAgentCapability(id);
      if (!agent) return;
      void toggleProviderEnabled(id, !agent.enabled);
      return;
    }
    const fastToggleBtn = e.target.closest("[data-provider-fast-toggle]");
    if (fastToggleBtn) {
      e.stopPropagation();
      const id = fastToggleBtn.dataset.providerFastToggle;
      const form = fastToggleBtn.closest("[data-provider-override-form]");
      const hiddenInput = form?.querySelector('input[name="defaultServiceTier"]');
      const nextOn = fastToggleBtn.getAttribute("aria-checked") !== "true";
      fastToggleBtn.setAttribute("aria-checked", String(nextOn));
      fastToggleBtn.title = nextOn
        ? "Disable Default Fast Mode for Codex"
        : "Enable Default Fast Mode for Codex";
      if (hiddenInput) hiddenInput.value = nextOn ? "fast" : "";
      if (id) state.dirtyProviderForms.add(id);
      return;
    }
    const expandBtn = e.target.closest("[data-provider-expand]");
    if (expandBtn) {
      e.stopPropagation();
      const id = expandBtn.dataset.providerExpand;
      if (state.expandedProviderConfigs.has(id)) {
        state.expandedProviderConfigs.delete(id);
        state.dirtyProviderForms.delete(id);
        if (id === "agy") state.pendingAgyMcpAction = null;
      } else {
        state.expandedProviderConfigs.add(id);
      }
      renderProvidersModal();
      return;
    }
    const clearOvBtn = e.target.closest("[data-provider-clear-override]");
    if (clearOvBtn) {
      e.stopPropagation();
      void handleClearProviderOverrides(clearOvBtn.dataset.providerClearOverride);
      return;
    }
    const testCliBtn = e.target.closest("[data-provider-test-cli]");
    if (testCliBtn) {
      e.stopPropagation();
      void handleTestProvider(testCliBtn.dataset.providerTestCli, "version");
      return;
    }
    const testLiveBtn = e.target.closest("[data-provider-test-live]");
    if (testLiveBtn) {
      e.stopPropagation();
      void handleTestProvider(testLiveBtn.dataset.providerTestLive, "live");
      return;
    }
    const syncConfirmBtn = e.target.closest("[data-provider-sync-confirm]");
    if (syncConfirmBtn) {
      e.stopPropagation();
      void handleSyncProviderMcp(syncConfirmBtn.dataset.providerSyncConfirm, { confirm: true });
      return;
    }
    const unsyncConfirmBtn = e.target.closest("[data-provider-unsync-confirm]");
    if (unsyncConfirmBtn) {
      e.stopPropagation();
      void handleUnsyncProviderMcp(unsyncConfirmBtn.dataset.providerUnsyncConfirm, { confirm: true });
      return;
    }
    const mcpCancelBtn = e.target.closest("[data-provider-mcp-cancel]");
    if (mcpCancelBtn) {
      e.stopPropagation();
      state.pendingAgyMcpAction = null;
      renderProvidersModal();
      return;
    }
    const unsyncBtn = e.target.closest("[data-provider-unsync-mcp]");
    if (unsyncBtn) {
      e.stopPropagation();
      void handleUnsyncProviderMcp(unsyncBtn.dataset.providerUnsyncMcp, { confirm: false });
      return;
    }
    const syncBtn = e.target.closest("[data-provider-sync-mcp]");
    if (syncBtn) {
      e.stopPropagation();
      void handleSyncProviderMcp(syncBtn.dataset.providerSyncMcp, { confirm: false });
    }
  });

  $("providers-list")?.addEventListener("input", (e) => {
    const form = e.target.closest("[data-provider-override-form]");
    if (form?.dataset.providerOverrideForm) {
      state.dirtyProviderForms.add(form.dataset.providerOverrideForm);
    }
  });

  $("providers-list")?.addEventListener("change", (e) => {
    const form = e.target.closest("[data-provider-override-form]");
    if (form?.dataset.providerOverrideForm) {
      state.dirtyProviderForms.add(form.dataset.providerOverrideForm);
    }
  });

  $("providers-list")?.addEventListener("submit", (e) => {
    const form = e.target.closest("[data-provider-override-form]");
    if (!form) return;
    e.preventDefault();
    void handleSaveProviderOverrides(form.dataset.providerOverrideForm, form);
  });

  $("providers-host-context")?.addEventListener("click", (e) => {
    const masterBtn = e.target.closest("[data-host-context-master]");
    if (!masterBtn || masterBtn.disabled) return;
    if (state.settings.hostContextSource === "env") {
      toast("Overridden by env (EXTERNAL_SWARM_HOST_CONTEXT)");
      return;
    }
    const nextEnabled = !(state.settings.hostContextEnabled !== false);
    void handleUpdateHostContextSettings(
      { hostContextEnabled: nextEnabled },
      nextEnabled ? "Host context enabled by default" : "Host context disabled by default",
    );
  });

  $("providers-host-context")?.addEventListener("change", (e) => {
    const cb = e.target.closest("[data-host-context-source]");
    if (!cb || cb.disabled) return;
    const key = cb.dataset.hostContextSource;
    if (!key) return;
    const checked = Boolean(cb.checked);
    void handleUpdateHostContextSettings(
      { hostContextSources: { [key]: checked } },
      "Updated host context sources",
    );
  });

  $("providers-update-section")?.addEventListener("click", (e) => {
    const checkBtn = e.target.closest("[data-providers-check-updates]");
    if (checkBtn) {
      e.stopPropagation();
      void handleCheckUpdates();
      return;
    }
    const applyBtn = e.target.closest("[data-providers-apply-update]");
    if (applyBtn) {
      e.stopPropagation();
      void handleUpdateAction({ fromModal: true });
    }
  });

  $("swarm-toast")?.addEventListener("click", (e) => {
    const undoBtn = e.target.closest("[data-undo-agent]");
    if (!undoBtn || !state.undoToastState?.agentId) return;
    const { agentId, prevEnabled } = state.undoToastState;
    hideUndoToast();
    void toggleProviderEnabled(agentId, prevEnabled, { isUndo: true });
  });

  $("btn-spawn").addEventListener("click", () => openSpawnModal());
  $("btn-empty-spawn").addEventListener("click", () => openSpawnModal());
  $("btn-spawn-close").addEventListener("click", closeSpawnModal);
  $("btn-spawn-cancel").addEventListener("click", closeSpawnModal);
  $("btn-spawn-reset-defaults")?.addEventListener("click", resetSpawnDefaults);
  $("spawn-agent").addEventListener("change", () => {
    updateSpawnCapabilityHint();
    updateSpawnModelList();
  });
  $("spawn-mode")?.addEventListener("change", () => {
    updateSpawnAgentNotices();
  });
  $("spawn-agent-cards")?.addEventListener("click", (e) => {
    const card = e.target.closest(".spawn-agent-card[data-spawn-agent]");
    if (!card || card.disabled) return;
    const id = card.dataset.spawnAgent;
    const sel = $("spawn-agent");
    if (sel && id) {
      sel.value = id;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });

  $("spawn-modal").addEventListener("click", (e) => {
    if (e.target === $("spawn-modal")) closeSpawnModal();
  });

  $("spawn-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void submitSpawnModal();
  });

  $("spawn-prompt").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void submitSpawnModal();
    }
  });

  $("btn-clear").addEventListener("click", () => {
    void handleClearFinished();
  });

  // Overview interactions
  $("overview-active").addEventListener("click", (e) => {
    const killBtn = e.target.closest("[data-kill-id]");
    if (killBtn) {
      e.stopPropagation();
      void handleKillRun(killBtn.dataset.killId);
      return;
    }
    const row = e.target.closest("[data-run-id]");
    if (row) void openRunDetail(row.dataset.runId);
  });

  $("overview-active").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const row = e.target.closest(".active-row[data-run-id]");
    if (row && !e.target.closest("button, input, select, textarea, a")) {
      e.preventDefault();
      void openRunDetail(row.dataset.runId);
    }
  });

  $("runs-list").addEventListener("click", (e) => {
    const killBtn = e.target.closest("[data-kill-id]");
    if (killBtn) {
      e.stopPropagation();
      void handleKillRun(killBtn.dataset.killId);
      return;
    }
    const rerunBtn = e.target.closest("[data-rerun-id]");
    if (rerunBtn) {
      e.stopPropagation();
      const src = state.runsById.get(rerunBtn.dataset.rerunId);
      if (src) openSpawnModal({ rerunFrom: src });
      return;
    }
    const card = e.target.closest(".run-card[data-run-id]");
    if (card) {
      void openRunDetail(card.dataset.runId);
    }
  });

  $("runs-list").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".run-card[data-run-id]");
    if (card && !e.target.closest("button")) {
      e.preventDefault();
      void openRunDetail(card.dataset.runId);
    }
  });

  // Tree interactions
  $("btn-tree-expand").addEventListener("click", () => {
    state.collapsedNodes.clear();
    renderTree({ force: true });
  });

  $("btn-tree-collapse").addEventListener("click", () => {
    for (const r of state.runs) {
      if ((r.childRunIds || []).length > 0 || state.runs.some((c) => c.parentRunId === r.runId)) {
        state.collapsedNodes.add(r.runId);
      }
    }
    renderTree({ force: true });
  });

  $("tree-list").addEventListener("click", (e) => {
    const toggleBtn = e.target.closest("[data-tree-toggle]");
    if (toggleBtn) {
      e.stopPropagation();
      const id = toggleBtn.dataset.treeToggle;
      if (state.collapsedNodes.has(id)) state.collapsedNodes.delete(id);
      else state.collapsedNodes.add(id);
      renderTree({ force: true });
      return;
    }

    const spawnChildBtn = e.target.closest("[data-spawn-parent]");
    if (spawnChildBtn) {
      e.stopPropagation();
      const pid = spawnChildBtn.dataset.spawnParent;
      const p = state.runsById.get(pid);
      openSpawnModal({ parentRunId: pid, cwd: p?.cwd || "" });
      return;
    }

    const killTreeBtn = e.target.closest("[data-kill-tree-id]");
    if (killTreeBtn) {
      e.stopPropagation();
      void handleKillRun(killTreeBtn.dataset.killTreeId, { cascade: true });
      return;
    }

    const killBtn = e.target.closest("[data-kill-id]");
    if (killBtn) {
      e.stopPropagation();
      void handleKillRun(killBtn.dataset.killId, { cascade: false });
      return;
    }

    const followBtn = e.target.closest("[data-followup-id]");
    if (followBtn) {
      e.stopPropagation();
      void openRunDetail(followBtn.dataset.followupId).then(() => {
        $("followup-prompt")?.focus();
      });
      return;
    }

    const inspectBtn = e.target.closest("[data-inspect-id]");
    if (inspectBtn) {
      e.stopPropagation();
      void openRunDetail(inspectBtn.dataset.inspectId);
      return;
    }

    const card = e.target.closest(".tree-card[data-run-id]");
    if (card) {
      void openRunDetail(card.dataset.runId);
    }
  });

  $("tree-list").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".tree-card[data-run-id]");
    if (card && !e.target.closest("button, input, select, textarea, a")) {
      e.preventDefault();
      void openRunDetail(card.dataset.runId);
    }
  });

  // Graph & Replay interactions
  $("graph-root-select").addEventListener("change", (e) => {
    stopReplayPlayback();
    state.graph.selectedRootId = e.target.value || "all";
    setReplayStep(null);
    renderGraph();
  });

  $("graph-zoom-out").addEventListener("click", () => {
    const cur = typeof state.graph.zoom === "number" ? state.graph.zoom : 1;
    state.graph.zoom = Math.max(0.5, Number((cur - 0.25).toFixed(2)));
    renderGraph();
  });
  $("graph-zoom-in").addEventListener("click", () => {
    const cur = typeof state.graph.zoom === "number" ? state.graph.zoom : 1;
    state.graph.zoom = Math.min(2.0, Number((cur + 0.25).toFixed(2)));
    renderGraph();
  });
  $("graph-zoom-reset").addEventListener("click", () => {
    state.graph.zoom = 1;
    renderGraph();
  });
  $("graph-zoom-fit").addEventListener("click", () => {
    state.graph.zoom = "fit";
    renderGraph();
  });

  function stepReplay(delta) {
    const total = state.graph.steps.length;
    if (total === 0) return;
    stopReplayPlayback();
    const cur = state.graph.replayIdx === null ? total - 1 : state.graph.replayIdx;
    setReplayStep(cur + delta);
    renderGraph();
  }

  $("replay-start").addEventListener("click", () => {
    if (state.graph.steps.length === 0) return;
    stopReplayPlayback();
    setReplayStep(0);
    renderGraph();
  });

  $("replay-back").addEventListener("click", () => stepReplay(-1));
  $("replay-fwd").addEventListener("click", () => stepReplay(1));

  $("replay-live").addEventListener("click", () => {
    stopReplayPlayback();
    setReplayStep(null);
    renderGraph();
  });

  $("replay-slider").addEventListener("input", (e) => {
    const total = state.graph.steps.length;
    if (total === 0) return;
    const rawVal = Number.parseInt(e.target.value, 10);
    const nextIdx = Number.isFinite(rawVal) ? Math.max(0, Math.min(total - 1, rawVal)) : 0;
    setReplayStep(nextIdx);
    stopReplayPlayback();
    renderGraph();
  });

  function toggleReplayPlay() {
    const total = state.graph.steps.length;
    if (total === 0) return;
    if (state.graph.playing) {
      stopReplayPlayback();
      return;
    }
    if (state.graph.replayIdx === null || state.graph.replayIdx >= total - 1) {
      setReplayStep(0);
      renderGraph();
    }
    state.graph.playing = true;
    updateReplayButtons();
    state.graph.timer = setInterval(() => {
      const len = state.graph.steps.length;
      if (len === 0 || state.graph.replayIdx === null || state.graph.replayIdx >= len - 1) {
        stopReplayPlayback();
        return;
      }
      setReplayStep(state.graph.replayIdx + 1);
      renderGraph();
    }, 850);
  }

  $("replay-play").addEventListener("click", toggleReplayPlay);

  // Raw tab interactions
  $("raw-run-select").addEventListener("change", (e) => {
    state.raw.runId = e.target.value || "all";
    void renderRaw();
  });

  $("raw-kind-group").addEventListener("click", (e) => {
    const btn = e.target.closest(".raw-btn[data-raw]");
    if (!btn) return;
    state.raw.kind = btn.dataset.raw === "events" ? "events" : "meta";
    void renderRaw();
  });

  $("raw-copy").addEventListener("click", () => {
    void copyText($("raw-json").textContent || "", "Raw JSON copied");
  });

  // Detail view interactions
  $("btn-back").addEventListener("click", showBoard);

  $("btn-spawn-child").addEventListener("click", () => {
    if (!state.selectedRunId) return;
    openSpawnModal({
      parentRunId: state.selectedRunId,
      cwd: state.detailRun?.cwd || "",
    });
  });

  $("btn-disable-timeout")?.addEventListener("click", () => {
    if (state.selectedRunId) void handleDisableRunTimeout(state.selectedRunId);
  });

  $("btn-rerun")?.addEventListener("click", () => {
    if (state.detailRun) openSpawnModal({ rerunFrom: state.detailRun });
  });

  $("detail-diagnosis-card")?.addEventListener("click", (e) => {
    const copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
      void copyText(copyBtn.dataset.copy, copyBtn.dataset.copyLabel || "Copied");
    }
  });

  $("btn-export-md")?.addEventListener("click", () => {
    if (state.selectedRunId) void handleExportMarkdown(state.selectedRunId);
  });

  $("btn-export-close")?.addEventListener("click", closeExportModal);
  $("export-modal")?.addEventListener("click", (e) => {
    if (e.target === $("export-modal")) closeExportModal();
  });
  $("btn-export-copy")?.addEventListener("click", () => {
    void copyText($("export-md-preview")?.value || state.exportMarkdownText, "Markdown report copied");
  });
  $("btn-export-download")?.addEventListener("click", downloadExportMarkdown);

  $("question-choices")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".choice-chip[data-choice-idx]");
    if (!chip) return;
    const idx = Number.parseInt(chip.dataset.choiceIdx || "", 10);
    const choices = state.detailRun?.pendingQuestion?.choices;
    if (!Array.isArray(choices) || !Number.isInteger(idx) || idx < 0 || idx >= choices.length) {
      return;
    }
    const val = String(choices[idx] ?? "");
    const inputEl = $("question-answer-input");
    if (inputEl) {
      inputEl.value = val;
      inputEl.focus();
    }
    $("question-choices")
      .querySelectorAll(".choice-chip")
      .forEach((btn) => btn.classList.toggle("selected", btn === chip));
  });

  $("question-answer-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void handleAnswerQuestion();
  });

  $("btn-kill").addEventListener("click", () => {
    if (state.selectedRunId) void handleKillRun(state.selectedRunId, { cascade: false });
  });

  $("btn-kill-tree").addEventListener("click", () => {
    if (state.selectedRunId) void handleKillRun(state.selectedRunId, { cascade: true });
  });

  $("detail-breadcrumbs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-run-id]");
    if (btn) void openRunDetail(btn.dataset.runId);
  });

  $("detail-children").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-run-id]");
    if (btn) void openRunDetail(btn.dataset.runId);
  });

  $("detail-meta").addEventListener("click", (e) => {
    const hcToggle = e.target.closest("[data-toggle-host-context]");
    if (hcToggle) {
      void handleToggleDetailHostContext(hcToggle.dataset.toggleHostContext);
      return;
    }
    const hcCopy = e.target.closest("[data-copy-host-context]");
    if (hcCopy) {
      const cached = state.hostContextCache.get(hcCopy.dataset.copyHostContext);
      if (cached?.markdown) {
        void copyText(cached.markdown, "Host context digest copied");
      }
      return;
    }
    const cleanBtn = e.target.closest("[data-clean-worktree]");
    if (cleanBtn) {
      void handleCleanWorktree(cleanBtn.dataset.cleanWorktree);
      return;
    }
    const copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
      void copyText(copyBtn.dataset.copy, copyBtn.dataset.copyLabel || "Copied");
    }
  });

  $("btn-copy-prompt").addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (state.detailRun?.prompt) {
      void copyText(state.detailRun.prompt, "Prompt copied");
    }
  });

  $("followup-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void handleFollowUpSubmit();
  });

  $("followup-prompt").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void handleFollowUpSubmit();
    }
  });

  document.querySelectorAll(".ev-filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.detailEventFilter = btn.dataset.evFilter || "all";
      renderTimeline(state.detailEvents, { forceRebuild: true });
    });
  });

  $("detail-density-toggle")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".density-btn[data-density]");
    if (!btn) return;
    const next = btn.dataset.density === "compact" ? "compact" : "detailed";
    if (state.detailDensity === next) return;
    state.detailDensity = next;
    renderTimeline(state.detailEvents, { forceRebuild: true });
  });

  $("toggle-follow").addEventListener("change", (e) => {
    state.autoFollow = Boolean(e.target.checked);
    if (state.autoFollow) scrollToBottom();
    else updateJumpButton();
  });

  $("btn-jump-latest").addEventListener("click", () => {
    state.autoFollow = true;
    $("toggle-follow").checked = true;
    scrollToBottom();
  });

  $("btn-toggle-all-events")?.addEventListener("click", () => {
    const container = $("timeline");
    if (!container) return;
    const rows = [...container.querySelectorAll(".ev-row.ev-collapsible[data-collapse-key]")];
    if (rows.length === 0) return;
    const shouldExpand = $("btn-toggle-all-events")?.dataset.action !== "collapse";
    for (const row of rows) {
      const toolKey = row.dataset.toolKey;
      const chatterKey = row.dataset.chatterKey;
      if (toolKey) {
        if (shouldExpand) state.expandedTools.add(toolKey);
        else state.expandedTools.delete(toolKey);
      }
      if (chatterKey) {
        if (shouldExpand) state.expandedChatter.add(chatterKey);
        else state.expandedChatter.delete(chatterKey);
      }
      row.classList.toggle("is-open", shouldExpand);
      const toggle = row.querySelector(".ev-cmd-toggle");
      if (toggle) toggle.setAttribute("aria-expanded", String(shouldExpand));
      const detail = row.querySelector(".ev-cmd-detail");
      if (detail) detail.hidden = !shouldExpand;
    }
    updateToggleAllEventsButton();
  });

  $("timeline").addEventListener("click", (e) => {
    const childLink = e.target.closest("[data-open-run]");
    if (childLink) {
      void openRunDetail(childLink.dataset.openRun);
      return;
    }

    const copyBtn = e.target.closest(".ev-copy-btn[data-copy-target]");
    if (copyBtn) {
      e.stopPropagation();
      if (copyBtn.dataset.copyTarget === "chatter") {
        const key = copyBtn.dataset.copyKey || "";
        const raw = state.renderedCollapsibleText.get(key) || copyBtn.closest(".ev-cmd-section")?.querySelector(".ev-chatter-body")?.textContent || "";
        void copyText(raw, "Copied");
        return;
      }
      const section = copyBtn.closest(".ev-cmd-section");
      const pre = section?.querySelector("pre");
      if (pre) {
        const label =
          copyBtn.dataset.copyTarget === "cmd" ? "Command copied" : "Output copied";
        void copyText(pre.textContent || "", label);
      }
      return;
    }

    const chatterToggle = e.target.closest(".ev-cmd-toggle[data-toggle-chatter]");
    if (chatterToggle) {
      const key = chatterToggle.dataset.toggleChatter;
      const row = chatterToggle.closest(".ev-row.ev-collapsible");
      const detail = row?.querySelector(".ev-cmd-detail");
      if (!key || !row || !detail) return;
      const opening = !state.expandedChatter.has(key);
      if (opening) state.expandedChatter.add(key);
      else state.expandedChatter.delete(key);
      row.classList.toggle("is-open", opening);
      chatterToggle.setAttribute("aria-expanded", String(opening));
      detail.hidden = !opening;
      updateToggleAllEventsButton();
      return;
    }

    const toolToggle = e.target.closest(".ev-cmd-toggle[data-toggle-tool]");
    if (toolToggle) {
      const key = toolToggle.dataset.toggleTool;
      const row = toolToggle.closest(".ev-row.ev-collapsible");
      const detail = row?.querySelector(".ev-cmd-detail");
      if (!key || !row || !detail) return;
      const opening = !state.expandedTools.has(key);
      if (opening) state.expandedTools.add(key);
      else state.expandedTools.delete(key);
      row.classList.toggle("is-open", opening);
      toolToggle.setAttribute("aria-expanded", String(opening));
      detail.hidden = !opening;
      updateToggleAllEventsButton();
      return;
    }

    const btn = e.target.closest(".ev-expand-btn[data-expand-idx]");
    if (!btn) return;
    const idx = Number(btn.dataset.expandIdx);
    const body = btn.previousElementSibling;
    if (!body) return;
    const opening = !state.expandedEvents.has(idx);
    if (opening) state.expandedEvents.add(idx);
    else state.expandedEvents.delete(idx);
    body.classList.toggle("open", opening);
    const isThink = body.classList.contains("think-body");
    btn.textContent = opening
      ? isThink
        ? "Collapse"
        : "Collapse message"
      : isThink
        ? "Show full thinking"
        : "Show full message";
  });

  window.addEventListener(
    "scroll",
    () => {
      if (state.view !== "detail") return;
      if (isNearBottom()) {
        if (!state.autoFollow) {
          state.autoFollow = true;
          $("toggle-follow").checked = true;
        }
        $("btn-jump-latest").classList.add("hidden");
      } else {
        if (state.autoFollow) {
          state.autoFollow = false;
          $("toggle-follow").checked = false;
        }
        updateJumpButton();
      }
    },
    { passive: true },
  );

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.providersModalOpen) {
        closeProvidersModal();
        return;
      }
      if (state.exportModalOpen) {
        closeExportModal();
        return;
      }
      if (state.spawnModalOpen) {
        closeSpawnModal();
        return;
      }
      if (state.view === "detail") {
        const tag = document.activeElement?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA") {
          showBoard();
        }
      }
      return;
    }

    if (
      state.view === "board" &&
      state.activeTab === "graph" &&
      !state.spawnModalOpen &&
      !state.providersModalOpen &&
      !e.target.matches("input, select, textarea, button, [role='tab']")
    ) {
      if (e.key === " ") {
        e.preventDefault();
        toggleReplayPlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepReplay(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepReplay(1);
      }
    }
  });

  // Host workspace URI subscription
  if (window.sidecar?.getWorkspaceUris) {
    void window.sidecar.getWorkspaceUris().then((uris) => {
      if (Array.isArray(uris)) state.workspaceUris = uris;
    }).catch(() => {});
  }
  if (window.sidecar?.onWorkspaceChange) {
    window.sidecar.onWorkspaceChange((uris) => {
      if (Array.isArray(uris)) state.workspaceUris = uris;
    });
  }

  // Boot
  const restored = consumeHotReloadState();
  if (restored) {
    if (restored.scope === "all" || (restored.scope === "chat" && state.conversationId)) {
      state.scope = restored.scope;
    }
    if (VALID_TABS.has(restored.activeTab)) {
      state.activeTab = restored.activeTab;
    }
  }
  ensureAgentsInitialized();
  renderScopeBar();
  renderUpdateButton();
  renderProvidersHeaderButton();
  renderProviderStrip();
  switchTab(state.activeTab);
  void fetchCapabilities();
  void fetchRuns({ force: true }).finally(() => {
    if (restored?.view === "detail" && restored.selectedRunId && state.runsById.has(restored.selectedRunId)) {
      void openRunDetail(restored.selectedRunId);
    }
    scheduleNextPoll();
  });
})();
