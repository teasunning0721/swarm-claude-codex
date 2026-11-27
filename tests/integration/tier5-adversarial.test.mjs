import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATE_ROOT = path.resolve(__dirname, "..", "..");
const PLUGIN_ROOT = fs.existsSync(path.join(CANDIDATE_ROOT, "lib", "runner.mjs"))
  ? CANDIDATE_ROOT
  : path.resolve(
      process.env.EXTERNAL_SWARM_PLUGIN_DIR ||
        path.join(os.homedir(), ".gemini", "config", "plugins", "external-swarm"),
    );

const runnerMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "lib", "runner.mjs")).href);
const storeMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "lib", "store.mjs")).href);
const parsersMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "lib", "parsers.mjs")).href);
const mcpMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "lib", "mcp-server.mjs")).href);
const setupMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "setup.mjs")).href);

const SIDECAR_MAIN = path.join(PLUGIN_ROOT, "sidecars", "board", "main.mjs");
const DELEGATE_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "delegate.mjs");
const REAL_LIVE_PORT = 3846;

const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);

function createSandbox(t, prefix = "ext-swarm-t5-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const swarmDir = path.join(root, "swarm");
  const runsDir = path.join(swarmDir, "runs");
  const binDir = path.join(root, "bin");
  const cwd = path.join(root, "work");
  const home = path.join(root, "home");
  const localAppData = path.join(root, "localappdata");
  const xdgState = path.join(root, "xdgstate");

  for (const d of [runsDir, binDir, cwd, home, localAppData, xdgState]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    XDG_STATE_HOME: xdgState,
    CODEX_HOME: path.join(home, ".codex"),
    AGY_SWARM_CONSOLE_DIR: swarmDir,
  };
  delete env.CLAUDE_BIN;
  delete env.CODEX_BIN;
  delete env.EXTERNAL_SWARM_PARENT_RUN_ID;
  delete env.EXTERNAL_SWARM_ROOT_RUN_ID;
  delete env.EXTERNAL_SWARM_CALLER;
  delete env.AGY_DELEGATION_DEPTH;

  const closers = [];
  t.after(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      try {
        await fn();
      } catch {
        // Best-effort teardown
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  return {
    root,
    swarmDir,
    runsDir,
    binDir,
    cwd,
    home,
    localAppData,
    env,
    onCleanup(fn) {
      closers.push(fn);
    },
  };
}

function createMockCli(dir, name, jsBody) {
  const jsPath = path.join(dir, `${name}.impl.mjs`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }
  const shPath = path.join(dir, name);
  fs.writeFileSync(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return shPath;
}

function killPidTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

async function startIsolatedSidecarSafe(sb, extraEnv = {}) {
  const token = crypto.randomBytes(10).toString("hex");
  const childEnv = {
    ...sb.env,
    ...extraEnv,
    AGY_SWARM_CONSOLE_DIR: sb.swarmDir,
    ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
    EXTERNAL_SWARM_PORT: "0",
    PORT: "0",
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
  };

  async function spawnOnce() {
    const child = spawn(process.execPath, [SIDECAR_MAIN], {
      cwd: path.dirname(SIDECAR_MAIN),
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
      child.stderr.on("data", (c) => {
        stderr += c;
      });
      child.on("close", (code) => {
        exited = true;
        clearTimeout(timer);
        reject(new Error(`Sidecar exited ${code}. stderr=${stderr}`));
      });
    });
    child.on("close", () => {
      exited = true;
    });
    async function stopChild() {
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
    return { port, stopChild };
  }

  let instance = null;
  for (let i = 0; i < 6; i += 1) {
    const candidate = await spawnOnce();
    if (
      Number.isInteger(candidate.port) &&
      candidate.port > 0 &&
      !FETCH_BAD_PORTS.has(candidate.port) &&
      candidate.port !== REAL_LIVE_PORT
    ) {
      instance = candidate;
      break;
    }
    await candidate.stopChild();
  }
  assert.ok(instance, "Failed to bind safe ephemeral sidecar port");
  sb.onCleanup(() => instance.stopChild());

  const baseUrl = `http://127.0.0.1:${instance.port}`;
  return {
    port: instance.port,
    token,
    baseUrl,
    uiUrl: `${baseUrl}/?token=${encodeURIComponent(token)}`,
    async fetchJson(p, opts = {}) {
      const headers = new Headers(opts.headers || {});
      if (!headers.has("X-Sidecar-Token")) headers.set("X-Sidecar-Token", token);
      if (opts.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      const res = await fetch(`${baseUrl}${p}`, { ...opts, headers });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, json, text };
    },
  };
}

function findBrowserBin() {
  for (const key of ["CHROME_BIN", "EDGE_BIN", "BROWSER_BIN"]) {
    const val = (process.env[key] || "").trim();
    if (val && fs.existsSync(val)) return val;
  }
  const candidates = [];
  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pfx86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    for (const dir of (process.env.PATH || "").split(path.delimiter)) {
      if (!dir) continue;
      for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
        candidates.push(path.join(dir, name));
      }
    }
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  return candidates.find((p) => fs.existsSync(p)) || "";
}

async function openCdpPage(sb, browserBin, url) {
  const userDataDir = fs.mkdtempSync(path.join(sb.root, "cdp-"));
  let stderr = "";
  const child = spawn(
    browserBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--window-size=900,720",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => {
    stderr += c;
  });

  let dbgPort = 0;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const m = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) {
      dbgPort = Number.parseInt(m[1], 10);
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(dbgPort > 0, `Chrome DevTools port not found: ${stderr}`);

  const targets = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  assert.ok(pageTarget, "Missing CDP page target");

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  const pageExceptions = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result || {});
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      consoleErrors.push((msg.params.args || []).map((a) => a.value ?? a.description).join(" "));
    } else if (msg.method === "Runtime.exceptionThrown") {
      pageExceptions.push(msg.params?.exceptionDetails?.text || "exception");
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expr) => {
    const res = await send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  sb.onCleanup(async () => {
    try {
      await send("Browser.close");
    } catch {}
    try {
      ws.close();
    } catch {}
    if (child.pid && child.exitCode === null) {
      const closed = new Promise((resolve) => {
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
  });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url });
  for (let i = 0; i < 60; i += 1) {
    if (await evaluate("document.readyState === 'complete'")) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  return { evaluate, consoleErrors, pageExceptions };
}

// ---------------------------------------------------------------------------
// T5-01..T5-13: Adversarial Unit & Integration Coverage
// ---------------------------------------------------------------------------

test("T5-01 (BUG-06): resolveCodexReviewModelFromHostConfig handles '[' inside multiline strings/arrays and '~/' tilde catalog path", (t) => {
  const sb = createSandbox(t, "t5-toml-");
  const codexHome = path.join(sb.home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "catalog.json"),
    JSON.stringify({ models: [{ slug: "model-alpha" }] }),
    "utf8",
  );

  // 1) """...""" containing [not_a_section]
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'banner = """',
      "[not_a_section]",
      '"""',
      'model_provider = "custom"',
      'model = "model-alpha"',
      'model_catalog_json = "catalog.json"',
    ].join("\n"),
    "utf8",
  );
  assert.equal(
    runnerMod.resolveCodexReviewModelFromHostConfig({ ...sb.env, CODEX_HOME: codexHome }),
    "model-alpha",
  );

  // 2) '''...''' containing [not_a_section]
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      "banner = '''",
      "[not_a_section]",
      "'''",
      'model_provider = "custom"',
      'model = "model-alpha"',
      'model_catalog_json = "catalog.json"',
    ].join("\n"),
    "utf8",
  );
  assert.equal(
    runnerMod.resolveCodexReviewModelFromHostConfig({ ...sb.env, CODEX_HOME: codexHome }),
    "model-alpha",
  );

  // 3) Nested multiline array [[...]] starting a line with '['
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      "matrix = [",
      '  ["a", "b"]',
      "]",
      'model_provider = "custom"',
      'model = "model-alpha"',
      'model_catalog_json = "catalog.json"',
    ].join("\n"),
    "utf8",
  );
  assert.equal(
    runnerMod.resolveCodexReviewModelFromHostConfig({ ...sb.env, CODEX_HOME: codexHome }),
    "model-alpha",
  );

  // 4) ~/ tilde expansion for model_catalog_json
  const homeCatalog = path.join(sb.home, "tilde-catalog.json");
  fs.writeFileSync(homeCatalog, JSON.stringify({ models: [{ slug: "model-tilde" }] }), "utf8");
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'model_provider = "openai"',
      'model = "model-tilde"',
      'model_catalog_json = "~/tilde-catalog.json"',
    ].join("\n"),
    "utf8",
  );
  assert.equal(
    runnerMod.resolveCodexReviewModelFromHostConfig({ ...sb.env, CODEX_HOME: codexHome }),
    "model-tilde",
  );
});

