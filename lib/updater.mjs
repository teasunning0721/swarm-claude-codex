import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { promisify, TextDecoder } from "node:util";
import zlib from "node:zlib";
import { getHostConfigPaths, getPluginRoot, getSwarmRoot, realpathNativeSafe } from "./paths.mjs";
import { isPidAlive, SwarmError, writeJsonAtomic } from "./store.mjs";
import {
  isStrictlyInside, removeUpdateFile, replaceUpdateFile, rollbackUpdateJournal,
  safeRelativeParts, safeUpdatePath, UPDATE_BOOTSTRAP_FILES, UPDATE_LOCK_STALE_MS,
} from "./update-recovery.mjs";

export const RUNTIME_DIRS = ["assets", "hooks", "lib", "rules", "scripts", "sidecars", "skills"];
export const RUNTIME_FILES = ["plugin.json", "hooks.json", "package.json", "README.md", "LICENSE"];
export const MANIFEST_FILES = ["plugin.json", "hooks.json", "sidecars/board/sidecar.json", "package.json"];
const HOST_MANIFEST_FILES = MANIFEST_FILES.filter((rel) => rel !== "package.json");
export const SKILL_NAMES = ["external-swarm", "delegate-claude-codex"];
export { UPDATE_LOCK_STALE_MS };
export const DEFAULT_CHECK_TTL_MS = 6 * 3600 * 1000;
export const MAX_TARBALL_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TARBALL_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_TAR_ENTRIES = 2000;

const DEFAULT_VERSION = "2.6.0";
const execFileAsync = promisify(execFile);
const SHA = /^[0-9a-f]{40}$/i;
const DIGITS = /^\d+$/;
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};
const readPackage = (root) => readJson(path.join(root, "package.json"));
const fileVersion = (root) => validVersion(readPackage(root)?.version);
const validVersion = (value) => parseSemver(value) ? value.trim().replace(/^v/, "") : null;
const ordinal = (a, b) => a === b ? 0 : a > b ? 1 : -1;

export function parseSemver(input) {
  const match = typeof input === "string" && SEMVER.exec(input.trim());
  if (!match) return null;
  const prerelease = match[4]?.split(".") || [];
  if (prerelease.some((id) => /^0\d+$/.test(id))) return null;
  const integer = (s) => Number.isSafeInteger(Number(s)) ? Number(s) : BigInt(s);
  return { major: integer(match[1]), minor: integer(match[2]), patch: integer(match[3]), prerelease };
}

export function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return ordinal(Boolean(x), Boolean(y));
  for (const key of ["major", "minor", "patch"]) {
    const cmp = ordinal(x[key], y[key]);
    if (cmp) return cmp;
  }
  const p = x.prerelease, q = y.prerelease;
  if (!p.length || !q.length) return ordinal(!p.length, !q.length);
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    const pn = DIGITS.test(p[i]), qn = DIGITS.test(q[i]);
    const cmp = pn && qn ? ordinal(BigInt(p[i]), BigInt(q[i]))
      : pn !== qn ? ordinal(qn, pn) : ordinal(p[i], q[i]);
    if (cmp) return cmp;
  }
  return ordinal(p.length, q.length);
}

export function shouldOfferUpdate(current, candidate) {
  const a = parseSemver(current), b = parseSemver(candidate);
  return Boolean(a && b && (!b.prerelease.length || a.prerelease.length) && compareSemver(candidate, current) > 0);
}

export function isUpdateCheckDisabled(env = process.env) {
  return /^(?:0|false|off|no|disabled)$/i.test(String(env.EXTERNAL_SWARM_UPDATE_CHECK || "").trim());
}

export function isAutoCheckDisabled(env = process.env) {
  return isUpdateCheckDisabled(env) || Boolean((env.CI || env.NODE_TEST_CONTEXT) &&
    !/^(?:1|true|on|yes)$/i.test(String(env.EXTERNAL_SWARM_UPDATE_CHECK || "").trim()) &&
    !env.EXTERNAL_SWARM_UPDATE_TEST_BASE_URL);
}

export function resolveTestBaseUrl(env = process.env) {
  const raw = String(env.EXTERNAL_SWARM_UPDATE_TEST_BASE_URL || "").trim();
  if (!raw) return null;
  try {
    const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})(?:\/|$)/.exec(raw);
    const url = new URL(raw);
    if (!match || Number(match[1]) < 1 || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
        url.username || url.password || url.search || url.hash || /[\\\x00-\x20]/.test(raw)) throw new Error();
    return url;
  } catch {
    throw new SwarmError("INVALID_UPDATE_URL", "Update test URL must be http://127.0.0.1:<port>.", { status: 400 });
  }
}

const PRODUCTION_HOSTS = new Set(["raw.githubusercontent.com", "github.com", "codeload.github.com"]);
function validateFetchUrl(input, base) {
  const url = new URL(input);
  const allowed = base ? url.protocol === base.protocol && url.host === base.host
    : url.protocol === "https:" && !url.port && PRODUCTION_HOSTS.has(url.hostname);
  if (!allowed || url.username || url.password) {
    throw new SwarmError("INVALID_UPDATE_URL", "Update request host is not allowed.", { status: 400 });
  }
  return url;
}

