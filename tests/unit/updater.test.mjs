import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import * as mcp from "../../lib/mcp-server.mjs";
import { isolateHostContextEnv } from "../e2e/helpers/env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("2.6.0 version and bootstrap import boundaries; MCP surface stays frozen", () => {
  for (const file of ["package.json", "plugin.json", "sidecars/board/package.json"]) {
    assert.equal(JSON.parse(read(file)).version, "2.6.0", file);
  }
  assert.equal(mcp.SERVER_VERSION, "2.6.0");
  assert.match(read("lib/mcp-server.mjs"), /return "2\.6\.0"/);
  assert.equal([...read("lib/runner.mjs").matchAll(/clientInfo: \{ name: "external-swarm", version: "2\.6\.0" \}/g)].length, 2);
  assert.match(read("sidecars/board/server.mjs"), /\["\.\.\/\.\.\/package\.json", "\.\.\/\.\.\/plugin\.json", "package\.json"\]/);
  for (const [file, extra] of [["lib/update-recovery.mjs", ""], ["sidecars/board/main.mjs", "../../lib/update-recovery.mjs"]]) {
    for (const [, specifier] of read(file).matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      assert.ok(specifier.startsWith("node:") || specifier === extra, specifier);
    }
  }
  const builtinsOrUpdaterDependencies = new Set(["./paths.mjs", "./store.mjs", "./update-recovery.mjs"]);
  const checked = new Set();
  const checkDag = (file, parents = new Set()) => {
    assert.ok(!parents.has(file), "circular import: " + file);
    if (checked.has(file)) return;
    for (const [, specifier] of read(file).matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      if (file === "lib/updater.mjs") assert.ok(specifier.startsWith("node:") || builtinsOrUpdaterDependencies.has(specifier), specifier);
      if (specifier.startsWith(".") && specifier.endsWith(".mjs")) {
        checkDag(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)), new Set([...parents, file]));
      }
    }
    checked.add(file);
  };
  checkDag("sidecars/board/main.mjs");
  checkDag("sidecars/board/server.mjs");
  assert.equal(mcp.TOOL_DEFINITIONS.length, 10);
  assert.ok(mcp.TOOL_DEFINITIONS.every(({ name }) => !name.includes("update")));
});

test("SemVer and prerelease offer policy", async () => {
  const { parseSemver, compareSemver, shouldOfferUpdate } = await import("../../lib/updater.mjs");
  assert.ok(parseSemver("v2.6.0-rc.1+build"));
  for (const invalid of ["02.6.0", "2.6", "2.6.0-01", "2.6.0+"]) assert.equal(parseSemver(invalid), null);
  const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  order.slice(1).forEach((v, i) => assert.equal(compareSemver(v, order[i]), 1));
  assert.equal(compareSemver("v2.6.0+one", "2.6.0+two"), 0);
  assert.equal(shouldOfferUpdate("2.6.0", "3.0.0-rc.1"), false);
  assert.equal(shouldOfferUpdate("2.6.0-rc.1", "2.6.0-rc.2"), true);
});

async function sandbox(t) {
  const root = (fs.realpathSync.native || fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-updater-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }));
  const pluginRoot = path.join(root, "plugin");
  const swarmRoot = path.join(root, "state");
  const host = path.join(root, "host");
  const env = { ...isolateHostContextEnv(process.env), AGY_SWARM_CONSOLE_DIR: swarmRoot,
    ANTIGRAVITY_CONFIG_DIR: host, HOME: root, USERPROFILE: root, EXTERNAL_SWARM_UPDATE_CHECK: "1" };
  fs.mkdirSync(pluginRoot);
  put(pluginRoot, "package.json", JSON.stringify({ version: "2.6.0", repository: { url: "https://github.com/test-org/test-repo.git" } }));
  return { root, pluginRoot, swarmRoot, host, env };
}