test("T5-02 (BUG-01): Concurrent multi-process sibling createRun({ parentRunId }) preserves all childRunIds", async (t) => {
  const sb = createSandbox(t, "t5-sibling-race-");
  const parent = storeMod.createRun({
    agent: "claude",
    title: "Parent",
    prompt: "p",
    runsDir: sb.runsDir,
  });

  const goFile = path.join(sb.root, "go.signal");
  const workerScript = path.join(sb.root, "sibling-worker.mjs");
  fs.writeFileSync(
    workerScript,
    `
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const store = await import(${JSON.stringify(pathToFileURL(path.join(PLUGIN_ROOT, "lib", "store.mjs")).href)});
const [runsDir, parentId, goFile, idx] = process.argv.slice(2);
while (!fs.existsSync(goFile)) {}
const c = store.createRun({ agent: "codex", title: "Child " + idx, prompt: "c", parentRunId: parentId, runsDir });
console.log(c.runId);
`,
    "utf8",
  );

  const procs = [];
  for (let i = 0; i < 8; i += 1) {
    procs.push(
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [workerScript, sb.runsDir, parent.runId, goFile, String(i)], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("close", (code) => {
          if (code !== 0) reject(new Error(err || `exit ${code}`));
          else resolve(out.trim());
        });
      }),
    );
  }
  await new Promise((r) => setTimeout(r, 250));
  fs.writeFileSync(goFile, "GO", "utf8");
  const childIds = await Promise.all(procs);

  const parentAfter = storeMod.readRun(parent.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.equal(parentAfter.childRunIds.length, 8);
  for (const cid of childIds) {
    assert.ok(parentAfter.childRunIds.includes(cid), `Lost childRunId ${cid} in sibling RMW race`);
  }
});

