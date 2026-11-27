import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { launchCdp } from "./helpers/cdp.mjs";
import {
  isPidAlive,
  parseJsonStdout,
  readRunFromStore,
  readRunsFromStore,
  requirePluginFile,
  runNodeScript,
  spawnMcpClient,
  spawnNodeBackground,
  waitForCondition,
} from "./helpers/cli.mjs";
import {
  PLUGIN_ROOT,
  createCliStub,
  createIsolatedConfigEnv,
  createRealCliEnv,
} from "./helpers/env.mjs";
import { startSidecar } from "./helpers/sidecar.mjs";

function withSandboxCleanup(t, sandbox) {
  const closers = [];
  t.after(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      try {
        await fn();
      } catch {
        // Best-effort resource teardown before sandbox removal
      }
    }
    sandbox.cleanup();
  });
  return (fn) => {
    closers.push(fn);
  };
}

test("T3-01: delegate.mjs + sidecar SSE + Chrome UI live card streaming", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-01-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sleepMs: 800,
    responseText: "SSE_UI_OK",
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());
  await cdp.waitForSelector("#empty-state:not(.hidden)");

  const bg = spawnNodeBackground(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--title", "Live SSE Card", "--", "run"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub }, cwd: sandbox.cwd },
  );
  addCloser(() => bg.kill());

  await cdp.waitForFunction(() => document.body.textContent.includes("Live SSE Card"), 8000);
  await cdp.waitForFunction(() => document.querySelector("#count-done")?.textContent === "1", 10000);
  cdp.assertNoRuntimeErrors();
});

