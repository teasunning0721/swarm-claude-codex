import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { buildSanitizedProbeEnv, findProviderBin, getHostConfigPaths, getPluginRoot, getProviderConfigPaths,
  needsShellForBin, quoteCmdBin, realpathNativeSafe, resolveHomeDir } from "./paths.mjs";
import { normalizeAgentId } from "./providers.mjs";

export const MAX_HOST_CONFIG_BYTES = 2 * 1024 * 1024;
const CODEX_SECTION = "mcp_servers.external_swarm";
const DSH_ENTRY = "mcp-external-swarm";
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const eolFor = (text) => text.includes("\r\n") ? "\r\n" : "\n";
const syntax = (format) => new SyntaxError(`Invalid or unsupported ${format} host config.`);


const GROK_FLAVOR_CACHE = new Map();
const isGrokFlavor = (value) => value === "grok-build" || value === "grok-cli";

function grokFlavorOverride(env) {
  const flavor = String(env?.EXTERNAL_SWARM_GROK_FLAVOR ?? "").trim().toLowerCase();
  return isGrokFlavor(flavor) ? flavor : null;
}

function grokFlavorIdentity(binPath, platform) {
  if (!binPath) return null;
  try {
    const bin = realpathNativeSafe(binPath);
    const stat = fs.statSync(bin);
    if (!stat.isFile()) return null;
    const key = JSON.stringify([platform === "win32" ? bin.toLowerCase() : bin, stat.mtimeMs, stat.size]);
    return { bin, key };
  } catch { return null; }
}

export function getCachedGrokFlavor(binPath, { env = process.env, platform = process.platform } = {}) {
  return grokFlavorOverride(env) ?? GROK_FLAVOR_CACHE.get(grokFlavorIdentity(binPath, platform)?.key) ?? null;
}

export function detectGrokFlavor(binPath, {
  env = process.env, platform = process.platform, runtime, timeoutMs = 3000,
} = {}) {
  const override = grokFlavorOverride(env);
  if (override) return override;
  const identity = grokFlavorIdentity(binPath, platform);
  if (!identity) return "grok-build";
  const { bin, key } = identity;
  if (GROK_FLAVOR_CACHE.has(key)) return GROK_FLAVOR_CACHE.get(key);
  let tempDir;
  let flavor = "grok-build";
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-swarm-grok-probe-"));
    const home = realpathNativeSafe(tempDir);
    const probeEnv = {
      ...buildSanitizedProbeEnv(env),
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, GROK_HOME: home,
      GROK_DISABLE_AUTOUPDATER: "1", GROK_CLAUDE_MCPS_ENABLED: "0", GROK_CURSOR_MCPS_ENABLED: "0",
    };
    const opts = {
      cwd: home, env: probeEnv, encoding: "utf8", timeout: timeoutMs, shell: false,
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
    };
    let result;
    if (runtime === "node" || /\.(?:js|mjs)$/i.test(bin)) {
      result = spawnSync(process.execPath, [bin, "--help"], opts);
    } else if (needsShellForBin(bin, process.platform)) {
      result = spawnSync(probeEnv.ComSpec || process.env.ComSpec || "cmd.exe",
        ["/d", "/s", "/v:off", "/c", '"%EXTERNAL_SWARM_FLAVOR_PROBE_BIN% --help"'],
        { ...opts, env: { ...probeEnv, EXTERNAL_SWARM_FLAVOR_PROBE_BIN: quoteCmdBin(bin) }, windowsVerbatimArguments: true });
    } else {
      result = spawnSync(bin, ["--help"], opts);
    }
    const help = [result.stdout, result.stderr].filter(Boolean).join("\n");
    if (!/--output-format\b|\bGrok Build\b/i.test(help) && /\bOpenTUI\b|--format\s+<format>|\btelegram-bridge\b/i.test(help)) {
      flavor = "grok-cli";
    }
  } catch {
    // A failed help probe leaves the official CLI as the safe default.
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 });
  }
  if (GROK_FLAVOR_CACHE.size >= 128) GROK_FLAVOR_CACHE.delete(GROK_FLAVOR_CACHE.keys().next().value);
  GROK_FLAVOR_CACHE.set(key, flavor);
  return flavor;
}

function lstatOrNull(file) {
  try { return fs.lstatSync(file); } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function regularFileExists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function readConfig(file) {
  const st = lstatOrNull(file);
  if (!st) return { bytes: null, text: "", stat: null };
  if (!st.isFile()) throw new Error("Host config must be a regular file, not a symlink.");
  if (st.size > MAX_HOST_CONFIG_BYTES) throw new Error("Host config exceeds 2 MB.");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev) {
      throw new Error("Host config changed while being opened.");
    }
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const count = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== st.size || fs.fstatSync(fd).mtimeMs !== st.mtimeMs) throw new Error("Host config changed while being read.");
    const bytes = buf.subarray(0, offset);
    return { bytes, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), stat: st };
  } finally {
    fs.closeSync(fd);
  }
}

function assertUnchanged(file, snapshot) {
  const current = lstatOrNull(file);
  if (snapshot.stat === null ? current !== null
    : !current?.isFile() || ["ino", "dev", "size", "mtimeMs", "ctimeMs"].some((key) => current[key] !== snapshot.stat[key])) {
    throw new Error("Host config changed during synchronization.");
  }
}