function put(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

const archiveSha = "ab".repeat(20);
const releaseSha = "cd".repeat(20);
const packet = (s) => (Buffer.byteLength(s) + 4).toString(16).padStart(4, "0") + s;
const advertisement = () => packet("# service=git-upload-pack\n") + "0000" +
  packet(archiveSha + " refs/heads/main\0multi_ack\n") +
  packet(archiveSha + " refs/tags/v2.8.0\n") +
  packet(releaseSha + " refs/tags/v2.8.0^{}\n") + "0000";

async function loopback(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + server.address().port;
}

async function mockUpdate(t, sb, { version = "2.7.0", release, archive, redirectRaw = false } = {}) {
  const requests = [];
  sb.env.EXTERNAL_SWARM_UPDATE_TEST_BASE_URL = await loopback(t, (req, res) => {
    const url = req.url;
    requests.push({ url, etag: req.headers["if-none-match"] });
    if (url.startsWith("/raw/")) {
      if (redirectRaw) {
        res.writeHead(302, { location: "/never-follow" }).end();
      } else if (req.headers["if-none-match"] === '"fixture"') {
        res.writeHead(304).end();
      } else {
        res.writeHead(200, { etag: '"fixture"' }).end(JSON.stringify({ version }));
      }
    } else if (url === "/releases/latest" && release) {
      res.writeHead(302, { location: "/test-org/test-repo/releases/tag/v" + release }).end();
    } else if (url.startsWith("/info/refs?")) {
      res.end(advertisement());
    } else if (url.startsWith("/codeload/") && archive) {
      if (typeof archive === "function") archive(req, res);
      else res.end(archive);
    } else {
      res.writeHead(404).end();
    }
  });
  return requests;
}

function checksum(header) {
  header.fill(32, 148, 156);
  const sum = header.reduce((acc, byte) => acc + byte, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
}

function tarHeader(name, data = "", type = "0", mutate) {
  data = Buffer.from(data);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000777\0", 100, "ascii");
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  mutate?.(header);
  checksum(header);
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

function paxRecord(key, value) {
  const body = key + "=" + value + "\n";
  let length = Buffer.byteLength(body) + 2;
  while (Buffer.byteLength(body) + String(length).length + 1 !== length) {
    length = Buffer.byteLength(body) + String(length).length + 1;
  }
  return length + " " + body;
}

function archiveEntries(extra = [], version = "2.7.0") {
  return [
    tarHeader("pax_global_header", paxRecord("comment", archiveSha), "g"),
    tarHeader("plugin/", "", "5"),
    tarHeader("plugin/package.json", JSON.stringify({ version, repository: { url: "https://github.com/test-org/test-repo.git" } })),
    tarHeader("plugin/plugin.json", JSON.stringify({ version })),
    tarHeader("plugin/sidecars/board/main.mjs", "main"),
    ...extra,
  ];
}

const tar = (entries) => Buffer.concat([...entries, Buffer.alloc(1024)]);
const goodArchive = (extra, version) => zlib.gzipSync(tar(archiveEntries(extra, version)));
const loadUpdater = () => import("../../lib/updater.mjs");

test("cache TTL, ETag 304, release Location and peeled commit; local restart takes precedence", async (t) => {
  const { checkForUpdates, DEFAULT_CHECK_TTL_MS, applyUpdate } = await loadUpdater();
  const sb = await sandbox(t);
  const requests = await mockUpdate(t, sb, { release: "2.8.0" });
  const result = await checkForUpdates(sb);
  assert.equal(DEFAULT_CHECK_TTL_MS, 21600000);
  assert.equal(result.status, "available");
  assert.equal(result.latestVersion, "2.8.0");
  assert.equal(result.targetSha, releaseSha);
  assert.equal(requests.length, 3);
  const cached = await checkForUpdates({ ...sb, activeRunCount: 1 });
  assert.equal(cached.checkedAt, result.checkedAt);
  assert.equal(cached.blockedReason, "ACTIVE_RUNS");
  assert.equal(cached.canAutoUpdate, false);
  assert.equal(requests.length, 3);
  const checked = await checkForUpdates({ ...sb, ttlMs: 0 });
  assert.equal(checked.latestVersion, "2.8.0");
  assert.ok(checked.checkedAt >= result.checkedAt);
  assert.equal(requests[3].etag, '"fixture"');
  assert.equal(requests.length, 6);
  put(sb.pluginRoot, "package.json", JSON.stringify({ version: "2.9.0" }));
  const env = { ...sb.env, EXTERNAL_SWARM_UPDATE_CHECK: "0", EXTERNAL_SWARM_UPDATE_TEST_BASE_URL: "invalid" };
  const pending = await checkForUpdates({ ...sb, env, runningVersion: "2.6.0" });
  for (const [key, value] of Object.entries({ status: "restart_pending", updateAvailable: true,
    latestVersion: "2.9.0", currentVersion: "2.6.0", diskVersion: "2.9.0", canAutoUpdate: true })) {
    assert.equal(pending[key], value);
  }
  const receipt = await applyUpdate({ ...sb, env, runningVersion: "2.6.0", bootIdOld: "old" });
  assert.equal(receipt.restartRequired, true);
  assert.equal(receipt.to, "2.9.0");
  assert.equal(requests.length, 6);
});

test("an installed release stays the latest version when the branch manifest is older", async (t) => {
  const { checkForUpdates } = await loadUpdater();
  const sb = await sandbox(t);
  put(sb.pluginRoot, "package.json", JSON.stringify({
    version: "2.8.0", repository: { url: "https://github.com/test-org/test-repo.git" },
  }));
  const requests = await mockUpdate(t, sb, { version: "2.7.0", release: "2.8.0" });
  for (const result of [await checkForUpdates(sb), await checkForUpdates(sb)]) {
    assert.equal(result.status, "up_to_date");
    assert.equal(result.latestVersion, result.currentVersion);
    assert.equal(result.updateAvailable, false);
  }
  assert.equal(requests.length, 2);
});

test("update env is isolated and primary requests never follow redirects", async (t) => {
  const { checkForUpdates, resolveTestBaseUrl, isAutoCheckDisabled, isUpdateCheckDisabled } = await loadUpdater();
  const sb = await sandbox(t);
  for (const value of ["http://localhost:8800", "http://::1:8800", "http://[::1]:8800", "http://0.0.0.0:8800",
    "http://127.1:8800", "http://example.invalid:8800", "https://127.0.0.1:8800",
    "http://a:b@127.0.0.1:8800", "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:99999"]) {
    assert.throws(() => resolveTestBaseUrl({ EXTERNAL_SWARM_UPDATE_TEST_BASE_URL: value }), { code: "INVALID_UPDATE_URL" }, value);
  }
  for (const token of ["0", "FaLsE", "off", "NO", "Disabled"]) assert.ok(isUpdateCheckDisabled({ EXTERNAL_SWARM_UPDATE_CHECK: token }));
  assert.equal(isAutoCheckDisabled({ CI: "1" }), true);
  assert.equal(isAutoCheckDisabled({ NODE_TEST_CONTEXT: "1", EXTERNAL_SWARM_UPDATE_CHECK: "yes" }), false);
  assert.equal(isAutoCheckDisabled({ CI: "1", EXTERNAL_SWARM_UPDATE_TEST_BASE_URL: "http://127.0.0.1:80" }), false);
  const requests = await mockUpdate(t, sb, { redirectRaw: true });
  assert.deepEqual(isolateHostContextEnv({
    external_swarm_update_test_base_url: "injected", EXTERNAL_SWARM_UPDATE_OTHER: "injected",
  }), { EXTERNAL_SWARM_HOST_CONTEXT: "0", EXTERNAL_SWARM_UPDATE_CHECK: "0", EXTERNAL_SWARM_UPDATE_NO_RESTART: "1" });
  const disabled = await checkForUpdates({ ...sb, env: { ...sb.env, EXTERNAL_SWARM_UPDATE_CHECK: "0" } });
  assert.equal(disabled.status, "disabled");
  assert.equal(requests.length, 0);
  assert.equal((await checkForUpdates(sb)).status, "error");
  assert.equal(requests.length, 1);
});

test("extracts GitHub-like archives with PAX and GNU long names, excludes non-runtime and normalizes modes", async (t) => {
  const { extractTarGzSafe } = await loadUpdater();
  const sb = await sandbox(t);
  const dest = path.join(sb.root, "extract");
  const gz = goodArchive([
    tarHeader("plugin/lib/", "", "5"),
    tarHeader("plugin/lib/tool.mjs", "code"),
    tarHeader("plugin/tests/fixture", "ignore"),
    tarHeader("plugin/.github/workflows/ci.yml", "ignore"),
    tarHeader("plugin/lib/no.log", "ignore"),
    tarHeader("plugin/PaxHeader", paxRecord("path", "plugin/lib/pax-name.mjs"), "x"),
    tarHeader("plugin/placeholder", "pax"),
    tarHeader("././@LongLink", "plugin/lib/gnu-name.mjs\0", "L"),
    tarHeader("plugin/placeholder", "gnu"),
  ]);
  // GNU's conventional metadata placeholder is not a materialized archive path.
  const result = extractTarGzSafe(gz, dest, { expectedSha: archiveSha.toUpperCase() });
  assert.equal(result.version, "2.7.0");
  assert.equal(result.paxGlobalComment, archiveSha);
  assert.equal(fs.readFileSync(path.join(dest, "lib/tool.mjs"), "utf8"), "code");
  assert.equal(fs.readFileSync(path.join(dest, "lib/pax-name.mjs"), "utf8"), "pax");
  assert.equal(fs.readFileSync(path.join(dest, "lib/gnu-name.mjs"), "utf8"), "gnu");
  for (const rel of ["tests", ".github", "lib/no.log"]) assert.equal(fs.existsSync(path.join(dest, rel)), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(dest, "lib")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(dest, "lib/tool.mjs")).mode & 0o777, 0o644);
  }
  assert.throws(() => extractTarGzSafe(gz, path.join(sb.root, "mismatch"), { expectedSha: releaseSha }), { code: "TARBALL_SHA_MISMATCH" });
});

test("rejects malformed or unsafe tar records, including entries that would not be installed", async () => {
  const { parseTarEntriesSafe, extractTarGzSafe, MAX_TARBALL_UNCOMPRESSED_BYTES, MAX_TAR_ENTRIES } = await loadUpdater();
  for (const name of ["../x", "/etc/passwd", "plugin/a\\..\\..\\x", "plugin/foo:bar", "plugin/tests/CON",
    "plugin/NUL.txt", "plugin/COM1", "plugin/LPT9.js", "plugin/dir./a", "plugin/dir /a", "plugin/a//b", "other/path", "root-file"]) {
    assert.throws(() => parseTarEntriesSafe(tar(archiveEntries([tarHeader(name, "x")]))), { code: "INVALID_TARBALL" }, name);
  }
  for (const type of ["1", "2", "3", "4", "6", "K", "Z"]) {
    assert.throws(() => parseTarEntriesSafe(tar(archiveEntries([tarHeader("plugin/lib/no", "", type)]))), { code: "INVALID_TARBALL" }, type);
  }
  assert.throws(() => parseTarEntriesSafe(tar(archiveEntries([tarHeader("plugin/lib/A.mjs"), tarHeader("plugin/lib/a.mjs")]))), /Duplicate/);
  const broken = tar(archiveEntries());
  broken[0] = 80;
  assert.throws(() => parseTarEntriesSafe(broken), /checksum/);
  assert.throws(() => parseTarEntriesSafe(tar([tarHeader("plugin/lib/large", "body", "0", (h) => { h[124] = 0x80; })])), /Base-256/);
  assert.throws(() => parseTarEntriesSafe(tar([tarHeader("plugin/file", "body", "0", (h) => h.write("8", 124))])), /octal/);
  assert.throws(() => parseTarEntriesSafe(tar(archiveEntries()).subarray(0, 20)), /Truncated tar header/);
  assert.throws(() => parseTarEntriesSafe(tarHeader("plugin/file", "body").subarray(0, 515)), /Truncated tar payload/);
  assert.throws(() => parseTarEntriesSafe(tar(archiveEntries(Array.from({ length: MAX_TAR_ENTRIES }, (_, i) =>
    tarHeader("plugin/lib/" + i))))), { code: "TARBALL_TOO_LARGE" });
  const bomb = zlib.gzipSync(Buffer.alloc(MAX_TARBALL_UNCOMPRESSED_BYTES + 1));
  assert.throws(() => extractTarGzSafe(bomb, "unused"), { code: "TARBALL_TOO_LARGE" });
});

test("aborts a streamed download as soon as it crosses 20 MiB", async (t) => {
  const { applyUpdate, MAX_TARBALL_DOWNLOAD_BYTES } = await loadUpdater();
  const sb = await sandbox(t);
  let sent = 0;
  let downloadedToEnd = false;
  await mockUpdate(t, sb, { archive(_req, res) {
    const chunk = Buffer.alloc(1024 * 256);
    res.on("error", () => {});
    const send = () => {
      if (res.destroyed) return;
      if (sent > MAX_TARBALL_DOWNLOAD_BYTES * 2) { downloadedToEnd = true; res.end(); return; }
      sent += chunk.length;
      if (res.write(chunk)) setImmediate(send);
      else res.once("drain", () => setImmediate(send));
    };
    send();
  } });
  await assert.rejects(applyUpdate(sb), { code: "TARBALL_TOO_LARGE" });
  assert.ok(sent > MAX_TARBALL_DOWNLOAD_BYTES);
  assert.equal(downloadedToEnd, false);
});

test("copy update journals writes before mutation, commits manifests last, and preserves modified skills", async (t) => {
  const { applyUpdate, ackUpdateResult, readUpdateResult, MANIFEST_FILES } = await loadUpdater();
  const sb = await sandbox(t);
  const inPlugin = (rel) => path.join(sb.pluginRoot, rel);
  const oldPackage = fs.readFileSync(inPlugin("package.json"), "utf8");
  put(sb.pluginRoot, "lib/tool.mjs", "old");
  put(sb.pluginRoot, "lib/Case.mjs", "previous case");
  const caseSensitiveFs = !fs.existsSync(inPlugin("lib/case.mjs"));
  put(sb.pluginRoot, "lib/obsolete/nested.mjs", "remove me");
  put(sb.pluginRoot, "lib/cache.log", "leave me");
  put(sb.pluginRoot, "skills/external-swarm/instructions.txt", "before");
  put(sb.pluginRoot, "skills/delegate-claude-codex/instructions.txt", "before");
  put(sb.pluginRoot, "plugin.json", '{"version":"2.6.0"}');
  put(sb.pluginRoot, "hooks.json", '{"state":"old"}');
  put(sb.host, "skills/external-swarm/instructions.txt", "before");
  put(sb.host, "skills/delegate-claude-codex/instructions.txt", "custom");
  const config = put(sb.host, "config.json", '{"unchanged":true}');
  put(sb.swarmRoot, "update/backup-old/file", "old backup");
  const requests = await mockUpdate(t, sb, { archive: goodArchive([
    tarHeader("plugin/lib/tool.mjs", "new"),
    tarHeader("plugin/lib/case.mjs", "new case"),
    tarHeader("plugin/lib/fresh.mjs", "fresh"),
    tarHeader("plugin/hooks.json", '{"state":"new"}'),
    tarHeader("plugin/sidecars/board/sidecar.json", "{}"),
    tarHeader("plugin/skills/external-swarm/instructions.txt", "after"),
    tarHeader("plugin/skills/delegate-claude-codex/instructions.txt", "after"),
  ]) });
  const journalFile = path.join(sb.swarmRoot, "update", "journal.json");
  const journalAt = () => JSON.parse(fs.readFileSync(journalFile, "utf8"));
  let beforeWrite = 0, beforeManifest = 0;
  const result = await applyUpdate({
    ...sb, bootIdOld: "old-boot",
    beforeWrite() {
      beforeWrite++;
      assert.equal(fs.readFileSync(inPlugin("lib/tool.mjs"), "utf8"), "old");
      assert.equal(fs.existsSync(journalFile), false);
    },
    onBeforeManifestWrite() {
      beforeManifest++;
      assert.equal(fs.readFileSync(inPlugin("package.json"), "utf8"), oldPackage);
      assert.equal(fs.readFileSync(inPlugin("hooks.json"), "utf8"), '{"state":"old"}');
      assert.equal(fs.readFileSync(inPlugin("lib/tool.mjs"), "utf8"), "new");
      assert.equal(journalAt().state, "applying");
      if (caseSensitiveFs) {
        assert.deepEqual(journalAt().deleted, ["lib/Case.mjs", "lib/obsolete/nested.mjs"]);
        assert.equal(fs.existsSync(inPlugin("lib/Case.mjs")), false);
      } else {
        assert.deepEqual(journalAt().deleted, ["lib/obsolete/nested.mjs"]);
      }
      assert.equal(journalAt().written.some((rel) => MANIFEST_FILES.includes(rel)), false);
    },
  });
  assert.equal(beforeWrite, 1);
  assert.equal(beforeManifest, 1);
  assert.equal(result.ok, true);
  assert.equal(result.previousVersion, "2.6.0");
  assert.equal(result.newVersion, "2.7.0");
  assert.deepEqual(result.skillsSynced, ["external-swarm"]);
  assert.deepEqual(result.skillsSkipped, ["delegate-claude-codex (modified)"]);
  assert.equal(result.hostReloadRecommended, true);
  assert.equal(result.restartRequired, true);
  assert.equal(fs.readFileSync(path.join(sb.host, "skills/external-swarm/instructions.txt"), "utf8"), "after");
  assert.equal(fs.readFileSync(path.join(sb.host, "skills/delegate-claude-codex/instructions.txt"), "utf8"), "custom");
  assert.equal(fs.readFileSync(config, "utf8"), '{"unchanged":true}');
  assert.equal(fs.readFileSync(inPlugin("lib/cache.log"), "utf8"), "leave me");
  assert.equal(fs.readFileSync(inPlugin("lib/case.mjs"), "utf8"), "new case");
  if (caseSensitiveFs) assert.equal(fs.existsSync(inPlugin("lib/Case.mjs")), false);
  assert.equal(fs.existsSync(inPlugin("lib/obsolete")), false);
  assert.ok(requests.some(({ url }) => url === "/codeload/test-org/test-repo/tar.gz/" + archiveSha));
  const journal = journalAt();
  assert.equal(journal.state, "done");
  assert.deepEqual(journal.written.slice(-4), MANIFEST_FILES);
  assert.equal(path.dirname(journal.stagingDir), path.join(sb.swarmRoot, "update"));
  assert.equal(path.dirname(journal.backupDir), path.join(sb.swarmRoot, "update"));
  assert.equal(fs.existsSync(journal.stagingDir), false);
  assert.deepEqual(fs.readdirSync(path.join(sb.swarmRoot, "update")).sort(), [path.basename(journal.backupDir), "journal.json"].sort());
  assert.ok(fs.readdirSync(sb.pluginRoot, { recursive: true }).every((rel) => !/\.(?:tmp|bak)$/i.test(rel)));
  assert.equal(readUpdateResult(sb).bootIdOld, "old-boot");
  ackUpdateResult(sb);
  assert.equal(readUpdateResult(sb), null);
});

test("copy update falls back when atomic launcher replacement crosses volumes", async (t) => {
  const { applyUpdate } = await loadUpdater();
  const sb = await sandbox(t);
  const launcher = put(sb.pluginRoot, "sidecars/board/main.mjs", "old launcher");
  const linked = path.join(sb.root, "linked-launcher.mjs");
  fs.linkSync(launcher, linked);
  await mockUpdate(t, sb, { archive: goodArchive() });

  const updateRoot = path.join(sb.swarmRoot, "update");
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (file, ...args) => {
    const stat = statSync(file, ...args);
    if (file === updateRoot && stat) stat.dev = -1;
    return stat;
  });
  const renameSync = fs.renameSync;
  let launcherRenames = 0;
  t.mock.method(fs, "renameSync", (source, target) => {
    if (target === launcher) {
      launcherRenames++;
      throw Object.assign(new Error("cross-volume rename"), { code: "EXDEV" });
    }
    return renameSync(source, target);
  });

  const result = await applyUpdate(sb);
  assert.equal(result.newVersion, "2.7.0");
  assert.equal(launcherRenames, 1);
  assert.equal(fs.readFileSync(launcher, "utf8"), "main");
  assert.equal(fs.readFileSync(linked, "utf8"), "old launcher");
});