test("T3-02: Real claude -> codex mutual call + Sidecar Tree API + Chrome Tree/Graph tabs", { timeout: 210000 }, async (t) => {
  const realEnv = createRealCliEnv("t3-02-");
  const addCloser = withSandboxCleanup(t, realEnv);

  const sidecar = await startSidecar({ swarmDir: realEnv.swarmDir, baseEnv: realEnv.env });
  addCloser(() => sidecar.stop());

  const prompt = [
    "Call MCP tool `external_swarm_spawn` with:",
    `- agent: "codex"`,
    `- mode: "readonly"`,
    `- cwd: ${JSON.stringify(realEnv.cwd)}`,
    `- prompt: "Compute 17 * 29 and reply with ONLY the integer."`,
    `- wait: true`,
    "Then include that integer in your reply.",
  ].join("\n");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--title", "T3 Claude->Codex", "--timeout", "180", "--json", "--", prompt],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 195000 },
  );
  assert.equal(res.exitCode, 0, `Claude->Codex failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T3-02");
  assert.match(payload.text, /493/);

  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  assert.ok(apiRes.json.runs.length >= 2);
  assert.ok(Array.isArray(apiRes.json.tree) && apiRes.json.tree.length >= 1);
  const child = apiRes.json.runs.find((r) => r.parentRunId === payload.runId);
  assert.ok(child, `Expected child codex run linked to ${payload.runId} in /api/runs`);
  assert.equal(child.parentRunId, payload.runId);
  assert.equal(child.rootRunId, payload.runId);
  assert.equal(child.depth, 1);
  assert.equal(child.agent, "codex");

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());
  await cdp.clickByText('[role="tab"], button', /^Tree$/i);
  await cdp.waitForFunction(`(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    const treeTab = [...document.querySelectorAll('[role="tab"], button')].find((el) => /^Tree$/i.test((el.textContent || "").trim()));
    const tabActive = Boolean(treeTab && (treeTab.getAttribute("aria-selected") === "true" || treeTab.classList.contains("active")));
    if (!tabActive) return false;
    const treePanel = [...document.querySelectorAll('#view-tree, #tree-view, [data-testid*="tree" i], [data-tab-panel="tree"], .tree-view, .tree-container, .tree-list, .tree-root, [role="tabpanel"]')]
      .find((el) => isVis(el) && !el.matches('button, [role="tab"], a') && !el.closest('[role="tablist"]'));
    if (treePanel) return (treePanel.textContent || "").includes("T3 Claude->Codex");
    const runsList = document.querySelector("#runs-list");
    const overviewHidden = !runsList || !isVis(runsList);
    return overviewHidden && (document.querySelector("main")?.textContent || "").includes("T3 Claude->Codex");
  })()`, 5000);
  await cdp.clickByText('[role="tab"], button', /^Graph$/i);
  const findGraphSvgJs = `(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    const candidates = [
      ...document.querySelectorAll('[data-testid="graph-svg"], #graph-svg, svg.graph-svg, #view-graph svg, #graph-view svg, [data-tab-panel="graph"] svg, svg:not(.icon):not(.empty-icon)'),
    ];
    return candidates.find((svg) =>
      !svg.classList.contains("icon") &&
      !svg.classList.contains("empty-icon") &&
      !svg.closest("button") &&
      isVis(svg)
    ) || null;
  })()`;
  await cdp.waitForFunction(`Boolean(${findGraphSvgJs})`, 5000);
  const graphStats = await cdp.evaluate(`(() => {
    const graphSvg = ${findGraphSvgJs};
    return {
      edges: graphSvg ? graphSvg.querySelectorAll("path, line, polyline").length : 0,
      nodes: graphSvg ? graphSvg.querySelectorAll('circle, rect, g.graph-node, [data-node-id], [data-run-id]').length : 0,
    };
  })()`);
  assert.ok(graphStats.edges >= 1, `Expected >= 1 edge in Graph SVG for parent->child call, got ${graphStats.edges}`);
  assert.ok(graphStats.nodes >= 2, `Expected >= 2 nodes in Graph SVG for parent->child call, got ${graphStats.nodes}`);
  cdp.assertNoRuntimeErrors();
});

test("T3-03: Real codex -> claude mutual call + Sidecar Tree API + Chrome Detail navigation", { timeout: 210000 }, async (t) => {
  const realEnv = createRealCliEnv("t3-03-");
  const addCloser = withSandboxCleanup(t, realEnv);

  const sidecar = await startSidecar({ swarmDir: realEnv.swarmDir, baseEnv: realEnv.env });
  addCloser(() => sidecar.stop());

  const prompt = [
    "Call MCP tool `external_swarm_spawn` with:",
    `- agent: "claude"`,
    `- mode: "readonly"`,
    `- cwd: ${JSON.stringify(realEnv.cwd)}`,
    `- prompt: "Compute 19 * 31 and reply with ONLY the integer."`,
    `- wait: true`,
    "Then include that integer in your reply.",
  ].join("\n");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "readonly", "--effort", "low", "--title", "T3 Codex->Claude", "--timeout", "180", "--json", "--", prompt],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 195000 },
  );
  assert.equal(res.exitCode, 0, `Codex->Claude failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T3-03");
  assert.match(payload.text, /589/);

  const apiRuns = await sidecar.fetchJson("/api/runs");
  const child = apiRuns.json.runs.find((r) => r.parentRunId === payload.runId);
  assert.ok(child, "Expected child claude run in /api/runs");

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());
  await cdp.waitForSelector(`[data-run-id="${payload.runId}"]`);
  await cdp.click(`[data-run-id="${payload.runId}"]`);
  await cdp.waitForSelector("#view-detail:not(.hidden)");
  await cdp.waitForSelector(`#view-detail [data-run-id="${child.runId}"]`, 5000);
  await cdp.click(`#view-detail [data-run-id="${child.runId}"]`);
  await cdp.waitForFunction(
    `(() => {
      const det = document.querySelector("#view-detail");
      if (!det || det.classList.contains("hidden")) return false;
      const title = ${JSON.stringify(child.title || "")};
      const runId = ${JSON.stringify(child.runId)};
      const detailTitle = det.querySelector("#detail-title")?.textContent || "";
      return (title.length > 0 && detailTitle.includes(title)) || det.textContent.includes(runId);
    })()`,
    5000,
  );
  cdp.assertNoRuntimeErrors();
});

