import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { getHostConfigPaths, getProviderConfigPaths, joinForDir, needsShellForBin, realpathNativeSafe, resolveHomeDir } from "./paths.mjs";
import { PROVIDER_ORDER } from "./providers.mjs";

const MAX_CONFIG_FILE_BYTES = 5 * 1024 * 1024;

export const FALLBACK_CLAUDE_MODELS = [
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "sonnet",
  "opus",
  "haiku",
];

export const FALLBACK_CODEX_MODELS = [
  "gpt-5.4",
  "gpt-5.3-codex",
  "gpt-5.2-codex",
  "gpt-5-codex",
  "o3",
  "o4-mini",
];

function decodeTomlMultilineBasic(inner) {
  // TOML 1.0: trim a single newline immediately following the opening delimiter.
  const src = inner.replace(/^\r?\n/, "");
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    // Line-ending backslash: trim backslash, optional spaces/tabs, newline, and subsequent whitespace/newlines.
    let j = i + 1;
    while (j < src.length && (src[j] === " " || src[j] === "\t")) {
      j += 1;
    }
    if (src[j] === "\n" || (src[j] === "\r" && src[j + 1] === "\n")) {
      j += src[j] === "\r" ? 2 : 1;
      while (
        j < src.length &&
        (src[j] === " " || src[j] === "\t" || src[j] === "\r" || src[j] === "\n")
      ) {
        j += 1;
      }
      i = j;
      continue;
    }
    if (i + 1 >= src.length) return null;
    const esc = src[i + 1];
    switch (esc) {
      case "b":
        out += "\b";
        i += 2;
        break;
      case "t":
        out += "\t";
        i += 2;
        break;
      case "n":
        out += "\n";
        i += 2;
        break;
      case "f":
        out += "\f";
        i += 2;
        break;
      case "r":
        out += "\r";
        i += 2;
        break;
      case '"':
        out += '"';
        i += 2;
        break;
      case "\\":
        out += "\\";
        i += 2;
        break;
      case "u": {
        const hex = src.slice(i + 2, i + 6);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
        const cp = Number.parseInt(hex, 16);
        if (cp >= 0xd800 && cp <= 0xdfff) return null;
        out += String.fromCodePoint(cp);
        i += 6;
        break;
      }
      case "U": {
        const hex = src.slice(i + 2, i + 10);
        if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return null;
        const cp = Number.parseInt(hex, 16);
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
        out += String.fromCodePoint(cp);
        i += 10;
        break;
      }
      default:
        return null;
    }
  }
  return out;
}