function endpoint(base, production, testPath) {
  return base ? base.href.replace(/\/+$/, "") + testPath : production;
}

async function fetchUpdate(input, base, options = {}) {
  const url = validateFetchUrl(input, base);
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000), ...options });
  try {
    validateFetchUrl(res.url, base);
  } catch (err) {
    await res.body?.cancel().catch(() => {});
    throw err;
  }
  return res;
}

export function detectInstallMode(pluginRoot) {
  return fs.existsSync(path.join(realpathNativeSafe(pluginRoot), ".git")) ? "git" : "copy";
}

export function parseGitHubRepoUrl(rawUrl) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/i.exec(String(rawUrl || "").trim());
  if (!match) return null;
  const owner = match[1], repo = match[2].replace(/\.git$/i, "");
  return [owner, repo].every((value) => value && value !== "." && !value.includes("..")) ? { owner, repo } : null;
}

async function git(root, env, args, timeout = 15_000) {
  return execFileAsync("git", args, {
    cwd: root, shell: false, windowsHide: true, timeout,
    env: {
      ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes", LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0",
    },
  });
}

export async function inspectGitInstall(pluginRoot, { env = process.env } = {}) {
  const info = { dirty: false, blockedReason: null, localBranch: null, remote: null, branch: null, localSha: null };
  const block = (blockedReason) => ({ ...info, blockedReason });
  const run = async (...args) => (await git(pluginRoot, env, args)).stdout.trim();
  try { await run("--version"); } catch { return block("GIT_UNAVAILABLE"); }
  try {
    if (await run("rev-parse", "--is-inside-work-tree") !== "true") return block("GIT_UNAVAILABLE");
  } catch (err) {
    return block(/dubious ownership|safe\.directory/i.test(err.stderr || "") ? "GIT_UNSAFE_DIR" : "GIT_UNAVAILABLE");
  }
  try { info.localBranch = await run("symbolic-ref", "--short", "-q", "HEAD"); }
  catch { return block("DETACHED_HEAD"); }
  try {
    const upstream = await run("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
    info.remote = await run("config", "--get", "branch." + info.localBranch + ".remote");
    if (!info.remote || info.remote.startsWith("-") || !upstream.startsWith(info.remote + "/")) return block("NO_UPSTREAM");
    info.branch = upstream.slice(info.remote.length + 1);
    if (!info.branch || info.branch.startsWith("-")) return block("NO_UPSTREAM");
    info.remoteUrl = await run("remote", "get-url", "--", info.remote);
  } catch { return block("NO_UPSTREAM"); }
  const repo = parseGitHubRepoUrl(info.remoteUrl);
  if (!repo && !resolveTestBaseUrl(env)) return block("NON_GITHUB");
  Object.assign(info, repo);
  info.dirty = Boolean(await run("status", "--porcelain", "--untracked-files=no"));
  info.localSha = await run("rev-parse", "HEAD");
  return info.dirty ? block("DIRTY_WORKTREE") : info;
}

export function readUpdateResult({ swarmRoot = getSwarmRoot() } = {}) {
  return readJson(path.join(swarmRoot, "update-result.json"));
}

export function ackUpdateResult({ swarmRoot = getSwarmRoot() } = {}) {
  fs.rmSync(path.join(swarmRoot, "update-result.json"), { force: true });
}

export function getLocalUpdateSnapshot({
  pluginRoot = getPluginRoot(), env = process.env, swarmRoot = getSwarmRoot(env),
  runningVersion, activeRunCount = 0, hotSwapSupported = false,
} = {}) {
  const diskVersion = fileVersion(pluginRoot);
  const currentVersion = runningVersion ?? diskVersion ?? DEFAULT_VERSION;
  const installMode = detectInstallMode(pluginRoot);
  const pending = compareSemver(diskVersion, currentVersion) > 0;
  const enabled = !isUpdateCheckDisabled(env);
  const activeBlock = !hotSwapSupported && activeRunCount > 0;
  return {
    enabled, currentVersion, diskVersion, installMode, activeRunCount, hotSwapSupported,
    updateResult: readUpdateResult({ swarmRoot }),
    status: pending ? "restart_pending" : enabled ? "idle" : "disabled",
    updateAvailable: pending, latestVersion: pending ? diskVersion : null,
    canAutoUpdate: pending || (enabled && !activeBlock),
    blockedReason: !pending && activeBlock ? "ACTIVE_RUNS" : null,
  };
}

function packetRefs(buffer) {
  const refs = new Map();
  for (let offset = 0; offset + 4 <= buffer.length;) {
    const hex = buffer.toString("ascii", offset, offset + 4);
    if (!/^[0-9a-f]{4}$/i.test(hex)) break;
    const length = Number.parseInt(hex, 16);
    if (length < 4) { offset += 4; continue; }
    if (offset + length > buffer.length) break;
    const packet = buffer.toString("utf8", offset + 4, offset + length).split("\0", 1)[0].trimEnd();
    const match = /^([0-9a-f]{40}) (refs\/\S+)$/i.exec(packet);
    if (match) refs.set(match[2], match[1]);
    offset += length;
  }
  return refs;
}

async function releaseCandidate(base, repo) {
  const res = await fetchUpdate(endpoint(base, "https://github.com/" + repo + "/releases/latest", "/releases/latest"), base, { redirect: "manual" });
  try {
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) return null;
    const url = validateFetchUrl(new URL(location, res.url), base);
    return validVersion(url.pathname.match(/\/releases\/tag\/([^/]+)\/?$/)?.[1]);
  } finally {
    await res.body?.cancel().catch(() => {});
  }
}

