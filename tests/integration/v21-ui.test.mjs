import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  askRunQuestion,
  createRun,
  readRun,
  updateRun,
} from "../../lib/store.mjs";
import { RUNTIME_DIRS, RUNTIME_FILES } from "../../lib/updater.mjs";
import { createManagedWorktree } from "../../lib/worktree.mjs";
import { findBrowserBin, launchCdp } from "../e2e/helpers/cdp.mjs";
import { killPidTree, waitForCondition } from "../e2e/helpers/cli.mjs";
import {
  REAL_LIVE_PORT,
  createCliStub,
  createIsolatedConfigEnv,
  createNodeCliShim,
} from "../e2e/helpers/env.mjs";
import { FETCH_BAD_PORTS, startSidecar } from "../e2e/helpers/sidecar.mjs";

function withCleanup(t, sandbox) {
  const closers = [];
  t.after(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      try {
        await fn();
      } catch {
        // Best-effort cleanup
      }
    }
    sandbox.cleanup();
  });
  return (fn) => {
    closers.push(fn);
  };
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test Bot",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test Bot",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  execFileSync("git", ["init", "-q"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  return repoDir;
}

function seedRunMetaAndEvents(runsDir, overrides = {}, events = []) {
  const now = Date.now();
  const runId = overrides.runId || `v21_${Math.random().toString(16).slice(2, 10)}`;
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
    title: `Run ${runId}`,
    prompt: "Test prompt",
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
    usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 40, reasoningTokens: 0 },
    costUsd: 0.001,
    lastEvent: "Completed",
    finalTextPreview: "Completed",
    stderrTail: "",
    worktree: null,
    changedFiles: [],
    pendingQuestion: null,
    needsInput: false,
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  const lines = events.map((ev, idx) =>
    JSON.stringify({ ts: now - 4000 + idx * 100, kind: "text", label: "MSG", text: "", ...ev }),
  );
  fs.writeFileSync(path.join(dir, "events.jsonl"), lines.length ? `${lines.join("\n")}\n` : "", "utf8");
  return meta;
}

test("v2.1 Sidecar API: capabilities models, spawn worktree validation, answer, export, worktree cleanup, and runsSignature", async (t) => {
  const sb = createIsolatedConfigEnv("ext-swarm-v21-api-");
  const onCleanup = withCleanup(t, sb);

  // Seed local Claude & Codex model configs inside isolated sandbox home
  fs.mkdirSync(sb.claudeConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(sb.claudeConfigDir, "settings.json"),
    JSON.stringify({ model: "claude-opus-local-v21" }),
    "utf8",
  );
  sb.seedHostConfigs({
    codexToml: 'model = "gpt-5-codex-local-v21"\nreview_model = "gpt-5-review-v21"\n',
  });

  const repoDir = initTempGitRepo(path.join(sb.root, "git-repo"));
  const claudeBin = createCliStub(sb.binDir, "claude", {
    agent: "claude",
    responseText: "V21_WORKTREE_OK",
  });

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: { CLAUDE_BIN: claudeBin },
  });
  onCleanup(() => sidecar.stop());

  // 1. Auth enforcement on new POST endpoints
  for (const ep of [
    "/api/runs/run_0001/answer",
    "/api/runs/run_0001/steer",
    "/api/runs/run_0001/worktree/cleanup",
  ]) {
    const unauth = await sidecar.fetchJson(ep, { method: "POST", body: "{}", useToken: false });
    assert.equal(unauth.status, 401, `Expected 401 without token on ${ep}`);
  }

  // 2. GET /api/capabilities includes discovered local models and uiVersion
  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200);
  assert.equal(cap.json?.version, "2.6.0", "capabilities.version must match unified v2.6.0 release");
  assert.deepEqual(cap.json?.serviceTiers, ["fast", "priority", "flex", "default"]);
  assert.equal(typeof cap.json?.uiVersion, "string", "capabilities.uiVersion must be a string");
  assert.ok(cap.json.uiVersion.length > 0, "capabilities.uiVersion must be non-empty");
  const runsSnap = await sidecar.fetchJson("/api/runs");
  assert.equal(runsSnap.status, 200);
  assert.equal(runsSnap.json?.uiVersion, cap.json.uiVersion, "/api/runs must include matching uiVersion");
  assert.ok(cap.json?.models && typeof cap.json.models === "object", "capabilities.models must exist");
  assert.ok(Array.isArray(cap.json.models.claude), "models.claude must be an array");
  assert.ok(Array.isArray(cap.json.models.codex), "models.codex must be an array");
  assert.ok(
    cap.json.models.claude.includes("claude-opus-local-v21"),
    `Expected discovered claude model in ${JSON.stringify(cap.json.models.claude)}`,
  );
  assert.ok(
    cap.json.models.codex.includes("gpt-5-codex-local-v21"),
    `Expected discovered codex model in ${JSON.stringify(cap.json.models.codex)}`,
  );

  // 2b. GET & POST /api/settings exposes & validates Claude 1M, Codex 666K, Full Access & Official Plugin defaults
  const initSettings = await sidecar.fetchJson("/api/settings");
  assert.equal(initSettings.status, 200);
  assert.equal(initSettings.json?.settings?.claudeContextWindow, "1m");
  assert.equal(initSettings.json?.settings?.codexContextWindow, 666000);
  assert.equal(initSettings.json?.settings?.codexAutoCompactTokens, 580000);
  assert.equal(initSettings.json?.settings?.defaultFullAccess, true);
  assert.equal(initSettings.json?.settings?.claudeChromeEnabled, true);
  assert.equal(initSettings.json?.settings?.enableOfficialPlugins, true);
  assert.equal(initSettings.json?.settings?.autoArchiveSessions, true);

  const badSettings = await sidecar.fetchJson("/api/settings", {
    method: "POST",
    body: JSON.stringify({ defaultFullAccess: "nope" }),
  });
  assert.equal(badSettings.status, 400);

  const badArchiveSettings = await sidecar.fetchJson("/api/settings", {
    method: "POST",
    body: JSON.stringify({ autoArchiveSessions: "nope" }),
  });
  assert.equal(badArchiveSettings.status, 400);

  const updatedSettings = await sidecar.fetchJson("/api/settings", {
    method: "POST",
    body: JSON.stringify({
      codexContextWindow: "700k",
      claudeContextWindow: "1m",
      autoArchiveSessions: false,
    }),
  });
  assert.equal(updatedSettings.status, 200);
  assert.equal(updatedSettings.json?.settings?.codexContextWindow, 700000);
  assert.equal(updatedSettings.json?.settings?.autoArchiveSessions, false);

  await sidecar.fetchJson("/api/settings", {
    method: "POST",
    body: JSON.stringify({ reset: true }),
  });
  const resetSettings = await sidecar.fetchJson("/api/settings");
  assert.equal(resetSettings.json?.settings?.autoArchiveSessions, true);

  // 3. POST /api/runs/spawn validates worktree must be boolean & serviceTier must be string
  const badWt = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "hi", cwd: repoDir, worktree: "yes" }),
  });
  assert.equal(badWt.status, 400);
  assert.match(badWt.json?.error || "", /worktree/i);

  const badTier = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "codex", prompt: "hi", cwd: repoDir, serviceTier: 123 }),
  });
  assert.equal(badTier.status, 400);
  assert.match(badTier.json?.error || "", /serviceTier/i);

  // 4. Spawn real run with worktree: true -> completes -> cleanup via POST /api/runs/:id/worktree/cleanup
  const spawned = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({
      agent: "claude",
      prompt: "worktree spawn check",
      cwd: repoDir,
      title: "Worktree Spawned Run",
      worktree: true,
    }),
  });
  assert.equal(spawned.status, 201, `Spawn with worktree failed: ${spawned.text}`);
  const wtRunId = spawned.json.run.runId;

  const doneWt = await waitForCondition(
    async () => {
      const r = await sidecar.fetchJson(`/api/runs/${wtRunId}`);
      return r.json?.run?.status === "done" ? r.json.run : null;
    },
    { timeoutMs: 10000, label: "worktree spawned run completion" },
  );
  assert.ok(doneWt.worktree?.managed, "Expected managed worktree metadata on run");
  assert.equal(doneWt.worktree.cleaned, false);
  assert.equal(doneWt.contextWindow, "1M", "Default Claude spawn should record 1M contextWindow");
  assert.equal(doneWt.mode, "readonly+full", "Default spawn should enable full access");
  assert.ok(fs.existsSync(doneWt.worktree.path), "Expected worktree directory to exist before cleanup");

  const sigBeforeClean = (await sidecar.fetchJson("/api/runs")).json.sig;

  // Cleanup nonexistent run -> 404
  const cleanMissing = await sidecar.fetchJson("/api/runs/missing_wt_run/worktree/cleanup", {
    method: "POST",
    body: "{}",
  });
  assert.equal(cleanMissing.status, 404);

  // Cleanup invalid force type -> 400
  const cleanBadForce = await sidecar.fetchJson(`/api/runs/${wtRunId}/worktree/cleanup`, {
    method: "POST",
    body: JSON.stringify({ force: "nope" }),
  });
  assert.equal(cleanBadForce.status, 400);

  // Cleanup managed worktree -> 200
  const cleanOk = await sidecar.fetchJson(`/api/runs/${wtRunId}/worktree/cleanup`, {
    method: "POST",
    body: JSON.stringify({ force: false }),
  });
  assert.equal(cleanOk.status, 200, `Worktree cleanup failed: ${cleanOk.text}`);
  assert.equal(cleanOk.json.ok, true);
  assert.equal(cleanOk.json.run?.worktree?.cleaned, true);
  assert.equal(fs.existsSync(doneWt.worktree.path), false, "Managed worktree path should be removed");
  assert.notEqual(cleanOk.json.sig, sigBeforeClean, "runsSignature must change after worktree cleanup");

  // 5. POST /api/runs/:id/answer + runsSignature detection
  const askRun = createRun({
    agent: "claude",
    cwd: repoDir,
    title: "Needs Input API Run",
    prompt: "Ask question test",
    runsDir: sb.runsDir,
  });
  updateRun(askRun.runId, { status: "running", pid: process.pid }, { runsDir: sb.runsDir });

  // Non-worktree run cleanup -> 409 (active first, then non-managed)
  const cleanActive = await sidecar.fetchJson(`/api/runs/${askRun.runId}/worktree/cleanup`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(cleanActive.status, 409);

  const sigBeforeAsk = (await sidecar.fetchJson("/api/runs")).json.sig;

  // Answer when no pending question -> 409
  const ansNoQ = await sidecar.fetchJson(`/api/runs/${askRun.runId}/answer`, {
    method: "POST",
    body: JSON.stringify({ answer: "Premature" }),
  });
  assert.equal(ansNoQ.status, 409);

  // Ask question via store API
  const asked = askRunQuestion(
    askRun.runId,
    { prompt: "Choose deployment target?", choices: ["staging", "prod"] },
    { runsDir: sb.runsDir },
  );
  assert.equal(asked.ok, true);

  // Conditional poll with previous sig MUST detect needsInput transition immediately
  const afterAskPoll = await sidecar.fetchJson(`/api/runs?sig=${encodeURIComponent(sigBeforeAsk)}`);
  assert.equal(afterAskPoll.status, 200);
  assert.notEqual(afterAskPoll.json.unchanged, true, "runsSignature must detect needsInput change");
  assert.equal(afterAskPoll.json.summary?.needsInput, 1);
  const polledAskRun = afterAskPoll.json.runs.find((r) => r.runId === askRun.runId);
  assert.equal(polledAskRun?.needsInput, true);

  // Validation errors on /answer -> 400 & 404
  assert.equal(
    (await sidecar.fetchJson(`/api/runs/${askRun.runId}/answer`, { method: "POST", body: JSON.stringify({ answer: "   " }) })).status,
    400,
  );
  assert.equal(
    (await sidecar.fetchJson("/api/runs/missing_ans_run/answer", { method: "POST", body: JSON.stringify({ answer: "hi" }) })).status,
    404,
  );

  // Valid answer -> 200
  const ansOk = await sidecar.fetchJson(`/api/runs/${askRun.runId}/answer`, {
    method: "POST",
    body: JSON.stringify({ answer: "staging", questionId: asked.question.id }),
  });
  assert.equal(ansOk.status, 200, `Answer failed: ${ansOk.text}`);
  assert.equal(ansOk.json.ok, true);
  assert.equal(ansOk.json.run?.needsInput, false);
  assert.equal(ansOk.json.run?.pendingQuestion?.answer, "staging");
  assert.equal(ansOk.json.summary?.needsInput, 0);

  // Re-answering already answered question -> 409
  const ansAgain = await sidecar.fetchJson(`/api/runs/${askRun.runId}/answer`, {
    method: "POST",
    body: JSON.stringify({ answer: "prod" }),
  });
  assert.equal(ansAgain.status, 409);

  // 5b. POST /api/runs/:id/steer validation, 404, 409 on finished run, and 200 on active run
  assert.equal(
    (await sidecar.fetchJson(`/api/runs/${askRun.runId}/steer`, { method: "POST", body: JSON.stringify({ message: "   " }) })).status,
    400,
  );
  assert.equal(
    (await sidecar.fetchJson(`/api/runs/${askRun.runId}/steer`, { method: "POST", body: JSON.stringify({ message: "hi", mode: "bad" }) })).status,
    400,
  );
  assert.equal(
    (await sidecar.fetchJson("/api/runs/missing_steer_run/steer", { method: "POST", body: JSON.stringify({ message: "hi" }) })).status,
    404,
  );
  assert.equal(
    (await sidecar.fetchJson(`/api/runs/${wtRunId}/steer`, { method: "POST", body: JSON.stringify({ message: "too late" }) })).status,
    409,
  );
  const sigBeforeSteer = (await sidecar.fetchJson("/api/runs")).json.sig;
  const steerOk = await sidecar.fetchJson(`/api/runs/${askRun.runId}/steer`, {
    method: "POST",
    body: JSON.stringify({ message: "Also verify edge case C", mode: "steer" }),
  });
  assert.equal(steerOk.status, 200, `Steer failed: ${steerOk.text}`);
  assert.equal(steerOk.json.ok, true);
  assert.equal(steerOk.json.steer?.message, "Also verify edge case C");
  assert.notEqual(steerOk.json.sig, sigBeforeSteer, "runsSignature must detect live steer");

  // 6. GET /api/runs/:id/export (JSON & ?format=raw & 404 & 400)
  assert.equal((await sidecar.fetchJson("/api/runs/ab/export")).status, 400);
  assert.equal((await sidecar.fetchJson("/api/runs/missing_export_run/export")).status, 404);

  const expJson = await sidecar.fetchJson(`/api/runs/${wtRunId}/export`);
  assert.equal(expJson.status, 200);
  assert.equal(expJson.json.ok, true);
  assert.equal(expJson.json.runId, wtRunId);
  assert.equal(typeof expJson.json.markdown, "string");
  assert.match(expJson.json.markdown, /Worktree Spawned Run/);

  const expRawRes = await sidecar.fetch(`/api/runs/${wtRunId}/export?format=raw`);
  assert.equal(expRawRes.status, 200);
  assert.match(expRawRes.headers.get("content-type") || "", /text\/markdown/i);
  const expRawText = await expRawRes.text();
  const stripExportedAt = (md) => md.replace(/^- \*\*Exported At\*\*: .*$/m, "- **Exported At**: <ts>");
  assert.equal(stripExportedAt(expRawText), stripExportedAt(expJson.json.markdown));
});

test("v2.1 Sidecar API regressions (P0/P1): strict clear & followup validation, shared worktree 409 guard, and foreign Origin 403", async (t) => {
  const sb = createIsolatedConfigEnv("ext-swarm-v21-p0p1-api-");
  const onCleanup = withCleanup(t, sb);

  const repoDir = initTempGitRepo(path.join(sb.root, "git-repo"));
  const claudeBin = createCliStub(sb.binDir, "claude", {
    agent: "claude",
    responseText: "V21_P0P1_OK",
  });

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: { CLAUDE_BIN: claudeBin },
  });
  onCleanup(() => sidecar.stop());

  // Seed finished run with sessionId for clear & followup validation
  const doneRun = seedRunMetaAndEvents(sb.runsDir, {
    runId: "p0p1_done_run",
    status: "done",
    cwd: repoDir,
    sessionId: "sess-p0p1-done",
  });

  // 1. POST /api/runs/clear rejects invalid keepLatest: -1 and runIds: "bad" with HTTP 400 (and preserves runs)
  const badKeepLatest = await sidecar.fetchJson("/api/runs/clear", {
    method: "POST",
    body: JSON.stringify({ keepLatest: -1 }),
  });
  assert.equal(badKeepLatest.status, 400, `Expected 400 for keepLatest: -1, got ${badKeepLatest.status}: ${badKeepLatest.text}`);

  const badRunIds = await sidecar.fetchJson("/api/runs/clear", {
    method: "POST",
    body: JSON.stringify({ runIds: "bad" }),
  });
  assert.equal(badRunIds.status, 400, `Expected 400 for runIds: "bad", got ${badRunIds.status}: ${badRunIds.text}`);
  assert.ok(readRun(doneRun.runId, { reconcileStale: false, runsDir: sb.runsDir }), "Rejected clear must not delete runs");

  // 2. POST /api/runs/:id/followup rejects dangerFullAccess: "false" with HTTP 400
  const badFollowup = await sidecar.fetchJson(`/api/runs/${doneRun.runId}/followup`, {
    method: "POST",
    body: JSON.stringify({ prompt: "continue safely", dangerFullAccess: "false" }),
  });
  assert.equal(badFollowup.status, 400, `Expected 400 for dangerFullAccess: "false", got ${badFollowup.status}: ${badFollowup.text}`);
  assert.match(badFollowup.json?.error || "", /dangerFullAccess/i);

  // 3. POST /api/runs/:oldRunId/worktree/cleanup returns HTTP 409 even with force: true when an active follow-up shares that managed worktree
  const sharedOldId = "p0p1_wt_old";
  const sharedFollowId = "p0p1_wt_follow";
  const wtCreated = createManagedWorktree({
    repoDir,
    runId: sharedOldId,
    swarmRoot: sb.swarmDir,
  });
  assert.equal(wtCreated.ok, true, `Failed creating temp managed worktree: ${wtCreated.error}`);
  const sharedWorktree = {
    path: wtCreated.worktreePath,
    branch: wtCreated.branch,
    baseBranch: wtCreated.baseBranch,
    repoRoot: wtCreated.repoRoot,
    managed: true,
    cleaned: false,
  };
  seedRunMetaAndEvents(sb.runsDir, {
    runId: sharedOldId,
    status: "done",
    cwd: wtCreated.worktreePath,
    worktree: sharedWorktree,
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: sharedFollowId,
    parentRunId: sharedOldId,
    rootRunId: sharedOldId,
    depth: 1,
    status: "running",
    pid: process.pid,
    finishedAt: null,
    cwd: wtCreated.worktreePath,
    worktree: sharedWorktree,
  });

  const cleanConflict = await sidecar.fetchJson(`/api/runs/${sharedOldId}/worktree/cleanup`, {
    method: "POST",
    body: JSON.stringify({ force: true }),
  });
  assert.equal(
    cleanConflict.status,
    409,
    `Expected 409 when active follow-up shares worktree even with force: true, got ${cleanConflict.status}: ${cleanConflict.text}`,
  );
  assert.ok(
    String(cleanConflict.json?.error || "").includes(sharedFollowId),
    `Expected 409 error to identify active holder ${sharedFollowId}: ${cleanConflict.text}`,
  );
  assert.equal(fs.existsSync(wtCreated.worktreePath), true, "Shared worktree must stay intact while follow-up is active");

  // Once active follow-up completes, cleanup succeeds and marks both runs cleaned
  updateRun(sharedFollowId, { status: "done", finishedAt: Date.now() }, { runsDir: sb.runsDir });
  const cleanAfterDone = await sidecar.fetchJson(`/api/runs/${sharedOldId}/worktree/cleanup`, {
    method: "POST",
    body: JSON.stringify({ force: false }),
  });
  assert.equal(cleanAfterDone.status, 200, `Cleanup should succeed after follow-up finishes: ${cleanAfterDone.text}`);
  assert.equal(fs.existsSync(wtCreated.worktreePath), false);
  assert.equal(readRun(sharedFollowId, { reconcileStale: false, runsDir: sb.runsDir })?.worktree?.cleaned, true);

  // 4. POST /api/runs/spawn with foreign Origin returns HTTP 403
  const foreignOrigin = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    headers: { Origin: "https://evil.example" },
    body: JSON.stringify({ agent: "claude", prompt: "hi", cwd: repoDir }),
  });
  assert.equal(
    foreignOrigin.status,
    403,
    `Expected 403 for foreign Origin on POST /api/runs/spawn, got ${foreignOrigin.status}: ${foreignOrigin.text}`,
  );
});

