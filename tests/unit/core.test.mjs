import assert from "node:assert/strict";
import { isolateHostContextEnv } from "../e2e/helpers/env.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  findClaudeBin,
  findCodexBin,
  getHostConfigPaths,
  getPluginRoot,
  getRunsDir,
  getSwarmRoot,
  isStaleRootCodexExe,
  needsShellForBin,
} from "../../lib/paths.mjs";
import * as store from "../../lib/store.mjs";
import { createStreamParser } from "../../lib/parsers.mjs";
import {
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_TIMEOUT_SEC,
  UNLIMITED_MCP_TOOL_TIMEOUT_SEC,
  buildClaudeInvocation,
  buildCodexInvocation,
  buildMcpInjectionArgs,
  followUpRun,
  getDefaultTimeoutSec,
  getMaxDelegationDepth,
  resolveCodexReviewModelFromHostConfig,
  resolveRunTimeout,
  spawnRun,
} from "../../lib/runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const DELEGATE_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "delegate.mjs");

function makeTempDir(t, prefix = "ext-swarm-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o755);
  }
}

function createMockCli(dir, name, jsScriptPath) {
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${name}.cmd`);
    makeExecutable(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${jsScriptPath}" %*\r\n`,
    );
    return cmdPath;
  }
  const shPath = path.join(dir, name);
  makeExecutable(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsScriptPath}" "$@"\n`,
  );
  return shPath;
}

function spawnSleepSubprocess() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  return child;
}

// ---------------------------------------------------------------------------
// F1: Cross-platform paths & host config resolution + portability scan
// ---------------------------------------------------------------------------
function sandboxEnv() {
  const env = isolateHostContextEnv(process.env);
  for (const key of [
    "AGY_BIN", "MINIMAX_BIN", "MCODE_BIN", "MINIMAX_DATA_DIR", "DSH_BIN", "DSH_HOME",
    "DSH_BASE", "KIMI_BIN", "KIMI_CODE_HOME", "EXTERNAL_SWARM_ENABLED_AGENTS", "CLAUDE_CONFIG_DIR",
    "EXTERNAL_SWARM_PARENT_RUN_ID", "EXTERNAL_SWARM_ROOT_RUN_ID", "EXTERNAL_SWARM_CALLER",
    "EXTERNAL_SWARM_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID", "AGY_DELEGATION_DEPTH",
  ]) delete env[key];
  return env;
}