async function readRemoteVersion(base, repo, branch, cache) {
  const refPath = branch.split("/").map(encodeURIComponent).join("/");
  const rawPath = "/" + repo + "/" + refPath + "/package.json";
  const res = await fetchUpdate(endpoint(base, "https://raw.githubusercontent.com" + rawPath, "/raw" + rawPath), base, {
    headers: cache?.etag && cache.rawVersion ? { "If-None-Match": cache.etag } : {},
  });
  if (res.status === 304 && cache?.rawVersion) return { rawVersion: cache.rawVersion, etag: cache.etag };
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error("Remote package.json returned HTTP " + res.status);
  }
  const rawVersion = validVersion((await res.json())?.version);
  if (!rawVersion) throw new Error("Remote package.json has no valid version.");
  return { rawVersion, etag: res.headers.get("etag") };
}

async function readTargetSha(base, repo, branch, release) {
  const query = "/info/refs?service=git-upload-pack";
  const res = await fetchUpdate(endpoint(base, "https://github.com/" + repo + ".git" + query, query), base);
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error("Git ref advertisement returned HTTP " + res.status);
  }
  const refs = packetRefs(Buffer.from(await res.arrayBuffer()));
  if (release) {
    for (const tag of ["v" + release, release]) {
      const ref = "refs/tags/" + tag;
      const sha = refs.get(ref + "^{}") ?? refs.get(ref);
      if (sha) return sha;
    }
    return null;
  }
  return refs.get("refs/heads/" + branch) ?? null;
}

export async function checkForUpdates(options = {}) {
  const { pluginRoot = getPluginRoot(), env = process.env, swarmRoot = getSwarmRoot(env),
    force = false, ttlMs = DEFAULT_CHECK_TTL_MS } = options;
  const state = getLocalUpdateSnapshot({ ...options, pluginRoot, env, swarmRoot });
  if (state.status === "restart_pending" || !state.enabled) return state;

  const base = resolveTestBaseUrl(env);
  const gitInstall = state.installMode === "git" ? await inspectGitInstall(pluginRoot, { env }) : null;
  const gitBlock = gitInstall?.blockedReason;
  if (gitBlock) {
    state.canAutoUpdate = false;
    state.blockedReason = gitBlock;
    if (gitBlock === "NON_GITHUB" || (!force && gitBlock !== "DIRTY_WORKTREE")) return { ...state, status: "blocked" };
  }
  const repository = readPackage(pluginRoot)?.repository;
  const packageRepo = parseGitHubRepoUrl(repository?.url ?? repository);
  const source = gitInstall?.owner ? gitInstall : packageRepo;
  if (!source) return { ...state, status: "blocked", canAutoUpdate: false, blockedReason: gitBlock || "NON_GITHUB" };
  const repo = source.owner + "/" + source.repo;
  const branch = gitInstall?.branch || "main";
  const cachePath = path.join(swarmRoot, "update-check.json");
  const diskCache = readJson(cachePath);
  const cache = diskCache?.repo === repo && diskCache.branch === branch &&
    diskCache.source === (base?.href ?? null) ? diskCache : null;
  const result = (entry) => {
    const eligible = [entry.rawVersion, entry.releaseVersion].filter((v) => shouldOfferUpdate(state.currentVersion, v));
    eligible.sort((a, b) => compareSemver(b, a));
    const candidate = eligible[0];
    const latestVersion = candidate ?? (compareSemver(entry.releaseVersion, entry.rawVersion) > 0 ? entry.releaseVersion : entry.rawVersion);
    return {
      ...state, repo, branch, checkedAt: entry.checkedAt,
      status: candidate ? "available" : gitBlock && gitBlock !== "DIRTY_WORKTREE" ? "blocked" : "up_to_date",
      latestVersion, updateAvailable: Boolean(candidate),
      targetSha: candidate && candidate === entry.targetVersion ? entry.targetSha : null,
    };
  };
  if (!force && cache?.checkedAt && Date.now() - cache.checkedAt >= 0 && Date.now() - cache.checkedAt < ttlMs) {
    return result(cache);
  }

  let primary;
  try {
    primary = await readRemoteVersion(base, repo, branch, cache);
  } catch (err) {
    const failure = { ...state, repo, branch, status: "error", canAutoUpdate: false, diagnostic: err.message };
    if (force && gitInstall?.remote && gitInstall?.branch) {
      try {
        const ref = "refs/heads/" + branch;
        const { stdout } = await git(pluginRoot, env, ["ls-remote", "--", gitInstall.remote, ref]);
        const sha = stdout.trim().split(/\s+/, 1)[0];
        if (SHA.test(sha)) return {
          ...failure, targetSha: sha, status: sha === gitInstall.localSha ? "up_to_date" : "unknown",
          diagnostic: "Upstream is reachable via Git; remote package version could not be read.",
        };
      } catch (gitError) {
        failure.diagnostic += "; git ls-remote: " + (gitError.stderr?.trim() || gitError.message);
      }
    }
    return failure;
  }
  const releaseVersion = await releaseCandidate(base, repo).catch(() => null);
  const useRelease = shouldOfferUpdate(state.currentVersion, releaseVersion) &&
    (!shouldOfferUpdate(state.currentVersion, primary.rawVersion) || compareSemver(releaseVersion, primary.rawVersion) > 0);
  const targetVersion = useRelease ? releaseVersion : primary.rawVersion;
  const targetSha = state.installMode === "copy" && shouldOfferUpdate(state.currentVersion, targetVersion)
    ? await readTargetSha(base, repo, branch, useRelease ? releaseVersion : null).catch(() => null) : null;
  const entry = { ...primary, repo, branch, source: base?.href ?? null, checkedAt: Date.now(),
    releaseVersion, targetVersion, targetSha };
  writeJsonAtomic(cachePath, entry);
  return result(entry);
}