test("v2.1 CDP UI: Needs Input box, Compact/Detailed toggle, Changed Files, Export MD, Model datalist, Worktree cleanup, and 320px/360px zero overflow", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createIsolatedConfigEnv("ext-swarm-v21-cdp-");
  const onCleanup = withCleanup(t, sb);

  // Seed local models for datalist test
  fs.mkdirSync(sb.claudeConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(sb.claudeConfigDir, "settings.json"),
    JSON.stringify({ model: "claude-datalist-model-1" }),
    "utf8",
  );
  sb.seedHostConfigs({
    codexToml: 'model = "codex-datalist-model-1"\n',
  });

  // Create real temp git repo + managed worktree for live UI cleanup test
  const repoDir = initTempGitRepo(path.join(sb.root, "ui-git-repo"));
  const wtRunId = "v21_detail_run";
  const wtCreated = createManagedWorktree({
    repoDir,
    runId: wtRunId,
    swarmRoot: sb.swarmDir,
  });
  assert.equal(wtCreated.ok, true, `Failed creating temp managed worktree: ${wtCreated.error}`);

  // Seed active run needing user input (with XSS test payload in prompt & choices)
  const askRun = createRun({
    agent: "claude",
    cwd: repoDir,
    title: "UI Needs Input Run",
    prompt: "Wait for answer",
    contextWindow: "1M",
    steerChannel: { supported: true, protocol: "claude-stream-json" },
    runsDir: sb.runsDir,
  });
  updateRun(askRun.runId, { status: "running", pid: process.pid }, { runsDir: sb.runsDir });
  const asked = askRunQuestion(
    askRun.runId,
    {
      prompt: `Select strategy for <img src=x onerror="window.__xss_v21=1"> rollout?`,
      choices: [
        "Proceed with canary rollout",
        `<script>window.__xss_v21=2</script> Manual review`,
      ],
    },
    { runsDir: sb.runsDir },
  );
  assert.equal(asked.ok, true);

  // Seed completed run with worktree, changedFiles (including long unbroken path + XSS payload), and rich timeline events
  const longChangedPath = `packages/subagent/${"segment_".repeat(14)}handler.mjs`;
  seedRunMetaAndEvents(
    sb.runsDir,
    {
      runId: wtRunId,
      agent: "codex",
      caller: "antigravity",
      title: "UI Rich Detail Run",
      status: "done",
      contextWindow: "666K",
      cwd: wtCreated.worktreePath,
      worktree: {
        path: wtCreated.worktreePath,
        branch: wtCreated.branch,
        baseBranch: wtCreated.baseBranch,
        repoRoot: wtCreated.repoRoot,
        managed: true,
        cleaned: false,
      },
      changedFiles: [
        { status: "M", path: "src/index.mjs" },
        { status: "A", path: longChangedPath },
        { status: "??", path: `<img src=x onerror="window.__xss_v21=3">.txt` },
      ],
    },
    [
      { kind: "system", label: "START", text: "Started codex subprocess" },
      { kind: "think", label: "THINK", text: "Internal hidden reasoning chatter" },
      {
        kind: "tool",
        label: "CMD▶",
        text: `$ "C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command 'Get-Location; ls site -Recurse'`,
      },
      {
        kind: "tool",
        label: "CMD✓",
        text: `$ "C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command 'Get-Location; ls site -Recurse' [exit=0]\nline-out-1\nline-out-2\n<img src=x onerror="window.__xss_v21=4">`,
      },
      {
        kind: "warn",
        label: "CMD✓",
        text: `$ /bin/bash -lc 'npm test -- --grep failing' [exit=1]\nAssertionError: expected 1 to equal 2`,
      },
      { kind: "tool", label: "TOOL", text: "Read src/index.mjs\nline1\nline2" },
      { kind: "note", label: "NOTE", text: "Milestone note kept in compact mode" },
      { kind: "question", label: "ASK", text: "Compact question event" },
      { kind: "warn", label: "WARN", text: "Compact warning event" },
      { kind: "child_spawn", label: "SPAWN", text: "Spawned helper child", childRunId: askRun.runId, childAgent: "claude" },
      { kind: "text", label: "MSG", text: "Final assistant summary visible in compact mode" },
      { kind: "final", label: "DONE", text: "Run finished cleanly" },
    ],
  );

  const claudeBin = createCliStub(sb.binDir, "claude", { agent: "claude", responseText: "V21_CLAUDE_OK" });
  const codexBin = createCliStub(sb.binDir, "codex", { agent: "codex", responseText: "V21_CODEX_OK" });

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: { CLAUDE_BIN: claudeBin, CODEX_BIN: codexBin },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 1000, height: 820 });
  onCleanup(() => cdp.close());

  // 1. Spawn Modal: Model datalist dynamically updates per agent + source labels + Git Worktree checkbox
  await cdp.waitForSelector("#runs-list .run-card");
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");

  const claudeDatalist = await cdp.evaluate(`({
    listAttr: document.querySelector('#spawn-model')?.getAttribute('list'),
    options: [...document.querySelectorAll('#spawn-model-list option')].map((o) => o.value),
    optionMeta: [...document.querySelectorAll('#spawn-model-list option')].map((o) => ({
      value: o.value,
      label: o.getAttribute('label') || o.textContent.trim(),
      source: o.dataset.source || '',
    })),
    hasWorktreeCheckbox: Boolean(document.querySelector('#spawn-worktree')),
    worktreeCheckedInitially: Boolean(document.querySelector('#spawn-worktree')?.checked),
    fullAccessCheckedInitially: Boolean(document.querySelector('#spawn-full-access')?.checked),
    officialPluginsCheckedInitially: Boolean(document.querySelector('#spawn-official-plugins')?.checked),
    contextPlaceholder: document.querySelector('#spawn-context')?.getAttribute('placeholder'),
  })`);
  assert.equal(claudeDatalist.listAttr, "spawn-model-list");
  assert.ok(
    claudeDatalist.options.includes("claude-datalist-model-1"),
    `Expected claude model in datalist: ${JSON.stringify(claudeDatalist.options)}`,
  );
  const configuredClaudeOpt = claudeDatalist.optionMeta.find((o) => o.value === "claude-datalist-model-1");
  assert.equal(configuredClaudeOpt?.source, "configured", "Configured model must be tagged source=configured");
  assert.match(configuredClaudeOpt?.label || "", /\(configured\)/i);
  const suggestedClaudeOpt = claudeDatalist.optionMeta.find((o) => o.source === "suggested");
  assert.ok(suggestedClaudeOpt, "Fallback models must be tagged source=suggested");
  assert.match(suggestedClaudeOpt.label, /\(suggested\)/i);
  assert.equal(claudeDatalist.hasWorktreeCheckbox, true);
  assert.equal(claudeDatalist.worktreeCheckedInitially, false);
  assert.equal(claudeDatalist.fullAccessCheckedInitially, true, "Full Access should default checked in Spawn Modal");
  assert.equal(claudeDatalist.officialPluginsCheckedInitially, true, "Official Plugins should default checked in Spawn Modal");
  assert.equal(claudeDatalist.contextPlaceholder, "Default (1M)");

  // Switch agent to codex -> datalist & context placeholder update
  await cdp.evaluate(`(() => {
    const sel = document.querySelector('#spawn-agent');
    sel.value = 'codex';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const codexModalState = await cdp.evaluate(`({
    options: [...document.querySelectorAll('#spawn-model-list option')].map((o) => o.value),
    contextPlaceholder: document.querySelector('#spawn-context')?.getAttribute('placeholder'),
  })`);
  assert.ok(
    codexModalState.options.includes("codex-datalist-model-1"),
    `Expected codex model in datalist after switching agent: ${JSON.stringify(codexModalState.options)}`,
  );
  assert.equal(codexModalState.contextPlaceholder, "Default (666K)");

  // Check overflow on Spawn Modal at 320px later; close modal now
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // 2. Overview & Tree cards show Needs Input badge, and Running filter does not duplicate active rows
  const overviewBadges = await cdp.evaluate(`({
    needsInput: Boolean(document.querySelector('#runs-list .run-card[data-run-id="${askRun.runId}"] [data-testid="badge-needs-input"]')),
    claudeCtx: document.querySelector('#runs-list .run-card[data-run-id="${askRun.runId}"] .badge-context')?.textContent?.trim(),
    codexCtx: document.querySelector('#runs-list .run-card[data-run-id="${wtRunId}"] .badge-context')?.textContent?.trim(),
  })`);
  assert.equal(overviewBadges.needsInput, true, "Overview card must display Needs Input badge");
  assert.equal(overviewBadges.claudeCtx, "1M ctx", "Claude run card must display 1M ctx badge");
  assert.equal(overviewBadges.codexCtx, "666K ctx", "Codex run card must display 666K ctx badge");

  const allViewOverview = await cdp.evaluate(`({
    activeVisible: !document.querySelector('#overview-active').classList.contains('hidden'),
    listHeadingVisible: !document.querySelector('#runs-list-heading').classList.contains('hidden'),
    listHeadingText: document.querySelector('#runs-list-heading').textContent.trim(),
  })`);
  assert.equal(allViewOverview.activeVisible, true, "All view with mixed runs should show Active Workstreams");
  assert.equal(allViewOverview.listHeadingVisible, true, "All view should label All Runs below Active Workstreams");
  assert.match(allViewOverview.listHeadingText, /^All Runs \(\d+\)$/);

  await cdp.click('.stat-pill[data-filter="running"]');
  const runningFilterOverview = await cdp.evaluate(`({
    activeHidden: document.querySelector('#overview-active').classList.contains('hidden'),
    activeRowCount: document.querySelectorAll('#overview-active .active-row').length,
    listHeadingHidden: document.querySelector('#runs-list-heading').classList.contains('hidden'),
    runCardCount: document.querySelectorAll('#runs-list .run-card').length,
  })`);
  assert.equal(runningFilterOverview.activeHidden, true, "Running filter must hide duplicate Active Workstreams strip");
  assert.equal(runningFilterOverview.activeRowCount, 0);
  assert.equal(runningFilterOverview.listHeadingHidden, true);
  assert.equal(runningFilterOverview.runCardCount, 1, "Running filter must show exact running count without duplication");
  await cdp.click('.stat-pill[data-filter="all"]');

  await cdp.click("#tabbtn-tree");
  await cdp.waitForSelector(`#tree-list .tree-card[data-run-id="${askRun.runId}"] [data-testid="badge-needs-input"]`);

  // 3. Responsive 320x640 & 360x720 overflow check across Dark & Light themes BEFORE answering (so Needs Input card is tested too!)
  async function assertNoOverflow(label) {
    const m = await cdp.evaluate(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
    assert.ok(m.sw <= m.cw, `Horizontal overflow in ${label}: scrollWidth=${m.sw} > clientWidth=${m.cw}`);
  }

  // Open detail view for askRun first to inspect Needs Input card at narrow widths
  await cdp.click(`#tree-list .tree-card[data-run-id="${askRun.runId}"]`);
  await cdp.waitForSelector("#detail-question-card");

  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#14161a"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      await assertNoOverflow(`${vw}x${vh}/${theme}/detail-needs-input`);
    }
  }

  // Restore desktop width and submit answer via Choice Chip + Send Answer button
  await cdp.resize(1000, 820);
  await cdp.click('#question-choices .choice-chip[data-choice-idx="0"]');
  const filledVal = await cdp.evaluate(`document.querySelector('#question-answer-input').value`);
  assert.equal(filledVal, "Proceed with canary rollout");
  await cdp.click("#btn-answer-question");
  await cdp.waitForFunction(() => document.querySelector("#detail-question-card").classList.contains("hidden"));

  const answeredRun = readRun(askRun.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.equal(answeredRun?.needsInput, false);
  assert.equal(answeredRun?.pendingQuestion?.answer, "Proceed with canary rollout");

  // 3b. Active run detail composer switches into Live Steer mode and submits a real steer event
  const steerComposer = await cdp.evaluate(`({
    mode: document.querySelector('#followup-form')?.getAttribute('data-composer-mode'),
    isSteerClass: document.querySelector('#followup-form')?.classList.contains('is-steer-mode'),
    label: document.querySelector('#followup-label')?.textContent?.trim(),
    btnText: document.querySelector('#btn-followup-send')?.textContent?.trim(),
    inputDisabled: Boolean(document.querySelector('#followup-prompt')?.disabled),
    hint: document.querySelector('#followup-hint')?.textContent?.trim(),
    interruptVisible: !document.querySelector('#steer-interrupt-wrap')?.classList.contains('hidden'),
  })`);
  assert.equal(steerComposer.mode, "steer");
  assert.equal(steerComposer.isSteerClass, true);
  assert.equal(steerComposer.label, "Live Steer");
  assert.equal(steerComposer.btnText, "Send Steer");
  assert.equal(steerComposer.inputDisabled, false);
  assert.match(steerComposer.hint || "", /Claude live stream/i);
  assert.equal(steerComposer.interruptVisible, true);

  await cdp.evaluate(`(() => {
    const ta = document.querySelector('#followup-prompt');
    ta.value = 'Focus on auth edge case <img src=x onerror="window.__xss_v21=5">';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btn-followup-send').click();
  })()`);
  await cdp.waitForFunction(() =>
    document.querySelector("#timeline")?.textContent?.includes("Focus on auth edge case"),
  );
  const steeredRun = readRun(askRun.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.equal(steeredRun?.steerQueue?.length, 1);
  assert.match(steeredRun.steerQueue[0].message, /Focus on auth edge case/);

  // 4. Open rich detail run -> Compact/Detailed toggle, Changed Files, Export MD, Clean Worktree, and narrow overflow
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");
  await cdp.click("#tabbtn-overview");
  await cdp.click(`#runs-list .run-card[data-run-id="${wtRunId}"]`);
  await cdp.waitForSelector("#view-detail");
  await cdp.waitForSelector("#detail-changed-files");
  await cdp.waitForFunction(() => document.querySelector("#timeline").textContent.includes("Read src/index.mjs"));

  // Default density is Detailed -> shows collapsed think and tool rows
  const detailedCheck = await cdp.evaluate(`({
    detailedOn: document.querySelector('#detail-density-toggle [data-density="detailed"]').classList.contains('on'),
    timelineText: document.querySelector('#timeline').textContent,
    collapsibleRows: [...document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key]')].map((row) => ({
      badge: row.querySelector('.ev-badge')?.textContent?.trim(),
      preview: row.querySelector('.ev-cmd-preview')?.textContent?.trim(),
      expanded: row.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      detailHidden: Boolean(row.querySelector('.ev-cmd-detail')?.hidden),
      exitPill: row.querySelector('.ev-cmd-pill.ok, .ev-cmd-pill.err')?.textContent?.trim() || '',
      linesPill: row.querySelector('.ev-cmd-pill.lines')?.textContent?.trim() || '',
    })),
    chatterRows: [...document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-chatter-key]')].map((row) => ({
      badge: row.querySelector('.ev-badge')?.textContent?.trim(),
      preview: row.querySelector('.ev-cmd-preview')?.textContent?.trim(),
      expanded: row.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      detailHidden: Boolean(row.querySelector('.ev-cmd-detail')?.hidden),
    })),
    toggleAllLabel: document.querySelector('#btn-toggle-all-events')?.textContent?.trim(),
    toggleAllVisible: !document.querySelector('#btn-toggle-all-events')?.classList.contains('hidden'),
  })`);
  assert.equal(detailedCheck.detailedOn, true);
  assert.match(detailedCheck.timelineText, /Internal hidden reasoning chatter/);
  assert.match(detailedCheck.timelineText, /Read src\/index\.mjs/);
  assert.equal(detailedCheck.collapsibleRows.length, 4, "Expected 4 collapsible command/tool rows");
  assert.equal(detailedCheck.chatterRows.length, 1, "Expected 1 default-collapsed THINK row");
  assert.equal(detailedCheck.chatterRows[0].badge, "THINK");
  assert.equal(detailedCheck.chatterRows[0].expanded, "false", "THINK row must default collapsed");
  assert.equal(detailedCheck.chatterRows[0].detailHidden, true, "THINK detail body must be hidden by default");
  assert.equal(detailedCheck.toggleAllVisible, true, "Expand all button must be visible");
  assert.equal(detailedCheck.toggleAllLabel, "Expand all");

  // All command & tool rows MUST start collapsed by default with unwrapped clean previews
  for (const row of detailedCheck.collapsibleRows) {
    assert.equal(row.expanded, "false", `Expected ${row.badge} to default collapsed`);
    assert.equal(row.detailHidden, true, `Expected ${row.badge} detail body hidden by default`);
  }
  assert.equal(detailedCheck.collapsibleRows[0].badge, "CMD▶");
  assert.equal(detailedCheck.collapsibleRows[0].preview, "$ Get-Location; ls site -Recurse");
  assert.equal(detailedCheck.collapsibleRows[1].badge, "CMD✓");
  assert.equal(detailedCheck.collapsibleRows[1].preview, "$ Get-Location; ls site -Recurse");
  assert.equal(detailedCheck.collapsibleRows[1].exitPill, "exit 0");
  assert.equal(detailedCheck.collapsibleRows[1].linesPill, "3 ln");
  assert.equal(detailedCheck.collapsibleRows[2].badge, "CMD✕");
  assert.equal(detailedCheck.collapsibleRows[2].preview, "$ npm test -- --grep failing");
  assert.equal(detailedCheck.collapsibleRows[2].exitPill, "exit 1");
  assert.equal(detailedCheck.collapsibleRows[3].badge, "TOOL");
  assert.equal(detailedCheck.collapsibleRows[3].preview, "Read src/index.mjs");

  // Click CMD✓ header -> expands cleanly and exposes full raw command & output
  await cdp.evaluate(`document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key] .ev-cmd-toggle')[1].click()`);
  const expandedCmdState = await cdp.evaluate(`(() => {
    const row = document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key]')[1];
    return {
      isOpen: row.classList.contains('is-open'),
      expanded: row.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      detailHidden: Boolean(row.querySelector('.ev-cmd-detail')?.hidden),
      fullCmd: row.querySelector('.ev-cmd-full')?.textContent || '',
      outCode: row.querySelector('.ev-code')?.textContent || '',
    };
  })()`);
  assert.equal(expandedCmdState.isOpen, true);
  assert.equal(expandedCmdState.expanded, "true");
  assert.equal(expandedCmdState.detailHidden, false);
  assert.match(expandedCmdState.fullCmd, /pwsh\.exe/i, "Expanded command must keep full raw command");
  assert.match(expandedCmdState.outCode, /line-out-2/, "Expanded output must show stdout lines");

  // Expanded state persists across filter switch (All -> Tools -> All)
  await cdp.click('.ev-filter[data-ev-filter="tool"]');
  await cdp.waitForFunction(() => document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key].is-open').length === 1);
  await cdp.click('.ev-filter[data-ev-filter="all"]');
  await cdp.waitForFunction(() => document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key]').length === 4);
  const persistedAfterFilter = await cdp.evaluate(
    `document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key]')[1].classList.contains('is-open')`,
  );
  assert.equal(persistedAfterFilter, true, "Expanded command state must persist across filter switch");

  // Expand all -> Collapse all (toggles both THINK and tool rows)
  await cdp.click("#btn-toggle-all-events");
  const afterExpandAll = await cdp.evaluate(`({
    openCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length,
    btnText: document.querySelector('#btn-toggle-all-events').textContent.trim(),
  })`);
  assert.equal(afterExpandAll.openCount, 5);
  assert.equal(afterExpandAll.btnText, "Collapse all");

  await cdp.click("#btn-toggle-all-events");
  const afterCollapseAll = await cdp.evaluate(`({
    openCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length,
    btnText: document.querySelector('#btn-toggle-all-events').textContent.trim(),
  })`);
  assert.equal(afterCollapseAll.openCount, 0);
  assert.equal(afterCollapseAll.btnText, "Expand all");

  // Flip to Compact -> hides tool, think, routine START; keeps note, question, warn, child_spawn, text, final
  await cdp.click('#detail-density-toggle [data-density="compact"]');
  await cdp.waitForFunction(() =>
    document.querySelector('#detail-density-toggle [data-density="compact"]').classList.contains("on") &&
    document.querySelector("#timeline").classList.contains("is-compact"),
  );
  const compactText = await cdp.evaluate(`document.querySelector('#timeline').textContent`);
  assert.equal(compactText.includes("Internal hidden reasoning chatter"), false, "Compact mode must hide think chatter");
  assert.equal(compactText.includes("Read src/index.mjs"), false, "Compact mode must hide tool chatter");
  assert.equal(compactText.includes("Started codex subprocess"), false, "Compact mode must hide routine START");
  assert.match(compactText, /Milestone note kept in compact mode/);
  assert.match(compactText, /Compact question event/);
  assert.match(compactText, /Compact warning event/);
  assert.match(compactText, /Spawned helper child/);
  assert.match(compactText, /Final assistant summary visible in compact mode/);
  assert.match(compactText, /Run finished cleanly/);

  // Flip back to Detailed and expand one command before narrow viewport overflow check
  await cdp.click('#detail-density-toggle [data-density="detailed"]');
  await cdp.waitForFunction(() => document.querySelector("#timeline").textContent.includes("Read src/index.mjs"));
  await cdp.evaluate(`document.querySelectorAll('#timeline .ev-row.ev-collapsible[data-tool-key] .ev-cmd-toggle')[1].click()`);

  // 5. Changed Files disclosure
  const changedCount = await cdp.text("#changed-files-count");
  assert.equal(changedCount?.trim(), "3");
  await cdp.click("#detail-changed-files summary");
  await cdp.waitForFunction(() => document.querySelector("#detail-changed-files").open === true);
  const changedFilesHtml = await cdp.evaluate(`document.querySelector('#changed-files-list').textContent`);
  assert.match(changedFilesHtml, /src\/index\.mjs/);
  assert.match(changedFilesHtml, /\?\?/);

  // Narrow 320x640 & 360x720 overflow check on rich detail view (with expanded changed files, worktree badge, Clean Worktree, Export MD, density toggle)
  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#14161a"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      await assertNoOverflow(`${vw}x${vh}/${theme}/detail-rich-expanded`);
    }
  }
  await cdp.resize(1000, 820);

  // 6. Export MD button (verify fallback preview modal when clipboard API is unavailable, plus live fetch)
  await cdp.evaluate(`(() => {
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error('blocked')) },
      });
    } catch {}
    document.execCommand = () => false;
  })()`);
  await cdp.click("#btn-export-md");
  await cdp.waitForSelector("#export-modal");
  const exportPreview = await cdp.evaluate(`document.querySelector('#export-md-preview').value`);
  assert.match(exportPreview, /UI Rich Detail Run/);
  assert.match(exportPreview, /src\/index\.mjs/);
  await cdp.click("#btn-export-close");
  await cdp.waitForFunction(() => document.querySelector("#export-modal").classList.contains("hidden"));

  // 7. Worktree badge & Clean Worktree button -> removes real managed worktree
  await cdp.waitForSelector('[data-testid="detail-worktree-badge"]');
  await cdp.waitForSelector("#btn-clean-worktree");
  await cdp.click("#btn-clean-worktree");
  await cdp.waitForSelector('[data-testid="worktree-cleaned-badge"]');
  assert.equal(fs.existsSync(wtCreated.worktreePath), false, "Managed worktree must be removed after clicking Clean Worktree");

  // 8. Verify zero XSS execution across all new UI surfaces
  const xssVal = await cdp.evaluate("window.__xss_v21");
  assert.equal(xssVal, undefined, "XSS payload executed in v2.1 UI!");

  // 9. Verify zero console/page errors
  cdp.assertNoRuntimeErrors();
});

