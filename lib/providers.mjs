export const PROVIDER_ORDER = Object.freeze(["claude", "codex", "agy", "minimax", "dsh", "kimi", "grok"]);
export const VALID_AGENTS = new Set(PROVIDER_ORDER);

export const SWARM_ERROR_STATUS = Object.freeze({
  UNKNOWN_AGENT: 400,
  AGENT_DISABLED: 409,
  BIN_NOT_FOUND: 424,
  MODE_UNSUPPORTED: 400,
  NO_SESSION: 409,
  INVALID_OVERRIDE: 400,
  INVALID_SETTINGS: 400,
  ADAPTER_NOT_IMPLEMENTED: 501,
});

export class SwarmError extends Error {
  constructor(code, message, statusOrOpts = {}) {
    super(message);
    const { status, agent, fix, details } =
      typeof statusOrOpts === "number" ? { status: statusOrOpts } : statusOrOpts ?? {};
    this.name = "SwarmError";
    this.code = String(code);
    this.status = status ?? (Object.hasOwn(SWARM_ERROR_STATUS, this.code) ? SWARM_ERROR_STATUS[this.code] : 400);
    this.agent = agent || null;
    this.fix = fix || null;
    this.details = details ?? null;
  }

  toJSON() {
    return {
      ok: false, code: this.code, error: this.message,
      ...(this.agent ? { agent: this.agent } : {}),
      ...(this.fix ? { fix: this.fix } : {}),
    };
  }
}

export function isSwarmError(err) {
  return err instanceof SwarmError;
}

function deepFreeze(value) {
  for (const member of Object.values(value)) {
    if (member && typeof member === "object") deepFreeze(member);
  }
  return Object.freeze(value);
}

function defineProvider(id, {
  aliases, label, envBinVars, envHomeVar, parserProtocol,
  binName = id, promptTransport = "stdin", experimental = false,
  readonlyEnforcement = "native", maxEffort = false,
  resumeRequires = ["sessionId"], capabilities = {},
  installHint, loginHint, loginCommand = null, colors: [colorLight, colorDark],
}) {
  return {
    id, aliases: [id, ...aliases], label, shortLabel: id.toUpperCase(),
    binNames: [binName], envBinVars, envHomeVar, parserProtocol, promptTransport,
    defaultEnabled: true, experimental, readonlyEnforcement,
    modes: ["readonly", "write", "review"],
    efforts: ["low", "medium", "high", "xhigh", ...(maxEffort ? ["max"] : [])],
    resumeRequires,
    capabilities: {
      supportsResume: true, supportsReview: true, supportsWorktree: true,
      supportsEffort: true, supportsContextWindow: false, supportsServiceTier: false,
      supportsAutoArchive: false, liveSteerProtocol: null, supportsMcpRegistration: true,
      supportsPerRunMcp: false, supportsChrome: false, supportsOfficialPlugins: false,
      ...capabilities,
    },
    installHint, loginHint, loginCommand, brand: { colorLight, colorDark, iconId: id },
  };
}

const agyInstall = "Install Antigravity CLI (agy) via Antigravity IDE or official installer";

