import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
  askRunQuestion,
  createRun,
  readRun,
  updateRun,
} from "../../lib/store.mjs";
import { createManagedWorktree } from "../../lib/worktree.mjs";
import { findBrowserBin, launchCdp } from "../e2e/helpers/cdp.mjs";
import { waitForCondition } from "../e2e/helpers/cli.mjs";
import { createCliStub, createIsolatedConfigEnv, createNodeCliShim } from "../e2e/helpers/env.mjs";
import { startSidecar } from "../e2e/helpers/sidecar.mjs";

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
  assert.equal(cap.json?.version, "2.4.0", "capabilities.version must match unified v2.4.0 release");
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

function createVersionedCliStub(dir, name, { version = "2.5.3", ...stubOpts } = {}) {
  const innerBin = createCliStub(dir, `${name}-inner`, stubOpts);
  return createNodeCliShim(dir, name, `import { spawnSync } from "node:child_process";
import process from "node:process";
const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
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

test("v2.3 CDP UI: 6 brand SVG icons, provider strip filter mode, Harness MCP Unsync/Sync All, Check CLI/Live Test, DSH profiles, Diagnosis & Steer guard, Re-run & Spawn memory, and 320px/360px zero overflow", async (t) => {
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
  const missingMinimaxBin = path.join(sb.binDir, "nonexistent-mcode.cmd");

  // Seed runs covering all 6 providers, failed diagnosis run, and unreachable-steer active run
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
    },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 1000, height: 820 });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector("#provider-strip .provider-pill");
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 7);

  // 1. Verify SVG sprite & all 6 brand symbols + gradients + non-zero rendered <use> sizes
  const iconCheck = await cdp.evaluate(`(() => {
    const sprite = document.getElementById("sw-icon-sprite");
    const spriteStyle = sprite ? getComputedStyle(sprite) : null;
    const symbols = ["claude", "codex", "agy", "antigravity", "minimax", "dsh", "kimi"].map((id) =>
      Boolean(document.getElementById("sw-ic-" + id)),
    );
    const grads = ["sw-grad-agy", "sw-grad-minimax"].map((id) => Boolean(document.getElementById(id)));
    const stripIcons = ["claude", "codex", "agy", "minimax", "dsh", "kimi"].map((id) => {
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
    };
  })()`);

  assert.equal(iconCheck.hasSprite, true, "SVG sprite #sw-icon-sprite must be injected");
  assert.equal(iconCheck.spriteNotDisplayNone, true, "SVG sprite must NOT use display:none");
  assert.deepEqual(iconCheck.symbols, [true, true, true, true, true, true, true], "All 7 brand SVG symbols must exist");
  assert.deepEqual(iconCheck.grads, [true, true], "Brand linear gradients must exist");
  for (const item of iconCheck.stripIcons) {
    assert.equal(item.href, `#sw-ic-${item.id}`, `Provider strip icon href mismatch for ${item.id}`);
    assert.ok(item.w > 0 && item.h > 0, `Provider strip icon for ${item.id} must have non-zero size (${item.w}x${item.h})`);
  }
  assert.equal(iconCheck.antigravityCallerText, "via Antigravity", "Historical antigravity caller must not be relabeled AGY");
  assert.equal(iconCheck.antigravityCallerIcon, "#sw-ic-antigravity");
  assert.equal(iconCheck.agyCallerText, "via AGY CLI");
  assert.equal(iconCheck.agyCallerIcon, "#sw-ic-agy");

  // 1b. Verify Graph SVG renders brand <use> icons and MINIMAX node cleanly with zero NaN
  await cdp.click("#tabbtn-graph");
  await cdp.waitForFunction(() => document.querySelectorAll("#graph-svg [data-run-id]").length === 7);
  const graphCheck = await cdp.evaluate(`(() => {
    const html = document.querySelector("#graph-svg").outerHTML;
    const uses = [...document.querySelectorAll("#graph-svg .graph-agent-ico use")].map((u) => u.getAttribute("href"));
    const minimaxText = document.querySelector('#graph-svg [data-run-id="v23_minimax_child"] .node-agent')?.textContent?.trim();
    return { hasNaN: /NaN/.test(html), uses, minimaxText };
  })()`);
  assert.equal(graphCheck.hasNaN, false, "Graph SVG must not contain NaN");
  assert.equal(graphCheck.minimaxText, "MINIMAX");
  for (const id of ["claude", "codex", "agy", "minimax", "dsh", "kimi"]) {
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
  assert.match(filterStateOverview.providersAriaLabel, /6\/6/, "Clicking #provider-strip MUST NOT globally disable codex");
  assert.match(filterStateOverview.providersTitle, /6\/6/, "Header providers button title must show 6/6 active");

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

  // Clear filter from banner restores all 7 nodes across Graph & Overview
  await cdp.click('[data-testid="agent-filter-banner-clear"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#graph-svg [data-run-id]").length === 7);
  await cdp.click("#tabbtn-overview");
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 7);

  // Clicking same pill twice toggles filter on then off
  await cdp.click('[data-testid="provider-strip-kimi"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 2);
  await cdp.click('[data-testid="provider-strip-kimi"]');
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 7);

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
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 8);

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
  assert.equal(modalInitial.count, 6);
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
  assert.match(headerAfterDisable.ariaLabel, /5\/6/, "Header providers aria-label must reflect 5/6 after disabling kimi");
  assert.match(headerAfterDisable.title, /5\/6/, "Header providers title must reflect 5/6 after disabling kimi");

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
  await cdp.waitForFunction(() => document.querySelectorAll("#runs-list .run-card").length === 8);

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
  assert.match(headerBrandCheck.providersAria, /6\/6/);
  assert.match(headerBrandCheck.providersTitle, /6\/6/);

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
