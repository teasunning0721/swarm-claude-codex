import assert from "node:assert/strict";
import { isolateHostContextEnv } from "../e2e/helpers/env.mjs";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as store from "../../lib/store.mjs";
import { RUNTIME_DIRS, RUNTIME_FILES } from "../../lib/updater.mjs";
import { findBrowserBin, launchCdp } from "../e2e/helpers/cdp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const SIDECAR_MAIN = path.join(PLUGIN_ROOT, "sidecars", "board", "main.mjs");
const LIVE_SIDECAR_PORT = 3846;

const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);

function withSandboxCleanup(t, sb) {
  const closers = [];
  t.after(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      try {
        await fn();
      } catch {
        // Best-effort teardown before removing temp dir
      }
    }
    sb.cleanup();
  });
  return (fn) => {
    closers.push(fn);
  };
}

function createTempSandbox(prefix = "ext-swarm-m3-") {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const swarmDir = path.join(root, "swarm");
  const runsDir = path.join(swarmDir, "runs");
  const binDir = path.join(root, "bin");
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  const localAppData = path.join(root, "localappdata");
  const xdgState = path.join(root, "xdgstate");

  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });

  const env = {
    ...isolateHostContextEnv(process.env),
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    XDG_STATE_HOME: xdgState,
    ANTIGRAVITY_CONFIG_DIR: path.join(home, "antigravity"),
    AGY_SWARM_CONSOLE_DIR: swarmDir,
  };
  delete env.CLAUDE_BIN;
  delete env.CODEX_BIN;
  // An isolated board must not inherit the invoking agent's run or conversation.
  for (const key of ["EXTERNAL_SWARM_PARENT_RUN_ID", "EXTERNAL_SWARM_ROOT_RUN_ID",
    "EXTERNAL_SWARM_CONVERSATION_ID", "EXTERNAL_SWARM_CALLER", "ANTIGRAVITY_CONVERSATION_ID",
    "AGY_DELEGATION_DEPTH"]) delete env[key];

  function cleanup() {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // Best-effort cleanup on Windows when transient handles linger
    }
  }

  return { root, swarmDir, runsDir, binDir, cwd, env, cleanup };
}