function createVersionedCliStub(dir, name, { version = "2.5.3", helpText = "", ...stubOpts } = {}) {
  const innerBin = createCliStub(dir, `${name}-inner`, stubOpts);
  return createNodeCliShim(dir, name, `import { spawnSync } from "node:child_process";
import process from "node:process";
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(${JSON.stringify(helpText || `${name} CLI help`)});
} else if (argv.includes("--version") || argv.includes("-v")) {
  console.log(${JSON.stringify(`${name} ${version}`)});
} else {
  const r = spawnSync(${JSON.stringify(innerBin)}, argv, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  process.exitCode = r.status ?? 1;
}
`);
}

test("v2.3 CDP UI: 7 brand SVG icons, provider strip filter mode, Harness MCP Unsync/Sync All, Check CLI/Live Test, DSH profiles, Diagnosis & Steer guard, Re-run & Spawn memory, and 320px/360px zero overflow", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createIsolatedConfigEnv("ext-swarm-v23-cdp-");
  const onCleanup = withCleanup(t, sb);

  // Seed DSH profiles inside isolated DSH_HOME so capabilities.agents[dsh].profiles populates
  const dshHomeDir = path.join(sb.home, ".dsh");
  fs.mkdirSync(path.join(dshHomeDir, "profiles", "work"), { recursive: true });
  fs.mkdirSync(path.join(dshHomeDir, "profiles", "research"), { recursive: true });

  const claudeBin = createVersionedCliStub(sb.binDir, "claude", { version: "2.1.281", agent: "claude", responseText: "OK" });
  const codexBin = createVersionedCliStub(sb.binDir, "codex", { version: "0.174.0", agent: "codex", responseText: "OK" });
  const agyBin = createVersionedCliStub(sb.binDir, "agy", { version: "1.5.26", agent: "claude", responseText: "OK" });
  const dshBin = createVersionedCliStub(sb.binDir, "dsh", { version: "1.0.9", agent: "claude", responseText: "OK" });
  const kimiBin = createVersionedCliStub(sb.binDir, "kimi", { version: "2.5.3", agent: "claude", responseText: "OK" });
  const grokBin = createVersionedCliStub(sb.binDir, "grok", {
    version: "1.0.106",
    helpText: "Grok Build TUI\n  --output-format <format>",
    agent: "claude",
    responseText: "OK",
  });
  const missingMinimaxBin = path.join(sb.binDir, "nonexistent-mcode.cmd");

  // Seed runs covering all 7 providers, failed diagnosis run, and unreachable-steer active run
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_claude_root",
    agent: "claude",
    caller: "antigravity",
    title: "Claude Root Architecture",
    status: "done",
    childRunIds: ["v23_codex_child", "v23_minimax_child"],
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_codex_child",
    agent: "codex",
    model: "gpt-5.4",
    resolvedModel: "gpt-5.4",
    effort: "xhigh",
    serviceTier: "fast",
    contextWindow: "666K",
    mode: "write+full",
    caller: "agy",
    parentRunId: "v23_claude_root",
    rootRunId: "v23_claude_root",
    depth: 1,
    cwd: sb.cwd,
    title: "Codex API Core",
    prompt: "Implement the core retry pipeline with clean error handling.",
    status: "failed",
    exitCode: 1,
    lastEvent: "Failed: 429 rate limit exceeded",
    errorDiagnosis: {
      category: "quota",
      summary: "Provider quota, rate limit, or capacity was exceeded.",
      fix: "Check usage and billing limits, then retry after the limit resets.",
      loginCommand: null,
    },
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_agy_run",
    agent: "agy",
    caller: "antigravity",
    title: "AGY CLI Automation",
    status: "done",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_minimax_child",
    agent: "minimax",
    caller: "claude",
    parentRunId: "v23_claude_root",
    rootRunId: "v23_claude_root",
    depth: 1,
    title: "MiniMax Contract Probe",
    status: "done",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_dsh_run",
    agent: "dsh",
    caller: "codex",
    title: "DeepSeek Harness Analysis",
    status: "done",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_kimi_run",
    agent: "kimi",
    caller: "antigravity",
    title: "Kimi Code Review",
    status: "failed",
    exitCode: 1,
    sessionId: "sess-v23-kimi",
    lastEvent: "401 Unauthorized — login required",
    errorDiagnosis: {
      category: "auth",
      summary: "Provider authentication or access was rejected.",
      fix: "Run `kimi login` in a terminal (or configure API key in ~/.kimi-code/config.toml)",
      loginCommand: "kimi login",
    },
  });
  // Active kimi run with NO live steer channel, mcpInjected=false, and unregistered host MCP -> unreachable steer!
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_kimi_active",
    agent: "kimi",
    caller: "antigravity",
    title: "Kimi Unreachable Steer Probe",
    status: "running",
    pid: process.pid,
    finishedAt: null,
    mcpInjected: false,
    steerChannel: { supported: false, protocol: null },
    lastEvent: "Inspecting repository...",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v23_grok_run",
    agent: "grok",
    model: "grok-4.7",
    resolvedModel: "grok-4.7",
    caller: "grok",
    title: "Grok Orbital Code Audit",
    status: "done",
  });

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: {
      CLAUDE_BIN: claudeBin,
      CODEX_BIN: codexBin,
      AGY_BIN: agyBin,
      MINIMAX_BIN: missingMinimaxBin,
      DSH_BIN: dshBin,
      DSH_HOME: dshHomeDir,
      KIMI_BIN: kimiBin,
      GROK_BIN: grokBin,
    },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 1000, height: 820 });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector("#provider-strip .provider-pill");
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 8);

  // 1. Verify SVG sprite & all 8 brand symbols (7 providers + Antigravity) + gradients + non-zero rendered <use> sizes
  const iconCheck = await cdp.evaluate(`(() => {
    const sprite = document.getElementById("sw-icon-sprite");
    const spriteStyle = sprite ? getComputedStyle(sprite) : null;
    const symbols = ["claude", "codex", "agy", "antigravity", "minimax", "dsh", "kimi", "grok"].map((id) =>
      Boolean(document.getElementById("sw-ic-" + id)),
    );
    const grads = ["sw-grad-agy", "sw-grad-minimax"].map((id) => Boolean(document.getElementById(id)));
    const stripIcons = ["claude", "codex", "agy", "minimax", "dsh", "kimi", "grok"].map((id) => {
      const svg = document.querySelector('#provider-strip [data-provider-filter="' + id + '"] svg.agent-ico');
      const use = svg?.querySelector("use");
      const rect = svg ? svg.getBoundingClientRect() : null;
      return {
        id,
        href: use?.getAttribute("href") || "",
        w: rect ? Math.round(rect.width) : 0,
        h: rect ? Math.round(rect.height) : 0,
      };
    });
    const antigravityCaller = document.querySelector('#runs-list [data-run-id="v23_claude_root"] .badge-caller');
    const agyCaller = document.querySelector('#runs-list [data-run-id="v23_codex_child"] .badge-caller');
    const grokCaller = document.querySelector('#runs-list [data-run-id="v23_grok_run"] .badge-caller');
    return {
      hasSprite: Boolean(sprite),
      spriteNotDisplayNone: spriteStyle?.display !== "none",
      symbols,
      grads,
      stripIcons,
      antigravityCallerText: antigravityCaller?.textContent?.trim() || "",
      antigravityCallerIcon: antigravityCaller?.querySelector("use")?.getAttribute("href") || "",
      agyCallerText: agyCaller?.textContent?.trim() || "",
      agyCallerIcon: agyCaller?.querySelector("use")?.getAttribute("href") || "",
      grokCallerText: grokCaller?.textContent?.trim() || "",
      grokCallerIcon: grokCaller?.querySelector("use")?.getAttribute("href") || "",
    };
  })()`);

  assert.equal(iconCheck.hasSprite, true, "SVG sprite #sw-icon-sprite must be injected");
  assert.equal(iconCheck.spriteNotDisplayNone, true, "SVG sprite must NOT use display:none");
  assert.deepEqual(
    iconCheck.symbols,
    [true, true, true, true, true, true, true, true],
    "All 8 brand SVG symbols (7 providers + Antigravity) must exist",
  );
  assert.deepEqual(iconCheck.grads, [true, true], "Brand linear gradients must exist");
  for (const item of iconCheck.stripIcons) {
    assert.equal(item.href, `#sw-ic-${item.id}`, `Provider strip icon href mismatch for ${item.id}`);
    assert.ok(item.w > 0 && item.h > 0, `Provider strip icon for ${item.id} must have non-zero size (${item.w}x${item.h})`);
  }
  assert.equal(iconCheck.antigravityCallerText, "via Antigravity", "Historical antigravity caller must not be relabeled AGY");
  assert.equal(iconCheck.antigravityCallerIcon, "#sw-ic-antigravity");
  assert.equal(iconCheck.agyCallerText, "via AGY CLI");
  assert.equal(iconCheck.agyCallerIcon, "#sw-ic-agy");
  assert.equal(iconCheck.grokCallerText, "via Grok");
  assert.equal(iconCheck.grokCallerIcon, "#sw-ic-grok");

  // 1b. Verify Graph SVG renders all 7 brand <use> icons and MINIMAX/GROK nodes cleanly with zero NaN
  await cdp.click("#tabbtn-graph");
  await cdp.waitForFunction(() => document.querySelectorAll("#graph-svg [data-run-id]").length === 8);
  const graphCheck = await cdp.evaluate(`(() => {
    const html = document.querySelector("#graph-svg").outerHTML;
    const uses = [...document.querySelectorAll("#graph-svg .graph-agent-ico use")].map((u) => u.getAttribute("href"));
    const minimaxText = document.querySelector('#graph-svg [data-run-id="v23_minimax_child"] .node-agent')?.textContent?.trim();
    const grokText = document.querySelector('#graph-svg [data-run-id="v23_grok_run"] .node-agent')?.textContent?.trim();
    return { hasNaN: /NaN/.test(html), uses, minimaxText, grokText };
  })()`);
  assert.equal(graphCheck.hasNaN, false, "Graph SVG must not contain NaN");
  assert.equal(graphCheck.minimaxText, "MINIMAX");
  assert.equal(graphCheck.grokText, "GROK");
  for (const id of ["claude", "codex", "agy", "minimax", "dsh", "kimi", "grok"]) {
    assert.ok(graphCheck.uses.includes(`#sw-ic-${id}`), `Graph SVG missing brand icon #sw-ic-${id}`);
  }
  await cdp.click("#tabbtn-overview");

  // 2. #provider-strip Filter Mode (Scheme A): clicking a pill filters Overview/Tree/Graph and NEVER disables provider!
  await cdp.click('[data-testid="provider-strip-codex"]');
  await cdp.waitForFunction(
    () =>
      document.querySelector('[data-testid="provider-strip-codex"]')?.getAttribute("aria-pressed") === "true" &&
      document.querySelectorAll("#runs-list .run-card").length === 1,
  );
  const filterStateOverview = await cdp.evaluate(`({
    isFilteredCls: document.querySelector('[data-testid="provider-strip-codex"]')?.classList.contains('is-filtered'),
    visibleIds: [...document.querySelectorAll('#runs-list .run-card')].map((el) => el.dataset.runId),
    hasFilterBar: Boolean(document.querySelector('[data-testid="provider-strip-filterbar"]')),
    hasCountBadge: Boolean(document.querySelector('#providers-count-badge')),
    providersAriaLabel: document.querySelector('#btn-providers')?.getAttribute('aria-label') || '',
    providersTitle: document.querySelector('#btn-providers')?.getAttribute('title') || '',
  })`);
  assert.equal(filterStateOverview.isFilteredCls, true);
  assert.deepEqual(filterStateOverview.visibleIds, ["v23_codex_child"]);
  assert.equal(filterStateOverview.hasFilterBar, true);
  assert.equal(filterStateOverview.hasCountBadge, false, "#providers-count-badge bubble must be completely removed");
  assert.match(filterStateOverview.providersAriaLabel, /7\/7/, "Clicking #provider-strip MUST NOT globally disable codex");
  assert.match(filterStateOverview.providersTitle, /7\/7/, "Header providers button title must show 7/7 active");

  const settingsAfterStripClick = await sidecar.fetchJson("/api/settings");
  assert.equal(settingsAfterStripClick.json?.settings?.enabledAgents?.codex, true, "codex must remain enabled in backend settings");

  // Filter links across Tree tab (keeps lineage parent claude_root + matching codex_child, hides minimax_child & other roots)
  await cdp.click("#tabbtn-tree");
  await cdp.waitForSelector('[data-testid="agent-filter-banner"]');
  const treeFilteredIds = await cdp.evaluate(
    `[...document.querySelectorAll('#tree-list .tree-card')].map((el) => el.dataset.runId)`,
  );
  assert.deepEqual(treeFilteredIds, ["v23_claude_root", "v23_codex_child"]);

  // Filter links across Graph tab (prunes non-matching roots/siblings, marks context ancestor)
  await cdp.click("#tabbtn-graph");
  await cdp.waitForFunction(() => document.querySelectorAll("#graph-svg [data-run-id]").length === 2);
  const graphFiltered = await cdp.evaluate(`({
    nodeIds: [...document.querySelectorAll('#graph-svg [data-run-id]')].map((el) => el.dataset.runId),
    rootContext: document.querySelector('#graph-svg [data-run-id="v23_claude_root"]')?.classList.contains('filter-context'),
    childContext: document.querySelector('#graph-svg [data-run-id="v23_codex_child"]')?.classList.contains('filter-context'),
  })`);
  assert.deepEqual(graphFiltered.nodeIds.sort(), ["v23_claude_root", "v23_codex_child"]);
  assert.equal(graphFiltered.rootContext, true);
  assert.equal(graphFiltered.childContext, false);

  // Clear filter from banner restores all 8 nodes across Graph & Overview
  await cdp.click('[data-testid="agent-filter-banner-clear"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#graph-svg [data-run-id]").length === 8);
  await cdp.click("#tabbtn-overview");
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 8);

  // Clicking same pill twice toggles filter on then off
  await cdp.click('[data-testid="provider-strip-kimi"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 2);
  await cdp.click('[data-testid="provider-strip-kimi"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 8);

  // 3. Overview Card Re-run button -> prefills Spawn Modal with normalized mode (write+full -> write) & all source fields
  await cdp.click('[data-testid="card-rerun-v23_codex_child"]');
  await cdp.waitForSelector("#spawn-modal");
  const rerunModalState = await cdp.evaluate(`({
    titleText: document.querySelector('#spawn-modal-title')?.textContent?.trim(),
    agent: document.querySelector('#spawn-agent')?.value,
    mode: document.querySelector('#spawn-mode')?.value,
    model: document.querySelector('#spawn-model')?.value,
    effort: document.querySelector('#spawn-effort')?.value,
    serviceTier: document.querySelector('#spawn-service-tier')?.value,
    contextWindow: document.querySelector('#spawn-context')?.value,
    title: document.querySelector('#spawn-title')?.value,
    prompt: document.querySelector('#spawn-prompt')?.value,
    fullAccess: Boolean(document.querySelector('#spawn-full-access')?.checked),
  })`);
  assert.equal(rerunModalState.titleText, "Re-run Subagent");
  assert.equal(rerunModalState.agent, "codex");
  assert.equal(rerunModalState.mode, "write", "Re-run must strip +full suffix from mode");
  assert.equal(rerunModalState.model, "gpt-5.4");
  assert.equal(rerunModalState.effort, "xhigh");
  assert.equal(rerunModalState.serviceTier, "fast");
  assert.equal(rerunModalState.contextWindow, "666K");
  assert.equal(rerunModalState.title, "Codex API Core");
  assert.match(rerunModalState.prompt, /core retry pipeline/);
  assert.equal(rerunModalState.fullAccess, true);
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // 3b. Spawn Modal localStorage memory: submit via + Spawn -> next + Spawn restores agent/model/effort/mode/cwd/serviceTier
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  await cdp.click('[data-testid="spawn-card-codex"]');
  await cdp.fill("#spawn-model", "gpt-5.3-codex");
  await cdp.fill("#spawn-effort", "high");
  await cdp.fill("#spawn-mode", "readonly");
  await cdp.fill("#spawn-service-tier", "flex");
  await cdp.fill("#spawn-cwd", sb.cwd);
  await cdp.fill("#spawn-title", "Remembered Spawn Run");
  await cdp.fill("#spawn-prompt", "Quick remember check");
  await cdp.click("#btn-spawn-submit");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 9);

  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  const rememberedSpawn = await cdp.evaluate(`({
    agent: document.querySelector('#spawn-agent')?.value,
    model: document.querySelector('#spawn-model')?.value,
    effort: document.querySelector('#spawn-effort')?.value,
    mode: document.querySelector('#spawn-mode')?.value,
    serviceTier: document.querySelector('#spawn-service-tier')?.value,
    cwd: document.querySelector('#spawn-cwd')?.value,
    prompt: document.querySelector('#spawn-prompt')?.value,
  })`);
  assert.equal(rememberedSpawn.agent, "codex");
  assert.equal(rememberedSpawn.model, "gpt-5.3-codex");
  assert.equal(rememberedSpawn.effort, "high");
  assert.equal(rememberedSpawn.mode, "readonly");
  assert.equal(rememberedSpawn.serviceTier, "flex");
  assert.equal(rememberedSpawn.cwd, sb.cwd);
  assert.equal(rememberedSpawn.prompt, "", "Prompt should remain fresh on new + Spawn");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // 4. Detail View: Failure Diagnosis Card (auth + copy login command) + Detail Re-run button
  await cdp.click('#runs-list .run-card[data-run-id="v23_kimi_run"]');
  await cdp.waitForSelector("#detail-diagnosis-card");
  const diagCheck = await cdp.evaluate(`({
    cat: document.querySelector('[data-testid="diagnosis-category"]')?.textContent?.trim(),
    text: document.querySelector('#detail-diagnosis-card')?.textContent?.trim(),
    hasCopyBtn: Boolean(document.querySelector('[data-testid="diagnosis-copy-login"]')),
    copyCmd: document.querySelector('[data-testid="diagnosis-copy-login"]')?.dataset?.copy,
    rerunVisible: !document.querySelector('#btn-rerun')?.classList.contains('hidden'),
  })`);
  assert.equal(diagCheck.cat, "Auth Required");
  assert.match(diagCheck.text || "", /authentication or access was rejected/i);
  assert.equal(diagCheck.hasCopyBtn, true);
  assert.equal(diagCheck.copyCmd, "kimi login");
  assert.equal(diagCheck.rerunVisible, true);

  // Detail Re-run prefills kimi without being polluted by remembered codex Spawn prefs
  await cdp.click("#btn-rerun");
  await cdp.waitForSelector("#spawn-modal");
  const detailRerunAgent = await cdp.evaluate(`document.querySelector('#spawn-agent')?.value`);
  assert.equal(detailRerunAgent, "kimi");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  // 4b. Detail View: Honest Unreachable Steer protection for active kimi run (no live steer, mcpInjected=false, host MCP off)
  await cdp.click('#runs-list .run-card[data-run-id="v23_kimi_active"]');
  await cdp.waitForSelector('[data-testid="steer-unreachable-banner"]');
  const unreachableCheck = await cdp.evaluate(`({
    bannerText: document.querySelector('[data-testid="steer-unreachable-banner"]')?.textContent?.trim(),
    reachableAttr: document.querySelector('#followup-form')?.getAttribute('data-steer-reachable'),
    inputDisabled: Boolean(document.querySelector('#followup-prompt')?.disabled),
    sendDisabled: Boolean(document.querySelector('#btn-followup-send')?.disabled),
    interruptHidden: document.querySelector('#steer-interrupt-wrap')?.classList.contains('hidden'),
    rerunHidden: document.querySelector('#btn-rerun')?.classList.contains('hidden'),
  })`);
  assert.match(unreachableCheck.bannerText || "", /No live steer or Harness MCP inbox attached/i);
  assert.equal(unreachableCheck.reachableAttr, "false");
  assert.equal(unreachableCheck.inputDisabled, true);
  assert.equal(unreachableCheck.sendDisabled, true);
  assert.equal(unreachableCheck.interruptHidden, true);
  assert.equal(unreachableCheck.rerunHidden, true, "Active run should hide Re-run button");

  // 360px & 320px zero-overflow check on unreachable steer detail view
  async function assertNoOverflow(label) {
    const m = await cdp.evaluate(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
    assert.ok(m.sw <= m.cw, `Horizontal overflow in ${label}: scrollWidth=${m.sw} > clientWidth=${m.cw}`);
  }
  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#14161a"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      await assertNoOverflow(`${vw}x${vh}/${theme}/detail-steer-unreachable`);
    }
  }
  await cdp.resize(1000, 820);
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  // 5. Providers Modal: role="switch" disable/enable + Undo Toast, Harness MCP On/Off, Unsync MCP, Sync All, Check CLI, DSH Profile datalist, resolvedHomeDir placeholder
  await cdp.click("#btn-providers");
  await cdp.waitForSelector("#providers-modal");
  const modalInitial = await cdp.evaluate(`({
    count: document.querySelectorAll('#providers-list .provider-row').length,
    kimiChecked: document.querySelector('[data-testid="provider-switch-kimi"]')?.getAttribute("aria-checked"),
    kimiMcpLabel: document.querySelector('[data-testid="provider-row-mcp-kimi"]')?.textContent?.trim(),
    kimiMcpTitle: document.querySelector('[data-testid="provider-row-mcp-kimi"]')?.getAttribute("title") || "",
    claudeMcpTitle: document.querySelector('[data-testid="provider-row-mcp-claude"]')?.getAttribute("title") || "",
    minimaxHasExp: document.querySelector('[data-testid="provider-row-minimax"]')?.textContent?.includes("Experimental"),
    minimaxNotFound: document.querySelector('[data-testid="provider-row-minimax"]')?.textContent?.includes("Not found"),
    hasSyncAll: Boolean(document.querySelector('[data-testid="providers-sync-all"]')),
  })`);
  assert.equal(modalInitial.count, 7);
  assert.equal(modalInitial.kimiChecked, "true");
  assert.equal(modalInitial.kimiMcpLabel, "Harness MCP: Off");
  assert.match(modalInitial.kimiMcpTitle, /Host-level Harness MCP/i);
  assert.match(modalInitial.claudeMcpTitle, /auto-injects/i);
  assert.equal(modalInitial.minimaxHasExp, true);
  assert.equal(modalInitial.minimaxNotFound, true);
  assert.equal(modalInitial.hasSyncAll, true);

  // Disable kimi via role="switch" in Providers Modal -> persists + Undo Toast + Spawn hides kimi + disabled strip pill still filters history!
  await cdp.click('[data-testid="provider-switch-kimi"]');
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-switch-kimi"]')?.getAttribute("aria-checked") === "false",
  );
  await cdp.waitForSelector('[data-testid="swarm-toast-undo"]');
  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.enabledAgents?.kimi === false ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "kimi disabled persisted in /api/settings" },
  );
  const headerAfterDisable = await cdp.evaluate(`({
    hasCountBadge: Boolean(document.querySelector('#providers-count-badge')),
    ariaLabel: document.querySelector('#btn-providers')?.getAttribute('aria-label') || '',
    title: document.querySelector('#btn-providers')?.getAttribute('title') || '',
  })`);
  assert.equal(headerAfterDisable.hasCountBadge, false, "#providers-count-badge must not exist");
  assert.match(headerAfterDisable.ariaLabel, /6\/7/, "Header providers aria-label must reflect 6/7 after disabling kimi");
  assert.match(headerAfterDisable.title, /6\/7/, "Header providers title must reflect 6/7 after disabling kimi");

  // Close Providers Modal -> verify disabled kimi pill shows Off and STILL filters historical kimi runs!
  await cdp.click("#btn-providers-close");
  await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));
  const disabledKimiPill = await cdp.evaluate(`({
    isDisabled: document.querySelector('[data-testid="provider-strip-kimi"]')?.classList.contains('is-disabled'),
    title: document.querySelector('[data-testid="provider-strip-kimi"]')?.getAttribute('title') || '',
  })`);
  assert.equal(disabledKimiPill.isDisabled, true);
  assert.match(disabledKimiPill.title, /Disabled in AI Providers/i);
  await cdp.click('[data-testid="provider-strip-kimi"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 2);
  await cdp.click('[data-testid="provider-strip-clear"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 9);

  // Spawn Modal: kimi hidden, minimax disabled (not installed)
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  const spawnCheck = await cdp.evaluate(`(() => {
    const opts = [...document.querySelectorAll("#spawn-agent option")].map((o) => ({
      value: o.value,
      disabled: o.disabled,
      text: o.textContent.trim(),
    }));
    const cards = [...document.querySelectorAll("#spawn-agent-cards .spawn-agent-card")].map((c) => ({
      agent: c.dataset.spawnAgent,
      disabled: c.disabled,
    }));
    return { opts, cards };
  })()`);
  assert.equal(spawnCheck.opts.some((o) => o.value === "kimi"), false, "Disabled kimi must be hidden in #spawn-agent");
  const minimaxOpt = spawnCheck.opts.find((o) => o.value === "minimax");
  assert.ok(minimaxOpt, "Enabled unavailable minimax must appear in #spawn-agent");
  assert.equal(minimaxOpt.disabled, true, "Unavailable minimax option must be disabled");
  assert.match(minimaxOpt.text, /\(not installed\)/i);
  assert.equal(spawnCheck.cards.some((c) => c.agent === "kimi"), false);

  // Switch to agy in Spawn Modal -> hides Codex serviceTier & contextWindow
  await cdp.click('[data-testid="spawn-card-agy"]');
  const agySpawnState = await cdp.evaluate(`({
    selected: document.querySelector("#spawn-agent").value,
    ctxHidden: document.querySelector('[data-spawn-field="contextWindow"]').classList.contains("hidden"),
    tierHidden: document.querySelector('[data-spawn-field="serviceTier"]').classList.contains("hidden"),
    efforts: [...document.querySelectorAll("#spawn-effort option")].map((o) => o.value),
  })`);
  assert.equal(agySpawnState.selected, "agy");
  assert.equal(agySpawnState.ctxHidden, true);
  assert.equal(agySpawnState.tierHidden, true);
  assert.ok(agySpawnState.efforts.includes("max"));
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // Detail view for disabled kimi run -> Follow-up disabled, + Child auto-picks first available enabled AI (ignoring remembered codex!)
  await cdp.click('#runs-list .run-card[data-run-id="v23_kimi_run"]');
  await cdp.waitForSelector("#view-detail");
  const disabledDetail = await cdp.evaluate(`({
    fuDisabled: Boolean(document.querySelector("#btn-followup-send")?.disabled),
    fuTitle: document.querySelector("#btn-followup-send")?.getAttribute("title") || "",
    fuHint: document.querySelector("#followup-hint")?.textContent?.trim() || "",
  })`);
  assert.equal(disabledDetail.fuDisabled, true, "Follow-up button must be disabled for disabled AI");
  assert.match(disabledDetail.fuTitle, /disabled/i);
  assert.match(disabledDetail.fuHint, /disabled/i);

  await cdp.click("#btn-spawn-child");
  await cdp.waitForSelector("#spawn-modal");
  const childAgentVal = await cdp.evaluate(`document.querySelector("#spawn-agent").value`);
  assert.equal(childAgentVal, "claude", "+ Child from disabled kimi run must auto-select first available enabled AI");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  // Reload page -> disabled state of kimi persists
  await cdp.navigate(sidecar.uiUrl());
  await cdp.waitForSelector("#provider-strip .provider-pill");
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-strip-kimi"]')?.classList.contains("is-disabled"),
  );

  // Open Providers Modal: re-enable kimi, test Undo Toast on dsh switch, test Sync All, Unsync MCP, Check CLI, DSH Profile datalist, AGY confirm
  await cdp.click("#btn-providers");
  await cdp.waitForSelector("#providers-modal");
  await cdp.click('[data-testid="provider-switch-kimi"]');
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-switch-kimi"]')?.getAttribute("aria-checked") === "true",
  );

  // Undo Toast inside Providers Modal: disable dsh -> click Undo -> restored (without rolling back kimi)
  await cdp.click('[data-testid="provider-switch-dsh"]');
  await cdp.waitForSelector('[data-testid="swarm-toast-undo"][data-undo-agent="dsh"]');
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-switch-dsh"]')?.getAttribute("aria-checked") === "false",
  );
  await cdp.click('[data-testid="swarm-toast-undo"][data-undo-agent="dsh"]');
  await cdp.waitForFunction(
    () =>
      document.querySelector('[data-testid="provider-switch-dsh"]')?.getAttribute("aria-checked") === "true" &&
      document.querySelector('[data-testid="provider-switch-kimi"]')?.getAttribute("aria-checked") === "true",
  );

  // Expand DSH -> verify Profile datalist (#dsh-profiles-list) & resolvedHomeDir placeholder
  await cdp.click('[data-testid="provider-expand-dsh"]');
  await cdp.waitForSelector('[data-testid="provider-config-dsh"]');
  const dshDrawer = await cdp.evaluate(`({
    profileListAttr: document.querySelector('[data-testid="provider-config-dsh"] input[name="profile"]')?.getAttribute("list"),
    profiles: [...document.querySelectorAll('#dsh-profiles-list option')].map((o) => o.value).sort(),
    homePlaceholder: document.querySelector('[data-testid="provider-config-dsh"] input[name="homeDir"]')?.getAttribute("placeholder") || "",
  })`);
  assert.equal(dshDrawer.profileListAttr, "dsh-profiles-list");
  assert.deepEqual(dshDrawer.profiles, ["research", "work"]);
  assert.ok(dshDrawer.homePlaceholder.includes(".dsh"), `Expected resolvedHomeDir placeholder, got: ${dshDrawer.homePlaceholder}`);

  // Expand Kimi -> Check CLI (detects v2.5.3 + displays version badge & green result strip) + Sync MCP -> Harness MCP: On -> Unsync MCP -> Harness MCP: Off
  await cdp.click('[data-testid="provider-expand-kimi"]');
  await cdp.waitForSelector('[data-testid="provider-config-kimi"]');
  await cdp.click('[data-testid="provider-check-cli-kimi"]');
  await cdp.waitForSelector('[data-testid="provider-test-result-kimi"]');
  const kimiCheckRes = await cdp.evaluate(`({
    isOk: document.querySelector('[data-testid="provider-test-result-kimi"]')?.classList.contains('is-ok'),
    resultText: document.querySelector('[data-testid="provider-test-result-kimi"]')?.textContent?.trim(),
    versionBadge: document.querySelector('[data-testid="provider-version-kimi"]')?.textContent?.trim(),
  })`);
  assert.equal(kimiCheckRes.isOk, true, `Expected Check CLI to pass: ${kimiCheckRes.resultText}`);
  assert.equal(kimiCheckRes.versionBadge, "v2.5.3");
  assert.match(kimiCheckRes.resultText || "", /v2\.5\.3/);

  // Live Test on claude -> isolated probe succeeds without polluting Overview runs list!
  const runsCountBeforeLiveTest = await cdp.evaluate(`document.querySelectorAll('#runs-list .run-card').length`);
  await cdp.click('[data-testid="provider-expand-claude"]');
  await cdp.waitForSelector('[data-testid="provider-live-test-claude"]');
  await cdp.click('[data-testid="provider-live-test-claude"]');
  await cdp.waitForSelector('[data-testid="provider-test-result-claude"]');
  const claudeLiveRes = await cdp.evaluate(`({
    isOk: document.querySelector('[data-testid="provider-test-result-claude"]')?.classList.contains('is-ok'),
    text: document.querySelector('[data-testid="provider-test-result-claude"]')?.textContent?.trim(),
    runsAfter: document.querySelectorAll('#runs-list .run-card').length,
  })`);
  assert.equal(claudeLiveRes.isOk, true, `Expected Live Test to succeed: ${claudeLiveRes.text}`);
  assert.match(claudeLiveRes.text || "", /Live Test OK/i);
  assert.equal(claudeLiveRes.runsAfter, runsCountBeforeLiveTest, "Live Test must NOT pollute Overview runs list");
  await cdp.click('[data-testid="provider-expand-claude"]');

  // Expand missing MiniMax -> Check CLI shows failure diagnosis card cleanly
  await cdp.click('[data-testid="provider-expand-minimax"]');
  await cdp.waitForSelector('[data-testid="provider-config-minimax"]');
  await cdp.click('[data-testid="provider-check-cli-minimax"]');
  await cdp.waitForSelector('[data-testid="provider-test-result-minimax"]');
  const minimaxCheckRes = await cdp.evaluate(`({
    isErr: document.querySelector('[data-testid="provider-test-result-minimax"]')?.classList.contains('is-err'),
    text: document.querySelector('[data-testid="provider-test-result-minimax"]')?.textContent?.trim(),
  })`);
  assert.equal(minimaxCheckRes.isErr, true);
  assert.match(minimaxCheckRes.text || "", /CLI Missing/i);

  // Sync All button -> syncs active installed providers (skips agy & missing minimax) and shows summary toast
  await cdp.click('[data-testid="providers-sync-all"]');
  await cdp.waitForFunction(
    () =>
      document.querySelector('[data-testid="provider-row-mcp-kimi"]')?.textContent?.trim() === "Harness MCP: On" &&
      document.querySelector('[data-testid="provider-row-mcp-agy"]')?.textContent?.trim() === "Harness MCP: Off",
  );
  const syncAllToast = await cdp.text('[data-testid="ext-swarm-undo-toast"]');
  assert.match(syncAllToast || "", /Sync All:.*synced.*skipped/i);

  // Unsync MCP on kimi -> removes registration back to Harness MCP: Off
  await cdp.waitForSelector('[data-testid="provider-unsync-mcp-kimi"]');
  await cdp.click('[data-testid="provider-unsync-mcp-kimi"]');
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-row-mcp-kimi"]')?.textContent?.trim() === "Harness MCP: Off",
  );

  // Expand AGY -> verify Sync MCP triggers inline confirm, Confirm Sync sets Harness MCP: On, then Unsync MCP also triggers inline confirm!
  await cdp.click('[data-testid="provider-expand-agy"]');
  await cdp.waitForSelector('[data-testid="provider-config-agy"]');
  await cdp.click('[data-testid="provider-sync-mcp-agy"]');
  await cdp.waitForSelector('[data-testid="agy-mcp-confirm"][data-confirm-mode="sync"]');
  await cdp.click('[data-testid="agy-mcp-confirm-btn"]');
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-row-mcp-agy"]')?.textContent?.trim() === "Harness MCP: On",
  );
  await cdp.waitForSelector('[data-testid="provider-unsync-mcp-agy"]');
  await cdp.click('[data-testid="provider-unsync-mcp-agy"]');
  await cdp.waitForSelector('[data-testid="agy-mcp-confirm"][data-confirm-mode="unsync"]');

  // 6. Strict zero horizontal overflow across 360x720 and 320x640 in both Dark & Light themes
  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#14161a"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);

      // Providers Modal open (with Kimi Check CLI result, DSH profiles, MiniMax error, AGY unsync confirm expanded!)
      await assertNoOverflow(`${vw}x${vh}/${theme}/providers-modal-open`);

      // Close Providers Modal -> check Overview with Provider Strip + active filter + failed Re-run card
      await cdp.click("#btn-providers-close");
      await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));
      await cdp.click('[data-testid="provider-strip-codex"]');
      await cdp.waitForSelector('[data-testid="provider-strip-filterbar"]');
      await assertNoOverflow(`${vw}x${vh}/${theme}/overview-with-provider-filter`);
      await cdp.click('[data-testid="provider-strip-clear"]');

      // Spawn Modal open
      await cdp.click("#btn-spawn");
      await cdp.waitForSelector("#spawn-modal");
      await assertNoOverflow(`${vw}x${vh}/${theme}/spawn-modal-open`);
      await cdp.click("#btn-spawn-close");
      await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

      // Detail view with Failure Diagnosis Card + Re-run
      await cdp.click('#runs-list .run-card[data-run-id="v23_kimi_run"]');
      await cdp.waitForSelector("#detail-diagnosis-card");
      await assertNoOverflow(`${vw}x${vh}/${theme}/detail-diagnosis-card`);
      await cdp.click("#btn-back");
      await cdp.waitForSelector("#view-board");

      // Re-open Providers Modal for next theme/size iteration
      await cdp.click("#btn-providers");
      await cdp.waitForSelector("#providers-modal");
    }
  }

  await cdp.click("#btn-providers-close");
  await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));
  cdp.assertNoRuntimeErrors();
});

