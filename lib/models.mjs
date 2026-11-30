import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { getHostConfigPaths } from "./paths.mjs";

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

function readTextFileBounded(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return "";
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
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