test("F1: getPluginRoot, getSwarmRoot, getRunsDir across win32/darwin/linux and env overrides", () => {
  assert.equal(getPluginRoot(), PLUGIN_ROOT);

  assert.equal(
    getSwarmRoot({ LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" }, "win32", "C:\\Users\\alice"),
    "C:\\Users\\alice\\AppData\\Local\\agy-external-swarm",
  );
  assert.equal(
    getRunsDir({}, "win32", "C:\\Users\\alice"),
    "C:\\Users\\alice\\AppData\\Local\\agy-external-swarm\\runs",
  );

  assert.equal(
    getSwarmRoot({}, "darwin", "/Users/alice"),
    "/Users/alice/Library/Application Support/agy-external-swarm",
  );
  assert.equal(
    getRunsDir({}, "darwin", "/Users/alice"),
    "/Users/alice/Library/Application Support/agy-external-swarm/runs",
  );

  assert.equal(
    getSwarmRoot({}, "linux", "/home/alice"),
    "/home/alice/.local/state/agy-external-swarm",
  );
  assert.equal(
    getSwarmRoot({ XDG_STATE_HOME: "/var/lib/state" }, "linux", "/home/alice"),
    "/var/lib/state/agy-external-swarm",
  );
  assert.equal(
    getRunsDir({ XDG_STATE_HOME: "/var/lib/state" }, "linux", "/home/alice"),
    "/var/lib/state/agy-external-swarm/runs",
  );

  assert.equal(
    getSwarmRoot({ AGY_SWARM_CONSOLE_DIR: "/custom/swarm" }, "linux", "/home/alice"),
    "/custom/swarm",
  );
  assert.equal(
    getRunsDir({ AGY_SWARM_CONSOLE_DIR: "D:\\SwarmRuns" }, "win32", "C:\\Users\\alice"),
    "D:\\SwarmRuns\\runs",
  );
});

test("F1: getHostConfigPaths returns exact keys across platforms and env overrides", () => {
  const expectedKeys = [
    "antigravityConfig",
    "antigravityPluginsDir",
    "antigravitySkillsDir",
    "claudeConfig",
    "codexConfig",
  ];

  const linuxPaths = getHostConfigPaths({}, "linux", "/home/bob");
  assert.deepEqual(Object.keys(linuxPaths).sort(), expectedKeys);
  assert.deepEqual(linuxPaths, {
    antigravityConfig: "/home/bob/.gemini/config/config.json",
    antigravityPluginsDir: "/home/bob/.gemini/config/plugins",
    antigravitySkillsDir: "/home/bob/.gemini/config/skills",
    claudeConfig: "/home/bob/.claude.json",
    codexConfig: "/home/bob/.codex/config.toml",
  });

  const winPaths = getHostConfigPaths(
    {
      ANTIGRAVITY_CONFIG_DIR: "C:\\Custom\\Gemini",
      CLAUDE_CONFIG_PATH: "C:\\Custom\\.claude.json",
      CODEX_HOME: "C:\\Custom\\.codex",
    },
    "win32",
    "C:\\Users\\bob",
  );
  assert.deepEqual(winPaths, {
    antigravityConfig: "C:\\Custom\\Gemini\\config.json",
    antigravityPluginsDir: "C:\\Custom\\Gemini\\plugins",
    antigravitySkillsDir: "C:\\Custom\\Gemini\\skills",
    claudeConfig: "C:\\Custom\\.claude.json",
    codexConfig: "C:\\Custom\\.codex\\config.toml",
  });
});

test("F1: M1 files contain zero hardcoded personal username or machine-specific paths", () => {
  const forbiddenUser = ["CIA", "LLO"].join("");
  const filesToScan = [
    "package.json",
    "lib/paths.mjs",
    "lib/store.mjs",
    "lib/updater.mjs",
    "lib/update-recovery.mjs",
    "sidecars/board/main.mjs",
    "sidecars/board/server.mjs",
    "lib/context-bridge.mjs",
    "lib/parsers.mjs",
    "lib/runner.mjs",
    "scripts/delegate.mjs",
    "tests/unit/core.test.mjs",
    "tests/unit/context-bridge.test.mjs",
  ];
  for (const rel of filesToScan) {
    const content = fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8");
    assert.equal(
      content.toUpperCase().includes(forbiddenUser),
      false,
      `Found personal username in ${rel}`,
    );
  }
});

// ---------------------------------------------------------------------------
// F2: Cross-platform CLI binary discovery
// ---------------------------------------------------------------------------
test("F2: isStaleRootCodexExe and needsShellForBin helpers", () => {
  assert.equal(
    isStaleRootCodexExe("C:\\Users\\alice\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe"),
    true,
  );
  assert.equal(
    isStaleRootCodexExe("C:\\Users\\alice\\AppData\\Local\\OpenAI\\Codex\\bin\\05cc0fd4\\codex.exe"),
    false,
  );
  assert.equal(needsShellForBin("C:\\npm\\codex.cmd", "win32"), true);
  assert.equal(needsShellForBin("C:\\npm\\claude.BAT", "win32"), true);
  assert.equal(needsShellForBin("C:\\bin\\claude.exe", "win32"), false);
  assert.equal(needsShellForBin("/usr/local/bin/codex.cmd", "linux"), false);
});

test("F2: findClaudeBin and findCodexBin resolve env, PATH, Desktop hash dirs, Store, and POSIX bins", (t) => {
  const root = makeTempDir(t, "bins-");

  // Env override valid & missing
  const customClaude = path.join(root, "custom", "claude.exe");
  makeExecutable(customClaude, "stub");
  assert.deepEqual(findClaudeBin({ CLAUDE_BIN: customClaude }, "win32", root), {
    bin: customClaude,
    source: "env",
  });
  assert.equal(
    findClaudeBin({ CLAUDE_BIN: path.join(root, "missing.exe") }, "win32", root),
    null,
  );

  const customCodex = path.join(root, "custom", "codex.exe");
  makeExecutable(customCodex, "stub");
  assert.deepEqual(findCodexBin({ CODEX_BIN: customCodex }, "win32", root), {
    bin: customCodex,
    source: "env",
  });
  assert.equal(
    findCodexBin({ CODEX_BIN: path.join(root, "missing-codex.exe") }, "win32", root),
    null,
  );

  // Windows Codex Desktop: skip stale root OpenAI\Codex\bin\codex.exe and non-codex hash dirs
  const winHome = path.join(root, "win-home");
  const localAppData = path.join(winHome, "AppData", "Local");
  const staleRoot = path.join(localAppData, "OpenAI", "Codex", "bin", "codex.exe");
  makeExecutable(staleRoot, "stale");
  const helperOnlyDir = path.join(localAppData, "OpenAI", "Codex", "bin", "6c28d40b8edcb922");
  makeExecutable(path.join(helperOnlyDir, "node.exe"), "node");
  makeExecutable(path.join(helperOnlyDir, "rg.exe"), "rg");

  const oldHashCodex = path.join(localAppData, "OpenAI", "Codex", "bin", "aaaa1111", "codex.exe");
  const newHashCodex = path.join(localAppData, "OpenAI", "Codex", "bin", "bbbb2222", "codex.exe");
  makeExecutable(oldHashCodex, "old");
  makeExecutable(newHashCodex, "new");
  const nowSec = Date.now() / 1000;
  fs.utimesSync(oldHashCodex, nowSec - 100, nowSec - 100);
  fs.utimesSync(newHashCodex, nowSec, nowSec);

  const pathWithStale = `"${path.dirname(staleRoot)}";${path.join(root, "empty-path")}`;
  assert.deepEqual(
    findCodexBin({ LOCALAPPDATA: localAppData, Path: pathWithStale }, "win32", winHome),
    { bin: newHashCodex, source: "codex-desktop" },
  );

  // When Desktop hash dirs are absent, PATH still skips stale root codex.exe
  const pathWithStaleAndGood = `${path.dirname(staleRoot)};${path.join(root, "good-bin")}`;
  const goodCmdCodex = path.join(root, "good-bin", "codex.cmd");
  makeExecutable(goodCmdCodex, "@echo off\r\n");
  assert.deepEqual(
    findCodexBin(
      { LOCALAPPDATA: path.join(root, "no-desktop"), Path: pathWithStaleAndGood },
      "win32",
      winHome,
    ),
    { bin: goodCmdCodex, source: "path" },
  );

  // Windows Store Claude package discovery (newest version)
  const storeOld = path.join(
    localAppData,
    "Packages",
    "Claude_pzs8sxrjxfjjc",
    "LocalCache",
    "Roaming",
    "Claude",
    "claude-code",
    "2.1.100",
    "claude.exe",
  );
  const storeNew = path.join(
    localAppData,
    "Packages",
    "Claude_pzs8sxrjxfjjc",
    "LocalCache",
    "Roaming",
    "Claude",
    "claude-code",
    "2.1.281",
    "claude.exe",
  );
  makeExecutable(storeOld, "old");
  makeExecutable(storeNew, "new");
  fs.utimesSync(storeOld, nowSec - 200, nowSec - 200);
  fs.utimesSync(storeNew, nowSec, nowSec);
  assert.deepEqual(
    findClaudeBin({ LOCALAPPDATA: localAppData, PATH: "" }, "win32", winHome),
    { bin: storeNew, source: "windows-store" },
  );

  // POSIX PATH & fallback simulation (Linux & macOS)
  const posixHome = path.join(root, "posix-home");
  const localBinClaude = path.join(posixHome, ".local", "bin", "claude");
  makeExecutable(localBinClaude, "#!/bin/sh\n");
  assert.deepEqual(
    findClaudeBin({ PATH: "" }, "linux", posixHome, { systemDirs: [] }),
    { bin: localBinClaude, source: "fallback" },
  );

  const brewDir = path.join(root, "opt-homebrew-bin");
  const brewCodex = path.join(brewDir, "codex");
  makeExecutable(brewCodex, "#!/bin/sh\n");
  assert.deepEqual(
    findCodexBin({ PATH: "" }, "darwin", posixHome, { systemDirs: [brewDir] }),
    { bin: brewCodex, source: "fallback" },
  );
  assert.deepEqual(
    findCodexBin({ PATH: `${brewDir}:/nonexistent` }, "linux", posixHome, { systemDirs: [] }),
    { bin: brewCodex, source: "path" },
  );
});

// ---------------------------------------------------------------------------
// F3: Store backwards compatibility, parent-child tree, reconcileMeta, killRun
// ---------------------------------------------------------------------------
test("F3: store exports all legacy symbols plus tree helpers and respects dynamic AGY_SWARM_CONSOLE_DIR", (t) => {
  const requiredExports = [
    "SWARM_ROOT",
    "RUNS_DIR",
    "ensureDirs",
    "isValidRunId",
    "isPidAlive",
    "writeJsonAtomic",
    "readJsonSafe",
    "runDir",
    "metaPath",
    "eventsPath",
    "compactText",
    "deriveTitle",
    "createRun",
    "readRun",
    "updateRun",
    "appendEvent",
    "readRunEvents",
    "listRuns",
    "summarizeRuns",
    "clearFinishedRuns",
    "killRun",
    "normalizeRunMeta",
    "listRunsTree",
  ];
  for (const name of requiredExports) {
    assert.notEqual(store[name], undefined, `Missing store export: ${name}`);
  }

  const tmpSwarm = makeTempDir(t, "swarm-store-");
  const prevDir = process.env.AGY_SWARM_CONSOLE_DIR;
  process.env.AGY_SWARM_CONSOLE_DIR = tmpSwarm;
  t.after(() => {
    if (prevDir === undefined) delete process.env.AGY_SWARM_CONSOLE_DIR;
    else process.env.AGY_SWARM_CONSOLE_DIR = prevDir;
  });

  // 3-level hierarchy: root -> child -> grandchild
  const rootRun = store.createRun({
    agent: "claude",
    mode: "readonly",
    title: "Root Task",
    prompt: "Analyze repo",
    caller: "antigravity",
  });
  assert.equal(rootRun.rootRunId, rootRun.runId);
  assert.equal(rootRun.parentRunId, null);
  assert.equal(rootRun.depth, 0);

  const childRun = store.createRun({
    agent: "codex",
    mode: "readonly",
    title: "Child Task",
    prompt: "Inspect module",
    parentRunId: rootRun.runId,
  });
  assert.equal(childRun.parentRunId, rootRun.runId);
  assert.equal(childRun.rootRunId, rootRun.runId);
  assert.equal(childRun.depth, 1);
  assert.equal(childRun.caller, "claude");

  const grandChild = store.createRun({
    agent: "claude",
    mode: "write",
    title: "Grandchild Task",
    prompt: "Edit file",
    parentRunId: childRun.runId,
  });
  assert.equal(grandChild.parentRunId, childRun.runId);
  assert.equal(grandChild.rootRunId, rootRun.runId);
  assert.equal(grandChild.depth, 2);

  // Verify parent's childRunIds and child_spawn event
  const updatedRoot = store.readRun(rootRun.runId, { reconcileStale: false });
  assert.deepEqual(updatedRoot.childRunIds, [childRun.runId]);
  const rootEvents = store.readRunEvents(rootRun.runId);
  assert.equal(rootEvents.length, 1);
  assert.equal(rootEvents[0].kind, "child_spawn");
  assert.equal(rootEvents[0].childRunId, childRun.runId);
  assert.equal(rootEvents[0].childAgent, "codex");

  // Complete runs with usage & cost for rollup test
  store.updateRun(rootRun.runId, {
    status: "done",
    finishedAt: Date.now(),
    costUsd: 0.05,
    usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 50, reasoningTokens: 0 },
  });
  store.updateRun(childRun.runId, {
    status: "done",
    finishedAt: Date.now(),
    costUsd: 0.02,
    usage: { inputTokens: 200, cachedInputTokens: 50, outputTokens: 40, reasoningTokens: 10 },
  });
  store.updateRun(grandChild.runId, {
    status: "running",
    pid: process.pid,
    costUsd: 0.03,
    usage: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 60, reasoningTokens: 5 },
  });

  // Legacy meta without tree fields + orphan + cycle protection
  const legacyId = "20260101000000-claude-legacy";
  fs.mkdirSync(store.runDir(legacyId), { recursive: true });
  store.writeJsonAtomic(store.metaPath(legacyId), {
    runId: legacyId,
    agent: "claude",
    status: "done",
    startedAt: 1000,
    updatedAt: 2000,
  });
  const orphanId = "20260101000001-codex-orphan";
  fs.mkdirSync(store.runDir(orphanId), { recursive: true });
  store.writeJsonAtomic(store.metaPath(orphanId), {
    runId: orphanId,
    agent: "codex",
    status: "done",
    parentRunId: "missing-parent-9999",
    startedAt: 1001,
    updatedAt: 2001,
  });
  const cycA = "20260101000002-claude-cyca01";
  const cycB = "20260101000003-codex-cycb02";
  fs.mkdirSync(store.runDir(cycA), { recursive: true });
  fs.mkdirSync(store.runDir(cycB), { recursive: true });
  store.writeJsonAtomic(store.metaPath(cycA), {
    runId: cycA,
    agent: "claude",
    status: "done",
    parentRunId: cycB,
    startedAt: 1002,
  });
  store.writeJsonAtomic(store.metaPath(cycB), {
    runId: cycB,
    agent: "codex",
    status: "done",
    parentRunId: cycA,
    startedAt: 1003,
  });

  const treeResult = store.listRunsTree({ reconcileStale: false });
  assert.equal(treeResult.summary.total, 7);
  const rootNode = treeResult.tree.find((n) => n.runId === rootRun.runId);
  assert.ok(rootNode);
  assert.equal(rootNode.descendantCount, 2);
  assert.equal(rootNode.activeDescendantCount, 1);
  assert.equal(rootNode.totalCostUsd, 0.1);
  assert.equal(rootNode.totalTokens, 750);
  assert.deepEqual(rootNode.totalUsage, {
    inputTokens: 600,
    cachedInputTokens: 70,
    outputTokens: 150,
    reasoningTokens: 15,
  });

  // Orphan & legacy & cycle nodes promoted safely without recursion loops
  assert.ok(treeResult.tree.some((n) => n.runId === legacyId));
  assert.ok(treeResult.tree.some((n) => n.runId === orphanId));
  assert.ok(treeResult.tree.some((n) => n.runId === cycA));
});

test("F3: reconcileMeta marks dead child PID orphaned even when parentPid is alive", (t) => {
  const tmpSwarm = makeTempDir(t, "swarm-reconcile-");
  const runsDir = path.join(tmpSwarm, "runs");
  const run = store.createRun({
    agent: "codex",
    title: "Dead Child",
    prompt: "hi",
    parentPid: process.pid, // Long-lived parent is alive
    runsDir,
  });

  // Dead PID + stale updatedAt > 6000ms ago
  const deadPid = 999999;
  const staleTime = Date.now() - 15000;
  store.writeJsonAtomic(store.metaPath(run.runId, runsDir), {
    ...run,
    status: "running",
    pid: deadPid,
    startedAt: staleTime,
    updatedAt: staleTime,
  });

  const reconciled = store.readRun(run.runId, { reconcileStale: true, runsDir });
  assert.equal(reconciled.status, "interrupted");
});

test("F3: killRun kills real subprocesses, supports cascade, and never falls back to parentPid", async (t) => {
  const tmpSwarm = makeTempDir(t, "swarm-kill-");
  const runsDir = path.join(tmpSwarm, "runs");

  // 1) Null meta.pid must NEVER kill parentPid (this test process!)
  const noPidRun = store.createRun({
    agent: "claude",
    title: "Starting Run",
    prompt: "hi",
    parentPid: process.pid,
    runsDir,
  });
  const noPidKill = store.killRun(noPidRun.runId, { runsDir });
  assert.equal(noPidKill.ok, true);
  assert.equal(noPidKill.run.status, "killed");
  assert.equal(store.isPidAlive(process.pid), true);

  // 2) Cascade kill real parent + child sleep processes
  const parentProc = spawnSleepSubprocess();
  const childProc = spawnSleepSubprocess();
  t.after(() => {
    try {
      parentProc.kill("SIGKILL");
    } catch {}
    try {
      childProc.kill("SIGKILL");
    } catch {}
  });

  assert.ok(parentProc.pid && childProc.pid);
  const pRun = store.createRun({
    agent: "claude",
    title: "Parent Sleep",
    prompt: "sleep",
    runsDir,
  });
  store.updateRun(pRun.runId, { status: "running", pid: parentProc.pid }, { runsDir });

  const cRun = store.createRun({
    agent: "codex",
    title: "Child Sleep",
    prompt: "sleep",
    parentRunId: pRun.runId,
    runsDir,
  });
  store.updateRun(cRun.runId, { status: "running", pid: childProc.pid }, { runsDir });

  const res = store.killRun(pRun.runId, { cascade: true, runsDir });
  assert.equal(res.ok, true);
  assert.deepEqual(res.killedIds, [cRun.runId, pRun.runId]);
  assert.equal(store.readRun(cRun.runId, { reconcileStale: false, runsDir }).status, "killed");
  assert.equal(store.readRun(pRun.runId, { reconcileStale: false, runsDir }).status, "killed");

  // Wait for OS process tree termination (taskkill runs asynchronously)
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!store.isPidAlive(childProc.pid) && !store.isPidAlive(parentProc.pid)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(store.isPidAlive(childProc.pid), false);
  assert.equal(store.isPidAlive(parentProc.pid), false);
});