test("failure before manifest copy rolls back replaced, created and mirror-deleted runtime paths", async (t) => {
  const { applyUpdate, readUpdateResult } = await loadUpdater();
  const sb = await sandbox(t);
  const tool = put(sb.pluginRoot, "lib/tool.mjs", "before");
  const obsolete = put(sb.pluginRoot, "lib/gone/obsolete.mjs", "before");
  const launcher = put(sb.pluginRoot, "sidecars/board/main.mjs", "old launcher");
  await mockUpdate(t, sb, { archive: goodArchive([
    tarHeader("plugin/lib/tool.mjs", "after"),
    tarHeader("plugin/lib/new/created.mjs", "after"),
  ]) });
  let resumed = 0;
  await assert.rejects(applyUpdate({
    ...sb, onBeforeManifestWrite() {
      assert.equal(fs.readFileSync(tool, "utf8"), "after");
      assert.equal(fs.readFileSync(launcher, "utf8"), "main");
      assert.equal(fs.existsSync(obsolete), false);
      throw new Error("fixture write failure");
    }, onWriteFailed() { resumed++; },
  }), /fixture write failure/);
  assert.equal(resumed, 1);
  assert.equal(fs.readFileSync(tool, "utf8"), "before");
  assert.equal(fs.readFileSync(obsolete, "utf8"), "before");
  assert.equal(fs.readFileSync(launcher, "utf8"), "old launcher");
  assert.equal(fs.existsSync(path.join(sb.pluginRoot, "lib/new")), false);
  const journal = JSON.parse(fs.readFileSync(path.join(sb.swarmRoot, "update/journal.json"), "utf8"));
  assert.equal(journal.state, "rolled_back");
  assert.equal(journal.recoveredOnBoot, false);
  assert.equal(fs.existsSync(journal.stagingDir), false);
  assert.equal(readUpdateResult(sb), null);
});