test("T3-04: 3-level lineage via CLI + MCP + Cascade Kill terminates all 3 processes", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-04-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const slowStub = createCliStub(sandbox.binDir, "claude", { agent: "claude", sleepMs: 30000 });

  // Level 0 via delegate.mjs
  const bg0 = spawnNodeBackground(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--title", "Level 0", "--", "sleep"],
    { env: { ...sandbox.env, CLAUDE_BIN: slowStub }, cwd: sandbox.cwd },
  );
  addCloser(() => bg0.kill());

  const run0 = await waitForCondition(() => {
    return readRunsFromStore(sandbox.swarmDir).find((r) => r.meta?.title === "Level 0" && r.meta?.pid);
  }, { timeoutMs: 8000, label: "level 0 running" });

  // Level 1 via MCP
  const mcp1 = spawnMcpClient({
    env: {
      ...sandbox.env,
      CLAUDE_BIN: slowStub,
      EXTERNAL_SWARM_PARENT_RUN_ID: run0.runId,
      EXTERNAL_SWARM_ROOT_RUN_ID: run0.runId,
      AGY_DELEGATION_DEPTH: "1",
    },
    cwd: sandbox.cwd,
  });
  addCloser(() => mcp1.close());
  await mcp1.initialize();
  await mcp1.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "sleep", title: "Level 1", cwd: sandbox.cwd, wait: false },
  });

  const run1 = await waitForCondition(() => {
    return readRunsFromStore(sandbox.swarmDir).find((r) => r.meta?.title === "Level 1" && r.meta?.pid);
  }, { timeoutMs: 8000, label: "level 1 running" });

  // Level 2 via MCP
  const mcp2 = spawnMcpClient({
    env: {
      ...sandbox.env,
      CLAUDE_BIN: slowStub,
      EXTERNAL_SWARM_PARENT_RUN_ID: run1.runId,
      EXTERNAL_SWARM_ROOT_RUN_ID: run0.runId,
      AGY_DELEGATION_DEPTH: "2",
    },
    cwd: sandbox.cwd,
  });
  addCloser(() => mcp2.close());
  await mcp2.initialize();
  await mcp2.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "sleep", title: "Level 2", cwd: sandbox.cwd, wait: false },
  });

  const run2 = await waitForCondition(() => {
    return readRunsFromStore(sandbox.swarmDir).find((r) => r.meta?.title === "Level 2" && r.meta?.pid);
  }, { timeoutMs: 8000, label: "level 2 running" });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());

  const killRes = await sidecar.fetchJson(`/api/runs/${run0.runId}/kill`, {
    method: "POST",
    body: JSON.stringify({ cascade: true }),
  });
  assert.equal(killRes.status, 200);
  assert.equal(killRes.json?.ok, true);
  assert.ok(Array.isArray(killRes.json.killedIds) && killRes.json.killedIds.length === 3, `Expected 3 killedIds, got ${JSON.stringify(killRes.json)}`);

  for (const r of [run0, run1, run2]) {
    assert.equal(readRunFromStore(sandbox.swarmDir, r.runId)?.meta?.status, "killed");
    await waitForCondition(() => !isPidAlive(r.meta.pid), { timeoutMs: 5000, label: `pid ${r.meta.pid} dead` });
  }
});