function parseTomlStringToken(rawValue) {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"""')) {
    let i = 3;
    let foundCloseEnd = -1;
    while (i < trimmed.length) {
      if (trimmed[i] === "\\") {
        let j = i + 1;
        while (j < trimmed.length && (trimmed[j] === " " || trimmed[j] === "\t")) {
          j += 1;
        }
        if (trimmed[j] === "\n" || (trimmed[j] === "\r" && trimmed[j + 1] === "\n")) {
          i = j + (trimmed[j] === "\r" ? 2 : 1);
          continue;
        }
        i += 2;
        continue;
      }
      if (trimmed[i] === '"') {
        let runEnd = i;
        while (runEnd < trimmed.length && trimmed[runEnd] === '"') {
          runEnd += 1;
        }
        const runLen = runEnd - i;
        if (runLen >= 3) {
          if (runLen > 5) return "";
          foundCloseEnd = runEnd;
          break;
        }
        i = runEnd;
        continue;
      }
      i += 1;
    }
    if (foundCloseEnd < 0) return "";
    const rest = trimmed.slice(foundCloseEnd).trim();
    if (rest && !rest.startsWith("#")) return "";
    const inner = trimmed.slice(3, foundCloseEnd - 3);
    const decoded = decodeTomlMultilineBasic(inner);
    return typeof decoded === "string" ? decoded : "";
  }
  if (trimmed.startsWith("'''")) {
    let i = 3;
    let foundCloseEnd = -1;
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        let runEnd = i;
        while (runEnd < trimmed.length && trimmed[runEnd] === "'") {
          runEnd += 1;
        }
        const runLen = runEnd - i;
        if (runLen >= 3) {
          if (runLen > 5) return "";
          foundCloseEnd = runEnd;
          break;
        }
        i = runEnd;
        continue;
      }
      i += 1;
    }
    if (foundCloseEnd < 0) return "";
    const rest = trimmed.slice(foundCloseEnd).trim();
    if (rest && !rest.startsWith("#")) return "";
    return trimmed.slice(3, foundCloseEnd - 3).replace(/^\r?\n/, "");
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

export function parseTopLevelTomlStrings(tomlText, targetKeys) {
  const result = {};
  const lines = String(tomlText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  let lineState = { multilineMode: null, bracketDepth: 0 };
  let pendingMultiline = null;

  for (const rawLine of lines) {
    if (pendingMultiline) {
      pendingMultiline.rawLines.push(rawLine);
      const nextState = advanceTomlLineState(rawLine, lineState);
      if (nextState.multilineMode === null) {
        const parsed = parseTomlStringToken(pendingMultiline.rawLines.join("\n"));
        if (parsed) {
          result[pendingMultiline.key] = parsed;
        }
        pendingMultiline = null;
      }
      lineState = nextState;
      continue;
    }

    if (lineState.multilineMode === null && lineState.bracketDepth === 0) {
      const trimmed = rawLine.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        if (trimmed.startsWith("[")) break;

        const eqIdx = rawLine.indexOf("=");
        if (eqIdx > 0) {
          const key = rawLine.slice(0, eqIdx).trim().replace(/^['"]|['"]$/g, "");
          if (targetKeys.has(key)) {
            const rawValue = rawLine.slice(eqIdx + 1);
            const valueTrimmedStart = rawValue.trimStart();
            const nextState = advanceTomlLineState(rawLine, lineState);
            if (
              nextState.multilineMode !== null &&
              (valueTrimmedStart.startsWith('"""') || valueTrimmedStart.startsWith("'''"))
            ) {
              pendingMultiline = { key, rawLines: [valueTrimmedStart] };
              lineState = nextState;
              continue;
            }
            const value = parseTomlStringToken(rawValue);
            if (value) {
              result[key] = value;
            }
            lineState = nextState;
            continue;
          }
        }
      }
    }
    lineState = advanceTomlLineState(rawLine, lineState);
  }
  return result;
}