test("copy rejects an archive that would delete the installed worker or recovery entry", async (t) => {
  const { applyUpdate } = await loadUpdater();
  const sb = await sandbox(t);
  const worker = put(sb.pluginRoot, "sidecars/board/server.mjs", "old worker");
  const recovery = put(sb.pluginRoot, "lib/update-recovery.mjs", "old recovery");
  await mockUpdate(t, sb, { archive: goodArchive() });
  await assert.rejects(applyUpdate(sb), { code: "INVALID_TARBALL" });
  assert.equal(fs.readFileSync(worker, "utf8"), "old worker");
  assert.equal(fs.readFileSync(recovery, "utf8"), "old recovery");
  assert.equal(fs.existsSync(path.join(sb.swarmRoot, "update/journal.json")), false);
});

test("boot recovery replays a crash journal safely and matches the common state-root resolver", async (t) => {
  const { recoverInterruptedUpdate, resolveSwarmRootStandalone } = await import("../../lib/update-recovery.mjs");
  const { getSwarmRoot } = await import("../../lib/paths.mjs");
  const sb = await sandbox(t);
  for (const platform of ["linux", "darwin", "win32"]) {
    for (const env of [{}, { LOCALAPPDATA: sb.root }, { XDG_STATE_HOME: sb.root }, { AGY_SWARM_CONSOLE_DIR: sb.root }]) {
      assert.equal(resolveSwarmRootStandalone(env, platform, sb.root), getSwarmRoot(env, platform, sb.root));
    }
  }
  assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: false, reason: "none" });
  const backupDir = path.join(sb.swarmRoot, "update", "backup-old");
  put(backupDir, "lib/replaced.mjs", "original");
  put(backupDir, "lib/deleted.mjs", "gone");
  const replaced = put(sb.pluginRoot, "lib/replaced.mjs", "touched");
  const added = put(sb.pluginRoot, "lib/new/added.mjs", "new");
  const journal = { state: "applying", from: "2.6.0", to: "2.7.0", pluginRoot: sb.pluginRoot,
    backupDir, written: ["lib/replaced.mjs", "lib/new/added.mjs"], deleted: ["lib/deleted.mjs"] };
  const journalFile = put(sb.swarmRoot, "update/journal.json", "corrupt");
  assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: false, reason: "none" });
  fs.writeFileSync(journalFile, JSON.stringify({ ...journal, written: [...journal.written, "../escape"] }));
  assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: false, reason: "none" });
  assert.equal(fs.readFileSync(replaced, "utf8"), "touched");
  const outside = path.join(sb.root, "outside");
  put(outside, "untouched.mjs", "outside");
  fs.symlinkSync(outside, path.join(sb.pluginRoot, "lib", "linked"), process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(journalFile, JSON.stringify({ ...journal, written: [...journal.written, "lib/linked/untouched.mjs"] }));
  assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: false, reason: "none" });
  assert.equal(fs.readFileSync(path.join(outside, "untouched.mjs"), "utf8"), "outside");
  assert.equal(fs.readFileSync(replaced, "utf8"), "touched");
  fs.writeFileSync(journalFile, JSON.stringify(journal));
  assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: true, from: "2.6.0", to: "2.7.0", restoredCount: 2, removedCount: 1 });
  assert.equal(fs.readFileSync(replaced, "utf8"), "original");
  assert.equal(fs.existsSync(added), false);
  assert.equal(fs.readFileSync(path.join(sb.pluginRoot, "lib/deleted.mjs"), "utf8"), "gone");
  const rolled = JSON.parse(fs.readFileSync(journalFile, "utf8"));
  assert.ok(Number.isFinite(Date.parse(rolled.rolledBackAt)));
  assert.equal(rolled.recoveredOnBoot, true);
  assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: false, state: "rolled_back" });
});