test("T3-05: Chrome UI Spawn -> Follow-up -> Kill end-to-end", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-05-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-t3-05",
    responseText: "T3_05_DONE",
  });

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: stub },
  });
  addCloser(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());

  await cdp.clickByText("button", /Spawn/i);
  await cdp.evaluate(`(() => {
    const radio = document.querySelector('input[name="agent"][value="claude"]');
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    const sel = document.querySelector('[data-testid="spawn-agent"], #spawn-agent, select[name="agent"], input[name="agent"]');
    if (sel) {
      sel.value = "claude";
      sel.dispatchEvent(new Event("input", { bubbles: true }));
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    return false;
  })()`);
  await cdp.fill('[data-testid="spawn-title"], #spawn-title, input[name="title"]', "T3-05 Parent");
  await cdp.fill('[data-testid="spawn-cwd"], #spawn-cwd, input[name="cwd"]', sandbox.cwd);
  await cdp.fill('[data-testid="spawn-prompt"], #spawn-prompt, textarea[name="prompt"]', "quick");
  await cdp.clickByText('form button[type="submit"], [role="dialog"] button', /Launch|Start|Spawn|Run|Submit/i);

  await cdp.waitForFunction(() => document.querySelector("#count-done")?.textContent === "1", 8000);
  const parentId = await cdp.evaluate(`document.querySelector(".run-card")?.getAttribute("data-run-id") || ""`);
  await cdp.click(".run-card");
  await cdp.waitForSelector("#view-detail:not(.hidden)");

  await cdp.fill('[data-testid="followup-input"], #followup-prompt, #followup-input, textarea[name="followup"]', "__STUB_SLEEP_MS__=30000");
  await cdp.clickByText("#view-detail button", /Send|Follow/i);

  await cdp.waitForFunction(() => {
    const runningCount = Number(document.querySelector("#count-running")?.textContent || "0");
    const badge = (document.querySelector("#detail-status-badge")?.textContent || "").trim();
    const childActive = [...document.querySelectorAll('#detail-children, [data-testid*="children" i], .detail-children, #view-detail [data-run-id]')]
      .some((el) => /\b(Running|Starting)\b/i.test(el.textContent || ""));
    return runningCount >= 1 || /^(Running|Starting)$/i.test(badge) || childActive;
  }, 8000);
  const killVisible = await cdp.evaluate(`(() => {
    const btn = document.querySelector("#btn-kill");
    return Boolean(btn && !btn.classList.contains("hidden") && (btn.checkVisibility ? btn.checkVisibility() : btn.getClientRects().length > 0));
  })()`);
  if (!killVisible) {
    await cdp.waitForFunction(`(() => {
      const parentId = ${JSON.stringify(parentId)};
      const childEl = [...document.querySelectorAll('#detail-children [data-run-id], [data-testid*="children" i] [data-run-id], .detail-children [data-run-id], #detail-children a, #detail-children button, #view-detail [data-run-id]')]
        .find((el) => {
          if (el.closest('form, #followup-form') || el.type === "submit") return false;
          const rid = el.getAttribute("data-run-id");
          if (parentId && rid && rid === parentId) return false;
          return el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0;
        });
      if (!childEl) return false;
      childEl.click();
      return true;
    })()`, 5000);
  }
  await cdp.waitForSelector("#btn-kill:not(.hidden)", 5000);
  await cdp.click("#btn-kill");
  await cdp.waitForFunction(() => document.querySelector("#detail-status-badge")?.textContent === "Killed", 6000);
  cdp.assertNoRuntimeErrors();
});

