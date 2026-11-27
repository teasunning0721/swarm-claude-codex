import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { PLUGIN_ROOT } from "./env.mjs";

export function requirePluginFile(relPath) {
  const abs = path.isAbsolute(relPath) ? relPath : path.join(PLUGIN_ROOT, relPath);
  assert.ok(
    fs.existsSync(abs),
    `Missing required plugin file (M1/M2/M3 not yet implemented?): ${relPath} (checked ${abs})`,
  );
  return abs;
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function killPidTree(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(num), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-num, "SIGKILL");
      } catch {
        process.kill(num, "SIGKILL");
      }
    }
  } catch {
    // Process already exited
  }
}

export function runNodeScript(scriptPathOrRel, args = [], { env, cwd, stdin, timeoutMs = 30000 } = {}) {
  const resolved = requirePluginFile(scriptPathOrRel);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [resolved, ...args], {
      cwd: cwd || PLUGIN_ROOT,
      env: env || process.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });

    if (stdin !== undefined && stdin !== null) {
      child.stdin.write(stdin);
    }
    child.stdin.end();

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killPidTree(child.pid);
    }, timeoutMs);
    timer.unref();

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        signal: null,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        signal: signal || null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });
  });
}

export function spawnNodeBackground(scriptPathOrRel, args = [], { env, cwd } = {}) {
  const resolved = requirePluginFile(scriptPathOrRel);
  const child = spawn(process.execPath, [resolved, ...args], {
    cwd: cwd || PLUGIN_ROOT,
    env: env || process.env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  return {
    child,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    kill() {
      if (child.pid) killPidTree(child.pid);
    },
  };
}

export function parseJsonStdout(result, context = "CLI output") {
  const raw = String(result?.stdout || "").trim();
  assert.ok(
    raw.length > 0,
    `${context}: expected JSON stdout but got empty stdout (exitCode=${result?.exitCode}, stderr=${result?.stderr})`,
  );
  try {
    return JSON.parse(raw);
  } catch (err) {
    assert.fail(
      `${context}: invalid JSON stdout (${err.message}). exitCode=${result?.exitCode}\nstdout=${raw.slice(0, 600)}\nstderr=${String(result?.stderr || "").slice(0, 600)}`,
    );
  }
}

export function readRunFromStore(swarmDir, runId) {
  const runPath = path.join(swarmDir, "runs", runId);
  if (!fs.existsSync(runPath)) return null;
  const metaFile = path.join(runPath, "meta.json");
  const eventsFile = path.join(runPath, "events.jsonl");

  let meta = null;
  let rawMetaText = "";
  let metaParseError = null;
  if (fs.existsSync(metaFile)) {
    rawMetaText = fs.readFileSync(metaFile, "utf8");
    try {
      meta = JSON.parse(rawMetaText);
    } catch (err) {
      metaParseError = err.message;
    }
  }

  const events = [];
  let rawEventsText = "";
  if (fs.existsSync(eventsFile)) {
    rawEventsText = fs.readFileSync(eventsFile, "utf8");
    for (const line of rawEventsText.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // Ignore partial trailing line
      }
    }
  }

  return { runId, meta, metaParseError, events, rawMetaText, rawEventsText };
}

export function readRunsFromStore(swarmDir) {
  const runsDir = path.join(swarmDir, "runs");
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const item = readRunFromStore(swarmDir, entry.name);
    if (item) out.push(item);
  }
  return out;
}

export function seedRunFixture(swarmDir, meta, events = []) {
  assert.ok(meta && meta.runId, "seedRunFixture requires meta.runId");
  const now = Date.now();
  const dir = path.join(swarmDir, "runs", meta.runId);
  fs.mkdirSync(dir, { recursive: true });
  const fullMeta = {
    agent: "claude",
    model: "claude-fixture",
    resolvedModel: meta.model || "claude-fixture",
    effort: "",
    mode: "readonly",
    cwd: swarmDir,
    title: meta.title || meta.runId,
    prompt: meta.prompt ?? "fixture prompt",
    resume: "",
    status: "done",
    pid: null,
    parentPid: null,
    sessionId: "",
    startedAt: now - 2000,
    updatedAt: now,
    finishedAt: meta.status && ["running", "starting"].includes(meta.status) ? null : now,
    durationMs: 2000,
    exitCode: meta.status && ["running", "starting"].includes(meta.status) ? null : 0,
    timedOut: false,
    eventCount: events.length,
    toolCount: 0,
    lastEvent: "Completed fixture",
    usage: null,
    costUsd: null,
    finalTextPreview: "",
    stderrTail: "",
    parentRunId: null,
    rootRunId: meta.runId,
    caller: "cli",
    callerRunId: null,
    depth: 0,
    childRunIds: [],
    mcpInjected: false,
    ...meta,
  };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(fullMeta, null, 2), "utf8");
  const jsonl = events.map((ev) => JSON.stringify({ ts: now, kind: "text", label: "MSG", text: "", ...ev })).join("\n");
  fs.writeFileSync(path.join(dir, "events.jsonl"), jsonl ? jsonl + "\n" : "", "utf8");
  return fullMeta;
}

export async function waitForCondition(fn, { timeoutMs = 15000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ""}`,
  );
}

export function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const runGit = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    return r;
  };
  runGit(["init"]);
  runGit(["config", "user.email", "e2e@example.test"]);
  runGit(["config", "user.name", "E2E Test"]);
  fs.writeFileSync(path.join(dir, "sample.js"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
  runGit(["add", "sample.js"]);
  runGit(["commit", "-m", "init"]);
  return dir;
}

export function spawnMcpClient({ scriptPath = "lib/mcp-server.mjs", command, args = [], env, cwd } = {}) {
  let bin = command;
  let spawnArgs = [...args];
  if (!bin) {
    const abs = requirePluginFile(scriptPath);
    bin = process.execPath;
    spawnArgs = [abs, ...args];
  }

  const child = spawn(bin, spawnArgs, {
    cwd: cwd || PLUGIN_ROOT,
    env: env || process.env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let buffer = "";
  let stderr = "";
  let closed = false;
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { stderr += c; });

  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  child.on("close", (code) => {
    closed = true;
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP server exited unexpectedly (code=${code}). stderr=${stderr}`));
    }
    pending.clear();
  });

  child.on("error", (err) => {
    closed = true;
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 15000) {
    assert.ok(!closed, `MCP server already closed. stderr=${stderr}`);
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms. stderr=${stderr}`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  function notify(method, params = {}) {
    if (closed) return;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async function initialize(timeoutMs = 10000) {
    const res = await request(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "e2e-mcp-client", version: "1.0.0" },
      },
      timeoutMs,
    );
    notify("notifications/initialized", {});
    return res;
  }

  async function close() {
    if (!closed) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (child.pid) killPidTree(child.pid);
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  return {
    child,
    get stderr() { return stderr; },
    initialize,
    request,
    notify,
    close,
  };
}