test("boot recovery canonicalizes native realpath across aliased roots and Windows 8.3-like divergence", async (t) => {
  const { recoverInterruptedUpdate } = await import("../../lib/update-recovery.mjs");
  const sb = await sandbox(t);
  const realBase = path.join(sb.root, "real-base");
  const aliasBase = path.join(sb.root, "alias-base");
  fs.mkdirSync(realBase, { recursive: true });
  fs.symlinkSync(realBase, aliasBase, process.platform === "win32" ? "junction" : "dir");

  const runScenario = ({ id, journalBase, callBase, simulateNonNativeRealpath = false }) => {
    const realPlugin = path.join(realBase, "plugin-" + id);
    const realSwarm = path.join(realBase, "state-" + id);
    const journalPlugin = path.join(journalBase, "plugin-" + id);
    const journalSwarm = path.join(journalBase, "state-" + id);
    const callPlugin = path.join(callBase, "plugin-" + id);
    const callSwarm = path.join(callBase, "state-" + id);

    const backupDir = path.join(journalSwarm, "update", "backup-" + id);
    const stagingDir = path.join(journalSwarm, "update", "staging-" + id);
    put(backupDir, "lib/replaced.mjs", "original");
    put(backupDir, "lib/deleted.mjs", "restored");
    put(stagingDir, "lib/staged.mjs", "temp");
    const replaced = put(realPlugin, "lib/replaced.mjs", "mutated");
    const added = put(realPlugin, "lib/new/added.mjs", "created");
    const journalFile = put(realSwarm, "update/journal.json", JSON.stringify({
      state: "applying", from: "2.6.0", to: "2.7.0",
      pluginRoot: journalPlugin, backupDir, stagingDir,
      written: ["lib/replaced.mjs", "lib/new/added.mjs"],
      deleted: ["lib/deleted.mjs"],
    }));

    const originalRealpathSync = fs.realpathSync;
    const stubbed = simulateNonNativeRealpath && typeof originalRealpathSync.native === "function";
    if (stubbed) {
      // Simulate Windows 8.3 short paths where fs.realpathSync leaves an alias unexpanded
      // while fs.realpathSync.native resolves to the canonical path.
      const stub = (target) => path.resolve(target);
      stub.native = originalRealpathSync.native;
      fs.realpathSync = stub;
    }
    try {
      assert.deepEqual(
        recoverInterruptedUpdate({ swarmRoot: callSwarm, pluginRoot: callPlugin }),
        { recovered: true, from: "2.6.0", to: "2.7.0", restoredCount: 2, removedCount: 1 },
      );
    } finally {
      if (stubbed) fs.realpathSync = originalRealpathSync;
    }
    assert.equal(fs.readFileSync(replaced, "utf8"), "original");
    assert.equal(fs.existsSync(added), false);
    assert.equal(fs.readFileSync(path.join(realPlugin, "lib/deleted.mjs"), "utf8"), "restored");
    assert.equal(fs.existsSync(path.join(realSwarm, "update", "staging-" + id)), false);
    assert.equal(JSON.parse(fs.readFileSync(journalFile, "utf8")).state, "rolled_back");
  };

  runScenario({ id: "alias-call", journalBase: realBase, callBase: aliasBase, simulateNonNativeRealpath: true });
  runScenario({ id: "alias-journal", journalBase: aliasBase, callBase: realBase, simulateNonNativeRealpath: true });

  // A direct symlink at backupDir inside updateRoot must still be rejected even when targeting another dir inside updateRoot.
  const secPlugin = path.join(realBase, "plugin-sec");
  const secSwarm = path.join(realBase, "state-sec");
  const realBackup = path.join(secSwarm, "update", "backup-real");
  const symBackup = path.join(secSwarm, "update", "backup-sym");
  put(realBackup, "lib/replaced.mjs", "original");
  const secReplaced = put(secPlugin, "lib/replaced.mjs", "mutated");
  fs.mkdirSync(path.dirname(symBackup), { recursive: true });
  fs.symlinkSync(realBackup, symBackup, process.platform === "win32" ? "junction" : "dir");
  put(secSwarm, "update/journal.json", JSON.stringify({
    state: "applying", from: "2.6.0", to: "2.7.0",
    pluginRoot: secPlugin, backupDir: symBackup,
    written: ["lib/replaced.mjs"], deleted: [],
  }));
  assert.deepEqual(recoverInterruptedUpdate({ swarmRoot: secSwarm, pluginRoot: secPlugin }), { recovered: false, reason: "none" });
  assert.equal(fs.readFileSync(secReplaced, "utf8"), "mutated");
});