test("T3-06: setup.mjs generated MCP commands in .claude.json and .codex/config.toml launch working MCP server", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-06-");
  const addCloser = withSandboxCleanup(t, sandbox);

  const setupRes = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(setupRes.exitCode, 0, `setup.mjs --yes failed: ${setupRes.stderr}`);

  const claudeCfg = JSON.parse(fs.readFileSync(path.join(sandbox.home, ".claude.json"), "utf8"));
  const claudeMcp = claudeCfg.mcpServers?.external_swarm;
  assert.ok(claudeMcp?.command, "Missing command in .claude.json mcpServers.external_swarm");

  const mcp1 = spawnMcpClient({
    command: claudeMcp.command,
    args: claudeMcp.args || [],
    env: { ...sandbox.env, ...(claudeMcp.env || {}) },
  });
  addCloser(() => mcp1.close());
  await mcp1.initialize();
  const list1 = await mcp1.request("tools/list", {});
  assert.ok((list1.result?.tools || []).some((tool) => tool.name === "external_swarm_spawn"));

  const codexToml = fs.readFileSync(path.join(sandbox.codexHome, "config.toml"), "utf8");
  const secMatch = codexToml.match(/\[mcp_servers\.external_swarm\]([\s\S]*?)(?:\r?\n\[|$)/);
  assert.ok(secMatch, "Missing [mcp_servers.external_swarm] section");
  const cmdMatch = secMatch[1].match(/command\s*=\s*("(?:[^"\\]|\\.)*")/);
  const argsMatch = secMatch[1].match(/args\s*=\s*(\[(?:[^\]"\\]|"(?:[^"\\]|\\.)*")*\])/);
  assert.ok(cmdMatch && argsMatch, "Missing command/args in TOML section");
  const codexCmd = JSON.parse(cmdMatch[1]);
  const codexArgs = JSON.parse(argsMatch[1]);

  const mcp2 = spawnMcpClient({ command: codexCmd, args: codexArgs, env: sandbox.env });
  addCloser(() => mcp2.close());
  await mcp2.initialize();
  const list2 = await mcp2.request("tools/list", {});
  assert.ok((list2.result?.tools || []).some((tool) => tool.name === "external_swarm_spawn"));
});

test("T3-07: Local delegate-claude-codex compat wrapper writes tree fields readable by sidecar", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-07-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "COMPAT_OK" });

  const compatScript = path.join(os.homedir(), ".gemini", "config", "skills", "delegate-claude-codex", "scripts", "delegate.mjs");
  const res = await runNodeScript(
    compatScript,
    ["claude", "--cwd", sandbox.cwd, "--title", "Compat Wrapper Run", "--json", "--", "hi"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub }, cwd: sandbox.cwd },
  );
  assert.equal(res.exitCode, 0, `compat delegate.mjs failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T3-07");

  const stored = readRunFromStore(sandbox.swarmDir, payload.runId);
  assert.equal(stored?.meta?.rootRunId, payload.runId, "Compat wrapper must write M1 tree schema fields");
  assert.equal(stored?.meta?.depth, 0);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());
  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.ok(apiRes.json.runs.some((r) => r.runId === payload.runId));
});

test("T3-08: Sidecar token auth + preload.js + Chrome UI authenticated mutations", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-08-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "AUTH_UI_OK" });
  const token = "t3-08-secret-token";

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    token,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: stub },
  });
  addCloser(() => sidecar.stop());

  const unauth = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}", useToken: false });
  assert.equal(unauth.status, 401);

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());

  await cdp.clickByText("button", /Spawn/i);
  await cdp.evaluate(`(() => {
    const radio = document.querySelector('input[name="agent"][value="claude"]');
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    const sel = document.querySelector('[data-testid="spawn-agent"], #spawn-agent, select[name="agent"], input[name="agent"]');
    if (sel) {
      sel.value = "claude";
      sel.dispatchEvent(new Event("input", { bubbles: true }));
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    return false;
  })()`);
  await cdp.fill('[data-testid="spawn-title"], #spawn-title, input[name="title"]', "Authed UI Run");
  await cdp.fill('[data-testid="spawn-cwd"], #spawn-cwd, input[name="cwd"]', sandbox.cwd);
  await cdp.fill('[data-testid="spawn-prompt"], #spawn-prompt, textarea[name="prompt"]', "hi");
  await cdp.clickByText('form button[type="submit"], [role="dialog"] button', /Launch|Start|Spawn|Run|Submit/i);

  await cdp.waitForFunction(() => document.querySelector("#count-done")?.textContent === "1", 8000);
  await cdp.click("#btn-clear");
  await cdp.waitForSelector("#empty-state:not(.hidden)", 5000);
  cdp.assertNoRuntimeErrors();
});

test("T3-09: Large prompt (>35KB) via delegate.mjs renders cleanly in Chrome Detail #prompt-section", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-09-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "BIG_PROMPT_OK" });
  const bigPrompt = "PROMPT_HEAD_" + "Z".repeat(36000) + "_PROMPT_TAIL";

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--title", "36KB Prompt UI", "--prompt", "-", "--json"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub }, cwd: sandbox.cwd, stdin: bigPrompt },
  );
  assert.equal(res.exitCode, 0, `delegate.mjs failed: ${res.stderr}`);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());

  await cdp.waitForSelector(".run-card");
  await cdp.click(".run-card");
  await cdp.waitForSelector("#prompt-section");
  await cdp.click("#prompt-section summary");
  const fullLen = await cdp.evaluate(`document.querySelector("#prompt-full")?.textContent?.length || 0`);
  assert.equal(fullLen, bigPrompt.length);
  cdp.assertNoRuntimeErrors();
});

test("T3-10: setup.mjs + AGY_SWARM_CONSOLE_DIR + /api/capabilities agree on isolated paths and binaries", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-10-");
  const addCloser = withSandboxCleanup(t, sandbox);
  createCliStub(sandbox.binDir, "claude", { agent: "claude" });
  createCliStub(sandbox.binDir, "codex", { agent: "codex" });

  const env = {
    ...sandbox.env,
    PATH: `${sandbox.binDir}${path.delimiter}${sandbox.env.PATH || ""}`,
  };
  const setupRes = await runNodeScript("scripts/setup.mjs", ["--yes"], { env });
  assert.equal(setupRes.exitCode, 0, `setup.mjs failed: ${setupRes.stderr}`);
  const verifyRes = await runNodeScript("scripts/setup.mjs", ["--verify"], { env });
  assert.equal(verifyRes.exitCode, 0, `setup.mjs --verify failed: ${verifyRes.stderr}`);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: env });
  addCloser(() => sidecar.stop());
  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200);
  assert.equal(path.resolve(cap.json.runsDir), path.resolve(sandbox.runsDir));
  assert.equal(cap.json.claude?.available, true);
  assert.equal(cap.json.codex?.available, true);
});

test("T3-11: MCP async spawn (wait: false) + external_swarm_status polling + SSE stream", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-11-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const slowStub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sleepMs: 900,
    responseText: "ASYNC_MCP_DONE",
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());
  const sse = await sidecar.openSse("/api/events");
  addCloser(() => sse.close());
  await sse.nextEvent(4000);

  const mcp = spawnMcpClient({ env: { ...sandbox.env, CLAUDE_BIN: slowStub }, cwd: sandbox.cwd });
  addCloser(() => mcp.close());
  await mcp.initialize();

  const spawnRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "async job", cwd: sandbox.cwd, wait: false },
  });
  assert.ok(!spawnRes.error && !spawnRes.result?.isError, JSON.stringify(spawnRes));

  const doneSse = await sse.waitForEvent(
    (ev) => ev.event === "runs" && ev.data?.runs?.some((r) => r.status === "done"),
    10000,
  );
  const runId = doneSse.data.runs[0].runId;
  const stRes = await mcp.request("tools/call", {
    name: "external_swarm_status",
    arguments: { runId, tailEvents: 10 },
  });
  assert.ok(JSON.stringify(stRes.result).includes("ASYNC_MCP_DONE"));
});

test("T3-12: Concurrent parallel claude + codex delegations share store atomically without corruption", async (t) => {
  const sandbox = createIsolatedConfigEnv("t3-12-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const claudeStub = createCliStub(sandbox.binDir, "claude", { agent: "claude", sleepMs: 300, responseText: "PAR_CLAUDE" });
  const codexStub = createCliStub(sandbox.binDir, "codex", { agent: "codex", sleepMs: 300, responseText: "PAR_CODEX" });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());

  const env = { ...sandbox.env, CLAUDE_BIN: claudeStub, CODEX_BIN: codexStub };
  const [r1, r2] = await Promise.all([
    runNodeScript("scripts/delegate.mjs", ["claude", "--cwd", sandbox.cwd, "--title", "Par Claude", "--json", "--", "p1"], { env, cwd: sandbox.cwd }),
    runNodeScript("scripts/delegate.mjs", ["codex", "--cwd", sandbox.cwd, "--title", "Par Codex", "--json", "--", "p2"], { env, cwd: sandbox.cwd }),
  ]);
  assert.equal(r1.exitCode, 0, `Parallel claude failed: ${r1.stderr}`);
  assert.equal(r2.exitCode, 0, `Parallel codex failed: ${r2.stderr}`);

  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.json.summary?.total, 2);
  assert.equal(apiRes.json.summary?.done, 2);
});