export function expandTildePath(rawPath, env = process.env, homeDir = "") {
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

function readTextFileBounded(filePath, maxBytes = MAX_CONFIG_FILE_BYTES) {
  if (!filePath) return "";
  let fd;
  try {
    if (!fs.statSync(filePath).isFile()) return "";
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return "";
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const count = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (!count) break;
      offset += count;
    }
    return offset > st.size ? "" : buf.toString("utf8", 0, offset);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readCatalogSlugs(catalogPath) {
  try {
    const raw = readTextFileBounded(catalogPath);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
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

function dedupeModels(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function discoverLocalModels({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const claudeFound = [];
  const codexFound = [];
  let claudeDefault = null;
  let codexDefault = null;

  try {
    const resolvedHome = String(
      homeDir || env?.HOME || env?.USERPROFILE || os.homedir() || "",
    );

    // 1) Inspect ~/.codex/config.toml (+ optional model_catalog_json)
    try {
      const { codexConfig } = getHostConfigPaths(env, platform, resolvedHome);
      const tomlText = readTextFileBounded(codexConfig);
      if (tomlText) {
        const parsed = parseTopLevelTomlStrings(
          tomlText,
          new Set(["model", "review_model", "model_catalog_json"]),
        );
        if (parsed.model && parsed.model.trim()) {
          codexDefault = parsed.model.trim();
          codexFound.push(codexDefault);
        }
        if (parsed.review_model && parsed.review_model.trim()) {
          codexFound.push(parsed.review_model.trim());
        }
        if (parsed.model_catalog_json && parsed.model_catalog_json.trim()) {
          const expanded = expandTildePath(
            parsed.model_catalog_json.trim(),
            env,
            resolvedHome,
          );
          const catalogPath = path.isAbsolute(expanded)
            ? expanded
            : path.resolve(path.dirname(codexConfig), expanded);
          const slugs = readCatalogSlugs(catalogPath);
          if (slugs) {
            for (const slug of slugs) {
              codexFound.push(slug);
            }
          }
        }
      }
    } catch {
      // Ignore unreadable codex config
    }

    // 2) Inspect ~/.claude/settings.json
    try {
      const claudeConfigDir =
        typeof env?.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()
          ? env.CLAUDE_CONFIG_DIR.trim()
          : path.join(resolvedHome, ".claude");
      const claudeSettingsPath = path.join(claudeConfigDir, "settings.json");
      const rawSettings = readTextFileBounded(claudeSettingsPath);
      if (rawSettings) {
        const parsed = JSON.parse(rawSettings);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.model === "string" && parsed.model.trim()) {
            claudeDefault = parsed.model.trim();
            claudeFound.push(claudeDefault);
          }
          if (Array.isArray(parsed.availableModels)) {
            for (const m of parsed.availableModels) {
              if (typeof m === "string" && m.trim()) {
                claudeFound.push(m.trim());
              }
            }
          }
        }
      }
    } catch {
      // Ignore unreadable claude settings
    }
  } catch {
    // Never throw from discoverLocalModels
  }

  return {
    claude: dedupeModels([...claudeFound, ...FALLBACK_CLAUDE_MODELS]),
    codex: dedupeModels([...codexFound, ...FALLBACK_CODEX_MODELS]),
    defaults: {
      claude: claudeDefault,
      codex: codexDefault,
    },
  };
}

export const FALLBACK_AGY_MODELS = [
  "gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-4-carbon-high",
  "gemini-4-hydrogen-xhigh", "claude-opus-5-5-high", "claude-sonnet-5-5-high",
];
export const FALLBACK_MINIMAX_MODELS = ["minimax/MiniMax-M4", "MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"];
export const FALLBACK_DSH_MODELS = ["deepseek-v4-pro", "deepseek-v4.1-flash", "deepseek-flash", "deepseek-reasoner", "deepseek-chat"];
export const FALLBACK_GROK_MODELS = [
  "grok-build", "grok-4.7", "grok-4.6", "grok-4.3", "grok-4.20-0309-reasoning",
  "grok-4.20-non-reasoning", "grok-3-mini",
];
export const FALLBACK_KIMI_MODELS = ["kimi-code/k3.1-pro", "kimi-for-coding", "k2.5"];

const AGY_MODELS_TTL_MS = 5 * 60 * 1000;
const agyModelsCache = new Map();
const agyModelsInFlight = new Map();

export function parseAgyModelsOutput(stdout) {
  const models = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const [rawSlug, displayName, extra] = line.split("\t");
    const slug = rawSlug.trim();
    if (extra !== undefined || !displayName?.trim() || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{1,127}$/.test(slug)) continue;
    if (/^(?:slug|id|model(?:[_-]?id|[_-]?slug)?|status|info|warn(?:ing)?|error)$/i.test(slug)) continue;
    models.push(slug);
  }
  return dedupeModels(models);
}

function agyModelsKey(binPath) {
  if (!binPath) return "";
  const resolved = realpathNativeSafe(binPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function getCachedAgyModels(binPath = "") {
  const key = agyModelsKey(binPath);
  const entry = agyModelsCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    agyModelsCache.delete(key);
    return null;
  }
  return [...entry.models];
}

export function refreshAgyModelsAsync({ bin, env = process.env, timeoutMs = 5000, force = false } = {}) {
  const failed = (error) => ({ ok: false, models: [], cached: false, error });
  if (!bin) return Promise.resolve(failed("Unable to locate agy executable."));
  const key = agyModelsKey(bin);
  if (agyModelsInFlight.has(key)) return agyModelsInFlight.get(key);
  const cached = !force && getCachedAgyModels(bin);
  if (cached) return Promise.resolve({ ok: true, models: cached, cached: true });

  const pending = new Promise((resolve) => {
    let child;
    const shim = needsShellForBin(bin);
    try {
      const opts = {
        env, shell: false, windowsHide: true, detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "ignore"],
      };
      if (shim) {
        if (/[\r\n\0"]/.test(bin)) throw new Error("Invalid agy executable path.");
        // Substitution is single-pass, so percent signs in the path stay literal.
        child = spawn(env.ComSpec || process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/v:off", "/c", '""%EXTERNAL_SWARM_AGY_PROBE_BIN%" models"'],
          { ...opts, env: { ...env, EXTERNAL_SWARM_AGY_PROBE_BIN: bin }, windowsVerbatimArguments: true });
      } else {
        const nodeEntry = /\.(?:js|mjs)$/i.test(bin);
        child = spawn(nodeEntry ? process.execPath : bin, nodeEntry ? [bin, "models"] : ["models"], opts);
      }
    } catch (err) {
      resolve(failed(err.message));
      return;
    }
    let stdout = "";
    let finished = false;
    let stopping = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const stop = (error) => {
      if (finished || stopping) return;
      stopping = true;
      clearTimeout(timer);
      child.stdout.destroy();
      const killed = () => finish(failed(error));
      const killDirect = () => {
        child.kill("SIGKILL");
        killed();
      };
      if (process.platform === "win32" && child.pid && child.exitCode === null) {
        const systemRoot = env.SystemRoot || process.env.SystemRoot;
        try {
          const taskkill = systemRoot ? path.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
          const killer = spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
          const deadline = setTimeout(() => { killer.kill(); killDirect(); }, 1000);
          killer.once("error", () => { clearTimeout(deadline); killDirect(); });
          killer.once("close", (code) => {
            clearTimeout(deadline);
            if (!finished) code === 0 ? killed() : killDirect();
          });
          return;
        } catch { /* Fall back to terminating the direct child. */ }
      }
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          killed();
          return;
        } catch { /* Fall back to terminating the direct child. */ }
      }
      killDirect();
    };
    const timer = setTimeout(() => stop("agy models timed out."), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (finished || stopping) return;
      stdout += chunk;
      if (stdout.length > 256 * 1024) stop("agy models output exceeded the probe limit.");
    });
    child.once("error", (err) => { if (!stopping) finish(failed(err.message)); });
    child.once("close", (code, signal) => {
      if (finished || stopping) return;
      if (code !== 0) {
        finish(failed("agy models exited with " + (signal || "code " + code) + "."));
        return;
      }
      const models = parseAgyModelsOutput(stdout);
      if (agyModelsCache.size >= 32 && !agyModelsCache.has(key)) {
        agyModelsCache.delete(agyModelsCache.keys().next().value);
      }
      agyModelsCache.set(key, { models, expiresAt: Date.now() + AGY_MODELS_TTL_MS });
      finish({ ok: true, models: [...models], cached: false });
    });
  }).finally(() => agyModelsInFlight.delete(key));
  agyModelsInFlight.set(key, pending);
  return pending;
}

const FALLBACK_MODELS = {
  claude: FALLBACK_CLAUDE_MODELS, codex: FALLBACK_CODEX_MODELS,
  agy: FALLBACK_AGY_MODELS, minimax: FALLBACK_MINIMAX_MODELS,
  dsh: FALLBACK_DSH_MODELS, kimi: FALLBACK_KIMI_MODELS, grok: FALLBACK_GROK_MODELS,
};

function modelIds(raw) {
  if (Array.isArray(raw)) {
    return raw.map((entry) => typeof entry === "string" ? entry : entry?.slug ?? entry?.id ?? entry?.model ?? entry?.name);
  }
  return raw && typeof raw === "object" ? Object.keys(raw) : [];
}

function readJsonModels(file, includeModels = false) {
  const data = JSON.parse(readTextFileBounded(file) || "{}");
  return {
    defaultModel: data?.model,
    models: [...modelIds(data?.availableModels), ...(includeModels ? modelIds(data?.models) : [])],
  };
}

function readCodexModels(file, env, homeDir) {
  const { model, review_model, model_catalog_json } = parseTopLevelTomlStrings(
    readTextFileBounded(file), new Set(["model", "review_model", "model_catalog_json"]),
  );
  const catalog = model_catalog_json
    ? readCatalogSlugs(path.resolve(path.dirname(file), expandTildePath(model_catalog_json.trim(), env, homeDir)))
    : null;
  return { defaultModel: model, models: [review_model, ...(catalog ?? [])] };
}

function yamlModelScalar(raw) {
  const source = raw.trim();
  if (source.startsWith('"')) {
    const token = source.match(/^"(?:[^"\\]|\\.)*"(?=\s*(?:#|$))/)?.[0];
    try { return token ? JSON.parse(token) : ""; } catch { return ""; }
  }
  if (source.startsWith("'")) {
    return source.match(/^'((?:[^']|'')*)'(?=\s*(?:#|$))/)?.[1].replace(/''/g, "'") ?? "";
  }
  const bare = source.replace(/(?:^|\s)#.*$/, "").trim();
  return bare && !/^[!&*[\]{}>|%@\x60]/.test(bare) && !/^(?:null|true|false|~)$/i.test(bare) ? bare : "";
}