export const PROVIDERS = deepFreeze({
  claude: defineProvider("claude", {
    aliases: ["claude-code", "cc"], label: "Claude Code", envBinVars: ["CLAUDE_BIN"],
    envHomeVar: "CLAUDE_CONFIG_DIR", parserProtocol: "claude-stream-json", maxEffort: true,
    loginHint: "Run `claude` in a terminal to sign in (or set ANTHROPIC_API_KEY)",
    loginCommand: "claude",
    capabilities: {
      supportsContextWindow: true, liveSteerProtocol: "claude-stream-json",
      supportsPerRunMcp: true, supportsChrome: true, supportsOfficialPlugins: true,
    },
    installHint: {
      win32: "irm https://claude.ai/install.ps1 | iex",
      posix: "curl -fsSL https://claude.ai/install.sh | bash",
    },
    colors: ["#c96f32", "#f59e56"],
  }),
  codex: defineProvider("codex", {
    aliases: ["openai", "gpt"], label: "Codex", envBinVars: ["CODEX_BIN"],
    envHomeVar: "CODEX_HOME", parserProtocol: "codex-jsonl",
    loginHint: "Run `codex login` in a terminal (or set OPENAI_API_KEY)",
    loginCommand: "codex login",
    capabilities: {
      supportsContextWindow: true, supportsServiceTier: true, supportsAutoArchive: true,
      liveSteerProtocol: "codex-app-server", supportsPerRunMcp: true, supportsOfficialPlugins: true,
    },
    installHint: {
      win32: "npm install -g @openai/codex", posix: "npm install -g @openai/codex", npm: "@openai/codex",
    },
    colors: ["#0f9d76", "#34d399"],
  }),
  agy: defineProvider("agy", {
    aliases: ["antigravity", "antigravity-cli"], label: "Antigravity CLI", envBinVars: ["AGY_BIN"],
    envHomeVar: "ANTIGRAVITY_CONFIG_DIR", parserProtocol: "agy-stream-json",
    loginHint: "Run `agy login` in a terminal (or sign in via Antigravity IDE)",
    loginCommand: "agy login",
    promptTransport: "argv-or-stream-json", maxEffort: true,
    installHint: { win32: agyInstall, posix: agyInstall },
    colors: ["#1d6fe2", "#38bdf8"],
  }),
  minimax: defineProvider("minimax", {
    aliases: ["mcode", "minimax-code"], label: "MiniMax Code", binName: "mcode",
    envBinVars: ["MINIMAX_BIN", "MCODE_BIN"], envHomeVar: "MINIMAX_DATA_DIR",
    loginHint: "Run `mcode login` in a terminal (or configure MINIMAX_API_KEY)",
    loginCommand: "mcode login",
    parserProtocol: "minimax-stream-json", experimental: true, readonlyEnforcement: "prompt-only",
    installHint: {
      win32: "irm https://filecdn.minimax.chat/public/install.ps1 | iex",
      posix: "npm i -g @minimax-ai/code@latest", npm: "@minimax-ai/code",
    },
    colors: ["#d62872", "#ff6b6b"],
  }),
  dsh: defineProvider("dsh", {
    aliases: ["deepseek", "deepseek-harness"], label: "DeepSeek Harness", envBinVars: ["DSH_BIN"],
    envHomeVar: "DSH_HOME", parserProtocol: "dsh-jsonl",
    loginHint: "Configure API credentials in $DSH_HOME/.env or a profile cordis.patch.yml",
    resumeRequires: ["sessionId", "cwd", "mode"], capabilities: { supportsPerRunMcp: true },
    installHint: {
      win32: "npm install -g @deepseek-ai/dsh", posix: "npm install -g @deepseek-ai/dsh", npm: "@deepseek-ai/dsh",
    },
    colors: ["#3b5bfd", "#60a5fa"],
  }),
  kimi: defineProvider("kimi", {
    aliases: ["kimi-code", "kimi-cli"], label: "Kimi Code", envBinVars: ["KIMI_BIN"],
    envHomeVar: "KIMI_CODE_HOME", parserProtocol: "kimi-stream-json",
    loginHint: "Run `kimi login` in a terminal (or configure API key in ~/.kimi-code/config.toml)",
    loginCommand: "kimi login",
    promptTransport: "argv-or-file", readonlyEnforcement: "tool-filtered", maxEffort: true,
    installHint: {
      win32: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
      posix: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
    },
    colors: ["#0f62fe", "#3b82f6"],
  }),
  grok: defineProvider("grok", {
    aliases: ["grok-cli", "grok-build", "grokbuild", "xai"], label: "Grok CLI",
    envBinVars: ["GROK_BIN"], envHomeVar: "GROK_HOME", parserProtocol: "grok-jsonl",
    loginHint: "Run `grok login` in a terminal (or set XAI_API_KEY)",
    loginCommand: "grok login",
    promptTransport: "argv-or-file", readonlyEnforcement: "tool-filtered", maxEffort: true,
    installHint: {
      win32: "irm https://x.ai/cli/install.ps1 | iex",
      posix: "curl -fsSL https://x.ai/cli/install.sh | bash",
      npm: "@xai-official/grok",
    },
    colors: ["#0e7490", "#67e8f9"],
  }),
});