// ---------------------------------------------------------------------------
// F4a: Stream parsers (Claude + Codex)
// ---------------------------------------------------------------------------
test("F4a: createStreamParser parses Claude stream-json with MCP/subagent tools and modelUsage fallback", () => {
  const parser = createStreamParser("claude");
  const events = [];
  const emit = (ev) => events.push(ev);

  const lines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-claude-1" }),
    JSON.stringify({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        content: [
          { type: "thinking", thinking: "Plan subagent call" },
          {
            type: "tool_use",
            name: "mcp__external_swarm__external_swarm_spawn",
            input: { agent: "codex", title: "Audit", prompt: "Check security" },
          },
          {
            type: "tool_use",
            name: "Agent",
            input: { subagent_type: "Explore", description: "Scan repo", prompt: "Find files" },
          },
          {
            type: "tool_use",
            name: "mcp__external_swarm__external_swarm_followup",
            input: { runId: "r-1", prompt: "Clarify line 10" },
          },
          { type: "text", text: "Partial response" },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", content: "Subagent finished cleanly", is_error: false }],
      },
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      result: "Final Claude Answer",
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 30,
        output_tokens: 45,
        output_tokens_details: { thinking_tokens: 12 },
      },
      modelUsage: {
        "claude-sonnet-4-6": { costUSD: 0.0123 },
      },
    }),
  ].join("\n");

  // Feed in split chunks to test buffering
  parser.feedStdout(lines.slice(0, 80), emit);
  parser.feedStdout(lines.slice(80), emit);
  parser.flush(emit);

  const st = parser.getState();
  assert.equal(st.sessionId, "sess-claude-1");
  assert.equal(st.model, "claude-sonnet-4-6");
  assert.equal(st.finalText, "Final Claude Answer");
  assert.equal(st.toolCount, 3);
  assert.equal(st.costUsd, 0.0123);
  assert.deepEqual(st.usage, {
    inputTokens: 120,
    cachedInputTokens: 30,
    outputTokens: 45,
    reasoningTokens: 12,
  });
  assert.equal(events.filter((e) => e.label === "SPAWN").length, 2);
  assert.equal(events.filter((e) => e.label === "FOLLOW").length, 1);
  assert.equal(events.some((e) => e.label === "T-OK"), true);
  assert.equal(events.at(-1).kind, "final");
});

test("F4a: createStreamParser parses Codex JSONL, stringified arguments, server prefix, M-OK/M-ERR, and multi-turn usage", () => {
  const parser = createStreamParser("codex");
  const events = [];
  const emit = (ev) => events.push(ev);

  const lines = [
    JSON.stringify({ type: "thread.started", thread_id: "01900000-0000-7000-8000-000000000001" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.started",
      item: {
        type: "mcp_tool_call",
        server: "external_swarm",
        tool: "external_swarm_spawn",
        arguments: JSON.stringify({ agent: "claude", mode: "readonly", title: "Review", prompt: "Inspect lib" }),
      },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        server: "external_swarm",
        tool: "external_swarm_spawn",
        result: { content: [{ type: "text", text: "Child done" }] },
      },
    }),
    JSON.stringify({
      type: "item.started",
      item: {
        type: "mcp_tool_call",
        server: "external_swarm",
        tool: "external_swarm_status",
        arguments: JSON.stringify({ runId: "run-99" }),
      },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        server: "external_swarm",
        tool: "external_swarm_status",
        error: { message: "Run not found" },
      },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30, reasoning_output_tokens: 5 },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Final Codex Answer" },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 15, reasoning_output_tokens: 2 },
    }),
  ].join("\n");

  parser.feedStdout(`${lines}\n`, emit);
  parser.feedStderr("Reading additional input from stdin...\nfatal: mock stderr issue\n", emit);
  parser.flush(emit);

  const st = parser.getState();
  assert.equal(st.sessionId, "01900000-0000-7000-8000-000000000001");
  assert.equal(st.finalText, "Final Codex Answer");
  assert.equal(st.toolCount, 2);
  assert.deepEqual(st.usage, {
    inputTokens: 150,
    cachedInputTokens: 30,
    outputTokens: 45,
    reasoningTokens: 7,
  });

  const spawnEv = events.find((e) => e.label === "SPAWN");
  assert.ok(spawnEv);
  assert.ok(spawnEv.text.includes("external_swarm.external_swarm_spawn"));
  assert.ok(spawnEv.text.includes("[claude]"));

  const mcpEv = events.find((e) => e.label === "MCP");
  assert.ok(mcpEv);
  assert.ok(mcpEv.text.includes("run=run-99"));

  assert.equal(events.some((e) => e.label === "M-OK" && e.text.includes("Child done")), true);
  assert.equal(events.some((e) => e.label === "M-ERR" && e.kind === "warn"), true);
  assert.equal(events.some((e) => e.label === "STDERR" && e.text.includes("mock stderr")), true);
  assert.equal(events.some((e) => e.text.includes("Reading additional input")), false);
});

// ---------------------------------------------------------------------------
// F4b: Command builders, MCP injection hook, depth guard
// ---------------------------------------------------------------------------
test("F4b: buildClaudeInvocation, buildCodexInvocation (review routing), and buildMcpInjectionArgs", (t) => {
  const dir = makeTempDir(t, "cmd-builders-");

  // Default max depth = 4, overridable via AGY_MAX_DELEGATION_DEPTH
  assert.equal(DEFAULT_MAX_DELEGATION_DEPTH, 4);
  assert.equal(getMaxDelegationDepth({}), 4);
  assert.equal(getMaxDelegationDepth({ AGY_MAX_DELEGATION_DEPTH: "6" }), 6);
  assert.equal(getMaxDelegationDepth({ AGY_MAX_DELEGATION_DEPTH: "invalid" }), 4);

  // When mcp-server.mjs path does not exist -> returns []
  const missingMcp = path.join(dir, "nonexistent-mcp-server.mjs");
  assert.deepEqual(
    buildMcpInjectionArgs("claude", { mcpServerPath: missingMcp }),
    [],
  );

  // When mock mcp-server.mjs exists -> emits Claude & Codex injection args
  const mockMcp = path.join(dir, "mcp-server.mjs");
  fs.writeFileSync(mockMcp, "// stub\n", "utf8");

  const claudeMcpArgs = buildMcpInjectionArgs("claude", {
    mcpServerPath: mockMcp,
    parentRunId: "run-p1",
    rootRunId: "run-r1",
    depth: 1,
    swarmRoot: dir,
  });
  assert.equal(claudeMcpArgs[0], "--mcp-config");
  assert.equal(claudeMcpArgs[2], "--allowedTools");
  assert.ok(claudeMcpArgs[3].includes("mcp__external_swarm__external_swarm_spawn"));

  const codexMcpArgs = buildMcpInjectionArgs("codex", {
    mcpServerPath: mockMcp,
    nodeBin: "C:\\Program Files\\nodejs\\node.exe",
    parentRunId: "run-p1",
    rootRunId: "run-r1",
    depth: 1,
    swarmRoot: dir,
  });
  assert.equal(codexMcpArgs[0], "-c");
  assert.ok(codexMcpArgs[1].includes('command="C:\\\\Program Files\\\\nodejs\\\\node.exe"'));
  assert.ok(codexMcpArgs[5].includes('EXTERNAL_SWARM_PARENT_RUN_ID="run-p1"'));

  // Claude invocation uses stdinText (no positional prompt arg)
  const claudeInv = buildClaudeInvocation({
    bin: "claude",
    mode: "write",
    model: "claude-sonnet-4-6",
    effort: "high",
    resume: "sess-1",
    prompt: "Edit file",
    mcpArgs: [],
  });
  assert.equal(claudeInv.stdinText, "Edit file");
  assert.ok(!claudeInv.args.includes("Edit file"));
  assert.ok(claudeInv.args.includes("acceptEdits"));
  assert.ok(claudeInv.args.includes("--resume"));

  // Codex invocation matrix
  assert.throws(
    () => buildCodexInvocation({ bin: "codex", mode: "review", base: "main", uncommitted: true }),
    /Cannot specify both/,
  );

  const codexBaseOnly = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    base: "main",
    mcpArgs: [],
  });
  assert.equal(codexBaseOnly.args[0], "exec");
  assert.equal(codexBaseOnly.args[1], "review");
  assert.ok(codexBaseOnly.args.includes("--base"));
  assert.equal(codexBaseOnly.stdinText, null);
  assert.equal(
    codexBaseOnly.args.includes('sandbox_mode="danger-full-access"'),
    false,
  );

  const codexBaseFull = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    base: "HEAD",
    dangerFullAccess: true,
    mcpArgs: [],
  });
  assert.equal(codexBaseFull.args[0], "exec");
  assert.equal(codexBaseFull.args[1], "review");
  assert.ok(codexBaseFull.args.includes("--base"));
  assert.ok(
    codexBaseFull.args.some(
      (arg, i) => arg === "-c" && codexBaseFull.args[i + 1] === 'sandbox_mode="danger-full-access"',
    ),
  );

  const codexUncommittedPrompt = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    uncommitted: true,
    cwd: dir,
    prompt: "Check edge cases",
    mcpArgs: [],
  });
  // Routed away from `exec review` to avoid clap conflict
  assert.equal(codexUncommittedPrompt.args[0], "exec");
  assert.notEqual(codexUncommittedPrompt.args[1], "review");
  assert.ok(codexUncommittedPrompt.args.includes("read-only"));
  assert.equal(codexUncommittedPrompt.args.at(-1), "-");
  assert.ok(codexUncommittedPrompt.stdinText.includes("Check edge cases"));

  const codexPromptOnlyReview = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    prompt: "Review auth module",
    mcpArgs: [],
  });
  assert.equal(codexPromptOnlyReview.args[1], "review");
  assert.equal(codexPromptOnlyReview.args.at(-1), "-");
  assert.equal(codexPromptOnlyReview.stdinText, "Review auth module");
});

