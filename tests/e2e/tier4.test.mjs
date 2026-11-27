import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { launchCdp } from "./helpers/cdp.mjs";
import {
  parseJsonStdout,
  readRunsFromStore,
  requirePluginFile,
  runNodeScript,
  seedRunFixture,
} from "./helpers/cli.mjs";
import {
  PLUGIN_ROOT,
  createCliStub,
  createIsolatedConfigEnv,
  createRealCliEnv,
} from "./helpers/env.mjs";
import { startSidecar } from "./helpers/sidecar.mjs";

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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

test("T4-01: Antigravity -> Claude -> Codex collaborative mini-task chain", { timeout: 240000 }, async (t) => {
  const realEnv = createRealCliEnv("t4-01-");
  const addCloser = withSandboxCleanup(t, realEnv);

  fs.writeFileSync(
    path.join(realEnv.cwd, "math.js"),
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8",
  );

  const sidecar = await startSidecar({ swarmDir: realEnv.swarmDir, baseEnv: realEnv.env });
  addCloser(() => sidecar.stop());

  const prompt = [
    "Use the MCP tool `external_swarm_spawn` with:",
    `- agent: "codex"`,
    `- mode: "readonly"`,
    `- cwd: ${JSON.stringify(realEnv.cwd)}`,
    `- prompt: "Inspect math.js in the current directory and identify the bug in add(a, b). Include the exact token BUG_SUBTRACTION in your answer."`,
    `- wait: true`,
    "Return Codex's finding and include the exact token BUG_SUBTRACTION.",
  ].join("\n");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--title", "T4 Claude->Codex", "--timeout", "200", "--json", "--", prompt],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 215000 },
  );
  assert.equal(res.exitCode, 0, `T4-01 failed: ${res.stderr}\n${res.stdout}`);
  const payload = parseJsonStdout(res, "T4-01");
  assert.match(payload.text, /BUG_SUBTRACTION/);

  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  const parent = apiRes.json.runs.find((r) => r.runId === payload.runId);
  const child = apiRes.json.runs.find((r) => r.parentRunId === payload.runId);
  assert.ok(parent && child, "Expected 2-level claude -> codex tree in /api/runs");
  assert.equal(child.agent, "codex");
  assert.equal(child.rootRunId, parent.runId);
});

test("T4-02: Codex -> Claude collaborative mini-task mutual invocation", { timeout: 240000 }, async (t) => {
  const realEnv = createRealCliEnv("t4-02-");
  const addCloser = withSandboxCleanup(t, realEnv);

  fs.writeFileSync(
    path.join(realEnv.cwd, "notes.txt"),
    "Project marker: MARKER_OMEGA_42\nStatus: active\n",
    "utf8",
  );

  const sidecar = await startSidecar({ swarmDir: realEnv.swarmDir, baseEnv: realEnv.env });
  addCloser(() => sidecar.stop());

  const prompt = [
    "Use the MCP tool `external_swarm_spawn` with:",
    `- agent: "claude"`,
    `- mode: "readonly"`,
    `- cwd: ${JSON.stringify(realEnv.cwd)}`,
    `- prompt: "Read notes.txt in the current directory and reply with the exact marker string found inside."`,
    `- wait: true`,
    "Return the exact marker string provided by Claude.",
  ].join("\n");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "readonly", "--effort", "low", "--title", "T4 Codex->Claude", "--timeout", "200", "--json", "--", prompt],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 215000 },
  );
  assert.equal(res.exitCode, 0, `T4-02 failed: ${res.stderr}\n${res.stdout}`);
  const payload = parseJsonStdout(res, "T4-02");
  assert.match(payload.text, /MARKER_OMEGA_42/);

  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  const parent = apiRes.json.runs.find((r) => r.runId === payload.runId);
  const child = apiRes.json.runs.find((r) => r.parentRunId === payload.runId);
  assert.ok(parent && child, "Expected 2-level codex -> claude tree in /api/runs");
  assert.equal(child.agent, "claude");
  assert.equal(child.rootRunId, parent.runId);
});