test("T5-03 (BUG-02): Concurrent multi-process updateRun never drops updates or corrupts meta.json", async (t) => {
  const sb = createSandbox(t, "t5-atomic-rmw-");
  const run = storeMod.createRun({
    agent: "claude",
    title: "Contention",
    prompt: "p",
    runsDir: sb.runsDir,
  });

  const goFile = path.join(sb.root, "go.signal");
  const writerScript = path.join(sb.root, "writer.mjs");
  fs.writeFileSync(
    writerScript,
    `
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const store = await import(${JSON.stringify(pathToFileURL(path.join(PLUGIN_ROOT, "lib", "store.mjs")).href)});
const [runsDir, runId, goFile, tag] = process.argv.slice(2);
while (!fs.existsSync(goFile)) {}
let nulls = 0;
for (let i = 0; i < 40; i += 1) {
  const res = store.updateRun(runId, { ["k_" + tag]: i }, { runsDir });
  if (!res) nulls += 1;
}
console.log(JSON.stringify({ tag, nulls }));
`,
    "utf8",
  );

  const procs = [0, 1, 2, 3].map(
    (i) =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [writerScript, sb.runsDir, run.runId, goFile, `w${i}`], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("close", (code) => {
          if (code !== 0) reject(new Error(err || `exit ${code}`));
          else resolve(JSON.parse(out.trim()));
        });
      }),
  );

  await new Promise((r) => setTimeout(r, 250));
  fs.writeFileSync(goFile, "GO", "utf8");
  const results = await Promise.all(procs);
  for (const r of results) {
    assert.equal(r.nulls, 0, `Writer ${r.tag} experienced ${r.nulls} dropped updateRun() calls`);
  }

  const finalMeta = storeMod.readRun(run.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.ok(finalMeta, "Final meta.json must be readable");
  for (const tag of ["w0", "w1", "w2", "w3"]) {
    assert.equal(finalMeta[`k_${tag}`], 39, `Lost final update for k_${tag}`);
  }
});

test("T5-04 (BUG-05): clearFinishedRuns clears >500 finished runs and finished runs alongside 500 active runs", (t) => {
  const sb1 = createSandbox(t, "t5-clear-505-");
  for (let i = 0; i < 505; i += 1) {
    const id = `20260101000000-claude-${String(i).padStart(4, "0")}`;
    fs.mkdirSync(path.join(sb1.runsDir, id), { recursive: true });
    storeMod.writeJsonAtomic(path.join(sb1.runsDir, id, "meta.json"), {
      runId: id,
      agent: "claude",
      status: "done",
      startedAt: 1000 + i,
      updatedAt: 1000 + i,
    });
  }
  const removed1 = storeMod.clearFinishedRuns({ runsDir: sb1.runsDir });
  assert.equal(removed1, 505);
  assert.equal(storeMod.listRuns({ limit: 0, reconcileStale: false, runsDir: sb1.runsDir }).length, 0);

  const sb2 = createSandbox(t, "t5-clear-mixed-");
  for (let i = 0; i < 500; i += 1) {
    const id = `20260101000000-claude-a${String(i).padStart(4, "0")}`;
    fs.mkdirSync(path.join(sb2.runsDir, id), { recursive: true });
    storeMod.writeJsonAtomic(path.join(sb2.runsDir, id, "meta.json"), {
      runId: id,
      agent: "claude",
      status: "running",
      pid: process.pid,
      startedAt: 2000 + i,
      updatedAt: Date.now(),
    });
  }
  for (let i = 0; i < 10; i += 1) {
    const id = `20260101000000-claude-d${String(i).padStart(4, "0")}`;
    fs.mkdirSync(path.join(sb2.runsDir, id), { recursive: true });
    storeMod.writeJsonAtomic(path.join(sb2.runsDir, id, "meta.json"), {
      runId: id,
      agent: "claude",
      status: "done",
      startedAt: 1000 + i,
      updatedAt: 1000 + i,
    });
  }
  const removed2 = storeMod.clearFinishedRuns({ runsDir: sb2.runsDir });
  assert.equal(removed2, 10);
});

