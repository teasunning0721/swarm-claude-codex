#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  findClaudeBin,
  findCodexBin,
  getHostConfigPaths,
  getPluginRoot,
  realpathNativeSafe,
} from "../lib/paths.mjs";
import { writeJsonAtomic } from "../lib/store.mjs";

const RUNTIME_DIRS = ["assets", "hooks", "lib", "rules", "scripts", "sidecars", "skills"];
const RUNTIME_FILES = ["plugin.json", "hooks.json", "package.json", "README.md", "LICENSE"];
const SKILL_NAMES = ["external-swarm", "delegate-claude-codex"];
const EXCLUDED_NAMES = new Set([".git", "node_modules", ".agents", "tests"]);
const EXCLUDED_EXT_RE = /\.(jsonl|log|tmp|bak)$/i;

export function getCliInstallPlan(agent, platform = process.platform) {
  const normalized = String(agent || "").trim().toLowerCase();
  if (normalized === "claude") {
    if (platform === "win32") {
      return {
        agent: "claude",
        platform,
        command: "powershell",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "irm https://claude.ai/install.ps1 | iex",
        ],
        shell: false,
        displayCommand: "irm https://claude.ai/install.ps1 | iex",
        altCommand: "winget install Anthropic.ClaudeCode",
        authHint: 'Run "claude" once in a terminal to sign in (or set ANTHROPIC_API_KEY).',
      };
    }
    return {
      agent: "claude",
      platform,
      command: "bash",
      args: ["-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
      shell: false,
      displayCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      altCommand: platform === "darwin" ? "brew install --cask claude-code" : "",
      authHint: 'Run "claude" once in a terminal to sign in (or set ANTHROPIC_API_KEY).',
    };
  }

  if (normalized === "codex") {
    if (platform === "win32") {
      return {
        agent: "codex",
        platform,
        command: "npm.cmd",
        args: ["install", "-g", "@openai/codex"],
        shell: true,
        displayCommand: "npm install -g @openai/codex",
        altCommand: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
        authHint: 'Run "codex login" once in a terminal to sign in (or set OPENAI_API_KEY).',
      };
    }
    return {
      agent: "codex",
      platform,
      command: "npm",
      args: ["install", "-g", "@openai/codex"],
      shell: false,
      displayCommand: "npm install -g @openai/codex",
      altCommand:
        platform === "darwin"
          ? "brew install --cask codex"
          : "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
      authHint: 'Run "codex login" once in a terminal to sign in (or set OPENAI_API_KEY).',
    };
  }

  throw new Error(`Unsupported CLI agent for installation: ${agent}`);
}

function defaultExecInstall(plan, env = process.env) {
  const res = spawnSync(plan.command, plan.args, {
    env,
    encoding: "utf8",
    shell: Boolean(plan.shell),
    windowsHide: true,
    timeout: 5 * 60 * 1000,
  });
  if (res.error) {
    return {
      ok: false,
      exitCode: null,
      error: res.error.message,
      stdout: String(res.stdout || ""),
      stderr: String(res.stderr || ""),
    };
  }
  const ok = res.status === 0;
  return {
    ok,
    exitCode: res.status,
    error: ok
      ? ""
      : (String(res.stderr || res.stdout || "").trim() || `Installer exited with code ${res.status}`),
    stdout: String(res.stdout || ""),
    stderr: String(res.stderr || ""),
  };
}

export function printSetupUsage(stream = process.stderr) {
  const lines = [
    "Usage: node scripts/setup.mjs [options]",
    "",
    "Options:",
    "  -y, --yes             Non-interactive install/uninstall confirmation (default behavior)",
    "  --dry-run             Preview planned changes without modifying any files",
    "  --verify              Verify plugin, hooks, rules, sidecar, skills, and MCP registrations (read-only)",
    "  --uninstall           Remove external-swarm registrations and installed copies",
    "  --install-clis        Auto-install missing Claude Code and/or Codex CLIs (skips already installed)",
    "  --install-claude      Auto-install Claude Code CLI if missing",
    "  --install-codex       Auto-install OpenAI Codex CLI if missing",
    "  --skip-antigravity    Skip Antigravity plugin files and config.json registration",
    "  --skip-skills         Skip installing skills into Antigravity skills directory",
    "  --skip-claude         Skip registering MCP server in ~/.claude.json",
    "  --skip-codex          Skip registering MCP server in ~/.codex/config.toml",
    "  --link                Symlink/junction plugin & skills instead of copying",
    "  --json                Emit structured JSON output to stdout",
    "  -h, --help            Show this help message",
  ];
  stream.write(`${lines.join("\n")}\n`);
}