function readMiniMaxModels(file) {
  let model;
  let defaultModel;
  let inModels = false;
  const models = [];
  for (const line of readTextFileBounded(file).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const root = line.match(/^([A-Za-z]\w*)\s*:\s*(.*)$/);
    if (root) {
      const [, key, value] = root;
      inModels = key === "models" || key === "availableModels";
      if (key === "defaultModel") defaultModel = yamlModelScalar(value);
      if (key === "model") model = yamlModelScalar(value);
    } else if (inModels) {
      const entry = line.match(/^\s*-\s+(.+)$/);
      const entryId = (entry?.[1] ?? line).match(/^\s*(?:id|slug|model|name):\s+(.+)$/);
      if (entryId) models.push(yamlModelScalar(entryId[1]));
      else if (entry) models.push(yamlModelScalar(entry[1]));
    }
  }
  return { defaultModel: defaultModel || model, models };
}

function readDshModels({ configFile, profilesDir }, profile) {
  const profiles = [];
  try {
    const dir = fs.opendirSync(profilesDir);
    try {
      for (let entry, count = 0; count < 128 && (entry = dir.readSync()); count += 1) {
        if (entry.isDirectory()) profiles.push(entry.name);
      }
    } finally {
      dir.closeSync();
    }
  } catch { /* Optional profiles directory. */ }
  const safeProfile = typeof profile === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(profile)
    && profile !== "." && !profile.includes("..") ? profile : "";
  const profileFile = (name) => path.join(profilesDir, name, "cordis.patch.yml");
  const files = [
    ...(safeProfile ? [profileFile(safeProfile)] : []),
    configFile,
    ...profiles.sort().filter((name) => name !== safeProfile).map(profileFile),
  ];
  let defaultModel;
  const models = [];
  for (const file of files) {
    let defaultEntry = false;
    let modelsIndent = -1;
    for (const line of readTextFileBounded(file).replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const content = line.trimStart();
      if (!content || content.startsWith("#")) continue;
      const indent = line.length - content.length;
      if (indent === 0 && /^-\s/.test(content)) defaultEntry = false;
      const item = content.replace(/^-\s+/, "");
      const property = item.match(/^([\w-]+)\s*:\s*(.*)$/);
      if (modelsIndent >= 0 && (indent < modelsIndent || (indent === modelsIndent && !/^-\s/.test(content)))) {
        modelsIndent = -1;
      }
      if (!property) {
        const declaredKey = item.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:]+):(?:\s|$)/);
        if (modelsIndent >= 0 && declaredKey) models.push(yamlModelScalar(declaredKey[1]));
        else if (modelsIndent >= 0 && item !== content) models.push(yamlModelScalar(item));
        continue;
      }
      const [, key, raw] = property;
      const value = yamlModelScalar(raw);
      if (key === "id" && value === "agent-default-model" && modelsIndent < 0) defaultEntry = true;
      if (key === "model" && value && defaultEntry && modelsIndent < 0) {
        defaultModel ||= value;
        models.push(value);
      }
      if (modelsIndent >= 0) {
        if (["id", "model", "slug"].includes(key) && value) models.push(value);
        else if (!value && !["contextWindow", "maxTokens", "capabilities"].includes(key)) models.push(key);
      }
      if ((key === "models" || key === "availableModels") && !value) {
        if (/^\s*\[/.test(raw)) {
          try { models.push(...modelIds(JSON.parse(raw))); } catch { /* Only JSON-compatible flow lists. */ }
        } else {
          modelsIndent = indent;
        }
      }
    }
  }
  return { defaultModel, models, profiles };
}

