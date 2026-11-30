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
import { createCliStub, createIsolatedConfigEnv } from "../e2e/helpers/env.mjs";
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
  assert.equal(cap.json?.version, "2.2.0", "capabilities.version must match unified v2.2.0 release");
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

  const sidecar = await startSidecar({
    swarmDir: sb.swarmDir,
    baseEnv: sb.env,
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 1000, height: 820 });
  onCleanup(() => cdp.close());

  // 1. Spawn Modal: Model datalist dynamically updates per agent + Git Worktree checkbox
  await cdp.waitForSelector("#runs-list .run-card");
  await cdp.click("#btn-spawn");
  await cdp.waitForSelector("#spawn-modal");

  const claudeDatalist = await cdp.evaluate(`({
    listAttr: document.querySelector('#spawn-model')?.getAttribute('list'),
    options: [...document.querySelectorAll('#spawn-model-list option')].map((o) => o.value),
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

  // Default density is Detailed -> shows tool and think events
  const detailedCheck = await cdp.evaluate(`({
    detailedOn: document.querySelector('#detail-density-toggle [data-density="detailed"]').classList.contains('on'),
    timelineText: document.querySelector('#timeline').textContent,
    collapsibleRows: [...document.querySelectorAll('#timeline .ev-row.ev-collapsible')].map((row) => ({
      badge: row.querySelector('.ev-badge')?.textContent?.trim(),
      preview: row.querySelector('.ev-cmd-preview')?.textContent?.trim(),
      expanded: row.querySelector('.ev-cmd-toggle')?.getAttribute('aria-expanded'),
      detailHidden: Boolean(row.querySelector('.ev-cmd-detail')?.hidden),
      exitPill: row.querySelector('.ev-cmd-pill.ok, .ev-cmd-pill.err')?.textContent?.trim() || '',
      linesPill: row.querySelector('.ev-cmd-pill.lines')?.textContent?.trim() || '',
    })),
    toggleAllLabel: document.querySelector('#btn-toggle-all-tools')?.textContent?.trim(),
    toggleAllVisible: !document.querySelector('#btn-toggle-all-tools')?.classList.contains('hidden'),
  })`);
  assert.equal(detailedCheck.detailedOn, true);
  assert.match(detailedCheck.timelineText, /Internal hidden reasoning chatter/);
  assert.match(detailedCheck.timelineText, /Read src\/index\.mjs/);
  assert.equal(detailedCheck.collapsibleRows.length, 4, "Expected 4 collapsible command/tool rows");
  assert.equal(detailedCheck.toggleAllVisible, true, "Expand tools button must be visible");
  assert.equal(detailedCheck.toggleAllLabel, "Expand tools");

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
  await cdp.evaluate(`document.querySelectorAll('#timeline .ev-row.ev-collapsible .ev-cmd-toggle')[1].click()`);
  const expandedCmdState = await cdp.evaluate(`(() => {
    const row = document.querySelectorAll('#timeline .ev-row.ev-collapsible')[1];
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
  await cdp.waitForFunction(() => document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length === 1);
  await cdp.click('.ev-filter[data-ev-filter="all"]');
  await cdp.waitForFunction(() => document.querySelectorAll('#timeline .ev-row.ev-collapsible').length === 4);
  const persistedAfterFilter = await cdp.evaluate(
    `document.querySelectorAll('#timeline .ev-row.ev-collapsible')[1].classList.contains('is-open')`,
  );
  assert.equal(persistedAfterFilter, true, "Expanded command state must persist across filter switch");

  // Expand all tools -> Collapse all tools
  await cdp.click("#btn-toggle-all-tools");
  const afterExpandAll = await cdp.evaluate(`({
    openCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length,
    btnText: document.querySelector('#btn-toggle-all-tools').textContent.trim(),
  })`);
  assert.equal(afterExpandAll.openCount, 4);
  assert.equal(afterExpandAll.btnText, "Collapse tools");

  await cdp.click("#btn-toggle-all-tools");
  const afterCollapseAll = await cdp.evaluate(`({
    openCount: document.querySelectorAll('#timeline .ev-row.ev-collapsible.is-open').length,
    btnText: document.querySelector('#btn-toggle-all-tools').textContent.trim(),
  })`);
  assert.equal(afterCollapseAll.openCount, 0);
  assert.equal(afterCollapseAll.btnText, "Expand tools");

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
  await cdp.evaluate(`document.querySelectorAll('#timeline .ev-row.ev-collapsible .ev-cmd-toggle')[1].click()`);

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