function createCliStub(binDir, name, {
  agent = "claude",
  sessionId = "sess-stub-1",
  responseText = "STUB_OK",
  sleepMs = 0,
  exitCode = 0,
} = {}) {
  const implPath = path.join(binDir, `${name}.impl.mjs`);
  const implSource = `
import process from "node:process";

const cfg = ${JSON.stringify({ agent, sessionId, responseText, sleepMs, exitCode })};
let stdinData = "";
if (!process.stdin.isTTY) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) stdinData += chunk;
}
const allArgs = process.argv.slice(2).join(" ") + " " + stdinData;
const sleepMatch = allArgs.match(/__STUB_SLEEP_MS__=(\\d+)/);
const waitMs = sleepMatch ? Number.parseInt(sleepMatch[1], 10) : cfg.sleepMs;

if (cfg.agent === "claude") {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: cfg.sessionId, model: "claude-sonnet-stub" }));
  console.log(JSON.stringify({
    type: "assistant",
    message: {
      model: "claude-sonnet-stub",
      content: [
        { type: "thinking", thinking: "Analyzing stub request" },
        { type: "tool_use", id: "tool_1", name: "Read", input: { path: "index.mjs" } },
        { type: "text", text: cfg.responseText },
      ],
    },
  }));
} else {
  console.log(JSON.stringify({ type: "thread.started", thread_id: cfg.sessionId }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "Codex stub thinking" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: cfg.responseText } }));
}

if (waitMs > 0) {
  await new Promise((r) => setTimeout(r, waitMs));
}

if (cfg.agent === "claude") {
  console.log(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: cfg.exitCode !== 0,
    result: cfg.responseText,
    session_id: cfg.sessionId,
    total_cost_usd: 0.0012,
    usage: { input_tokens: 120, output_tokens: 45 },
  }));
} else {
  console.log(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 100, output_tokens: 40 },
  }));
}
process.exit(cfg.exitCode);
`;
  fs.writeFileSync(implPath, implSource, "utf8");

  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${implPath}" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }

  const shPath = path.join(binDir, name);
  fs.writeFileSync(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${implPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return shPath;
}

function killPidTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function seedRun(runsDir, metaOverrides = {}, events = []) {
  const now = Date.now();
  const runId = metaOverrides.runId || `seed_${crypto.randomBytes(4).toString("hex")}`;
  const dir = path.join(runsDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  const meta = {
    runId,
    agent: "claude",
    model: "claude-sonnet-stub",
    resolvedModel: "claude-sonnet-stub",
    effort: "",
    mode: "readonly",
    cwd: runsDir,
    title: `Seed ${runId}`,
    prompt: "Seeded prompt",
    resume: "",
    status: "done",
    pid: null,
    parentPid: null,
    parentRunId: null,
    rootRunId: runId,
    caller: "antigravity",
    callerRunId: null,
    depth: 0,
    childRunIds: [],
    mcpInjected: true,
    sessionId: `sess-${runId}`,
    startedAt: now - 5000,
    updatedAt: now - 1000,
    finishedAt: now - 500,
    durationMs: 4500,
    exitCode: 0,
    timedOut: false,
    eventCount: events.length,
    toolCount: events.filter((e) => e.kind === "tool").length,
    usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50, reasoningTokens: 0 },
    costUsd: 0.002,
    lastEvent: "Completed",
    finalTextPreview: "Completed",
    stderrTail: "",
    ...metaOverrides,
  };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  const lines = events.map((ev, idx) =>
    JSON.stringify({ ts: now - 4000 + idx * 100, kind: "text", label: "MSG", text: "", ...ev }),
  );
  fs.writeFileSync(path.join(dir, "events.jsonl"), lines.length ? `${lines.join("\n")}\n` : "", "utf8");
  return meta;
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 80, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function startIsolatedSidecar({
  swarmDir,
  baseEnv,
  extraEnv = {},
  token = crypto.randomBytes(10).toString("hex"),
  entry = SIDECAR_MAIN,
} = {}) {
  const childEnv = {
    ...baseEnv,
    ...extraEnv,
    AGY_SWARM_CONSOLE_DIR: swarmDir,
    ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
    EXTERNAL_SWARM_PORT: "0",
    PORT: "0",
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
  };

  async function spawnOnce() {
    const child = spawn(process.execPath, [entry], {
      cwd: path.dirname(entry),
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let exited = false;

    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (child.pid) killPidTree(child.pid);
        reject(new Error(`Sidecar timeout. stdout=${stdout} stderr=${stderr}`));
      }, 8000);
      timer.unref();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (c) => {
        stdout += c;
        const m = stdout.match(/\[sidecar\]\s+listening on\s+127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number.parseInt(m[1], 10));
        }
      });
      child.stderr.on("data", (c) => { stderr += c; });
      child.on("close", (code) => {
        exited = true;
        clearTimeout(timer);
        reject(new Error(`Sidecar exited ${code}. stderr=${stderr}`));
      });
    });

    child.on("close", () => { exited = true; });

    async function stop() {
      if (exited || !child.pid) return;
      const closed = new Promise((resolve) => {
        if (exited) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1500);
        timer.unref();
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      killPidTree(child.pid);
      await closed;
    }

    return { port, stop, pid: child.pid, logs: () => ({ stdout, stderr }) };
  }

  let instance = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = await spawnOnce();
    if (
      Number.isInteger(candidate.port) &&
      candidate.port > 0 &&
      candidate.port !== LIVE_SIDECAR_PORT &&
      !FETCH_BAD_PORTS.has(candidate.port)
    ) {
      instance = candidate;
      break;
    }
    await candidate.stop();
  }
  assert.ok(instance, "Failed to bind safe ephemeral sidecar port");
  const { port, stop, pid, logs } = instance;

  const baseUrl = `http://127.0.0.1:${port}`;
  async function fetchJson(p, opts = {}) {
    const { useToken = true, headers: customHeaders = {}, ...rest } = opts;
    const headers = new Headers(customHeaders);
    if (useToken && token && !headers.has("X-Sidecar-Token")) {
      headers.set("X-Sidecar-Token", token);
    }
    if (rest.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${baseUrl}${p}`, { ...rest, headers });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  return { port, token, baseUrl, pid, logs, uiUrl: `${baseUrl}/?token=${encodeURIComponent(token)}`, fetchJson, stop };
}

test("provider backend syncs and unsyncs MCP with safe defaults and invalidates cached status", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const absent = path.join(sb.binDir, "absent.mjs");
  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir, baseEnv: sb.env,
    extraEnv: {
      EXTERNAL_SWARM_ENABLED_AGENTS: "claude,agy,dsh",
      CLAUDE_BIN: process.execPath, AGY_BIN: process.execPath, DSH_BIN: absent,
      ANTIGRAVITY_CONFIG_DIR: path.join(sb.env.HOME, "antigravity"),
      CLAUDE_CONFIG_PATH: path.join(sb.env.HOME, "claude.json"),
    },
  });
  onCleanup(() => sidecar.stop());
  const post = (route, body = {}) => sidecar.fetchJson("/api/providers/" + route,
    { method: "POST", body: JSON.stringify(body) });
  const read = async (id) => (await sidecar.fetchJson("/api/capabilities")).json.agents.find((agent) => agent.id === id).mcp;
  assert.equal((await read("claude")).registered, false);
  assert.equal((await post("sync-all-mcp", { includeAgy: "true" })).status, 400);
  assert.equal((await post("claude/unsync-mcp", { dryRun: 1 })).status, 400);
  assert.equal((await post("unknown/unsync-mcp")).status, 400);
  const dryBatch = await post("sync-all-mcp", { dryRun: true });
  assert.equal(dryBatch.status, 200);
  assert.equal(dryBatch.json.results[0].changed, true);
  assert.equal((await read("claude")).registered, false);
  const batch = await post("sync-all-mcp");
  assert.equal(batch.status, 200);
  assert.deepEqual(
    [batch.json.ok, batch.json.syncedCount, batch.json.skippedCount, batch.json.failedCount], [true, 1, 6, 0],
  );
  assert.deepEqual(batch.json.results.map((row) => [row.id, row.reason ?? "synced"]), [
    ["claude", "synced"], ["codex", "disabled"], ["agy", "requires_confirm"],
    ["minimax", "disabled"], ["dsh", "not_installed"], ["kimi", "disabled"], ["grok", "disabled"],
  ]);
  assert.equal((await read("claude")).registered, true);
  assert.equal((await post("claude/unsync-mcp", { dryRun: true })).json.changed, true);
  assert.equal((await read("claude")).registered, true);
  assert.equal((await post("claude/unsync-mcp")).status, 200);
  assert.equal((await read("claude")).registered, false);
  assert.equal((await post("sync-all-mcp", { includeAgy: true })).json.syncedCount, 2);
  assert.equal((await read("agy")).registered, true);
  const guard = await post("agy/unsync-mcp");
  assert.equal(guard.status, 409);
  assert.equal(guard.json.requiresConfirm, true);
  assert.equal(guard.json.code, "CONFIRM_REQUIRED");
  assert.equal(guard.json.command, "agy mcp remove external_swarm");
  assert.match(guard.json.error, /Confirm removal/);
  assert.equal((await post("agy/unsync-mcp", { dryRun: true })).json.changed, true);
  assert.equal((await read("agy")).registered, true);
  assert.equal((await post("agy/unsync-mcp", { confirm: true })).json.changed, true);
  assert.equal((await read("agy")).registered, false);
});

test("provider probes update cached versions and AGY refresh never blocks capabilities", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const kimi = path.join(sb.binDir, "kimi.mjs");
  const agy = path.join(sb.binDir, "agy.mjs");
  const release = path.join(sb.root, "release-models");
  const called = path.join(sb.root, "models-called");
  const versionCalls = path.join(sb.root, "version-called");
  fs.writeFileSync(kimi, `
    import fs from "node:fs";
    if (process.argv.includes("--version")) {
      fs.appendFileSync(${JSON.stringify(versionCalls)}, "1");
      console.log("kimi v4.5.6");
    } else console.log('{"role":"assistant","content":"OK"}');
  `);
  fs.writeFileSync(agy, `
    import fs from "node:fs";
    if (process.argv[2] !== "models") process.exit(1);
    fs.appendFileSync(${JSON.stringify(called)}, "1");
    for (let i = 0; i < 80 && !fs.existsSync(${JSON.stringify(release)}); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!fs.existsSync(${JSON.stringify(release)})) process.exit(1);
    console.log("local/agy-model\\tAgy Model");
  `);
  if (process.platform !== "win32") for (const bin of [agy, kimi]) fs.chmodSync(bin, 0o755);
  const dshHome = path.join(sb.env.HOME, "dsh");
  fs.mkdirSync(path.join(dshHome, "profiles", "demo"), { recursive: true });
  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir, baseEnv: sb.env,
    extraEnv: { KIMI_BIN: kimi, AGY_BIN: agy, DSH_HOME: dshHome, EXTERNAL_SWARM_ENABLED_AGENTS: "claude" },
  });
  onCleanup(() => sidecar.stop());
  const capabilities = async (query = "") => (await sidecar.fetchJson("/api/capabilities" + query)).json.agents;
  const initial = await capabilities();
  for (const agent of initial) {
    assert.deepEqual(agent.modelMeta.map(({ id }) => id), agent.models);
    assert.equal(typeof agent.resolvedHomeDir, "string");
    assert.equal(typeof agent.loginHint, "string");
    assert.equal(agent.version, null);
    assert.deepEqual(agent.profiles, agent.id === "dsh" ? ["demo"] : []);
  }
  assert.equal(fs.existsSync(called), false);
  assert.equal(fs.existsSync(versionCalls), false);
  const probe = (id, body) => sidecar.fetchJson("/api/providers/" + id + "/test",
    { method: "POST", body: JSON.stringify(body) });
  assert.equal((await probe("fake-provider", {})).status, 400);
  assert.equal((await probe("kimi", { mode: null })).status, 400);
  assert.equal((await probe("kimi", { mode: "invalid" })).status, 400);
  assert.equal((await probe("kimi", {})).json.version, "4.5.6");
  assert.equal((await capabilities()).find(({ id }) => id === "kimi").version, "4.5.6");
  assert.equal(fs.readFileSync(versionCalls, "utf8"), "1");
  const runsBefore = (await sidecar.fetchJson("/api/runs")).json.runs;
  const live = await probe("kimi", { mode: "live" });
  assert.equal(live.status, 200);
  assert.equal(live.json.ok, true, live.json.error);
  assert.equal(live.json.output, "OK");
  assert.deepEqual((await sidecar.fetchJson("/api/runs")).json.runs, runsBefore);
  const refreshing = await capabilities("?refresh=1");
  assert.equal(refreshing.find(({ id }) => id === "agy").models.includes("local/agy-model"), false);
  fs.writeFileSync(release, "");
  for (let i = 0; i < 60; i += 1) {
    const { modelMeta } = (await capabilities()).find(({ id }) => id === "agy");
    if (modelMeta.some(({ id }) => id === "local/agy-model")) {
      assert.ok(modelMeta.some(({ id, source }) => id === "local/agy-model" && source === "configured"));
      assert.equal(fs.readFileSync(called, "utf8"), "1");
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("Async AGY results did not invalidate capabilities after refresh.");
});

test("Static assets, preload, auth, capabilities, and error handling (400/401/404/409/413)", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);

  const claudeBin = createCliStub(sb.binDir, "claude", { agent: "claude" });
  const codexBin = createCliStub(sb.binDir, "codex", { agent: "codex" });

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: { CLAUDE_BIN: claudeBin, CODEX_BIN: codexBin },
  });
  onCleanup(() => sidecar.stop());

  for (const p of ["/", "/index.html", "/styles.css", "/app.js", "/graph.js", "/icons.js", "/preload.js"]) {
    const res = await fetch(`${sidecar.baseUrl}${p}`);
    assert.equal(res.status, 200, `GET ${p} failed`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const body = await res.text();
    assert.ok(body.length > 0);
  }
  for (const p of ["/logo.png", "/favicon.ico"]) {
    const res = await fetch(sidecar.baseUrl + p);
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }

  const metaRes = await sidecar.fetchJson("/_sidecar/get-conversation-metadata", {
    method: "POST",
    body: JSON.stringify({ conversationId: "c1" }),
  });
  assert.equal(metaRes.status, 200);
  assert.deepEqual(metaRes.json, {});

  // Token auth enforcement
  for (const ep of ["/api/runs/spawn", "/api/runs/clear", "/api/runs/run_0001/kill", "/api/runs/run_0001/followup", "/api/runs/run_0001/timeout", "/api/settings"]) {
    const noTok = await sidecar.fetchJson(ep, { method: "POST", body: "{}", useToken: false });
    assert.equal(noTok.status, 401);
    assert.equal(noTok.json?.error, "unauthorized");
  }

  const queryAuth = await sidecar.fetchJson(`/api/runs/clear?token=${sidecar.token}`, {
    method: "POST",
    body: "{}",
    useToken: false,
  });
  assert.equal(queryAuth.status, 200);

  // Capabilities
  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200);
  assert.equal(cap.json.version, "2.6.0");
  assert.equal(cap.json.hostContextEnabled, false);
  assert.equal(cap.json.hostContextSource, "env");
  assert.deepEqual(cap.json.hostContextSources, {
    workspaceInstructions: true, hostMemory: true, sessionHistory: true, siblingRuns: true,
  });
  for (const agent of cap.json.agents) {
    assert.ok([null, "cli"].includes(agent.defaultModelSource));
    assert.equal(agent.defaultEffort, null);
    assert.equal(agent.defaultServiceTier, null);
  }
  assert.equal(cap.json.claude?.available, true);
  assert.equal(cap.json.codex?.available, true);
  assert.equal(path.resolve(cap.json.runsDir), path.resolve(sb.runsDir));
  assert.ok(Array.isArray(cap.json.modes) && cap.json.modes.includes("readonly"));

  // 400 invalid runId / malformed JSON / 413 payload
  assert.equal((await sidecar.fetchJson("/api/runs/..%2F..%2Fetc")).status, 400);
  assert.equal((await sidecar.fetchJson("/api/runs/%ZZ")).status, 400);
  assert.equal((await sidecar.fetchJson("/api/runs/ab")).status, 400);
  assert.equal((await sidecar.fetchJson("/api/runs/spawn", { method: "POST", body: "{not-json" })).status, 400);
  assert.equal(
    (await sidecar.fetchJson("/api/runs/spawn", { method: "POST", body: JSON.stringify({ prompt: "x".repeat(70 * 1024) }) })).status,
    413,
  );

  // 404 nonexistent runId
  assert.equal((await sidecar.fetchJson("/api/runs/missing_run_1234")).status, 404);
  assert.equal((await sidecar.fetchJson("/api/runs/missing_run_1234/kill", { method: "POST", body: "{}" })).status, 404);
  assert.equal(
    (await sidecar.fetchJson("/api/runs/missing_run_1234/followup", { method: "POST", body: JSON.stringify({ prompt: "hi" }) })).status,
    404,
  );

  // 409 follow-up on active run & 409 NO_SESSION on missing sessionId
  seedRun(sb.runsDir, { runId: "active_run_01", status: "running", pid: process.pid });
  seedRun(sb.runsDir, { runId: "nosess_run_01", status: "done", sessionId: "" });
  const conflict = await sidecar.fetchJson("/api/runs/active_run_01/followup", {
    method: "POST",
    body: JSON.stringify({ prompt: "hi" }),
  });
  assert.equal(conflict.status, 409);

  const noSess = await sidecar.fetchJson("/api/runs/nosess_run_01/followup", {
    method: "POST",
    body: JSON.stringify({ prompt: "hi" }),
  });
  assert.equal(noSess.status, 409);
  assert.equal(noSess.json?.code, "NO_SESSION");

  // Server still healthy
  assert.equal((await sidecar.fetchJson("/api/runs")).status, 200);
});

test("protected defaults and host context settings share CSRF gates; digest routes only read the addressed run", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const codex = createCliStub(sb.binDir, "codex", { agent: "codex" });
  fs.writeFileSync(path.join(sb.cwd, "CLAUDE.md"), "Workspace résumé 中文\nFOO_API_KEY=fixture-private-value");
  const sidecar = await startIsolatedSidecar({ swarmDir: sb.swarmDir, baseEnv: sb.env, extraEnv: { CODEX_BIN: codex } });
  onCleanup(() => sidecar.stop());
  const origin = { Origin: sidecar.baseUrl };
  const post = (route, data, headers = origin) => sidecar.fetchJson(route, { method: "POST", body: JSON.stringify(data), headers });
  const patch = {
    hostContextEnabled: false,
    hostContextSources: { hostMemory: false, sessionHistory: false, siblingRuns: false },
    agentOverrides: { codex: { defaultModel: "fixture-model", defaultEffort: " HIGH ", defaultServiceTier: " FAST " } },
  };
  for (const field of Object.keys(patch)) {
    const body = { [field]: patch[field] };
    assert.equal((await post("/api/settings", body, { ...origin, "Content-Type": "text/plain" })).status, 415);
    for (const headers of [{}, { Origin: "null" }, { Origin: "https://untrusted.example" }]) {
      assert.equal((await post("/api/settings", body, headers)).status, 403);
    }
  }
  for (const body of [{ hostContextEnabled: "false" }, { hostContextSources: [] },
    { hostContextSources: { invented: true } }, { hostContextSources: { hostMemory: 0 } },
    { agentOverrides: { codex: { defaultEffort: "invented" } } },
    { agentOverrides: { claude: { defaultServiceTier: "fast" } } }]) {
    const res = await post("/api/settings", body);
    assert.equal(res.status, 400, res.text);
  }
  const written = await post("/api/settings", patch);
  assert.equal(written.status, 200, written.text);
  assert.equal(written.json.settings.persisted.hostContextEnabled, false);
  assert.deepEqual(written.json.settings.persisted.hostContextSources, patch.hostContextSources);
  const cap = (await sidecar.fetchJson("/api/capabilities")).json;
  assert.equal(cap.hostContextSources.hostMemory, false);
  const cfg = cap.agents.find(({ id }) => id === "codex");
  assert.deepEqual([cfg.defaultModel, cfg.defaultModelSource, cfg.defaultEffort, cfg.defaultServiceTier],
    ["fixture-model", "override", "high", "fast"]);
  const reset = await post("/api/settings", { reset: true }, {});
  assert.equal(reset.status, 200, reset.text);
  assert.deepEqual(reset.json.settings.persisted.agentOverrides, written.json.settings.persisted.agentOverrides);
  assert.deepEqual(reset.json.settings.persisted.hostContextSources, patch.hostContextSources);
  assert.equal(reset.json.settings.persisted.hostContextEnabled, false);
  const cleared = await post("/api/settings", { hostContextSources: { hostMemory: null } });
  assert.equal(cleared.json.settings.hostContextSources.hostMemory, true);

  const task = { agent: "codex", cwd: sb.cwd, prompt: "Raw task", injectMcp: false, autoArchiveSessions: false };
  assert.equal((await post("/api/runs/spawn", { ...task, includeHostContext: "false" })).status, 400);
  const launch = await post("/api/runs/spawn", { ...task, includeHostContext: true });
  assert.equal(launch.status, 201, launch.text);
  assert.equal(launch.json.run.prompt, task.prompt);
  assert.equal(launch.json.run.hostContext.injected, true);
  const route = "/api/runs/" + launch.json.run.runId + "/host-context";
  assert.equal((await sidecar.fetchJson(route, { useToken: false })).status, 401);
  const available = await sidecar.fetchJson(route);
  assert.equal(available.status, 200);
  assert.equal(available.json.available, true);
  assert.deepEqual(available.json.meta, launch.json.run.hostContext);
  assert.equal(available.json.bytes, Buffer.byteLength(available.json.markdown));
  assert.match(available.json.markdown, /Workspace résumé 中文/);
  assert.doesNotMatch(available.json.markdown, /fixture-private-value/);
  const raw = await sidecar.fetchJson(route + "?format=raw");
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(raw.headers.get("cache-control"), "no-store");
  assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
  assert.equal(raw.text, available.json.markdown);
  assert.equal((await sidecar.fetchJson(route + "?path=%2E%2E%2Fsecret")).status, 400);
  const legacy = "/api/runs/legacy-no-digest/host-context";
  seedRun(sb.runsDir, { runId: "legacy-no-digest", status: "done" });
  assert.deepEqual((await sidecar.fetchJson(legacy)).json,
    { ok: true, runId: "legacy-no-digest", available: false, meta: null, markdown: "", bytes: 0 });
  const absent = await sidecar.fetchJson(legacy + "?format=raw");
  assert.equal(absent.status, 404);
  assert.equal(absent.json.error, "Host context digest not available");
  assert.equal((await sidecar.fetchJson("/api/runs/invalid%2Fpath/host-context")).status, 400);
  assert.equal((await sidecar.fetchJson("/api/runs/missing-run/host-context")).status, 404);
  await waitFor(async () => (await sidecar.fetchJson("/api/runs/" + launch.json.run.runId)).json?.run?.status === "done",
    { label: "host context fixture run done" });
});

test("Multi-level tree API enrichment, SSE live updates, spawn -> followup -> cascade kill -> clear", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);

  const claudeBin = createCliStub(sb.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-int-1",
    responseText: "INT_CLAUDE_OK",
  });

  seedRun(sb.runsDir, {
    runId: "tree_r0",
    agent: "claude",
    caller: "antigravity",
    title: "Tree Root",
    rootRunId: "tree_r0",
    parentRunId: null,
    depth: 0,
    childRunIds: ["tree_r1"],
  });
  seedRun(sb.runsDir, {
    runId: "tree_r1",
    agent: "codex",
    caller: "claude",
    title: "Tree Child",
    rootRunId: "tree_r0",
    parentRunId: "tree_r0",
    depth: 1,
    childRunIds: ["tree_r2"],
  });
  seedRun(sb.runsDir, {
    runId: "tree_r2",
    agent: "claude",
    caller: "codex",
    title: "Tree Grandchild",
    rootRunId: "tree_r0",
    parentRunId: "tree_r1",
    depth: 2,
    childRunIds: [],
  }, [{ kind: "text", label: "MSG", text: "Grandchild result" }]);

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: { CLAUDE_BIN: claudeBin },
  });
  onCleanup(() => sidecar.stop());

  const treeRes = await sidecar.fetchJson("/api/runs");
  assert.equal(treeRes.status, 200);
  assert.equal(treeRes.json.tree.length, 1);
  assert.equal(treeRes.json.tree[0].descendantCount, 2);
  assert.ok(treeRes.json.tree[0].totalTokens > 0);
  assert.ok(treeRes.json.tree[0].totalCostUsd > 0);

  const midDetail = await sidecar.fetchJson("/api/runs/tree_r1");
  assert.equal(midDetail.status, 200);
  assert.equal(midDetail.json.parent?.runId, "tree_r0");
  assert.equal(midDetail.json.children?.[0]?.runId, "tree_r2");
  assert.equal(midDetail.json.treeNode?.descendantCount, 1);

  // Open SSE stream
  const sseAc = new AbortController();
  onCleanup(() => sseAc.abort());
  const sseRes = await fetch(`${sidecar.baseUrl}/api/events`, {
    signal: sseAc.signal,
    headers: { Accept: "text/event-stream" },
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  async function nextSseRunCount(predicate) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const frames = sseBuf.split(/\r?\n\r?\n/);
      sseBuf = frames.pop() ?? "";
      for (const f of frames) {
        const dataLine = f.split(/\r?\n/).find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        const parsed = JSON.parse(dataLine.slice(5).trim());
        if (predicate(parsed)) return parsed;
      }
    }
    assert.fail("Timed out waiting for matching SSE runs event");
  }

  const initialFrame = await nextSseRunCount((d) => Array.isArray(d.runs) && d.runs.length === 3);
  assert.equal(initialFrame.runs.length, 3);

  // Spawn -> Follow-up
  const sp = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "hello", cwd: sb.cwd, title: "API Live Spawn" }),
  });
  assert.equal(sp.status, 201);
  const spawnedId = sp.json.run.runId;

  await nextSseRunCount((d) => d.runs.some((r) => r.runId === spawnedId && r.status === "done"));

  const fu = await sidecar.fetchJson(`/api/runs/${spawnedId}/followup`, {
    method: "POST",
    body: JSON.stringify({ prompt: "continue" }),
  });
  assert.equal(fu.status, 201);
  const followId = fu.json.run.runId;
  assert.equal(fu.json.run.parentRunId, spawnedId);
  assert.equal(fu.json.run.rootRunId, spawnedId);
  assert.equal(fu.json.run.depth, 1);

  await waitFor(async () => {
    const r = await sidecar.fetchJson(`/api/runs/${followId}`);
    return r.json?.run?.status === "done";
  }, { label: "follow-up completion" });

  // Slow parent + slow child -> cascade kill
  const slowParent = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "__STUB_SLEEP_MS__=30000", cwd: sb.cwd, title: "Slow Parent" }),
  });
  assert.equal(slowParent.status, 201);
  const pId = slowParent.json.run.runId;

  const slowChild = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({
      agent: "claude",
      prompt: "__STUB_SLEEP_MS__=30000",
      cwd: sb.cwd,
      title: "Slow Child",
      parentRunId: pId,
      caller: "claude",
    }),
  });
  assert.equal(slowChild.status, 201);
  const cId = slowChild.json.run.runId;

  const pMeta = await waitFor(async () => {
    const r = await sidecar.fetchJson(`/api/runs/${pId}`);
    return r.json?.run?.pid ? r.json.run : null;
  }, { label: "slow parent pid" });
  const cMeta = await waitFor(async () => {
    const r = await sidecar.fetchJson(`/api/runs/${cId}`);
    return r.json?.run?.pid ? r.json.run : null;
  }, { label: "slow child pid" });

  const killRes = await sidecar.fetchJson(`/api/runs/${pId}/kill`, {
    method: "POST",
    body: JSON.stringify({ cascade: true }),
  });
  assert.equal(killRes.status, 200);
  assert.equal(killRes.json.ok, true);
  assert.ok(killRes.json.killedIds.includes(cId));
  assert.ok(killRes.json.killedIds.includes(pId));

  await waitFor(() => !isPidAlive(pMeta.pid) && !isPidAlive(cMeta.pid), { label: "OS PIDs dead after cascade kill" });

  const clearRes = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}" });
  assert.equal(clearRes.status, 200);
  assert.ok(clearRes.json.removed >= 7);
  assert.equal(clearRes.json.runs.length, 0);
});

test("Headless Chrome/Edge CDP UI full interactive coverage with zero console/page errors", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);

  const claudeBin = createCliStub(sb.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-cdp-1",
    responseText: "CDP_UI_OK",
  });

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: { CLAUDE_BIN: claudeBin },
  });
  onCleanup(() => sidecar.stop());

  const page = await launchCdp({ url: sidecar.uiUrl });
  onCleanup(() => page.close());

  // 1. Empty state + dark/light theme sync
  await waitFor(() => page.evaluate("!document.querySelector('#empty-state').classList.contains('hidden')"), {
    label: "empty state visible",
  });
  await page.evaluate("window.postMessage({ type: 'theme-change', payload: { cssVariables: { '--background': '#14161a' } } }, '*')");
  await waitFor(() => page.evaluate("document.documentElement.dataset.theme === 'dark'"), { label: "dark theme" });
  await page.evaluate("window.postMessage({ type: 'theme-change', payload: { cssVariables: { '--background': '#f7f7f8' } } }, '*')");
  await waitFor(() => page.evaluate("document.documentElement.dataset.theme === 'light'"), { label: "light theme" });

  // 2. Spawn modal -> live Overview update
  await page.evaluate("document.querySelector('#btn-spawn').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#spawn-modal').classList.contains('hidden')"), {
    label: "spawn modal open",
  });
  await page.evaluate(`(() => {
    document.querySelector('#spawn-title').value = 'CDP Modal Run';
    document.querySelector('#spawn-cwd').value = ${JSON.stringify(sb.cwd)};
    document.querySelector('#spawn-prompt').value = 'Run CDP test';
    document.querySelector('#btn-spawn-submit').click();
  })()`);
  await waitFor(() => page.evaluate("Number(document.querySelector('#count-done').textContent) >= 1"), {
    label: "spawned run done in Overview",
  });

  // 3. Seed multi-level tree -> Tree tab + collapse/expand
  const pRun = seedRun(sb.runsDir, {
    runId: "cdp_root_0",
    agent: "claude",
    title: "CDP Root",
    rootRunId: "cdp_root_0",
    childRunIds: ["cdp_child_1"],
  }, [{ kind: "child_spawn", label: "SPAWN", text: "Spawned codex child", childRunId: "cdp_child_1", childAgent: "codex" }]);
  seedRun(sb.runsDir, {
    runId: "cdp_child_1",
    agent: "codex",
    caller: "claude",
    title: "CDP Child",
    rootRunId: "cdp_root_0",
    parentRunId: pRun.runId,
    depth: 1,
  }, [
    { kind: "think", label: "THINK", text: "CDP child reasoning" },
    { kind: "tool", label: "TOOL", text: "Read file.txt" },
  ]);

  await page.evaluate("document.querySelector('#tabbtn-tree').click()");
  await waitFor(() => page.evaluate("document.querySelector('#tree-list').textContent.includes('CDP Child')"), {
    label: "Tree tab multi-level nodes",
  });
  await page.evaluate("document.querySelector('#btn-tree-collapse').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#tree-list').textContent.includes('CDP Child')"), {
    label: "Tree collapse",
  });
  await page.evaluate("document.querySelector('#btn-tree-expand').click()");
  await waitFor(() => page.evaluate("document.querySelector('#tree-list').textContent.includes('CDP Child')"), {
    label: "Tree expand",
  });

  // 4. Graph tab -> SVG + Zoom + Replay
  await page.evaluate("document.querySelector('#tabbtn-graph').click()");
  await waitFor(() => page.evaluate("document.querySelectorAll('#graph-svg [data-run-id]').length >= 3"), {
    label: "Graph SVG nodes",
  });
  const graphHtml = await page.evaluate("document.querySelector('#graph-svg').outerHTML");
  assert.equal(/NaN/.test(graphHtml), false, "Graph SVG must not contain NaN");
  await page.evaluate("document.querySelector('#graph-zoom-in').click()");
  await page.evaluate("document.querySelector('#graph-zoom-reset').click()");
  await page.evaluate("document.querySelector('#replay-start').click()");
  await waitFor(() => page.evaluate("document.querySelector('#replay-label').textContent.includes('Step 1/')"), {
    label: "Replay step 1",
  });
  await page.evaluate("document.querySelector('#replay-live').click()");

  // 5. Raw tab
  await page.evaluate("document.querySelector('#tabbtn-raw').click()");
  await waitFor(() => page.evaluate("document.querySelector('#raw-json').textContent.includes('cdp_child_1')"), {
    label: "Raw snapshot JSON",
  });

  // 6. Detail view -> Breadcrumbs, Timeline filters, Follow-up, Kill Tree
  await page.evaluate("document.querySelector('#tabbtn-overview').click()");
  await waitFor(() => page.evaluate("Boolean(document.querySelector('#runs-list [data-run-id=\"cdp_child_1\"]'))"), {
    label: "Overview card for cdp_child_1",
  });
  await page.evaluate("document.querySelector('#runs-list [data-run-id=\"cdp_child_1\"]').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden')"), {
    label: "Detail view visible",
  });
  await page.evaluate("document.querySelector('.ev-filter[data-ev-filter=\"tool\"]').click()");
  await waitFor(() => page.evaluate("document.querySelector('#timeline').textContent.includes('Read file.txt') && !document.querySelector('#timeline').textContent.includes('CDP child reasoning')"), {
    label: "Timeline tool filter",
  });
  await page.evaluate("document.querySelector('.ev-filter[data-ev-filter=\"all\"]').click()");

  // Breadcrumb back to parent
  await page.evaluate("document.querySelector('#detail-breadcrumbs [data-run-id=\"cdp_root_0\"]').click()");
  await waitFor(() => page.evaluate("document.querySelector('#detail-title').textContent.includes('CDP Root')"), {
    label: "Breadcrumb parent navigation",
  });

  // Follow-up from Detail view
  await page.evaluate(`(() => {
    const ta = document.querySelector('#followup-prompt');
    ta.value = '__STUB_SLEEP_MS__=25000';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btn-followup-send').click();
  })()`);
  await waitFor(() => page.evaluate("!document.querySelector('#btn-kill').classList.contains('hidden')"), {
    label: "Kill button visible on active follow-up",
  });
  await page.evaluate("document.querySelector('#btn-kill').click()");
  await waitFor(() => page.evaluate("document.querySelector('#detail-status-badge').textContent === 'Killed'"), {
    label: "Killed badge",
  });

  // 7. Back + Clear
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back to board",
  });
  await page.evaluate("document.querySelector('#btn-clear').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#empty-state').classList.contains('hidden')"), {
    label: "Empty state after clear",
  });

  assert.deepEqual(page.consoleErrors, [], `Console errors: ${page.consoleErrors.join("; ")}`);
  assert.deepEqual(page.pageExceptions, [], `Page exceptions: ${page.pageExceptions.join("; ")}`);
});

test("CDP regression: replay scrubber, tree & active-row keyboard nav, and 360x720/320x640 responsive overflow (dark/light)", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP regression test");
    return;
  }

  const sb = createTempSandbox("ext-swarm-m3-reg-");
  const onCleanup = withSandboxCleanup(t, sb);

  const longCaller = `caller_${"C".repeat(81)}`; // 88 chars unbroken
  assert.equal(longCaller.length, 88);
  const leafRunId = `r_${"x".repeat(126)}`; // 128 chars, valid ^[A-Za-z0-9_-]{4,128}$
  assert.equal(leafRunId.length, 128);
  const longTitle = "T".repeat(130); // 130 chars unbroken
  assert.equal(longTitle.length, 130);

  seedRun(sb.runsDir, {
    runId: "reg_active_caller",
    agent: "claude",
    caller: longCaller,
    status: "running",
    pid: process.pid,
    title: "Active run with long caller badge",
    lastEvent: "Running long caller regression check across narrow viewport",
  });

  seedRun(sb.runsDir, {
    runId: "reg_tree_l0",
    agent: "claude",
    caller: longCaller,
    title: "Regression Level 0",
    rootRunId: "reg_tree_l0",
    depth: 0,
    childRunIds: ["reg_tree_l1"],
    startedAt: Date.now() - 8000,
    finishedAt: Date.now() - 7000,
  }, [{ kind: "child_spawn", label: "SPAWN", text: "Spawn L1", childRunId: "reg_tree_l1", childAgent: "codex" }]);

  seedRun(sb.runsDir, {
    runId: "reg_tree_l1",
    agent: "codex",
    caller: "claude",
    title: "Regression Level 1",
    rootRunId: "reg_tree_l0",
    parentRunId: "reg_tree_l0",
    depth: 1,
    childRunIds: ["reg_tree_l2"],
    startedAt: Date.now() - 6000,
    finishedAt: Date.now() - 5000,
  }, [{ kind: "child_spawn", label: "SPAWN", text: "Spawn L2", childRunId: "reg_tree_l2", childAgent: "claude" }]);

  seedRun(sb.runsDir, {
    runId: "reg_tree_l2",
    agent: "claude",
    caller: "codex",
    title: "Regression Level 2",
    rootRunId: "reg_tree_l0",
    parentRunId: "reg_tree_l1",
    depth: 2,
    childRunIds: [leafRunId],
    startedAt: Date.now() - 4000,
    finishedAt: Date.now() - 3000,
  }, [{ kind: "child_spawn", label: "SPAWN", text: "Spawn L3", childRunId: leafRunId, childAgent: "codex" }]);

  seedRun(sb.runsDir, {
    runId: leafRunId,
    agent: "codex",
    caller: longCaller,
    title: longTitle,
    rootRunId: "reg_tree_l0",
    parentRunId: "reg_tree_l2",
    depth: 3,
    childRunIds: [],
    startedAt: Date.now() - 2000,
    finishedAt: Date.now() - 1000,
    lastEvent: "Completed deeply nested leaf with 128-char runId and 130-char unbroken title",
  }, [{ kind: "text", label: "MSG", text: "Leaf completed cleanly" }]);

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
  });
  onCleanup(() => sidecar.stop());

  const page = await launchCdp({ url: sidecar.uiUrl });
  onCleanup(() => page.close());

  await waitFor(() => page.evaluate("document.querySelectorAll('#runs-list .run-card').length === 5"), {
    label: "5 seeded runs loaded",
  });

  // 1. #replay-slider input scrubbing from both Live mode and paused step
  await page.evaluate("document.querySelector('#tabbtn-graph').click()");
  await waitFor(() => page.evaluate("Number(document.querySelector('#replay-slider').max) >= 5"), {
    label: "Graph replay slider ready",
  });

  // Scrub directly from Live mode
  const liveScrub = await page.evaluate(`(() => {
    const slider = document.querySelector('#replay-slider');
    slider.value = '3';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      sliderVal: slider.value,
      label: document.querySelector('#replay-label').textContent,
      liveOn: document.querySelector('#replay-live').classList.contains('on'),
    };
  })()`);
  assert.equal(liveScrub.sliderVal, "3", "Scrubbing from Live must not snap slider back");
  assert.ok(liveScrub.label.includes("Step 4/"), `Expected Step 4/, got: ${liveScrub.label}`);
  assert.equal(liveScrub.liveOn, false, "Scrubbing from Live must exit Live mode");

  // Jump to Start (paused step 1), then scrub to step 4 (index 3) and step 3 (index 2)
  await page.evaluate("document.querySelector('#replay-start').click()");
  await waitFor(() => page.evaluate("document.querySelector('#replay-label').textContent.includes('Step 1/')"), {
    label: "Replay jumped to step 1",
  });
  const pausedScrub = await page.evaluate(`(() => {
    const slider = document.querySelector('#replay-slider');
    slider.value = '3';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const step4 = { val: slider.value, label: document.querySelector('#replay-label').textContent };
    slider.value = '2';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const step3 = { val: slider.value, label: document.querySelector('#replay-label').textContent };
    return { step4, step3 };
  })()`);
  assert.equal(pausedScrub.step4.val, "3");
  assert.ok(pausedScrub.step4.label.includes("Step 4/"), `Expected Step 4/, got: ${pausedScrub.step4.label}`);
  assert.equal(pausedScrub.step3.val, "2");
  assert.ok(pausedScrub.step3.label.includes("Step 3/"), `Expected Step 3/, got: ${pausedScrub.step3.label}`);

  // 2. .active-row keyboard accessibility (Enter & Space)
  await page.evaluate("document.querySelector('#tabbtn-overview').click()");
  await waitFor(() => page.evaluate("Boolean(document.querySelector('#overview-active .active-row[data-run-id=\"reg_active_caller\"]'))"), {
    label: "Overview active row reg_active_caller rendered",
  });
  await page.evaluate(`(() => {
    const row = document.querySelector('#overview-active .active-row[data-run-id="reg_active_caller"]');
    row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-title').textContent.includes('Active run with long caller badge')"), {
    label: "Active row Enter opens detail",
  });
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back from active-row Enter detail",
  });
  await page.evaluate(`(() => {
    const row = document.querySelector('#overview-active .active-row[data-run-id="reg_active_caller"]');
    row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  })()`);
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-title').textContent.includes('Active run with long caller badge')"), {
    label: "Active row Space opens detail",
  });
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back from active-row Space detail",
  });

  // 3. .tree-card keyboard accessibility (Enter & Space)
  await page.evaluate("document.querySelector('#tabbtn-tree').click()");
  await waitFor(() => page.evaluate("Boolean(document.querySelector('#tree-list .tree-card[data-run-id=\"reg_tree_l0\"]'))"), {
    label: "Tree card reg_tree_l0 rendered",
  });
  await page.evaluate(`(() => {
    const card = document.querySelector('#tree-list .tree-card[data-run-id="reg_tree_l0"]');
    card.focus();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-title').textContent.includes('Regression Level 0')"), {
    label: "Tree card Enter opens detail",
  });
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back from Enter detail",
  });
  await page.evaluate(`(() => {
    const card = document.querySelector('#tree-list .tree-card[data-run-id="reg_tree_l1"]');
    card.focus();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  })()`);
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-title').textContent.includes('Regression Level 1')"), {
    label: "Tree card Space opens detail",
  });
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back from Space detail",
  });

  // 4. Narrow 360x720 & 320x640 responsive overflow check across dark & light themes
  async function assertNoOverflow(label) {
    const metrics = await page.evaluate(`({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    })`);
    assert.ok(
      metrics.sw <= metrics.cw,
      `Horizontal overflow in ${label}: scrollWidth=${metrics.sw} > clientWidth=${metrics.cw}`,
    );
  }

  for (const [vpWidth, vpHeight] of [[360, 720], [320, 640]]) {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: vpWidth,
      height: vpHeight,
      deviceScaleFactor: 1,
      mobile: false,
    });

    for (const [theme, bg] of [["dark", "#14161a"], ["light", "#f7f7f8"]]) {
      await page.evaluate(`window.postMessage({ type: 'theme-change', payload: { cssVariables: { '--background': '${bg}' } } }, '*')`);
      await waitFor(() => page.evaluate(`document.documentElement.dataset.theme === '${theme}'`), {
        label: `Theme ${theme} applied at ${vpWidth}x${vpHeight}`,
      });

      await page.evaluate("document.querySelector('#tabbtn-overview').click()");
      await waitFor(() => page.evaluate("Boolean(document.querySelector('#overview-active .active-row'))"), {
        label: `Overview active row in ${vpWidth}x${vpHeight}/${theme}`,
      });
      await assertNoOverflow(`${vpWidth}x${vpHeight}/${theme}/overview`);

      await page.evaluate("document.querySelector('#tabbtn-tree').click()");
      await page.evaluate("document.querySelector('#btn-tree-expand').click()");
      await waitFor(() => page.evaluate(`document.querySelector('#tree-list').textContent.includes(${JSON.stringify(leafRunId)})`), {
        label: `Tree 128-char leaf visible in ${vpWidth}x${vpHeight}/${theme}`,
      });
      await assertNoOverflow(`${vpWidth}x${vpHeight}/${theme}/tree`);

      await page.evaluate("document.querySelector('#tabbtn-graph').click()");
      await waitFor(() => page.evaluate("document.querySelectorAll('#graph-svg [data-run-id]').length >= 5"), {
        label: `Graph rendered in ${vpWidth}x${vpHeight}/${theme}`,
      });
      await assertNoOverflow(`${vpWidth}x${vpHeight}/${theme}/graph`);

      await page.evaluate("document.querySelector('#tabbtn-raw').click()");
      await waitFor(() => page.evaluate(`document.querySelector('#raw-json').textContent.includes(${JSON.stringify(leafRunId)})`), {
        label: `Raw JSON rendered in ${vpWidth}x${vpHeight}/${theme}`,
      });
      await assertNoOverflow(`${vpWidth}x${vpHeight}/${theme}/raw`);

      // Inspect parent run reg_tree_l2 (checks .crumb-sep with 88-char caller + #detail-children with 130-char child)
      await page.evaluate("document.querySelector('#tabbtn-tree').click()");
      await page.evaluate(`document.querySelector('#tree-list [data-inspect-id="reg_tree_l2"]').click()`);
      await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-title').textContent.includes('Regression Level 2')"), {
        label: `Detail view for parent reg_tree_l2 in ${vpWidth}x${vpHeight}/${theme}`,
      });
      await assertNoOverflow(`${vpWidth}x${vpHeight}/${theme}/detail-parent`);

      // Navigate into 128-char/130-char leaf via #detail-children chip (checks .crumb-sep, .crumb-btn, .crumb-current, .detail-title)
      await page.evaluate(`document.querySelector('#detail-children .child-chip[data-run-id="${leafRunId}"]').click()`);
      await waitFor(() => page.evaluate(`!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-title').textContent.includes(${JSON.stringify(longTitle)})`), {
        label: `Detail view for 128-char/130-char leaf in ${vpWidth}x${vpHeight}/${theme}`,
      });
      await assertNoOverflow(`${vpWidth}x${vpHeight}/${theme}/detail-leaf`);

      await page.evaluate("document.querySelector('#btn-back').click()");
      await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
        label: `Back to board in ${vpWidth}x${vpHeight}/${theme}`,
      });
    }
  }

  assert.deepEqual(page.consoleErrors, [], `Console errors: ${page.consoleErrors.join("; ")}`);
  assert.deepEqual(page.pageExceptions, [], `Page exceptions: ${page.pageExceptions.join("; ")}`);
});