for (const timestamp of ["createdAt", "mtime"]) {
  test("boot recovery ignores a live PID after the lock's " + timestamp + " expires", async (t) => {
    const { recoverInterruptedUpdate } = await import("../../lib/update-recovery.mjs");
    const sb = await sandbox(t);
    const backupDir = path.join(sb.swarmRoot, "update", "backup-old");
    const rel = "lib/replaced.mjs";
    put(backupDir, rel, "original");
    const replaced = put(sb.pluginRoot, rel, "partial update");
    put(sb.swarmRoot, "update/journal.json", JSON.stringify({
      state: "applying", from: "2.6.0", to: "2.7.0", pluginRoot: sb.pluginRoot,
      backupDir, written: [rel], deleted: [],
    }));
    const lock = { pid: process.pid, ...(timestamp === "createdAt" ? { createdAt: Date.now() } : {}) };
    const lockFile = put(sb.swarmRoot, "update.lock", JSON.stringify(lock));
    assert.deepEqual(recoverInterruptedUpdate(sb), { recovered: false, reason: "update_in_progress" });
    assert.equal(fs.readFileSync(replaced, "utf8"), "partial update");

    const expired = Date.now() - 181_000;
    if (timestamp === "createdAt") fs.writeFileSync(lockFile, JSON.stringify({ ...lock, createdAt: expired }));
    else fs.utimesSync(lockFile, new Date(expired), new Date(expired));
    assert.deepEqual(recoverInterruptedUpdate(sb),
      { recovered: true, from: "2.6.0", to: "2.7.0", restoredCount: 1, removedCount: 0 });
    assert.equal(fs.readFileSync(replaced, "utf8"), "original");
  });
}