test("T5-05 (BUG-07): createStreamParser safely handles reasoning.summary objects, null array entries, and truncated EOF", () => {
  const codexParser = parsersMod.createStreamParser("codex");
  const codexEvents = [];
  codexParser.feedStdout(
    `${JSON.stringify({
      type: "item.completed",
      item: { type: "reasoning", summary: [{ type: "summary_text", text: "Plan A" }] },
    })}\n`,
    (e) => codexEvents.push(e),
  );
  codexParser.feedStdout(
    `${JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: [null, { kind: "edit", path: "a.js" }] },
    })}\n`,
    (e) => codexEvents.push(e),
  );
  codexParser.feedStdout('{"partial_unclosed": true', (e) => codexEvents.push(e));
  codexParser.flush((e) => codexEvents.push(e));

  assert.equal(codexEvents[0].text, "Plan A");
  assert.equal(codexEvents[0].text.includes("[object Object]"), false);
  assert.ok(codexEvents.some((e) => e.label === "FILE" && e.text.includes("edit:a.js")));

  const claudeParser = parsersMod.createStreamParser("claude");
  const claudeEvents = [];
  claudeParser.feedStdout(
    `${JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", content: [null, "plain", { text: "obj" }] },
        ],
      },
    })}\n`,
    (e) => claudeEvents.push(e),
  );
  claudeParser.flush((e) => claudeEvents.push(e));
  assert.ok(claudeEvents.some((e) => e.label === "T-OK" && e.text.includes("obj")));
});

test("T5-06 (BUG-08): followUpRun rejects invalid mode instead of silently downgrading to readonly", async (t) => {
  const sb = createSandbox(t, "t5-followup-mode-");
  const r = storeMod.createRun({
    agent: "claude",
    title: "Base",
    prompt: "p",
    runsDir: sb.runsDir,
  });
  storeMod.updateRun(r.runId, { status: "done", sessionId: "sess-1" }, { runsDir: sb.runsDir });

  await assert.rejects(
    () =>
      runnerMod.followUpRun(r.runId, {
        prompt: "hi",
        mode: "invalid_mode_xyz",
        env: sb.env,
        runsDir: sb.runsDir,
        swarmRoot: sb.swarmDir,
      }),
    /Invalid --mode/i,
  );
});

test("T5-07 (BUG-11 + BOM): setup.mjs handles UTF-8 BOM in config.toml and preserves win32 CRLF on fresh config.toml", (t) => {
  const sb = createSandbox(t, "t5-setup-bom-eol-");
  const codexHome = path.join(sb.home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });

  // 1) BOM at start of config.toml
  const bomToml = '\uFEFF[mcp_servers.external_swarm]\ncommand = "old"\nargs = ["old.mjs"]\n';
  fs.writeFileSync(path.join(codexHome, "config.toml"), bomToml, "utf8");
  assert.equal(setupMod.extractTomlSection(bomToml, "mcp_servers.external_swarm").found, true);

  const installBom = setupMod.runSetup(
    { yes: true, skipAntigravity: true, skipSkills: true, skipClaude: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: PLUGIN_ROOT },
  );
  assert.equal(installBom.ok, true);
  const afterBom = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.equal((afterBom.match(/\[mcp_servers\.external_swarm\]/g) || []).length, 1);

  // 2) Fresh win32 config.toml uses CRLF
  const sbWin = createSandbox(t, "t5-setup-win-crlf-");
  const winCodexCfg = path.join(sbWin.home, ".codex", "config.toml");
  setupMod.runSetup(
    { yes: true, skipAntigravity: true, skipSkills: true, skipClaude: true },
    { env: sbWin.env, platform: "win32", homeDir: sbWin.home, sourcePluginDir: PLUGIN_ROOT },
  );
  const winToml = fs.readFileSync(winCodexCfg, "utf8");
  assert.equal(winToml.includes("\r\n"), true, "Fresh config.toml on win32 should use CRLF");
});

test("T5-08 (BUG-10): spawnRun meta.eventCount matches actual events.jsonl line count", async (t) => {
  const sb = createSandbox(t, "t5-event-count-");
  const claudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-ev-1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );
  const res = await runnerMod.spawnRun({
    agent: "claude",
    bin: claudeBin,
    cwd: sb.cwd,
    prompt: "count events",
    injectMcp: false,
    env: sb.env,
    runsDir: sb.runsDir,
    swarmRoot: sb.swarmDir,
  });
  const storedEvents = storeMod.readRunEvents(res.runId, { runsDir: sb.runsDir });
  const storedMeta = storeMod.readRun(res.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.equal(storedMeta.eventCount, storedEvents.length);
});