const BLOCK = 512;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const TAR_TYPES = new Set(["0", "\0", "5", "x", "g", "L"]);
const excluded = (rel) => rel.split("/").some((name) =>
  /^(?:\.git|node_modules|\.agents|tests)$/i.test(name) || /\.(?:jsonl|log|tmp|bak)$/i.test(name));
const managed = (rel) => !excluded(rel) && (RUNTIME_FILES.includes(rel) ||
  RUNTIME_DIRS.some((dir) => rel.startsWith(dir + "/")));

function tarError(message, code = "INVALID_TARBALL") {
  return new SwarmError(code, message, { status: 422 });
}

function octal(field) {
  const raw = field.toString("latin1").replace(/^[ ]+|[\0 ]+$/g, "");
  if (!/^[0-7]+$/.test(raw)) throw tarError("Tar header contains an invalid octal field.");
  return Number.parseInt(raw, 8);
}

function headerString(field) {
  const end = field.indexOf(0);
  if (end !== -1 && field.subarray(end).some((b) => b !== 0)) throw tarError("Invalid tar name padding.");
  return UTF8.decode(end === -1 ? field : field.subarray(0, end));
}

function paxFields(payload) {
  const fields = new Map();
  for (let offset = 0; offset < payload.length;) {
    const space = payload.indexOf(32, offset);
    if (space < 0) throw tarError("Invalid PAX record length.");
    const digits = payload.toString("latin1", offset, space);
    const length = Number(digits);
    const end = offset + length;
    if (!/^[1-9]\d*$/.test(digits) || !Number.isSafeInteger(length) || end > payload.length ||
        end <= space + 2 || payload[end - 1] !== 10) throw tarError("Invalid PAX record length.");
    const value = UTF8.decode(payload.subarray(space + 1, end - 1));
    const equals = value.indexOf("=");
    if (equals <= 0) throw tarError("Invalid PAX record.");
    const key = value.slice(0, equals);
    if ((key === "path" || key === "comment" || key === "size") && fields.has(key)) {
      throw tarError("Duplicate PAX field: " + key);
    }
    fields.set(key, value.slice(equals + 1));
    offset = end;
  }
  return fields;
}

function tarParts(name, directory) {
  try { return safeRelativeParts(directory && name.endsWith("/") ? name.slice(0, -1) : name); }
  catch (err) { throw tarError(err.message); }
}