function readKimiModels(file) {
  const text = readTextFileBounded(file);
  const { default_model, model } = parseTopLevelTomlStrings(text, new Set(["default_model", "model"]));
  const models = [];
  let state = { multilineMode: null, bracketDepth: 0 };
  let modelTable = false;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (state.multilineMode === null && state.bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        const table = trimmed.match(/^\[\s*(?:models|"models"|'models')\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\]\s*(?:#.*)?$/);
        modelTable = Boolean(table);
        if (table) models.push(parseTomlStringToken(table[1]) || table[1]);
      } else if (modelTable) {
        const value = trimmed.match(/^(?:model|"model"|'model')\s*=\s*(.*)$/);
        if (value) models.push(parseTomlStringToken(value[1]));
      }
    }
    state = advanceTomlLineState(line, state);
  }
  return { defaultModel: default_model || model, models: [model, ...models] };
}

function readGrokModels(paths, env, platform) {
  const custom = [];
  let tomlDefault = "";
  let modelsSection = false;
  let state = { multilineMode: null, bracketDepth: 0 };
  for (const line of readTextFileBounded(paths.configFile).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (state.multilineMode === null && state.bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        modelsSection = /^\[\s*(?:models|"models"|'models')\s*\]\s*(?:#.*)?$/.test(trimmed);
        const match = trimmed.match(/^\[\s*model\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*'|[\w.-]+)\s*\]\s*(?:#.*)?$/);
        if (match) custom.push(/^["']/.test(match[1]) ? parseTomlStringToken(match[1]) : match[1]);
      } else if (modelsSection) {
        const match = trimmed.match(/^(?:default|"default"|'default')\s*=\s*(.*)$/);
        if (match) tomlDefault = parseTomlStringToken(match[1]);
      }
    }
    state = advanceTomlLineState(line, state);
  }

  const parse = (file, maxBytes) => {
    try { return JSON.parse(readTextFileBounded(file, maxBytes).replace(/^\uFEFF/, "")); } catch { return null; }
  };
  const settings = parse(paths.cliUserSettings);
  const cache = parse(joinForDir(paths.homeDir, platform, "models_cache.json"), 1024 * 1024);
  const objectModelId = (item) => typeof item?.id === "string" ? item.id : item?.model;
  const collectionIds = (collection) => {
    if (Array.isArray(collection)) return collection.map((item) => typeof item === "string" ? item : objectModelId(item));
    if (!collection || typeof collection !== "object") return [];
    const id = objectModelId(collection);
    return typeof id === "string" ? [id] : Object.values(collection).map(objectModelId);
  };
  const cached = Array.isArray(cache) ? collectionIds(cache)
    : [objectModelId(cache), ...collectionIds(cache?.models), ...collectionIds(cache?.data)];
  const envModel = typeof env?.GROK_MODEL === "string" ? env.GROK_MODEL.trim() : "";
  const cliDefault = typeof settings?.defaultModel === "string" ? settings.defaultModel.trim() : "";
  const modeModels = settings?.modeModels;
  return {
    defaultModel: envModel || tomlDefault || cliDefault,
    models: [tomlDefault, ...custom, cliDefault,
      ...(modeModels && typeof modeModels === "object" && !Array.isArray(modeModels)
        ? Object.values(modeModels).filter((model) => typeof model === "string") : []), ...cached],
  };
}

export function discoverProviderModels({
  env = process.env, platform = process.platform, homeDir = resolveHomeDir(env, platform), overrides = {}, agyBin,
} = {}) {
  let paths;
  try { paths = getProviderConfigPaths({ env, platform, homeDir, overrides }); } catch { /* Use fallbacks. */ }
  const discover = {
    claude: () => readJsonModels(paths.claude.settingsFile),
    codex: () => readCodexModels(paths.codex.configFile, env, homeDir),
    agy: () => readJsonModels(paths.agy.settingsFile, true),
    minimax: () => readMiniMaxModels(paths.minimax.configFile),
    dsh: () => readDshModels(paths.dsh, overrides?.dsh?.profile),
    grok: () => readGrokModels(paths.grok, env, platform),
    kimi: () => readKimiModels(paths.kimi.configFile),
  };
  const result = {};
  const defaults = {};
  const modelMeta = {};
  let dshProfiles = [];
  for (const id of PROVIDER_ORDER) {
    let defaultModel;
    let models = [];
    try {
      const config = discover[id]();
      ({ defaultModel, models } = config);
      if (id === "dsh") dshProfiles = config.profiles;
    } catch { /* Treat config as unavailable. */ }
    let override;
    try { override = overrides?.[id]?.defaultModel; } catch { /* Use configured default. */ }
    const preferred = typeof override === "string" ? override.trim() : "";
    const configured = typeof defaultModel === "string" ? defaultModel.trim() : "";
    defaults[id] = preferred || configured || null;
    const fromCli = id === "agy" && agyBin ? getCachedAgyModels(agyBin) ?? [] : [];
    const fromConfig = dedupeModels([preferred, configured, ...models, ...fromCli]);
    const configuredSet = new Set(fromConfig);
    result[id] = dedupeModels([...fromConfig, ...FALLBACK_MODELS[id]]);
    modelMeta[id] = result[id].map((model) => ({
      id: model, source: configuredSet.has(model) ? "configured" : "suggested",
    }));
  }
  const resolvedHomeDirs = {
    claude: paths?.claude?.configDir ?? null,
    codex: paths?.codex?.homeDir ?? null,
    agy: paths?.agy?.configDir ?? null,
    minimax: paths?.minimax?.dataDir ?? null,
    dsh: paths?.dsh?.homeDir ?? null,
    kimi: paths?.kimi?.homeDir ?? null,
    grok: paths?.grok?.homeDir ?? null,
  };
  return { ...result, defaults, modelMeta, dshProfiles, resolvedHomeDirs };
}