test("Sidecar conditional /api/runs?sig polling and SSE client cap prevent HTTP/1.1 socket starvation", async (t) => {
  const sb = createTempSandbox("ext-swarm-http-pool-");
  const onCleanup = withSandboxCleanup(t, sb);

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.baseEnv,
    extraEnv: { EXTERNAL_SWARM_MAX_SSE_CLIENTS: "3" },
  });
  onCleanup(() => sidecar.stop());

  // 1. Conditional /api/runs?sig= returns unchanged when state hasn't mutated, and full payload on mutation
  const first = await sidecar.fetchJson("/api/runs");
  assert.equal(first.status, 200);
  assert.equal(typeof first.json.sig, "string");
  assert.ok(first.json.sig.length > 0);
  assert.deepEqual(first.json.runs, []);

  const unchanged = await sidecar.fetchJson(`/api/runs?sig=${encodeURIComponent(first.json.sig)}`);
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.json.unchanged, true);
  assert.equal(unchanged.json.sig, first.json.sig);
  assert.equal(unchanged.json.runs, undefined);

  seedRun(sb.runsDir, { runId: "sig_run_1", agent: "claude", title: "Sig Check", status: "done" });
  const changed = await sidecar.fetchJson(`/api/runs?sig=${encodeURIComponent(first.json.sig)}`);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.json.unchanged, true);
  assert.equal(changed.json.runs.length, 1);
  assert.notEqual(changed.json.sig, first.json.sig);

  // 2. Opening more than MAX_SSE_CLIENTS evicts oldest SSE streams cleanly instead of piling up unbounded sockets
  const readers = [];
  for (let i = 0; i < 5; i += 1) {
    const ac = new AbortController();
    onCleanup(() => ac.abort());
    const res = await fetch(`${sidecar.baseUrl}/api/events`, {
      signal: ac.signal,
      headers: { Accept: "text/event-stream" },
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    readers.push({ ac, reader });
  }

  // The first two SSE streams (0 and 1) must have been evicted and closed cleanly by the server
  for (const idx of [0, 1]) {
    const next = await Promise.race([
      readers[idx].reader.read(),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 2000)),
    ]);
    assert.equal(next.done, true, `Expected evicted SSE client #${idx} to close cleanly`);
  }

  // Document and API endpoints remain fast and responsive
  const htmlRes = await fetch(`${sidecar.baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const runsRes = await sidecar.fetchJson("/api/runs");
  assert.equal(runsRes.status, 200);
  assert.equal(runsRes.json.runs.length, 1);
});

test("Conversation isolation (This chat vs All chats) and active detail running spinner UI", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createTempSandbox("ext-swarm-conv-spin-");
  const onCleanup = withSandboxCleanup(t, sb);

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.baseEnv,
  });
  onCleanup(() => sidecar.stop());

  // Seed runs in two distinct Antigravity conversations (conv-alpha has 1 running + 1 done; conv-beta has 1 done)
  seedRun(sb.runsDir, {
    runId: "conv_a_active",
    agent: "claude",
    title: "Alpha Active Worker",
    status: "running",
    pid: process.pid,
    conversationId: "conv-alpha",
    startedAt: Date.now() - 2000,
    updatedAt: Date.now(),
    finishedAt: null,
    lastEvent: "Inspecting module graph...",
  });
  seedRun(sb.runsDir, {
    runId: "conv_a_done",
    agent: "codex",
    title: "Alpha Done Worker",
    status: "done",
    conversationId: "conv-alpha",
  });
  seedRun(sb.runsDir, {
    runId: "conv_b_done",
    agent: "claude",
    title: "Beta Isolated Worker",
    status: "done",
    conversationId: "conv-beta",
  });

  // API-level isolation check
  const apiAlpha = await sidecar.fetchJson("/api/runs?conversationId=conv-alpha");
  assert.equal(apiAlpha.status, 200);
  assert.equal(apiAlpha.json.runs.length, 2);
  assert.equal(apiAlpha.json.otherRunsCount, 1);
  assert.ok(apiAlpha.json.runs.every((r) => r.conversationId === "conv-alpha"));

  // Open sidecar UI scoped to conv-alpha (exact query param Antigravity passes)
  const page = await launchCdp({
    url: `${sidecar.baseUrl}/?token=${sidecar.token}&conversationId=conv-alpha`,
  });
  onCleanup(() => page.close());

  await waitFor(() => page.evaluate("document.querySelectorAll('#runs-list .run-card').length === 2"), {
    label: "conv-alpha renders exactly 2 isolated runs",
  });

  // Scope bar visible, This chat active, Beta run is NOT shown
  const initialUi = await page.evaluate(`({
    scopeVisible: !document.querySelector('#scope-bar').classList.contains('hidden'),
    chatActive: document.querySelector('[data-scope="chat"]').classList.contains('active'),
    otherBadge: document.querySelector('#scope-other-badge').textContent.trim(),
    hasBeta: document.querySelector('#runs-list').textContent.includes('Beta Isolated Worker'),
  })`);
  assert.equal(initialUi.scopeVisible, true);
  assert.equal(initialUi.chatActive, true);
  assert.equal(initialUi.otherBadge, "+1");
  assert.equal(initialUi.hasBeta, false);

  // Open Detail view of running Alpha worker -> verify spinning badge, running banner, and live timeline footer
  await page.evaluate(`document.querySelector('#runs-list .run-card[data-run-id="conv_a_active"]').click()`);
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden')"), {
    label: "Detail view opened for active run",
  });
  const activeDetail = await page.evaluate(`({
    badgeText: document.querySelector('#detail-status-badge').textContent.trim(),
    hasBadgeSpinner: Boolean(document.querySelector('#detail-status-badge .st-spinner')),
    bannerVisible: !document.querySelector('#detail-running-banner').classList.contains('hidden'),
    hasBannerSpinner: Boolean(document.querySelector('#detail-running-banner .st-spinner')),
    bannerActivity: document.querySelector('#detail-running-activity').textContent.trim(),
    footerVisible: !document.querySelector('#timeline-live-footer').classList.contains('hidden'),
    hasFooterSpinner: Boolean(document.querySelector('#timeline-live-footer .st-spinner')),
  })`);
  assert.equal(activeDetail.badgeText, "Running");
  assert.equal(activeDetail.hasBadgeSpinner, true);
  assert.equal(activeDetail.bannerVisible, true);
  assert.equal(activeDetail.hasBannerSpinner, true);
  assert.match(activeDetail.bannerActivity, /Inspecting module graph/);
  assert.equal(activeDetail.footerVisible, true);
  assert.equal(activeDetail.hasFooterSpinner, true);

  // Verify narrow 320x640 viewport has zero horizontal overflow with running banner + scope bar
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 320,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const detailOverflow = await page.evaluate(`({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  })`);
  assert.ok(detailOverflow.sw <= detailOverflow.cw, `Detail overflow at 320px: ${detailOverflow.sw} > ${detailOverflow.cw}`);

  // Go back, open done run -> running banner & spinners must be hidden
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back to board",
  });
  await page.evaluate(`document.querySelector('#runs-list .run-card[data-run-id="conv_a_done"]').click()`);
  await waitFor(() => page.evaluate("!document.querySelector('#view-detail').classList.contains('hidden') && document.querySelector('#detail-status-badge').textContent.trim() === 'Done'"), {
    label: "Done detail view opened",
  });
  const doneDetail = await page.evaluate(`({
    hasBadgeSpinner: Boolean(document.querySelector('#detail-status-badge .st-spinner')),
    bannerHidden: document.querySelector('#detail-running-banner').classList.contains('hidden'),
    footerHidden: document.querySelector('#timeline-live-footer').classList.contains('hidden'),
  })`);
  assert.equal(doneDetail.hasBadgeSpinner, false);
  assert.equal(doneDetail.bannerHidden, true);
  assert.equal(doneDetail.footerHidden, true);

  // Back to board -> Clear in "This chat" clears ONLY conv_a_done (leaves conv_a_active and conv_b_done untouched)
  await page.evaluate("document.querySelector('#btn-back').click()");
  await waitFor(() => page.evaluate("!document.querySelector('#view-board').classList.contains('hidden')"), {
    label: "Back to board before clear",
  });
  await page.evaluate("document.querySelector('#btn-clear').click()");
  await waitFor(() => page.evaluate("document.querySelectorAll('#runs-list .run-card').length === 1"), {
    label: "Clear in This chat removed only conv_a_done",
  });

  // Switch scope to All chats -> reveals conv_b_done alongside conv_a_active
  await page.evaluate(`document.querySelector('[data-scope="all"]').click()`);
  await waitFor(() => page.evaluate("document.querySelectorAll('#runs-list .run-card').length === 2"), {
    label: "All chats scope shows conv_a_active + untouched conv_b_done",
  });
  const allText = await page.evaluate("document.querySelector('#runs-list').textContent");
  assert.match(allText, /Beta Isolated Worker/);

  assert.deepEqual(page.consoleErrors, [], `Console errors: ${page.consoleErrors.join("; ")}`);
  assert.deepEqual(page.pageExceptions, [], `Page exceptions: ${page.pageExceptions.join("; ")}`);
});

test("Sidecar settings API (/api/settings, /api/runs/:id/timeout) and UI auto-stop toggle + active run ∞ No Limit", async (t) => {
  const sb = createTempSandbox("ext-swarm-timeout-ui-");
  const onCleanup = withSandboxCleanup(t, sb);

  const cleanEnv = { ...sb.env };
  delete cleanEnv.EXTERNAL_SWARM_AUTO_TIMEOUT;
  delete cleanEnv.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;

  const sidecar = await startIsolatedSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: cleanEnv,
  });
  onCleanup(() => sidecar.stop());

  // 1. Default GET /api/settings -> enabled, 3600s
  const initCfg = await sidecar.fetchJson("/api/settings");
  assert.equal(initCfg.status, 200);
  assert.equal(initCfg.json.ok, true);
  assert.equal(initCfg.json.settings.autoTimeoutEnabled, true);
  assert.equal(initCfg.json.settings.defaultTimeoutSec, 3600);

  // 2. Validation errors -> 400
  assert.equal(
    (await sidecar.fetchJson("/api/settings", { method: "POST", body: JSON.stringify({ autoTimeoutEnabled: "yes" }) })).status,
    400,
  );
  assert.equal(
    (await sidecar.fetchJson("/api/settings", { method: "POST", body: JSON.stringify({ defaultTimeoutSec: 0 }) })).status,
    400,
  );

  // 3. Disable global auto-timeout via API, verify persisted
  const offRes = await sidecar.fetchJson("/api/settings", {
    method: "POST",
    body: JSON.stringify({ autoTimeoutEnabled: false }),
  });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.json.settings.autoTimeoutEnabled, false);
  assert.equal(offRes.json.settings.effectiveTimeoutSec, null);

  // Re-enable with 2h (7200s)
  const on2h = await sidecar.fetchJson("/api/settings", {
    method: "POST",
    body: JSON.stringify({ autoTimeoutEnabled: true, defaultTimeoutSec: 7200 }),
  });
  assert.equal(on2h.status, 200);
  assert.equal(on2h.json.settings.defaultTimeoutSec, 7200);

  // 4. Seed active run with 3600s timeout and a finished run -> test /api/runs/:id/timeout
  seedRun(sb.runsDir, {
    runId: "to_active_1",
    agent: "claude",
    title: "Timed Active Run",
    status: "running",
    pid: process.pid,
    timeoutSec: 3600,
    noTimeout: false,
    startedAt: Date.now() - 1000,
    updatedAt: Date.now(),
    finishedAt: null,
  });
  seedRun(sb.runsDir, {
    runId: "to_done_1",
    agent: "claude",
    title: "Finished Run",
    status: "done",
    timeoutSec: 3600,
    noTimeout: false,
  });

  assert.equal(
    (await sidecar.fetchJson("/api/runs/missing_to_run/timeout", { method: "POST", body: JSON.stringify({ noTimeout: true }) })).status,
    404,
  );
  assert.equal(
    (await sidecar.fetchJson("/api/runs/to_done_1/timeout", { method: "POST", body: JSON.stringify({ noTimeout: true }) })).status,
    409,
  );

  const browserBin = findBrowserBin();
  if (!browserBin || typeof WebSocket !== "function") {
    // Still verify API disable works without browser/WebSocket CDP support
    const disApi = await sidecar.fetchJson("/api/runs/to_active_1/timeout", {
      method: "POST",
      body: JSON.stringify({ noTimeout: true }),
    });
    assert.equal(disApi.status, 200);
    assert.equal(disApi.json.run.noTimeout, true);
    assert.equal(disApi.json.run.timeoutSec, null);
    if (typeof WebSocket !== "function") {
      t.skip("Global WebSocket API unavailable on this Node.js version");
    }
    return;
  }

  const page = await launchCdp({ url: sidecar.uiUrl });
  onCleanup(() => page.close());

  await waitFor(() => page.evaluate("document.querySelector('#select-default-timeout').value === '7200'"), {
    label: "UI synced default timeout 7200",
  });

  // Toggle Auto-stop OFF in UI -> persists & shows ∞ Unlimited badge
  await page.evaluate("document.querySelector('#toggle-auto-timeout').click()");
  await waitFor(
    () =>
      page.evaluate(
        "!document.querySelector('#timeout-unlimited-badge').classList.contains('hidden') && document.querySelector('#select-default-timeout').classList.contains('hidden')",
      ),
    { label: "UI displays ∞ Unlimited badge after toggling off" },
  );
  const afterToggle = await sidecar.fetchJson("/api/settings");
  assert.equal(afterToggle.json.settings.autoTimeoutEnabled, false);

  // Open detail view for to_active_1 -> click ∞ No Limit button
  await page.evaluate(`document.querySelector('#runs-list .run-card[data-run-id="to_active_1"]').click()`);
  await waitFor(
    () => page.evaluate("!document.querySelector('#btn-disable-timeout').classList.contains('hidden')"),
    { label: "∞ No Limit button visible on timed active run" },
  );
  await page.evaluate("document.querySelector('#btn-disable-timeout').click()");
  await waitFor(
    () =>
      page.evaluate(
        "document.querySelector('#btn-disable-timeout').classList.contains('hidden') && document.querySelector('[data-testid=\"ext-swarm-detail-timeout\"]').textContent.includes('Unlimited')",
      ),
    { label: "Active run switched to ∞ Unlimited in detail view" },
  );

  assert.deepEqual(page.consoleErrors, [], `Console errors: ${page.consoleErrors.join("; ")}`);
  assert.deepEqual(page.pageExceptions, [], `Page exceptions: ${page.pageExceptions.join("; ")}`);
});

test("Grok provider test caches flavor and sidecar MCP routes lock the actual JSON/TOML targets", async (t) => {
  const sb = createTempSandbox("ext-swarm-grok-api-");
  const onCleanup = withSandboxCleanup(t, sb);
  const grok = path.join(sb.binDir, "grok.mjs");
  const calls = path.join(sb.root, "calls");
  fs.writeFileSync(grok, 'import fs from "node:fs"; fs.appendFileSync(' + JSON.stringify(calls) + ', "1");' +
    'console.log(process.argv.includes("--version") ? "1.1.7" : "OpenTUI");');
  const sidecar = await startIsolatedSidecar({ swarmDir: sb.swarmDir, baseEnv: sb.env, extraEnv: {
    GROK_BIN: grok, EXTERNAL_SWARM_ENABLED_AGENTS: "grok",
  } });
  onCleanup(() => sidecar.stop());
  const readGrok = async () => (await sidecar.fetchJson("/api/capabilities")).json.agents.find(({ id }) => id === "grok");
  const post = (endpoint) => sidecar.fetchJson("/api/providers/" + endpoint, { method: "POST", body: "{}" });
  assert.equal((await readGrok()).flavor, null);
  assert.ok(!fs.existsSync(calls));
  assert.equal((await post("grok/test")).json.flavor, "grok-cli");
  assert.equal((await readGrok()).flavor, "grok-cli");
  assert.equal(fs.readFileSync(calls, "utf8"), "11");
  const [batch, sync] = await Promise.all([post("sync-all-mcp"), post("grok/sync-mcp")]);
  assert.equal(batch.json.ok, true);
  assert.equal(sync.json.ok, true);
  assert.equal(batch.json.results.find(({ id }) => id === "grok").path, sync.json.path);
  assert.equal([batch.json.results.find(({ id }) => id === "grok").changed, sync.json.changed].filter(Boolean).length, 1);
  assert.equal(path.basename(sync.json.path), "user-settings.json");
  assert.equal(JSON.parse(fs.readFileSync(sync.json.path, "utf8")).mcp.servers[0].label, "External Swarm");
  assert.equal((await post("grok/unsync-mcp")).json.changed, true);
  assert.equal((await readGrok()).mcp.registered, false);
});

test("Sidecar live default Auto-stop observes settings changed by another process and finishes after the old limit", async (t) => {
  const sb = createTempSandbox("ext-swarm-timeout-extension-");
  const onCleanup = withSandboxCleanup(t, sb);
  const grok = path.join(sb.binDir, "grok.mjs");
  const released = path.join(sb.root, "release");
  fs.writeFileSync(grok, 'import fs from "node:fs";\n' +
    'const until = Date.now() + 5000;\n' +
    'while (!fs.existsSync(' + JSON.stringify(released) + ') && Date.now() < until) ' +
    'await new Promise((r) => setTimeout(r, 30));\n' +
    'console.log(JSON.stringify({ type: "text", data: "OK" }));\n' +
    'console.log(JSON.stringify({ type: "end", sessionId: "extended", stopReason: "end_turn" }));');
  const sidecar = await startIsolatedSidecar({ swarmDir: sb.swarmDir, baseEnv: sb.env, extraEnv: {
    GROK_BIN: grok, EXTERNAL_SWARM_GROK_FLAVOR: "grok-build", EXTERNAL_SWARM_ENABLED_AGENTS: "grok",
  } });
  onCleanup(() => sidecar.stop());
  const settings = { swarmRoot: sb.swarmDir, runsDir: sb.runsDir, env: sb.env };
  store.updateSettings({ defaultTimeoutSec: 1, autoTimeoutEnabled: true }, settings);
  const start = await sidecar.fetchJson("/api/runs/spawn", { method: "POST", body: JSON.stringify({
    agent: "grok", prompt: "wait for release", cwd: sb.root, injectMcp: false, includeHostContext: false,
  }) });
  assert.equal(start.status, 201, JSON.stringify(start.json));
  const { runId, timeoutSource } = start.json.run;
  assert.equal(timeoutSource, "default");
  store.updateSettings({ defaultTimeoutSec: 10 }, settings);
  const read = () => store.readRun(runId, { runsDir: sb.runsDir, reconcileStale: false });
  await waitFor(() => read()?.timeoutSec === 10, { timeoutMs: 4000, label: "Auto-stop rescheduled to ten seconds" });
  assert.equal(read().status, "running");
  await waitFor(() => store.readRunEvents(runId, { runsDir: sb.runsDir })
    .some((event) => event.kind === "system" && event.label === "TIMEOUT" && event.text === "Auto-stop extended to 10s"),
  { label: "extension event published" });
  fs.writeFileSync(released, "go");
  await waitFor(() => read()?.status === "done", { label: "extended run completes successfully" });
});

function copyUpdateFixture(sb) {
  const copy = path.join(sb.root, "plugin");
  fs.mkdirSync(copy);
  for (const rel of [...RUNTIME_DIRS, ...RUNTIME_FILES]) {
    fs.cpSync(path.join(PLUGIN_ROOT, rel), path.join(copy, rel), { recursive: true });
  }
  return copy;
}

function buildUpgradeArchive(sb, plugin) {
  const source = path.join(sb.root, "release");
  fs.cpSync(plugin, source, { recursive: true });
  for (const rel of ["package.json", "plugin.json", "sidecars/board/package.json"]) {
    const file = path.join(source, rel);
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    body.version = "2.7.0";
    fs.writeFileSync(file, JSON.stringify(body));
  }
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Update Fixture", "-c", "user.email=update@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + path.join(source, "empty-hooks"), ...args,
  ], { cwd: source, shell: false, windowsHide: true, timeout: 15000, maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  git("init");
  git("add", "--all");
  git("commit", "-qm", "Update fixture");
  return { sha: git("rev-parse", "HEAD").toString().trim(),
    data: git("archive", "--format=tar.gz", "--prefix=runtime/", "HEAD") };
}

async function serveUpgrade(onCleanup, archive) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url.startsWith("/raw/")) {
      res.end('{"version":"2.7.0"}');
    } else if (req.url.startsWith("/info/refs?") && archive) {
      const packet = archive.sha + " refs/heads/main\0multi_ack\n";
      res.end((Buffer.byteLength(packet) + 4).toString(16).padStart(4, "0") + packet + "0000");
    } else if (req.url.includes("/tar.gz/") && req.url.endsWith("/" + archive?.sha)) {
      res.end(archive.data);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  onCleanup(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { url: "http://127.0.0.1:" + server.address().port, requests };
}

test("update GET authentication, sandbox default, and strict apply CSRF", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const board = await startIsolatedSidecar({ swarmDir: sb.swarmDir, baseEnv: sb.env });
  onCleanup(board.stop);
  assert.equal((await board.fetchJson("/api/update", { useToken: false })).status, 401);
  assert.equal((await board.fetchJson("/api/update", { headers: { Origin: "https://example.invalid" } })).status, 403);
  const disabled = await board.fetchJson("/api/update");
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.enabled, false);
  assert.equal(disabled.json.status, "disabled");
  const post = { method: "POST", body: "{}" };
  assert.equal((await board.fetchJson("/api/update/apply", { ...post, useToken: false })).status, 401);
  assert.equal((await board.fetchJson("/api/update/apply", { method: "POST",
    headers: { Origin: board.baseUrl } })).status, 415);
  assert.equal((await board.fetchJson("/api/update/apply", { ...post,
    headers: { Origin: board.baseUrl, "Content-Type": "text/plain" } })).status, 415);
  for (const headers of [{}, { Origin: "null" }, { Origin: "https://example.invalid" }]) {
    assert.equal((await board.fetchJson("/api/update/apply", { ...post, headers })).status, 403);
  }
  assert.equal((await board.fetchJson("/api/update/check", { ...post, useToken: false })).status, 401);
  assert.equal((await board.fetchJson("/api/update/ack", { ...post, headers: { Origin: "https://example.invalid" } })).status, 403);
});

test("manual update check updates capabilities and run snapshots, then throttles", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const plugin = copyUpdateFixture(sb);
  const mock = await serveUpgrade(onCleanup);
  const board = await startIsolatedSidecar({ swarmDir: sb.swarmDir, baseEnv: sb.env,
    entry: path.join(plugin, "sidecars/board/main.mjs"), extraEnv: {
      EXTERNAL_SWARM_UPDATE_CHECK: "1", EXTERNAL_SWARM_UPDATE_TEST_BASE_URL: mock.url,
    } });
  onCleanup(board.stop);
  const ac = new AbortController();
  onCleanup(() => ac.abort());
  const get = (route) => board.fetchJson("/api/" + route);
  const post = (route) => board.fetchJson("/api/" + route, {
    method: "POST", body: "{}", headers: { Origin: board.baseUrl },
  });
  const local = await get("update");
  assert.equal(local.json.enabled, true);
  assert.equal(local.json.updateResult, null);
  const prior = (await get("capabilities")).json;
  const stream = await fetch(board.baseUrl + "/api/events", {
    headers: { "X-Sidecar-Token": board.token }, signal: ac.signal,
  });
  const reader = stream.body.getReader();
  await waitFor(async () => (await get("update")).json?.status === "available", { label: "background update check" });
  const rawRequests = () => mock.requests.filter((url) => url.startsWith("/raw/")).length;
  const priorChecks = rawRequests();
  const priorRunSig = (await get("runs")).json.sig;
  const check = await post("update/check");
  assert.equal(check.status, 200);
  assert.equal(check.json.throttled, false);
  assert.equal(check.json.latestVersion, "2.7.0");
  assert.equal(check.json.status, "available");
  assert.equal(rawRequests(), priorChecks + 1);
  const count = mock.requests.length;
  assert.equal((await post("update/check")).json.throttled, true);
  assert.equal(mock.requests.length, count);
  const capabilities = (await get("capabilities")).json;
  assert.equal(capabilities.bootId, prior.bootId);
  assert.equal(capabilities.update.latestVersion, "2.7.0");
  const runSnapshot = (await get("runs")).json;
  assert.equal(runSnapshot.update.updateAvailable, true);
  assert.notEqual(runSnapshot.sig, priorRunSig);
  const timeout = setTimeout(() => ac.abort(), 5000);
  try {
    const decoder = new TextDecoder();
    let data = "";
    while (!data.includes('"sig":' + JSON.stringify(runSnapshot.sig))) {
      const frame = await reader.read();
      assert.equal(frame.done, false);
      data += decoder.decode(frame.value, { stream: true });
    }
  } finally {
    clearTimeout(timeout);
    ac.abort();
  }
});

test("direct worker blocks a busy apply and executes a queued restart-pending receipt after the run", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const plugin = copyUpdateFixture(sb);
  const board = await startIsolatedSidecar({ swarmDir: sb.swarmDir, baseEnv: sb.env,
    entry: path.join(plugin, "sidecars/board/server.mjs"),
    extraEnv: { CLAUDE_BIN: createCliStub(sb.binDir, "claude") },
  });
  onCleanup(board.stop);
  const post = (route, body) => board.fetchJson("/api/" + route, {
    method: "POST", body: JSON.stringify(body), headers: { Origin: board.baseUrl },
  });
  const run = await post("runs/spawn", { agent: "claude", cwd: sb.cwd, prompt: "__STUB_SLEEP_MS__=1200", injectMcp: false });
  assert.equal(run.status, 201, run.text);
  const pkg = path.join(plugin, "package.json");
  fs.writeFileSync(pkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkg, "utf8")), version: "2.7.0" }));
  assert.equal((await board.fetchJson("/api/update")).json.status, "restart_pending");
  const busy = await post("update/apply", {});
  assert.equal(busy.status, 409, busy.text);
  assert.equal(busy.json.code, "ACTIVE_RUNS");
  assert.equal(busy.json.activeRunCount, 1);
  const queued = await post("update/apply", { queueIfBusy: true });
  assert.equal(queued.status, 202, queued.text);
  assert.equal(queued.json.queued, true);
  assert.equal(fs.existsSync(path.join(sb.swarmDir, "update-result.json")), false);
  const done = await waitFor(async () => {
    const { json } = await board.fetchJson("/api/update");
    return json.updateResult;
  }, { label: "queued receipt" });
  assert.equal(done.to, "2.7.0");
  assert.equal((await board.fetchJson("/api/capabilities")).json.version, "2.6.0");
  assert.equal((await board.fetchJson("/api/runs/" + run.json.run.runId)).json.run.status, "done");
});

test("launcher hot-swaps on the same port and drains its old worker without interrupting a stub run", async (t) => {
  const sb = createTempSandbox();
  const onCleanup = withSandboxCleanup(t, sb);
  const plugin = copyUpdateFixture(sb);
  const mock = await serveUpgrade(onCleanup, buildUpgradeArchive(sb, plugin));
  const board = await startIsolatedSidecar({
    swarmDir: sb.swarmDir, baseEnv: sb.env, entry: path.join(plugin, "sidecars/board/main.mjs"),
    extraEnv: { CLAUDE_BIN: createCliStub(sb.binDir, "claude"), EXTERNAL_SWARM_UPDATE_NO_RESTART: "0",
      EXTERNAL_SWARM_UPDATE_CHECK: "1", EXTERNAL_SWARM_UPDATE_TEST_BASE_URL: mock.url },
  });
  onCleanup(board.stop);
  const originalPid = board.pid;
  const caps = async () => (await board.fetchJson("/api/capabilities")).json;
  const post = (route, body) => board.fetchJson("/api/" + route, {
    method: "POST", body: JSON.stringify(body), headers: { Origin: board.baseUrl },
  });
  const old = await caps();
  assert.equal(old.version, "2.6.0");
  const start = await post("runs/spawn", { agent: "claude", cwd: sb.cwd,
    prompt: "__STUB_SLEEP_MS__=1200", injectMcp: false });
  assert.equal(start.status, 201, start.text);
  assert.equal((await board.fetchJson("/api/update")).json.activeRunCount, 1);
  const applied = await post("update/apply", { url: mock.url + "/must-not-be-used" });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.json.hotSwapping, true);
  assert.equal(applied.json.restarting, true);
  assert.equal(applied.json.restartRequired, false);
  assert.equal(applied.json.bootId, old.bootId);
  const next = await waitFor(async () => {
    try {
      const value = await caps();
      return value?.bootId !== old.bootId && value?.version === "2.7.0" && value;
    } catch { return false; }
  }, { timeoutMs: 15000, label: "new worker on original port" });
  assert.notEqual(next.uiVersion, old.uiVersion);
  assert.equal(next.updateResult.to, "2.7.0");
  assert.equal(next.updateResult.bootIdOld, old.bootId);
  assert.equal(isPidAlive(originalPid), true);
  assert.equal(board.logs().stdout.match(/\[sidecar\] listening on 127\.0\.0\.1:/g)?.length, 1);
  assert.equal(mock.requests.some((url) => url.includes("must-not-be-used")), false);
  assert.equal((await board.fetchJson("/api/update", { useToken: false })).status, 401);
  const ack = await post("update/ack", {});
  assert.equal(ack.status, 200);
  assert.equal(ack.json.acknowledged, true);
  assert.equal((await caps()).updateResult, null);
  const completed = await waitFor(async () => {
    const { json } = await board.fetchJson("/api/runs/" + start.json.run.runId);
    return json?.run?.status === "done" && json.run;
  }, { label: "old worker completes owned run" });
  assert.equal(completed.exitCode, 0);
  assert.doesNotMatch(board.logs().stderr, /EPIPE|hot-reload failed/);
});