// ---------------------------------------------------------------------------
// F4c: Runner execution (mock CLIs, >50KB stdin, wait: false, followUpRun, CLI)
// ---------------------------------------------------------------------------
test("F4c: spawnRun executes mock CLIs, delivers >50KB stdin, propagates lineage, supports wait:false & followUpRun", async (t) => {
  const root = makeTempDir(t, "runner-exec-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Mock Claude & Codex JS drivers
  const mockClaudeJs = path.join(binDir, "mock-claude.mjs");
  fs.writeFileSync(
    mockClaudeJs,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");
if (process.env.MOCK_SLEEP_MS) {
  await new Promise((r) => setTimeout(r, Number(process.env.MOCK_SLEEP_MS)));
}
const resumeIdx = args.indexOf("--resume");
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : "claude-sess-001";
const envSnapshot = {
  parent: process.env.EXTERNAL_SWARM_PARENT_RUN_ID || "",
  root: process.env.EXTERNAL_SWARM_ROOT_RUN_ID || "",
  caller: process.env.EXTERNAL_SWARM_CALLER || "",
  depth: process.env.AGY_DELEGATION_DEPTH || "",
  dir: process.env.AGY_SWARM_CONSOLE_DIR || "",
  promptLen: prompt.length,
  resume: resumeIdx >= 0 ? args[resumeIdx + 1] : "",
};
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }));
console.log(JSON.stringify({
  type: "assistant",
  message: { model: "claude-mock", content: [{ type: "text", text: JSON.stringify(envSnapshot) }] },
}));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0.0042,
  usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 5 },
}));
`,
    "utf8",
  );
  const mockClaudeBin = createMockCli(binDir, "claude", mockClaudeJs);

  const mockCodexJs = path.join(binDir, "mock-codex.mjs");
  fs.writeFileSync(
    mockCodexJs,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "01900000-0000-7000-8000-000000000099" }));
console.log(JSON.stringify({
  type: "item.completed",
  item: { type: "agent_message", text: "CODEX_OK len=" + prompt.length },
}));
console.log(JSON.stringify({
  type: "turn.completed",
  usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 8, reasoning_output_tokens: 2 },
}));
if (outFile) fs.writeFileSync(outFile, "CODEX_FILE len=" + prompt.length, "utf8");
`,
    "utf8",
  );
  const mockCodexBin = createMockCli(binDir, "codex", mockCodexJs);

  const baseEnv = {
    ...sandboxEnv(),
    AGY_SWARM_CONSOLE_DIR: swarmRoot,
    CLAUDE_BIN: mockClaudeBin,
    CODEX_BIN: mockCodexBin,
  };

  // 1) >50KB stdin prompt & lineage env propagation
  const bigPrompt = "X".repeat(55000);
  const res1 = await spawnRun({
    agent: "claude",
    cwd: workDir,
    mode: "readonly",
    title: "Large Prompt",
    prompt: bigPrompt,
    caller: "antigravity",
    env: baseEnv,
    runsDir,
    swarmRoot,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.sessionId, "claude-sess-001");
  const snap1 = JSON.parse(res1.text);
  assert.equal(snap1.promptLen, 55000);
  assert.equal(snap1.parent, res1.runId);
  assert.equal(snap1.root, res1.rootRunId);
  assert.equal(snap1.caller, "claude");
  assert.equal(snap1.depth, "1");
  assert.equal(snap1.dir, swarmRoot);

  // 2) followUpRun preserves lineage & resumes session
  const follow = await followUpRun(res1.runId, {
    prompt: "Follow up question",
    env: baseEnv,
    runsDir,
    swarmRoot,
  });
  assert.equal(follow.ok, true);
  assert.equal(follow.parentRunId, res1.runId);
  assert.equal(follow.rootRunId, res1.runId);
  assert.equal(follow.depth, 1);
  const snapFollow = JSON.parse(follow.text);
  assert.equal(snapFollow.resume, "claude-sess-001");
  assert.equal(snapFollow.depth, "2");

  // 3) Recursion guard triggers at depth >= 4 (default)
  await assert.rejects(
    () =>
      spawnRun({
        agent: "claude",
        cwd: workDir,
        prompt: "too deep",
        env: { ...baseEnv, AGY_DELEGATION_DEPTH: "4" },
        runsDir,
        swarmRoot,
      }),
    /Delegation recursion guard triggered/,
  );

  // 4) wait: false returns handle immediately and settles promise cleanly
  const asyncHandle = await spawnRun({
    agent: "claude",
    cwd: workDir,
    prompt: "async task",
    wait: false,
    env: { ...baseEnv, MOCK_SLEEP_MS: "150" },
    runsDir,
    swarmRoot,
  });
  assert.ok(asyncHandle.runId);
  assert.ok(asyncHandle.pid);
  const asyncDone = await asyncHandle.promise;
  assert.equal(asyncDone.ok, true);

  // 5) Timeout kills mock process and records status=timeout
  const timedOutRes = await spawnRun({
    agent: "claude",
    cwd: workDir,
    prompt: "hang",
    timeoutSec: 0.25,
    env: { ...baseEnv, MOCK_SLEEP_MS: "10000" },
    runsDir,
    swarmRoot,
  });
  assert.equal(timedOutRes.ok, false);
  assert.equal(timedOutRes.timedOut, true);
  assert.equal(timedOutRes.meta.status, "timeout");

  // 6) Codex mock execution reads -o tempOutputFile
  const codexRes = await spawnRun({
    agent: "codex",
    cwd: workDir,
    prompt: "check codex",
    env: baseEnv,
    runsDir,
    swarmRoot,
  });
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.text, "CODEX_FILE len=11");

  // 7) CLI scripts/delegate.mjs end-to-end (--prompt -, --json, --list, --status, --kill)
  const cliRun = spawnSync(
    process.execPath,
    [
      DELEGATE_SCRIPT,
      "codex",
      "--cwd",
      workDir,
      "--parent-run-id",
      res1.runId,
      "--caller",
      "claude",
      "--prompt",
      "-",
      "--json",
    ],
    {
      env: baseEnv,
      input: "stdin prompt text",
      encoding: "utf8",
    },
  );
  assert.equal(cliRun.status, 0, cliRun.stderr);
  const cliPayload = JSON.parse(cliRun.stdout);
  assert.equal(cliPayload.ok, true);
  assert.equal(cliPayload.parentRunId, res1.runId);
  assert.equal(cliPayload.rootRunId, res1.runId);
  assert.equal(cliPayload.text, "CODEX_FILE len=17");

  const cliList = spawnSync(process.execPath, [DELEGATE_SCRIPT, "--list", "--json"], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(cliList.status, 0);
  const listData = JSON.parse(cliList.stdout);
  assert.ok(listData.tree.length >= 1);

  const cliStatus = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "--status", cliPayload.runId, "--json"],
    { env: baseEnv, encoding: "utf8" },
  );
  assert.equal(cliStatus.status, 0);
  const statusData = JSON.parse(cliStatus.stdout);
  assert.equal(statusData.ok, true);
  assert.equal(statusData.run.runId, cliPayload.runId);

  const cliKill = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "--kill", cliPayload.runId, "--cascade", "--json"],
    { env: baseEnv, encoding: "utf8" },
  );
  assert.equal(cliKill.status, 0);
  const killData = JSON.parse(cliKill.stdout);
  assert.equal(killData.ok, true);
});

// ---------------------------------------------------------------------------
// Iteration 2 Regression Tests (Gate 1 fixes)
// ---------------------------------------------------------------------------
test("Regression (F2): findOnPath falls back to Path/path when PATH is empty or whitespace", (t) => {
  const root = makeTempDir(t, "path-case-");
  const binDirA = path.join(root, "binA");
  const binDirB = path.join(root, "binB");
  const codexBin = path.join(binDirA, process.platform === "win32" ? "codex.cmd" : "codex");
  const claudeBin = path.join(binDirB, process.platform === "win32" ? "claude.cmd" : "claude");
  makeExecutable(codexBin, "@echo off\r\n");
  makeExecutable(claudeBin, "@echo off\r\n");

  const plat = process.platform === "win32" ? "win32" : "linux";
  assert.deepEqual(
    findCodexBin({ PATH: "", Path: binDirA }, plat, root, { skipFallbacks: true }),
    { bin: codexBin, source: "path" },
  );
  assert.deepEqual(
    findClaudeBin({ PATH: "   ", path: binDirB }, plat, root, { skipFallbacks: true }),
    { bin: claudeBin, source: "path" },
  );
});

test("Regression (F3): listRunsTree supports limit=0 and limit=null beyond 500 runs", (t) => {
  const root = makeTempDir(t, "tree-limit-zero-");
  const runsDir = path.join(root, "runs");
  fs.mkdirSync(runsDir, { recursive: true });

  const total = 505;
  for (let i = 0; i < total; i += 1) {
    const runId = `20260101000000-claude-${String(i).padStart(4, "0")}`;
    fs.mkdirSync(path.join(runsDir, runId), { recursive: true });
    store.writeJsonAtomic(path.join(runsDir, runId, "meta.json"), {
      runId,
      agent: "claude",
      status: "done",
      startedAt: 1000 + i,
      updatedAt: 1000 + i,
    });
  }

  const defaultRes = store.listRunsTree({ reconcileStale: false, runsDir });
  assert.equal(defaultRes.runs.length, 200);

  const zeroRes = store.listRunsTree({ limit: 0, reconcileStale: false, runsDir });
  assert.equal(zeroRes.runs.length, total);
  assert.equal(zeroRes.tree.length, total);

  const nullRes = store.listRunsTree({ limit: null, reconcileStale: false, runsDir });
  assert.equal(nullRes.runs.length, total);
  assert.equal(nullRes.tree.length, total);
});