test("T4-03: Full interactive Headless Chrome panel workflow (Spawn -> Views -> Detail -> Follow-up -> Kill -> Clear)", async (t) => {
  const sandbox = createIsolatedConfigEnv("t4-03-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-t4-03",
    emitToolEvent: true,
    responseText: "WORKFLOW_OK",
  });
  const token = "t4-03-panel-token";

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    token,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: stub },
  });
  addCloser(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());

  // 1. Spawn via UI modal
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
  await cdp.fill('[data-testid="spawn-title"], #spawn-title, input[name="title"]', "T4 Workflow Run");
  await cdp.fill('[data-testid="spawn-cwd"], #spawn-cwd, input[name="cwd"]', sandbox.cwd);
  await cdp.fill('[data-testid="spawn-prompt"], #spawn-prompt, textarea[name="prompt"]', "inspect files");
  await cdp.clickByText('form button[type="submit"], [role="dialog"] button', /Launch|Start|Spawn|Run|Submit/i);

  // 2. Watch Overview, Tree, Graph live updates
  await cdp.waitForFunction(() => document.querySelector("#count-done")?.textContent === "1", 8000);
  await cdp.clickByText('[role="tab"], button', /^Tree$/i);
  await cdp.waitForFunction(`(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    const treeTab = [...document.querySelectorAll('[role="tab"], button')].find((el) => /^Tree$/i.test((el.textContent || "").trim()));
    const tabActive = Boolean(treeTab && (treeTab.getAttribute("aria-selected") === "true" || treeTab.classList.contains("active")));
    if (!tabActive) return false;
    const treePanel = [...document.querySelectorAll('#view-tree, #tree-view, [data-testid*="tree" i], [data-tab-panel="tree"], .tree-view, .tree-container, .tree-list, .tree-root, [role="tabpanel"]')]
      .find((el) => isVis(el) && !el.matches('button, [role="tab"], a') && !el.closest('[role="tablist"]'));
    if (treePanel) return (treePanel.textContent || "").includes("T4 Workflow Run");
    const runsList = document.querySelector("#runs-list");
    const overviewHidden = !runsList || !isVis(runsList);
    return overviewHidden && (document.querySelector("main")?.textContent || "").includes("T4 Workflow Run");
  })()`, 4000);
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
  await cdp.waitForFunction(`Boolean(${findGraphSvgJs})`, 4000);
  const t4GraphNodes = await cdp.evaluate(`(() => {
    const graphSvg = ${findGraphSvgJs};
    return graphSvg ? graphSvg.querySelectorAll('circle, rect, g.graph-node, [data-node-id], [data-run-id]').length : 0;
  })()`);
  assert.ok(t4GraphNodes >= 1, `Expected >= 1 node in Graph SVG, got ${t4GraphNodes}`);
  await cdp.clickByText('[role="tab"], button', /^Overview$/i);

  // 3. Open Detail & filter timeline
  await cdp.click(".run-card");
  await cdp.waitForSelector("#view-detail:not(.hidden)");
  await cdp.click('.ev-filter[data-ev-filter="tool"]');
  await cdp.click('.ev-filter[data-ev-filter="all"]');

  // 4. Send Follow-up via UI form
  await cdp.fill('[data-testid="followup-input"], #followup-prompt, #followup-input, textarea[name="followup"]', "follow up step");
  await cdp.clickByText("#view-detail button", /Send|Follow/i);
  await cdp.waitForFunction(() => {
    const back = document.querySelector("#btn-back");
    const backVis = Boolean(back && (back.checkVisibility ? back.checkVisibility() : back.getClientRects().length > 0));
    if (!backVis) return false;
    const input = document.querySelector('[data-testid="followup-input"], #followup-prompt, #followup-input, textarea[name="followup"]');
    const cleared = Boolean(input && input.value === "");
    const toast = document.querySelector("#toast:not(.hidden)");
    const badge = (document.querySelector("#detail-status-badge")?.textContent || "").trim();
    return cleared || Boolean(toast) || /^(Running|Starting)$/i.test(badge);
  }, 5000);
  await cdp.click("#btn-back");
  await cdp.waitForFunction(() => Number(document.querySelector("#count-done")?.textContent || "0") >= 2, 8000);

  // 5. Spawn slow run & click Kill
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
  await cdp.fill('[data-testid="spawn-title"], #spawn-title, input[name="title"]', "T4 Slow Kill");
  await cdp.fill('[data-testid="spawn-cwd"], #spawn-cwd, input[name="cwd"]', sandbox.cwd);
  await cdp.fill('[data-testid="spawn-prompt"], #spawn-prompt, textarea[name="prompt"]', "__STUB_SLEEP_MS__=30000");
  await cdp.clickByText('form button[type="submit"], [role="dialog"] button', /Launch|Start|Spawn|Run|Submit/i);

  await cdp.waitForFunction(() => (document.querySelector("#runs-list")?.textContent || "").includes("T4 Slow Kill"), 6000);
  await cdp.clickByText("button.card-kill, button", /^Kill$/i);
  await cdp.waitForFunction(() => document.querySelector("#count-running")?.textContent === "0", 6000);

  // 6. Click Clear Finished
  await cdp.click("#btn-clear");
  await cdp.waitForSelector("#empty-state:not(.hidden)", 5000);
  assert.equal(readRunsFromStore(sandbox.swarmDir).length, 0);
  cdp.assertNoRuntimeErrors();
});