export function parseTarEntriesSafe(buffer, { expectedSha } = {}) {
  if (buffer.length > MAX_TARBALL_UNCOMPRESSED_BYTES) throw tarError("Uncompressed tarball exceeds limit.", "TARBALL_TOO_LARGE");
  const paths = new Map();
  const entries = [];
  let commonRoot = null, pending = null, paxGlobalComment = null, terminated = false, count = 0, totalSize = 0;
  for (let offset = 0; offset < buffer.length;) {
    const header = buffer.subarray(offset, offset += BLOCK);
    if (header.length !== BLOCK) throw tarError("Truncated tar header.");
    if (header.every((byte) => byte === 0)) {
      if (buffer.length % BLOCK || buffer.length - offset < BLOCK || buffer.subarray(offset).some((byte) => byte !== 0)) {
        throw tarError("Invalid tar end marker.");
      }
      terminated = true;
      break;
    }
    let checksum = 0;
    for (let i = 0; i < BLOCK; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== octal(header.subarray(148, 156))) throw tarError("Tar header checksum mismatch.");
    if (header[124] & 0x80) throw tarError("Base-256 tar sizes are not supported.");
    const size = octal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156]);
    if (!TAR_TYPES.has(type)) throw tarError("Unsupported tar entry type: " + type);
    const end = offset + Math.ceil(size / BLOCK) * BLOCK;
    if (end > buffer.length) throw tarError("Truncated tar payload.");
    if (++count > MAX_TAR_ENTRIES || (totalSize += size) > MAX_TARBALL_UNCOMPRESSED_BYTES) {
      throw tarError("Tar entry or size limit exceeded.", "TARBALL_TOO_LARGE");
    }
    const data = buffer.subarray(offset, offset + size);
    offset = end;
    const ustar = header.toString("latin1", 257, 263) === "ustar\0";
    const prefix = ustar ? headerString(header.subarray(345, 500)) : "";
    const name = (prefix ? prefix + "/" : "") + headerString(header.subarray(0, 100));
    const directory = type === "5";
    // Even an overridden header name cannot contain an unsafe path.
    if (!(type === "L" && name === "././@LongLink")) {
      tarParts(name, directory || type === "x" || type === "g" || type === "L");
    }
    if (type === "g") {
      const fields = paxFields(data);
      if (fields.has("path") || fields.has("size")) throw tarError("Global PAX path or size overrides are not supported.");
      if (fields.has("comment")) {
        paxGlobalComment = fields.get("comment");
        if (expectedSha && SHA.test(paxGlobalComment) && paxGlobalComment.toLowerCase() !== expectedSha.toLowerCase()) {
          throw tarError("Archive commit SHA does not match the requested ref.", "TARBALL_SHA_MISMATCH");
        }
      }
      continue;
    }
    if (type === "x" || type === "L") {
      if (pending) throw tarError("Stacked tar path overrides are not supported.");
      if (type === "x") {
        const fields = paxFields(data);
        pending = { name: fields.get("path"), size: fields.get("size") };
      } else {
        pending = { name: headerString(data) };
      }
      continue;
    }
    if (pending?.size !== undefined && pending.size !== String(size)) throw tarError("PAX size differs from tar header.");
    const parts = tarParts(pending?.name ?? name, directory);
    pending = null;
    if (directory && size !== 0) throw tarError("Tar directory contains data.");
    const top = parts.shift();
    commonRoot ??= top;
    if (top !== commonRoot || (!parts.length && !directory)) throw tarError("Archive must use one top-level directory.");
    for (let i = 0; i <= parts.length; i++) {
      const rel = parts.slice(0, i).join("/");
      const key = rel.toLowerCase();
      const previous = paths.get(key);
      const explicit = i === parts.length;
      const dir = !explicit || directory;
      if (previous && (previous.rel !== rel || !previous.dir || !dir || (previous.explicit && explicit))) {
        throw tarError("Duplicate or conflicting archive path: " + rel);
      }
      if (!previous || explicit) paths.set(key, { rel, dir, explicit });
    }
    if (parts.length) entries.push({ rel: parts.join("/"), directory, data });
  }
  if (!terminated || !commonRoot || pending) throw tarError("Incomplete tar archive.");
  return { entries, paxGlobalComment };
}

export function extractTarGzSafe(compressedBuf, stagingDir, { expectedSha } = {}) {
  if (compressedBuf.length > MAX_TARBALL_DOWNLOAD_BYTES) throw tarError("Compressed tarball exceeds limit.", "TARBALL_TOO_LARGE");
  let buffer;
  try {
    buffer = zlib.gunzipSync(compressedBuf, { maxOutputLength: MAX_TARBALL_UNCOMPRESSED_BYTES });
  } catch (err) {
    throw tarError("Cannot decompress update archive: " + err.message,
      err.code === "ERR_BUFFER_TOO_LARGE" ? "TARBALL_TOO_LARGE" : "INVALID_TARBALL");
  }
  let parsed;
  try { parsed = parseTarEntriesSafe(buffer, { expectedSha }); }
  catch (err) { throw err.code === "ERR_ENCODING_INVALID_ENCODED_DATA" ? tarError("Invalid UTF-8 tar entry.") : err; }
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
  if (!fs.lstatSync(stagingDir).isDirectory() || fs.readdirSync(stagingDir).length) throw tarError("Staging directory must be empty.");
  const mkdir = (dir) => {
    if (dir === path.resolve(stagingDir) || fs.existsSync(dir)) return;
    mkdir(path.dirname(dir));
    fs.mkdirSync(dir, { mode: 0o755 });
    if (process.platform !== "win32") fs.chmodSync(dir, 0o755);
  };
  for (const { rel, directory, data } of parsed.entries) {
    if (directory ? !(RUNTIME_DIRS.includes(rel) || (managed(rel) && !RUNTIME_FILES.includes(rel))) : !managed(rel)) continue;
    const dest = safeUpdatePath(stagingDir, rel);
    if (directory) {
      mkdir(dest);
    } else {
      mkdir(path.dirname(dest));
      fs.writeFileSync(dest, data, { mode: 0o644, flag: "wx" });
      if (process.platform !== "win32") fs.chmodSync(dest, 0o644);
    }
  }
  const version = fileVersion(stagingDir);
  const plugin = readJson(path.join(stagingDir, "plugin.json"));
  const main = fs.lstatSync(path.join(stagingDir, "sidecars", "board", "main.mjs"), { throwIfNoEntry: false });
  if (!version || !validVersion(plugin?.version) || !main?.isFile()) throw tarError("Archive is missing required runtime files.");
  return { version, paxGlobalComment: parsed.paxGlobalComment };
}