const AGENT_ALIASES = new Map(listProviders().flatMap(({ id, aliases }) => aliases.map((alias) => [alias, id])));
const CALLER_ALIASES = new Map(AGENT_ALIASES);
for (const alias of ["claude-code", "cc", "openai", "gpt", "xai"]) CALLER_ALIASES.delete(alias);
for (const label of ["antigravity", "panel", "mcp", "cli"]) CALLER_ALIASES.set(label, label);

export function normalizeAgentId(raw) {
  return typeof raw === "string" ? AGENT_ALIASES.get(raw.trim().toLowerCase()) ?? null : null;
}

export function normalizeCaller(raw, fallback = "cli") {
  const label = typeof raw === "string" ? raw.trim() : "";
  return label ? CALLER_ALIASES.get(label.toLowerCase()) ?? label : fallback;
}

export function isValidAgent(id) {
  return typeof id === "string" && VALID_AGENTS.has(id);
}

export function getProvider(id) {
  return PROVIDERS[normalizeAgentId(id)] ?? null;
}

export function listProviders() {
  return PROVIDER_ORDER.map((id) => PROVIDERS[id]);
}

export function classifyProviderError(agentId, errorText) {
  const provider = getProvider(agentId);
  const text = String(errorText ?? "");
  const diagnosis = (category, summary, fix) => ({
    category, summary, fix, loginCommand: category === "auth" ? provider?.loginCommand ?? null : null,
  });
  if (/\b(?:BIN_NOT_FOUND|command not found|not found on PATH|is not recognized as an internal or external command)\b|Unable to locate [^\r\n]+ executable|\bspawn [^\r\n]+ ENOENT\b/i.test(text)) {
    const install = provider?.installHint[process.platform === "win32" ? "win32" : "posix"];
    return diagnosis("binary", "Provider executable could not be found.",
      install ? "Install " + provider.label + " (" + install + "), or configure its binary override."
        : "Install the provider CLI or configure its binary override.");
  }
  if (/\b(?:timed out|timeout|print_timeout|DEADLINE_EXCEEDED|ETIMEDOUT|exit=124|exit code 124)\b/i.test(text)) {
    return diagnosis("timeout", "Provider operation timed out.", "Retry with a longer timeout and check provider responsiveness.");
  }
  if (/\b(?:model_not_found|unknown model|invalid model|unsupported model|no such model|context_length_exceeded|maximum context length)\b|\bmodel\b [^\r\n]+? (?:not found|does not exist)\b/i.test(text)) {
    return diagnosis("model", "The requested model or context size is not supported.",
      "Select an available model or reduce the prompt or context size.");
  }
  if (/\b(?:401|403|unauthorized|unauthenticated|authentication|auth required|not logged in|login required|please log in|sign in|invalid api key|incorrect api key|device authorization|accounts\.x\.ai\/oauth2\/device|missing api key|api_key|expired token|invalid_token|invalid credentials|(?:ANTHROPIC|OPENAI|DEEPSEEK|MINIMAX|MOONSHOT|KIMI|XAI|GROK)_API_KEY)\b/i.test(text)) {
    return diagnosis("auth", "Provider authentication or access was rejected.",
      provider?.loginHint ?? "Sign in to the provider CLI or check its API credentials and permissions.");
  }
  if (/\b(?:429|rate limit|rate_limit|too many requests|quota|insufficient_quota|billing|credits?|balance|usage limit|overloaded|529)\b/i.test(text)) {
    return diagnosis("quota", "Provider quota, rate limit, or capacity was exceeded.",
      "Check usage and billing limits, then retry after the limit resets or the provider recovers.");
  }
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed|cannot connect to api|network error|CERT_\w*|UNABLE_TO_VERIFY_LEAF_SIGNATURE|self signed certificate|502|503|504|bad gateway|service unavailable)\b/i.test(text)) {
    return diagnosis("network", "Could not reach the provider service.",
      "Check the connection, proxy/TLS settings, and provider service status before retrying.");
  }
  return diagnosis("unknown", "Provider operation failed without a recognized error.",
    "Review the provider output and retry the operation in the CLI to see the full error.");
}