test("v2.4 CDP UI: Reimu pixel logo, zero count bubble, Codex default invocation & Fast switch, defaultsSig invalidation, Host Context UI & Detail preview, streaming THINK/MSG coalescing & default folding, and 320px/360px zero overflow", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createIsolatedConfigEnv("ext-swarm-v24-cdp-");
  const onCleanup = withCleanup(t, sb);

  const claudeBin = createVersionedCliStub(sb.binDir, "claude", { version: "2.2.0", agent: "claude", responseText: "OK" });
  const codexBin = createVersionedCliStub(sb.binDir, "codex", { version: "0.180.0", agent: "codex", responseText: "OK" });
  const agyBin = createVersionedCliStub(sb.binDir, "agy", { version: "1.6.0", agent: "claude", responseText: "OK" });
  const dshBin = createVersionedCliStub(sb.binDir, "dsh", { version: "1.1.0", agent: "claude", responseText: "OK" });
  const kimiBin = createVersionedCliStub(sb.binDir, "kimi", { version: "2.6.0", agent: "claude", responseText: "OK" });
  const minimaxBin = createVersionedCliStub(sb.binDir, "mcode", { version: "1.2.0", agent: "claude", responseText: "OK" });
  const grokBin = createVersionedCliStub(sb.binDir, "grok", {
    version: "1.0.106",
    helpText: "Grok Build TUI\n  --output-format <format>",
    agent: "claude",
    responseText: "OK",
  });

  // Seed completed run with Host Context digest + fragmented THINK/MSG + intermediate chatter + final conclusion
  const baseTs = Date.now() - 8000;
  seedRunMetaAndEvents(
    sb.runsDir,
    {
      runId: "v24_folded_run",
      agent: "kimi",
      model: "kimi-code/k2.5",
      resolvedModel: "kimi-code/k2.5",
      caller: "antigravity",
      title: "Kimi Fragmented Thinking & Host Context Run",
      status: "done",
      cwd: sb.cwd,
      hostContext: {
        enabled: true,
        injected: true,
        sources: ["workspaceInstructions", "hostMemory", "sessionHistory"],
        itemCount: 4,
        inlineBytes: 1420,
        digestAvailable: true,
      },
    },
    [
      { ts: baseTs + 10, kind: "system", label: "START", text: "Started kimi subprocess" },
      { ts: baseTs + 20, kind: "think", label: "THINK", text: "Gu" },
      { ts: baseTs + 30, kind: "think", label: "THINK", text: "ides installed." },
      { ts: baseTs + 40, kind: "think", label: "THINK", text: " 152-68 = 84" },
      { ts: baseTs + 50, kind: "text", label: "MSG", text: "Step 1: " },
      { ts: baseTs + 60, kind: "text", label: "MSG", text: "checking layout and verifying widths." },
      { ts: baseTs + 70, kind: "tool", label: "TOOL", text: "Read sidecars/board/styles.css\n.pane-logo { width: 20px; }" },
      { ts: baseTs + 80, kind: "think", label: "THINK", text: "All checks look good now.\nPreparing concise final summary." },
      { ts: baseTs + 90, kind: "text", label: "MSG", text: "Final summary: " },
      { ts: baseTs + 100, kind: "text", label: "MSG", text: "Everything passed with 0 regressions." },
      { ts: baseTs + 110, kind: "final", label: "DONE", text: "Completed cleanly" },
    ],
  );
  fs.writeFileSync(
    path.join(sb.runsDir, "v24_folded_run", "host-context.md"),
    [
      "# Host Context Digest",
      "",
      "## Workspace Instructions",
      "- Follow strict architecture rules.",
      "",
      "## Redacted Note",
      '- Token redacted: `[REDACTED]` <img src=x onerror="window.__xss_v24=1">',
      "",
    ].join("\n"),
    "utf8",
  );

  // Seed live streaming run to verify expanded THINK persists across live refresh when new chunks arrive
  const liveTs = Date.now() - 3000;
  seedRunMetaAndEvents(
    sb.runsDir,
    {
      runId: "v24_live_stream",
      agent: "dsh",
      model: "deepseek-reasoner",
      resolvedModel: "deepseek-reasoner",
      caller: "antigravity",
      title: "DSH Live Streaming Think",
      status: "running",
      pid: process.pid,
      finishedAt: null,
      cwd: sb.cwd,
      lastEvent: "Thinking...",
    },
    [
      { ts: liveTs + 10, kind: "system", label: "START", text: "Started dsh subprocess" },
      { ts: liveTs + 20, kind: "think", label: "THINK", text: "Gu" },
      { ts: liveTs + 30, kind: "think", label: "THINK", text: "ides installed." },
    ],
  );

  const v24BaseEnv = { ...sb.env };
  delete v24BaseEnv.EXTERNAL_SWARM_HOST_CONTEXT;

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: v24BaseEnv,
    extraEnv: {
      CLAUDE_BIN: claudeBin,
      CODEX_BIN: codexBin,
      AGY_BIN: agyBin,
      MINIMAX_BIN: minimaxBin,
      DSH_BIN: dshBin,
      KIMI_BIN: kimiBin,
      GROK_BIN: grokBin,
    },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 1000, height: 820 });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector("#runs-list .run-card");
  await cdp.waitForFunction(() => {
    const img = document.querySelector(".pane-logo");
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });

  // 1. Hakurei Reimu pixel logo & favicon + removal of #providers-count-badge
  const headerBrandCheck = await cdp.evaluate(`(() => {
    const iconLink = document.querySelector('head link[rel="icon"]');
    const img = document.querySelector(".pane-logo");
    const imgStyle = img ? getComputedStyle(img) : null;
    const btn = document.querySelector("#btn-providers");
    return {
      faviconHref: iconLink?.getAttribute("href") || "",
      faviconType: iconLink?.getAttribute("type") || "",
      logoSrc: img?.getAttribute("src") || "",
      naturalWidth: img?.naturalWidth || 0,
      naturalHeight: img?.naturalHeight || 0,
      imageRendering: imgStyle?.imageRendering || "",
      hasCountBadge: Boolean(document.querySelector("#providers-count-badge")),
      providersAria: btn?.getAttribute("aria-label") || "",
      providersTitle: btn?.getAttribute("title") || "",
    };
  })()`);
  assert.equal(headerBrandCheck.faviconHref, "/logo.png");
  assert.equal(headerBrandCheck.faviconType, "image/png");
  assert.equal(headerBrandCheck.logoSrc, "/logo.png");
  assert.equal(headerBrandCheck.naturalWidth, 184, "Reimu logo.png must load at native 184px width");
  assert.equal(headerBrandCheck.naturalHeight, 184, "Reimu logo.png must load at native 184px height");
  assert.equal(headerBrandCheck.imageRendering, "pixelated", "Pixel logo must use image-rendering: pixelated");
  assert.equal(headerBrandCheck.hasCountBadge, false, "#providers-count-badge must be removed");
  assert.match(headerBrandCheck.providersAria, /7\/7/);
  assert.match(headerBrandCheck.providersTitle, /7\/7/);

  // 2. Providers Modal: Default Invocation (custom model, effort, Codex-only Fast switch) + summary pills + Host Context settings
  await cdp.click("#btn-providers");
  await cdp.waitForSelector("#providers-modal");

  // Expand Claude -> MUST NOT render Default Fast Mode switch
  await cdp.click('[data-testid="provider-expand-claude"]');
  await cdp.waitForSelector('[data-testid="provider-config-claude"]');
  const claudeHasFast = await cdp.evaluate(`Boolean(document.querySelector('[data-testid="provider-config-claude"] [data-provider-fast-toggle]'))`);
  assert.equal(claudeHasFast, false, "Default Fast Mode switch must ONLY appear on Codex");
  await cdp.click('[data-testid="provider-expand-claude"]');

  // Expand Codex -> configure custom model + xhigh effort + Default Fast Mode ON
  await cdp.click('[data-testid="provider-expand-codex"]');
  await cdp.waitForSelector('[data-testid="provider-config-codex"]');
  const codexFastInit = await cdp.evaluate(`({
    hasFastSwitch: Boolean(document.querySelector('[data-testid="provider-default-fast-codex"]')),
    fastChecked: document.querySelector('[data-testid="provider-default-fast-codex"]')?.getAttribute('aria-checked'),
    hasEffortSelect: Boolean(document.querySelector('[data-testid="provider-default-effort-codex"]')),
    defaultsText: document.querySelector('[data-testid="provider-defaults-codex"]')?.textContent?.trim() || '',
  })`);
  assert.equal(codexFastInit.hasFastSwitch, true);
  assert.equal(codexFastInit.fastChecked, "false");
  assert.equal(codexFastInit.hasEffortSelect, true);

  await cdp.fill('[data-testid="provider-config-codex"] input[name="defaultModel"]', "gpt-6.2-sol");
  await cdp.fill('[data-testid="provider-default-effort-codex"]', "xhigh");
  await cdp.click('[data-testid="provider-default-fast-codex"]');
  await cdp.waitForFunction(
    () => document.querySelector('[data-testid="provider-default-fast-codex"]')?.getAttribute("aria-checked") === "true",
  );
  await cdp.click('[data-testid="provider-save-codex"]');
  await cdp.waitForFunction(() => {
    const txt = document.querySelector('[data-testid="provider-defaults-codex"]')?.textContent || "";
    return txt.includes("gpt-6.2-sol") && txt.includes("xhigh") && txt.includes("Fast");
  });

  const savedSettings = await sidecar.fetchJson("/api/settings");
  assert.equal(savedSettings.json?.settings?.agentOverrides?.codex?.defaultModel, "gpt-6.2-sol");
  assert.equal(savedSettings.json?.settings?.agentOverrides?.codex?.defaultEffort, "xhigh");
  assert.equal(savedSettings.json?.settings?.agentOverrides?.codex?.defaultServiceTier, "fast");

  // Host Context & Memory panel persistence
  const hcInit = await cdp.evaluate(`({
    masterChecked: document.querySelector('[data-testid="host-context-master-switch"]')?.getAttribute('aria-checked'),
    sessionChecked: Boolean(document.querySelector('[data-testid="host-context-src-sessionHistory"]')?.checked),
  })`);
  assert.equal(hcInit.masterChecked, "true");
  assert.equal(hcInit.sessionChecked, true);

  await cdp.click('[data-testid="host-context-src-sessionHistory"]');
  await cdp.waitForFunction(() => {
    const cb = document.querySelector('[data-testid="host-context-src-sessionHistory"]');
    const sw = document.querySelector('[data-testid="host-context-master-switch"]');
    return Boolean(cb && !cb.checked && !cb.disabled && sw && !sw.disabled);
  });
  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.hostContextSources?.sessionHistory === false ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "sessionHistory=false persisted" },
  );

  await cdp.click('[data-testid="host-context-master-switch"]');
  await cdp.waitForFunction(() => {
    const sw = document.querySelector('[data-testid="host-context-master-switch"]');
    return Boolean(sw && sw.getAttribute("aria-checked") === "false" && !sw.disabled);
  });
  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.hostContextEnabled === false ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "hostContextEnabled=false persisted" },
  );

  // Re-enable master switch for Spawn test
  await cdp.click('[data-testid="host-context-master-switch"]');
  await cdp.waitForFunction(() => {
    const sw = document.querySelector('[data-testid="host-context-master-switch"]');
    return Boolean(sw && sw.getAttribute("aria-checked") === "true" && !sw.disabled);
  });

  await cdp.click("#btn-providers-close");
  await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));

  // 3. Spawn Modal: dynamic Provider default (⚡Fast) label, defaultsSig auto-invalidation, Reset defaults, Include Host Context
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  await cdp.click('[data-testid="spawn-card-codex"]');
  const codexSpawnDefaults = await cdp.evaluate(`({
    modelPlaceholder: document.querySelector("#spawn-model")?.getAttribute("placeholder") || "",
    effortOpt0: document.querySelector('#spawn-effort option[value=""]')?.textContent?.trim() || "",
    tierOpt0: document.querySelector('#spawn-service-tier option[value=""]')?.textContent?.trim() || "",
    tierOptStd: document.querySelector('#spawn-service-tier option[value="default"]')?.textContent?.trim() || "",
    defaultsSummary: document.querySelector('[data-testid="spawn-defaults-summary"]')?.textContent?.trim() || "",
    includeHcChecked: Boolean(document.querySelector("#spawn-include-host-context")?.checked),
  })`);
  assert.equal(codexSpawnDefaults.modelPlaceholder, "Provider default (gpt-6.2-sol)");
  assert.equal(codexSpawnDefaults.effortOpt0, "Provider default (xhigh)");
  assert.equal(codexSpawnDefaults.tierOpt0, "Provider default (⚡Fast)");
  assert.match(codexSpawnDefaults.tierOptStd, /Standard/i);
  assert.match(codexSpawnDefaults.defaultsSummary, /gpt-6\.2-sol.*xhigh.*Fast/);
  assert.equal(codexSpawnDefaults.includeHcChecked, true);

  // Submit a Codex spawn with explicit model/effort/tier so lastPrefs records defaultsSig[codex]
  await cdp.fill("#spawn-model", "gpt-5.3-codex");
  await cdp.fill("#spawn-effort", "medium");
  await cdp.fill("#spawn-mode", "readonly");
  await cdp.fill("#spawn-service-tier", "flex");
  await cdp.fill("#spawn-cwd", sb.cwd);
  await cdp.fill("#spawn-title", "DefaultsSig Test Run");
  await cdp.fill("#spawn-prompt", "Check defaultsSig invalidation");
  await cdp.click("#btn-spawn-submit");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // Reopen Spawn -> explicit overrides remembered while defaultsSig unchanged
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  const beforeSigChange = await cdp.evaluate(`({
    agent: document.querySelector("#spawn-agent").value,
    model: document.querySelector("#spawn-model").value,
    effort: document.querySelector("#spawn-effort").value,
    serviceTier: document.querySelector("#spawn-service-tier").value,
    mode: document.querySelector("#spawn-mode").value,
    cwd: document.querySelector("#spawn-cwd").value,
  })`);
  assert.equal(beforeSigChange.agent, "codex");
  assert.equal(beforeSigChange.model, "gpt-5.3-codex");
  assert.equal(beforeSigChange.effort, "medium");
  assert.equal(beforeSigChange.serviceTier, "flex");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // Update Codex defaultModel in Providers Modal -> changes defaultsSig[codex]
  await cdp.click("#btn-providers");
  await cdp.waitForSelector("#providers-modal");
  await cdp.fill('[data-testid="provider-config-codex"] input[name="defaultModel"]', "gpt-6.2-sol-v2");
  await cdp.click('[data-testid="provider-save-codex"]');
  await cdp.waitForFunction(() =>
    (document.querySelector('[data-testid="provider-defaults-codex"]')?.textContent || "").includes("gpt-6.2-sol-v2"),
  );
  await cdp.click("#btn-providers-close");
  await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));

  // Reopen Spawn -> stale model/effort/serviceTier auto-invalidated, while agent/mode/cwd preserved!
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  const afterSigChange = await cdp.evaluate(`({
    agent: document.querySelector("#spawn-agent").value,
    model: document.querySelector("#spawn-model").value,
    effort: document.querySelector("#spawn-effort").value,
    serviceTier: document.querySelector("#spawn-service-tier").value,
    mode: document.querySelector("#spawn-mode").value,
    cwd: document.querySelector("#spawn-cwd").value,
    modelPlaceholder: document.querySelector("#spawn-model").getAttribute("placeholder") || "",
  })`);
  assert.equal(afterSigChange.agent, "codex");
  assert.equal(afterSigChange.mode, "readonly", "mode must be preserved when defaultsSig invalidates overrides");
  assert.equal(afterSigChange.cwd, sb.cwd, "cwd must be preserved when defaultsSig invalidates overrides");
  assert.equal(afterSigChange.model, "", "Stale model must be auto-invalidated after provider defaults changed");
  assert.equal(afterSigChange.effort, "", "Stale effort must be auto-invalidated after provider defaults changed");
  assert.equal(afterSigChange.serviceTier, "", "Stale serviceTier must be auto-invalidated after provider defaults changed");
  assert.equal(afterSigChange.modelPlaceholder, "Provider default (gpt-6.2-sol-v2)");

  // Reset defaults link clears temporary overrides cleanly
  await cdp.fill("#spawn-model", "temp-override-model");
  await cdp.fill("#spawn-effort", "low");
  await cdp.click('[data-testid="spawn-reset-defaults"]');
  const afterResetDefaults = await cdp.evaluate(`({
    model: document.querySelector("#spawn-model").value,
    effort: document.querySelector("#spawn-effort").value,
    tier: document.querySelector("#spawn-service-tier").value,
  })`);
  assert.equal(afterResetDefaults.model, "");
  assert.equal(afterResetDefaults.effort, "");
  assert.equal(afterResetDefaults.tier, "");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // 4. Detail View: Host Context capsule + lazy preview & Coalesced THINK/MSG default collapse + final reply expanded
  await cdp.click('#runs-list .run-card[data-run-id="v24_folded_run"]');
  await cdp.waitForSelector("#view-detail");
  await cdp.waitForSelector('[data-testid="detail-host-context-badge"]');
  await cdp.waitForSelector("#timeline .ev-row");

  const detailFoldCheck = await cdp.evaluate(`(() => {
    const hcBadge = document.querySelector('[data-testid="detail-host-context-badge"]');
    const hcPreview = document.querySelector('[data-testid="detail-host-context-preview"]');
    const thinkRows = [...document.querySelectorAll('#timeline .ev-row.kind-think[data-chatter-key]')].map((r) => ({
      preview: r.querySelector('.ev-cmd-preview')?.textContent?.trim() || '',
      body: r.querySelector('.ev-chatter-body')?.textContent?.trim() || '',
      expanded: r.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      hidden: Boolean(r.querySelector('.ev-cmd-detail')?.hidden),
    }));
    const collapsedMsgRows = [...document.querySelectorAll('#timeline .ev-row.kind-text[data-chatter-key]')].map((r) => ({
      preview: r.querySelector('.ev-cmd-preview')?.textContent?.trim() || '',
      body: r.querySelector('.ev-chatter-body')?.textContent?.trim() || '',
      expanded: r.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      hidden: Boolean(r.querySelector('.ev-cmd-detail')?.hidden),
    }));
    const expandedFinalMsgs = [...document.querySelectorAll('#timeline .ev-row.kind-text:not(.ev-collapsible)')].map((r) =>
      r.querySelector('.ev-body')?.textContent?.trim() || '',
    );
    const finalDone = [...document.querySelectorAll('#timeline .ev-row.kind-final:not(.ev-collapsible)')].map((r) =>
      r.querySelector('.ev-body')?.textContent?.trim() || '',
    );
    return {
      hcBadgeText: hcBadge?.textContent?.trim() || '',
      hcPreviewHidden: hcPreview?.classList.contains('hidden'),
      thinkRows,
      collapsedMsgRows,
      expandedFinalMsgs,
      finalDone,
      toggleAllText: document.querySelector('#btn-toggle-all-events')?.textContent?.trim() || '',
    };
  })()`);

  assert.match(detailFoldCheck.hcBadgeText, /Context · 3 sources/);
  assert.equal(detailFoldCheck.hcPreviewHidden, true);
  // 3 adjacent THINK fragments ("Gu" + "ides installed." + " 152-68 = 84") coalesced into 1 row + 1 later THINK = 2 THINK rows!
  assert.equal(detailFoldCheck.thinkRows.length, 2, "Adjacent THINK fragments must coalesce into a single row");
  assert.equal(detailFoldCheck.thinkRows[0].preview, "Guides installed. 152-68 = 84");
  assert.equal(detailFoldCheck.thinkRows[0].body, "Guides installed. 152-68 = 84");
  assert.equal(detailFoldCheck.thinkRows[0].expanded, "false");
  assert.equal(detailFoldCheck.thinkRows[0].hidden, true);
  // 2 adjacent intermediate MSG fragments before TOOL coalesced into 1 collapsed MSG row!
  assert.equal(detailFoldCheck.collapsedMsgRows.length, 1, "Intermediate MSG before tool must default collapsed");
  assert.equal(detailFoldCheck.collapsedMsgRows[0].preview, "Step 1: checking layout and verifying widths.");
  assert.equal(detailFoldCheck.collapsedMsgRows[0].expanded, "false");
  assert.equal(detailFoldCheck.collapsedMsgRows[0].hidden, true);
  // Final coalesced MSG + DONE stay expanded by default!
  assert.equal(detailFoldCheck.expandedFinalMsgs.length, 1, "Final terminal MSG must stay expanded by default");
  assert.equal(detailFoldCheck.expandedFinalMsgs[0], "Final summary: Everything passed with 0 regressions.");
  assert.equal(detailFoldCheck.finalDone.length, 1, "DONE final row must stay expanded by default");
  assert.equal(detailFoldCheck.toggleAllText, "Expand all");

  // Click Host Context capsule -> fetches /api/runs/:id/host-context and shows redacted markdown preview
  await cdp.click('[data-testid="detail-host-context-badge"]');
  await cdp.waitForFunction(() =>
    (document.querySelector('[data-testid="detail-host-context-preview"]')?.textContent || "").includes("Follow strict architecture rules"),
  );
  const hcPreviewText = await cdp.text('[data-testid="detail-host-context-preview"]');
  assert.match(hcPreviewText || "", /Redacted Digest/i);
  assert.match(hcPreviewText || "", /\[REDACTED\]/);

  // Expand all -> Collapse all
  await cdp.click("#btn-toggle-all-events");
  const allExpanded = await cdp.evaluate(`({
    openCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length,
    totalCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible').length,
    btnText: document.querySelector('#btn-toggle-all-events')?.textContent?.trim(),
  })`);
  assert.equal(allExpanded.totalCount, 4, "Expected 2 THINK + 1 intermediate MSG + 1 TOOL = 4 collapsible rows");
  assert.equal(allExpanded.openCount, 4);
  assert.equal(allExpanded.btnText, "Collapse all");
  await cdp.click("#btn-toggle-all-events");
  const allCollapsed = await cdp.evaluate(`({
    openCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length,
    btnText: document.querySelector('#btn-toggle-all-events')?.textContent?.trim(),
  })`);
  assert.equal(allCollapsed.openCount, 0);
  assert.equal(allCollapsed.btnText, "Expand all");

  // 5. Live streaming THINK run: expand THINK, append new streaming fragment, wait for live poll -> stays expanded with updated text!
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");
  await cdp.click('#runs-list .run-card[data-run-id="v24_live_stream"]');
  await cdp.waitForSelector('#timeline .ev-row.kind-think[data-chatter-key]');
  await cdp.click('#timeline .ev-row.kind-think[data-chatter-key] .ev-cmd-toggle');
  await cdp.waitForFunction(() =>
    document.querySelector('#timeline .ev-row.kind-think[data-chatter-key]')?.classList.contains("is-open"),
  );

  // Append a new streaming chunk directly to events.jsonl & bump meta updatedAt
  fs.appendFileSync(
    path.join(sb.runsDir, "v24_live_stream", "events.jsonl"),
    `${JSON.stringify({ ts: liveTs + 40, kind: "think", label: "THINK", text: " 152-68 = 84" })}\n`,
    "utf8",
  );
  updateRun("v24_live_stream", { eventCount: 4, lastEvent: "Thinking... 152-68 = 84" }, { runsDir: sb.runsDir });

  await cdp.waitForFunction(() =>
    (document.querySelector('#timeline .ev-row.kind-think[data-chatter-key] .ev-chatter-body')?.textContent || "").includes("152-68 = 84"),
    8000,
  );
  const afterLiveStream = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#timeline .ev-row.kind-think[data-chatter-key]')];
    return {
      count: rows.length,
      isOpen: rows[0]?.classList.contains('is-open'),
      expanded: rows[0]?.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      detailHidden: Boolean(rows[0]?.querySelector('.ev-cmd-detail')?.hidden),
      body: rows[0]?.querySelector('.ev-chatter-body')?.textContent?.trim() || '',
    };
  })()`);
  assert.equal(afterLiveStream.count, 1, "New streaming THINK delta must merge into existing THINK row");
  assert.equal(afterLiveStream.isOpen, true, "User-expanded THINK row must remain open across live SSE/poll refresh");
  assert.equal(afterLiveStream.expanded, "true");
  assert.equal(afterLiveStream.detailHidden, false);
  assert.equal(afterLiveStream.body, "Guides installed. 152-68 = 84");

  // 6. Strict zero horizontal overflow across 320x640 & 360x720 (header + full document) in Dark & Light themes
  async function assertZeroOverflowAndHeader(label) {
    const m = await cdp.evaluate(`(() => {
      const header = document.querySelector('#view-board:not(.hidden) .header, #view-detail:not(.hidden) .header');
      return {
        docSw: document.documentElement.scrollWidth,
        docCw: document.documentElement.clientWidth,
        hdrSw: header ? header.scrollWidth : 0,
        hdrCw: header ? header.clientWidth : 0,
      };
    })()`);
    assert.ok(m.docSw <= m.docCw, `Document horizontal overflow in ${label}: scrollWidth=${m.docSw} > clientWidth=${m.docCw}`);
    assert.ok(m.hdrSw <= m.hdrCw, `Header horizontal overflow in ${label}: scrollWidth=${m.hdrSw} > clientWidth=${m.hdrCw}`);
  }

  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#14161a"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);

      // Detail view (folded THINK/MSG + Host Context preview open)
      await assertZeroOverflowAndHeader(`${vw}x${vh}/${theme}/v24-detail`);

      // Board Overview (Reimu pixel logo + clean header without count badge)
      await cdp.click("#btn-back");
      await cdp.waitForSelector("#view-board");
      await assertZeroOverflowAndHeader(`${vw}x${vh}/${theme}/v24-overview`);

      // Providers Modal (Codex Default Invocation + Fast switch + Host Context panel)
      await cdp.click("#btn-providers");
      await cdp.waitForSelector("#providers-modal");
      await assertZeroOverflowAndHeader(`${vw}x${vh}/${theme}/v24-providers-modal`);
      await cdp.click("#btn-providers-close");
      await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));

      // Spawn Modal (Provider default ⚡Fast + Reset defaults + Include Host Context)
      await cdp.click("#btn-spawn");
      await cdp.waitForSelector("#spawn-modal");
      await assertZeroOverflowAndHeader(`${vw}x${vh}/${theme}/v24-spawn-modal`);
      await cdp.click("#btn-spawn-close");
      await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

      // Re-open Detail for next iteration
      await cdp.click('#runs-list .run-card[data-run-id="v24_folded_run"]');
      await cdp.waitForSelector("#view-detail");
    }
  }

  // Zero XSS execution & zero console/page errors
  const xssVal = await cdp.evaluate("window.__xss_v24");
  assert.equal(xssVal, undefined, "XSS payload executed in v2.4 UI!");
  cdp.assertNoRuntimeErrors();
});

test("v2.5 CDP UI: Grok SVG/Cyan/Flavor, Clear button dark/light contrast, Auto-stop anti-snapback race, env-lock tooltips, Detail live timeout status, Re-run timeout pre-fill, and 7-pill 320px/360px zero overflow", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  const sb = createIsolatedConfigEnv("ext-swarm-v25-cdp-");
  const onCleanup = withCleanup(t, sb);

  // Confirm sandbox env stripped all 9 Grok environment variables
  for (const key of [
    "GROK_BIN",
    "GROK_HOME",
    "GROK_BASE_URL",
    "GROK_MODEL",
    "GROK_CONFIG",
    "GROK_CONFIG_PATH",
    "GROK_API_KEY",
    "XAI_API_KEY",
    "EXTERNAL_SWARM_GROK_FLAVOR",
  ]) {
    assert.equal(sb.env[key], undefined, `Sandbox env must strip ${key}`);
  }

  const claudeBin = createVersionedCliStub(sb.binDir, "claude", { version: "2.2.0", agent: "claude", responseText: "OK" });
  const codexBin = createVersionedCliStub(sb.binDir, "codex", { version: "0.180.0", agent: "codex", responseText: "OK" });
  const agyBin = createVersionedCliStub(sb.binDir, "agy", { version: "1.6.0", agent: "claude", responseText: "OK" });
  const minimaxBin = createVersionedCliStub(sb.binDir, "mcode", { version: "1.2.0", agent: "claude", responseText: "OK" });
  const dshBin = createVersionedCliStub(sb.binDir, "dsh", { version: "1.1.0", agent: "claude", responseText: "OK" });
  const kimiBin = createVersionedCliStub(sb.binDir, "kimi", { version: "2.6.0", agent: "claude", responseText: "OK" });
  const grokBin = createVersionedCliStub(sb.binDir, "grok", {
    version: "1.0.106",
    helpText: "Grok Build TUI\n  --output-format <plain|json|streaming-json>",
    agent: "claude",
    responseText: "OK",
  });

  // Seed active runs for real-time Auto-stop Detail reflection & v2.4 legacy compat
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_default_active",
    agent: "grok",
    model: "grok-4.7",
    resolvedModel: "grok-4.7",
    caller: "grok-build",
    title: "Grok Default Timeout Active Run",
    status: "running",
    pid: process.pid,
    finishedAt: null,
    timeoutSec: 3600,
    noTimeout: false,
    timeoutSource: "default",
    lastEvent: "Running orbital analysis...",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_explicit_active",
    agent: "codex",
    model: "gpt-6.2-sol",
    resolvedModel: "gpt-6.2-sol",
    caller: "antigravity",
    title: "Codex Explicit 30m Active Run",
    status: "running",
    pid: process.pid,
    finishedAt: null,
    timeoutSec: 1800,
    noTimeout: false,
    timeoutSource: "explicit",
    lastEvent: "Testing explicit timeout isolation...",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_legacy_v24_active",
    agent: "claude",
    model: "claude-opus-4-6",
    resolvedModel: "claude-opus-4-6",
    caller: "antigravity",
    title: "Legacy v2.4 Active Run (null timeoutSource)",
    status: "running",
    pid: process.pid,
    finishedAt: null,
    timeoutSec: 3600,
    noTimeout: false,
    timeoutSource: null,
    lastEvent: "Checking v2.4 compatibility...",
  });

  // Seed finished runs for Re-run explicit timeout pre-fill verification
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_rerun_explicit_off",
    agent: "grok",
    model: "grok-4.6",
    resolvedModel: "grok-4.6",
    title: "Re-run Explicit Unlimited",
    prompt: "Retry with unlimited runtime",
    status: "failed",
    exitCode: 1,
    timeoutSec: null,
    noTimeout: true,
    timeoutSource: "explicit-disabled",
    lastEvent: "Failed: interrupted",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_rerun_explicit_preset",
    agent: "codex",
    model: "gpt-6.2-sol",
    resolvedModel: "gpt-6.2-sol",
    title: "Re-run Explicit 2h Preset",
    prompt: "Retry with explicit 2h timeout",
    status: "failed",
    exitCode: 1,
    timeoutSec: 7200,
    noTimeout: false,
    timeoutSource: "explicit",
    lastEvent: "Failed: network",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_rerun_explicit_custom",
    agent: "claude",
    model: "claude-sonnet-4-6",
    resolvedModel: "claude-sonnet-4-6",
    title: "Re-run Explicit 15m Custom",
    prompt: "Retry with custom 900s timeout",
    status: "failed",
    exitCode: 1,
    timeoutSec: 900,
    noTimeout: false,
    timeoutSource: "explicit",
    lastEvent: "Failed: error",
  });
  seedRunMetaAndEvents(sb.runsDir, {
    runId: "v25_rerun_default",
    agent: "kimi",
    model: "kimi-code/k2.5",
    resolvedModel: "kimi-code/k2.5",
    title: "Re-run Default Timeout",
    prompt: "Retry following global default",
    status: "failed",
    exitCode: 1,
    timeoutSec: 3600,
    noTimeout: false,
    timeoutSource: "default",
    lastEvent: "Failed: timeout",
  });

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
    extraEnv: {
      CLAUDE_BIN: claudeBin,
      CODEX_BIN: codexBin,
      AGY_BIN: agyBin,
      MINIMAX_BIN: minimaxBin,
      DSH_BIN: dshBin,
      KIMI_BIN: kimiBin,
      GROK_BIN: grokBin,
    },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 1000, height: 820 });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector('#provider-strip [data-provider-filter="grok"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 7);

  // 1. Grok SVG exact path + 8 symbols + Cyan colors in Dark & Light themes
  await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": "#181a1f" } } });
  await cdp.waitForFunction(() => document.documentElement.dataset.theme === "dark");

  const grokDarkBrand = await cdp.evaluate(`(() => {
    const sym = document.getElementById("sw-ic-grok");
    const pathEl = sym?.querySelector("path");
    const symbolCount = document.querySelectorAll("#sw-icon-sprite symbol").length;
    const grokVar = getComputedStyle(document.documentElement).getPropertyValue("--sw-agent-grok").trim();
    const pill = document.querySelector('[data-testid="provider-strip-grok"]');
    const caller = document.querySelector('#runs-list [data-run-id="v25_default_active"] .badge-caller');
    return {
      symbolCount,
      viewBox: sym?.getAttribute("viewBox") || "",
      pathFill: pathEl?.getAttribute("fill") || "",
      pathFillRule: pathEl?.getAttribute("fill-rule") || "",
      pathD: pathEl?.getAttribute("d") || "",
      grokVar,
      pillColor: pill ? getComputedStyle(pill).color : "",
      callerText: caller?.textContent?.trim() || "",
      callerHref: caller?.querySelector("use")?.getAttribute("href") || "",
    };
  })()`);
  assert.equal(grokDarkBrand.symbolCount, 8, "Sprite must contain exactly 8 symbols (7 providers + Antigravity)");
  assert.equal(grokDarkBrand.viewBox, "0 0 24 24");
  assert.equal(grokDarkBrand.pathFill, "currentColor");
  assert.equal(grokDarkBrand.pathFillRule, "evenodd");
  assert.ok(grokDarkBrand.pathD.startsWith("M9.27 15.29l7.978-5.897"), "Grok SVG path must match cc-switch / @lobehub/icons");
  assert.equal(grokDarkBrand.grokVar.toLowerCase(), "#67e8f9");
  assert.equal(grokDarkBrand.callerText, "via Grok", "grok-build caller must normalize to via Grok");
  assert.equal(grokDarkBrand.callerHref, "#sw-ic-grok");

  // 2. Providers Modal: Grok card Check CLI -> Flavor: grok-build badge & GROK_HOME hint
  await cdp.click("#btn-providers");
  await cdp.waitForSelector("#providers-modal");
  await cdp.click('[data-testid="provider-expand-grok"]');
  await cdp.waitForSelector('[data-testid="provider-config-grok"]');
  const grokHintText = await cdp.text('[data-testid="provider-homedir-hint-grok"]');
  assert.match(grokHintText || "", /grok-build.*GROK_HOME.*grok-cli.*~\/\.grok/i);

  await cdp.click('[data-testid="provider-check-cli-grok"]');
  await cdp.waitForSelector('[data-testid="provider-test-result-grok"]');
  await cdp.waitForSelector('[data-testid="provider-flavor-grok"]');
  const grokProviderCheck = await cdp.evaluate(`({
    isOk: document.querySelector('[data-testid="provider-test-result-grok"]')?.classList.contains('is-ok'),
    version: document.querySelector('[data-testid="provider-version-grok"]')?.textContent?.trim() || '',
    flavor: document.querySelector('[data-testid="provider-flavor-grok"]')?.textContent?.trim() || '',
  })`);
  assert.equal(grokProviderCheck.isOk, true);
  assert.equal(grokProviderCheck.version, "v1.0.106");
  assert.equal(grokProviderCheck.flavor, "Flavor: grok-build");
  await cdp.click("#btn-providers-close");
  await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));

  // 2b. Spawn Modal: Grok offers max effort and tool-filtered readonly notice
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");
  await cdp.click('[data-testid="spawn-card-grok"]');
  await cdp.fill("#spawn-mode", "readonly");
  const grokSpawnCheck = await cdp.evaluate(`({
    selected: document.querySelector("#spawn-agent")?.value || "",
    efforts: [...document.querySelectorAll("#spawn-effort option")].map((o) => o.value),
    notices: document.querySelector("#spawn-agent-notices")?.textContent?.trim() || "",
  })`);
  assert.equal(grokSpawnCheck.selected, "grok");
  assert.ok(grokSpawnCheck.efforts.includes("max"), "Grok must support max effort");
  assert.match(grokSpawnCheck.notices, /grok-build/i);
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // 3. Re-run explicit timeout pre-fill (explicit-disabled, preset, custom, default)
  await cdp.click('[data-testid="card-rerun-v25_rerun_explicit_off"]');
  await cdp.waitForSelector("#spawn-modal");
  assert.equal(await cdp.evaluate(`document.querySelector("#spawn-timeout").value`), "none");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  await cdp.click('[data-testid="card-rerun-v25_rerun_explicit_preset"]');
  await cdp.waitForSelector("#spawn-modal");
  assert.equal(await cdp.evaluate(`document.querySelector("#spawn-timeout").value`), "7200");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  await cdp.click('[data-testid="card-rerun-v25_rerun_explicit_custom"]');
  await cdp.waitForSelector("#spawn-modal");
  const customRerunTimeout = await cdp.evaluate(`({
    val: document.querySelector("#spawn-timeout").value,
    label: document.querySelector('#spawn-timeout option[data-custom-rerun="1"]')?.textContent?.trim() || "",
  })`);
  assert.equal(customRerunTimeout.val, "900");
  assert.match(customRerunTimeout.label, /15m/i);
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  await cdp.click('[data-testid="card-rerun-v25_rerun_default"]');
  await cdp.waitForSelector("#spawn-modal");
  const defaultRerunTimeout = await cdp.evaluate(`({
    val: document.querySelector("#spawn-timeout").value,
    hasCustomOpt: Boolean(document.querySelector('#spawn-timeout option[data-custom-rerun="1"]')),
  })`);
  assert.equal(defaultRerunTimeout.val, "", "Default timeoutSource run must leave spawn-timeout blank to follow global default");
  assert.equal(defaultRerunTimeout.hasCustomOpt, false, "Stale custom rerun option must be cleaned up");
  await cdp.click("#btn-spawn-close");
  await cdp.waitForFunction(() => document.querySelector("#spawn-modal").classList.contains("hidden"));

  // 4. Auto-stop anti-snapback race protection (delayed POST /api/settings interleaved with stale /api/runs polls)
  await cdp.evaluate(`(() => {
    const origFetch = window.fetch.bind(window);
    window.__delayNextSettingsMs = 550;
    window.__settingsPostCount = 0;
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : String(input?.url || "");
      const method = String(init?.method || "GET").toUpperCase();
      if (method === "POST" && url.includes("/api/settings") && window.__delayNextSettingsMs > 0) {
        const delay = window.__delayNextSettingsMs;
        window.__settingsPostCount += 1;
        await new Promise((r) => setTimeout(r, delay));
      }
      return origFetch(input, init);
    };
  })()`);

  // Toggle Auto-stop OFF while POST is delayed 550ms -> fire stale /api/runs poll immediately -> MUST NOT snap back!
  await cdp.evaluate(`document.querySelector("#toggle-auto-timeout").click()`);
  const immediateOff = await cdp.evaluate(`({
    checked: document.querySelector("#toggle-auto-timeout").checked,
    badgeVisible: !document.querySelector("#timeout-unlimited-badge").classList.contains("hidden"),
  })`);
  assert.equal(immediateOff.checked, false, "Auto-stop toggle must update optimistically");
  assert.equal(immediateOff.badgeVisible, true);

  // Trigger focus event (which fires runPollTick /api/runs) mid-flight while server still has autoTimeoutEnabled=true
  await new Promise((r) => setTimeout(r, 150));
  await cdp.evaluate(`window.dispatchEvent(new Event("focus"))`);
  await new Promise((r) => setTimeout(r, 150));
  const midFlightOff = await cdp.evaluate(`({
    checked: document.querySelector("#toggle-auto-timeout").checked,
    badgeVisible: !document.querySelector("#timeout-unlimited-badge").classList.contains("hidden"),
  })`);
  assert.equal(midFlightOff.checked, false, "In-flight Auto-stop OFF must NOT snap back during concurrent /api/runs poll");
  assert.equal(midFlightOff.badgeVisible, true);

  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.autoTimeoutEnabled === false ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "Auto-stop OFF persisted after delayed POST" },
  );

  // Re-enable Auto-stop and change default timeout to 2h (7200) under delayed POST -> must stay 7200 without snapback!
  await cdp.evaluate(`(() => { window.__delayNextSettingsMs = 0; })()`);
  await cdp.evaluate(`document.querySelector("#toggle-auto-timeout").click()`);
  await cdp.waitForFunction(() => document.querySelector("#toggle-auto-timeout").checked === true);
  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.autoTimeoutEnabled === true ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "Auto-stop re-enabled" },
  );

  await cdp.evaluate(`(() => { window.__delayNextSettingsMs = 550; })()`);
  await cdp.fill("#select-default-timeout", "7200");
  await new Promise((r) => setTimeout(r, 150));
  await cdp.evaluate(`window.dispatchEvent(new Event("focus"))`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(
    await cdp.evaluate(`document.querySelector("#select-default-timeout").value`),
    "7200",
    "2h selection must NOT snap back to 1h during concurrent poll",
  );
  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.defaultTimeoutSec === 7200 ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "2h defaultTimeoutSec persisted" },
  );
  await cdp.evaluate(`(() => { window.__delayNextSettingsMs = 0; })()`);

  // 5. Detail View real-time Auto-stop display: extended (2h), global OFF, explicit isolation, and v2.4 null compat
  await cdp.click('#runs-list .run-card[data-run-id="v25_default_active"]');
  await cdp.waitForSelector('[data-testid="ext-swarm-detail-timeout"]');
  const extendedDetail = await cdp.evaluate(`({
    timeoutText: document.querySelector('[data-testid="ext-swarm-detail-timeout"]')?.textContent?.trim() || "",
    disableBtnVisible: !document.querySelector("#btn-disable-timeout")?.classList.contains("hidden"),
  })`);
  assert.equal(extendedDetail.timeoutText, "2h (extended)");
  assert.equal(extendedDetail.disableBtnVisible, true);
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  // Explicit 30m active run must NOT show extended when global is 2h
  await cdp.click('#runs-list .run-card[data-run-id="v25_explicit_active"]');
  await cdp.waitForSelector('[data-testid="ext-swarm-detail-timeout"]');
  assert.equal(
    await cdp.evaluate(`document.querySelector('[data-testid="ext-swarm-detail-timeout"]')?.textContent?.trim()`),
    "30m",
  );
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  // Turn global Auto-stop OFF -> default active run shows ∞ Unlimited (global OFF) & hides #btn-disable-timeout;
  // legacy v2.4 run (timeoutSource === null) preserves 1h & keeps #btn-disable-timeout visible!
  await cdp.evaluate(`document.querySelector("#toggle-auto-timeout").click()`);
  await waitForCondition(
    async () => {
      const s = await sidecar.fetchJson("/api/settings");
      return s.json?.settings?.autoTimeoutEnabled === false ? s.json.settings : null;
    },
    { timeoutMs: 5000, label: "global Auto-stop toggled OFF" },
  );

  await cdp.click('#runs-list .run-card[data-run-id="v25_default_active"]');
  await cdp.waitForSelector('[data-testid="ext-swarm-detail-timeout"]');
  const globalOffDefaultDetail = await cdp.evaluate(`({
    timeoutText: document.querySelector('[data-testid="ext-swarm-detail-timeout"]')?.textContent?.trim() || "",
    disableBtnHidden: document.querySelector("#btn-disable-timeout")?.classList.contains("hidden"),
  })`);
  assert.equal(globalOffDefaultDetail.timeoutText, "∞ Unlimited (global OFF)");
  assert.equal(globalOffDefaultDetail.disableBtnHidden, true);
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  await cdp.click('#runs-list .run-card[data-run-id="v25_legacy_v24_active"]');
  await cdp.waitForSelector('[data-testid="ext-swarm-detail-timeout"]');
  const legacyV24Detail = await cdp.evaluate(`({
    timeoutText: document.querySelector('[data-testid="ext-swarm-detail-timeout"]')?.textContent?.trim() || "",
    disableBtnHidden: document.querySelector("#btn-disable-timeout")?.classList.contains("hidden"),
  })`);
  assert.equal(legacyV24Detail.timeoutText, "1h");
  assert.equal(legacyV24Detail.disableBtnHidden, false, "Legacy v2.4 run (timeoutSource=null) must keep #btn-disable-timeout visible");
  await cdp.click("#btn-back");
  await cdp.waitForSelector("#view-board");

  // Re-enable Auto-stop ON at 2h for Clear button & narrow overflow checks
  await cdp.evaluate(`document.querySelector("#toggle-auto-timeout").click()`);
  await cdp.waitForFunction(() => document.querySelector("#toggle-auto-timeout").checked === true);

  // 6. #btn-clear Dark & Light contrast + visible border hierarchy in BOTH enabled and disabled states
  async function measureClearButtonContrast(themeLabel) {
    // Allow 0.12s theme CSS transition on #btn-clear to settle before measuring final colors
    await new Promise((r) => setTimeout(r, 180));
    return cdp.evaluate(`(() => {
      const cvs = document.createElement("canvas");
      cvs.width = 1;
      cvs.height = 1;
      const ctx = cvs.getContext("2d", { willReadFrequently: true });
      const parseColor = (str) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "rgba(0, 0, 0, 0)";
        ctx.fillStyle = String(str || "");
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      };
      const blend = (fg, bg) => {
        const a = fg[3];
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
          1,
        ];
      };
      const lum = ([r, g, b]) => {
        const c = [r, g, b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      };
      const contrast = (c1, c2) => {
        const l1 = lum(c1);
        const l2 = lum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const hdr = document.querySelector("#view-board .header");
      const btn = document.querySelector("#btn-clear");
      const hdrBg = parseColor(getComputedStyle(hdr).backgroundColor);
      const st = getComputedStyle(btn);
      const opacity = Number(st.opacity || 1);
      const rawBg = parseColor(st.backgroundColor);
      const rawFg = parseColor(st.color);
      const rawBorder = parseColor(st.borderTopColor);
      const effBg = blend([rawBg[0], rawBg[1], rawBg[2], rawBg[3] * opacity], hdrBg);
      const effFg = blend([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * opacity], effBg);
      return {
        theme: ${JSON.stringify(themeLabel)},
        disabled: btn.disabled,
        opacity,
        borderAlpha: rawBorder[3],
        bgAlpha: rawBg[3],
        contrast: Number(contrast(effFg, effBg).toFixed(2)),
      };
    })()`);
  }

  for (const [theme, bg] of [["dark", "#181a1f"], ["light", "#f7f7f8"]]) {
    await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
    await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
    const enabledMetrics = await measureClearButtonContrast(`${theme}-enabled`);
    assert.equal(enabledMetrics.disabled, false);
    assert.ok(enabledMetrics.borderAlpha > 0, `Enabled #btn-clear must have visible border in ${theme}`);
    assert.ok(enabledMetrics.bgAlpha > 0, `Enabled #btn-clear must have card background in ${theme}`);
    assert.ok(
      enabledMetrics.contrast >= 4.5,
      `Enabled #btn-clear contrast in ${theme} must be >= 4.5:1 (got ${enabledMetrics.contrast})`,
    );
  }

  // Click Clear to remove finished runs -> #btn-clear transitions to disabled -> verify disabled contrast >= 4.5:1 in BOTH themes!
  await cdp.click("#btn-clear");
  await cdp.waitForFunction(() => document.querySelector("#btn-clear").disabled === true);
  for (const [theme, bg] of [["dark", "#181a1f"], ["light", "#f7f7f8"]]) {
    await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
    await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
    const disabledMetrics = await measureClearButtonContrast(`${theme}-disabled`);
    assert.equal(disabledMetrics.disabled, true);
    assert.ok(disabledMetrics.borderAlpha > 0, `Disabled #btn-clear must retain visible border in ${theme}`);
    assert.ok(
      disabledMetrics.contrast >= 4.5,
      `Disabled #btn-clear contrast in ${theme} must be >= 4.5:1 (got ${disabledMetrics.contrast})`,
    );
  }

  // 7. Strict 320x640 & 360x720 zero horizontal overflow for 7-pill #provider-strip + topbar .header + document in Dark & Light
  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#181a1f"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      const m = await cdp.evaluate(`(() => {
        const hdr = document.querySelector("#view-board .header");
        const strip = document.querySelector("#provider-strip");
        return {
          pillCount: document.querySelectorAll("#provider-strip .provider-pill").length,
          docSw: document.documentElement.scrollWidth,
          docCw: document.documentElement.clientWidth,
          hdrSw: hdr ? hdr.scrollWidth : 0,
          hdrCw: hdr ? hdr.clientWidth : 0,
          stripSw: strip ? strip.scrollWidth : 0,
          stripCw: strip ? strip.clientWidth : 0,
        };
      })()`);
      assert.equal(m.pillCount, 7, `Expected 7 provider pills in ${vw}x${vh}/${theme}`);
      assert.ok(m.docSw <= m.docCw, `Document overflow in ${vw}x${vh}/${theme}: ${m.docSw} > ${m.docCw}`);
      assert.ok(m.hdrSw <= m.hdrCw, `Header overflow in ${vw}x${vh}/${theme}: ${m.hdrSw} > ${m.hdrCw}`);
      assert.ok(m.stripSw <= m.stripCw, `Provider strip overflow in ${vw}x${vh}/${theme}: ${m.stripSw} > ${m.stripCw}`);
    }
  }
  cdp.assertNoRuntimeErrors();

  // 8. EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC env-lock tooltips & disabled .switch styling
  const sbLockDur = createIsolatedConfigEnv("ext-swarm-v25-lockdur-");
  onCleanup(() => sbLockDur.cleanup());
  const sidecarLockDur = await startSidecar({
    swarmDir: sbLockDur.swarmDir,
    baseEnv: sbLockDur.env,
    extraEnv: { EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "7200" },
  });
  onCleanup(() => sidecarLockDur.stop());
  await cdp.resize(1000, 820);
  await cdp.navigate(sidecarLockDur.uiUrl());
  await cdp.waitForFunction(() => document.querySelector("#select-default-timeout")?.disabled === true);
  const lockDurInfo = await cdp.evaluate(`({
    toggleDisabled: document.querySelector("#toggle-auto-timeout").disabled,
    selectDisabled: document.querySelector("#select-default-timeout").disabled,
    selectVal: document.querySelector("#select-default-timeout").value,
    selectTitle: document.querySelector("#select-default-timeout").getAttribute("title") || "",
    selectCursor: getComputedStyle(document.querySelector("#select-default-timeout")).cursor,
  })`);
  assert.equal(lockDurInfo.toggleDisabled, false);
  assert.equal(lockDurInfo.selectDisabled, true);
  assert.equal(lockDurInfo.selectVal, "7200");
  assert.match(lockDurInfo.selectTitle, /EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC/);
  assert.equal(lockDurInfo.selectCursor, "not-allowed");

  const sbLockOff = createIsolatedConfigEnv("ext-swarm-v25-lockoff-");
  onCleanup(() => sbLockOff.cleanup());
  const sidecarLockOff = await startSidecar({
    swarmDir: sbLockOff.swarmDir,
    baseEnv: sbLockOff.env,
    extraEnv: { EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "0" },
  });
  onCleanup(() => sidecarLockOff.stop());
  await cdp.navigate(sidecarLockOff.uiUrl());
  await cdp.waitForFunction(() => document.querySelector("#toggle-auto-timeout")?.disabled === true);
  const lockOffInfo = await cdp.evaluate(`(() => {
    const toggle = document.querySelector("#toggle-auto-timeout");
    const label = toggle.closest(".timeout-switch");
    const st = getComputedStyle(label);
    return {
      toggleDisabled: toggle.disabled,
      toggleChecked: toggle.checked,
      labelTitle: label.getAttribute("title") || "",
      labelCursor: st.cursor,
      labelOpacity: Number(st.opacity),
      badgeVisible: !document.querySelector("#timeout-unlimited-badge").classList.contains("hidden"),
    };
  })()`);
  assert.equal(lockOffInfo.toggleDisabled, true);
  assert.equal(lockOffInfo.toggleChecked, false);
  assert.match(lockOffInfo.labelTitle, /EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC/);
  assert.equal(lockOffInfo.labelCursor, "not-allowed");
  assert.ok(lockOffInfo.labelOpacity < 0.6, `Expected dimmed disabled switch opacity < 0.6, got ${lockOffInfo.labelOpacity}`);
  assert.equal(lockOffInfo.badgeVisible, true);
  cdp.assertNoRuntimeErrors();
});

const V26_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function copyIsolatedPluginForV26Test(sb, name = "plugin-copy") {
  const dest = path.join(sb.root, name);
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of [...RUNTIME_DIRS, ...RUNTIME_FILES]) {
    fs.cpSync(path.join(V26_PLUGIN_ROOT, rel), path.join(dest, rel), { recursive: true });
  }
  return dest;
}

function buildV26UpgradeArchive(sb, pluginDir, nextVersion = "9.9.9") {
  const source = path.join(sb.root, `release-${nextVersion.replace(/[^0-9A-Za-z.-]/g, "_")}`);
  fs.cpSync(pluginDir, source, { recursive: true });
  for (const rel of ["package.json", "plugin.json", "sidecars/board/package.json"]) {
    const file = path.join(source, rel);
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    body.version = nextVersion;
    fs.writeFileSync(file, JSON.stringify(body, null, 2), "utf8");
  }
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c", "user.name=Update Fixture",
        "-c", "user.email=update@example.invalid",
        "-c", "commit.gpgsign=false",
        "-c", `core.hooksPath=${path.join(source, "empty-hooks")}`,
        ...args,
      ],
      {
        cwd: source,
        shell: false,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 20 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  git("init");
  git("add", "--all");
  git("commit", "-qm", `Release ${nextVersion}`);
  return {
    sha: git("rev-parse", "HEAD").toString().trim(),
    data: git("archive", "--format=tar.gz", "--prefix=runtime/", "HEAD"),
  };
}

async function startLoopbackUpdateMockServer(onCleanup, { version = "9.9.9", archive = null } = {}) {
  const requests = [];
  let server = null;
  let port = 0;

  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = http.createServer((req, res) => {
      requests.push(req.url || "");
      const reqUrl = String(req.url || "");
      if (reqUrl.startsWith("/raw/")) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ version }));
      } else if (reqUrl.startsWith("/info/refs?") && archive) {
        const packet = `${archive.sha} refs/heads/main\0multi_ack\n`;
        const pktLen = (Buffer.byteLength(packet) + 4).toString(16).padStart(4, "0");
        res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
        res.end(`${pktLen}${packet}0000`);
      } else if (archive && reqUrl.includes("/tar.gz/") && reqUrl.endsWith(`/${archive.sha}`)) {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(archive.data);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise((resolve) => candidate.listen(0, "127.0.0.1", resolve));
    const boundPort = candidate.address().port;
    if (!FETCH_BAD_PORTS.has(boundPort) && boundPort !== REAL_LIVE_PORT) {
      server = candidate;
      port = boundPort;
      break;
    }
    await new Promise((resolve) => {
      candidate.close(resolve);
      candidate.closeAllConnections?.();
    });
  }

  assert.ok(server && port > 0, "Failed to bind safe loopback port for mock update server");
  onCleanup(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );
  return { url: `http://127.0.0.1:${port}`, requests };
}