test("Regression (F3): killRun PID-reuse safety skips terminal runs and preserves done status", (t) => {
  const root = makeTempDir(t, "kill-pid-reuse-");
  const runsDir = path.join(root, "runs");

  const parentProc = spawnSleepSubprocess();
  const activeChildProc = spawnSleepSubprocess();
  const recycledLiveProc = spawnSleepSubprocess();
  t.after(() => {
    for (const p of [parentProc, activeChildProc, recycledLiveProc]) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
  });

  const parentRun = store.createRun({ agent: "claude", title: "Parent", prompt: "p", runsDir });
  store.updateRun(parentRun.runId, { status: "running", pid: parentProc.pid }, { runsDir });

  const activeChild = store.createRun({
    agent: "codex",
    title: "Active Child",
    prompt: "c1",
    parentRunId: parentRun.runId,
    runsDir,
  });
  store.updateRun(activeChild.runId, { status: "running", pid: activeChildProc.pid }, { runsDir });

  // Simulate an already-done child whose historical PID is now held by an unrelated live process
  const doneChild = store.createRun({
    agent: "codex",
    title: "Done Child",
    prompt: "c2",
    parentRunId: parentRun.runId,
    runsDir,
  });
  store.updateRun(
    doneChild.runId,
    { status: "done", finishedAt: Date.now(), pid: recycledLiveProc.pid },
    { runsDir },
  );

  // Direct kill on terminal run must not kill recycledLiveProc or mutate status
  const directDoneKill = store.killRun(doneChild.runId, { runsDir });
  assert.equal(directDoneKill.ok, true);
  assert.equal(store.isPidAlive(recycledLiveProc.pid), true);
  assert.equal(
    store.readRun(doneChild.runId, { reconcileStale: false, runsDir }).status,
    "done",
  );

  // Cascade kill on parent must kill parent + activeChild, and spare doneChild & recycledLiveProc
  const cascadeRes = store.killRun(parentRun.runId, { cascade: true, runsDir });
  assert.equal(cascadeRes.ok, true);
  assert.deepEqual(cascadeRes.killedIds, [activeChild.runId, parentRun.runId]);
  assert.equal(
    store.readRun(doneChild.runId, { reconcileStale: false, runsDir }).status,
    "done",
  );
  assert.equal(store.isPidAlive(recycledLiveProc.pid), true);
});

test("Regression (F3/F4): delegate.mjs --kill and --kill --cascade terminate target PIDs immediately on exit", async (t) => {
  const root = makeTempDir(t, "cli-kill-immediate-");
  const runsDir = path.join(root, "runs");
  const env = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: root };

  // On POSIX, a direct child killed externally stays a zombie (isPidAlive === true) until
  // the parent Node event loop reaps SIGCHLD. Race child exit up to 150ms (vs 60s sleep)
  // so we allow parent reaping without masking a genuinely surviving sleeper.
  async function waitChildReaped(proc, maxMs = 150) {
    if (proc.exitCode !== null || proc.signalCode !== null) return true;
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (reaped) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.removeListener("exit", onExit);
        resolve(reaped);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(
        () => finish(proc.exitCode !== null || proc.signalCode !== null),
        maxMs,
      );
      timer.unref();
      proc.once("exit", onExit);
    });
  }

  // 1) Single --kill
  const singleProc = spawnSleepSubprocess();
  t.after(() => {
    try {
      singleProc.kill("SIGKILL");
    } catch {}
  });
  const singleRun = store.createRun({ agent: "claude", title: "Single Kill", prompt: "x", runsDir });
  store.updateRun(singleRun.runId, { status: "running", pid: singleProc.pid }, { runsDir });

  const singleExit = await new Promise((resolve) => {
    const cli = spawn(process.execPath, [DELEGATE_SCRIPT, "--kill", singleRun.runId, "--json"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    cli.stdout.on("data", (d) => (stdout += d));
    cli.stderr.on("data", (d) => (stderr += d));
    cli.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
  assert.equal(singleExit.code, 0, singleExit.stderr);
  const singleReaped = await waitChildReaped(singleProc, 150);
  assert.equal(
    singleReaped && (singleProc.exitCode !== null || singleProc.signalCode !== null),
    true,
    "Target child must exit immediately upon CLI exit (not keep sleeping)",
  );
  assert.notEqual(singleProc.exitCode, 0, "Target child must be terminated rather than exiting cleanly");
  assert.equal(
    store.isPidAlive(singleProc.pid),
    false,
    "Target PID must be dead immediately upon CLI exit",
  );

  // 2) Cascade --kill --cascade
  const pProc = spawnSleepSubprocess();
  const cProc = spawnSleepSubprocess();
  t.after(() => {
    try {
      pProc.kill("SIGKILL");
    } catch {}
    try {
      cProc.kill("SIGKILL");
    } catch {}
  });
  const pRun = store.createRun({ agent: "claude", title: "Parent Kill", prompt: "p", runsDir });
  store.updateRun(pRun.runId, { status: "running", pid: pProc.pid }, { runsDir });
  const cRun = store.createRun({
    agent: "codex",
    title: "Child Kill",
    prompt: "c",
    parentRunId: pRun.runId,
    runsDir,
  });
  store.updateRun(cRun.runId, { status: "running", pid: cProc.pid }, { runsDir });

  const cascadeExit = await new Promise((resolve) => {
    const cli = spawn(
      process.execPath,
      [DELEGATE_SCRIPT, "--kill", pRun.runId, "--cascade", "--json"],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    cli.stdout.on("data", (d) => (stdout += d));
    cli.stderr.on("data", (d) => (stderr += d));
    cli.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
  assert.equal(cascadeExit.code, 0, cascadeExit.stderr);
  const [pReaped, cReaped] = await Promise.all([
    waitChildReaped(pProc, 150),
    waitChildReaped(cProc, 150),
  ]);
  assert.equal(
    cReaped && (cProc.exitCode !== null || cProc.signalCode !== null),
    true,
    "Child process must exit immediately upon cascade CLI exit",
  );
  assert.notEqual(cProc.exitCode, 0, "Child process must be terminated rather than exiting cleanly");
  assert.equal(
    pReaped && (pProc.exitCode !== null || pProc.signalCode !== null),
    true,
    "Parent process must exit immediately upon cascade CLI exit",
  );
  assert.notEqual(pProc.exitCode, 0, "Parent process must be terminated rather than exiting cleanly");
  assert.equal(
    store.isPidAlive(cProc.pid),
    false,
    "Child PID must be dead immediately upon CLI exit",
  );
  assert.equal(
    store.isPidAlive(pProc.pid),
    false,
    "Parent PID must be dead immediately upon CLI exit",
  );
});

test("Regression (F4a): createStreamParser decodes split multi-byte UTF-8 Buffer chunks intact", () => {
  const parser = createStreamParser("codex");
  const events = [];
  const emit = (ev) => events.push(ev);

  const line = `${JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "测试🚀完成" },
  })}\n`;
  const buf = Buffer.from(line, "utf8");
  const emojiIdx = buf.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(emojiIdx > 0);

  // Split directly inside the 4-byte UTF-8 sequence for 🚀
  parser.feedStdout(buf.subarray(0, emojiIdx + 2), emit);
  parser.feedStdout(buf.subarray(emojiIdx + 2), emit);
  parser.flush(emit);

  assert.equal(parser.getState().finalText, "测试🚀完成");
  assert.equal(events[0].text, "测试🚀完成");

  // Also check stderr multi-byte split
  const errBuf = Buffer.from("fatal: 错误🚀发生了\n", "utf8");
  const errEmojiIdx = errBuf.indexOf(Buffer.from("🚀", "utf8"));
  parser.feedStderr(errBuf.subarray(0, errEmojiIdx + 1), emit);
  parser.feedStderr(errBuf.subarray(errEmojiIdx + 1), emit);
  parser.flush(emit);
  assert.equal(events.some((e) => e.label === "STDERR" && e.text.includes("错误🚀发生了")), true);
});

test("Regression (F4b/F4c): .cmd shim preserves unexpanded %PATH% and metacharacters in args", async (t) => {
  const root = makeTempDir(t, "cmd-pct-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin with space");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const echoClaudeJs = path.join(binDir, "echo-claude.mjs");
  fs.writeFileSync(
    echoClaudeJs,
    `
const args = process.argv.slice(2);
for await (const _ of process.stdin) {}
const modelIdx = args.indexOf("--model");
const modelVal = modelIdx >= 0 ? args[modelIdx + 1] : "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-pct" }));
console.log(JSON.stringify({
  type: "assistant",
  message: { model: modelVal, content: [{ type: "text", text: JSON.stringify(args) }] },
}));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
    "utf8",
  );
  const claudeBin = createMockCli(binDir, "claude", echoClaudeJs);

  const trickyModel = 'model&|<>^"%PATH%";,=test';
  const res = await spawnRun({
    agent: "claude",
    bin: claudeBin,
    cwd: workDir,
    model: trickyModel,
    prompt: "hi",
    injectMcp: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    runsDir,
    swarmRoot,
  });
  assert.equal(res.ok, true, res.stderrTail);
  const receivedArgs = JSON.parse(res.text);
  const mIdx = receivedArgs.indexOf("--model");
  assert.equal(receivedArgs[mIdx + 1], trickyModel);
});

test("Regression (F4c): sync spawn() throw settles run to failed instead of stuck starting", async (t) => {
  const root = makeTempDir(t, "sync-spawn-err-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });

  // NUL byte in bin triggers a synchronous ERR_INVALID_ARG_VALUE throw from child_process.spawn
  const handle = await spawnRun({
    agent: "claude",
    bin: "invalid\0claude",
    cwd: workDir,
    prompt: "fail synchronously",
    injectMcp: false,
    wait: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    runsDir,
    swarmRoot,
  });
  const res = await handle.promise;
  assert.equal(res.ok, false);
  assert.equal(res.meta.status, "failed");
  assert.equal(store.readRun(handle.runId, { reconcileStale: false, runsDir }).status, "failed");
});

test("Regression (F4c): followUpRun allows >4 human panel/cli turns while enforcing depth guard for agent callers", async (t) => {
  const root = makeTempDir(t, "followup-depth-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const mockJs = path.join(binDir, "mock-claude.mjs");
  fs.writeFileSync(
    mockJs,
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-multi" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
    "utf8",
  );
  const mockBin = createMockCli(binDir, "claude", mockJs);
  const env = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot, CLAUDE_BIN: mockBin };

  let current = await spawnRun({
    agent: "claude",
    cwd: workDir,
    prompt: "turn 0",
    caller: "panel",
    injectMcp: false,
    env,
    runsDir,
    swarmRoot,
  });
  assert.equal(current.ok, true);

  // 5 consecutive follow-ups via panel -> reaches depth 5 (> MAX_DELEGATION_DEPTH = 4)
  for (let turn = 1; turn <= 5; turn += 1) {
    current = await followUpRun(current.runId, {
      prompt: `turn ${turn}`,
      caller: "panel",
      injectMcp: false,
      env,
      runsDir,
      swarmRoot,
    });
    assert.equal(current.ok, true);
    assert.equal(current.depth, turn);
  }

  // Autonomous agent caller at depth >= 4 is still blocked by recursion guard
  await assert.rejects(
    () =>
      followUpRun(current.runId, {
        prompt: "agent follow-up",
        caller: "claude",
        injectMcp: false,
        env,
        runsDir,
        swarmRoot,
      }),
    /Delegation recursion guard triggered/,
  );
});

test("Regression (F4): delegate.mjs --base auto-enables review mode without explicit --mode", (t) => {
  const root = makeTempDir(t, "cli-base-review-");
  const swarmRoot = path.join(root, "swarm");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const mockCodexJs = path.join(binDir, "mock-codex-review.mjs");
  fs.writeFileSync(
    mockCodexJs,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "01900000-0000-7000-8000-000000000077" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(args) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
if (outFile) fs.writeFileSync(outFile, JSON.stringify(args), "utf8");
`,
    "utf8",
  );
  const mockCodexBin = createMockCli(binDir, "codex", mockCodexJs);

  const res = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "codex", "--cwd", workDir, "--base", "main", "--json"],
    {
      env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot, CODEX_BIN: mockCodexBin },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, "review");
  const codexArgs = JSON.parse(payload.text);
  assert.equal(codexArgs[0], "exec");
  assert.equal(codexArgs[1], "review");
  assert.ok(codexArgs.includes("--base"));
  assert.ok(codexArgs.includes("main"));
});

test("Regression (F4b): buildCodexInvocation in review mode forwards model/reviewModel to -c review_model", () => {
  const withModel = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    model: "custom-model-a",
    mcpArgs: [],
  });
  const mIdx = withModel.args.indexOf("-m");
  assert.ok(mIdx >= 0);
  assert.equal(withModel.args[mIdx + 1], "custom-model-a");
  assert.ok(withModel.args.includes('review_model="custom-model-a"'));

  const withReviewModelOnly = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    reviewModel: "custom-review-b",
    mcpArgs: [],
  });
  assert.equal(withReviewModelOnly.args.includes("-m"), false);
  assert.ok(withReviewModelOnly.args.includes('review_model="custom-review-b"'));

  const withBoth = buildCodexInvocation({
    bin: "codex",
    mode: "review",
    model: "primary-m",
    reviewModel: "override-review-m",
    mcpArgs: [],
  });
  const bothMIdx = withBoth.args.indexOf("-m");
  assert.equal(withBoth.args[bothMIdx + 1], "primary-m");
  assert.ok(withBoth.args.includes('review_model="override-review-m"'));
});