test("T5-09 (BUG-12 + Framing): MCP stdio handles split UTF-8, id:0, batch rejection, concurrent calls, invalid parentRunId, and same-chunk cancel", async (t) => {
  const sb = createSandbox(t, "t5-mcp-adv-");
  const claudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-mcp-adv" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "MCP_ADV_OK" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const received = [];
  let buf = "";
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) {
      if (l.trim()) received.push(JSON.parse(l));
    }
  });

  const srv = mcpMod.startStdioMcpServer({
    stdin,
    stdout,
    stderr,
    env: { ...sb.env, CLAUDE_BIN: claudeBin },
    cwd: sb.cwd,
    exitOnClose: false,
  });
  sb.onCleanup(() => srv.stop());

  // 1) Split multi-byte UTF-8 JSON-RPC ping with id: 0
  const pingBuf = Buffer.from(
    `${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping", params: { note: "测试🚀" } })}\n`,
    "utf8",
  );
  const splitAt = pingBuf.indexOf(Buffer.from("🚀", "utf8")) + 2;
  stdin.write(pingBuf.subarray(0, splitAt));
  stdin.write(pingBuf.subarray(splitAt));

  // 2) Batch array -> -32600 Invalid Request
  stdin.write(`${JSON.stringify([{ jsonrpc: "2.0", id: 2, method: "ping" }])}\n`);

  // 3) Invalid parentRunId rejected
  stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "external_swarm_spawn",
        arguments: { agent: "claude", prompt: "hi", parentRunId: "../evil" },
      },
    })}\n`,
  );

  // 4) Same-chunk tools/call + notifications/cancelled
  stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "external_swarm_spawn", arguments: { agent: "claude", prompt: "should cancel" } },
    })}\n${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 4 },
    })}\n`,
  );

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && received.length < 4) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(received.length, 4);

  const r0 = received.find((m) => m.id === 0);
  assert.deepEqual(r0?.result, {});

  const rBatch = received.find((m) => m.id === null && m.error);
  assert.equal(rBatch?.error?.code, -32600);

  const rInvalidParent = received.find((m) => m.id === 3);
  assert.equal(rInvalidParent?.result?.isError, true);

  const rCancelled = received.find((m) => m.id === 4);
  assert.equal(rCancelled?.result?.isError, true);
  assert.match(rCancelled?.result?.content?.[0]?.text || "", /cancel/i);
});

test("T5-10 (BUG-03 & BUG-04): Sidecar UI updates live timeline past 1500 events and blocks startedAt attribute injection", async (t) => {
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createSandbox(t, "t5-cdp-adv-");
  const now = Date.now();

  const runIdA = "20261127000001-claude-1500ev";
  fs.mkdirSync(path.join(sb.runsDir, runIdA), { recursive: true });
  storeMod.writeJsonAtomic(path.join(sb.runsDir, runIdA, "meta.json"), {
    runId: runIdA,
    agent: "claude",
    status: "running",
    pid: process.pid,
    title: "Sliding 1500",
    startedAt: now - 5000,
    updatedAt: now,
    eventCount: 1500,
    toolCount: 0,
  });
  const lines = [];
  for (let i = 0; i < 1500; i += 1) {
    lines.push(JSON.stringify({ ts: now + i, kind: "text", label: "MSG", text: `EV_ITEM_${i}` }));
  }
  fs.writeFileSync(path.join(sb.runsDir, runIdA, "events.jsonl"), `${lines.join("\n")}\n`, "utf8");

  const runIdB = "20261127000002-claude-attrxss";
  fs.mkdirSync(path.join(sb.runsDir, runIdB), { recursive: true });
  storeMod.writeJsonAtomic(path.join(sb.runsDir, runIdB, "meta.json"), {
    runId: runIdB,
    agent: "claude",
    status: "running",
    pid: process.pid,
    title: "Attr XSS",
    startedAt: '1" data-injected="PWNED',
    updatedAt: now,
    eventCount: 0,
    toolCount: 0,
  });
  fs.writeFileSync(path.join(sb.runsDir, runIdB, "events.jsonl"), "", "utf8");

  const sidecar = await startIsolatedSidecarSafe(sb);
  const page = await openCdpPage(sb, browserBin, sidecar.uiUrl);

  for (let i = 0; i < 60; i += 1) {
    if (await page.evaluate(`Boolean(document.querySelector('#runs-list [data-run-id="${runIdA}"]'))`)) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  // 1) startedAt must not inject attributes into DOM
  const injected = await page.evaluate(`document.querySelector('[data-injected]')?.getAttribute('data-injected') ?? null`);
  assert.equal(injected, null, "Unescaped startedAt injected HTML attribute into DOM");

  // 2) Live timeline past 1500 events must render new sliding-window event
  await page.evaluate(`document.querySelector('#runs-list [data-run-id="${runIdA}"]').click()`);
  for (let i = 0; i < 40; i += 1) {
    if (await page.evaluate(`Boolean(document.querySelector('#timeline')?.lastElementChild?.textContent?.includes('EV_ITEM_1499'))`)) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  fs.appendFileSync(
    path.join(sb.runsDir, runIdA, "events.jsonl"),
    `${JSON.stringify({ ts: now + 2000, kind: "text", label: "MSG", text: "EV_ITEM_1500_NEW" })}\n`,
    "utf8",
  );
  storeMod.updateRun(runIdA, { eventCount: 1501, lastEvent: "EV_ITEM_1500_NEW" }, { runsDir: sb.runsDir });

  let sawNew = false;
  for (let i = 0; i < 40; i += 1) {
    sawNew = await page.evaluate(`Boolean(document.querySelector('#timeline')?.lastElementChild?.textContent?.includes('EV_ITEM_1500_NEW'))`);
    if (sawNew) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(sawNew, true, "Timeline froze at 1500 events and failed to show EV_ITEM_1500_NEW");
  assert.deepEqual(page.consoleErrors, []);
  assert.deepEqual(page.pageExceptions, []);
});

test("T5-11 (Sidecar API validation): Sidecar rejects invalid followup mode and invalid spawn cwd/timeout cleanly", async (t) => {
  const sb = createSandbox(t, "t5-api-val-");
  const sidecar = await startIsolatedSidecarSafe(sb);

  const badCwd = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "hi", cwd: path.join(sb.root, "nonexistent") }),
  });
  assert.equal(badCwd.status, 400);

  const badTimeout = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "hi", cwd: sb.cwd, timeoutSec: 0 }),
  });
  assert.equal(badTimeout.status, 400);

  const r = storeMod.createRun({ agent: "claude", title: "FU", prompt: "p", cwd: sb.cwd, runsDir: sb.runsDir });
  storeMod.updateRun(r.runId, { status: "done", sessionId: "sess-fu" }, { runsDir: sb.runsDir });

  const badFuMode = await sidecar.fetchJson(`/api/runs/${r.runId}/followup`, {
    method: "POST",
    body: JSON.stringify({ prompt: "next", mode: "bogus_mode" }),
  });
  assert.equal(badFuMode.status, 400);
});