function atomicReplace(file, text, snapshot) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  assertUnchanged(file, snapshot);
  const backupPath = `${file}.bak`;
  const backup = lstatOrNull(backupPath);
  if (backup && !backup.isFile()) throw new Error("Host config backup must be a regular file, not a symlink.");
  if (snapshot.bytes && !backup) {
    fs.writeFileSync(backupPath, snapshot.bytes, { flag: "wx", mode: 0o600 });
  }
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      if (snapshot.stat && process.platform !== "win32") {
        // Creation mode is filtered by umask; retain the existing config's mode.
        fs.fchmodSync(fd, snapshot.stat.mode & 0o777);
      }
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt += 1) {
      assertUnchanged(file, snapshot);
      try {
        fs.renameSync(temp, file);
        break;
      } catch (err) {
        if (process.platform !== "win32" || !RETRYABLE_RENAME_CODES.has(err.code) || attempt >= 5) throw err;
        Atomics.wait(waitBuffer, 0, 0, 10 * (attempt + 1));
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return snapshot.bytes ? backupPath : undefined;
}

export function resolveInstalledMcpServerPath({
  env = process.env, platform = process.platform, homeDir = resolveHomeDir(env, platform), pluginRoot = "",
} = {}) {
  const { antigravityPluginsDir } = getHostConfigPaths(env, platform, homeDir);
  const base = pluginRoot || antigravityPluginsDir;
  const impl = /^[A-Za-z]:[\\/]|^\\\\/.test(base) ? path.win32 : base.startsWith("/") ? path.posix : path;
  const installed = impl.join(pluginRoot || impl.join(antigravityPluginsDir, "external-swarm"), "lib", "mcp-server.mjs");
  return pluginRoot || regularFileExists(installed) ? installed : path.join(getPluginRoot(), "lib", "mcp-server.mjs");
}

// TOML is scanned as statements, not lines: table-like text inside arrays or
// multiline strings must never be mistaken for a writable section.
function parseToml(source) {
  const text = source.replace(/^\uFEFF/, "");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text)) throw syntax("TOML");
  const entries = [];
  let i = 0;
  const fail = () => { throw syntax("TOML"); };
  const horizontal = () => { while (text[i] === " " || text[i] === "\t") i += 1; };
  const comment = () => {
    if (text[i] === "#") i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
  };
  const gap = () => {
    while (i < text.length) {
      const before = i;
      horizontal();
      comment();
      if (text[i] === "\r") i += 1;
      if (text[i] === "\n") i += 1;
      if (i === before) break;
    }
  };
  function string(multilineAllowed) {
    const quote = text[i];
    const multiline = multilineAllowed && text.startsWith(quote.repeat(3), i);
    i += multiline ? 3 : 1;
    if (multiline && text[i] === "\r") i += 1;
    if (multiline && text[i] === "\n") i += 1;
    let value = "";
    while (i < text.length) {
      const ch = text[i++];
      if (ch === quote && !multiline) return value;
      if (ch === quote && text.startsWith(quote.repeat(2), i)) {
        i += 2;
        for (let extra = 0; extra < 2 && text[i] === quote; extra += 1) {
          value += quote;
          i += 1;
        }
        return value;
      }
      if (!multiline && (ch === "\r" || ch === "\n")) fail();
      if (quote === '"' && ch === "\\") {
        const tail = text.slice(i, i + 10);
        if (multiline && (/^[ \t\r\n]/.test(tail))) {
          horizontal();
          if (text[i] === "\r") i += 1;
          if (text[i++] !== "\n") fail();
          while (i < text.length && /[ \t\r\n]/.test(text[i])) i += 1;
          continue;
        }
        const escaped = tail.match(/^(?:[btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/)?.[0];
        if (!escaped) fail();
        i += escaped.length;
        if (escaped.startsWith("U") || escaped.startsWith("u")) {
          const cp = Number.parseInt(escaped.slice(1), 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail();
          value += String.fromCodePoint(cp);
        } else {
          value += JSON.parse(`"\\${escaped}"`);
        }
      } else {
        value += ch;
      }
    }
    fail();
  }
  const bareKey = /[A-Za-z0-9_-]+/y;
  function key() {
    const parts = [];
    do {
      horizontal();
      if (text[i] === '"' || text[i] === "'") {
        parts.push(string(false));
      } else {
        bareKey.lastIndex = i;
        const m = bareKey.exec(text);
        if (!m) fail();
        parts.push(m[0]);
        i = bareKey.lastIndex;
      }
      horizontal();
      if (text[i] !== ".") return parts;
      i += 1;
    } while (true);
  }
  function assignment(depth) {
    const parts = key();
    if (text[i++] !== "=") fail();
    horizontal();
    return { parts, value: value(depth) };
  }
  const newScope = (kind) => ({ kind, children: new Map() });
  function defineValue(scope, parts) {
    for (const part of parts.slice(0, -1)) {
      if (!scope.children.has(part)) scope.children.set(part, newScope("dotted"));
      scope = scope.children.get(part);
      if (scope.kind !== "dotted") fail();
    }
    const name = parts.at(-1);
    if (scope.children.has(name)) fail();
    scope.children.set(name, { kind: "value" });
  }
  function defineTable(root, parts, isArray) {
    let scope = root;
    for (const part of parts.slice(0, -1)) {
      if (!scope.children.has(part)) scope.children.set(part, newScope("implicit"));
      const next = scope.children.get(part);
      if (next.kind === "value") fail();
      scope = next.kind === "array" ? next.item : next;
    }
    const name = parts.at(-1);
    const existing = scope.children.get(name);
    if (isArray) {
      if (existing && existing.kind !== "array") fail();
      const item = newScope("table");
      scope.children.set(name, { kind: "array", item });
      return item;
    }
    if (existing && existing.kind !== "implicit") fail();
    const table = existing ?? newScope("table");
    table.kind = "table";
    scope.children.set(name, table);
    return table;
  }
  function value(depth) {
    if (depth > 64) fail();
    const ch = text[i];
    if (ch === '"' || ch === "'") return string(true);
    if (ch === "[" || ch === "{") {
      const array = ch === "[";
      const close = array ? "]" : "}";
      const spacing = array ? gap : horizontal;
      const items = [];
      const scope = array ? null : newScope("table");
      i += 1;
      spacing();
      while (text[i] !== close) {
        if (array) items.push(value(depth + 1));
        else defineValue(scope, assignment(depth + 1).parts);
        spacing();
        if (text[i] === close) break;
        if (text[i++] !== ",") fail();
        spacing();
        if (!array && text[i] === close) fail();
      }
      i += 1;
      return array ? items : null;
    }
    const start = i;
    while (i < text.length && !/[\r\n#,\]}]/.test(text[i])) i += 1;
    const raw = text.slice(start, i).trimEnd();
    if (raw === "true" || raw === "false") return raw === "true";
    if (!/^(?:[+-]?(?:inf|nan)|0(?:x[0-9a-fA-F](?:_?[0-9a-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.test(raw)) fail();
    const numeric = Number(raw.replaceAll("_", ""));
    return Number.isNaN(numeric) ? null : numeric;
  }

  let section = [];
  const root = newScope("table");
  let scope = root;
  while (true) {
    gap();
    if (i >= text.length) break;
    const start = text.lastIndexOf("\n", i - 1) + 1;
    let entry;
    if (text[i] === "[") {
      const isArray = text.startsWith("[[", i);
      i += isArray ? 2 : 1;
      section = key();
      if (text[i++] !== "]" || (isArray && text[i++] !== "]")) fail();
      scope = defineTable(root, section, isArray);
      entry = { header: true, isArray, section };
    } else {
      const { parts, value: data } = assignment(0);
      defineValue(scope, parts);
      entry = { header: false, section, parts, value: data };
    }
    const bodyStart = i;
    horizontal();
    comment();
    if (i < text.length && text[i] !== "\n" && text[i] !== "\r") fail();
    if (text[i] === "\r") i += 1;
    if (text[i] === "\n") i += 1;
    entries.push({ ...entry, start, bodyStart, end: i });
  }
  return { text, bom: source.startsWith("\uFEFF") ? "\uFEFF" : "", entries };
}

function startsWithParts(parts, prefix) {
  return prefix.length <= parts.length && prefix.every((part, idx) => part === parts[idx]);
}

export function extractTomlSection(tomlText, sectionName = CODEX_SECTION) {
  const { text, entries } = parseToml(String(tomlText || ""));
  const parts = sectionName.split(".");
  const index = entries.findIndex((entry) => entry.header && entry.section.length === parts.length && startsWithParts(entry.section, parts));
  if (index < 0) return { found: false, body: "" };
  const next = entries.slice(index + 1).find((entry) => entry.header);
  const body = text.slice(entries[index].end, next?.start ?? text.length).replace(/\r\n/g, "\n").replace(/\n$/, "");
  return { found: true, body };
}

function removeTomlEntries(parsed, parts, anchorEntry = null) {
  const { text, bom, entries } = parsed;
  const kept = [];
  let keptLength = 0;
  let insertAt = null;
  let cursor = 0;
  const keep = (chunk) => {
    kept.push(chunk);
    keptLength += chunk.length;
  };
  for (const entry of entries) {
    if (!startsWithParts(entry.section, parts)) continue;
    keep(text.slice(cursor, entry.start));
    if (entry === anchorEntry || insertAt === null) insertAt = keptLength;
    const comment = text.slice(entry.bodyStart, entry.end).trimStart();
    if (comment.startsWith("#")) keep(comment);
    cursor = entry.end;
  }
  kept.push(text.slice(cursor));
  return { text: bom + kept.join(""), removed: cursor > 0, insertAt };
}

export function removeTomlSection(tomlText, sectionName = CODEX_SECTION, { defaultEol = "" } = {}) {
  const parsed = parseToml(String(tomlText || ""));
  const { text, removed } = removeTomlEntries(parsed, sectionName.split("."));
  return {
    text, removed,
    eol: parsed.text.includes("\n") ? eolFor(parsed.text) : defaultEol,
  };
}

export function parseCodexSectionVerify(sectionBody) {
  try {
    const { entries } = parseToml(String(sectionBody || ""));
    const fields = new Map(entries.filter((e) => !e.header && e.section.length === 0 && e.parts.length === 1)
      .map(({ parts, value }) => [parts[0], value]));
    const command = fields.get("command");
    const args = fields.get("args");
    return typeof command === "string" && command && Array.isArray(args) && args.every((arg) => typeof arg === "string")
      ? { command, args } : null;
  } catch { return null; }
}


// The Cordis patch format is a sequence of mappings. Keep source spans so
// editing one entry never reserializes sibling patches or their config.
function parseDshYaml(source) {
  const text = source.replace(/^\uFEFF/, "");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ufffe\uffff]|\r(?!\n)/.test(text)) throw syntax("Cordis YAML");
  const bom = text !== source ? "\uFEFF" : "";
  const lines = [];
  let offset = 0;
  for (const line of text.split(/\r?\n/)) {
    const start = offset;
    offset += line.length + (text.startsWith("\r\n", start + line.length) ? 2 : 1);
    lines.push({ line, indent: line.match(/^ */)[0].length, start, end: Math.min(offset, text.length) });
  }
  const fail = () => { throw syntax("Cordis YAML"); };
  const blank = ({ line }) => /^\s*(?:#.*)?$/.test(line);
  let i = 0;
  const skip = () => { while (i < lines.length && blank(lines[i])) i += 1; };
  const dash = /^-(?: +|$)/;
  const mapping = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^!&*[\]{},:#\s][^:#]*?):(?:[ \t]+|$)/;
  const keyed = (raw) => raw.match(mapping);

  function scalar(raw) {
    raw = raw.trim();
    if (!raw || raw[0] === "#") return undefined;
    const explicitString = /^!!str(?:[ \t]+|$)/.exec(raw);
    if (explicitString) {
      raw = raw.slice(explicitString[0].length).trimStart();
      if (!raw || raw[0] === "#") return "";
      if (/^[\[{&*!]/.test(raw)) fail();
    } else if (/^!!js[ \t]+/.test(raw)) {
      const expr = raw.replace(/^!!js[ \t]+/, "");
      if (!expr || expr[0] === "#") fail();
      // Cordis supports an expression tag. Retain it without evaluating it.
      return { expression: scalar(expr) };
    }
    if (/^[\x00-\x08\x0b-\x1f]|^[%!&*@\x60]/.test(raw)) fail();
    if (raw[0] === '"' || raw[0] === "'") {
      const token = raw.match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=\s*(?:#|$))/)?.[0];
      if (!token) fail();
      return token[0] === "'" ? token.slice(1, -1).replace(/''/g, "'")
        : JSON.parse(token.replace(/\\(?:x[\da-fA-F]{2}|U[\da-fA-F]{8}|[\s\S])/g, (escape) => {
          const chars = { 0: "\0", a: "\x07", v: "\x0b", e: "\x1b", " ": " ", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" };
          if (Object.hasOwn(chars, escape[1])) return JSON.stringify(chars[escape[1]]).slice(1, -1);
          if (escape.length === 4 && escape[1] === "x") return "\\u00" + escape.slice(2);
          if (escape.length === 10 && escape[1] === "U") {
            const cp = Number.parseInt(escape.slice(2), 16);
            if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail();
            return JSON.stringify(String.fromCodePoint(cp)).slice(1, -1);
          }
          return escape;
        }));
    }
    const bare = raw.replace(/\s+#.*$/, "").trimEnd();
    if (/^[\]}]/.test(bare) || /:\s|:$/.test(bare) && !/^[\[{]/.test(bare)) fail();
    if (/^[\[{]/.test(raw)) return flowValue(raw);
    if (explicitString) return bare;
    if (/^(?:null|~)$/i.test(bare)) return null;
    if (/^(?:true|false)$/i.test(bare)) return bare.toLowerCase() === "true";
    return bare;
  }

  function flowValue(raw) {
    let at = 0;
    const spaces = () => { while (raw[at] === " " || raw[at] === "\t") at += 1; };
    function token(key = false) {
      const start = at;
      if (raw[at] === '"' || raw[at] === "'") {
        const quoted = raw.slice(at).match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/)?.[0];
        if (!quoted) fail();
        at += quoted.length;
      } else {
        while (at < raw.length && !/[\[\]{},]/.test(raw[at])) {
          const colon = raw[at] === ":" && (key || !raw[at + 1] || /[\s\[\]{},]/.test(raw[at + 1]));
          if (colon || raw[at] === "#" && (at === start || /\s/.test(raw[at - 1]))) break;
          at += 1;
        }
      }
      if (at === start) fail();
      return scalar(raw.slice(start, at));
    }
    function read(depth = 0) {
      if (depth > 64) fail();
      const pair = raw[at] === "{";
      const close = pair ? "}" : "]";
      const out = pair ? Object.create(null) : [];
      at += 1;
      spaces();
      while (raw[at] !== close) {
        let key;
        if (pair) {
          key = token(true);
          spaces();
          if (typeof key !== "string" || Object.hasOwn(out, key) || raw[at++] !== ":") fail();
          spaces();
        }
        const value = /^[\[{]$/.test(raw[at] ?? "") ? read(depth + 1) : token();
        if (pair) out[key] = value;
        else out.push(value);
        spaces();
        if (raw[at] === close) break;
        if (raw[at++] !== ",") fail();
        spaces();
      }
      at += 1;
      return out;
    }
    const parsed = read();
    if (!/^\s*(?:#.*)?$/.test(raw.slice(at))) fail();
    return parsed;
  }

  function nested(raw, indent, depth) {
    const trimmed = raw.trim();
    if (/^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.test(trimmed)) {
      const explicit = trimmed.split(/\s/, 1)[0].match(/[1-9]/)?.[0];
      let contentIndent = explicit ? indent + Number(explicit) : null;
      while (i < lines.length) {
        const line = lines[i];
        if (!line.line.trim()) { i += 1; continue; }
        if (line.indent <= indent) break;
        contentIndent ??= line.indent;
        if (line.indent < contentIndent) {
          if (blank(line)) break;
          fail();
        }
        i += 1;
      }
      return { value: null };
    }
    const value = scalar(raw);
    skip();
    if (value === undefined && i < lines.length) {
      const next = lines[i];
      if (next.indent > indent || (next.indent === indent && dash.test(next.line.slice(indent)))) {
        return block(next.indent, depth + 1);
      }
    }
    return { value: value ?? null };
  }

  function map(indent, depth, first) {
    const fields = new Map();
    let end;
    let current = first;
    while (current) {
      const m = keyed(current);
      if (!m) fail();
      const key = /^[\"']/.test(m[1]) ? scalar(m[1]) : m[1].trim();
      if (fields.has(key)) fail();
      fields.set(key, nested(current.slice(m[0].length), indent, depth));
      end = contentEnd();
      skip();
      const next = lines[i];
      current = next?.indent === indent && !dash.test(next.line.slice(indent)) && keyed(next.line.slice(indent))
        ? next.line.slice(indent) : null;
      if (current) i += 1;
    }
    return { fields, end };
  }

  function contentEnd() {
    let last = i - 1;
    while (last >= 0 && blank(lines[last])) last -= 1;
    return lines[last]?.end ?? 0;
  }

  function block(indent, depth) {
    if (depth > 64 || i >= lines.length) fail();
    const first = lines[i].line.slice(indent);
    if (!dash.test(first)) {
      i += 1;
      if (keyed(first)) return map(indent, depth, first);
      return { value: scalar(first), end: contentEnd() };
    }
    const items = [];
    while (i < lines.length && lines[i].indent === indent) {
      const { line, start } = lines[i];
      const content = line.slice(indent);
      const marker = content.match(dash)?.[0];
      if (!marker) break;
      i += 1;
      const raw = content.slice(marker.length);
      const item = keyed(raw) ? map(indent + marker.length, depth + 1, raw) : nested(raw, indent, depth + 1);
      items.push({ ...item, start, end: contentEnd(), indent });
      skip();
    }
    return { items };
  }

  skip();
  if (i === lines.length) return { text, bom, items: [], emptyFlow: null, appendAt: text.length };
  if (/^---(?:\s+#.*)?\s*$/.test(lines[i].line)) { i += 1; skip(); }
  if (i === lines.length) fail();
  const head = lines[i];
  const root = block(head.indent, 0);
  skip();
  const appendAt = i === lines.length ? text.length : lines[i].start;
  if (i < lines.length && /^\.\.\.(?:\s+#.*)?\s*$/.test(lines[i].line)) { i += 1; skip(); }
  if (i < lines.length) fail();
  if (root.items && root.items.every((item) => item.fields || isObject(item.value))) {
    return { text, bom, items: root.items, emptyFlow: null, appendAt };
  }
  if (Array.isArray(root.value) && root.value.length === 0) return { text, bom, items: [], emptyFlow: head, appendAt };
  fail();
}

function yamlField(node, key) {
  return node?.fields?.get(key) ?? (isObject(node?.value) && Object.hasOwn(node.value, key)
    ? { value: node.value[key] } : undefined);
}

function findDshEntries(items) {
  const matches = [];
  for (const wrapper of items) {
    if (yamlField(wrapper, "id")?.value === DSH_ENTRY) matches.push({ item: wrapper, remove: wrapper, inserted: false });
    const insertion = yamlField(wrapper, "insert");
    if (Array.isArray(insertion?.value) && insertion.value.some((item) => item?.id === DSH_ENTRY)) {
      throw syntax("Cordis YAML (inline insert entry)");
    }
    for (const item of insertion?.items ?? []) {
      if (yamlField(item, "id")?.value === DSH_ENTRY) {
        matches.push({
          item, inserted: true,
          remove: insertion.items.length === 1 && wrapper.fields.size === 1 ? wrapper : item,
          emptyInsert: insertion.items.length === 1 && wrapper.fields.size > 1,
        });
      }
    }
  }
  return matches;
}

function dshBlock(entry, indent, eol) {
  const pad = " ".repeat(indent);
  const str = JSON.stringify;
  return [
    `- id: ${str(DSH_ENTRY)}`,
    `  name: ${str("@deepseek-ai/dsh-mcp-client")}`,
    "  config:",
    `    serverName: ${str("external_swarm")}`,
    `    transport: ${str("stdio")}`,
    `    command: ${str(entry.command)}`,
    `    args: ${str(entry.args)}`,
    `    env: ${str({})}`,
  ].map((line) => pad + line + eol).join("");
}

function dshConfig(source, entry, removing) {
  const parsed = parseDshYaml(source);
  const { text, bom, items, emptyFlow, appendAt } = parsed;
  const matches = findDshEntries(items);
  const match = matches.at(-1);
  const item = match?.item;
  const config = yamlField(item, "config");
  const command = yamlField(config, "command")?.value;
  const args = yamlField(config, "args")?.value;
  if (!entry && !removing) return { registered: Boolean(item), args };
  const eol = eolFor(text);
  if (!matches.length) {
    if (removing) return { next: source };
    const indent = items[0]?.indent ?? 0;
    const block = " ".repeat(indent) + "- insert:" + eol + dshBlock(entry, indent + 4, eol);
    const before = emptyFlow ? text.slice(0, emptyFlow.start) + text.slice(emptyFlow.start, emptyFlow.end).replace(/^\s*\[\s*\]\s*(?=#)/, "")
      .replace(/^[ \t]*\[\s*\][ \t]*(?:\r?\n)?$/, "") + text.slice(emptyFlow.end, appendAt) : text.slice(0, appendAt);
    return { next: bom + before + (before && !before.endsWith("\n") ? eol : "") + block + text.slice(appendAt) };
  }
  const env = yamlField(config, "env")?.value;
  if (!removing && matches.length === 1 && match.inserted && command === entry.command && JSON.stringify(args) === JSON.stringify(entry.args) &&
    yamlField(config, "serverName")?.value === "external_swarm" &&
    yamlField(config, "transport")?.value === "stdio" &&
    yamlField(item, "name")?.value === "@deepseek-ai/dsh-mcp-client" &&
    isObject(env) && !Object.keys(env).length) return { next: source };

  // Refuse ambiguous duplicate registrations rather than choosing an insertion point.
  if (matches.length > 1) throw syntax("Cordis YAML (duplicate registration)");
  const span = removing ? match.remove : item;
  const indent = " ".repeat(span.indent);
  let replacement;
  if (removing) {
    if (items.length === 1 && span === items[0]) replacement = `${indent}[]${eol}`;
    else if (match.emptyInsert) {
      // An indentless sequence still needs a more-indented flow value.
      const wrapper = items.find((entry) => entry.start < span.start && entry.end >= span.end);
      const pad = " ".repeat(Math.max(span.indent, wrapper.indent + 4));
      replacement = `${pad}[]${eol}`;
    } else replacement = "";
  } else if (match.inserted) {
    replacement = dshBlock(entry, item.indent, eol);
  } else {
    // A top-level id is only an override. An insertion also works when
    // no earlier profile or bundle has registered this MCP server.
    replacement = indent + "- insert:" + eol + dshBlock(entry, span.indent + 4, eol);
  }
  return { next: bom + text.slice(0, span.start) + replacement + text.slice(span.end) };
}

function codexConfig(source, entry, removing, {
  defaultToolTimeoutSec = 86400, defaultStartupTimeoutSec = null,
} = {}) {
  const parts = CODEX_SECTION.split(".");
  const parsed = parseToml(source);
  const exact = (e) => e.section.length === parts.length && startsWithParts(e.section, parts);
  const managed = parsed.entries.filter(exact);
  const fields = new Map(managed.filter((e) => !e.header && e.parts.length === 1).map((e) => [e.parts[0], e.value]));
  const registered = managed.some((e) => e.header);
  if (!entry && !removing) {
    const command = fields.get("command");
    const invalidEntry = defaultStartupTimeoutSec !== null &&
      (typeof command !== "string" || !command.trim() || fields.get("enabled") === false);
    return { registered, args: fields.get("args"), invalidEntry };
  }
  if (parsed.entries.some((e) => e.header
    ? e.isArray && startsWithParts(parts, e.section)
    : !startsWithParts(e.section, parts) && (
      startsWithParts(parts, [...e.section, ...e.parts]) || startsWithParts([...e.section, ...e.parts], parts)
    ))) throw syntax("TOML (conflicting MCP representation)");
  const validTimeout = (value, min) => Number.isFinite(value) && value >= min;
  const toolTimeout = fields.get("tool_timeout_sec");
  const startupTimeout = fields.get("startup_timeout_sec");
  const validStartup = Number.isFinite(startupTimeout) && startupTimeout > 0;
  const expectedEntryCount = defaultStartupTimeoutSec === null ? 5 : 6;
  if (!removing && registered && fields.get("command") === entry.command && JSON.stringify(fields.get("args")) === JSON.stringify(entry.args) &&
      fields.get("enabled") === true && validTimeout(toolTimeout, 600) &&
      (defaultStartupTimeoutSec === null || validStartup) && managed.length === expectedEntryCount &&
      parsed.entries.filter((e) => startsWithParts(e.section, parts)).length === expectedEntryCount) return { next: source };
  const { text, bom } = parsed;
  const { text: stripped, insertAt } = removeTomlEntries(parsed, parts, managed.find((e) => e.header));
  let next = stripped;
  if (!removing) {
    const eol = eolFor(text);
    const block = [
      `[${CODEX_SECTION}]`, `command = ${JSON.stringify(entry.command)}`,
      `args = ${JSON.stringify(entry.args)}`, "enabled = true",
      ...(defaultStartupTimeoutSec === null ? [] : [`startup_timeout_sec = ${validStartup ? startupTimeout : defaultStartupTimeoutSec}`]),
      `tool_timeout_sec = ${validTimeout(toolTimeout, 600) ? toolTimeout : defaultToolTimeoutSec}`, "",
    ].join(eol);
    const offset = insertAt === null ? stripped.length : bom.length + insertAt;
    const before = stripped.slice(bom.length, offset);
    const after = stripped.slice(offset);
    const leading = before && !before.endsWith("\n") ? eol : "";
    const appendGap = insertAt === null && before.trim() ? eol : "";
    const trailing = after.trim() && !/^[ \t]*\r?\n/.test(after) ? eol : "";
    next = bom + before + leading + appendGap + block + trailing + after;
  }
  parseToml(next);
  return { next };
}

// JSON.parse validates the entire document; the span reader only locates
// the managed member so unrelated values (including >53-bit integers) stay byte-exact.
function jsonValueEnd(text, start) {
  const endOfString = (open) => {
    let i = open + 1;
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    return i + 1;
  };
  let i = start;
  if (text[i] === '"') return endOfString(i);
  if (text[i] === "{" || text[i] === "[") {
    let depth = 0;
    do {
      const ch = text[i];
      if (ch === '"') { i = endOfString(i); continue; }
      if (ch === "{" || ch === "[") depth++;
      if (ch === "}" || ch === "]") depth--;
      i++;
    } while (depth);
  } else {
    while (!/[\s,\]}]/.test(text[i])) i++;
  }
  return i;
}

function jsonMembers(text, open) {
  const members = new Map();
  let i = open + 1;
  let comma = -1;
  const spaces = () => { while (i < text.length && /\s/.test(text[i])) i += 1; };
  const endOfString = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    i += 1;
    return text.slice(start, i);
  };
  spaces();
  while (text[i] !== "}") {
    const start = i;
    const key = JSON.parse(endOfString());
    if (members.has(key)) throw syntax("JSON (duplicate object member)");
    spaces();
    i += 1; // colon
    spaces();
    const valueStart = i;
    i = jsonValueEnd(text, i);
    const valueEnd = i;
    spaces();
    const commaAfter = text[i] === "," ? i : -1;
    members.set(key, { start, valueStart, valueEnd, commaBefore: comma, commaAfter });
    if (commaAfter < 0) break;
    comma = i++;
    spaces();
  }
  return { open, members };
}

function setJsonMember(text, object, key, value, indent) {
  const eol = eolFor(text);
  const serialized = JSON.stringify(value, null, 2).replace(/\n/g, eol + indent);
  const member = object.members.get(key);
  if (member) return text.slice(0, member.valueStart) + serialized + text.slice(member.valueEnd);
  const last = [...object.members.values()].at(-1);
  const at = last?.valueEnd ?? object.open + 1;
  const tail = text.slice(at);
  const closePad = !last && !tail.startsWith("\n") && !tail.startsWith("\r\n")
    ? eol + indent.slice(2) : "";
  return text.slice(0, at) + (last ? "," : "") + eol + indent +
    JSON.stringify(key) + ": " + serialized + closePad + tail;
}

function jsonConfig(source, entry, removing, exists) {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = exists ? source.slice(bom.length) : "{}\n";
  const config = JSON.parse(text);
  if (!isObject(config) || (Object.hasOwn(config, "mcpServers") && !isObject(config.mcpServers))) throw syntax("JSON");
  const root = jsonMembers(text, text.indexOf("{"));
  const serversField = root.members.get("mcpServers");
  const servers = serversField ? jsonMembers(text, serversField.valueStart) : null;
  const member = servers?.members.get("external_swarm");
  const current = config.mcpServers?.external_swarm;
  if (!entry && !removing) return { registered: Boolean(member), args: current?.args };
  if (removing) {
    if (!member) return { next: source };
    const { start, valueEnd, commaBefore, commaAfter } = member;
    const from = commaBefore >= 0 ? commaBefore : start;
    const to = commaBefore < 0 && commaAfter >= 0 ? commaAfter + 1 : valueEnd;
    return { next: bom + text.slice(0, from) + text.slice(to) };
  }
  if (isObject(current) && Object.keys(current).length === Object.keys(entry).length &&
    Object.entries(entry).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))) return { next: source };
  const next = servers ? setJsonMember(text, servers, "external_swarm", entry, "    ")
    : setJsonMember(text, root, "mcpServers", { external_swarm: entry }, "  ");
  return { next: bom + next };
}


function grokCliConfig(source, entry, removing, exists) {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = exists ? source.slice(bom.length) : "{}\n";
  const config = JSON.parse(text);
  if (!isObject(config) || (Object.hasOwn(config, "mcp") && !isObject(config.mcp))
      || (config.mcp && Object.hasOwn(config.mcp, "servers") && !Array.isArray(config.mcp.servers))) {
    throw syntax("Grok CLI JSON");
  }
  const root = jsonMembers(text, text.indexOf("{"));
  const mcpField = root.members.get("mcp");
  const mcp = mcpField ? jsonMembers(text, mcpField.valueStart) : null;
  const field = mcp?.members.get("servers");
  const servers = config.mcp?.servers ?? [];
  const spans = [];
  let cursor = (field?.valueStart ?? 0) + 1;
  let previousComma = -1;
  let managedIndex = -1;
  for (let index = 0; index < servers.length; index++) {
    while (/\s/.test(text[cursor] ?? "")) cursor++;
    const start = cursor;
    cursor = jsonValueEnd(text, start);
    const end = cursor;
    while (/\s/.test(text[cursor] ?? "")) cursor++;
    const nextComma = text[cursor] === "," ? cursor++ : -1;
    spans.push({ start, end, previousComma, nextComma });
    previousComma = nextComma;
    if (isObject(servers[index])) {
      // Reject ambiguous ids (duplicate object members or duplicate managed entries).
      jsonMembers(text, start);
      if (servers[index].id === "external_swarm") {
        if (managedIndex >= 0) throw syntax("Grok CLI JSON (duplicate external_swarm id)");
        managedIndex = index;
      }
    }
  }
  const current = servers[managedIndex];
  if (!entry && !removing) return { registered: managedIndex >= 0, args: current?.args,
    invalidEntry: current?.label !== "External Swarm" || current?.enabled !== true || current?.transport !== "stdio" ||
      typeof current?.command !== "string" || !current.command.trim() };
  const span = spans[managedIndex];
  if (removing) {
    if (!span) return { next: source };
    const from = span.previousComma >= 0 ? span.previousComma : span.start;
    const to = span.previousComma < 0 && span.nextComma >= 0 ? span.nextComma + 1 : span.end;
    return { next: bom + text.slice(0, from) + text.slice(to) };
  }
  const server = { id: "external_swarm", label: "External Swarm", enabled: true, transport: "stdio", ...entry };
  if (current && Object.keys(current).length === Object.keys(server).length &&
    Object.entries(server).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))) return { next: source };
  if (!mcp) return { next: bom + setJsonMember(text, root, "mcp", { servers: [server] }, "  ") };
  if (!field) return { next: bom + setJsonMember(text, mcp, "servers", [server], "    ") };
  const serialized = JSON.stringify(server, null, 2).replace(/\n/g, eolFor(text) + "      ");
  const at = span?.start ?? spans.at(-1)?.end ?? field.valueStart + 1;
  const insertion = span ? serialized : (spans.length ? "," : "") + eolFor(text) + "      " + serialized;
  return { next: bom + text.slice(0, at) + insertion + text.slice(span?.end ?? at) };
}

function parseConfig(target, snapshot, entry = null, removing = false) {
  switch (target.format) {
    case "dsh-yaml": return dshConfig(snapshot.text, entry, removing);
    case "codex-toml": return codexConfig(snapshot.text, entry, removing);
    case "grok-build-toml": return codexConfig(snapshot.text, entry, removing, { defaultStartupTimeoutSec: 30 });
    case "grok-cli-json": return grokCliConfig(snapshot.text, entry, removing, Boolean(snapshot.stat));
    default: return jsonConfig(snapshot.text, entry, removing, Boolean(snapshot.stat));
  }
}

export function resolveProviderMcpPaths(agentId, opts = {}) {
  const id = normalizeAgentId(agentId);
  const providerPaths = id && getProviderConfigPaths(opts)[id];
  if (!providerPaths) return [];
  return [...new Set([providerPaths.mcpConfig, providerPaths.cliUserSettings].filter(Boolean))];
}

export function resolveProviderMcpTarget(agentId, opts = {}) {
  const id = normalizeAgentId(agentId);
  const paths = id && getProviderConfigPaths(opts)[id];
  if (!paths) return null;
  if (id !== "grok") return { path: paths.mcpConfig,
    format: id === "dsh" ? "dsh-yaml" : id === "codex" ? "codex-toml" : "json" };

  const cli = { flavor: "grok-cli", path: paths.cliUserSettings, format: "grok-cli-json" };
  const build = { flavor: "grok-build", path: paths.mcpConfig, format: "grok-build-toml" };
  const env = opts.env ?? process.env;
  let flavor = isGrokFlavor(opts.flavor) ? opts.flavor : grokFlavorOverride(env);
  if (!flavor) {
    const found = findProviderBin(id, opts);
    flavor = opts.allowProbe && found.available
      ? detectGrokFlavor(found.bin, { ...opts, runtime: found.runtime })
      : getCachedGrokFlavor(found.bin, opts);
    if (!flavor) {
      const defaultHome = path.dirname(cli.path);
      if (path.relative(realpathNativeSafe(paths.homeDir), realpathNativeSafe(defaultHome)) !== "" ||
          /[\\/]\.grok[\\/](?:bin|downloads)[\\/]|@xai-official[\\/]grok/i.test(found.bin ?? "")) return build;
      const registered = (target) => {
        try { return parseConfig(target, readConfig(target.path)).registered; } catch { return false; }
      };
      const cliRegistered = registered(cli);
      const buildRegistered = registered(build);
      if (cliRegistered !== buildRegistered) return cliRegistered ? cli : build;
      if (regularFileExists(cli.path) && !regularFileExists(build.path)) return cli;
    }
  }
  return flavor === "grok-cli" ? cli : build;
}

export function getProviderMcpStatus(agentId, opts = {}) {
  const id = normalizeAgentId(agentId);
  if (!id) return { registered: false, stale: false, path: null, reason: "Unknown agent." };
  const target = resolveProviderMcpTarget(id, { ...opts, allowProbe: false });
  const { path: file, flavor } = target;
  const serverPath = resolveInstalledMcpServerPath(opts);
  const flavorField = flavor ? { flavor } : {};
  try {
    const { registered, args, invalidEntry } = parseConfig(target, readConfig(file));
    const currentServerPath = Array.isArray(args) && typeof args[0] === "string" ? args[0] : null;
    const stale = registered && (invalidEntry || !currentServerPath || !regularFileExists(currentServerPath) ||
      path.relative(realpathNativeSafe(currentServerPath), realpathNativeSafe(serverPath)) !== "");
    return { registered, stale, path: file, ...flavorField, currentServerPath, expectedServerPath: serverPath };
  } catch (err) {
    return { registered: false, stale: false, path: file, ...flavorField, reason: err.message, expectedServerPath: serverPath };
  }
}

function updateProviderMcp(agentId, opts, removing, target = null) {
  const id = normalizeAgentId(agentId);
  if (!id) return { ok: false, changed: false, path: null, code: "UNKNOWN_AGENT", error: "Unknown agent." };
  const { dryRun = false, confirm = false, nodeBin = process.execPath } = opts;
  target ??= resolveProviderMcpTarget(id, { ...opts, allowProbe: true });
  const { path: file, flavor } = target;
  const serverPath = resolveInstalledMcpServerPath(opts);
  const command = id === "agy"
    ? (removing ? "agy mcp remove external_swarm"
      : `agy mcp add external_swarm -- ${JSON.stringify(nodeBin)} ${JSON.stringify(serverPath)}`)
    : undefined;
  const result = { path: file, ...(flavor ? { flavor } : {}), ...(command ? { command } : {}) };
  if (id === "agy" && !dryRun && !confirm) {
    return { ...result, ok: false, changed: false, requiresConfirm: true, code: "CONFIRM_REQUIRED",
      error: removing ? "Confirm removal of external_swarm from the shared Antigravity MCP configuration."
        : "Confirm synchronization of the shared Antigravity MCP configuration." };
  }
  try {
    const snapshot = readConfig(file);
    const entry = removing ? null : {
      ...(id === "claude" ? { type: "stdio" } : {}),
      command: String(nodeBin), args: [serverPath], env: {},
      ...(id === "kimi" ? { deferred: false } : {}),
    };
    const { next } = parseConfig(target, snapshot, entry, removing);
    const changed = next !== snapshot.text;
    if (changed && Buffer.byteLength(next) > MAX_HOST_CONFIG_BYTES) throw new Error("Updated host config exceeds 2 MB.");
    const backupPath = changed && !dryRun ? atomicReplace(file, next, snapshot) : undefined;
    return { ...result, ok: true, changed, ...(backupPath ? { backupPath } : {}) };
  } catch (err) {
    return { ...result, ok: false, changed: false, code: "MCP_CONFIG_CONFLICT", error: err.message };
  }
}

export function syncProviderMcp(agentId, opts = {}) {
  return updateProviderMcp(agentId, opts, false);
}

export function removeProviderMcp(agentId, opts = {}) {
  const id = normalizeAgentId(agentId);
  if (id !== "grok") return updateProviderMcp(agentId, opts, true);

  const primary = resolveProviderMcpTarget(id, { ...opts, allowProbe: true });
  const secondary = resolveProviderMcpTarget(id, { ...opts, flavor: primary.flavor === "grok-cli" ? "grok-build" : "grok-cli" });
  if (opts.allTargets) {
    const results = [primary, secondary].filter((target) => lstatOrNull(target.path))
      .map((target) => updateProviderMcp(id, opts, true, target));
    const failure = results.find((result) => !result.ok);
    return {
      ...(failure ?? { ok: true, path: primary.path, flavor: primary.flavor }),
      changed: results.some((result) => result.changed),
      paths: results.filter((result) => result.changed).map((result) => result.path),
    };
  }
  const result = updateProviderMcp(id, opts, true, primary);
  if (result.ok && !result.changed && getProviderMcpStatus(id, { ...opts, flavor: secondary.flavor }).registered) {
    return updateProviderMcp(id, opts, true, secondary);
  }
  return result;
}