export function parseSetupArgs(argv) {
  const opts = {
    yes: false,
    dryRun: false,
    uninstall: false,
    verify: false,
    installClis: false,
    installClaude: false,
    installCodex: false,
    skipAntigravity: false,
    skipClaude: false,
    skipCodex: false,
    skipSkills: false,
    link: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-y":
      case "--yes":
        opts.yes = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--uninstall":
        opts.uninstall = true;
        break;
      case "--verify":
        opts.verify = true;
        break;
      case "--install-clis":
        opts.installClis = true;
        break;
      case "--install-claude":
        opts.installClaude = true;
        break;
      case "--install-codex":
        opts.installCodex = true;
        break;
      case "--skip-antigravity":
        opts.skipAntigravity = true;
        break;
      case "--skip-claude":
        opts.skipClaude = true;
        break;
      case "--skip-codex":
        opts.skipCodex = true;
        break;
      case "--skip-skills":
        opts.skipSkills = true;
        break;
      case "--link":
        opts.link = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        return opts;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function realpathSafe(p) {
  return realpathNativeSafe(p);
}

function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function sameResolvedPath(a, b, platform = process.platform) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isInPlaceDir(srcDir, dstDir, platform = process.platform) {
  const dstStat = lstatSafe(dstDir);
  if (!dstStat) return false;
  if (dstStat.isSymbolicLink()) {
    return sameResolvedPath(srcDir, dstDir, platform);
  }
  return realpathSafe(srcDir) === realpathSafe(dstDir);
}

function removeTargetPath(targetPath) {
  const stat = lstatSafe(targetPath);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch {
      try {
        fs.rmdirSync(targetPath);
        return;
      } catch {
        // fall through to rmSync
      }
    }
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_INT32 = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(SLEEP_INT32, 0, 0, ms);
}

function writeTextAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  let lastErr = null;
  try {
    for (let attempt = 0; attempt < 20; attempt += 1) {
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

function readJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) {
    throw new Error(`Invalid JSON in ${filePath}: file is empty`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Malformed JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid JSON structure in ${filePath}: expected top-level object`);
  }
  return { exists: true, data: parsed };
}

function shouldCopyEntry(name) {
  if (EXCLUDED_NAMES.has(name)) return false;
  if (EXCLUDED_EXT_RE.test(name)) return false;
  return true;
}

function copyFilteredDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!shouldCopyEntry(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, dstPath);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function createDirLink(srcDir, dstDir, platform = process.platform) {
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  const type = platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(srcDir, dstDir, type);
}

function parseTomlHeader(trimmedLine) {
  if (!trimmedLine.startsWith("[")) return null;
  const isArrayTable = trimmedLine.startsWith("[[");
  let idx = isArrayTable ? 2 : 1;
  const len = trimmedLine.length;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let headerBodyEnd = -1;

  while (idx < len) {
    const ch = trimmedLine[idx];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      idx += 1;
      continue;
    }
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      idx += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      idx += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      idx += 1;
      continue;
    }
    if (ch === "]") {
      if (isArrayTable) {
        if (trimmedLine[idx + 1] === "]") {
          headerBodyEnd = idx;
          idx += 2;
          break;
        }
        return null;
      }
      headerBodyEnd = idx;
      idx += 1;
      break;
    }
    idx += 1;
  }

  if (headerBodyEnd === -1) return null;
  const trailing = trimmedLine.slice(idx).trim();
  if (trailing && !trailing.startsWith("#")) return null;

  const rawBody = trimmedLine.slice(isArrayTable ? 2 : 1, headerBodyEnd).trim();
  if (!rawBody) return null;

  const parts = [];
  let pos = 0;
  while (pos < rawBody.length) {
    while (pos < rawBody.length && /\s/.test(rawBody[pos])) pos += 1;
    if (pos >= rawBody.length) break;

    const ch = rawBody[pos];
    if (ch === '"') {
      let end = pos + 1;
      let esc = false;
      let val = "";
      while (end < rawBody.length) {
        const c = rawBody[end];
        if (esc) {
          val += c;
          esc = false;
        } else if (c === "\\") {
          esc = true;
        } else if (c === '"') {
          break;
        } else {
          val += c;
        }
        end += 1;
      }
      if (end >= rawBody.length) return null;
      parts.push(val);
      pos = end + 1;
    } else if (ch === "'") {
      const end = rawBody.indexOf("'", pos + 1);
      if (end === -1) return null;
      parts.push(rawBody.slice(pos + 1, end));
      pos = end + 1;
    } else {
      let end = pos;
      while (end < rawBody.length && rawBody[end] !== "." && !/\s/.test(rawBody[end])) {
        end += 1;
      }
      const token = rawBody.slice(pos, end);
      if (!token) return null;
      parts.push(token);
      pos = end;
    }

    while (pos < rawBody.length && /\s/.test(rawBody[pos])) pos += 1;
    if (pos < rawBody.length) {
      if (rawBody[pos] !== ".") return null;
      pos += 1;
    }
  }

  return parts.length > 0 ? { parts, isArrayTable } : null;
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

function isTargetServerParts(parts, sectionParts, includeSubtables = true) {
  if (!parts || parts.length < sectionParts.length) return false;
  if (!includeSubtables && parts.length !== sectionParts.length) return false;
  for (let i = 0; i < sectionParts.length; i += 1) {
    if (parts[i] !== sectionParts[i]) return false;
  }
  return true;
}

export function removeTomlSection(
  tomlText,
  sectionName = "mcp_servers.external_swarm",
  { defaultEol = "" } = {},
) {
  const sectionParts = sectionName.split(".");
  const raw = String(tomlText || "");
  const hasBom = raw.startsWith("\uFEFF");
  const body = hasBom ? raw.slice(1) : raw;
  const detectedEol = body.includes("\r\n") ? "\r\n" : body.includes("\n") ? "\n" : "";
  const eol = detectedEol || defaultEol || "";
  const joinEol = eol || "\n";
  const lines = body.split(/\r?\n/);
  const kept = [];
  let lineState = { multilineMode: null, bracketDepth: 0 };
  let inTargetSection = false;
  let removedAny = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (lineState.multilineMode === null && lineState.bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        const header = parseTomlHeader(trimmed);
        if (header) {
          if (isTargetServerParts(header.parts, sectionParts, true)) {
            inTargetSection = true;
            removedAny = true;
            while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
              kept.pop();
            }
            lineState = advanceTomlLineState(line, lineState);
            continue;
          }
          inTargetSection = false;
        }
      }
    }

    if (!inTargetSection) {
      kept.push(line);
    }
    lineState = advanceTomlLineState(line, lineState);
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }

  const joined = kept.length > 0 ? `${kept.join(joinEol)}${joinEol}` : "";
  const text = hasBom && joined ? `\uFEFF${joined}` : joined;
  return { text, removed: removedAny, eol };
}

export function extractTomlSection(tomlText, sectionName = "mcp_servers.external_swarm") {
  const sectionParts = sectionName.split(".");
  const lines = String(tomlText || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const sectionLines = [];
  let lineState = { multilineMode: null, bracketDepth: 0 };
  let inExactSection = false;
  let found = false;

  for (const line of lines) {
    if (lineState.multilineMode === null && lineState.bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        const header = parseTomlHeader(trimmed);
        if (header) {
          if (isTargetServerParts(header.parts, sectionParts, false)) {
            inExactSection = true;
            found = true;
            lineState = advanceTomlLineState(line, lineState);
            continue;
          }
          if (inExactSection) {
            break;
          }
          inExactSection = false;
        }
      }
    }

    if (inExactSection) {
      sectionLines.push(line);
    }
    lineState = advanceTomlLineState(line, lineState);
  }

  return { found, body: sectionLines.join("\n") };
}

function buildCodexSectionToml(command, args, eol = "\n") {
  const lines = [
    "[mcp_servers.external_swarm]",
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((a) => JSON.stringify(a)).join(", ")}]`,
    "enabled = true",
  ];
  return `${lines.join(eol)}${eol}`;
}

function skipTomlHorizWs(text, idx) {
  while (idx < text.length && (text[idx] === " " || text[idx] === "\t")) {
    idx += 1;
  }
  return idx;
}

function skipTomlWsAndComments(text, idx) {
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      idx += 1;
      continue;
    }
    if (ch === "#") {
      while (idx < text.length && text[idx] !== "\n") {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return idx;
}

function decodeTomlEscape(text, idx) {
  if (idx >= text.length) return null;
  const esc = text[idx];
  switch (esc) {
    case "b":
      return { ch: "\b", nextIdx: idx + 1 };
    case "t":
      return { ch: "\t", nextIdx: idx + 1 };
    case "n":
      return { ch: "\n", nextIdx: idx + 1 };
    case "f":
      return { ch: "\f", nextIdx: idx + 1 };
    case "r":
      return { ch: "\r", nextIdx: idx + 1 };
    case '"':
      return { ch: '"', nextIdx: idx + 1 };
    case "\\":
      return { ch: "\\", nextIdx: idx + 1 };
    case "u": {
      const hex = text.slice(idx + 1, idx + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      return { ch: String.fromCodePoint(parseInt(hex, 16)), nextIdx: idx + 5 };
    }
    case "U": {
      const hex = text.slice(idx + 1, idx + 9);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      return { ch: String.fromCodePoint(cp), nextIdx: idx + 9 };
    }
    default:
      return null;
  }
}

function parseTomlStringValue(text, startIdx) {
  if (text.startsWith('"""', startIdx)) {
    let idx = startIdx + 3;
    if (text.startsWith("\r\n", idx)) idx += 2;
    else if (text[idx] === "\n") idx += 1;
    let out = "";
    while (idx < text.length) {
      if (text.startsWith('"""', idx)) {
        let quotes = 0;
        while (idx + quotes < text.length && text[idx + quotes] === '"' && quotes < 5) {
          quotes += 1;
        }
        if (quotes >= 3) {
          out += '"'.repeat(quotes - 3);
          return { kind: "string", value: out, nextIdx: idx + quotes };
        }
      }
      const ch = text[idx];
      if (ch === "\\") {
        let look = idx + 1;
        while (look < text.length && (text[look] === " " || text[look] === "\t")) {
          look += 1;
        }
        if (text[look] === "\n" || text.startsWith("\r\n", look)) {
          while (
            look < text.length &&
            (text[look] === " " || text[look] === "\t" || text[look] === "\n" || text[look] === "\r")
          ) {
            look += 1;
          }
          idx = look;
          continue;
        }
        const dec = decodeTomlEscape(text, idx + 1);
        if (!dec) return null;
        out += dec.ch;
        idx = dec.nextIdx;
        continue;
      }
      out += ch;
      idx += 1;
    }
    return null;
  }

  if (text[startIdx] === '"') {
    let idx = startIdx + 1;
    let out = "";
    while (idx < text.length) {
      const ch = text[idx];
      if (ch === "\n" || ch === "\r") return null;
      if (ch === '"') return { kind: "string", value: out, nextIdx: idx + 1 };
      if (ch === "\\") {
        const dec = decodeTomlEscape(text, idx + 1);
        if (!dec) return null;
        out += dec.ch;
        idx = dec.nextIdx;
        continue;
      }
      out += ch;
      idx += 1;
    }
    return null;
  }

  if (text.startsWith("'''", startIdx)) {
    let idx = startIdx + 3;
    if (text.startsWith("\r\n", idx)) idx += 2;
    else if (text[idx] === "\n") idx += 1;
    let out = "";
    while (idx < text.length) {
      if (text.startsWith("'''", idx)) {
        let quotes = 0;
        while (idx + quotes < text.length && text[idx + quotes] === "'" && quotes < 5) {
          quotes += 1;
        }
        if (quotes >= 3) {
          out += "'".repeat(quotes - 3);
          return { kind: "string", value: out, nextIdx: idx + quotes };
        }
      }
      out += text[idx];
      idx += 1;
    }
    return null;
  }

  if (text[startIdx] === "'") {
    let idx = startIdx + 1;
    while (idx < text.length) {
      const ch = text[idx];
      if (ch === "\n" || ch === "\r") return null;
      if (ch === "'") {
        return { kind: "string", value: text.slice(startIdx + 1, idx), nextIdx: idx + 1 };
      }
      idx += 1;
    }
    return null;
  }

  return null;
}

function parseTomlArrayValue(text, startIdx) {
  if (text[startIdx] !== "[") return null;
  let idx = startIdx + 1;
  const items = [];
  while (true) {
    idx = skipTomlWsAndComments(text, idx);
    if (idx >= text.length) return null;
    if (text[idx] === "]") {
      return { kind: "array", value: items, nextIdx: idx + 1 };
    }
    const elem = parseTomlValue(text, idx);
    if (!elem) return null;
    items.push({ kind: elem.kind, value: elem.value });
    idx = skipTomlWsAndComments(text, elem.nextIdx);
    if (idx >= text.length) return null;
    if (text[idx] === ",") {
      idx += 1;
      continue;
    }
    if (text[idx] === "]") {
      return { kind: "array", value: items, nextIdx: idx + 1 };
    }
    return null;
  }
}

function parseTomlInlineTableValue(text, startIdx) {
  if (text[startIdx] !== "{") return null;
  let idx = startIdx + 1;
  const obj = {};
  while (true) {
    idx = skipTomlHorizWs(text, idx);
    if (idx >= text.length) return null;
    if (text[idx] === "}") {
      return { kind: "table", value: obj, nextIdx: idx + 1 };
    }
    const keyRes = parseTomlKey(text, idx);
    if (!keyRes) return null;
    idx = skipTomlHorizWs(text, keyRes.nextIdx);
    if (text[idx] !== "=") return null;
    idx = skipTomlHorizWs(text, idx + 1);
    const valRes = parseTomlValue(text, idx);
    if (!valRes) return null;
    obj[keyRes.key] = valRes.value;
    idx = skipTomlHorizWs(text, valRes.nextIdx);
    if (text[idx] === ",") {
      idx += 1;
      continue;
    }
    if (text[idx] === "}") {
      return { kind: "table", value: obj, nextIdx: idx + 1 };
    }
    return null;
  }
}

function parseTomlValue(text, startIdx) {
  if (startIdx >= text.length) return null;
  const ch = text[startIdx];
  if (ch === '"' || ch === "'") {
    return parseTomlStringValue(text, startIdx);
  }
  if (ch === "[") {
    return parseTomlArrayValue(text, startIdx);
  }
  if (ch === "{") {
    return parseTomlInlineTableValue(text, startIdx);
  }
  let idx = startIdx;
  while (
    idx < text.length &&
    text[idx] !== "\n" &&
    text[idx] !== "\r" &&
    text[idx] !== "#" &&
    text[idx] !== "," &&
    text[idx] !== "]" &&
    text[idx] !== "}"
  ) {
    idx += 1;
  }
  const raw = text.slice(startIdx, idx).trim();
  if (!raw) return null;
  return { kind: "scalar", value: raw, nextIdx: idx };
}

function parseTomlKey(text, startIdx) {
  const parts = [];
  let idx = startIdx;
  while (idx < text.length) {
    idx = skipTomlHorizWs(text, idx);
    if (idx >= text.length) return null;
    const ch = text[idx];
    if (ch === '"' || ch === "'") {
      if (text.startsWith('"""', idx) || text.startsWith("'''", idx)) return null;
      const str = parseTomlStringValue(text, idx);
      if (!str) return null;
      parts.push(str.value);
      idx = str.nextIdx;
    } else {
      let end = idx;
      while (end < text.length && /[A-Za-z0-9_-]/.test(text[end])) {
        end += 1;
      }
      if (end === idx) return null;
      parts.push(text.slice(idx, end));
      idx = end;
    }
    idx = skipTomlHorizWs(text, idx);
    if (text[idx] === ".") {
      idx += 1;
      continue;
    }
    break;
  }
  return parts.length > 0 ? { key: parts.join("."), nextIdx: idx } : null;
}

export function parseCodexSectionVerify(sectionBody) {
  const text = String(sectionBody || "");
  let idx = 0;
  let command = null;
  let args = null;

  while (idx < text.length) {
    idx = skipTomlWsAndComments(text, idx);
    if (idx >= text.length) break;

    const keyRes = parseTomlKey(text, idx);
    if (!keyRes) {
      while (idx < text.length && text[idx] !== "\n") idx += 1;
      continue;
    }
    idx = skipTomlHorizWs(text, keyRes.nextIdx);
    if (text[idx] !== "=") {
      while (idx < text.length && text[idx] !== "\n") idx += 1;
      continue;
    }
    idx = skipTomlHorizWs(text, idx + 1);
    const valRes = parseTomlValue(text, idx);
    if (!valRes) {
      if (keyRes.key === "command" || keyRes.key === "args") {
        return null;
      }
      while (idx < text.length && text[idx] !== "\n") idx += 1;
      continue;
    }
    idx = skipTomlHorizWs(text, valRes.nextIdx);
    if (idx < text.length && text[idx] === "#") {
      while (idx < text.length && text[idx] !== "\n") idx += 1;
    }
    if (idx < text.length && text[idx] !== "\n" && text[idx] !== "\r") {
      if (keyRes.key === "command" || keyRes.key === "args") {
        return null;
      }
      while (idx < text.length && text[idx] !== "\n") idx += 1;
      continue;
    }

    if (keyRes.key === "command") {
      if (valRes.kind !== "string") return null;
      command = valRes.value;
    } else if (keyRes.key === "args") {
      if (valRes.kind !== "array" || !valRes.value.every((item) => item.kind === "string")) {
        return null;
      }
      args = valRes.value.map((item) => item.value);
    }
  }

  if (!command || !args) return null;
  return { command, args };
}

export function runSetup(options = {}, context = {}) {
  const env = context.env || process.env;
  const platform = context.platform || process.platform;
  const homeDir = context.homeDir || os.homedir();
  const sourcePluginDir = context.sourcePluginDir || getPluginRoot();
  const hostPaths = getHostConfigPaths(env, platform, homeDir);

  const installedPluginDir = options.skipAntigravity
    ? sourcePluginDir
    : path.join(hostPaths.antigravityPluginsDir, "external-swarm");
  const mcpServerPath = path.join(installedPluginDir, "lib", "mcp-server.mjs");

  const steps = [];
  const verification = {};

  if (options.verify) {
    let allPassed = true;

    if (!options.skipAntigravity) {
      const issues = [];
      const requiredFiles = [
        "plugin.json",
        "hooks.json",
        "hooks/swarm-hook.mjs",
        "rules/AGENTS.md",
        "lib/mcp-server.mjs",
        "scripts/delegate.mjs",
        "sidecars/board/sidecar.json",
      ];
      for (const rel of requiredFiles) {
        const p = path.join(installedPluginDir, rel);
        if (!fs.existsSync(p)) {
          issues.push(`Missing plugin file: ${p}`);
        }
      }
      const hooksJsonPath = path.join(installedPluginDir, "hooks.json");
      if (fs.existsSync(hooksJsonPath)) {
        try {
          readJsonStrict(hooksJsonPath);
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (!fs.existsSync(hostPaths.antigravityConfig)) {
        issues.push(`Missing Antigravity config: ${hostPaths.antigravityConfig}`);
      } else {
        try {
          const { data } = readJsonStrict(hostPaths.antigravityConfig);
          const pluginEntry = data.plugins?.["external-swarm"];
          if (!isPlainObject(pluginEntry) || pluginEntry.enabled === false) {
            issues.push("plugins['external-swarm'] is missing or disabled in config.json");
          }
          if (!isPlainObject(data.sidecars?.["external-swarm/board"])) {
            issues.push("sidecars['external-swarm/board'] is missing in config.json");
          }
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.antigravity = {
        ok,
        pluginDir: installedPluginDir,
        configPath: hostPaths.antigravityConfig,
        issues,
      };
    }

    if (!options.skipSkills) {
      const issues = [];
      for (const skillName of SKILL_NAMES) {
        const skillDoc = path.join(hostPaths.antigravitySkillsDir, skillName, "SKILL.md");
        if (!fs.existsSync(skillDoc)) {
          issues.push(`Missing skill doc: ${skillDoc}`);
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.skills = {
        ok,
        skillsDir: hostPaths.antigravitySkillsDir,
        issues,
      };
    }

    if (!options.skipClaude) {
      const issues = [];
      if (!fs.existsSync(hostPaths.claudeConfig)) {
        issues.push(`Missing Claude config: ${hostPaths.claudeConfig}`);
      } else {
        try {
          const { data } = readJsonStrict(hostPaths.claudeConfig);
          const entry = data.mcpServers?.external_swarm;
          if (!isPlainObject(entry) || !entry.command) {
            issues.push("mcpServers.external_swarm is missing or invalid in .claude.json");
          } else if (!Array.isArray(entry.args) || !entry.args[0] || !fs.existsSync(entry.args[0])) {
            issues.push(`Claude MCP script does not exist on disk: ${entry.args?.[0] || "(none)"}`);
          }
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.claude = {
        ok,
        configPath: hostPaths.claudeConfig,
        issues,
      };
    }

    if (!options.skipCodex) {
      const issues = [];
      if (!fs.existsSync(hostPaths.codexConfig)) {
        issues.push(`Missing Codex config: ${hostPaths.codexConfig}`);
      } else {
        const raw = fs.readFileSync(hostPaths.codexConfig, "utf8");
        const extracted = extractTomlSection(raw, "mcp_servers.external_swarm");
        if (!extracted.found) {
          issues.push("Missing [mcp_servers.external_swarm] section in Codex config.toml");
        } else {
          const parsed = parseCodexSectionVerify(extracted.body);
          if (!parsed || !parsed.command) {
            issues.push("Unable to parse command/args in [mcp_servers.external_swarm]");
          } else if (!Array.isArray(parsed.args) || !parsed.args[0] || !fs.existsSync(parsed.args[0])) {
            issues.push(`Codex MCP script does not exist on disk: ${parsed.args?.[0] || "(none)"}`);
          }
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.codex = {
        ok,
        configPath: hostPaths.codexConfig,
        issues,
      };
    }

    const claudeBin = findClaudeBin(env, platform, homeDir);
    const codexBin = findCodexBin(env, platform, homeDir);

    return {
      ok: allPassed,
      mode: "verify",
      dryRun: true,
      paths: { sourcePluginDir, installedPluginDir, ...hostPaths },
      verification,
      binaries: {
        claude: claudeBin || null,
        codex: codexBin || null,
      },
    };
  }

  // Validate existing JSON configs upfront so corrupt files fail without partial mutations.
  const agyState = !options.skipAntigravity
    ? readJsonStrict(hostPaths.antigravityConfig)
    : null;
  const claudeState = !options.skipClaude
    ? readJsonStrict(hostPaths.claudeConfig)
    : null;

  if (options.uninstall) {
    if (!options.skipAntigravity) {
      const sameDir = isInPlaceDir(sourcePluginDir, installedPluginDir, platform);
      const exists = Boolean(lstatSafe(installedPluginDir));
      if (exists && !sameDir) {
        if (!options.dryRun) {
          removeTargetPath(installedPluginDir);
        }
        steps.push({
          target: "antigravity-plugin",
          action: "remove",
          path: installedPluginDir,
          dryRun: options.dryRun,
        });
      } else {
        steps.push({
          target: "antigravity-plugin",
          action: sameDir ? "skip-self" : "noop",
          path: installedPluginDir,
          dryRun: options.dryRun,
        });
      }

      if (agyState.exists) {
        const nextAgy = { ...agyState.data };
        let changed = false;
        if (isPlainObject(nextAgy.plugins) && "external-swarm" in nextAgy.plugins) {
          nextAgy.plugins = { ...nextAgy.plugins };
          delete nextAgy.plugins["external-swarm"];
          changed = true;
        }
        if (isPlainObject(nextAgy.sidecars) && "external-swarm/board" in nextAgy.sidecars) {
          nextAgy.sidecars = { ...nextAgy.sidecars };
          delete nextAgy.sidecars["external-swarm/board"];
          changed = true;
        }
        if (changed && !options.dryRun) {
          writeJsonAtomic(hostPaths.antigravityConfig, nextAgy);
        }
        steps.push({
          target: "antigravity-config",
          action: changed ? "update" : "noop",
          path: hostPaths.antigravityConfig,
          dryRun: options.dryRun,
        });
      }
    }

    if (!options.skipSkills) {
      for (const skillName of SKILL_NAMES) {
        const srcSkill = path.join(sourcePluginDir, "skills", skillName);
        const dstSkill = path.join(hostPaths.antigravitySkillsDir, skillName);
        const sameDir = isInPlaceDir(srcSkill, dstSkill, platform);
        const exists = Boolean(lstatSafe(dstSkill));
        if (exists && !sameDir) {
          if (!options.dryRun) {
            removeTargetPath(dstSkill);
          }
          steps.push({
            target: `skill:${skillName}`,
            action: "remove",
            path: dstSkill,
            dryRun: options.dryRun,
          });
        } else {
          steps.push({
            target: `skill:${skillName}`,
            action: sameDir ? "skip-self" : "noop",
            path: dstSkill,
            dryRun: options.dryRun,
          });
        }
      }
    }

    if (!options.skipClaude && claudeState.exists) {
      const nextClaude = { ...claudeState.data };
      let changed = false;
      if (isPlainObject(nextClaude.mcpServers) && "external_swarm" in nextClaude.mcpServers) {
        nextClaude.mcpServers = { ...nextClaude.mcpServers };
        delete nextClaude.mcpServers.external_swarm;
        changed = true;
      }
      if (changed && !options.dryRun) {
        writeJsonAtomic(hostPaths.claudeConfig, nextClaude);
      }
      steps.push({
        target: "claude-mcp",
        action: changed ? "update" : "noop",
        path: hostPaths.claudeConfig,
        dryRun: options.dryRun,
      });
    }

    if (!options.skipCodex && fs.existsSync(hostPaths.codexConfig)) {
      const rawToml = fs.readFileSync(hostPaths.codexConfig, "utf8");
      const defaultEol = platform === "win32" ? "\r\n" : "\n";
      const stripped = removeTomlSection(rawToml, "mcp_servers.external_swarm", { defaultEol });
      if (stripped.removed && !options.dryRun) {
        writeTextAtomic(hostPaths.codexConfig, stripped.text);
      }
      steps.push({
        target: "codex-mcp",
        action: stripped.removed ? "update" : "noop",
        path: hostPaths.codexConfig,
        dryRun: options.dryRun,
      });
    }

    return {
      ok: true,
      mode: "uninstall",
      dryRun: options.dryRun,
      paths: { sourcePluginDir, installedPluginDir, ...hostPaths },
      steps,
    };
  }

  // Install / update mode
  if (!options.skipAntigravity) {
    const sameDir = isInPlaceDir(sourcePluginDir, installedPluginDir, platform);
    if (!sameDir) {
      if (!options.dryRun) {
        const existingStat = lstatSafe(installedPluginDir);
        if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
          removeTargetPath(installedPluginDir);
        }
        if (options.link) {
          if (existingStat && !existingStat.isSymbolicLink() && existingStat.isDirectory()) {
            removeTargetPath(installedPluginDir);
          }
          createDirLink(sourcePluginDir, installedPluginDir, platform);
        } else {
          fs.mkdirSync(installedPluginDir, { recursive: true });
          for (const dirName of RUNTIME_DIRS) {
            const srcSub = path.join(sourcePluginDir, dirName);
            const dstSub = path.join(installedPluginDir, dirName);
            if (!fs.existsSync(srcSub)) continue;
            removeTargetPath(dstSub);
            copyFilteredDir(srcSub, dstSub);
          }
          for (const fileName of RUNTIME_FILES) {
            const srcFile = path.join(sourcePluginDir, fileName);
            const dstFile = path.join(installedPluginDir, fileName);
            if (fs.existsSync(srcFile)) {
              fs.copyFileSync(srcFile, dstFile);
            }
          }
        }
      }
      steps.push({
        target: "antigravity-plugin",
        action: options.link ? "link" : "copy",
        path: installedPluginDir,
        dryRun: options.dryRun,
      });
    } else {
      steps.push({
        target: "antigravity-plugin",
        action: "in-place",
        path: installedPluginDir,
        dryRun: options.dryRun,
      });
    }

    const nextAgy = { ...agyState.data };
    nextAgy.plugins = isPlainObject(nextAgy.plugins) ? { ...nextAgy.plugins } : {};
    const existingPlugin = isPlainObject(nextAgy.plugins["external-swarm"])
      ? nextAgy.plugins["external-swarm"]
      : {};
    nextAgy.plugins["external-swarm"] = { ...existingPlugin, enabled: true };

    nextAgy.sidecars = isPlainObject(nextAgy.sidecars) ? { ...nextAgy.sidecars } : {};
    const existingSidecar = isPlainObject(nextAgy.sidecars["external-swarm/board"])
      ? nextAgy.sidecars["external-swarm/board"]
      : {};
    nextAgy.sidecars["external-swarm/board"] = {
      ...existingSidecar,
      schemaVersion: existingSidecar.schemaVersion ?? 1,
    };

    if (!options.dryRun) {
      writeJsonAtomic(hostPaths.antigravityConfig, nextAgy);
    }
    steps.push({
      target: "antigravity-config",
      action: agyState.exists ? "merge" : "create",
      path: hostPaths.antigravityConfig,
      dryRun: options.dryRun,
    });
  }

  if (!options.skipSkills) {
    for (const skillName of SKILL_NAMES) {
      const srcSkill = path.join(sourcePluginDir, "skills", skillName);
      const dstSkill = path.join(hostPaths.antigravitySkillsDir, skillName);
      if (!fs.existsSync(srcSkill)) continue;
      if (isInPlaceDir(srcSkill, dstSkill, platform)) {
        steps.push({
          target: `skill:${skillName}`,
          action: "in-place",
          path: dstSkill,
          dryRun: options.dryRun,
        });
        continue;
      }
      if (!options.dryRun) {
        removeTargetPath(dstSkill);
        if (options.link) {
          createDirLink(srcSkill, dstSkill, platform);
        } else {
          copyFilteredDir(srcSkill, dstSkill);
        }
      }
      steps.push({
        target: `skill:${skillName}`,
        action: options.link ? "link" : "copy",
        path: dstSkill,
        dryRun: options.dryRun,
      });
    }
  }

  if (!options.skipClaude) {
    const nextClaude = { ...claudeState.data };
    nextClaude.mcpServers = isPlainObject(nextClaude.mcpServers)
      ? { ...nextClaude.mcpServers }
      : {};
    nextClaude.mcpServers.external_swarm = {
      type: "stdio",
      command: process.execPath,
      args: [mcpServerPath],
      env: {},
    };
    if (!options.dryRun) {
      writeJsonAtomic(hostPaths.claudeConfig, nextClaude);
    }
    steps.push({
      target: "claude-mcp",
      action: claudeState.exists ? "merge" : "create",
      path: hostPaths.claudeConfig,
      dryRun: options.dryRun,
    });
  }

  if (!options.skipCodex) {
    const exists = fs.existsSync(hostPaths.codexConfig);
    const rawToml = exists ? fs.readFileSync(hostPaths.codexConfig, "utf8") : "";
    const defaultEol = platform === "win32" ? "\r\n" : "\n";
    const stripped = removeTomlSection(rawToml, "mcp_servers.external_swarm", { defaultEol });
    const eol = stripped.eol || defaultEol;
    const prefix = stripped.text ? `${stripped.text}${eol}` : "";
    const nextToml = `${prefix}${buildCodexSectionToml(process.execPath, [mcpServerPath], eol)}`;
    if (!options.dryRun) {
      writeTextAtomic(hostPaths.codexConfig, nextToml);
    }
    steps.push({
      target: "codex-mcp",
      action: exists ? "merge" : "create",
      path: hostPaths.codexConfig,
      dryRun: options.dryRun,
    });
  }

  let installOk = true;
  const requestedAgents = [];
  if (options.installClis || options.installClaude) requestedAgents.push("claude");
  if (options.installClis || options.installCodex) requestedAgents.push("codex");

  const execInstall =
    typeof context.execInstall === "function"
      ? context.execInstall
      : (plan) => defaultExecInstall(plan, env);

  for (const agent of requestedAgents) {
    const existing =
      agent === "claude"
        ? findClaudeBin(env, platform, homeDir)
        : findCodexBin(env, platform, homeDir);
    if (existing) {
      steps.push({
        target: `cli:${agent}`,
        action: "already-installed",
        path: existing.bin,
        source: existing.source,
        dryRun: options.dryRun,
      });
      continue;
    }

    const plan = getCliInstallPlan(agent, platform);
    if (options.dryRun) {
      steps.push({
        target: `cli:${agent}`,
        action: "install",
        command: plan.displayCommand,
        altCommand: plan.altCommand || undefined,
        authHint: plan.authHint,
        dryRun: true,
      });
      continue;
    }

    const res = execInstall(plan, { env, platform, homeDir });
    const detected =
      agent === "claude"
        ? findClaudeBin(env, platform, homeDir)
        : findCodexBin(env, platform, homeDir);
    if (!res?.ok) {
      installOk = false;
    }
    steps.push({
      target: `cli:${agent}`,
      action: res?.ok ? "installed" : "install-failed",
      command: plan.displayCommand,
      altCommand: plan.altCommand || undefined,
      path: detected?.bin || null,
      ok: Boolean(res?.ok),
      error: res?.ok ? undefined : res?.error || "Installation failed",
      authHint: plan.authHint,
      dryRun: false,
    });
  }

  const claudeBin = findClaudeBin(env, platform, homeDir);
  const codexBin = findCodexBin(env, platform, homeDir);

  return {
    ok: installOk,
    mode: "install",
    dryRun: options.dryRun,
    paths: { sourcePluginDir, installedPluginDir, ...hostPaths },
    steps,
    binaries: {
      claude: claudeBin || null,
      codex: codexBin || null,
    },
  };
}

function formatHumanSummary(report) {
  const lines = [];
  const dryTag = report.dryRun && report.mode !== "verify" ? " (dry-run)" : "";
  lines.push(`[external-swarm setup] mode=${report.mode}${dryTag} ok=${report.ok}`);

  if (report.mode === "verify") {
    for (const [name, info] of Object.entries(report.verification || {})) {
      lines.push(`- ${name}: ${info.ok ? "OK" : "FAIL"}`);
      for (const issue of info.issues || []) {
        lines.push(`    * ${issue}`);
      }
    }
  } else {
    for (const step of report.steps || []) {
      const detail = step.path || step.command || "";
      lines.push(`- ${step.target}: ${step.action}${detail ? ` -> ${detail}` : ""}`);
      if (step.error) {
        lines.push(`    * error: ${step.error}`);
      }
      if (step.action === "installed" && step.authHint) {
        lines.push(`    * next: ${step.authHint}`);
      }
    }
  }

  if (report.binaries) {
    lines.push(
      `- claude binary: ${report.binaries.claude ? `${report.binaries.claude.bin} (${report.binaries.claude.source})` : "not found (run with --install-clis or --install-claude to auto-install)"}`,
    );
    lines.push(
      `- codex binary: ${report.binaries.codex ? `${report.binaries.codex.bin} (${report.binaries.codex.source})` : "not found (run with --install-clis or --install-codex to auto-install)"}`,
    );
  }

  return lines.join("\n");
}

function main() {
  let opts;
  try {
    opts = parseSetupArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`setup.mjs error: ${err instanceof Error ? err.message : String(err)}`);
    printSetupUsage(process.stderr);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printSetupUsage(process.stdout);
    process.exitCode = 0;
    return;
  }

  let report;
  try {
    report = runSetup(opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`setup.mjs error: ${message}`);
    }
    process.exitCode = 1;
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanSummary(report));
  }
  process.exitCode = report.ok ? 0 : 1;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  realpathSafe(process.argv[1]) === realpathSafe(fileURLToPath(import.meta.url));

if (isMainModule) {
  main();
}