async function downloadTarball(base, repo, ref) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  timer.unref();
  try {
    const route = "/" + repo + "/tar.gz/" + ref.split("/").map(encodeURIComponent).join("/");
    const res = await fetchUpdate(endpoint(base, "https://codeload.github.com" + route, "/codeload" + route), base, {
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error("Archive download returned HTTP " + res.status);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return Buffer.concat(chunks, total);
        total += value.byteLength;
        if (total > MAX_TARBALL_DOWNLOAD_BYTES) {
          controller.abort();
          throw tarError("Compressed tarball exceeds limit.", "TARBALL_TOO_LARGE");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function blocked(code, message = "Update blocked: " + code) {
  return new SwarmError(code, message, { status: 409 });
}

function acquireUpdateLock(swarmRoot) {
  fs.mkdirSync(swarmRoot, { recursive: true, mode: 0o700 });
  const file = path.join(swarmRoot, "update.lock");
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < 4; attempt++) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) throw blocked("UPDATE_IN_PROGRESS");
      const lock = readJson(file);
      const claimedAt = Number.isFinite(lock?.createdAt) ? lock.createdAt : stat.mtimeMs;
      const dead = Number.isInteger(lock?.pid) && lock.pid > 0 && !isPidAlive(lock.pid);
      if (!dead && Date.now() - claimedAt < UPDATE_LOCK_STALE_MS) throw blocked("UPDATE_IN_PROGRESS");
      const now = fs.lstatSync(file, { throwIfNoEntry: false });
      if (now?.ino === stat.ino && now?.mtimeMs === stat.mtimeMs && readJson(file)?.token === lock?.token) {
        fs.rmSync(file, { force: true });
      }
      continue;
    }
    try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })); }
    catch (err) { fs.rmSync(file, { force: true }); throw err; }
    finally { fs.closeSync(fd); }
    return {
      token,
      owns: () => readJson(file)?.token === token,
      assert() {
        if (readJson(file)?.token !== token) throw blocked("UPDATE_IN_PROGRESS", "Update lock ownership was lost.");
      },
      release() {
        if (readJson(file)?.token === token) fs.rmSync(file, { force: true });
      },
    };
  }
  throw blocked("UPDATE_IN_PROGRESS");
}

function listFiles(root, rootEntries) {
  const list = [];
  function visit(rel) {
    if (excluded(rel)) return;
    const file = safeUpdatePath(root, rel);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) visit(rel + "/" + name);
    } else if (stat.isFile()) {
      list.push(rel);
    } else {
      throw new Error("Unsupported update filesystem entry: " + rel);
    }
  }
  for (const rel of rootEntries) visit(rel);
  return list;
}

function managedFiles(root) {
  return listFiles(root, [...RUNTIME_DIRS, ...RUNTIME_FILES]).filter(managed);
}

function hashFile(root, rel) {
  const file = safeUpdatePath(root, rel);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return st?.isFile() ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

function skillHash(dir) {
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const hash = crypto.createHash("sha256");
    for (const rel of listFiles(dir, fs.readdirSync(dir).sort())) {
      hash.update(JSON.stringify([rel, hashFile(dir, rel)]));
    }
    return hash.digest("hex");
  } catch {
    // An unsafe or unreadable tree cannot be classified as unmodified.
    return null;
  }
}

function syncSkills(pluginRoot, oldHashes, { env, platform, homeDir }) {
  const { antigravitySkillsDir } = getHostConfigPaths(env, platform, homeDir);
  const skillsSynced = [], skillsSkipped = [];
  for (const name of SKILL_NAMES) {
    const src = path.join(pluginRoot, "skills", name), dst = path.join(antigravitySkillsDir, name);
    if (!fs.existsSync(dst) || !path.relative(realpathNativeSafe(src), realpathNativeSafe(dst))) continue;
    if (!oldHashes[name] || skillHash(dst) !== oldHashes[name]) {
      skillsSkipped.push(name + " (modified)");
      continue;
    }
    const newHash = skillHash(src);
    if (!newHash || newHash === oldHashes[name]) continue;
    try {
      const entries = new Set(listFiles(src, fs.readdirSync(src).sort()));
      const copies = [...entries].map((rel) => [safeUpdatePath(src, rel), safeUpdatePath(dst, rel)]);
      for (const [source, target] of copies) replaceUpdateFile(source, target);
      for (const rel of listFiles(dst, fs.readdirSync(dst).sort())) {
        if (!entries.has(rel)) removeUpdateFile(dst, safeUpdatePath(dst, rel));
      }
      skillsSynced.push(name);
    } catch {
      // Host skill I/O is auxiliary; a committed runtime still needs a receipt
      // and reload, even if a host directory was locked or became inaccessible.
      skillsSkipped.push(name + " (sync failed)");
    }
  }
  return { skillsSynced, skillsSkipped };
}

function verifyVersion(actual, expected) {
  if (!actual || (expected && compareSemver(actual, expected) < 0)) {
    throw blocked("VERSION_MISMATCH", "Updated package version " + (actual || "(invalid)") +
      " does not satisfy " + (expected || "the required version") + ".");
  }
}