test("Regression (F4b/F4c): resolveCodexReviewModelFromHostConfig handles catalog, custom provider, malformed files, and spawnRun", async (t) => {
  const root = makeTempDir(t, "codex-review-cfg-");

  // 1) Missing config.toml -> empty string
  const missingCodexHome = path.join(root, "missing-codex");
  assert.equal(resolveCodexReviewModelFromHostConfig({ CODEX_HOME: missingCodexHome }), "");

  // 2) Custom provider + relative model_catalog_json where review_model is absent from catalog
  const codexHome1 = path.join(root, "codex-1");
  fs.mkdirSync(codexHome1, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome1, "catalog.json"),
    JSON.stringify({
      models: [{ slug: "model-alpha" }, { slug: "model-beta" }],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexHome1, "config.toml"),
    [
      'model_provider = "custom" # inline comment',
      'model = "model-alpha"',
      'review_model = "stale-unlisted-model"',
      'model_catalog_json = "catalog.json"',
      "",
      "[profiles.other]",
      'model = "ignored-profile-model"',
    ].join("\n"),
    "utf8",
  );
  assert.equal(
    resolveCodexReviewModelFromHostConfig({ CODEX_HOME: codexHome1 }),
    "model-alpha",
  );

  // 3) When review_model IS present in catalog -> do not override
  fs.writeFileSync(
    path.join(codexHome1, "config.toml"),
    [
      'model_provider = "custom"',
      'model = "model-alpha"',
      'review_model = "model-beta"',
      'model_catalog_json = "catalog.json"',
    ].join("\n"),
    "utf8",
  );
  assert.equal(resolveCodexReviewModelFromHostConfig({ CODEX_HOME: codexHome1 }), "");

  // 4) Custom provider without catalog and without review_model -> resolves model
  const codexHome2 = path.join(root, "codex-2");
  fs.mkdirSync(codexHome2, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome2, "config.toml"),
    ['model_provider = "custom"', 'model = "solo-custom-model"'].join("\n"),
    "utf8",
  );
  assert.equal(
    resolveCodexReviewModelFromHostConfig({ CODEX_HOME: codexHome2 }),
    "solo-custom-model",
  );

  // 5) OpenAI provider without catalog -> no-op
  const codexHome3 = path.join(root, "codex-3");
  fs.mkdirSync(codexHome3, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome3, "config.toml"),
    ['model_provider = "openai"', 'model = "o3"', 'review_model = "o3-mini"'].join("\n"),
    "utf8",
  );
  assert.equal(resolveCodexReviewModelFromHostConfig({ CODEX_HOME: codexHome3 }), "");

  // 6) Malformed TOML / JSON does not throw
  const codexHome4 = path.join(root, "codex-4");
  fs.mkdirSync(codexHome4, { recursive: true });
  fs.writeFileSync(path.join(codexHome4, "catalog.json"), "{broken json", "utf8");
  fs.writeFileSync(
    path.join(codexHome4, "config.toml"),
    ['model = "unterminated', 'model_catalog_json = "catalog.json"'].join("\n"),
    "utf8",
  );
  assert.equal(resolveCodexReviewModelFromHostConfig({ CODEX_HOME: codexHome4 }), "");

  // 7) End-to-end spawnRun in codex review mode passes -c review_model=... from isolated CODEX_HOME
  fs.writeFileSync(
    path.join(codexHome1, "config.toml"),
    [
      'model_provider = "custom"',
      'model = "model-alpha"',
      'review_model = "stale-unlisted-model"',
      'model_catalog_json = "catalog.json"',
    ].join("\n"),
    "utf8",
  );
  const swarmRoot = path.join(root, "swarm");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const mockCodexJs = path.join(binDir, "mock-codex-cfg.mjs");
  fs.writeFileSync(
    mockCodexJs,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "01900000-0000-7000-8000-000000000088" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(args) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
if (outFile) fs.writeFileSync(outFile, JSON.stringify(args), "utf8");
`,
    "utf8",
  );
  const mockCodexBin = createMockCli(binDir, "codex", mockCodexJs);

  const runRes = await spawnRun({
    agent: "codex",
    cwd: workDir,
    mode: "review",
    injectMcp: false,
    env: {
      ...sandboxEnv(),
      CODEX_BIN: mockCodexBin,
      CODEX_HOME: codexHome1,
      AGY_SWARM_CONSOLE_DIR: swarmRoot,
    },
    runsDir: path.join(swarmRoot, "runs"),
    swarmRoot,
  });
  assert.equal(runRes.ok, true, runRes.stderrTail);
  const spawnedArgs = JSON.parse(runRes.text);
  assert.equal(spawnedArgs[0], "exec");
  assert.equal(spawnedArgs[1], "review");
  assert.ok(spawnedArgs.includes('review_model="model-alpha"'));
});

test("Regression (F4b): buildClaudeInvocation uses dontAsk, disallowedTools, and merged allowedTools in readonly/review modes", (t) => {
  const dir = makeTempDir(t, "claude-readonly-");
  const mockMcp = path.join(dir, "mcp-server.mjs");
  fs.writeFileSync(mockMcp, "// stub\n", "utf8");

  for (const mode of ["readonly", "review"]) {
    const inv = buildClaudeInvocation({
      bin: "claude",
      mode,
      prompt: "Inspect and delegate",
      mcpContext: {
        mcpServerPath: mockMcp,
        swarmRoot: dir,
      },
    });

    const permIdx = inv.args.indexOf("--permission-mode");
    assert.ok(permIdx >= 0, `Missing --permission-mode for ${mode}`);
    assert.equal(inv.args[permIdx + 1], "dontAsk");
    assert.equal(inv.args.includes("plan"), false);

    const disallowIdx = inv.args.indexOf("--disallowedTools");
    assert.ok(disallowIdx >= 0, `Missing --disallowedTools for ${mode}`);
    assert.equal(inv.args[disallowIdx + 1], "Edit,Write,NotebookEdit,Bash,PowerShell");

    const allowedFlagCount = inv.args.filter((a) => a === "--allowedTools").length;
    assert.equal(allowedFlagCount, 1, `Expected single merged --allowedTools for ${mode}`);

    const allowIdx = inv.args.indexOf("--allowedTools");
    const allowedList = inv.args[allowIdx + 1].split(",");
    for (const tool of [
      "Read",
      "Glob",
      "Grep",
      "WebFetch",
      "WebSearch",
      "mcp__external_swarm__external_swarm_spawn",
      "mcp__external_swarm__external_swarm_followup",
      "mcp__external_swarm__external_swarm_status",
      "mcp__external_swarm__external_swarm_list",
      "mcp__external_swarm__external_swarm_kill",
      "mcp__external_swarm__external_swarm_settings",
    ]) {
      assert.ok(allowedList.includes(tool), `Missing ${tool} in --allowedTools for ${mode}`);
    }
  }

  // Without MCP injection, readonly still enforces dontAsk + disallowedTools + read-only allowedTools
  const noMcpInv = buildClaudeInvocation({
    bin: "claude",
    mode: "readonly",
    prompt: "Read only",
    mcpArgs: [],
  });
  assert.equal(noMcpInv.args[noMcpInv.args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(
    noMcpInv.args[noMcpInv.args.indexOf("--disallowedTools") + 1],
    "Edit,Write,NotebookEdit,Bash,PowerShell",
  );
  assert.equal(
    noMcpInv.args[noMcpInv.args.indexOf("--allowedTools") + 1],
    "Read,Glob,Grep,WebFetch,WebSearch",
  );

  // dangerFullAccess bypasses readonly restrictions
  const fullInv = buildClaudeInvocation({
    bin: "claude",
    mode: "readonly",
    dangerFullAccess: true,
    prompt: "Full",
    mcpArgs: [],
  });
  assert.equal(
    fullInv.args[fullInv.args.indexOf("--permission-mode") + 1],
    "bypassPermissions",
  );
  assert.equal(fullInv.args.includes("--disallowedTools"), false);
});

test("Conversation isolation (ANTIGRAVITY_CONVERSATION_ID propagation) and selective cleanup (--clear-finished)", async (t) => {
  const dir = makeTempDir(t, "conv-cleanup-");
  const runsDir = path.join(dir, "runs");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const mockScript = path.join(dir, "mock-claude-conv.mjs");
  fs.writeFileSync(
    mockScript,
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-conv-1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "CONV=" + (process.env.EXTERNAL_SWARM_CONVERSATION_ID || "") }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
    "utf8",
  );
  const mockClaude = createMockCli(binDir, "claude", mockScript);

  // 1. Auto-capture from ANTIGRAVITY_CONVERSATION_ID + propagate to child & follow-up
  const convA = await spawnRun({
    agent: "claude",
    cwd: dir,
    prompt: "hello A",
    title: "Chat A Root",
    env: { ...sandboxEnv(), CLAUDE_BIN: mockClaude, ANTIGRAVITY_CONVERSATION_ID: "conv-alpha-1" },
    runsDir,
    swarmRoot: dir,
  });
  assert.equal(convA.ok, true, convA.stderrTail);
  assert.equal(convA.conversationId, "conv-alpha-1");
  assert.equal(convA.meta.conversationId, "conv-alpha-1");
  assert.match(convA.text, /CONV=conv-alpha-1/);

  // Child inherits parent's conversationId even without env var
  const cleanEnv = { ...sandboxEnv(), CLAUDE_BIN: mockClaude };
  delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete cleanEnv.EXTERNAL_SWARM_CONVERSATION_ID;

  const convAFollow = await followUpRun(convA.runId, {
    prompt: "follow A",
    env: cleanEnv,
    runsDir,
    swarmRoot: dir,
  });
  assert.equal(convAFollow.conversationId, "conv-alpha-1");

  // Run in separate conversation B
  const convB = await spawnRun({
    agent: "claude",
    cwd: dir,
    prompt: "hello B",
    title: "Chat B Root",
    env: { ...cleanEnv, ANTIGRAVITY_CONVERSATION_ID: "conv-beta-2" },
    runsDir,
    swarmRoot: dir,
  });
  assert.equal(convB.conversationId, "conv-beta-2");

  // listRunsTree strictly isolates by conversationId
  const treeA = store.listRunsTree({ runsDir, conversationId: "conv-alpha-1" });
  assert.equal(treeA.runs.length, 2);
  assert.ok(treeA.runs.every((r) => r.conversationId === "conv-alpha-1"));

  const treeB = store.listRunsTree({ runsDir, conversationId: "conv-beta-2" });
  assert.equal(treeB.runs.length, 1);
  assert.equal(treeB.runs[0].runId, convB.runId);

  // Active run in conv A must never be cleared
  const activeRun = store.createRun({
    agent: "claude",
    title: "Still Running",
    conversationId: "conv-alpha-1",
    parentPid: process.pid,
    runsDir,
  });
  store.updateRun(activeRun.runId, { status: "running", pid: process.pid }, { runsDir });

  // 2. delegate.mjs --clear-finished --this-chat --keep-latest 1 cleans only conv-alpha-1 finished runs beyond newest 1
  const clearOut = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "--clear-finished", "--this-chat", "--keep-latest", "1", "--json"],
    {
      env: {
        ...cleanEnv,
        AGY_SWARM_CONSOLE_DIR: dir,
        ANTIGRAVITY_CONVERSATION_ID: "conv-alpha-1",
      },
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    },
  );
  assert.equal(clearOut.status, 0, clearOut.stderr);
  const parsed = JSON.parse(clearOut.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.removed, 1);
  assert.equal(parsed.skippedActive, 1);
  assert.equal(parsed.conversationId, "conv-alpha-1");

  // Chat B run and Chat A active run remain intact
  assert.ok(store.readRun(convB.runId, { runsDir, reconcileStale: false }));
  assert.ok(store.readRun(activeRun.runId, { runsDir, reconcileStale: false }));
  assert.equal(store.listRunsTree({ runsDir, conversationId: "conv-alpha-1" }).runs.length, 2);
});

test("Default timeout (3600s + EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC) and summarizeRuns stopped vs failed separation", () => {
  assert.equal(DEFAULT_TIMEOUT_SEC, 3600);
  assert.equal(getDefaultTimeoutSec({}), 3600);
  assert.equal(getDefaultTimeoutSec({ EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "2400" }), 2400);
  assert.equal(getDefaultTimeoutSec({ EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "-5" }), 3600);

  const summary = store.summarizeRuns([
    { status: "running" },
    { status: "starting" },
    { status: "done" },
    { status: "timeout" },
    { status: "killed" },
    { status: "interrupted" },
    { status: "failed" },
  ]);
  assert.deepEqual(summary, {
    running: 2,
    done: 1,
    stopped: 3,
    failed: 1,
    needsInput: 0,
    total: 7,
  });
});

test("Persistent timeout settings, unlimited mode (--no-timeout / --auto-timeout off), and mid-run timeout disable", async (t) => {
  const root = makeTempDir(t, "timeout-settings-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const cleanEnv = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot };
  delete cleanEnv.EXTERNAL_SWARM_AUTO_TIMEOUT;
  delete cleanEnv.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;

  // 1) Defaults: enabled, 3600s (1 hour)
  const initial = store.readSettings({ swarmRoot, env: cleanEnv });
  assert.equal(initial.autoTimeoutEnabled, true);
  assert.equal(initial.defaultTimeoutSec, 3600);
  assert.equal(initial.effectiveTimeoutSec, 3600);

  // 2) Persistent toggle off -> unlimited, then custom duration, then reset
  const disabled = store.updateSettings({ autoTimeoutEnabled: false }, { swarmRoot, env: cleanEnv });
  assert.equal(disabled.autoTimeoutEnabled, false);
  assert.equal(disabled.effectiveTimeoutSec, null);
  assert.deepEqual(resolveRunTimeout({}, cleanEnv, swarmRoot), {
    timeoutSec: null,
    noTimeout: true,
    timeoutSource: "default",
  });

  // Env overrides take precedence over persisted settings
  const envEnabled = store.readSettings({
    swarmRoot,
    env: { ...cleanEnv, EXTERNAL_SWARM_AUTO_TIMEOUT: "on", EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "7200" },
  });
  assert.equal(envEnabled.autoTimeoutEnabled, true);
  assert.equal(envEnabled.defaultTimeoutSec, 7200);
  assert.equal(envEnabled.envLockedTimeoutSource, "EXTERNAL_SWARM_AUTO_TIMEOUT");

  const envDisabledByDefault = store.readSettings({
    swarmRoot,
    env: { ...cleanEnv, EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "infinite" },
  });
  assert.equal(envDisabledByDefault.autoTimeoutEnabled, false);
  assert.equal(envDisabledByDefault.effectiveTimeoutSec, null);

  // Conflict check: timeoutSec + noTimeout throws
  assert.throws(
    () => resolveRunTimeout({ timeoutSec: 60, noTimeout: true }, cleanEnv, swarmRoot),
    /Cannot specify both/,
  );

  // Codex MCP injection uses UNLIMITED_MCP_TOOL_TIMEOUT_SEC when noTimeout=true
  const mockMcp = path.join(root, "mcp-server.mjs");
  fs.writeFileSync(mockMcp, "// stub\n", "utf8");
  const codexUnlimitedArgs = buildMcpInjectionArgs("codex", {
    mcpServerPath: mockMcp,
    swarmRoot,
    noTimeout: true,
    env: cleanEnv,
  });
  assert.ok(
    codexUnlimitedArgs.includes(`mcp_servers.external_swarm.tool_timeout_sec=${UNLIMITED_MCP_TOOL_TIMEOUT_SEC}`),
  );

  // 3) Mock Claude CLI sleeping 700ms
  const mockJs = path.join(binDir, "mock-claude-timeout.mjs");
  fs.writeFileSync(
    mockJs,
    `
for await (const _ of process.stdin) {}
const ms = Number(process.env.MOCK_SLEEP_MS || "0");
if (ms > 0) await new Promise((r) => setTimeout(r, ms));
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-to-1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "SURVIVED" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
    "utf8",
  );
  const mockClaude = createMockCli(binDir, "claude", mockJs);
  const runEnv = { ...cleanEnv, CLAUDE_BIN: mockClaude };

  // 3a) Explicit noTimeout: true succeeds without timeout
  store.updateSettings({ reset: true }, { swarmRoot, env: runEnv });
  const unlimitedRes = await spawnRun({
    agent: "claude",
    cwd: workDir,
    prompt: "run unlimited",
    noTimeout: true,
    injectMcp: false,
    env: { ...runEnv, MOCK_SLEEP_MS: "200" },
    runsDir,
    swarmRoot,
  });
  assert.equal(unlimitedRes.ok, true, unlimitedRes.stderrTail);
  assert.equal(unlimitedRes.noTimeout, true);
  assert.equal(unlimitedRes.timeoutSec, null);
  assert.equal(unlimitedRes.meta.noTimeout, true);

  async function waitForRunPid(runId, timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const meta = store.readRun(runId, { reconcileStale: false, runsDir });
      if (meta?.pid) return meta;
      await new Promise((r) => setTimeout(r, 15));
    }
    return store.readRun(runId, { reconcileStale: false, runsDir });
  }

  // 3b) Mid-run disableRunTimeout prevents killing a run with explicit 1.5s timeout
  const handleExplicit = await spawnRun({
    agent: "claude",
    cwd: workDir,
    prompt: "disable mid-run",
    timeoutSec: 1.5,
    wait: false,
    injectMcp: false,
    env: { ...runEnv, MOCK_SLEEP_MS: "2200" },
    runsDir,
    swarmRoot,
  });
  await waitForRunPid(handleExplicit.runId, 1000);
  const disRes = store.disableRunTimeout(handleExplicit.runId, { runsDir });
  assert.equal(disRes.ok, true);
  assert.equal(disRes.run.noTimeout, true);
  const resExplicit = await handleExplicit.promise;
  assert.equal(resExplicit.ok, true, resExplicit.stderrTail);
  assert.equal(resExplicit.timedOut, false);
  assert.equal(resExplicit.meta.status, "done");
  assert.equal(resExplicit.noTimeout, true);
  assert.equal(resExplicit.timeoutSec, null);

  // 3c) Mid-run global autoTimeoutEnabled=false prevents killing a run using default timeout
  store.updateSettings({ autoTimeoutEnabled: true, defaultTimeoutSec: 1.5 }, { swarmRoot, env: runEnv });
  const handleGlobal = await spawnRun({
    agent: "claude",
    cwd: workDir,
    prompt: "disable globally mid-run",
    wait: false,
    injectMcp: false,
    env: { ...runEnv, MOCK_SLEEP_MS: "2200" },
    runsDir,
    swarmRoot,
  });
  await waitForRunPid(handleGlobal.runId, 1000);
  store.updateSettings({ autoTimeoutEnabled: false }, { swarmRoot, env: runEnv });
  const resGlobal = await handleGlobal.promise;
  assert.equal(resGlobal.ok, true, resGlobal.stderrTail);
  assert.equal(resGlobal.timedOut, false);
  assert.equal(resGlobal.meta.status, "done");
  assert.equal(resGlobal.meta.noTimeout, true);
  assert.equal(resGlobal.noTimeout, true);
  assert.equal(resGlobal.timeoutSec, null);
  assert.equal(resGlobal.meta.timeoutSource, "default");
  assert.ok(store.readRunEvents(handleGlobal.runId, { runsDir }).some((event) => event.label === "TIMEOUT" && /disabled globally/.test(event.text)));

  // 4) CLI delegate.mjs --config, --auto-timeout, --default-timeout, --reset-config, --no-timeout
  const cliOff = spawnSync(process.execPath, [DELEGATE_SCRIPT, "--auto-timeout", "off", "--json"], {
    env: runEnv,
    encoding: "utf8",
  });
  assert.equal(cliOff.status, 0, cliOff.stderr);
  assert.equal(JSON.parse(cliOff.stdout).settings.autoTimeoutEnabled, false);

  const cliSet = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "--auto-timeout", "on", "--default-timeout", "5400", "--json"],
    { env: runEnv, encoding: "utf8" },
  );
  assert.equal(cliSet.status, 0, cliSet.stderr);
  const setJson = JSON.parse(cliSet.stdout);
  assert.equal(setJson.settings.autoTimeoutEnabled, true);
  assert.equal(setJson.settings.defaultTimeoutSec, 5400);

  const cliRunNoTimeout = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "claude", "--cwd", workDir, "--no-timeout", "--json", "--", "hello"],
    { env: runEnv, encoding: "utf8" },
  );
  assert.equal(cliRunNoTimeout.status, 0, cliRunNoTimeout.stderr);
  const cliRunJson = JSON.parse(cliRunNoTimeout.stdout);
  assert.equal(cliRunJson.ok, true);
  assert.equal(cliRunJson.noTimeout, true);
  assert.equal(cliRunJson.timeoutSec, null);

  const cliReset = spawnSync(process.execPath, [DELEGATE_SCRIPT, "--reset-config", "--json"], {
    env: runEnv,
    encoding: "utf8",
  });
  assert.equal(cliReset.status, 0, cliReset.stderr);
  assert.equal(JSON.parse(cliReset.stdout).settings.defaultTimeoutSec, 3600);
});