test("T4-04: Fresh user onboarding simulation (dry-run -> yes -> verify -> delegate -> sidecar -> uninstall)", async (t) => {
  const sandbox = createIsolatedConfigEnv("t4-04-");
  const addCloser = withSandboxCleanup(t, sandbox);
  const claudeStub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "ONBOARD_OK" });
  const codexStub = createCliStub(sandbox.binDir, "codex", { agent: "codex", responseText: "ONBOARD_OK" });
  const env = {
    ...sandbox.env,
    PATH: `${sandbox.binDir}${path.delimiter}${sandbox.env.PATH || ""}`,
  };

  const dry = await runNodeScript("scripts/setup.mjs", ["--dry-run", "--yes"], { env });
  assert.equal(dry.exitCode, 0, `--dry-run failed: ${dry.stderr}`);
  assert.equal(fs.existsSync(path.join(sandbox.home, ".claude.json")), false);

  const install = await runNodeScript("scripts/setup.mjs", ["--yes"], { env });
  assert.equal(install.exitCode, 0, `--yes failed: ${install.stderr}`);

  const verify = await runNodeScript("scripts/setup.mjs", ["--verify"], { env });
  assert.equal(verify.exitCode, 0, `--verify failed: ${verify.stderr}`);

  const del = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--title", "Onboard Run", "--json", "--", "hi"],
    { env: { ...env, CLAUDE_BIN: claudeStub, CODEX_BIN: codexStub }, cwd: sandbox.cwd },
  );
  assert.equal(del.exitCode, 0, `delegate.mjs failed: ${del.stderr}`);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: env });
  addCloser(() => sidecar.stop());
  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200);
  assert.equal(cap.json.claude?.available, true);
  const runs = await sidecar.fetchJson("/api/runs");
  assert.equal(runs.json.runs.length, 1);

  const uninstall = await runNodeScript("scripts/setup.mjs", ["--uninstall", "--yes"], { env });
  assert.equal(uninstall.exitCode, 0, `--uninstall failed: ${uninstall.stderr}`);
});