async function applyCopy({ root, swarmRoot, state, env, from, expectedVersion, lock, beforeWrite, onWriteFailed, onBeforeManifestWrite }) {
  if (!state.updateAvailable || !state.repo || !state.branch) {
    throw blocked(state.blockedReason || "NO_UPDATE", state.diagnostic || "No copy update available.");
  }
  const updateRoot = path.join(swarmRoot, "update");
  if (!path.relative(root, swarmRoot) || isStrictlyInside(root, swarmRoot)) throw new Error("Update state must be outside the plugin.");
  fs.mkdirSync(updateRoot, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(updateRoot).isSymbolicLink()) throw new Error("Update state cannot be a symlink.");
  const journalPath = path.join(updateRoot, "journal.json");
  const id = crypto.randomUUID();
  const stagingDir = path.join(updateRoot, "staging-" + id);
  const backupDir = path.join(updateRoot, "backup-" + from.replace(/[^A-Za-z0-9.-]/g, "_") + "-" + id);
  let applying = false, paused = false, preserveBackup = false;
  try {
    const sha = SHA.test(state.targetSha) ? state.targetSha : null;
    const buf = await downloadTarball(resolveTestBaseUrl(env), state.repo, sha ?? "refs/heads/" + state.branch);
    const { version: to } = extractTarGzSafe(buf, stagingDir, { expectedSha: sha });
    verifyVersion(to, expectedVersion);
    if (!shouldOfferUpdate(from, to)) throw blocked("NO_UPDATE", "Staged package is not an eligible update.");
    const previous = managedFiles(root);
    const files = managedFiles(stagingDir);
    for (const rel of [...UPDATE_BOOTSTRAP_FILES, "sidecars/board/server.mjs"]) {
      if (previous.includes(rel) && !files.includes(rel)) throw tarError("Archive omits an installed worker or launcher file: " + rel);
    }
    const previousSet = new Set(previous);
    const previousByLower = new Map(previous.map((rel) => [rel.toLowerCase(), rel]));
    const sourcesByTarget = new Map();
    // Preflight all plugin destinations (including symlinks and file/dir conflicts)
    // before making any changes to the live runtime.
    for (const rel of files) {
      const st = fs.lstatSync(safeUpdatePath(root, rel), { throwIfNoEntry: false });
      if (st && !st.isFile()) throw new Error("Update destination is not a file: " + rel);
      // On case-insensitive volumes keep the previous spelling for journal
      // replay and avoid mirror-deleting the same physical file by its old name.
      const target = st && !previousSet.has(rel) ? previousByLower.get(rel.toLowerCase()) ?? rel : rel;
      sourcesByTarget.set(target, rel);
    }
    fs.mkdirSync(backupDir, { mode: 0o700 });
    for (const rel of previous) replaceUpdateFile(safeUpdatePath(root, rel), safeUpdatePath(backupDir, rel));
    lock.assert();
    paused = true;
    await beforeWrite?.();
    lock.assert();
    const journal = { state: "applying", from, to, pluginRoot: root, stagingDir, backupDir,
      startedAt: new Date().toISOString(), updateToken: lock.token, written: [], deleted: [] };
    writeJsonAtomic(journalPath, journal);
    applying = preserveBackup = true;
    const copy = (rel) => {
      lock.assert();
      // Record intent before the mutation so crashes between copy and commit are recoverable.
      journal.written.push(rel);
      writeJsonAtomic(journalPath, journal);
      const atomicWorkDir = UPDATE_BOOTSTRAP_FILES.includes(rel) ? stagingDir : undefined;
      replaceUpdateFile(safeUpdatePath(stagingDir, sourcesByTarget.get(rel)), safeUpdatePath(root, rel), { atomicWorkDir });
    };
    const mirrorDelete = (rel) => {
      lock.assert();
      journal.deleted.push(rel);
      writeJsonAtomic(journalPath, journal);
      removeUpdateFile(root, safeUpdatePath(root, rel));
    };
    for (const rel of sourcesByTarget.keys()) if (!MANIFEST_FILES.includes(rel)) copy(rel);
    for (const rel of previous) if (!sourcesByTarget.has(rel) && !MANIFEST_FILES.includes(rel)) mirrorDelete(rel);
    await onBeforeManifestWrite?.();
    for (const rel of MANIFEST_FILES) {
      if (sourcesByTarget.has(rel)) copy(rel);
      else if (previous.includes(rel)) mirrorDelete(rel);
    }
    lock.assert();
    writeJsonAtomic(journalPath, { ...journal, state: "done", completedAt: new Date().toISOString() });
    applying = false;
    for (const entry of fs.readdirSync(updateRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("backup-") && entry.name !== path.basename(backupDir)) {
        fs.rmSync(path.join(updateRoot, entry.name), { recursive: true, force: true });
      }
    }
    return to;
  } catch (err) {
    try {
      if (applying && lock.owns() && readJson(journalPath)?.updateToken === lock.token) {
        rollbackUpdateJournal(journalPath, { updateRoot, pluginRoot: root });
      }
    } catch (rollbackError) {
      throw new AggregateError([err, rollbackError], "Update failed and rollback could not finish.");
    } finally {
      if (paused) await onWriteFailed?.();
    }
    throw err;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (!preserveBackup) fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

export async function applyUpdate({
  pluginRoot = getPluginRoot(), env = process.env, swarmRoot = getSwarmRoot(env),
  platform = process.platform, homeDir, runningVersion, expectedVersion, bootIdOld = null,
  beforeWrite, onWriteFailed, onBeforeManifestWrite,
  launcherManaged = env.EXTERNAL_SWARM_INTERNAL_WORKER === "1" && typeof process.send === "function",
} = {}) {
  const root = realpathNativeSafe(pluginRoot);
  swarmRoot = realpathNativeSafe(swarmRoot);
  if (!path.relative(root, swarmRoot) || isStrictlyInside(root, swarmRoot)) throw new Error("Update state must be outside the plugin.");
  const lock = acquireUpdateLock(swarmRoot);
  try {
    const updateRoot = path.join(swarmRoot, "update");
    const journalPath = path.join(updateRoot, "journal.json");
    const updateDir = fs.lstatSync(updateRoot, { throwIfNoEntry: false });
    if (updateDir && !updateDir.isDirectory()) throw new Error("Update state must be a real directory.");
    const journalFile = fs.lstatSync(journalPath, { throwIfNoEntry: false });
    if (journalFile && !journalFile.isFile()) throw new Error("Update journal must be a regular file.");
    if (readJson(journalPath)?.state === "applying") {
      lock.assert();
      const recovery = rollbackUpdateJournal(journalPath, { updateRoot, pluginRoot: root });
      if (!recovery.recovered) throw blocked("RECOVERY_REQUIRED", "Cannot recover the previous update journal.");
    }
    const diskVersion = fileVersion(root);
    const from = runningVersion ?? diskVersion ?? DEFAULT_VERSION;
    const installMode = detectInstallMode(root);
    let to = diskVersion;
    let skillsSynced = [], skillsSkipped = [], hostReloadRecommended = false;
    const pending = compareSemver(diskVersion, from) > 0;
    if (!pending) {
      const gitInstall = installMode === "git" ? await inspectGitInstall(root, { env }) : null;
      if (gitInstall?.blockedReason) throw blocked(gitInstall.blockedReason);
      const state = await checkForUpdates({ pluginRoot: root, swarmRoot, env, runningVersion: from,
        force: installMode === "copy" });
      const expected = expectedVersion ?? (state.updateAvailable ? state.latestVersion : null);
      const oldHashes = Object.fromEntries(SKILL_NAMES.map((name) => [name, skillHash(path.join(root, "skills", name))]));
      const oldManifests = HOST_MANIFEST_FILES.map((rel) => hashFile(root, rel));
      if (gitInstall) {
        const { remote, branch } = gitInstall;
        try {
          lock.assert();
          await beforeWrite?.();
          await git(root, env, ["fetch", "--tags", "--", remote, branch], 60_000);
          const { stdout } = await git(root, env, ["rev-list", "--left-right", "--count", "HEAD...FETCH_HEAD"]);
          const [ahead, behind] = stdout.trim().split(/\s+/).map(Number);
          if (ahead > 0) throw blocked("DIVERGED", "Local branch is ahead of or diverged from its upstream.");
          if (!behind) throw blocked("NO_UPDATE", "Already at the upstream commit.");
          const fetched = await git(root, env, ["show", "FETCH_HEAD:package.json"]);
          let advertised;
          try { advertised = validVersion(JSON.parse(fetched.stdout)?.version); } catch { /* invalid manifest */ }
          verifyVersion(advertised, expected);
          if (!shouldOfferUpdate(from, advertised)) throw blocked("NO_UPDATE", "The upstream package is not an eligible update.");
          lock.assert();
          await git(root, env, ["merge", "--ff-only", "FETCH_HEAD"], 30_000);
          to = fileVersion(root);
          verifyVersion(to, expected);
        } catch (err) {
          await onWriteFailed?.();
          throw err;
        }
      } else {
        to = await applyCopy({ root, swarmRoot, state, env, from, expectedVersion: expected,
          lock, beforeWrite, onWriteFailed, onBeforeManifestWrite });
      }
      ({ skillsSynced, skillsSkipped } = syncSkills(root, oldHashes, { env, platform, homeDir }));
      hostReloadRecommended = skillsSynced.length > 0 || HOST_MANIFEST_FILES.some((rel, i) => hashFile(root, rel) !== oldManifests[i]);
    } else {
      const previous = readUpdateResult({ swarmRoot });
      if (previous?.to === to) {
        ({ skillsSynced, skillsSkipped, hostReloadRecommended } = previous);
      }
    }
    const receipt = { from, to, at: new Date().toISOString(), bootIdOld, installMode,
      skillsSynced, skillsSkipped, hostReloadRecommended };
    writeJsonAtomic(path.join(swarmRoot, "update-result.json"), receipt);
    return { ok: true, ...receipt, previousVersion: from, newVersion: to,
      restartRequired: !launcherManaged || env.EXTERNAL_SWARM_UPDATE_NO_RESTART === "1" };
  } finally {
    lock.release();
  }
}