test("T5-12 (BUG-09): Multi-client SSE isolation prevents new client connect from starving existing client", async (t) => {
  const sb = createSandbox(t, "t5-sse-multi-");
  const runId = "20261127000010-claude-ssemulti";
  fs.mkdirSync(path.join(sb.runsDir, runId), { recursive: true });
  storeMod.writeJsonAtomic(path.join(sb.runsDir, runId, "meta.json"), {
    runId,
    agent: "claude",
    status: "running",
    pid: process.pid,
    title: "SSE Multi",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    eventCount: 0,
    toolCount: 0,
  });
  fs.writeFileSync(path.join(sb.runsDir, runId, "events.jsonl"), "", "utf8");

  const sidecar = await startIsolatedSidecarSafe(sb);

  async function openSseStream() {
    const ac = new AbortController();
    sb.onCleanup(() => ac.abort());
    const res = await fetch(`${sidecar.baseUrl}/api/events`, {
      signal: ac.signal,
      headers: { Accept: "text/event-stream" },
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const queue = [];

    async function readFramesUntil(predicate, timeoutMs = 6000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        while (queue.length > 0) {
          const item = queue.shift();
          if (predicate(item)) return item;
        }
        const rem = Math.max(50, deadline - Date.now());
        const chunkRes = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), rem)),
        ]);
        if (chunkRes?.timeout || chunkRes?.done) break;
        buf += decoder.decode(chunkRes.value, { stream: true });
        const parts = buf.split(/\r?\n\r?\n/);
        buf = parts.pop() ?? "";
        for (const p of parts) {
          const dataLine = p.split(/\r?\n/).find((l) => l.startsWith("data:"));
          if (!dataLine) continue;
          try {
            queue.push(JSON.parse(dataLine.slice(5).trim()));
          } catch {}
        }
      }
      assert.fail("Timed out waiting for SSE frame");
    }

    return { ac, readFramesUntil };
  }

  const client1 = await openSseStream();
  const c1Init = await client1.readFramesUntil((d) => Array.isArray(d.runs) && d.runs.length === 1);
  assert.equal(c1Init.runs[0].status, "running");

  // Mutate run on disk and immediately connect Client 2 before poll fallback fires
  storeMod.updateRun(runId, { status: "done", finishedAt: Date.now(), lastEvent: "Completed" }, { runsDir: sb.runsDir });
  const client2 = await openSseStream();
  const c2Init = await client2.readFramesUntil(
    (d) => Array.isArray(d.runs) && d.runs.some((r) => r.runId === runId && r.status === "done"),
  );
  assert.equal(c2Init.runs[0].status, "done");

  // Client 1 MUST also receive the update (must not be starved by Client 2 connecting)
  const c1Done = await client1.readFramesUntil(
    (d) => Array.isArray(d.runs) && d.runs.some((r) => r.runId === runId && r.status === "done"),
  );
  assert.equal(c1Done.runs[0].status, "done");

  // Close Client 2 and verify subsequent updates still flow to Client 1
  client2.ac.abort();
  const run2 = storeMod.createRun({ agent: "codex", title: "Second Run", prompt: "hi", runsDir: sb.runsDir });
  const c1Second = await client1.readFramesUntil(
    (d) => Array.isArray(d.runs) && d.runs.some((r) => r.runId === run2.runId),
  );
  assert.ok(c1Second.runs.some((r) => r.runId === run2.runId));
});

