/*
 * External Swarm — Zero-dependency brand SVG icon sprite & agent display helpers.
 * Injects a single hidden <svg id="sw-icon-sprite"> (positioned off-flow, never
 * display:none so Chromium renders <linearGradient> defs referenced by <use>).
 */
(() => {
  const PROVIDER_ORDER = ["claude", "codex", "agy", "minimax", "dsh", "kimi", "grok"];

  const AGENT_META = {
    claude: {
      id: "claude",
      label: "Claude Code",
      shortLabel: "CLAUDE",
      callerLabel: "Claude",
      iconId: "sw-ic-claude",
      isKnown: true,
    },
    codex: {
      id: "codex",
      label: "Codex",
      shortLabel: "CODEX",
      callerLabel: "Codex",
      iconId: "sw-ic-codex",
      isKnown: true,
    },
    agy: {
      id: "agy",
      label: "Antigravity CLI",
      shortLabel: "AGY",
      callerLabel: "AGY CLI",
      iconId: "sw-ic-agy",
      isKnown: true,
    },
    minimax: {
      id: "minimax",
      label: "MiniMax Code",
      shortLabel: "MINIMAX",
      callerLabel: "MiniMax",
      iconId: "sw-ic-minimax",
      isKnown: true,
    },
    dsh: {
      id: "dsh",
      label: "DeepSeek Harness",
      shortLabel: "DSH",
      callerLabel: "DSH",
      iconId: "sw-ic-dsh",
      isKnown: true,
    },
    kimi: {
      id: "kimi",
      label: "Kimi Code",
      shortLabel: "KIMI",
      callerLabel: "Kimi",
      iconId: "sw-ic-kimi",
      isKnown: true,
    },
    grok: {
      id: "grok",
      label: "Grok CLI",
      shortLabel: "GROK",
      callerLabel: "Grok",
      iconId: "sw-ic-grok",
      colorLight: "#0e7490",
      colorDark: "#67e8f9",
      isKnown: true,
    },
    antigravity: {
      id: "antigravity",
      label: "Antigravity",
      shortLabel: "ANTIGRAVITY",
      callerLabel: "Antigravity",
      iconId: "sw-ic-antigravity",
      isKnown: true,
      isCallerOnly: true,
    },
  };

  const AGENT_ALIAS_MAP = {
    claude: "claude",
    "claude-code": "claude",
    cc: "claude",
    codex: "codex",
    openai: "codex",
    gpt: "codex",
    agy: "agy",
    "antigravity-cli": "agy",
    minimax: "minimax",
    mcode: "minimax",
    "minimax-code": "minimax",
    dsh: "dsh",
    deepseek: "dsh",
    "deepseek-harness": "dsh",
    kimi: "kimi",
    "kimi-code": "kimi",
    "kimi-cli": "kimi",
    grok: "grok",
    "grok-cli": "grok",
    "grok-build": "grok",
    grokbuild: "grok",
    xai: "grok",
    antigravity: "antigravity",
  };

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);
  }

  function normalizeAgentKey(raw) {
    const key = String(raw || "").trim().toLowerCase();
    if (!key) return "";
    return AGENT_ALIAS_MAP[key] || key;
  }

  function getAgentMeta(agent) {
    const raw = String(agent || "").trim();
    const key = normalizeAgentKey(raw);
    if (key && AGENT_META[key]) {
      return AGENT_META[key];
    }
    const fallbackLabel = raw || "CLI";
    return {
      id: key || "cli",
      label: fallbackLabel,
      shortLabel: fallbackLabel.toUpperCase(),
      callerLabel: fallbackLabel,
      iconId: null,
      isKnown: false,
    };
  }

  function normalizeCallerDisplay(caller) {
    const raw = String(caller || "").trim();
    const low = raw.toLowerCase();
    if (!low || low === "cli") {
      return { key: "cli", label: "CLI", iconId: null };
    }
    if (low === "antigravity") {
      // Strictly preserve Antigravity App/IDE main session caller — never map to AGY CLI
      return { key: "antigravity", label: "Antigravity", iconId: "sw-ic-antigravity" };
    }
    if (low === "panel") {
      return { key: "panel", label: "Panel", iconId: null };
    }
    if (low === "mcp") {
      return { key: "mcp", label: "MCP", iconId: null };
    }
    const mapped = AGENT_ALIAS_MAP[low];
    if (mapped && AGENT_META[mapped]) {
      const m = AGENT_META[mapped];
      return { key: m.id, label: m.callerLabel, iconId: m.iconId };
    }
    return { key: low, label: raw, iconId: null };
  }

  function normalizeCallerLabel(caller) {
    return normalizeCallerDisplay(caller).label;
  }

  function buildClaudeRays() {
    const angles = [12, 42, 72, 102, 132, 162, 192, 222, 252, 282, 312, 342];
    const parts = ['<circle cx="12" cy="12" r="3.1" fill="#D97757"/>'];
    for (let i = 0; i < angles.length; i += 1) {
      const tipY = i % 2 === 0 ? 2.1 : 2.8;
      const tipCtrlY = (tipY - 0.7).toFixed(2);
      parts.push(
        `<path d="M11.35 12 L10.95 ${tipY} Q12 ${tipCtrlY} 13.05 ${tipY} L12.65 12 Z" fill="#D97757" transform="rotate(${angles[i]} 12 12)"/>`,
      );
    }
    return parts.join("");
  }

  function buildCodexPetals() {
    const parts = [];
    for (let deg = 0; deg < 360; deg += 60) {
      parts.push(
        `<path d="M 9.4 13.5 L 9.4 5.8 A 3.7 3.7 0 1 1 16.78 6.24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" transform="rotate(${deg} 12 12)"/>`,
      );
    }
    return parts.join("");
  }

  const AGY_ARCH_PATH =
    "M 4.2 20.0 C 3.0 20.0 2.4 18.8 3.0 17.6 L 9.4 4.6 C 10.5 2.4 13.5 2.4 14.6 4.6 L 21.0 17.6 C 21.6 18.8 21.0 20.0 19.8 20.0 C 18.2 20.0 17.0 19.0 16.0 17.3 C 14.8 15.3 13.5 14.3 12.0 14.3 C 10.5 14.3 9.2 15.3 8.0 17.3 C 7.0 19.0 5.8 20.0 4.2 20.0 Z";

  function buildSpriteMarkup() {
    return `
      <defs>
        <linearGradient id="sw-grad-agy" x1="2.5" y1="20" x2="21.5" y2="3.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#3186FF"/>
          <stop offset="36%" stop-color="#00B95C"/>
          <stop offset="68%" stop-color="#FFE432"/>
          <stop offset="100%" stop-color="#FC413D"/>
        </linearGradient>
        <linearGradient id="sw-grad-minimax" x1="2" y1="20" x2="22" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#E2167E"/>
          <stop offset="100%" stop-color="#FE603C"/>
        </linearGradient>
      </defs>

      <!-- Claude: 12-ray starburst (#D97757) -->
      <symbol id="sw-ic-claude" viewBox="0 0 24 24">
        ${buildClaudeRays()}
      </symbol>

      <!-- Codex / OpenAI: 6-petal interwoven knot (currentColor) -->
      <symbol id="sw-ic-codex" viewBox="0 0 24 24">
        ${buildCodexPetals()}
      </symbol>

      <!-- Antigravity App/IDE main session caller: pure arched A silhouette -->
      <symbol id="sw-ic-antigravity" viewBox="0 0 24 24">
        <path d="${AGY_ARCH_PATH}" fill="url(#sw-grad-agy)"/>
      </symbol>

      <!-- Antigravity CLI (agy): arched A + crisp mini terminal corner badge -->
      <symbol id="sw-ic-agy" viewBox="0 0 24 24">
        <g transform="translate(-0.8 -0.8) scale(0.92)">
          <path d="${AGY_ARCH_PATH}" fill="url(#sw-grad-agy)"/>
        </g>
        <rect x="12.6" y="13.0" width="10.8" height="10.0" rx="2.5" fill="var(--sw-bg, #181a1f)" stroke="var(--sw-agent-agy, #3186FF)" stroke-width="1.35"/>
        <path d="M 15.0 16.0 L 17.3 18.0 L 15.0 20.0 M 18.4 20.1 H 21.1" fill="none" stroke="var(--sw-agent-agy, #3186FF)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </symbol>

      <!-- MiniMax: rounded soundwave bar M (#E2167E -> #FE603C) -->
      <symbol id="sw-ic-minimax" viewBox="0 0 24 24">
        <rect x="2.2" y="7.6" width="2.8" height="11.4" rx="1.4" fill="url(#sw-grad-minimax)"/>
        <rect x="6.4" y="3.6" width="2.8" height="16.2" rx="1.4" fill="url(#sw-grad-minimax)"/>
        <rect x="10.6" y="8.6" width="2.8" height="10.4" rx="1.4" fill="url(#sw-grad-minimax)"/>
        <rect x="14.8" y="3.6" width="2.8" height="16.2" rx="1.4" fill="url(#sw-grad-minimax)"/>
        <rect x="19.0" y="7.6" width="2.8" height="11.4" rx="1.4" fill="url(#sw-grad-minimax)"/>
      </symbol>

      <!-- DeepSeek Harness (dsh): whale silhouette (#4D6BFE, evenodd eye cutout) -->
      <symbol id="sw-ic-dsh" viewBox="0 0 24 24">
        <path fill-rule="evenodd" fill="#4D6BFE" d="M 3.2 13.8 C 2.4 10.1 5.0 6.8 9.2 6.6 C 12.6 6.4 15.2 8.2 16.6 10.6 C 17.4 11.9 18.3 11.8 18.8 10.4 C 19.3 8.9 18.4 7.4 17.1 6.8 C 19.3 6.3 21.1 7.6 21.2 9.7 C 21.9 9.5 22.7 9.9 22.9 10.8 C 22.0 12.1 20.7 12.7 19.4 12.7 C 18.6 15.3 16.4 17.5 13.0 18.1 C 11.9 18.3 11.4 19.4 10.2 19.6 C 9.4 19.7 8.9 19.0 9.1 18.2 C 5.7 17.9 3.7 16.1 3.2 13.8 Z M 7.4 11.2 A 1.15 1.15 0 1 0 7.4 13.5 A 1.15 1.15 0 1 0 7.4 11.2 Z"/>
      </symbol>

      <!-- Kimi: bold geometric K (currentColor) + signature blue dot -->
      <symbol id="sw-ic-kimi" viewBox="0 0 24 24">
        <rect x="3.2" y="4.0" width="3.7" height="16.0" rx="1.0" fill="currentColor"/>
        <path d="M 12.0 4.0 L 16.4 4.0 L 10.6 11.6 L 17.2 20.0 L 12.7 20.0 L 7.2 12.6 L 7.2 10.8 Z" fill="currentColor"/>
        <circle cx="19.6" cy="6.2" r="2.55" fill="var(--sw-kimi-dot, #027AFF)"/>
      </symbol>

      <!-- Grok: orbital slash ring (cc-switch / @lobehub/icons, currentColor) -->
      <symbol id="sw-ic-grok" viewBox="0 0 24 24">
        <path fill="currentColor" fill-rule="evenodd" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/>
      </symbol>
    `;
  }

  function ensureSprite() {
    if (typeof document === "undefined") return null;
    const existing = document.getElementById("sw-icon-sprite");
    if (existing) return existing;
    const target = document.body || document.documentElement;
    if (!target) return null;

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("id", "sw-icon-sprite");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute(
      "style",
      "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none",
    );
    svg.innerHTML = buildSpriteMarkup();
    target.insertBefore(svg, target.firstChild);
    return svg;
  }

  function renderMonogramHtml(label, size, extraClass) {
    const ch = String(label || "?").trim().charAt(0).toUpperCase() || "?";
    const s = Math.max(10, Number(size) || 14);
    const cls = extraClass ? `agent-ico agent-ico-fallback ${esc(extraClass)}` : "agent-ico agent-ico-fallback";
    return `<svg class="${cls}" width="${s}" height="${s}" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" fill-opacity="0.16"/><text x="12" y="16" text-anchor="middle" font-size="13" font-weight="700" fill="currentColor" font-family="var(--sw-font, system-ui)">${esc(ch)}</text></svg>`;
  }

  function renderAgentIcon(agent, size = 14, opts = {}) {
    ensureSprite();
    const s = Math.max(10, Number(size) || 14);
    const extraClass = typeof opts === "string" ? opts : opts?.className || "";
    const meta = getAgentMeta(agent);
    if (!meta.iconId) {
      return renderMonogramHtml(meta.label, s, extraClass);
    }
    const cls = extraClass ? `agent-ico ${esc(extraClass)}` : "agent-ico";
    return `<svg class="${cls}" data-agent-icon="${esc(meta.id)}" width="${s}" height="${s}" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#${esc(meta.iconId)}"/></svg>`;
  }

  function createGraphIconSvg(agent, x, y, size = 12) {
    ensureSprite();
    const nx = Number.isFinite(Number(x)) ? Number(x) : 0;
    const ny = Number.isFinite(Number(y)) ? Number(y) : 0;
    const s = Math.max(10, Number(size) || 12);
    const meta = getAgentMeta(agent);
    if (!meta.iconId) {
      const ch = String(meta.label || "?").trim().charAt(0).toUpperCase() || "?";
      return `<g class="graph-agent-ico" data-agent-icon="fallback" transform="translate(${nx} ${ny})"><rect x="0" y="0" width="${s}" height="${s}" rx="3" fill="currentColor" fill-opacity="0.18"/><text x="${s / 2}" y="${(s * 0.78).toFixed(1)}" text-anchor="middle" font-size="${Math.round(s * 0.68)}" font-weight="700" fill="currentColor">${esc(ch)}</text></g>`;
    }
    return `<g class="graph-agent-ico" data-agent-icon="${esc(meta.id)}" data-agent="${esc(meta.id)}"><use href="#${esc(meta.iconId)}" x="${nx}" y="${ny}" width="${s}" height="${s}"/></g>`;
  }

  if (typeof document !== "undefined") {
    if (document.body) {
      ensureSprite();
    } else {
      document.addEventListener("DOMContentLoaded", ensureSprite, { once: true });
    }
  }

  window.SwarmIcons = {
    PROVIDER_ORDER,
    AGENT_META,
    ensureSprite,
    normalizeAgentKey,
    getAgentMeta,
    normalizeCallerDisplay,
    normalizeCallerLabel,
    renderAgentIcon,
    createGraphIconSvg,
  };
})();