test("T4-05: Security & repository hygiene audit (portability, secrets, auth, XSS)", async (t) => {
  // 1. Static repo hygiene & portability check
  const user = os.userInfo().username;
  const badPathRes = [
    new RegExp(`[A-Za-z]:\\\\${"Users"}\\\\[^\\\\\\s"'\`<>]+`, "i"),
    new RegExp(`${["", "Users", ""].join("/")}(?!<user>|user\\b|<username>)[A-Za-z0-9._-]+`, "i"),
  ];
  if (user && user.length >= 3 && !["root", "user", "admin", "runner"].includes(user.toLowerCase())) {
    badPathRes.push(new RegExp(`\\b${escapeRegExp(user)}\\b`, "i"));
  }
  const secretRes = [
    new RegExp(`\\b${["sk", "-"].join("")}[A-Za-z0-9_-]{16,}`, "g"),
    new RegExp(`\\b${["ghp", "_"].join("")}[A-Za-z0-9]{16,}`, "g"),
    new RegExp(`${["Bearer", " "].join("")}[A-Za-z0-9._-]{20,}`, "g"),
  ];

  const violations = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if ([".git", "node_modules", ".agents", "tests"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        if (entry.name.endsWith(".jsonl")) violations.push(`Run log committed: ${full}`);
        const text = fs.readFileSync(full, "utf8");
        for (const re of [...badPathRes, ...secretRes]) {
          re.lastIndex = 0;
          if (re.test(text)) violations.push(`Matched ${re} in ${path.relative(PLUGIN_ROOT, full)}`);
        }
      }
    }
  })(PLUGIN_ROOT);
  assert.deepEqual(violations, [], `Security/hygiene violations:\n${violations.join("\n")}`);
  requirePluginFile(".gitignore");

  // 2. Dynamic auth & XSS probe
  const sandbox = createIsolatedConfigEnv("t4-05-");
  const addCloser = withSandboxCleanup(t, sandbox);
  seedRunFixture(sandbox.swarmDir, {
    runId: "run-audit-xss",
    title: `<img src=x onerror="window.__auditXss=1">`,
    prompt: `<script>window.__auditXss=2</script>`,
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, token: "audit-tok", baseEnv: sandbox.env });
  addCloser(() => sidecar.stop());
  const unauth = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}", useToken: false });
  assert.equal(unauth.status, 401);

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  addCloser(() => cdp.close());
  await cdp.waitForSelector('[data-run-id="run-audit-xss"]');
  assert.equal(await cdp.evaluate("window.__auditXss"), undefined);
  cdp.assertNoRuntimeErrors();
});

test("T4-06: Local delegate-claude-codex compat wrapper & real --resume continuity", { timeout: 200000 }, async (t) => {
  const realEnv = createRealCliEnv("t4-06-");
  const addCloser = withSandboxCleanup(t, realEnv);

  const compatRoot = path.join(os.homedir(), ".gemini", "config", "skills", "delegate-claude-codex");
  const compatScript = path.join(compatRoot, "scripts", "delegate.mjs");
  const compatSkill = path.join(compatRoot, "SKILL.md");

  assert.ok(fs.existsSync(compatSkill), `Missing compat SKILL.md at ${compatSkill}`);
  const skillText = fs.readFileSync(compatSkill, "utf8");
  const winUserRe = new RegExp(`[A-Za-z]:\\\\${"Users"}\\\\`, "i");
  assert.equal(winUserRe.test(skillText), false, "Compat SKILL.md must not contain hardcoded Windows user paths");

  const r1 = await runNodeScript(
    compatScript,
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--timeout", "120", "--json", "--", "Remember token COMPAT_991. Reply OK."],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 130000 },
  );
  assert.equal(r1.exitCode, 0, `Compat step 1 failed: ${r1.stderr}`);
  const j1 = parseJsonStdout(r1, "T4-06 step 1");
  assert.ok(j1.sessionId, "Expected sessionId from compat step 1");

  const r2 = await runNodeScript(
    compatScript,
    ["claude", "--cwd", realEnv.cwd, "--resume", j1.sessionId, "--mode", "readonly", "--timeout", "120", "--json", "--", "What token did I ask you to remember?"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 130000 },
  );
  assert.equal(r2.exitCode, 0, `Compat step 2 failed: ${r2.stderr}`);
  const j2 = parseJsonStdout(r2, "T4-06 step 2");
  assert.match(j2.text, /COMPAT_991/);

  const sidecar = await startSidecar({ swarmDir: realEnv.swarmDir, baseEnv: realEnv.env });
  addCloser(() => sidecar.stop());
  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  assert.ok(apiRes.json.runs.some((r) => r.runId === j1.runId));
  assert.ok(apiRes.json.runs.some((r) => r.runId === j2.runId));
});