test("T5-13 (BUG-13): Windows .cmd shim preserves tricky metacharacters and rejects CR/LF in CLI args without truncation", async (t) => {
  const sb = createSandbox(t, "t5-cmd-quoting-");
  const markerFile = path.join(sb.root, "invoked.txt");
  const claudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
for await (const _ of process.stdin) {}
fs.appendFileSync(${JSON.stringify(markerFile)}, "INVOKED\\n", "utf8");
const mIdx = args.indexOf("--model");
const modelVal = mIdx >= 0 ? args[mIdx + 1] : "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-cmd-1" }));
console.log(JSON.stringify({ type: "assistant", message: { model: modelVal, content: [{ type: "text", text: JSON.stringify(args) }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  for (const tricky of ["!PATH!", "%TEMP%", "a(b)c!d^e", "trailing\\slash\\"]) {
    const res = await runnerMod.spawnRun({
      agent: "claude",
      bin: claudeBin,
      cwd: sb.cwd,
      model: tricky,
      prompt: "hello",
      injectMcp: false,
      env: sb.env,
      runsDir: sb.runsDir,
      swarmRoot: sb.swarmDir,
    });
    assert.equal(res.ok, true, `Failed on tricky model ${tricky}: ${res.stderrTail}`);
    const parsedArgs = JSON.parse(res.text);
    const mIdx = parsedArgs.indexOf("--model");
    assert.equal(parsedArgs[mIdx + 1], tricky, `Mismatch for tricky arg ${tricky}`);
  }

  if (process.platform === "win32") {
    const beforeSize = fs.existsSync(markerFile) ? fs.statSync(markerFile).size : 0;
    for (const badModel of ["line1\nline2", "line1\rline2"]) {
      const badRes = await runnerMod.spawnRun({
        agent: "claude",
        bin: claudeBin,
        cwd: sb.cwd,
        model: badModel,
        prompt: "hello",
        injectMcp: false,
        env: sb.env,
        runsDir: sb.runsDir,
        swarmRoot: sb.swarmDir,
      });
      assert.equal(badRes.ok, false, "Newline in .cmd CLI arg must fail instead of truncating");
      assert.equal(badRes.meta.status, "failed");
      assert.match(badRes.stderrTail, /CR\/LF|newline/i);
    }
    const afterSize = fs.existsSync(markerFile) ? fs.statSync(markerFile).size : 0;
    assert.equal(afterSize, beforeSize, "Mock .cmd shim must not be executed when CLI arg contains CR/LF");
  }
});

// ---------------------------------------------------------------------------
// T5-14..T5-18: Iteration 2 Adversarial Hardening Tests
// ---------------------------------------------------------------------------

test("T5-14 (BUG-14): Claude stream parser preserves system/init.model & canonicalModel and ignores <synthetic> API error model", () => {
  // 1) API error turn: system/init has real model, assistant has <synthetic>, result has empty modelUsage
  const pErr = parsersMod.createStreamParser("claude");
  const evsErr = [];
  pErr.feedStdout(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-err", model: "claude-opus-5-5-medium[1m]" }),
      JSON.stringify({
        type: "assistant",
        is_api_error_message: true,
        message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 400" }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "API Error: 400", modelUsage: {} }),
    ].join("\n") + "\n",
    (e) => evsErr.push(e),
  );
  pErr.flush((e) => evsErr.push(e));
  assert.notEqual(pErr.getState().model, "<synthetic>");
  assert.equal(pErr.getState().model, "claude-opus-5-5-medium[1m]");

  // 2) No assistant model (or synthetic only) + result.modelUsage canonicalModel
  const pCanon = parsersMod.createStreamParser("claude");
  pCanon.feedStdout(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-can", model: "claude-opus-5-5[1m]" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "OK",
        modelUsage: {
          "<synthetic>": { costUSD: 0 },
          "claude-opus-5-5[1m]": { canonicalModel: "claude-opus-5-5", costUSD: 0.01 },
        },
      }),
    ].join("\n") + "\n",
    () => {},
  );
  pCanon.flush(() => {});
  assert.equal(pCanon.getState().model, "claude-opus-5-5");

  // 3) Normal assistant model still wins
  const pOk = parsersMod.createStreamParser("claude");
  pOk.feedStdout(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-ok", model: "claude-opus-5-5[1m]" }),
      JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "hi" }] } }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "hi",
        modelUsage: { "claude-opus-5-5[1m]": { canonicalModel: "claude-opus-5-5" } },
      }),
    ].join("\n") + "\n",
    () => {},
  );
  pOk.flush(() => {});
  assert.equal(pOk.getState().model, "claude-sonnet-4-6");
});