test("Regression (POSIX pipe flush): delegate.mjs --list --json and --export-md --json flush >256KB piped stdout without truncation", (t) => {
  const root = makeTempDir(t, "cli-large-stdout-");
  const runsDir = path.join(root, "runs");
  const env = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: root };

  // Seed runs whose combined serialized JSON exceeds 256KB (well above POSIX 64KB pipe buffer)
  const bigChunk = "L".repeat(90 * 1024);
  let lastRunId = "";
  for (let i = 0; i < 4; i += 1) {
    const r = store.createRun({
      agent: "claude",
      title: `Large Output Run ${i}`,
      prompt: `${bigChunk}-PROMPT-${i}`,
      runsDir,
    });
    store.updateRun(
      r.runId,
      {
        status: "done",
        finishedAt: Date.now(),
        finalOutput: `${"R".repeat(16000)}-FINAL-${i}`,
      },
      { runsDir },
    );
    lastRunId = r.runId;
  }

  const listRes = spawnSync(process.execPath, [DELEGATE_SCRIPT, "--list", "--json"], {
    env,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.ok(listRes.stdout.length > 256 * 1024, `Expected >256KB stdout, got ${listRes.stdout.length}`);
  const parsedList = JSON.parse(listRes.stdout);
  assert.equal(parsedList.runs.length, 4);

  const exportRes = spawnSync(
    process.execPath,
    [DELEGATE_SCRIPT, "--export-md", lastRunId, "--json"],
    {
      env,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  assert.equal(exportRes.status, 0, exportRes.stderr);
  const parsedExport = JSON.parse(exportRes.stdout);
  assert.equal(parsedExport.ok, true);
  assert.match(parsedExport.markdown, /FINAL-3/);
});

test("Auto-stop persists source and respects legacy metadata and disabled env tokens", (t) => {
  const runsDir = makeTempDir(t);
  const run = store.createRun({ runsDir, agent: "codex", timeoutSec: 700, timeoutSource: "explicit" });
  assert.equal(store.readRun(run.runId, { runsDir, reconcileStale: false }).timeoutSource, "explicit");
  assert.equal(store.normalizeRunMeta({ runId: run.runId, agent: "codex" }).timeoutSource, null);
  store.disableRunTimeout(run.runId, { runsDir });
  assert.equal(store.readRun(run.runId, { runsDir, reconcileStale: false }).timeoutSource, "explicit-disabled");
  for (const token of ["0", "no"]) {
    const settings = store.readSettings({ runsDir, env: { EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: token } });
    assert.equal(settings.autoTimeoutEnabled, false);
    assert.equal(settings.envLockedTimeoutSource, "EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC");
  }
});

test("Auto-stop follow-up inherits unlimited only when explicitly disabled", async (t) => {
  const root = makeTempDir(t);
  const runsDir = path.join(root, "runs");
  const env = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: root };
  delete env.EXTERNAL_SWARM_AUTO_TIMEOUT;
  delete env.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;
  const child = path.join(root, "mock-grok.mjs");
  fs.writeFileSync(child, 'console.log(JSON.stringify({ type: "end", sessionId: "next-session", stopReason: "end_turn" }));');
  env.GROK_BIN = child;
  env.EXTERNAL_SWARM_GROK_FLAVOR = "grok-build";
  const options = { cwd: root, env, runsDir, swarmRoot: root, prompt: "next", injectMcp: false };
  const sources = ["default", null, "explicit-disabled"];
  const parents = sources.map((timeoutSource) => {
    const parent = store.createRun({ agent: "grok", cwd: root, runsDir, timeoutSource, noTimeout: true });
    store.updateRun(parent.runId, { status: "done", sessionId: "existing" }, { runsDir });
    if (!timeoutSource) {
      const file = store.metaPath(parent.runId, runsDir);
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      delete raw.timeoutSource;
      fs.writeFileSync(file, JSON.stringify(raw));
      assert.equal(store.readRun(parent.runId, { runsDir }).timeoutSource, null);
    }
    return parent;
  });
  store.updateSettings({ autoTimeoutEnabled: true, defaultTimeoutSec: 10 }, options);
  for (const [i, parent] of parents.entries()) {
    const result = await followUpRun(parent.runId, options);
    assert.equal(result.ok, true, result.stderrTail);
    const explicit = sources[i] === "explicit-disabled";
    assert.equal(result.meta.timeoutSource, explicit ? "explicit-disabled" : "default");
    assert.equal(result.meta.noTimeout, explicit);
    assert.equal(result.meta.timeoutSec, explicit ? null : 10);
  }
});

test("Auto-stop reports the extended deadline when the extended timer really expires", async (t) => {
  const root = makeTempDir(t);
  const runsDir = path.join(root, "runs");
  const env = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: root, EXTERNAL_SWARM_GROK_FLAVOR: "grok-build" };
  delete env.EXTERNAL_SWARM_AUTO_TIMEOUT;
  delete env.EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC;
  const bin = path.join(root, "wait.mjs");
  fs.writeFileSync(bin, "setInterval(() => {}, 4000);");
  const settings = { swarmRoot: root, runsDir, env };
  store.updateSettings({ autoTimeoutEnabled: true, defaultTimeoutSec: 1 }, settings);
  const run = await spawnRun({ ...settings, cwd: root, bin, agent: "grok", prompt: "wait", wait: false });
  store.updateSettings({ defaultTimeoutSec: 2 }, settings);
  const result = await run.promise;
  assert.equal(result.status, "timeout");
  assert.equal(result.meta.timeoutSec, 2);
  assert.equal(result.meta.lastEvent, "Timed out after 2s");
  assert.deepEqual(store.readRunEvents(run.runId, { runsDir }).filter((ev) => ev.label === "TIMEOUT")
    .map(({ kind, text }) => [kind, text]), [
    ["system", "Auto-stop extended to 2s"],
    ["error", "Auto-stop timeout reached after 2s"],
  ]);
});

test("Windows Auto-stop falls back to SIGKILL when taskkill.exe fails to spawn", {
  skip: process.platform !== "win32", timeout: 5000,
}, async (t) => {
  const root = makeTempDir(t);
  const bin = path.join(root, "wait.mjs");
  fs.writeFileSync(bin, "setTimeout(() => {}, 4000);");
  const env = { ...sandboxEnv(), EXTERNAL_SWARM_GROK_FLAVOR: "grok-build" };
  // Keep a valid SystemRoot for the provider, but make the parent's taskkill resolution fail.
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = path.join(root, "missing");
  try {
    const result = await spawnRun({ agent: "grok", bin, env, cwd: root,
      runsDir: path.join(root, "runs"), timeoutSec: 0.5, prompt: "wait" });
    assert.equal(result.status, "timeout");
    assert.equal(result.exitCode, 124);
    assert.ok(result.meta.durationMs < 2000, "duration: " + result.meta.durationMs);
  } finally {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  }
});
