(() => {
  const $ = (id) => document.getElementById(id);

  const ACTIVE_STATUSES = new Set(["running", "starting"]);
  const STOPPED_STATUSES = new Set(["timeout", "killed", "interrupted"]);
  const VALID_TABS = new Set(["overview", "tree", "graph", "raw"]);
  const POLL_ACTIVE_MS = 700;
  const POLL_IDLE_MS = 1500;
  const POLL_STALE_MS = 6000;
  const MAX_DETAIL_EVENTS = 1500;
  const SHIMMER_CYCLE_MS = 1900;
  const HOT_RELOAD_STORAGE_KEY = "external_swarm_hot_reload_v1";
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
    renderedFilter: "all",
    renderedDensity: "detailed",
    renderedQuestionKey: "",
    autoFollow: true,
    expandedEvents: new Set(),
    expandedTools: new Set(),
    uiVersion: "",
    pendingReload: false,
    detailKey: "",
    boardKey: "",
    treeKey: "",
    lastSig: "",
    lastOk: 0,
    capabilities: null,
    settings: {
      autoTimeoutEnabled: true,
      defaultTimeoutSec: 3600,
      effectiveTimeoutSec: 3600,
      claudeContextWindow: "1m",
      codexContextWindow: 666000,
      codexAutoCompactTokens: 580000,
      defaultFullAccess: true,
      claudeChromeEnabled: true,
      enableOfficialPlugins: true,
      envOverrides: { autoTimeout: null, defaultTimeoutSec: null },
    },
    workspaceUris: [],
    spawnModalOpen: false,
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
      const res = await fetcher(url, ac ? { ...options, signal: ac.signal } : options);
      if (!res.ok) {
        let msg = `${res.status}`;
        try {
          const body = await res.json();
          if (body?.error || body?.reason) msg = body.error || body.reason;
        } catch {
          // ignore
        }
        const err = new Error(msg);
        err.status = res.status;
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

  function callerLabel(caller) {
    const c = String(caller || "cli").trim().toLowerCase();
    if (c === "antigravity") return "Antigravity";
    if (c === "claude") return "Claude";
    if (c === "codex") return "Codex";
    if (c === "panel") return "Panel";
    if (c === "mcp") return "MCP";
    return caller || "CLI";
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
      return label === "ANSWER" || label === "NOTE" || label === "MILESTONE" || label === "INTERRUPT";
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
  function toast(message) {
    const el = $("toast");
    el.textContent = message;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2400);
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
    state.renderedFilter = "all";
    state.renderedDensity = "detailed";
    state.renderedQuestionKey = "";
    state.detailKey = "";
    state.expandedEvents.clear();
    state.expandedTools.clear();
    if ($("timeline")) $("timeline").innerHTML = "";
    $("btn-toggle-all-tools")?.classList.add("hidden");
    $("timeline-empty")?.classList.add("hidden");
    $("timeline-cap-banner")?.classList.add("hidden");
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
    state.renderedFilter = "all";
    state.renderedDensity = "detailed";
    state.renderedQuestionKey = "";
    state.detailKey = "";
    state.expandedEvents.clear();
    state.expandedTools.clear();
    if ($("timeline")) $("timeline").innerHTML = "";
    $("btn-toggle-all-tools")?.classList.add("hidden");
    $("timeline-empty")?.classList.add("hidden");
    $("timeline-cap-banner")?.classList.add("hidden");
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
  function runMatchesFilter(run) {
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
      const agentClass = run.agent === "codex" ? "codex" : run.agent === "claude" ? "claude" : "";
      const route = `${callerLabel(run.caller)} -> ${String(run.agent || "CLI").toUpperCase()}`;
      const needsInputBadge = run.needsInput
        ? `<span class="badge badge-needs-input" data-testid="badge-needs-input">Needs Input</span>`
        : "";
      return `
        <div class="active-row ${run.needsInput ? "is-needs-input" : ""}" data-run-id="${esc(run.runId)}" tabindex="0" role="button">
          <div class="active-row-main">
            <div class="active-row-top">
              <span class="st-indicator"><span class="st-spinner"></span></span>
              <span class="badge badge-agent ${agentClass}">${esc(route)}</span>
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
    const agentClass = run.agent === "codex" ? "codex" : run.agent === "claude" ? "claude" : "";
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

    const killBtn = active
      ? `<button type="button" class="danger-btn xs card-kill" data-kill-id="${esc(run.runId)}" title="Kill running subagent">Kill</button>`
      : "";

    const shimmerCls = active ? "animate-shimmer-text" : "";
    const shimmerAttr = active ? shimmerStyle() : "";

    return `
      <article class="run-card ${cardClass}" role="listitem" tabindex="0" data-run-id="${esc(run.runId)}">
        <div class="card-top">
          <div class="card-badges">
            ${indicatorHtml}
            <span class="badge badge-agent ${agentClass}">${esc(String(run.agent || "CLI").toUpperCase())}</span>
            <span class="badge badge-model" title="${esc(modelBadgeText(run))}">${esc(modelBadgeText(run))}</span>
            ${serviceTierBadgeHtml(run)}
            ${run.contextWindow ? `<span class="badge badge-context" title="Context window: ${esc(run.contextWindow)}">${esc(run.contextWindow)} ctx</span>` : ""}
            <span class="badge badge-mode ${modeClass}">${esc(run.mode || "readonly")}</span>
            ${needsInputPillHtml}
            ${worktreePillHtml}
            ${statusPillHtml}
            ${run.caller ? `<span class="badge badge-caller">via ${esc(callerLabel(run.caller))}</span>` : ""}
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
          ${killBtn}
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

  function applySettings(settings) {
    if (!settings || typeof settings !== "object") return;
    state.settings = {
      autoTimeoutEnabled: settings.autoTimeoutEnabled !== false,
      defaultTimeoutSec:
        Number.isFinite(Number(settings.defaultTimeoutSec)) && Number(settings.defaultTimeoutSec) > 0
          ? Number(settings.defaultTimeoutSec)
          : 3600,
      effectiveTimeoutSec: settings.effectiveTimeoutSec ?? null,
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
      envOverrides: settings.envOverrides || { autoTimeout: null, defaultTimeoutSec: null },
    };
    renderTimeoutControl();
    updateSpawnModelList();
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
        ? "Controlled by EXTERNAL_SWARM_AUTO_TIMEOUT environment variable"
        : enabled
          ? `Auto-stop active (${fmtTimeoutSec(sec)}). Turn off for unlimited runtime.`
          : "Auto-stop disabled (unlimited runtime). Turn on to re-enable auto-stop.";
    }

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
      `${state.scope}|${state.otherRunsCount}|${state.statusFilter}|${state.search}|` +
      visible
        .map(
          (r) =>
            `${r.runId}:${r.status}:${r.updatedAt}:${r.eventCount}:${r.toolCount}:${r.effort || ""}:${r.resolvedServiceTier || r.serviceTier || ""}:${r.needsInput ? 1 : 0}:${r.pendingQuestion?.id || ""}:${r.worktree?.cleaned ? 1 : 0}:${(r.changedFiles || []).length}:${r.lastEvent}:${(r.childRunIds || []).length}`,
        )
        .join(";");

    if (!force && sig === state.boardKey) return;
    state.boardKey = sig;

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

    if (visible.length === 0) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
      if (state.runs.length === 0) {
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
            "Subagents dispatched via Antigravity, MCP, or <code>delegate.mjs</code> (Claude Code, Codex) appear here live with multi-level call trees and real-time timelines.";
          if (viewAllBtn) viewAllBtn.classList.add("hidden");
        }
      } else {
        $("empty-title").textContent = "No matching subagents";
        $("empty-body").textContent = "Try clearing the search query or switching status filter.";
        if (viewAllBtn) viewAllBtn.classList.add("hidden");
      }
      return;
    }

    if (viewAllBtn) viewAllBtn.classList.add("hidden");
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
    const agentClass = r.agent === "codex" ? "codex" : r.agent === "claude" ? "claude" : "";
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
      actions.push(`<button type="button" class="ghost-btn xs" data-followup-id="${esc(r.runId)}">Follow-up</button>`);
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
              <span class="badge badge-agent ${agentClass}">${esc(String(r.agent || "CLI").toUpperCase())}</span>
              ${serviceTierBadgeHtml(r)}
              ${r.caller ? `<span class="badge badge-caller">via ${esc(callerLabel(r.caller))}</span>` : ""}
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
      `${state.statusFilter}|${state.search}|${collapsedSig}|` +
      state.runs
        .map(
          (r) =>
            `${r.runId}:${r.status}:${r.updatedAt}:${r.effort || ""}:${r.resolvedServiceTier || r.serviceTier || ""}:${r.needsInput ? 1 : 0}:${r.pendingQuestion?.id || ""}:${r.worktree?.cleaned ? 1 : 0}:${(r.changedFiles || []).length}:${r.lastEvent}:${(r.childRunIds || []).length}`,
        )
        .join(";");

    if (!force && sig === state.treeKey) return;
    state.treeKey = sig;

    $("tree-summary-label").textContent = `${visibleRoots.length} call tree${visibleRoots.length === 1 ? "" : "s"} · ${state.runs.length} total run${state.runs.length === 1 ? "" : "s"}`;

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
  function syncGraphRootOptions() {
    const sel = $("graph-root-select");
    if (!sel) return;
    const prev = state.graph.selectedRootId || "all";
    const opts = [`<option value="all">All call trees (${state.tree.length})</option>`];
    for (const root of state.tree) {
      const r = root.run;
      const desc = root.descendantCount > 0 ? ` (${1 + root.descendantCount} nodes)` : "";
      opts.push(`<option value="${esc(r.runId)}">${esc(r.title || r.runId)}${esc(desc)}</option>`);
    }
    sel.innerHTML = opts.join("");
    if (prev === "all" || state.tree.some((n) => n.runId === prev)) {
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
    syncGraphRootOptions();
    const svgEl = $("graph-svg");
    const viewportEl = $("graph-viewport");
    const emptyEl = $("graph-empty");
    const captionEl = $("graph-caption");

    if (!window.ExternalSwarmGraph) return;

    if (state.tree.length === 0) {
      svgEl.innerHTML = "";
      viewportEl.classList.add("hidden");
      emptyEl.classList.remove("hidden");
      captionEl.classList.add("hidden");
      state.graph.steps = [];
      state.graph.replayIdx = null;
      state.graph.replayAnchor = null;
      stopReplayPlayback();
      $("replay-label").textContent = "No runs";
      updateReplayButtons();
      return;
    }

    viewportEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");

    const targetRoots = window.ExternalSwarmGraph.selectRoots
      ? window.ExternalSwarmGraph.selectRoots(state.tree, state.graph.selectedRootId)
      : state.tree;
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
      treeRoots: state.tree,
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
      $("replay-label").innerHTML = `<b>Live</b> · ${state.runs.length} run${state.runs.length === 1 ? "" : "s"} across ${state.tree.length} tree${state.tree.length === 1 ? "" : "s"}`;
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

    const canDisableTimeout =
      active && !run.noTimeout && Number.isFinite(Number(run.timeoutSec)) && Number(run.timeoutSec) > 0;
    const disableTimeoutBtn = $("btn-disable-timeout");
    if (disableTimeoutBtn) {
      disableTimeoutBtn.classList.toggle("hidden", !canDisableTimeout);
    }
    $("btn-kill").classList.toggle("hidden", !active);
    $("btn-kill-tree").classList.toggle("hidden", !showKillTree);

    // Breadcrumbs
    const ancestors = collectAncestors(run);
    const rootOrigin = ancestors[0]?.caller || run.caller || "antigravity";
    const crumbs = [`<span class="crumb-sep">${esc(callerLabel(rootOrigin))}</span>`];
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
    const agentClass = run.agent === "codex" ? "codex" : run.agent === "claude" ? "claude" : "";
    const modeClass = String(run.mode || "").includes("full")
      ? "danger"
      : String(run.mode || "").startsWith("write")
        ? "write"
        : "";
    $("detail-badges").innerHTML = `
      <span class="badge badge-agent ${agentClass}">${esc(String(run.agent || "CLI").toUpperCase())}</span>
      <span class="badge badge-model">${esc(modelBadgeText(run))}</span>
      ${serviceTierBadgeHtml(run)}
      ${run.contextWindow ? `<span class="badge badge-context" title="Context window: ${esc(run.contextWindow)}">${esc(run.contextWindow)} ctx</span>` : ""}
      <span class="badge badge-mode ${modeClass}">${esc(run.mode || "readonly")}</span>
      <span class="badge badge-depth">D${esc(finiteNumOrZero(run.depth))}</span>
      ${run.needsInput ? `<span class="badge badge-needs-input" data-testid="badge-needs-input">Needs Input</span>` : ""}
      ${run.worktree?.branch ? `<span class="badge badge-worktree" data-testid="detail-worktree-badge" title="${esc(run.worktree.path || run.worktree.branch)}">wt: ${esc(run.worktree.branch)}${run.worktree.cleaned ? " (cleaned)" : ""}</span>` : ""}
      ${run.caller ? `<span class="badge badge-caller">via ${esc(callerLabel(run.caller))}</span>` : ""}
      ${run.mcpInjected ? `<span class="badge">MCP Bridge</span>` : ""}
      ${run.exitCode !== null && run.exitCode !== undefined ? `<span class="badge">exit=${esc(run.exitCode)}</span>` : ""}
    `;

    // Metadata Grid
    const durationCell = active
      ? `<span class="meta-v mono live-duration" data-started-at="${esc(finiteNumOrEmpty(run.startedAt))}">${fmtDuration(runElapsedMs(run))}</span>`
      : `<span class="meta-v mono">${fmtDuration(runElapsedMs(run))}</span>`;

    const timeoutText = run.noTimeout
      ? "∞ Unlimited"
      : Number.isFinite(Number(run.timeoutSec)) && Number(run.timeoutSec) > 0
        ? fmtTimeoutSec(run.timeoutSec)
        : "—";

    const cells = [
      `<div class="meta-cell"><span class="meta-k">Duration</span>${durationCell}</div>`,
      `<div class="meta-cell"><span class="meta-k">Auto-stop</span><span class="meta-v mono" data-testid="ext-swarm-detail-timeout">${esc(timeoutText)}</span></div>`,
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
        const agentCls = child.agent === "codex" ? "codex" : child.agent === "claude" ? "claude" : "";
        return `
          <button type="button" class="child-chip" data-run-id="${esc(child.runId)}">
            <span class="child-chip-left">
              <span class="badge badge-agent ${agentCls}">${esc(String(child.agent || "CLI").toUpperCase())}</span>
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
    if (active) {
      fuForm?.classList.add("is-steer-mode");
      fuForm?.setAttribute("data-composer-mode", "steer");
      if (fuLabel) fuLabel.textContent = "Live Steer";
      fuInput.disabled = false;
      fuBtn.disabled = pendingSteerRuns.has(run.runId);
      fuInput.placeholder = "Steer or interject while running (Ctrl/Cmd+Enter)...";
      fuBtn.textContent = "Send Steer";
      fuOpts?.classList.add("hidden");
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
        fuHint.textContent = "Queued inbox · delivered on next check";
      }
    } else {
      const canFollowUp = Boolean(run.sessionId);
      fuForm?.classList.remove("is-steer-mode");
      fuForm?.setAttribute("data-composer-mode", "followup");
      if (fuLabel) fuLabel.textContent = "Send Follow-up";
      fuInput.disabled = !canFollowUp;
      fuBtn.disabled = !canFollowUp || pendingFollowUpRuns.has(run.runId);
      fuInput.placeholder = "Send a follow-up instruction to resume this session (Ctrl/Cmd+Enter)...";
      fuBtn.textContent = "Send Follow-up";
      fuOpts?.classList.remove("hidden");
      steerIntWrap?.classList.add("hidden");
      if (!run.sessionId) {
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

  function updateToggleAllToolsButton() {
    const btn = $("btn-toggle-all-tools");
    const container = $("timeline");
    if (!btn || !container) return;
    const rows = container.querySelectorAll(".ev-row.ev-collapsible[data-tool-key]");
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
    btn.textContent = allOpen ? "Collapse tools" : "Expand tools";
    btn.dataset.action = allOpen ? "collapse" : "expand";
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

    const kind = ev.kind || "text";
    const label = ev.label || kind.toUpperCase();
    const text = String(ev.text || "");
    const el = document.createElement("article");
    el.className = `ev-row kind-${kind}`;
    el.dataset.evIndex = String(index);

    let bodyHtml = "";
    if (kind === "child_spawn") {
      const childId = ev.childRunId || "";
      const childLabel = ev.childAgent ? `${String(ev.childAgent).toUpperCase()} (${childId})` : childId;
      bodyHtml = `
        <div class="ev-body sys-body">${esc(text)}</div>
        ${childId ? `<button type="button" class="ev-child-link" data-open-run="${esc(childId)}">Open child run: ${esc(childLabel)}</button>` : ""}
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
    const densityVisible = [];
    for (let i = 0; i < events.length; i += 1) {
      if (eventMatchesDensity(events[i], state.detailDensity)) {
        densityVisible.push({ ev: events[i], idx: i });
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
      state.renderedFilter = state.detailEventFilter;
      state.renderedDensity = state.detailDensity;
      emptyEl.classList.remove("hidden");
      updateToggleAllToolsButton();
      return;
    }
    emptyEl.classList.add("hidden");

    const nextSigs = filtered.map((item) => eventFingerprint(item.ev));
    const existingCount = container.children.length;
    let canAppend =
      !forceRebuild &&
      state.renderedFilter === state.detailEventFilter &&
      state.renderedDensity === state.detailDensity &&
      existingCount > 0 &&
      filtered.length >= existingCount &&
      state.renderedFilteredSigs.length === existingCount &&
      Number(container.lastElementChild?.dataset.evIndex) === filtered[existingCount - 1]?.idx;

    if (canAppend) {
      for (let i = 0; i < existingCount; i += 1) {
        if (state.renderedFilteredSigs[i] !== nextSigs[i]) {
          canAppend = false;
          break;
        }
      }
    }

    if (canAppend) {
      if (filtered.length === existingCount) return;
      const frag = document.createDocumentFragment();
      for (let i = existingCount; i < filtered.length; i += 1) {
        frag.appendChild(buildEventNode(filtered[i].ev, filtered[i].idx));
      }
      container.appendChild(frag);
    } else {
      const frag = document.createDocumentFragment();
      for (const item of filtered) {
        frag.appendChild(buildEventNode(item.ev, item.idx));
      }
      container.innerHTML = "";
      container.appendChild(frag);
    }

    state.renderedFilteredSigs = nextSigs;
    state.renderedFilter = state.detailEventFilter;
    state.renderedDensity = state.detailDensity;
    updateToggleAllToolsButton();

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
  // Spawn Modal
  // -------------------------------------------------------------------------
  function updateSpawnModelList() {
    const datalist = $("spawn-model-list");
    const modelInput = $("spawn-model");
    if (!datalist) return;
    const agent = $("spawn-agent")?.value || "claude";
    const models = state.capabilities?.models?.[agent];
    const defaultModel = state.capabilities?.models?.defaults?.[agent];
    const list = Array.isArray(models) ? models : [];
    datalist.innerHTML = list
      .map((m) => `<option value="${esc(m)}"></option>`)
      .join("");
    if (modelInput) {
      modelInput.placeholder = defaultModel ? `default (${defaultModel})` : "default";
    }
    const ctxInput = $("spawn-context");
    if (ctxInput) {
      if (agent === "claude") {
        const cCtx = String(state.settings?.claudeContextWindow || "1m").toUpperCase();
        ctxInput.placeholder = cCtx === "DEFAULT" ? "Default (CLI)" : `Default (${cCtx})`;
      } else {
        const gCtx = Number(state.settings?.codexContextWindow ?? 666000);
        const label = gCtx > 0 ? (gCtx >= 1000 ? `${Math.round(gCtx / 1000)}K` : String(gCtx)) : "CLI";
        ctxInput.placeholder = `Default (${label})`;
      }
    }
    const tierSel = $("spawn-service-tier");
    if (tierSel) {
      const isCodex = agent === "codex";
      tierSel.disabled = !isCodex;
      if (!isCodex) tierSel.value = "";
    }
  }

  function updateSpawnCapabilityHint() {
    const hintEl = $("spawn-cap-hint");
    if (!hintEl) return;
    const agent = $("spawn-agent").value;
    const cap = state.capabilities?.[agent];
    if (!cap) {
      hintEl.textContent = "";
      return;
    }
    hintEl.textContent = cap.available
      ? `Detected (${cap.source || "ok"})`
      : `${agent} binary not found (override via env or install CLI)`;
  }

  function openSpawnModal({ parentRunId = "", cwd = "" } = {}) {
    state.spawnModalOpen = true;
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
    if ($("spawn-timeout")) {
      $("spawn-timeout").value = "";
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
    renderTimeoutControl();

    const parentSel = $("spawn-parent");
    const opts = [`<option value="">None (Root / Antigravity)</option>`];
    for (const r of state.runs) {
      opts.push(`<option value="${esc(r.runId)}">${esc(r.title || r.runId)} (${esc(r.agent)}, D${esc(finiteNumOrZero(r.depth))})</option>`);
    }
    parentSel.innerHTML = opts.join("");
    parentSel.value = parentRunId || "";

    updateSpawnCapabilityHint();
    updateSpawnModelList();
    $("spawn-modal").classList.remove("hidden");
    $("spawn-prompt").focus();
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
    const prompt = $("spawn-prompt").value;

    if (!prompt.trim() && mode !== "review") {
      errEl.textContent = "Prompt is required unless mode is review.";
      errEl.classList.remove("hidden");
      return;
    }

    const spawnPayload = {
      agent,
      mode,
      model: model || undefined,
      effort: effort || undefined,
      serviceTier: agent === "codex" && serviceTier ? serviceTier : undefined,
      title: title || undefined,
      cwd: cwd || undefined,
      parentRunId: parentRunId || undefined,
      conversationId: state.conversationId || undefined,
      contextWindow: contextWindow || undefined,
      dangerFullAccess,
      enableOfficialPlugins,
      enableChrome: agent === "claude" ? enableOfficialPlugins && state.settings.claudeChromeEnabled !== false : undefined,
      worktree,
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
      closeSpawnModal();
      toast(`Spawned ${agent}: ${res.run?.title || res.run?.runId || "started"}`);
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
    if (state.spawnModalOpen || state.exportModalOpen) return true;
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

  async function fetchCapabilities() {
    try {
      state.capabilities = await apiFetch("/api/capabilities", { method: "GET" });
      if (state.capabilities?.uiVersion) {
        checkUiHotReload(state.capabilities.uiVersion);
      }
      if (state.capabilities?.settings) {
        applySettings(state.capabilities.settings);
      }
      updateSpawnCapabilityHint();
      updateSpawnModelList();
    } catch {
      // Ignore transient capabilities errors
    }
  }

  let runsInFlightCount = 0;
  async function fetchRuns({ force = false } = {}) {
    if (runsInFlightCount > 0 && !force) return;
    const reqSeq = ++state.runsReqSeq;
    const reqScope = activeConversationScope();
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
      applyRunsSnapshot(data);
    } catch {
      updateLiveIndicator();
    } finally {
      runsInFlightCount = Math.max(0, runsInFlightCount - 1);
    }
  }

  function applyRunsSnapshot(data) {
    if (!data || !Array.isArray(data.runs)) return;
    state.lastOk = Date.now();
    state.lastSig = typeof data.sig === "string" ? data.sig : "";
    state.otherRunsCount = Number(data.otherRunsCount || 0);
    state.runs = data.runs;
    state.runsById = new Map(data.runs.map((r) => [r.runId, r]));
    state.tree = Array.isArray(data.tree) ? data.tree : [];
    state.roots = Array.isArray(data.roots) ? data.roots : [];
    if (data.runsDir) state.runsDir = data.runsDir;
    if (data.settings) applySettings(data.settings);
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
      const nextKey = `${found.status}:${found.updatedAt}:${found.eventCount}:${found.toolCount}:${(found.childRunIds || []).length}:${found.noTimeout ? 1 : 0}:${found.timeoutSec ?? ""}:${found.needsInput ? 1 : 0}:${found.pendingQuestion?.id || ""}:${found.pendingQuestion?.answeredAt || ""}:${found.worktree?.cleaned ? 1 : 0}:${(found.changedFiles || []).length}:${data.epoch ?? ""}`;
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
      state.detailKey = `${data.run.status}:${data.run.updatedAt}:${data.run.eventCount}:${data.run.toolCount}:${state.detailChildren.length}:${state.detailEvents.length}:${data.run.noTimeout ? 1 : 0}:${data.run.timeoutSec ?? ""}:${data.run.needsInput ? 1 : 0}:${data.run.pendingQuestion?.id || ""}:${data.run.pendingQuestion?.answeredAt || ""}:${data.run.worktree?.cleaned ? 1 : 0}:${(data.run.changedFiles || []).length}`;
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
    try {
      const res = await apiFetch("/api/settings", {
        method: "POST",
        body: JSON.stringify(patch),
      });
      if (res?.settings) {
        applySettings(res.settings);
        const s = res.settings;
        toast(
          s.autoTimeoutEnabled
            ? `Auto-stop enabled (${fmtTimeoutSec(s.defaultTimeoutSec)})`
            : "Auto-stop disabled (∞ Unlimited)",
        );
      }
    } catch (err) {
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
          : !state.detailRun.sessionId;
      }
    }
  }

  async function handleSteerSubmit() {
    const targetRunId = state.selectedRunId;
    if (!targetRunId) return;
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
      toast(
        res.delivered
          ? `Steer delivered live (${res.deliveryMethod || "live"})`
          : "Steer queued in run inbox",
      );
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
          ? false
          : !state.detailRun.sessionId || pendingFollowUpRuns.has(targetRunId);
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
    if (document.hidden) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPollTick();
    }, currentPollDelay());
  }

  async function runPollTick({ force = false } = {}) {
    if (document.hidden) return;
    await fetchRuns({ force });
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
    } else {
      clearPollTimer();
      void runPollTick();
    }
  });

  window.addEventListener("focus", () => {
    if (!document.hidden && runsInFlightCount === 0) {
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

  $("btn-spawn").addEventListener("click", () => openSpawnModal());
  $("btn-empty-spawn").addEventListener("click", () => openSpawnModal());
  $("btn-spawn-close").addEventListener("click", closeSpawnModal);
  $("btn-spawn-cancel").addEventListener("click", closeSpawnModal);
  $("spawn-agent").addEventListener("change", () => {
    updateSpawnCapabilityHint();
    updateSpawnModelList();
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

  $("btn-toggle-all-tools")?.addEventListener("click", () => {
    const container = $("timeline");
    if (!container) return;
    const rows = [...container.querySelectorAll(".ev-row.ev-collapsible[data-tool-key]")];
    if (rows.length === 0) return;
    const shouldExpand = $("btn-toggle-all-tools")?.dataset.action !== "collapse";
    for (const row of rows) {
      const key = row.dataset.toolKey;
      if (!key) continue;
      if (shouldExpand) state.expandedTools.add(key);
      else state.expandedTools.delete(key);
      row.classList.toggle("is-open", shouldExpand);
      const toggle = row.querySelector(".ev-cmd-toggle");
      if (toggle) toggle.setAttribute("aria-expanded", String(shouldExpand));
      const detail = row.querySelector(".ev-cmd-detail");
      if (detail) detail.hidden = !shouldExpand;
    }
    updateToggleAllToolsButton();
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
      const section = copyBtn.closest(".ev-cmd-section");
      const pre = section?.querySelector("pre");
      if (pre) {
        const label =
          copyBtn.dataset.copyTarget === "cmd" ? "Command copied" : "Output copied";
        void copyText(pre.textContent || "", label);
      }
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
      updateToggleAllToolsButton();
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
  renderScopeBar();
  switchTab(state.activeTab);
  void fetchCapabilities();
  void fetchRuns({ force: true }).finally(() => {
    if (restored?.view === "detail" && restored.selectedRunId && state.runsById.has(restored.selectedRunId)) {
      void openRunDetail(restored.selectedRunId);
    }
    scheduleNextPoll();
  });
})();