test("T5-15 (BUG-15): MCP notifications/cancelled aborts in-flight spawn subprocess and late cancel never poisons reused IDs", async (t) => {
  const sb = createSandbox(t, "t5-mcp-abort-");
  const pidFile = path.join(sb.root, "child.pid");
  const claudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
for await (const _ of process.stdin) {}
await new Promise((r) => setTimeout(r, 10000));
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-abort" }));
console.log(JSON.stringify({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "SHOULD_NOT_FINISH" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const received = [];
  let buf = "";
  stdout.setEncoding("utf8");
  stdout.on("data", (c) => {
    buf += c;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) received.push(JSON.parse(l));
  });

  const srv = mcpMod.startStdioMcpServer({
    stdin,
    stdout,
    stderr,
    env: { ...sb.env, CLAUDE_BIN: claudeBin },
    cwd: sb.cwd,
    exitOnClose: false,
  });
  sb.onCleanup(() => srv.stop());

  // 1) In-flight cancellation must kill child promptly (< 2500ms, not wait 10s)
  stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "external_swarm_spawn", arguments: { agent: "claude", prompt: "sleep 10s", wait: true } },
    })}\n`,
  );

  const startWait = Date.now();
  while (!fs.existsSync(pidFile) && Date.now() - startWait < 3000) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const childPid = Number.parseInt(fs.readFileSync(pidFile, "utf8"), 10);
  assert.ok(childPid > 0 && storeMod.isPidAlive(childPid), "Mock child must be alive before cancel");
  sb.onCleanup(() => killPidTree(childPid));

  const cancelAt = Date.now();
  stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 77 },
    })}\n`,
  );

  while (!received.some((m) => m.id === 77) && Date.now() - cancelAt < 3000) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const cancelRes = received.find((m) => m.id === 77);
  assert.ok(cancelRes, "Cancelled in-flight MCP call must return promptly (< 3000ms) instead of waiting 10s");
  assert.equal(cancelRes.result?.isError, true);

  // Child OS process should be terminated
  const pidDeadDeadline = Date.now() + 2500;
  while (Date.now() < pidDeadDeadline && storeMod.isPidAlive(childPid)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(storeMod.isPidAlive(childPid), false, "Child process must be terminated on in-flight MCP cancel");

  // 2) Late notifications/cancelled for already-completed ID must NOT poison future request with same ID
  const seeded = storeMod.createRun({ agent: "claude", title: "Seed", prompt: "p", runsDir: sb.runsDir });
  const disp = mcpMod.createMcpDispatcher({ env: sb.env, cwd: sb.cwd });
  const r1 = await disp({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "external_swarm_status", arguments: { runId: seeded.runId } },
  });
  assert.equal(r1.result.isError, false);
  await disp({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  const r2 = await disp({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "external_swarm_status", arguments: { runId: seeded.runId } },
  });
  assert.equal(r2.result.isError, false, "Late cancel for completed id:1 must not poison future id:1 request");
});

test("T5-16 (BUG-16): Sidecar /api/runs/spawn and /api/runs/:runId/followup reject non-string prompt with HTTP 400", async (t) => {
  const sb = createSandbox(t, "t5-prompt-type-");
  const claudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-pt" }));
console.log(JSON.stringify({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "OK" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );
  const sidecar = await startIsolatedSidecarSafe(sb, { CLAUDE_BIN: claudeBin });

  for (const badPrompt of [{ nested: "obj" }, 123, ["arr"]]) {
    const spRes = await sidecar.fetchJson("/api/runs/spawn", {
      method: "POST",
      body: JSON.stringify({ agent: "claude", prompt: badPrompt, cwd: sb.cwd }),
    });
    assert.equal(spRes.status, 400, `Expected 400 for non-string spawn prompt ${JSON.stringify(badPrompt)}`);
  }

  const run = storeMod.createRun({ agent: "claude", title: "FU", prompt: "p", cwd: sb.cwd, runsDir: sb.runsDir });
  storeMod.updateRun(run.runId, { status: "done", sessionId: "sess-pt" }, { runsDir: sb.runsDir });

  for (const badPrompt of [{ nested: "obj" }, 123, ["arr"]]) {
    const fuRes = await sidecar.fetchJson(`/api/runs/${run.runId}/followup`, {
      method: "POST",
      body: JSON.stringify({ prompt: badPrompt }),
    });
    assert.equal(fuRes.status, 400, `Expected 400 for non-string followup prompt ${JSON.stringify(badPrompt)}`);
  }
});

test("T5-17 (BUG-17): withRunLock recovers from empty/corrupt .meta.lock within 5000ms timeout", (t) => {
  const sb = createSandbox(t, "t5-empty-lock-");
  const run = storeMod.createRun({ agent: "claude", title: "Lock", prompt: "p", runsDir: sb.runsDir });
  const lockPath = path.join(sb.runsDir, run.runId, ".meta.lock");

  fs.writeFileSync(lockPath, "", "utf8");
  const backdated = (Date.now() - 2500) / 1000;
  fs.utimesSync(lockPath, backdated, backdated);

  const updated = storeMod.updateRun(run.runId, { title: "Recovered" }, { runsDir: sb.runsDir });
  assert.equal(updated?.title, "Recovered");
  assert.equal(fs.existsSync(lockPath), false);
});

test("T5-18 (BUG-18): delegate.mjs normalizes --mode/--effort case and runner parses single-line multiline TOML strings", (t) => {
  const sb = createSandbox(t, "t5-case-toml-");
  const claudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-case" }));
console.log(JSON.stringify({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "CASE_OK" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  const cliRes = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "claude", "--cwd", sb.cwd, "--mode", "READONLY", "--effort", "HIGH", "--json", "--", "hi"],
    { env: { ...sb.env, CLAUDE_BIN: claudeBin }, encoding: "utf8" },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);

  const codexHome = path.join(sb.home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(sb.home, "cat.json"), JSON.stringify({ models: ["m1"] }), "utf8");
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    'model_provider = "custom"\nmodel = """m1"""\nmodel_catalog_json = """~/cat.json"""\n',
    "utf8",
  );
  assert.equal(
    runnerMod.resolveCodexReviewModelFromHostConfig({ ...sb.env, CODEX_HOME: codexHome }, process.platform, sb.home),
    "m1",
  );
});