test("cross-process lock rejects a live holder and reclaims expired or dead locks", async (t) => {
  const { UPDATE_LOCK_STALE_MS, applyUpdate } = await loadUpdater();
  const sb = await sandbox(t);
  const lockFile = put(sb.swarmRoot, "update.lock", JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "live" }));
  const options = { ...sb, runningVersion: "2.5.0" };
  await assert.rejects(applyUpdate(options), { code: "UPDATE_IN_PROGRESS", status: 409 });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() - UPDATE_LOCK_STALE_MS - 1, token: "old" }));
  assert.equal((await applyUpdate(options)).newVersion, "2.6.0");
  const dead = await promisify(execFile)(process.execPath, ["-p", "process.pid"]);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: Number(dead.stdout.trim()), createdAt: Date.now(), token: "dead" }));
  assert.equal((await applyUpdate(options)).newVersion, "2.6.0");
  assert.equal(fs.existsSync(lockFile), false);
});

function gitCommand(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Swarm Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + path.join(cwd, "empty-hooks"), ...args], {
    cwd, windowsHide: true, shell: false, timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function gitFixture(t) {
  const sb = await sandbox(t);
  const remote = path.join(sb.root, "remote.git");
  const local = path.join(sb.root, "local");
  gitCommand(sb.root, "init", "--bare", remote);
  gitCommand(sb.pluginRoot, "init", "-b", "release/channel");
  gitCommand(sb.pluginRoot, "add", ".");
  gitCommand(sb.pluginRoot, "commit", "-m", "initial fixture");
  gitCommand(sb.pluginRoot, "remote", "add", "mirror", remote);
  gitCommand(sb.pluginRoot, "push", "-u", "mirror", "release/channel");
  gitCommand(sb.root, "clone", "--origin", "mirror", "--branch", "release/channel", remote, local);
  gitCommand(local, "branch", "-m", "local-channel");
  put(sb.pluginRoot, "package.json", fs.readFileSync(path.join(sb.pluginRoot, "package.json"), "utf8").replace("2.6.0", "2.7.0"));
  gitCommand(sb.pluginRoot, "commit", "-am", "upstream update");
  gitCommand(sb.pluginRoot, "push", "mirror", "release/channel");
  sb.pluginRoot = local;
  const requests = await mockUpdate(t, sb);
  return { ...sb, requests };
}

test("Git inspects a custom upstream without fetching and fast-forwards a slash branch", async (t) => {
  const { applyUpdate, checkForUpdates, detectInstallMode, inspectGitInstall, parseGitHubRepoUrl } = await loadUpdater();
  const sb = await gitFixture(t);
  assert.equal(detectInstallMode(sb.pluginRoot), "git");
  for (const url of ["https://github.com/owner/repo.git", "git@github.com:owner/repo", "ssh://git@github.com/owner/repo.git"]) {
    assert.deepEqual(parseGitHubRepoUrl(url), { owner: "owner", repo: "repo" });
  }
  assert.equal(parseGitHubRepoUrl("https://github.com/../repo"), null);
  const before = gitCommand(sb.pluginRoot, "rev-parse", "mirror/release/channel");
  put(sb.pluginRoot, "untracked.txt", "not a dirty tracked worktree");
  const info = await inspectGitInstall(sb.pluginRoot, sb);
  assert.equal(info.remote, "mirror");
  assert.equal(info.branch, "release/channel");
  assert.equal(info.localBranch, "local-channel");
  assert.equal(info.blockedReason, null);
  assert.equal(info.localSha, before);
  const checked = await checkForUpdates(sb);
  assert.equal(checked.latestVersion, "2.7.0");
  assert.equal(sb.requests[0].url, "/raw/test-org/test-repo/release/channel/package.json");
  assert.equal(gitCommand(sb.pluginRoot, "rev-parse", "mirror/release/channel"), before);
  const failingProbe = { ...sb, env: { ...sb.env } };
  const failures = await mockUpdate(t, failingProbe, { redirectRaw: true });
  const fallback = await checkForUpdates({ ...failingProbe, force: true });
  assert.equal(fallback.status, "unknown");
  assert.match(fallback.diagnostic, /reachable via Git/);
  assert.match(fallback.targetSha, /^[a-f0-9]{40}$/);
  assert.equal(failures.length, 1);
  assert.equal(gitCommand(sb.pluginRoot, "rev-parse", "mirror/release/channel"), before);
  const result = await applyUpdate(sb);
  assert.equal(result.installMode, "git");
  assert.equal(result.to, "2.7.0");
  assert.equal(result.hostReloadRecommended, false);
  assert.ok(fs.existsSync(path.join(sb.pluginRoot, "untracked.txt")));
  assert.equal(sb.requests.some(({ url }) => url.startsWith("/codeload")), false);
});

test("Git blocks dirty, diverged, detached, no upstream, non-GitHub and missing Git without falling back", async (t) => {
  const { applyUpdate, inspectGitInstall, checkForUpdates } = await loadUpdater();
  const sb = await gitFixture(t);
  const dir = sb.pluginRoot;
  const envWithoutOverride = { ...sb.env };
  delete envWithoutOverride.EXTERNAL_SWARM_UPDATE_TEST_BASE_URL;
  assert.equal((await inspectGitInstall(dir, { env: envWithoutOverride })).blockedReason, "NON_GITHUB");
  const quiet = await checkForUpdates({ ...sb, env: envWithoutOverride });
  assert.equal(quiet.status, "blocked");
  assert.equal(sb.requests.length, 0);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected HTTP request"); });
  try {
    const manual = await checkForUpdates({ ...sb, env: envWithoutOverride, force: true });
    assert.equal(manual.status, "blocked");
    assert.equal(manual.blockedReason, "NON_GITHUB");
    assert.equal(manual.canAutoUpdate, false);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    fetch.mock.restore();
  }
  await assert.rejects(applyUpdate({ ...sb, env: envWithoutOverride }), { code: "NON_GITHUB" });
  const missing = Object.fromEntries(Object.entries(sb.env).filter(([key]) => !/^path$/i.test(key)));
  missing.PATH = path.join(sb.root, "missing");
  assert.equal((await inspectGitInstall(dir, { env: missing })).blockedReason, "GIT_UNAVAILABLE");
  await assert.rejects(applyUpdate({ ...sb, env: missing }), { code: "GIT_UNAVAILABLE" });
  gitCommand(dir, "switch", "--detach");
  await assert.rejects(applyUpdate(sb), { code: "DETACHED_HEAD" });
  gitCommand(dir, "switch", "local-channel");
  gitCommand(dir, "branch", "--unset-upstream");
  await assert.rejects(applyUpdate(sb), { code: "NO_UPSTREAM" });
  gitCommand(dir, "branch", "--set-upstream-to=mirror/release/channel");
  fs.appendFileSync(path.join(dir, "package.json"), "\n");
  const dirty = await checkForUpdates(sb);
  assert.equal(dirty.blockedReason, "DIRTY_WORKTREE");
  assert.equal(dirty.canAutoUpdate, false);
  assert.equal(dirty.updateAvailable, true);
  await assert.rejects(applyUpdate(sb), { code: "DIRTY_WORKTREE" });
  gitCommand(dir, "restore", "package.json");
  put(dir, "local-commit.txt", "a locally committed change");
  gitCommand(dir, "add", "local-commit.txt");
  gitCommand(dir, "commit", "-m", "local divergence");
  let resumed = false;
  await assert.rejects(applyUpdate({ ...sb, onWriteFailed() { resumed = true; } }),
    { code: "DIVERGED", status: 409 });
  assert.equal(resumed, true);
  assert.equal(sb.requests.some(({ url }) => url.startsWith("/codeload")), false);
});

test("Git does not merge an ineligible prerelease even when remote version checks are disabled", async (t) => {
  const { applyUpdate } = await loadUpdater();
  const sb = await gitFixture(t);
  const origin = path.join(sb.root, "plugin");
  put(origin, "package.json", '{"version":"2.9.0-rc.1"}');
  gitCommand(origin, "commit", "-am", "prerelease");
  gitCommand(origin, "push", "mirror", "release/channel");
  const before = gitCommand(sb.pluginRoot, "rev-parse", "HEAD");
  await assert.rejects(applyUpdate({ ...sb, env: { ...sb.env, EXTERNAL_SWARM_UPDATE_CHECK: "0" } }), { code: "NO_UPDATE" });
  assert.equal(gitCommand(sb.pluginRoot, "rev-parse", "HEAD"), before);
});

test("delegate CLI checks and applies using JSON without changing the source checkout", async (t) => {
  const { RUNTIME_DIRS, RUNTIME_FILES } = await loadUpdater();
  const sb = await sandbox(t);
  for (const rel of [...RUNTIME_FILES, ...RUNTIME_DIRS]) {
    fs.cpSync(path.join(root, rel), path.join(sb.pluginRoot, rel), { recursive: true, force: false });
  }
  for (const rel of ["lib/update-recovery.mjs", "sidecars/board/server.mjs"]) assert.ok(fs.existsSync(path.join(sb.pluginRoot, rel)));
  const requests = await mockUpdate(t, sb, { archive: goodArchive([
    tarHeader("plugin/lib/update-recovery.mjs", read("lib/update-recovery.mjs")),
    tarHeader("plugin/sidecars/board/server.mjs", read("sidecars/board/server.mjs")),
  ]) });
  const script = path.join(sb.pluginRoot, "scripts", "delegate.mjs");
  const run = async (flag) => JSON.parse((await promisify(execFile)(process.execPath, [script, flag, "--json"], {
    env: sb.env, windowsHide: true, shell: false, timeout: 15000,
  })).stdout);
  const checked = await run("--check-update");
  assert.equal(checked.ok, true);
  assert.equal(checked.latestVersion, "2.7.0");
  const applied = await run("--update");
  assert.equal(applied.ok, true);
  assert.equal(applied.newVersion, "2.7.0");
  assert.equal(applied.restartRequired, true);
  assert.ok(requests.some(({ url }) => url.startsWith("/codeload/")));
  assert.equal(JSON.parse(read("package.json")).version, "2.6.0");
});