async function startSidecarFromEntry({
  entryPath,
  swarmDir,
  baseEnv = process.env,
  extraEnv = {},
  token = crypto.randomBytes(12).toString("hex"),
  timeoutMs = 10000,
}) {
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
    const child = spawn(process.execPath, [entryPath], {
      cwd: path.dirname(entryPath),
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
        reject(new Error(`Isolated sidecar did not listen within ${timeoutMs}ms. stdout=${stdout} stderr=${stderr}`));
      }, timeoutMs);
      timer.unref();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        const m = stdout.match(/\[sidecar\]\s+listening on\s+127\.0\.0\.1:(\d+)\r?\n/);
        if (m) {
          clearTimeout(timer);
          resolve(Number.parseInt(m[1], 10));
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        exited = true;
        clearTimeout(timer);
        reject(new Error(`Isolated sidecar exited prematurely (code=${code}). stdout=${stdout} stderr=${stderr}`));
      });
    });

    child.on("close", () => {
      exited = true;
    });

    async function stopChild() {
      if (exited || !child.pid) return;
      const closed = new Promise((resolve) => {
        if (exited) return resolve();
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

    return {
      child,
      port,
      stopChild,
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    };
  }

  let instance = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = await spawnOnce();
    if (
      Number.isInteger(candidate.port) &&
      candidate.port > 0 &&
      candidate.port !== REAL_LIVE_PORT &&
      !FETCH_BAD_PORTS.has(candidate.port)
    ) {
      instance = candidate;
      break;
    }
    await candidate.stopChild();
  }
  assert.ok(instance, "Failed to bind safe port for isolated copy sidecar");

  const { child, port, stopChild } = instance;
  const baseUrl = `http://127.0.0.1:${port}`;

  function uiUrl(extraParams = {}) {
    const u = new URL(`${baseUrl}/`);
    if (token) u.searchParams.set("token", token);
    for (const [k, v] of Object.entries(extraParams)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async function fetchJson(p, opts = {}) {
    const { useToken = true, headers: customHeaders = {}, ...rest } = opts;
    const headers = new Headers(customHeaders);
    if (useToken && token && !headers.has("X-Sidecar-Token")) {
      headers.set("X-Sidecar-Token", token);
    }
    if (rest.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${baseUrl}${p.startsWith("/") ? p : `/${p}`}`, { ...rest, headers });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // ignore non-JSON
    }
    return { status: res.status, ok: res.ok, headers: res.headers, text, json };
  }

  return {
    port,
    baseUrl,
    token,
    pid: child.pid,
    uiUrl,
    fetchJson,
    logs: () => ({ stdout: instance.stdout, stderr: instance.stderr }),
    stop: stopChild,
  };
}

async function captureV26Screenshot(cdp, filename, { width, height }) {
  const outDir = String(process.env.EXTERNAL_SWARM_V26_SCREENSHOT_DIR || "").trim();
  if (!outDir) return null;
  fs.mkdirSync(outDir, { recursive: true });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await new Promise((r) => setTimeout(r, 180));
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const outPath = path.join(outDir, filename);
  fs.writeFileSync(outPath, Buffer.from(data, "base64"));
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return outPath;
}

test("v2.6 CDP UI: silent update detection, auto-surfacing update capsule, WCAG AA contrast, 320px/360px zero overflow, Providers manual check, and live same-port hot-swap reload", async (t) => {
  if (typeof WebSocket !== "function") {
    t.skip("Global WebSocket API unavailable on this Node.js version");
    return;
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    t.skip("No Chrome/Edge binary found for headless CDP test");
    return;
  }

  // Helper to measure effective WCAG contrast of an element against header background
  async function measureElementContrast(cdp, selector) {
    await new Promise((r) => setTimeout(r, 180));
    return cdp.evaluate(`(() => {
      const cvs = document.createElement("canvas");
      cvs.width = 1;
      cvs.height = 1;
      const ctx = cvs.getContext("2d", { willReadFrequently: true });
      const parseColor = (str) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "rgba(0, 0, 0, 0)";
        ctx.fillStyle = String(str || "");
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      };
      const blend = (fg, bg) => {
        const a = fg[3];
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
          1,
        ];
      };
      const lum = ([r, g, b]) => {
        const c = [r, g, b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      };
      const contrast = (c1, c2) => {
        const l1 = lum(c1);
        const l2 = lum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const hdr = document.querySelector("#view-board .header");
      const el = document.querySelector(${JSON.stringify(selector)});
      const hdrBg = parseColor(getComputedStyle(hdr).backgroundColor);
      const st = getComputedStyle(el);
      const opacity = Number(st.opacity || 1);
      const rawBg = parseColor(st.backgroundColor);
      const rawFg = parseColor(st.color);
      const effBg = blend([rawBg[0], rawBg[1], rawBg[2], rawBg[3] * opacity], hdrBg);
      const effFg = blend([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * opacity], effBg);
      return {
        display: st.display,
        contrast: Number(contrast(effFg, effBg).toFixed(2)),
      };
    })()`);
  }

  async function assertZeroOverflowV26(cdp, label) {
    const m = await cdp.evaluate(`(() => {
      const hdr = document.querySelector("#view-board .header");
      const btn = document.querySelector("#btn-update");
      const btnVisible = btn && !btn.classList.contains("hidden") && getComputedStyle(btn).display !== "none";
      const hdrRect = hdr ? hdr.getBoundingClientRect() : null;
      const btnRect = btnVisible ? btn.getBoundingClientRect() : null;
      return {
        docSw: document.documentElement.scrollWidth,
        docCw: document.documentElement.clientWidth,
        hdrSw: hdr ? hdr.scrollWidth : 0,
        hdrCw: hdr ? hdr.clientWidth : 0,
        btnRight: btnRect ? Math.round(btnRect.right) : 0,
        hdrRight: hdrRect ? Math.round(hdrRect.right) : 0,
      };
    })()`);
    assert.ok(m.docSw <= m.docCw, `Document overflow in ${label}: scrollWidth=${m.docSw} > clientWidth=${m.docCw}`);
    assert.ok(m.hdrSw <= m.hdrCw, `Header overflow in ${label}: scrollWidth=${m.hdrSw} > clientWidth=${m.hdrCw}`);
    if (m.btnRight > 0) {
      assert.ok(m.btnRight <= m.hdrRight + 1, `Update pill clipped in ${label}: btnRight=${m.btnRight} > hdrRight=${m.hdrRight}`);
    }
  }

  // -------------------------------------------------------------------------
  // Phase 1: No-update / default disabled state — strict zero visual noise
  // -------------------------------------------------------------------------
  const sbQuiet = createIsolatedConfigEnv("ext-swarm-v26-quiet-");
  const onCleanupQuiet = withCleanup(t, sbQuiet);
  const claudeBin = createVersionedCliStub(sbQuiet.binDir, "claude", { version: "2.2.0", agent: "claude", responseText: "OK" });
  const codexBin = createVersionedCliStub(sbQuiet.binDir, "codex", { version: "0.180.0", agent: "codex", responseText: "OK" });
  const grokBin = createVersionedCliStub(sbQuiet.binDir, "grok", { version: "1.0.106", agent: "claude", responseText: "OK" });

  seedRunMetaAndEvents(sbQuiet.runsDir, {
    runId: "v26_quiet_active",
    agent: "codex",
    model: "gpt-6.2-sol",
    resolvedModel: "gpt-6.2-sol",
    effort: "xhigh",
    serviceTier: "fast",
    caller: "antigravity",
    title: "Verify v2.6.0 sidecar launcher & hot-swap",
    status: "running",
    pid: process.pid,
    finishedAt: null,
    lastEvent: "Running offline loopback integration checks...",
  });
  seedRunMetaAndEvents(sbQuiet.runsDir, {
    runId: "v26_quiet_done",
    agent: "claude",
    model: "claude-opus-4-6",
    resolvedModel: "claude-opus-4-6",
    caller: "antigravity",
    title: "Architecture review: zero-dependency updater",
    status: "done",
    lastEvent: "All 8 P0 invariants verified with 0 regressions.",
  });

  const quietSidecar = await startSidecar({
    swarmDir: sbQuiet.swarmDir,
    baseEnv: sbQuiet.env,
    extraEnv: { CLAUDE_BIN: claudeBin, CODEX_BIN: codexBin, GROK_BIN: grokBin },
  });
  onCleanupQuiet(() => quietSidecar.stop());

  const cdp = await launchCdp({ url: quietSidecar.uiUrl(), width: 1000, height: 820 });
  onCleanupQuiet(() => cdp.close());

  await cdp.waitForSelector("#runs-list .run-card");
  await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": "#181a1f" } } });
  await cdp.waitForFunction(() => document.documentElement.dataset.theme === "dark");

  const quietBtnState = await cdp.evaluate(`(() => {
    const btn = document.querySelector("#btn-update");
    return {
      exists: Boolean(btn),
      hasHidden: Boolean(btn?.classList.contains("hidden")),
      display: btn ? getComputedStyle(btn).display : null,
      text: btn?.textContent?.trim() || "",
    };
  })()`);
  assert.equal(quietBtnState.exists, true);
  assert.equal(quietBtnState.hasHidden, true, "#btn-update must stay .hidden when update check is disabled/no update");
  assert.equal(quietBtnState.display, "none", "#btn-update must have display:none when no update is available");
  assert.equal(quietBtnState.text, "");

  // Screenshot 1: Dark no-update overview proving zero visual noise
  await captureV26Screenshot(cdp, "v26_1_dark_no_update.png", { width: 1000, height: 820 });

  for (const [vw, vh] of [[360, 720], [320, 640]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#181a1f"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      await assertZeroOverflowV26(cdp, `${vw}x${vh}/${theme}/no-update`);
    }
  }
  cdp.assertNoRuntimeErrors();

  // -------------------------------------------------------------------------
  // Phase 2: Loopback mock v9.9.9 update source on isolated plugin copy
  // -------------------------------------------------------------------------
  const sbUp = createIsolatedConfigEnv("ext-swarm-v26-upgrade-");
  onCleanupQuiet(() => sbUp.cleanup());

  const pluginCopy = copyIsolatedPluginForV26Test(sbUp, "plugin-copy");
  const archive = buildV26UpgradeArchive(sbUp, pluginCopy, "9.9.9");
  const mockServer = await startLoopbackUpdateMockServer(onCleanupQuiet, { version: "9.9.9", archive });

  seedRunMetaAndEvents(sbUp.runsDir, {
    runId: "v26_up_active",
    agent: "codex",
    model: "gpt-6.2-sol",
    resolvedModel: "gpt-6.2-sol",
    effort: "xhigh",
    serviceTier: "fast",
    caller: "antigravity",
    title: "Build v2.6.0 silent update & hot-swap UI",
    status: "running",
    pid: process.pid,
    finishedAt: null,
    lastEvent: "Verifying same-port hot-swap state machine...",
  });
  seedRunMetaAndEvents(sbUp.runsDir, {
    runId: "v26_up_done",
    agent: "grok",
    model: "grok-4.7",
    resolvedModel: "grok-4.7",
    caller: "antigravity",
    title: "Cross-check WCAG AA contrast across themes",
    status: "done",
    lastEvent: "Dark and light palettes verified >= 4.5:1.",
  });

  const upSidecar = await startSidecarFromEntry({
    entryPath: path.join(pluginCopy, "sidecars/board/main.mjs"),
    swarmDir: sbUp.swarmDir,
    baseEnv: sbUp.env,
    extraEnv: {
      CLAUDE_BIN: claudeBin,
      CODEX_BIN: codexBin,
      GROK_BIN: grokBin,
      EXTERNAL_SWARM_UPDATE_CHECK: "1",
      EXTERNAL_SWARM_UPDATE_NO_RESTART: "0",
      EXTERNAL_SWARM_UPDATE_TEST_BASE_URL: mockServer.url,
    },
  });
  onCleanupQuiet(() => upSidecar.stop());

  const initialCap = (await upSidecar.fetchJson("/api/capabilities")).json;
  assert.equal(initialCap?.version, "2.6.0");
  assert.ok(typeof initialCap?.bootId === "string" && initialCap.bootId.length > 0);
  const initialBootId = initialCap.bootId;

  await cdp.resize(1000, 820);
  await cdp.navigate(upSidecar.uiUrl());
  await cdp.waitForSelector("#runs-list .run-card");
  await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": "#181a1f" } } });
  await cdp.waitForFunction(() => document.documentElement.dataset.theme === "dark");

  // Wait for background update check to push data.update via /api/runs -> #btn-update auto-surfaces WITHOUT manual reload!
  await cdp.waitForFunction(
    () => {
      const btn = document.querySelector("#btn-update");
      return btn && !btn.classList.contains("hidden") && btn.textContent.includes("v9.9.9");
    },
    12000,
  );

  const surfacedBtn = await cdp.evaluate(`(() => {
    const btn = document.querySelector("#btn-update");
    return {
      text: btn.textContent.trim(),
      state: btn.dataset.updateState || "",
      title: btn.getAttribute("title") || "",
      disabled: btn.disabled,
    };
  })()`);
  assert.equal(surfacedBtn.text, "↑ v9.9.9 Update");
  assert.equal(surfacedBtn.state, "available");
  assert.match(surfacedBtn.title, /v9\.9\.9/);
  assert.equal(surfacedBtn.disabled, false);

  // Measure WCAG AA contrast (>= 4.5:1) for #btn-update in BOTH Dark & Light themes
  for (const [theme, bg] of [["dark", "#181a1f"], ["light", "#f7f7f8"]]) {
    await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
    await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
    const metrics = await measureElementContrast(cdp, "#btn-update");
    assert.notEqual(metrics.display, "none");
    assert.ok(
      metrics.contrast >= 4.5,
      `#btn-update contrast in ${theme} must be >= 4.5:1 (got ${metrics.contrast})`,
    );
  }

  // Strict zero horizontal overflow across 320x640 & 360x720 in Dark & Light with #btn-update visible
  for (const [vw, vh] of [[320, 640], [360, 720]]) {
    await cdp.resize(vw, vh);
    for (const [theme, bg] of [["dark", "#181a1f"], ["light", "#f7f7f8"]]) {
      await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": bg } } });
      await cdp.waitForFunction(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`);
      await assertZeroOverflowV26(cdp, `${vw}x${vh}/${theme}/update-available`);
    }
  }

  // Screenshot 3: Light 360px narrow pane with visible update capsule and zero horizontal overflow
  await captureV26Screenshot(cdp, "v26_3_light_360_update_pill.png", { width: 360, height: 720 });

  // Providers modal manual update section + Check updates (and throttle handling)
  await cdp.resize(1000, 820);
  await cdp.postMessage({ type: "theme-change", payload: { cssVariables: { "--background": "#181a1f" } } });
  await cdp.waitForFunction(() => document.documentElement.dataset.theme === "dark");

  await cdp.click("#btn-providers");
  await cdp.waitForSelector("#providers-modal");
  await cdp.waitForSelector("#providers-update-section");

  await cdp.evaluate(`document.querySelector("#providers-update-section")?.scrollIntoView({ block: "end" })`);

  const modalUpdateInfo = await cdp.evaluate(`({
    version: document.querySelector('[data-testid="providers-update-version"]')?.textContent?.trim() || "",
    mode: document.querySelector('[data-testid="providers-update-mode"]')?.textContent?.trim() || "",
    status: document.querySelector('[data-testid="providers-update-status"]')?.textContent?.trim() || "",
    checkBtnText: document.querySelector('[data-testid="providers-check-updates"]')?.textContent?.trim() || "",
    applyBtnText: document.querySelector('[data-testid="providers-apply-update"]')?.textContent?.trim() || "",
  })`);
  assert.equal(modalUpdateInfo.version, "v2.6.0");
  assert.equal(modalUpdateInfo.mode, "copy");
  assert.match(modalUpdateInfo.status, /v9\.9\.9 available/i);
  assert.equal(modalUpdateInfo.checkBtnText, "Check updates");
  assert.equal(modalUpdateInfo.applyBtnText, "Update to v9.9.9");

  // Click Check updates -> runs POST /api/update/check, then click again -> handles throttled: true gracefully
  await cdp.click('[data-testid="providers-check-updates"]');
  await cdp.waitForFunction(
    () => {
      const btn = document.querySelector('[data-testid="providers-check-updates"]');
      return btn && !btn.disabled && btn.textContent.trim() === "Check updates";
    },
    8000,
  );
  await cdp.click('[data-testid="providers-check-updates"]');
  await cdp.waitForFunction(
    () => (document.querySelector("#toast")?.textContent || "").includes("Checked recently"),
    5000,
  );

  // Screenshot 2: Dark update capsule + Providers modal update card (hide transient throttle toast first)
  await cdp.evaluate(`(() => {
    document.querySelector("#toast")?.classList.add("hidden");
    document.querySelector("#providers-update-section")?.scrollIntoView({ block: "end" });
  })()`);
  await captureV26Screenshot(cdp, "v26_2_dark_update_pill_and_modal.png", { width: 1000, height: 820 });

  await cdp.click("#btn-providers-close");
  await cdp.waitForFunction(() => document.querySelector("#providers-modal").classList.contains("hidden"));

  // -------------------------------------------------------------------------
  // Phase 3: Click #btn-update -> apply on disk -> same-port launcher hot-swap
  //          -> auto-reload -> ✓ Updated to v9.9.9 toast + ack -> pill hides!
  // -------------------------------------------------------------------------
  await cdp.evaluate(`(() => { window.__beforeV26HotSwap = true; })()`);
  await cdp.click("#btn-update");

  // Wait for automatic page reload on the upgraded worker (window.__beforeV26HotSwap cleared by reload!)
  await cdp.waitForFunction(
    () => window.__beforeV26HotSwap === undefined && document.readyState === "complete",
    20000,
  );

  // New page should surface the one-time ✓ Updated to v9.9.9 receipt toast
  await cdp.waitForFunction(
    () => {
      const toastEl = document.querySelector("#toast");
      return toastEl && !toastEl.classList.contains("hidden") && toastEl.textContent.includes("✓ Updated to v9.9.9");
    },
    10000,
  );
  const updatedToastText = await cdp.text("#toast");
  assert.match(updatedToastText || "", /✓ Updated to v9\.9\.9/);

  // Receipt must be consumed via POST /api/update/ack, capabilities upgraded to 9.9.9 with new bootId, and #btn-update hidden!
  const postCap = await waitForCondition(
    async () => {
      const r = await upSidecar.fetchJson("/api/capabilities");
      if (r.status === 200 && r.json?.version === "9.9.9" && r.json?.updateResult === null) {
        return r.json;
      }
      return null;
    },
    { timeoutMs: 10000, label: "upgraded worker capabilities with acked updateResult" },
  );
  assert.notEqual(postCap.bootId, initialBootId, "Hot-swapped worker must have a new bootId");
  assert.equal(postCap.version, "9.9.9");
  assert.equal(postCap.updateResult, null, "POST /api/update/ack must consume one-time updateResult");

  const diskPkg = JSON.parse(fs.readFileSync(path.join(pluginCopy, "package.json"), "utf8"));
  assert.equal(diskPkg.version, "9.9.9", "Isolated plugin copy must be upgraded on disk");

  const postBtnState = await cdp.evaluate(`(() => {
    const btn = document.querySelector("#btn-update");
    return {
      hasHidden: Boolean(btn?.classList.contains("hidden")),
      display: btn ? getComputedStyle(btn).display : null,
    };
  })()`);
  assert.equal(postBtnState.hasHidden, true, "#btn-update must re-hide after upgrade completes");
  assert.equal(postBtnState.display, "none");

  assert.equal(await cdp.evaluate("window.__xss_v26"), undefined);
  cdp.assertNoRuntimeErrors();
});
