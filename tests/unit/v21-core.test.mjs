import assert from "node:assert/strict";
import { isolateHostContextEnv } from "../e2e/helpers/env.mjs";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  FALLBACK_CLAUDE_MODELS,
  FALLBACK_CODEX_MODELS,
  discoverLocalModels,
} from "../../lib/models.mjs";
import {
  findClaudeBin,
  findCodexBin,
  findProviderBin,
  getRunsDir,
  getSwarmRoot,
} from "../../lib/paths.mjs";
import {
  archiveExternalSwarmCodexThreads,
  buildClaudeInvocation,
  buildCodexAppServerInvocation,
  buildCodexInvocation,
  buildMcpInjectionArgs,
  detectLiveSteerProtocol,
  discoverHostMcpServers,
  followUpRun,
  formatClaudeAutocompactArg,
  formatContextBadge,
  normalizeClaudeModelForContext,
  spawnRun,
  steerRun,
} from "../../lib/runner.mjs";
import * as store from "../../lib/store.mjs";
import {
  cleanupManagedWorktree,
  createManagedWorktree,
  inspectChangedFiles,
  isGitRepo,
} from "../../lib/worktree.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");

function makeTempDir(t, prefix = "ext-swarm-v21-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });
  return dir;
}

function realpathNative(p) {
  return (fs.realpathSync.native || fs.realpathSync)(p);
}

function runGit(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  runGit(repoDir, ["config", "user.name", "Swarm Test"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Temp Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.txt"), "initial\n", "utf8");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "initial commit"]);
}

function makeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o755);
  }
}

function createMockCli(dir, name, jsBody) {
  const jsPath = path.join(dir, `${name}.impl.mjs`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${name}.cmd`);
    makeExecutable(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`,
    );
    return cmdPath;
  }
  const shPath = path.join(dir, name);
  makeExecutable(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`,
  );
  return shPath;
}

// ---------------------------------------------------------------------------
// 1. Git Worktree module (lib/worktree.mjs)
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

test("v2.1 worktree: isGitRepo, createManagedWorktree, inspectChangedFiles, and cleanupManagedWorktree", (t) => {
  const root = makeTempDir(t, "wt-core-");
  const repoDir = path.join(root, "repo");
  const nonGitDir = path.join(root, "plain");
  const swarmRoot = path.join(root, "swarm");
  fs.mkdirSync(nonGitDir, { recursive: true });
  initTempGitRepo(repoDir);

  const subDir = path.join(repoDir, "src");
  fs.mkdirSync(subDir, { recursive: true });

  // isGitRepo checks (never throws)
  assert.equal(isGitRepo(repoDir), true);
  assert.equal(isGitRepo(subDir), true);
  assert.equal(isGitRepo(nonGitDir), false);
  assert.equal(isGitRepo(path.join(root, "does-not-exist")), false);
  assert.equal(isGitRepo(""), false);
  assert.equal(isGitRepo(null), false);

  // inspectChangedFiles on non-git and clean repo
  assert.deepEqual(inspectChangedFiles(nonGitDir), {
    isGit: false,
    files: [],
    summary: "",
  });
  const cleanInspect = inspectChangedFiles(repoDir);
  assert.equal(cleanInspect.isGit, true);
  assert.deepEqual(cleanInspect.files, []);
  assert.ok(cleanInspect.summary.length > 0);

  // Validation rejections
  const badId = createManagedWorktree({
    repoDir,
    runId: "../escape",
    swarmRoot,
  });
  assert.equal(badId.ok, false);
  assert.match(badId.error, /Invalid runId/i);

  const badPrefix = createManagedWorktree({
    repoDir,
    runId: "20261127000001-claude-wt01",
    swarmRoot,
    branchPrefix: "--evil",
  });
  assert.equal(badPrefix.ok, false);
  assert.match(badPrefix.error, /Invalid branchPrefix/i);

  const nonGitCreate = createManagedWorktree({
    repoDir: nonGitDir,
    runId: "20261127000001-claude-wt01",
    swarmRoot,
  });
  assert.equal(nonGitCreate.ok, false);

  // Reject swarmRoot placed inside repoDir
  const insideRepoCreate = createManagedWorktree({
    repoDir,
    runId: "20261127000001-claude-wt02",
    swarmRoot: path.join(repoDir, ".nested-swarm"),
  });
  assert.equal(insideRepoCreate.ok, false);
  assert.match(insideRepoCreate.error, /inside the target repository/i);

  // Create managed worktree from subdir of git repo
  const runId = "20261127000001-claude-wt10";
  const created = createManagedWorktree({
    repoDir: subDir,
    runId,
    swarmRoot,
  });
  assert.equal(created.ok, true, created.error);
  assert.equal(created.branch, `ext-swarm/${runId}`);
  assert.ok(created.baseBranch.length > 0);
  assert.equal(
    path.resolve(created.worktreePath),
    path.resolve(swarmRoot, "worktrees", runId),
  );
  assert.equal(fs.existsSync(created.worktreePath), true);
  assert.equal(
    runGit(created.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    created.branch,
  );

  // Edit files inside worktree -> original repo remains clean, inspectChangedFiles detects M / A / ??
  fs.writeFileSync(path.join(created.worktreePath, "app.txt"), "modified\n", "utf8");
  fs.writeFileSync(path.join(created.worktreePath, "new-untracked.txt"), "hi\n", "utf8");
  fs.writeFileSync(path.join(created.worktreePath, "staged.txt"), "staged\n", "utf8");
  runGit(created.worktreePath, ["add", "staged.txt"]);

  assert.deepEqual(inspectChangedFiles(repoDir).files, []);
  const dirty = inspectChangedFiles(created.worktreePath);
  assert.equal(dirty.isGit, true);
  assert.equal(dirty.files.length, 3);
  assert.ok(dirty.files.some((f) => f.status === "M" && f.path === "app.txt"));
  assert.ok(dirty.files.some((f) => f.status === "A" && f.path === "staged.txt"));
  assert.ok(dirty.files.some((f) => f.status === "??" && f.path === "new-untracked.txt"));
  assert.match(dirty.summary, /3 files changed/);

  // Limit option caps returned files
  const limited = inspectChangedFiles(created.worktreePath, { limit: 1 });
  assert.equal(limited.files.length, 1);
  assert.match(limited.summary, /showing 1/);

  // Cleanup refuses path outside managed worktrees dir
  const refused = cleanupManagedWorktree({
    repoRoot: created.repoRoot,
    worktreePath: repoDir,
    branch: created.branch,
    swarmRoot,
    force: true,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.removedWorktree, false);
  assert.equal(refused.deletedBranch, false);
  assert.match(refused.reason, /outside managed worktrees/i);

  // Cleanup without force refuses dirty worktree
  const refusedDirty = cleanupManagedWorktree({
    repoRoot: created.repoRoot,
    worktreePath: created.worktreePath,
    branch: created.branch,
    swarmRoot,
    force: false,
  });
  assert.equal(refusedDirty.ok, false);
  assert.equal(refusedDirty.removedWorktree, false);
  assert.equal(fs.existsSync(created.worktreePath), true);

  // Cleanup with force removes dirty worktree and deletes managed branch
  const cleanedForce = cleanupManagedWorktree({
    repoRoot: created.repoRoot,
    worktreePath: created.worktreePath,
    branch: created.branch,
    swarmRoot,
    force: true,
  });
  assert.equal(cleanedForce.ok, true, cleanedForce.reason);
  assert.equal(cleanedForce.removedWorktree, true);
  assert.equal(cleanedForce.deletedBranch, true);
  assert.equal(fs.existsSync(created.worktreePath), false);

  // Clean worktree with no changes cleans up cleanly with force=false
  const runIdClean = "20261127000002-codex-wt11";
  const createdClean = createManagedWorktree({
    repoDir,
    runId: runIdClean,
    swarmRoot,
  });
  assert.equal(createdClean.ok, true, createdClean.error);
  const cleanedNormal = cleanupManagedWorktree({
    repoRoot: createdClean.repoRoot,
    worktreePath: createdClean.worktreePath,
    branch: createdClean.branch,
    swarmRoot,
    force: false,
  });
  assert.equal(cleanedNormal.ok, true, cleanedNormal.reason);
  assert.equal(cleanedNormal.removedWorktree, true);
  assert.equal(cleanedNormal.deletedBranch, true);
  assert.equal(fs.existsSync(createdClean.worktreePath), false);
});

// ---------------------------------------------------------------------------
// 2. Local model discovery (lib/models.mjs)
// ---------------------------------------------------------------------------
test("v2.1 models: discoverLocalModels parses Codex TOML/catalog and Claude settings safely", (t) => {
  const root = makeTempDir(t, "models-");
  const homeDir = path.join(root, "home");
  const codexDir = path.join(homeDir, ".codex");
  const claudeDir = path.join(homeDir, ".claude");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  // 1) Missing files -> fallback models, null defaults, never throws
  const emptyRes = discoverLocalModels({
    env: {},
    platform: process.platform,
    homeDir: path.join(root, "empty-home"),
  });
  assert.deepEqual(emptyRes.defaults, { claude: null, codex: null });
  assert.deepEqual(emptyRes.claude, FALLBACK_CLAUDE_MODELS);
  assert.deepEqual(emptyRes.codex, FALLBACK_CODEX_MODELS);

  // 2) Full Codex config + tilde catalog + Claude settings
  fs.writeFileSync(
    path.join(homeDir, "my-catalog.json"),
    JSON.stringify({
      models: [
        { slug: "codex-custom-alpha" },
        { id: "codex-custom-beta" },
        "gpt-5.4",
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexDir, "config.toml"),
    [
      "\uFEFF# Codex config",
      'note = """',
      "[not_a_section]",
      '"""',
      'model = "codex-primary-x"',
      'review_model = "codex-review-y"',
      'model_catalog_json = "~/my-catalog.json"',
      "",
      "[profiles.other]",
      'model = "ignored-profile-model"',
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(claudeDir, "settings.json"),
    JSON.stringify({
      model: "claude-opus-4-6-custom",
      availableModels: ["claude-sonnet-4-6", "claude-extra-1"],
    }),
    "utf8",
  );

  const discovered = discoverLocalModels({
    env: {},
    platform: process.platform,
    homeDir,
  });
  assert.equal(discovered.defaults.codex, "codex-primary-x");
  assert.equal(discovered.defaults.claude, "claude-opus-4-6-custom");
  assert.equal(discovered.codex[0], "codex-primary-x");
  assert.equal(discovered.codex[1], "codex-review-y");
  assert.ok(discovered.codex.includes("codex-custom-alpha"));
  assert.ok(discovered.codex.includes("codex-custom-beta"));
  assert.equal(discovered.codex.includes("ignored-profile-model"), false);
  // Deduplicated check
  assert.equal(new Set(discovered.codex).size, discovered.codex.length);
  assert.equal(discovered.claude[0], "claude-opus-4-6-custom");
  assert.ok(discovered.claude.includes("claude-extra-1"));
  assert.equal(new Set(discovered.claude).size, discovered.claude.length);

  // 3) Malformed configs never throw
  const brokenHome = path.join(root, "broken-home");
  fs.mkdirSync(path.join(brokenHome, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(brokenHome, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(brokenHome, ".codex", "config.toml"),
    'model = "unterminated\nmodel_catalog_json = "missing.json"',
    "utf8",
  );
  fs.writeFileSync(
    path.join(brokenHome, ".claude", "settings.json"),
    "{invalid json",
    "utf8",
  );
  const brokenRes = discoverLocalModels({
    env: {},
    platform: process.platform,
    homeDir: brokenHome,
  });
  assert.deepEqual(brokenRes.defaults, { claude: null, codex: null });
  assert.ok(brokenRes.claude.length > 0);
  assert.ok(brokenRes.codex.length > 0);
});

// ---------------------------------------------------------------------------
// 3. POSIX permissions & symlink protection (lib/store.mjs)
// ---------------------------------------------------------------------------
test("v2.1 store: POSIX permission hardening and symlink protection preserve OS ancestor symlinks", (t) => {
  const root = makeTempDir(t, "store-sec-");

  // A) Symlinked ancestor ABOVE swarmRoot (simulates macOS /var->/private/var, /tmp->/private/tmp)
  const realParent = path.join(root, "real-parent");
  const linkedParent = path.join(root, "linked-parent");
  fs.mkdirSync(realParent, { recursive: true });
  fs.symlinkSync(
    realParent,
    linkedParent,
    process.platform === "win32" ? "junction" : "dir",
  );

  const swarmViaLink = path.join(linkedParent, "swarm");
  const runsViaLink = path.join(swarmViaLink, "runs");
  const run = store.createRun({
    agent: "claude",
    title: "Ancestor Link Safe",
    prompt: "hello",
    runsDir: runsViaLink,
  });
  assert.ok(run.runId);
  assert.equal(
    store.readRun(run.runId, { reconcileStale: false, runsDir: runsViaLink })?.title,
    "Ancestor Link Safe",
  );
  store.appendEvent(run.runId, { kind: "note", label: "NOTE", text: "ok" }, { runsDir: runsViaLink });
  assert.equal(store.readRunEvents(run.runId, { runsDir: runsViaLink }).length, 1);
  const updatedSettings = store.updateSettings(
    { defaultTimeoutSec: 1800 },
    { swarmRoot: swarmViaLink, env: {} },
  );
  assert.equal(updatedSettings.defaultTimeoutSec, 1800);

  // On POSIX, verify 0o700 dir and 0o600 file permissions
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(runsViaLink).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store.runDir(run.runId, runsViaLink)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store.metaPath(run.runId, runsViaLink)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(store.eventsPath(run.runId, runsViaLink)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(swarmViaLink, "settings.json")).mode & 0o777, 0o600);
  }

  // B) Symlinked run directory INSIDE runsDir must be rejected
  const outsideDir = path.join(root, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideMeta = path.join(outsideDir, "meta.json");
  const outsideEvents = path.join(outsideDir, "events.jsonl");
  fs.writeFileSync(
    outsideMeta,
    JSON.stringify({ runId: "20261127000001-claude-link01", agent: "claude", status: "running" }),
    "utf8",
  );
  fs.writeFileSync(outsideEvents, '{"ts":1,"kind":"text","label":"M","text":"secret"}\n', "utf8");

  const symlinkRunId = "20261127000001-claude-link01";
  fs.symlinkSync(
    outsideDir,
    path.join(runsViaLink, symlinkRunId),
    process.platform === "win32" ? "junction" : "dir",
  );

  assert.equal(store.readRun(symlinkRunId, { reconcileStale: false, runsDir: runsViaLink }), null);
  assert.deepEqual(store.readRunEvents(symlinkRunId, { runsDir: runsViaLink }), []);
  assert.equal(store.countRunEvents(symlinkRunId, { runsDir: runsViaLink }), 0);
  assert.equal(
    store.appendEvent(symlinkRunId, { kind: "text", label: "M", text: "injected" }, { runsDir: runsViaLink }),
    null,
  );
  assert.throws(
    () => store.updateRun(symlinkRunId, { title: "hacked" }, { runsDir: runsViaLink }),
    /symlink/i,
  );
  assert.equal(fs.readFileSync(outsideEvents, "utf8").includes("injected"), false);
  assert.equal(
    store.listRuns({ reconcileStale: false, runsDir: runsViaLink }).some((r) => r.runId === symlinkRunId),
    false,
  );

  // C) Symlinked target file INSIDE runDir (meta.json / events.jsonl)
  const victimFile = path.join(root, "victim.json");
  fs.writeFileSync(victimFile, '{"secret":true}', "utf8");
  const fileLinkRunId = "20261127000002-claude-flink2";
  const fileLinkRunDir = path.join(runsViaLink, fileLinkRunId);
  fs.mkdirSync(fileLinkRunDir, { recursive: true });
  const metaLink = path.join(fileLinkRunDir, "meta.json");
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(victimFile, metaLink, "file");
    createdFileSymlink = true;
  } catch (err) {
    // Non-elevated Windows without Developer Mode returns EPERM for file symlinks
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) {
      throw err;
    }
  }
  if (createdFileSymlink) {
    assert.equal(store.readJsonSafe(metaLink), null);
    assert.equal(store.readRun(fileLinkRunId, { reconcileStale: false, runsDir: runsViaLink }), null);
    assert.throws(() => store.writeJsonAtomic(metaLink, { overwritten: true }), /symlink/i);
    assert.equal(fs.readFileSync(victimFile, "utf8"), '{"secret":true}');
  }
});

// ---------------------------------------------------------------------------
// 4. Interactive store APIs: note, ask/answer, waitForQuestionAnswer, waitForRuns,
//    markWorktreeCleaned, buildTreeMarkdown, summarizeRuns.needsInput
// ---------------------------------------------------------------------------
test("v2.1 store: appendRunNote, askRunQuestion, answerRunQuestion, waitForQuestionAnswer, and summarizeRuns.needsInput", async (t) => {
  const root = makeTempDir(t, "store-qa-");
  const runsDir = path.join(root, "runs");

  const run = store.createRun({
    agent: "claude",
    title: "Interactive Run",
    prompt: "Build feature",
    runsDir,
  });
  store.updateRun(run.runId, { status: "running", pid: process.pid }, { runsDir });

  // Defaults on createRun / normalizeRunMeta
  assert.equal(run.worktree, null);
  assert.deepEqual(run.changedFiles, []);
  assert.equal(run.pendingQuestion, null);
  assert.equal(run.needsInput, false);

  // appendRunNote
  const noteRes = store.appendRunNote(
    run.runId,
    { text: "Reached checkpoint 1", level: "milestone", label: "STEP" },
    { runsDir },
  );
  assert.equal(noteRes.ok, true);
  assert.equal(noteRes.run.eventCount, 1);
  assert.match(noteRes.run.lastEvent, /Reached checkpoint 1/);

  const warnRes = store.appendRunNote(
    run.runId,
    { text: "Slow response", level: "warn" },
    { runsDir },
  );
  assert.equal(warnRes.ok, true);
  const eventsAfterNotes = store.readRunEvents(run.runId, { runsDir });
  assert.equal(eventsAfterNotes[0].kind, "note");
  assert.equal(eventsAfterNotes[0].label, "STEP");
  assert.equal(eventsAfterNotes[1].kind, "warn");
  assert.equal(eventsAfterNotes[1].label, "NOTE");

  // askRunQuestion
  const askRes = store.askRunQuestion(
    run.runId,
    { prompt: "Deploy to staging?", choices: ["Yes", "No"] },
    { runsDir },
  );
  assert.equal(askRes.ok, true);
  assert.ok(askRes.question.id);
  assert.equal(askRes.question.prompt, "Deploy to staging?");
  assert.deepEqual(askRes.question.choices, ["Yes", "No"]);
  assert.equal(askRes.run.needsInput, true);
  assert.match(askRes.run.lastEvent, /^Needs input:/);

  // summarizeRuns counts needsInput on active runs only
  const sumActive = store.summarizeRuns([
    askRes.run,
    { status: "done", needsInput: true },
    { status: "running", needsInput: false },
  ]);
  assert.equal(sumActive.running, 2);
  assert.equal(sumActive.done, 1);
  assert.equal(sumActive.needsInput, 1);
  assert.equal(sumActive.total, 3);

  // Wrong questionId rejected
  const mismatch = store.answerRunQuestion(
    run.runId,
    { answer: "Yes", questionId: "q_wrong", answeredBy: "panel" },
    { runsDir },
  );
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason, /mismatch/i);

  // waitForQuestionAnswer resolves promptly when answered asynchronously
  const waitPromise = store.waitForQuestionAnswer(run.runId, askRes.question.id, {
    timeoutMs: 5000,
    runsDir,
  });
  setTimeout(() => {
    store.answerRunQuestion(
      run.runId,
      { answer: "Yes", questionId: askRes.question.id, answeredBy: "cli" },
      { runsDir },
    );
  }, 60);

  const waitRes = await waitPromise;
  assert.equal(waitRes.ok, true);
  assert.equal(waitRes.answered, true);
  assert.equal(waitRes.timedOut, false);
  assert.equal(waitRes.answer, "Yes");
  assert.equal(waitRes.run.needsInput, false);
  assert.equal(waitRes.run.pendingQuestion.answeredBy, "cli");

  // Double answer rejected
  const doubleAns = store.answerRunQuestion(
    run.runId,
    { answer: "No", answeredBy: "panel" },
    { runsDir },
  );
  assert.equal(doubleAns.ok, false);
  assert.match(doubleAns.reason, /already been answered/i);

  // waitForQuestionAnswer timeout case
  const ask2 = store.askRunQuestion(run.runId, { prompt: "Second question?" }, { runsDir });
  assert.equal(ask2.ok, true);
  const timedOutWait = await store.waitForQuestionAnswer(run.runId, ask2.question.id, {
    timeoutMs: 80,
    runsDir,
  });
  assert.equal(timedOutWait.ok, true);
  assert.equal(timedOutWait.answered, false);
  assert.equal(timedOutWait.timedOut, true);
  assert.equal(timedOutWait.answer, null);

  // waitForQuestionAnswer resolves early on AbortSignal
  const ac = new AbortController();
  const abortPromise = store.waitForQuestionAnswer(run.runId, ask2.question.id, {
    timeoutMs: 5000,
    runsDir,
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 50);
  const abortedWait = await abortPromise;
  assert.equal(abortedWait.ok, false);
  assert.equal(abortedWait.answered, false);
  assert.equal(abortedWait.timedOut, false);

  // waitForQuestionAnswer resolves early when run exits before answer
  const exitWaitPromise = store.waitForQuestionAnswer(run.runId, ask2.question.id, {
    timeoutMs: 5000,
    runsDir,
  });
  setTimeout(() => {
    store.updateRun(run.runId, { status: "done", finishedAt: Date.now() }, { runsDir });
  }, 60);
  const exitWait = await exitWaitPromise;
  assert.equal(exitWait.ok, false);
  assert.equal(exitWait.answered, false);
  assert.equal(exitWait.timedOut, false);
  assert.equal(exitWait.run.status, "done");
  assert.equal(exitWait.run.needsInput, false);
});

test("v2.1 store: waitForRuns supports mode=any (completion and needsInput), mode=all, timeout, and abort", async (t) => {
  const root = makeTempDir(t, "store-wait-runs-");
  const runsDir = path.join(root, "runs");

  const r1 = store.createRun({ agent: "claude", title: "Worker 1", prompt: "a", runsDir });
  const r2 = store.createRun({ agent: "codex", title: "Worker 2", prompt: "b", runsDir });
  store.updateRun(r1.runId, { status: "running", pid: process.pid }, { runsDir });
  store.updateRun(r2.runId, { status: "running", pid: process.pid }, { runsDir });

  // 1) mode="any" wakes up when r1 sets needsInput=true
  const waitNeedsInput = store.waitForRuns([r1.runId, r2.runId], {
    mode: "any",
    timeoutMs: 5000,
    runsDir,
  });
  setTimeout(() => {
    store.askRunQuestion(r1.runId, { prompt: "Pick A or B" }, { runsDir });
  }, 60);

  const resNeedsInput = await waitNeedsInput;
  assert.equal(resNeedsInput.ok, true);
  assert.equal(resNeedsInput.timedOut, false);
  assert.equal(resNeedsInput.completed.length, 0);
  assert.equal(resNeedsInput.needsInput.length, 1);
  assert.equal(resNeedsInput.needsInput[0].runId, r1.runId);
  assert.equal(resNeedsInput.pending.length, 2);

  // Answer r1 so it's no longer needsInput
  store.answerRunQuestion(r1.runId, { answer: "A" }, { runsDir });

  // 2) mode="any" wakes up as soon as r1 completes while r2 stays pending
  const waitAnyDone = store.waitForRuns([r1.runId, r2.runId], {
    mode: "any",
    timeoutMs: 5000,
    runsDir,
  });
  setTimeout(() => {
    store.updateRun(r1.runId, { status: "done", finishedAt: Date.now() }, { runsDir });
  }, 60);

  const resAnyDone = await waitAnyDone;
  assert.equal(resAnyDone.ok, true);
  assert.equal(resAnyDone.timedOut, false);
  assert.equal(resAnyDone.completed.length, 1);
  assert.equal(resAnyDone.completed[0].runId, r1.runId);
  assert.equal(resAnyDone.pending.length, 1);
  assert.equal(resAnyDone.pending[0].runId, r2.runId);

  // 3) mode="all" waits until r2 also finishes
  const waitAll = store.waitForRuns([r1.runId, r2.runId], {
    mode: "all",
    timeoutMs: 5000,
    runsDir,
  });
  setTimeout(() => {
    store.updateRun(r2.runId, { status: "failed", finishedAt: Date.now() }, { runsDir });
  }, 60);

  const resAll = await waitAll;
  assert.equal(resAll.ok, true);
  assert.equal(resAll.timedOut, false);
  assert.equal(resAll.completed.length, 2);
  assert.equal(resAll.pending.length, 0);

  // 4) Timeout & AbortSignal on active run
  const r3 = store.createRun({ agent: "claude", title: "Slow", prompt: "c", runsDir });
  store.updateRun(r3.runId, { status: "running", pid: process.pid }, { runsDir });

  const timedOut = await store.waitForRuns([r3.runId], {
    mode: "all",
    timeoutMs: 70,
    runsDir,
  });
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.pending.length, 1);

  const ac = new AbortController();
  const abortP = store.waitForRuns([r3.runId], {
    mode: "any",
    timeoutMs: 5000,
    runsDir,
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 50);
  const aborted = await abortP;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.timedOut, false);
});

test("v2.1 store: markWorktreeCleaned and buildTreeMarkdown generate complete tree report", (t) => {
  const root = makeTempDir(t, "store-md-");
  const runsDir = path.join(root, "runs");

  const parent = store.createRun({
    agent: "claude",
    mode: "write",
    model: "claude-opus-4-6",
    title: "Parent Feature",
    prompt: "Implement feature",
    worktree: {
      path: path.join(root, "worktrees", "p1"),
      branch: "ext-swarm/p1",
      baseBranch: "main",
      repoRoot: path.join(root, "repo"),
      managed: true,
      cleaned: false,
    },
    runsDir,
  });
  store.updateRun(
    parent.runId,
    {
      status: "done",
      finishedAt: Date.now(),
      durationMs: 2500,
      costUsd: 0.015,
      usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 300, reasoningTokens: 0 },
      changedFiles: [
        { status: "M", path: "lib/store.mjs" },
        { status: "??", path: "lib/worktree.mjs" },
      ],
      finalTextPreview: "Feature implemented.",
    },
    { runsDir },
  );
  store.appendEvent(
    parent.runId,
    { kind: "final", label: "DONE", text: "Feature implemented in full." },
    { runsDir },
  );

  const cleanRes = store.markWorktreeCleaned(parent.runId, { runsDir });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.run.worktree.cleaned, true);
  // Idempotent second call
  const cleanAgain = store.markWorktreeCleaned(parent.runId, { runsDir });
  assert.equal(cleanAgain.ok, true);

  const child = store.createRun({
    agent: "codex",
    mode: "review",
    title: "Child Review",
    prompt: "Review diff",
    parentRunId: parent.runId,
    runsDir,
  });
  store.updateRun(child.runId, { status: "running", pid: process.pid }, { runsDir });
  store.askRunQuestion(child.runId, { prompt: "Approve edge case?", choices: ["Yes", "No"] }, { runsDir });
  store.answerRunQuestion(child.runId, { answer: "Yes", answeredBy: "panel" }, { runsDir });
  store.updateRun(
    child.runId,
    {
      status: "done",
      finishedAt: Date.now(),
      durationMs: 1200,
      finalTextPreview: "Looks solid.",
    },
    { runsDir },
  );

  const md = store.buildTreeMarkdown(parent.runId, { runsDir, maxEventsPerRun: 20 });
  assert.ok(md.includes("# External Swarm Report: Parent Feature"));
  assert.ok(md.includes(`## Parent Feature (\`${parent.runId}\`)`));
  assert.ok(md.includes(`### Child Review (\`${child.runId}\`)`));
  assert.ok(md.includes("ext-swarm/p1"));
  assert.ok(md.includes("Cleaned: yes"));
  assert.ok(md.includes("`M` `lib/store.mjs`"));
  assert.ok(md.includes("`??` `lib/worktree.mjs`"));
  assert.ok(md.includes("Feature implemented in full."));
  assert.ok(md.includes("Approve edge case?"));
  assert.ok(md.includes("Answer (panel): Yes"));

  assert.equal(store.buildTreeMarkdown("nonexistent_run_0001", { runsDir }), "");
  assert.equal(store.buildTreeMarkdown("../bad", { runsDir }), "");
});

// ---------------------------------------------------------------------------
// 5. Runner v2.1 integration: CLAUDE_MCP_ALLOWED_TOOLS, spawnRun({ worktree: true }),
//    changedFiles capture, and followUpRun worktree reuse
// ---------------------------------------------------------------------------
test("v2.1 runner: MCP allowedTools includes wait/note/ask and spawnRun/followUpRun integrate managed git worktrees", async (t) => {
  const root = makeTempDir(t, "runner-v21-");
  const repoDir = path.join(root, "repo");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const binDir = path.join(root, "bin");
  const mockMcp = path.join(root, "mcp-server.mjs");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(mockMcp, "// stub\n", "utf8");
  initTempGitRepo(repoDir);

  // 1) Verify CLAUDE_MCP_ALLOWED_TOOLS includes all 3 new tools
  const mcpArgs = buildMcpInjectionArgs("claude", {
    mcpServerPath: mockMcp,
    swarmRoot,
  });
  const allowedTools = mcpArgs[mcpArgs.indexOf("--allowedTools") + 1].split(",");
  for (const tool of [
    "mcp__external_swarm__external_swarm_wait",
    "mcp__external_swarm__external_swarm_note",
    "mcp__external_swarm__external_swarm_ask",
  ]) {
    assert.ok(allowedTools.includes(tool), `Missing ${tool} in CLAUDE_MCP_ALLOWED_TOOLS`);
  }
  const readonlyInv = buildClaudeInvocation({
    bin: "claude",
    mode: "readonly",
    prompt: "check",
    mcpContext: { mcpServerPath: mockMcp, swarmRoot },
  });
  const readonlyAllowed =
    readonlyInv.args[readonlyInv.args.indexOf("--allowedTools") + 1].split(",");
  assert.ok(readonlyAllowed.includes("mcp__external_swarm__external_swarm_wait"));
  assert.ok(readonlyAllowed.includes("mcp__external_swarm__external_swarm_note"));
  assert.ok(readonlyAllowed.includes("mcp__external_swarm__external_swarm_ask"));

  // 2) Mock Claude CLI that writes a file inside its process.cwd() and echoes cwd
  const mockClaudeBin = createMockCli(
    binDir,
    "claude",
    `
import fs from "node:fs";
import path from "node:path";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8").trim();
const match = prompt.match(/WRITE:([A-Za-z0-9._-]+)/);
if (match) {
  fs.writeFileSync(path.join(process.cwd(), match[1]), "written-by-mock\\n", "utf8");
}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-wt-01" }));
console.log(JSON.stringify({
  type: "assistant",
  message: { model: "claude-mock", content: [{ type: "text", text: JSON.stringify({ cwd: process.cwd() }) }] },
}));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  const baseEnv = {
    ...sandboxEnv(),
    AGY_SWARM_CONSOLE_DIR: swarmRoot,
    CLAUDE_BIN: mockClaudeBin,
  };

  // Non-git dir with worktree: true rejects cleanly
  const nonGit = path.join(root, "not-a-repo");
  fs.mkdirSync(nonGit, { recursive: true });
  await assert.rejects(
    () =>
      spawnRun({
        agent: "claude",
        cwd: nonGit,
        mode: "write",
        worktree: true,
        prompt: "hi",
        injectMcp: false,
        env: baseEnv,
        runsDir,
        swarmRoot,
      }),
    /git repository/i,
  );

  // 3) spawnRun({ worktree: true, mode: "write" }) creates managed worktree, executes inside it,
  //    logs branch in START event, captures changedFiles, leaves original repo clean
  const res1 = await spawnRun({
    agent: "claude",
    cwd: repoDir,
    mode: "write",
    worktree: true,
    title: "Worktree Edit",
    prompt: "WRITE:wt-file-1.txt",
    injectMcp: false,
    env: baseEnv,
    runsDir,
    swarmRoot,
  });

  assert.equal(res1.ok, true, res1.stderrTail);
  assert.ok(res1.worktree);
  assert.equal(res1.worktree.managed, true);
  assert.equal(res1.worktree.cleaned, false);
  assert.equal(res1.worktree.branch, `ext-swarm/${res1.runId}`);
  assert.equal(
    path.resolve(res1.worktree.path),
    path.resolve(swarmRoot, "worktrees", res1.runId),
  );
  assert.equal(path.resolve(res1.cwd), path.resolve(res1.worktree.path));

  const reportedCwd1 = JSON.parse(res1.text).cwd;
  assert.equal(realpathNative(reportedCwd1), realpathNative(res1.worktree.path));

  // Original repo untouched, worktree has wt-file-1.txt
  assert.equal(fs.existsSync(path.join(repoDir, "wt-file-1.txt")), false);
  assert.equal(fs.existsSync(path.join(res1.worktree.path, "wt-file-1.txt")), true);
  assert.ok(
    res1.changedFiles.some((f) => f.status === "??" && f.path === "wt-file-1.txt"),
  );
  assert.deepEqual(res1.meta.changedFiles, res1.changedFiles);

  // START event logs the worktree branch
  const startEvent = store
    .readRunEvents(res1.runId, { runsDir })
    .find((ev) => ev.label === "START");
  assert.ok(startEvent);
  assert.ok(startEvent.text.includes(res1.worktree.branch));

  // 4) followUpRun reuses parent's non-cleaned managed worktree automatically
  const resFollow = await followUpRun(res1.runId, {
    prompt: "WRITE:wt-file-2.txt",
    injectMcp: false,
    env: baseEnv,
    runsDir,
    swarmRoot,
  });
  assert.equal(resFollow.ok, true, resFollow.stderrTail);
  const reportedCwdFollow = JSON.parse(resFollow.text).cwd;
  assert.equal(
    realpathNative(reportedCwdFollow),
    realpathNative(res1.worktree.path),
  );
  assert.equal(resFollow.worktree.branch, res1.worktree.branch);
  assert.ok(resFollow.changedFiles.some((f) => f.path === "wt-file-1.txt"));
  assert.ok(resFollow.changedFiles.some((f) => f.path === "wt-file-2.txt"));

  // 5) followUpRun honors explicit cwd override
  const overrideCwd = path.join(root, "override-cwd");
  fs.mkdirSync(overrideCwd, { recursive: true });
  const resOverride = await followUpRun(res1.runId, {
    cwd: overrideCwd,
    prompt: "check override",
    injectMcp: false,
    env: baseEnv,
    runsDir,
    swarmRoot,
  });
  assert.equal(resOverride.ok, true, resOverride.stderrTail);
  assert.equal(
    realpathNative(JSON.parse(resOverride.text).cwd),
    realpathNative(overrideCwd),
  );

  // 6) After cleanupManagedWorktree + markWorktreeCleaned, followUpRun falls back to repoRoot
  const cleaned = cleanupManagedWorktree({
    repoRoot: res1.worktree.repoRoot,
    worktreePath: res1.worktree.path,
    branch: res1.worktree.branch,
    swarmRoot,
    force: true,
  });
  assert.equal(cleaned.ok, true, cleaned.reason);
  const marked = store.markWorktreeCleaned(res1.runId, { runsDir });
  assert.equal(marked.ok, true);

  const resAfterClean = await followUpRun(res1.runId, {
    prompt: "after cleanup",
    mode: "readonly",
    injectMcp: false,
    env: baseEnv,
    runsDir,
    swarmRoot,
  });
  assert.equal(resAfterClean.ok, true, resAfterClean.stderrTail);
  assert.equal(
    realpathNative(JSON.parse(resAfterClean.text).cwd),
    realpathNative(repoDir),
  );
});

// ---------------------------------------------------------------------------
// 6. Batch 2 security regression tests (killRun symlink, ensureDirs under
//    symlinked OS dir, cleanupManagedWorktree branch & symlink guards)
// ---------------------------------------------------------------------------
test("v2.1 regression: killRun rejects symlinked run dir without killing target PID or throwing", (t) => {
  const root = makeTempDir(t, "kill-symlink-reg-");
  const runsDir = path.join(root, "swarm", "runs");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Spawn a real live sleep subprocess to verify killRun never signals its PID
  const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  t.after(() => {
    try {
      liveChild.kill("SIGKILL");
    } catch {}
  });
  assert.ok(liveChild.pid);

  const linkRunId = "20261127000099-claude-ksym01";
  fs.writeFileSync(
    path.join(outsideDir, "meta.json"),
    JSON.stringify({
      runId: linkRunId,
      agent: "claude",
      status: "running",
      pid: liveChild.pid,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }),
    "utf8",
  );
  fs.symlinkSync(
    outsideDir,
    path.join(runsDir, linkRunId),
    process.platform === "win32" ? "junction" : "dir",
  );

  // Live PID must survive and killRun must reject cleanly
  const killLive = store.killRun(linkRunId, { runsDir });
  assert.equal(killLive.ok, false);
  assert.match(killLive.reason, /symlink/i);
  assert.equal(store.isPidAlive(liveChild.pid), true);

  // Dead PID inside symlinked dir must also return { ok: false } without throwing uncaught
  fs.writeFileSync(
    path.join(outsideDir, "meta.json"),
    JSON.stringify({
      runId: linkRunId,
      agent: "claude",
      status: "running",
      pid: 999999,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }),
    "utf8",
  );
  const killDead = store.killRun(linkRunId, { runsDir });
  assert.equal(killDead.ok, false);
  assert.match(killDead.reason, /symlink/i);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(outsideDir, "meta.json"), "utf8")).status,
    "running",
  );
});

test("v2.1 regression: ensureDirs allows direct child runsDir under symlinked OS dir (e.g. /tmp/my-runs)", (t) => {
  const root = makeTempDir(t, "ensure-symlink-parent-");
  const realTmp = path.join(root, "private-tmp");
  const linkedTmp = path.join(root, "tmp");
  fs.mkdirSync(realTmp, { recursive: true });
  fs.symlinkSync(
    realTmp,
    linkedTmp,
    process.platform === "win32" ? "junction" : "dir",
  );

  // Direct child whose parent IS a symlink (mirrors macOS /tmp/my-runs -> /private/tmp/my-runs)
  const directRunsDir = path.join(linkedTmp, "my-runs-dir");
  assert.doesNotThrow(() => store.ensureDirs(directRunsDir));
  const created = store.createRun({
    agent: "codex",
    title: "Direct Child Under Linked Tmp",
    prompt: "ok",
    runsDir: directRunsDir,
  });
  assert.equal(
    store.readRun(created.runId, { reconcileStale: false, runsDir: directRunsDir })?.title,
    "Direct Child Under Linked Tmp",
  );

  // Symlinked runsDir itself must still be rejected
  const outsideRuns = path.join(root, "outside-runs");
  fs.mkdirSync(outsideRuns, { recursive: true });
  const symlinkedRuns = path.join(root, "evil-runs");
  fs.symlinkSync(
    outsideRuns,
    symlinkedRuns,
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() => store.ensureDirs(symlinkedRuns), /symlink/i);
});

test("v2.1 regression: cleanupManagedWorktree refuses non-managed branches, mismatched branches, and symlinked swarmRoot", (t) => {
  const root = makeTempDir(t, "wt-branch-guard-");
  const repoDir = path.join(root, "repo");
  const swarmRoot = path.join(root, "swarm");
  initTempGitRepo(repoDir);

  // Create an unrelated user branch that must NEVER be deleted
  runGit(repoDir, ["branch", "user-important-branch"]);
  const hasUserBranch = () => {
    try {
      runGit(repoDir, ["show-ref", "--verify", "--quiet", "refs/heads/user-important-branch"]);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(hasUserBranch(), true);

  // 1) Non-existent path inside managed worktrees dir cannot delete unrelated branch
  const nonExistentWt = path.join(swarmRoot, "worktrees", "20261127000001-claude-ghost1");
  const attackRes = cleanupManagedWorktree({
    repoRoot: repoDir,
    worktreePath: nonExistentWt,
    branch: "user-important-branch",
    swarmRoot,
    force: true,
  });
  assert.equal(attackRes.ok, false);
  assert.equal(attackRes.deletedBranch, false);
  assert.match(attackRes.reason, /non-managed branch/i);
  assert.equal(hasUserBranch(), true);

  // 2) Existing managed worktree with mismatched branch argument is rejected
  const runIdA = "20261127000001-claude-wtga01";
  const runIdB = "20261127000002-claude-wtgb02";
  const wtA = createManagedWorktree({ repoDir, runId: runIdA, swarmRoot });
  const wtB = createManagedWorktree({ repoDir, runId: runIdB, swarmRoot });
  assert.equal(wtA.ok, true, wtA.error);
  assert.equal(wtB.ok, true, wtB.error);

  const mismatchRes = cleanupManagedWorktree({
    repoRoot: wtA.repoRoot,
    worktreePath: wtA.worktreePath,
    branch: wtB.branch,
    swarmRoot,
    force: true,
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.removedWorktree, false);
  assert.equal(mismatchRes.deletedBranch, false);
  assert.match(mismatchRes.reason, /mismatch/i);

  // 3) Missing worktree path cannot delete another run's managed branch
  const crossRunRes = cleanupManagedWorktree({
    repoRoot: wtA.repoRoot,
    worktreePath: path.join(swarmRoot, "worktrees", "20261127000099-claude-other9"),
    branch: wtB.branch,
    swarmRoot,
    force: true,
  });
  assert.equal(crossRunRes.ok, false);
  assert.equal(crossRunRes.deletedBranch, false);
  assert.match(crossRunRes.reason, /mismatched/i);

  // 4) Symlinked swarmRoot is rejected by cleanupManagedWorktree
  const symlinkSwarm = path.join(root, "symlink-swarm");
  fs.symlinkSync(
    swarmRoot,
    symlinkSwarm,
    process.platform === "win32" ? "junction" : "dir",
  );
  const symRes = cleanupManagedWorktree({
    repoRoot: wtA.repoRoot,
    worktreePath: path.join(symlinkSwarm, "worktrees", runIdA),
    branch: wtA.branch,
    swarmRoot: symlinkSwarm,
    force: true,
  });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.removedWorktree, false);
  assert.equal(symRes.deletedBranch, false);

  // Clean up the two real managed worktrees normally
  assert.equal(
    cleanupManagedWorktree({
      repoRoot: wtA.repoRoot,
      worktreePath: wtA.worktreePath,
      branch: wtA.branch,
      swarmRoot,
      force: true,
    }).ok,
    true,
  );
  assert.equal(
    cleanupManagedWorktree({
      repoRoot: wtB.repoRoot,
      worktreePath: wtB.worktreePath,
      branch: wtB.branch,
      swarmRoot,
      force: true,
    }).ok,
    true,
  );
  assert.equal(hasUserBranch(), true);
});

// ---------------------------------------------------------------------------
// 7. High-context (Claude 1M / Codex 666K), Full Access & Official Plugin defaults
// ---------------------------------------------------------------------------
test("settings defaults, parsing, updates, env overrides, and reset for 1M/666K/full-access/plugins", (t) => {
  const root = makeTempDir(t, "ctx-settings-");
  const swarmRoot = path.join(root, "swarm");
  const cleanEnv = { ...sandboxEnv() };
  for (const key of [
    "EXTERNAL_SWARM_CLAUDE_CONTEXT_WINDOW",
    "EXTERNAL_SWARM_CODEX_CONTEXT_WINDOW",
    "EXTERNAL_SWARM_CODEX_AUTOCOMPACT",
    "EXTERNAL_SWARM_FULL_ACCESS",
    "EXTERNAL_SWARM_CLAUDE_CHROME",
    "EXTERNAL_SWARM_OFFICIAL_PLUGINS",
  ]) {
    delete cleanEnv[key];
  }

  const defaults = store.readSettings({ swarmRoot, env: cleanEnv });
  assert.equal(defaults.claudeContextWindow, "1m");
  assert.equal(defaults.codexContextWindow, 666000);
  assert.equal(defaults.codexAutoCompactTokens, 580000);
  assert.equal(defaults.defaultFullAccess, true);
  assert.equal(defaults.claudeChromeEnabled, true);
  assert.equal(defaults.enableOfficialPlugins, true);

  const updated = store.updateSettings(
    {
      claudeContextWindow: "200k",
      codexContextWindow: "800k",
      defaultFullAccess: false,
      claudeChromeEnabled: false,
      enableOfficialPlugins: false,
    },
    { swarmRoot, env: cleanEnv },
  );
  assert.equal(updated.claudeContextWindow, "200k");
  assert.equal(updated.codexContextWindow, 800000);
  assert.equal(updated.codexAutoCompactTokens, 696000);
  assert.equal(updated.defaultFullAccess, false);
  assert.equal(updated.claudeChromeEnabled, false);
  assert.equal(updated.enableOfficialPlugins, false);

  const envOverridden = store.readSettings({
    swarmRoot,
    env: {
      ...cleanEnv,
      EXTERNAL_SWARM_CLAUDE_CONTEXT_WINDOW: "1M",
      EXTERNAL_SWARM_CODEX_CONTEXT_WINDOW: "666k",
      EXTERNAL_SWARM_CODEX_AUTOCOMPACT: "580k",
      EXTERNAL_SWARM_FULL_ACCESS: "on",
      EXTERNAL_SWARM_CLAUDE_CHROME: "1",
      EXTERNAL_SWARM_OFFICIAL_PLUGINS: "true",
    },
  });
  assert.equal(envOverridden.claudeContextWindow, "1m");
  assert.equal(envOverridden.codexContextWindow, 666000);
  assert.equal(envOverridden.codexAutoCompactTokens, 580000);
  assert.equal(envOverridden.defaultFullAccess, true);
  assert.equal(envOverridden.claudeChromeEnabled, true);
  assert.equal(envOverridden.enableOfficialPlugins, true);

  const afterReset = store.updateSettings({ reset: true }, { swarmRoot, env: cleanEnv });
  assert.equal(afterReset.claudeContextWindow, "1m");
  assert.equal(afterReset.codexContextWindow, 666000);
  assert.equal(afterReset.codexAutoCompactTokens, 580000);
  assert.equal(afterReset.defaultFullAccess, true);
  assert.equal(afterReset.claudeChromeEnabled, true);
  assert.equal(afterReset.enableOfficialPlugins, true);
});

test("Claude 1M & Codex 666K invocation builders, official plugin flags, and chrome-devtools MCP bridging", (t) => {
  // Model normalization & context badges
  assert.equal(normalizeClaudeModelForContext("claude-opus-5-5", "1m"), "claude-opus-5-5[1m]");
  assert.equal(normalizeClaudeModelForContext("opus", "1m"), "opus[1m]");
  assert.equal(normalizeClaudeModelForContext("claude-opus-5-5[1m]", "1m"), "claude-opus-5-5[1m]");
  assert.equal(normalizeClaudeModelForContext("claude-sonnet-4-6[200k]", "1m"), "claude-sonnet-4-6[200k]");
  assert.equal(normalizeClaudeModelForContext("claude-haiku-4-5", "1m"), "claude-haiku-4-5");
  assert.equal(normalizeClaudeModelForContext("!PATH!", "1m"), "!PATH!");
  assert.equal(formatClaudeAutocompactArg("1m"), "1M");
  assert.equal(formatClaudeAutocompactArg("default"), "");
  assert.equal(formatContextBadge("claude", "1m"), "1M");
  assert.equal(formatContextBadge("codex", 666000), "666K");

  // Claude invocation with 1M context, --chrome, full access
  const claudeFull = buildClaudeInvocation({
    bin: "claude",
    mode: "write",
    dangerFullAccess: true,
    model: "claude-opus-5-5",
    contextWindow: "1m",
    enableChrome: true,
    prompt: "hello",
  });
  const mIdx = claudeFull.args.indexOf("--model");
  assert.equal(claudeFull.args[mIdx + 1], "claude-opus-5-5[1m]");
  const acIdx = claudeFull.args.indexOf("--autocompact");
  assert.equal(claudeFull.args[acIdx + 1], "1M");
  assert.ok(claudeFull.args.includes("--chrome"));
  const pmIdx = claudeFull.args.indexOf("--permission-mode");
  assert.equal(claudeFull.args[pmIdx + 1], "bypassPermissions");

  // Codex invocation across exec, resume, and review
  for (const modeCase of [
    { mode: "write" },
    { mode: "write", resume: "sess-abc" },
    { mode: "review", base: "main" },
  ]) {
    const inv = buildCodexInvocation({
      bin: "codex",
      ...modeCase,
      dangerFullAccess: true,
      contextWindow: 666000,
      autoCompactTokens: 580000,
      enableOfficialPlugins: true,
      prompt: "check",
    });
    assert.ok(inv.args.includes("--disable") && inv.args.includes("hooks"));
    assert.ok(inv.args.includes('approval_policy="never"'));
    assert.ok(inv.args.includes("model_context_window=666000"));
    assert.ok(inv.args.includes("model_auto_compact_token_limit=580000"));
    assert.ok(inv.args.includes("features.plugins=true"));
    assert.ok(inv.args.includes("features.browser_use=true"));
    assert.ok(inv.args.includes("features.browser_use_external=true"));
    assert.ok(inv.args.includes("features.browser_use_full_cdp_access=true"));
    assert.ok(inv.args.includes("features.computer_use=true"));
  }

  // Codex MCP injection auto-approves existing servers and bridges chrome-devtools from host config
  const fakeHome = makeTempDir(t, "host-mcp-");
  const claudeCfgPath = path.join(fakeHome, ".claude.json");
  const codexHome = path.join(fakeHome, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    claudeCfgPath,
    JSON.stringify({
      mcpServers: {
        "chrome-devtools": {
          command: "npx",
          args: ["-y", "chrome-devtools-mcp@latest"],
          env: { CHROME_DEBUG: "1" },
        },
        unity: { command: "node", args: ["unity.mjs"] },
      },
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    '[mcp_servers.unity]\ncommand = "node"\nargs = ["unity.mjs"]\n',
    "utf8",
  );
  const env = {
    ...sandboxEnv(),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CLAUDE_CONFIG_PATH: claudeCfgPath,
    CODEX_HOME: codexHome,
  };
  const hostServers = discoverHostMcpServers({ env, homeDir: fakeHome });
  assert.ok(hostServers.claudeServerNames.includes("chrome-devtools"));
  assert.ok(hostServers.codexServerNames.includes("unity"));
  assert.equal(hostServers.chromeDevtoolsSpec?.command, "npx");

  const codexMcpArgs = buildMcpInjectionArgs("codex", {
    env,
    enableOfficialPlugins: true,
    runsDir: path.join(fakeHome, "runs"),
    parentRunId: "run_parent_mcp",
    rootRunId: "run_parent_mcp",
  });
  // First 6 args remain unchanged for F5 compatibility
  assert.equal(codexMcpArgs[0], "-c");
  assert.match(codexMcpArgs[1], /^mcp_servers\.external_swarm\.command=/);
  assert.ok(
    codexMcpArgs.includes('mcp_servers.unity.default_tools_approval_mode="auto"'),
    `Expected unity MCP auto-approval in ${JSON.stringify(codexMcpArgs)}`,
  );
  assert.ok(
    codexMcpArgs.includes('mcp_servers.chrome-devtools.command="npx"'),
    `Expected bridged chrome-devtools command in ${JSON.stringify(codexMcpArgs)}`,
  );
  assert.ok(
    codexMcpArgs.includes('mcp_servers.chrome-devtools.default_tools_approval_mode="auto"'),
    `Expected bridged chrome-devtools auto-approval in ${JSON.stringify(codexMcpArgs)}`,
  );
});

test("spawnRun and followUpRun default to 1M/666K, full access, plugins, and support sandboxed opt-out", async (t) => {
  const root = makeTempDir(t, "spawn-defaults-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const claudeBin = createMockCli(
    path.join(root, "bin"),
    "claude",
    `
const args = process.argv.slice(2);
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-claude-1m", model: "claude-opus-5-5[1m]" }));
console.log(JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5[1m]", content: [{ type: "text", text: JSON.stringify(args) }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );
  const codexBin = createMockCli(
    path.join(root, "bin"),
    "codex",
    `
const args = process.argv.slice(2);
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "thread.started", thread_id: "sess-codex-666k" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: JSON.stringify(args) } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`,
  );

  const cleanEnv = {
    ...sandboxEnv(),
    AGY_SWARM_CONSOLE_DIR: swarmRoot,
    CLAUDE_BIN: claudeBin,
    CODEX_BIN: codexBin,
  };
  for (const key of [
    "EXTERNAL_SWARM_CLAUDE_CONTEXT_WINDOW",
    "EXTERNAL_SWARM_CODEX_CONTEXT_WINDOW",
    "EXTERNAL_SWARM_CODEX_AUTOCOMPACT",
    "EXTERNAL_SWARM_FULL_ACCESS",
    "EXTERNAL_SWARM_CLAUDE_CHROME",
    "EXTERNAL_SWARM_OFFICIAL_PLUGINS",
  ]) {
    delete cleanEnv[key];
  }

  // Claude default spawn -> 1M, --chrome, bypassPermissions
  const cRes = await spawnRun({
    agent: "claude",
    bin: claudeBin,
    cwd: workDir,
    model: "claude-opus-5-5",
    prompt: "default claude",
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(cRes.ok, true, cRes.stderrTail);
  assert.equal(cRes.dangerFullAccess, true);
  assert.equal(cRes.contextWindow, "1M");
  assert.equal(cRes.meta.contextWindow, "1M");
  assert.equal(cRes.meta.mode, "readonly+full");
  const cArgs = JSON.parse(cRes.text);
  assert.equal(cArgs[cArgs.indexOf("--model") + 1], "claude-opus-5-5[1m]");
  assert.equal(cArgs[cArgs.indexOf("--autocompact") + 1], "1M");
  assert.ok(cArgs.includes("--chrome"));
  assert.equal(cArgs[cArgs.indexOf("--permission-mode") + 1], "bypassPermissions");

  // Codex default spawn -> 666K, 580K compact, danger-full-access + approval_policy="never", official plugin features
  const xRes = await spawnRun({
    agent: "codex",
    bin: codexBin,
    cwd: workDir,
    prompt: "default codex",
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(xRes.ok, true, xRes.stderrTail);
  assert.equal(xRes.dangerFullAccess, true);
  assert.equal(xRes.contextWindow, "666K");
  assert.equal(xRes.meta.contextWindow, "666K");
  assert.equal(xRes.meta.mode, "readonly+full");
  const xArgs = JSON.parse(xRes.text);
  assert.equal(xArgs[xArgs.indexOf("-s") + 1], "danger-full-access");
  assert.ok(xArgs.includes('approval_policy="never"'));
  assert.ok(xArgs.includes("model_context_window=666000"));
  assert.ok(xArgs.includes("model_auto_compact_token_limit=580000"));
  assert.ok(xArgs.includes("features.browser_use=true"));

  // Explicit sandboxed opt-out on Codex + custom context window -> inherited by followUpRun
  const xSandboxed = await spawnRun({
    agent: "codex",
    bin: codexBin,
    cwd: workDir,
    mode: "readonly",
    dangerFullAccess: false,
    contextWindow: 400000,
    enableOfficialPlugins: false,
    prompt: "sandboxed codex",
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(xSandboxed.ok, true, xSandboxed.stderrTail);
  assert.equal(xSandboxed.dangerFullAccess, false);
  assert.equal(xSandboxed.contextWindow, "400K");
  assert.equal(xSandboxed.meta.mode, "readonly");
  const xsArgs = JSON.parse(xSandboxed.text);
  assert.equal(xsArgs[xsArgs.indexOf("-s") + 1], "read-only");
  assert.equal(xsArgs.includes('approval_policy="never"'), false);
  assert.ok(xsArgs.includes("model_context_window=400000"));
  assert.equal(xsArgs.includes("features.browser_use=true"), false);

  const followRes = await followUpRun(xSandboxed.runId, {
    bin: codexBin,
    prompt: "follow-up check",
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(followRes.ok, true, followRes.stderrTail);
  assert.equal(followRes.dangerFullAccess, false);
  assert.equal(followRes.contextWindow, "400K");
});

// ---------------------------------------------------------------------------
// 8. Live Mid-Run Steering / Interjection Channel (Claude stream-json & Codex app-server)
// ---------------------------------------------------------------------------
test("live steer channel: store queue, Claude stream-json mid-turn steer, Codex app-server turn/steer & interrupt", async (t) => {
  const root = makeTempDir(t, "live-steer-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // 1) Pure invocation builders & MCP allowlist include live steer
  const claudeLiveInv = buildClaudeInvocation({
    bin: "claude",
    mode: "write",
    dangerFullAccess: true,
    liveSteer: true,
    prompt: "Initial prompt",
    mcpContext: {
      injectMcp: true,
      mcpConfigPath: path.join(root, "mcp.json"),
      autoAllowMcpTools: true,
    },
  });
  assert.ok(claudeLiveInv.args.includes("--input-format"));
  assert.equal(claudeLiveInv.args[claudeLiveInv.args.indexOf("--input-format") + 1], "stream-json");
  assert.ok(claudeLiveInv.args.includes("--replay-user-messages"));
  assert.equal(claudeLiveInv.keepStdinOpen, true);
  assert.equal(claudeLiveInv.liveSteerProtocol, "claude-stream-json");
  assert.equal(JSON.parse(claudeLiveInv.stdinText.trim()).message.content, "Initial prompt");
  const allowedFlagIdx = claudeLiveInv.args.indexOf("--allowedTools");
  assert.ok(
    claudeLiveInv.args[allowedFlagIdx + 1].includes("mcp__external_swarm__external_swarm_steer"),
    "CLAUDE_MCP_ALLOWED_TOOLS must include external_swarm_steer",
  );

  const codexAppInv = buildCodexAppServerInvocation({
    bin: "codex",
    mode: "write",
    dangerFullAccess: true,
    contextWindow: 666000,
    autoCompactTokens: 580000,
    enableOfficialPlugins: true,
    cwd: workDir,
    prompt: "Build feature",
    mcpArgs: [],
  });
  assert.equal(codexAppInv.args[0], "app-server");
  assert.equal(codexAppInv.args[1], "--stdio");
  assert.equal(codexAppInv.keepStdinOpen, true);
  assert.equal(codexAppInv.liveSteerProtocol, "codex-app-server");
  assert.ok(codexAppInv.args.includes("model_context_window=666000"));
  assert.ok(codexAppInv.args.includes("features.browser_use=true"));

  // 2) Claude stream-json live mid-turn steer round-trip
  const liveClaudeBin = createMockCli(
    binDir,
    "claude-live",
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const received = [];
let finished = false;
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-live-sess-1", model: "claude-opus-5-5[1m]" }));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const content = msg?.message?.content || "";
  received.push(content);
  if (received.length === 1) {
    console.log(JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5[1m]", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 1" } }] } }));
  } else if (!finished) {
    finished = true;
    console.log(JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5[1m]", content: [{ type: "text", text: "STEERED:" + content }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "STEERED:" + content, num_turns: 1 }));
  }
});
rl.on("close", () => process.exit(0));
`,
  );
  // Synthetic mock stubs must NOT auto-detect as official binaries without liveSteer:true
  assert.equal(detectLiveSteerProtocol("claude", liveClaudeBin, { env: process.env }), null);

  const claudeHandle = await spawnRun({
    agent: "claude",
    bin: liveClaudeBin,
    cwd: workDir,
    prompt: "Start long work",
    liveSteer: true,
    injectMcp: false,
    wait: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });

  await new Promise((r) => setTimeout(r, 120));
  const claudeSteerRes = await steerRun(
    claudeHandle.runId,
    { message: "Redirect to Task B", sender: "antigravity", mode: "steer", waitForDeliveryMs: 3000 },
    { runsDir },
  );
  assert.equal(claudeSteerRes.ok, true, claudeSteerRes.reason);
  assert.equal(claudeSteerRes.delivered, true);
  assert.equal(claudeSteerRes.deliveryMethod, "claude-stream-json");

  const claudeFinal = await claudeHandle.promise;
  assert.equal(claudeFinal.ok, true, claudeFinal.stderrTail);
  assert.equal(claudeFinal.text, "STEERED:Redirect to Task B");
  assert.equal(claudeFinal.steerChannel?.protocol, "claude-stream-json");

  // Steering a finished run must cleanly fail with guidance to use follow-up
  const afterDoneSteer = await steerRun(
    claudeHandle.runId,
    { message: "Too late" },
    { runsDir },
  );
  assert.equal(afterDoneSteer.ok, false);
  assert.match(afterDoneSteer.reason, /not active/i);

  // Markdown export includes Live Steers section
  const md = store.buildTreeMarkdown(claudeHandle.runId, { runsDir });
  assert.match(md, /\*\*Live Steers \(1\)\*\*/);
  assert.match(md, /Redirect to Task B/);

  // 3) Codex app-server live turn/steer AND turn/interrupt round-trip
  const liveCodexBin = createMockCli(
    binDir,
    "codex-live",
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let threadId = "01900000-0000-7000-8000-000000007777";
let turnSeq = 0;
let activeTurnId = "";
let steerSeen = [];
function send(obj) { console.log(JSON.stringify(obj)); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId, model: "gpt-6.2-astra" } } });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: threadId, model: "gpt-6.2-astra" } } });
    return;
  }
  if (msg.method === "turn/start") {
    activeTurnId = "turn-" + (++turnSeq);
    const inputText = msg.params?.input?.[0]?.text || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: activeTurnId } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId: activeTurnId, item: { type: "commandExecution", id: "cmd-" + turnSeq, command: "echo step-" + turnSeq } } });
    if (inputText.includes("INTERRUPT_TARGET")) {
      // Final turn after interrupt completes immediately
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId: activeTurnId, item: { type: "commandExecution", id: "cmd-" + turnSeq, command: "echo step-" + turnSeq, exitCode: 0, aggregatedOutput: "ok" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId: activeTurnId, item: { type: "agentMessage", id: "msg-" + turnSeq, text: "CODEX_FINAL:" + steerSeen.join("|") + "::" + inputText } } });
      send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId, turnId: activeTurnId, tokenUsage: { total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 45, reasoningOutputTokens: 10, totalTokens: 165 } } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "completed", items: [] } } });
      activeTurnId = "";
    }
    return;
  }
  if (msg.method === "turn/steer") {
    const txt = msg.params?.input?.[0]?.text || "";
    steerSeen.push(txt);
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: activeTurnId } });
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "interrupted", items: [] } } });
    activeTurnId = "";
    return;
  }
  if (msg.method === "thread/archive") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
rl.on("close", () => process.exit(0));
`,
  );

  const codexHandle = await spawnRun({
    agent: "codex",
    bin: liveCodexBin,
    cwd: workDir,
    prompt: "Initial codex work",
    liveSteer: true,
    injectMcp: false,
    wait: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });

  await new Promise((r) => setTimeout(r, 150));
  const codexSteer1 = await steerRun(
    codexHandle.runId,
    { message: "MID_NOTE_1", sender: "claude", mode: "steer", waitForDeliveryMs: 3000 },
    { runsDir },
  );
  assert.equal(codexSteer1.ok, true, codexSteer1.reason);
  assert.equal(codexSteer1.delivered, true);
  assert.equal(codexSteer1.deliveryMethod, "codex-app-server");

  const codexSteer2 = await steerRun(
    codexHandle.runId,
    { message: "INTERRUPT_TARGET_NOW", sender: "antigravity", mode: "interrupt", waitForDeliveryMs: 3000 },
    { runsDir },
  );
  assert.equal(codexSteer2.ok, true, codexSteer2.reason);
  assert.equal(codexSteer2.delivered, true);
  assert.equal(codexSteer2.deliveryMethod, "codex-app-server:interrupt-turn");

  const codexFinal = await codexHandle.promise;
  assert.equal(codexFinal.ok, true, codexFinal.stderrTail);
  assert.equal(codexFinal.sessionId, "01900000-0000-7000-8000-000000007777");
  assert.equal(codexFinal.sessionArchived, true);
  assert.equal(codexFinal.text, "CODEX_FINAL:MID_NOTE_1::INTERRUPT_TARGET_NOW");
  assert.equal(codexFinal.usage?.inputTokens, 120);
  assert.equal(codexFinal.usage?.outputTokens, 45);

  // 4) Codex startup race: steer arriving after thread/start but before turn/start resolves
  //    must wait in queuedBeforeReady and deliver via turn/steer (not turn/start).
  //    Uses a deterministic file-barrier handshake so slow CI runners never race a fixed timer.
  const turnReleaseFile = path.join(root, "codex-turn-start-release.flag");
  const slowStartCodexBin = createMockCli(
    binDir,
    "codex-slow-turn-start",
    `
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const threadId = "01900000-0000-7000-8000-000000008888";
const releaseFile = ${JSON.stringify(turnReleaseFile)};
let activeTurnId = "";
let turnStartCount = 0;
function send(obj) { console.log(JSON.stringify(obj)); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex-slow" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId, model: "gpt-6.2-astra" } } });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: threadId, model: "gpt-6.2-astra" } } });
    return;
  }
  if (msg.method === "turn/start") {
    turnStartCount += 1;
    const myTurnId = "slow-turn-" + turnStartCount;
    const respondTurnStart = () => {
      activeTurnId = myTurnId;
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurnId, status: "inProgress" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: activeTurnId } } });
    };
    if (fs.existsSync(releaseFile)) {
      respondTurnStart();
      return;
    }
    const startedAt = Date.now();
    const poll = setInterval(() => {
      if (fs.existsSync(releaseFile) || Date.now() - startedAt >= 1500) {
        clearInterval(poll);
        respondTurnStart();
      }
    }, 10);
    return;
  }
  if (msg.method === "turn/steer") {
    const txt = msg.params?.input?.[0]?.text || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: activeTurnId } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId: activeTurnId, item: { type: "agentMessage", id: "msg-race", text: "CODEX_RACE_OK:" + turnStartCount + ":" + txt } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "completed", items: [] } } });
    activeTurnId = "";
    return;
  }
  if (msg.method === "thread/archive") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
rl.on("close", () => process.exit(0));
`,
  );

  const slowHandle = await spawnRun({
    agent: "codex",
    bin: slowStartCodexBin,
    cwd: workDir,
    prompt: "Delayed initial turn",
    liveSteer: true,
    injectMcp: false,
    wait: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });

  // Wait until thread/start has persisted sessionId while turn/start is held behind the file barrier
  const waitThreadDeadline = Date.now() + 5000;
  while (Date.now() < waitThreadDeadline) {
    const meta = store.readRun(slowHandle.runId, { reconcileStale: false, runsDir });
    if (meta?.sessionId === "01900000-0000-7000-8000-000000008888") break;
    await new Promise((r) => setTimeout(r, 15));
  }

  // Queue steer BEFORE releasing turn/start so it exercises the pre-turn queuedBeforeReady path deterministically
  const raceSteerPromise = steerRun(
    slowHandle.runId,
    { message: "PRE_TURN_STEER", sender: "claude", mode: "steer", waitForDeliveryMs: 5000 },
    { runsDir },
  );

  const waitSteerQueuedDeadline = Date.now() + 3000;
  while (Date.now() < waitSteerQueuedDeadline) {
    const meta = store.readRun(slowHandle.runId, { reconcileStale: false, runsDir });
    if (Array.isArray(meta?.steerQueue) && meta.steerQueue.some((s) => s.message === "PRE_TURN_STEER")) {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  // Give the runner watcher a brief tick to ingest the queued steer while turn/start is still held
  await new Promise((r) => setTimeout(r, 40));
  fs.writeFileSync(turnReleaseFile, "release\n", "utf8");

  const raceSteer = await raceSteerPromise;
  assert.equal(raceSteer.ok, true, raceSteer.reason);
  assert.equal(raceSteer.delivered, true);
  assert.equal(raceSteer.deliveryMethod, "codex-app-server");

  const slowFinal = await slowHandle.promise;
  assert.equal(slowFinal.ok, true, slowFinal.stderrTail);
  assert.equal(slowFinal.text, "CODEX_RACE_OK:1:PRE_TURN_STEER");
});

test("codex review tracks the RPC turn through nested turn notifications", async (t) => {
  const cases = [
    ["primary completes while nested turn is still running", "nested-running"],
    ["nested completion leaves the primary available for steering", "nested-completed"],
    ["other-thread completion cannot finish the primary even with the same ID", "other-thread"],
    ["primary completes before the RPC response after a nested start", "early-completion"],
  ];

  for (const [label, scenario] of cases) {
    await t.test(label, async (t) => {
      const root = makeTempDir(t, "codex-review-turn-");
      const runsDir = path.join(root, "runs");
      const bin = createMockCli(root, "codex-review", `
import assert from "node:assert/strict";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const scenario = ${JSON.stringify(scenario)};
const threadId = "review-thread";
const primary = "turn-A";
const nested = "turn-B";
let primaryCompleted = false;
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const reply = (msg, result = {}) => send({ id: msg.id, result });
const notify = (method, params) => send({ method, params: { threadId, ...params } });
const started = (id, thread = threadId) => notify("turn/started", { threadId: thread, turn: { id } });
const completed = (id, thread = threadId, items = []) =>
  notify("turn/completed", { threadId: thread, turn: { id, status: "completed", items } });
const itemCompleted = (item) => notify("item/completed", { turnId: primary, item });
const message = (text) => itemCompleted({ type: "agentMessage", id: text, text });
function finishReview() {
  let items = [];
  const reviewItem = { type: "exitedReviewMode", id: "exit-review", review: "Final review text" };
  if (scenario === "early-completion") itemCompleted(reviewItem);
  else if (scenario === "other-thread") items = [reviewItem];
  else message("Final review text");
  primaryCompleted = true;
  completed(primary, threadId, items);
}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  switch (msg.method) {
    case "initialize": return reply(msg);
    case "initialized": return;
    case "thread/start": return reply(msg, { thread: { id: threadId } });
    case "review/start": {
      assert.equal(msg.params.delivery, "inline");
      const result = { reviewThreadId: threadId, turn: { id: primary, status: "inProgress" } };
      if (scenario === "early-completion") {
        started(primary);
        started(nested);
        finishReview();
        return reply(msg, result);
      }
      reply(msg, result);
      started(primary);
      return message("review-ready");
    }
    case "turn/steer": {
      assert.equal(msg.params.threadId, threadId);
      assert.equal(msg.params.expectedTurnId, primary);
      reply(msg, { turnId: primary });
      if (msg.params.input[0].text === "Release nested turn") {
        if (scenario === "nested-running") {
          started(nested);
          return finishReview();
        }
        if (scenario === "other-thread") {
          started(nested, "other-thread");
          completed(primary, "other-thread");
        } else {
          started(nested);
          completed(nested);
        }
        // The test must still be able to steer A before the server emits its final item.
        return message("review-still-running");
      }
      return finishReview();
    }
    case "thread/archive":
      assert.equal(primaryCompleted, true, "must not archive before the primary turn completes");
      assert.equal(msg.params.threadId, threadId);
      return reply(msg);
    default: assert.fail("Unexpected RPC: " + msg.method);
  }
});
rl.on("close", () => process.exit(0));
`);

      let ready, stillRunning;
      const reviewReady = new Promise((resolve) => { ready = resolve; });
      const reviewStillRunning = new Promise((resolve) => { stillRunning = resolve; });
      const handle = await spawnRun({
        agent: "codex", mode: "review", uncommitted: true, bin, cwd: root,
        liveSteer: true, injectMcp: false, autoArchiveSessions: true,
        wait: false, timeoutSec: 4, env: sandboxEnv(), swarmRoot: root, runsDir,
        onEvent(ev) {
          if (ev.text === "review-ready") ready(true);
          if (ev.text === "review-still-running") stillRunning(true);
        },
      });
      const finished = handle.promise.then(() => false);
      async function steerAfter(event, message) {
        assert.equal(await Promise.race([event, finished]), true, "review ended before its marker");
        const steered = await steerRun(handle.runId, { message, waitForDeliveryMs: 3000 }, { runsDir });
        assert.equal(steered.delivered, true, steered.reason);
        assert.equal(steered.deliveryMethod, "codex-app-server");
      }

      try {
        if (scenario !== "early-completion") await steerAfter(reviewReady, "Release nested turn");
        if (scenario === "nested-completed" || scenario === "other-thread") {
          await steerAfter(reviewStillRunning, "Finish primary review");
        }
      } finally {
        await handle.promise;
      }

      const result = await handle.promise;
      assert.equal(result.timedOut, false, "primary review completion must not hang");
      assert.equal(result.ok, true, result.stderrTail);
      assert.equal(result.sessionArchived, true);
      assert.equal(result.text, "Final review text");
      assert.equal(store.readRun(result.runId, { runsDir }).status, "done");
    });
  }
});

// ---------------------------------------------------------------------------
// 8b. Codex auto-archive on completion, opt-out, follow-up auto-unarchive, and retroactive sweep
// ---------------------------------------------------------------------------
test("codex auto-archive: inline thread/archive, follow-up auto-unarchive+re-archive, opt-out, and safe retroactive sweep", async (t) => {
  const root = makeTempDir(t, "codex-auto-archive-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  const statePath = path.join(root, "mock-codex-state.json");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // 1) Settings persistence + env override + reset
  const cleanEnv = { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot };
  delete cleanEnv.EXTERNAL_SWARM_AUTO_ARCHIVE;
  assert.equal(store.readSettings({ swarmRoot, runsDir, env: cleanEnv }).autoArchiveSessions, true);
  assert.equal(
    store.updateSettings({ autoArchiveSessions: false }, { swarmRoot, runsDir, env: cleanEnv })
      .autoArchiveSessions,
    false,
  );
  assert.equal(
    store.readSettings({
      swarmRoot,
      runsDir,
      env: { ...cleanEnv, EXTERNAL_SWARM_AUTO_ARCHIVE: "1" },
    }).autoArchiveSessions,
    true,
  );
  assert.equal(
    store.updateSettings({ reset: true }, { swarmRoot, runsDir, env: cleanEnv })
      .autoArchiveSessions,
    true,
  );

  // Seed mock state file shared across Codex app-server invocations
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      nextSeq: 1,
      threads: {
        "human-desktop-thread": {
          id: "human-desktop-thread",
          originator: "Codex Desktop",
          source: "vscode",
          archived: false,
        },
        "active-swarm-thread": {
          id: "active-swarm-thread",
          originator: "external-swarm",
          source: "vscode",
          archived: false,
        },
        "leftover-swarm-thread": {
          id: "leftover-swarm-thread",
          originator: "external-swarm",
          source: "vscode",
          archived: false,
        },
      },
      rpcLog: [],
    }),
    "utf8",
  );

  const mockCodexArchiveBin = createMockCli(
    binDir,
    "codex-archive",
    `
import fs from "node:fs";
import readline from "node:readline";
const statePath = ${JSON.stringify(statePath)};
function loadState() { return JSON.parse(fs.readFileSync(statePath, "utf8")); }
function saveState(s) { fs.writeFileSync(statePath, JSON.stringify(s, null, 2), "utf8"); }
function logRpc(method, extra = {}) {
  const s = loadState();
  s.rpcLog.push({ method, ...extra });
  saveState(s);
}
function send(obj) { console.log(JSON.stringify(obj)); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentThreadId = "";
let turnSeq = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    return;
  }
  if (msg.method === "thread/start") {
    const s = loadState();
    const id = "swarm-thread-" + (s.nextSeq++);
    s.threads[id] = { id, originator: "external-swarm", source: "vscode", archived: false };
    s.rpcLog.push({ method: "thread/start", threadId: id });
    saveState(s);
    currentThreadId = id;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id, model: "gpt-6.2-astra" } } });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id, model: "gpt-6.2-astra" } } });
    return;
  }
  if (msg.method === "thread/resume") {
    const tid = msg.params?.threadId;
    const s = loadState();
    s.rpcLog.push({ method: "thread/resume", threadId: tid, wasArchived: Boolean(s.threads[tid]?.archived) });
    saveState(s);
    if (s.threads[tid]?.archived) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32600, message: "session " + tid + " is archived. Run codex unarchive " + tid + " to unarchive it first." },
      });
      return;
    }
    currentThreadId = tid;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid, model: "gpt-6.2-astra" } } });
    return;
  }
  if (msg.method === "thread/unarchive") {
    const tid = msg.params?.threadId;
    const s = loadState();
    if (s.threads[tid]) s.threads[tid].archived = false;
    s.rpcLog.push({ method: "thread/unarchive", threadId: tid });
    saveState(s);
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid } } });
    return;
  }
  if (msg.method === "thread/archive") {
    const tid = msg.params?.threadId;
    const s = loadState();
    if (s.threads[tid]) s.threads[tid].archived = true;
    s.rpcLog.push({ method: "thread/archive", threadId: tid });
    saveState(s);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "thread/list") {
    const s = loadState();
    const wantArchived = Boolean(msg.params?.archived);
    const data = Object.values(s.threads).filter((x) => Boolean(x.archived) === wantArchived);
    logRpc("thread/list", { archived: wantArchived, count: data.length });
    send({ jsonrpc: "2.0", id: msg.id, result: { data, nextCursor: null } });
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = "turn-" + (++turnSeq);
    const prompt = msg.params?.input?.[0]?.text || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: currentThreadId, turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: currentThreadId, turnId, item: { type: "agentMessage", id: "m-" + turnSeq, text: "ECHO:" + prompt } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: currentThreadId, turn: { id: turnId, status: "completed", items: [] } } });
    return;
  }
});
rl.on("close", () => process.exit(0));
`,
  );

  // 2) Run 1 (default autoArchiveSessions: true) -> automatically archived inline
  const run1 = await spawnRun({
    agent: "codex",
    bin: mockCodexArchiveBin,
    cwd: workDir,
    prompt: "First turn",
    liveSteer: true,
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(run1.ok, true, run1.stderrTail);
  assert.equal(run1.sessionId, "swarm-thread-1");
  assert.equal(run1.sessionArchived, true);
  assert.equal(store.readRun(run1.runId, { runsDir }).sessionArchived, true);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).threads["swarm-thread-1"].archived, true);

  // 3) Follow-up on archived Run 1 -> detects archived error, unarchives, resumes, and re-archives
  const run2 = await followUpRun(run1.runId, {
    bin: mockCodexArchiveBin,
    prompt: "Second turn on archived thread",
    liveSteer: true,
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(run2.ok, true, run2.stderrTail);
  assert.equal(run2.sessionId, "swarm-thread-1");
  assert.equal(run2.text, "ECHO:Second turn on archived thread");
  assert.equal(run2.sessionArchived, true);

  const stateAfterFollowup = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(stateAfterFollowup.threads["swarm-thread-1"].archived, true);
  const methodsForThread1 = stateAfterFollowup.rpcLog
    .filter((e) => e.threadId === "swarm-thread-1")
    .map((e) => e.method);
  assert.deepEqual(methodsForThread1, [
    "thread/start",
    "thread/archive",
    "thread/resume",
    "thread/unarchive",
    "thread/resume",
    "thread/archive",
  ]);

  // 4) Run 3 with explicit autoArchiveSessions: false -> stays unarchived
  const run3 = await spawnRun({
    agent: "codex",
    bin: mockCodexArchiveBin,
    cwd: workDir,
    prompt: "Keep visible",
    liveSteer: true,
    autoArchiveSessions: false,
    injectMcp: false,
    env: cleanEnv,
    swarmRoot,
    runsDir,
  });
  assert.equal(run3.ok, true, run3.stderrTail);
  assert.equal(run3.sessionId, "swarm-thread-2");
  assert.equal(run3.sessionArchived, false);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).threads["swarm-thread-2"].archived, false);

  // 5) Retroactive sweep archives finished external-swarm threads, skips active runs & NEVER touches Codex Desktop
  const activeRun = store.createRun({
    agent: "codex",
    title: "Currently Running",
    prompt: "active",
    runsDir,
  });
  store.updateRun(
    activeRun.runId,
    { status: "running", pid: process.pid, sessionId: "active-swarm-thread" },
    { runsDir },
  );

  const sweep = await archiveExternalSwarmCodexThreads({
    bin: mockCodexArchiveBin,
    cwd: workDir,
    runsDir,
    env: cleanEnv,
  });
  assert.equal(sweep.ok, true, sweep.reason);
  assert.ok(sweep.archivedIds.includes("leftover-swarm-thread"));
  assert.ok(sweep.archivedIds.includes("swarm-thread-2"));
  assert.equal(sweep.archivedIds.includes("active-swarm-thread"), false);
  assert.equal(sweep.archivedIds.includes("human-desktop-thread"), false);

  const finalState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(finalState.threads["leftover-swarm-thread"].archived, true);
  assert.equal(finalState.threads["swarm-thread-2"].archived, true);
  assert.equal(finalState.threads["active-swarm-thread"].archived, false);
  assert.equal(finalState.threads["human-desktop-thread"].archived, false);
  assert.equal(store.readRun(run3.runId, { runsDir }).sessionArchived, true);
});

// ---------------------------------------------------------------------------
// 8c. Codex speed tier (--fast / --service-tier) invocation, parsing, persistence & follow-up inheritance
// ---------------------------------------------------------------------------
test("codex serviceTier: invocation builders, validation, app-server propagation, and follow-up inheritance", async (t) => {
  const root = makeTempDir(t, "codex-tier-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // 1) Pure invocation builders emit service_tier config and appServerConfig.serviceTier
  const execInv = buildCodexInvocation({
    bin: "codex",
    mode: "readonly",
    serviceTier: "fast",
    cwd: workDir,
    prompt: "fast check",
  });
  assert.ok(execInv.args.includes('service_tier="fast"'));

  const appInv = buildCodexAppServerInvocation({
    bin: "codex",
    mode: "readonly",
    serviceTier: "fast",
    effort: "xhigh",
    cwd: workDir,
    prompt: "fast app check",
    mcpArgs: [],
  });
  assert.ok(appInv.args.includes('service_tier="fast"'));
  assert.equal(appInv.appServerConfig.serviceTier, "fast");
  assert.equal(appInv.appServerConfig.effort, "xhigh");

  // 2) Invalid serviceTier rejected cleanly
  await assert.rejects(
    () =>
      spawnRun({
        agent: "codex",
        cwd: workDir,
        serviceTier: "turbo",
        prompt: "bad tier",
        swarmRoot,
        runsDir,
      }),
    /Invalid --service-tier/i,
  );

  // 3) Mock Codex app-server echoes received serviceTier + effort and resolves priority
  const tierCodexBin = createMockCli(
    binDir,
    "codex-tier",
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seenTiers = [];
let tid = "tier-thread-1";
function send(o) { console.log(JSON.stringify(o)); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    const st = msg.params?.serviceTier || "default";
    seenTiers.push(msg.method + ":" + st);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { thread: { id: tid, model: "gpt-6.2-sol", reasoningEffort: "xhigh", serviceTier: st } },
    });
    send({
      jsonrpc: "2.0",
      method: "thread/started",
      params: { thread: { id: tid, model: "gpt-6.2-sol", serviceTier: st } },
    });
    return;
  }
  if (msg.method === "turn/start") {
    const st = msg.params?.serviceTier || "default";
    seenTiers.push("turn/start:" + st);
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId: "t1", item: { type: "agentMessage", id: "m1", text: JSON.stringify(seenTiers) } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: "t1", status: "completed", items: [] } } });
    return;
  }
  if (msg.method === "thread/archive") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
rl.on("close", () => process.exit(0));
`,
  );

  const r1 = await spawnRun({
    agent: "codex",
    bin: tierCodexBin,
    cwd: workDir,
    effort: "xhigh",
    serviceTier: "fast",
    prompt: "Turn 1 fast",
    liveSteer: true,
    injectMcp: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });
  assert.equal(r1.ok, true, r1.stderrTail);
  assert.equal(r1.effort, "xhigh");
  assert.equal(r1.serviceTier, "fast");
  assert.equal(store.readRun(r1.runId, { runsDir }).resolvedServiceTier, "fast");
  assert.deepEqual(JSON.parse(r1.text), ["thread/start:fast", "turn/start:fast"]);

  // Follow-up inherits serviceTier="fast" automatically
  const r2 = await followUpRun(r1.runId, {
    bin: tierCodexBin,
    prompt: "Turn 2 inherited fast",
    liveSteer: true,
    injectMcp: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });
  assert.equal(r2.ok, true, r2.stderrTail);
  assert.equal(r2.serviceTier, "fast");
  assert.deepEqual(JSON.parse(r2.text), ["thread/resume:fast", "turn/start:fast"]);

  // Follow-up can explicitly override back to "default"
  const r3 = await followUpRun(r1.runId, {
    bin: tierCodexBin,
    serviceTier: "default",
    prompt: "Turn 3 standard",
    liveSteer: true,
    injectMcp: false,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });
  assert.equal(r3.ok, true, r3.stderrTail);
  assert.equal(r3.serviceTier, "default");
  assert.deepEqual(JSON.parse(r3.text), ["thread/resume:default", "turn/start:default"]);
});

// ---------------------------------------------------------------------------
// 9. Cross-platform POSIX base path preservation under platform="win32"
// ---------------------------------------------------------------------------
test("v2.1 cross-platform paths: POSIX base paths stay POSIX when platform='win32'", (t) => {
  // Pure path helpers must never corrupt POSIX '/...' base paths with backslashes when simulating win32
  assert.equal(
    getSwarmRoot({ LOCALAPPDATA: "/tmp/local-app-data" }, "win32", "/tmp/posix-home"),
    "/tmp/local-app-data/agy-external-swarm",
  );
  assert.equal(
    getSwarmRoot({}, "win32", "/tmp/posix-home"),
    "/tmp/posix-home/AppData/Local/agy-external-swarm",
  );
  assert.equal(
    getRunsDir({}, "win32", "/tmp/posix-home"),
    "/tmp/posix-home/AppData/Local/agy-external-swarm/runs",
  );
  // Windows drive-letter paths still keep win32 separators
  assert.equal(
    getSwarmRoot({}, "win32", "C:\\Users\\tester"),
    "C:\\Users\\tester\\AppData\\Local\\agy-external-swarm",
  );

  // Real temp-dir discovery with platform="win32" (exercises POSIX /tmp/... paths on Linux/macOS)
  const root = makeTempDir(t, "posix-win32-bins-");
  const binDir = path.join(root, "bin");
  const localAppData = path.join(root, "local-app-data");
  const claudePathExe = path.join(binDir, "claude.exe");
  const claudeFallbackExe = path.join(root, ".local", "bin", "claude.exe");
  const codexDesktopExe = path.join(localAppData, "OpenAI", "Codex", "bin", "hash1234", "codex.exe");
  makeExecutable(claudePathExe, "stub");
  makeExecutable(claudeFallbackExe, "stub");
  makeExecutable(codexDesktopExe, "stub");

  const foundClaudePath = findClaudeBin({ PATH: binDir, LOCALAPPDATA: localAppData }, "win32", root);
  assert.deepEqual(foundClaudePath, { bin: claudePathExe, source: "path" });

  const foundClaudeFallback = findClaudeBin({ PATH: "" }, "win32", root);
  assert.deepEqual(foundClaudeFallback, { bin: claudeFallbackExe, source: "fallback" });

  const grokHome = path.join(root, "grok-home");
  const defaultGrok = path.join(root, ".grok", "bin", "grok.exe");
  const customGrok = path.join(grokHome, "bin", "grok.exe");
  const grokOnPath = path.join(binDir, "grok.cmd");
  const grokNpmHome = path.join(root, "npm");
  const grokNpmBin = path.join(grokNpmHome, "node_modules", "@xai-official", "grok", "bin", "grok.js");
  for (const bin of [defaultGrok, customGrok, grokOnPath, grokNpmBin]) makeExecutable(bin, "stub");
  const grokOpts = { env: { PATH: "", GROK_HOME: grokHome, npm_config_prefix: grokNpmHome }, platform: "win32", homeDir: root };
  assert.equal(findProviderBin("grok", grokOpts).bin, customGrok);
  grokOpts.env.PATH = binDir;
  assert.equal(findProviderBin("grok", grokOpts).bin, grokOnPath);
  grokOpts.env.GROK_BIN = defaultGrok;
  assert.equal(findProviderBin("grok", grokOpts).bin, defaultGrok);
  assert.equal(findProviderBin("grok", { ...grokOpts, overrides: { grok: { bin: customGrok } } }).bin, customGrok);
  delete grokOpts.env.GROK_BIN;
  grokOpts.env.PATH = "";
  fs.unlinkSync(customGrok);
  assert.equal(findProviderBin("grok", grokOpts).bin, defaultGrok);
  fs.unlinkSync(defaultGrok);
  assert.equal(findProviderBin("grok", grokOpts).bin, grokNpmBin);

  const foundCodex = findCodexBin({ PATH: "", LOCALAPPDATA: localAppData }, "win32", root);
  assert.deepEqual(foundCodex, { bin: codexDesktopExe, source: "codex-desktop" });

  if (root.startsWith("/")) {
    assert.equal(foundClaudePath.bin.includes("\\"), false, "POSIX path must not contain backslashes");
    assert.equal(foundClaudeFallback.bin.includes("\\"), false, "POSIX path must not contain backslashes");
    assert.equal(foundCodex.bin.includes("\\"), false, "POSIX path must not contain backslashes");
  }
});

// ---------------------------------------------------------------------------
// 9b. P0/P1/P2 Hardening Regressions (killRun signaledPids, clearFinishedRunsDetailed,
//     worktree active-holder guard, Codex post-turn steer rejection, closeRunQuestion,
//     strict boolean followUpRun, buildTreeMarkdown finalOutput, porcelain -z spaces)
// ---------------------------------------------------------------------------
test("P0-1 regression: killRun on already-terminal run reports empty signaledPids/signaledIds and spares recycled PID", (t) => {
  const root = makeTempDir(t, "p0-1-kill-signaled-");
  const runsDir = path.join(root, "runs");

  const spawnSleeper = () => {
    const proc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    t.after(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    });
    return proc;
  };

  const recycledProc = spawnSleeper();
  const doneRun = store.createRun({ agent: "codex", title: "Already Done", prompt: "x", runsDir });
  store.updateRun(
    doneRun.runId,
    { status: "done", finishedAt: Date.now(), pid: recycledProc.pid },
    { runsDir },
  );

  const directRes = store.killRun(doneRun.runId, { runsDir });
  assert.equal(directRes.ok, true);
  assert.deepEqual(directRes.signaledIds, []);
  assert.deepEqual(directRes.signaledPids, []);
  assert.equal(store.isPidAlive(recycledProc.pid), true, "Terminal run historical/recycled PID must never be signaled");
  assert.equal(store.readRun(doneRun.runId, { reconcileStale: false, runsDir }).status, "done");

  // Cascade kill with an active parent and already-terminal child only signals the active PID
  const activeProc = spawnSleeper();
  const parentRun = store.createRun({ agent: "claude", title: "Active Parent", prompt: "p", runsDir });
  store.updateRun(parentRun.runId, { status: "running", pid: activeProc.pid }, { runsDir });
  const doneChild = store.createRun({
    agent: "codex",
    title: "Done Child",
    prompt: "c",
    parentRunId: parentRun.runId,
    runsDir,
  });
  store.updateRun(
    doneChild.runId,
    { status: "done", finishedAt: Date.now(), pid: recycledProc.pid },
    { runsDir },
  );

  const cascadeRes = store.killRun(parentRun.runId, { cascade: true, runsDir });
  assert.equal(cascadeRes.ok, true);
  assert.deepEqual(cascadeRes.signaledIds, [parentRun.runId]);
  assert.deepEqual(cascadeRes.signaledPids, [activeProc.pid]);
  assert.equal(store.isPidAlive(recycledProc.pid), true);
});

test("P0-2 regression: clearFinishedRunsDetailed strictly validates filters, handles empty runIds, and intersects conversationId + runIds", (t) => {
  const root = makeTempDir(t, "p0-2-clear-strict-");
  const runsDir = path.join(root, "runs");

  const rA1 = store.createRun({ agent: "claude", title: "A1", prompt: "a1", conversationId: "conv-alpha", runsDir });
  const rA2 = store.createRun({ agent: "claude", title: "A2", prompt: "a2", conversationId: "conv-alpha", runsDir });
  const rB1 = store.createRun({ agent: "codex", title: "B1", prompt: "b1", conversationId: "conv-beta", runsDir });
  for (const r of [rA1, rA2, rB1]) {
    store.updateRun(r.runId, { status: "done", finishedAt: Date.now() - 1000 }, { runsDir });
  }

  // Invalid filter arguments must throw instead of silently degrading to delete-all
  assert.throws(
    () => store.clearFinishedRunsDetailed({ conversationId: "../bad", runsDir }),
    /Invalid conversationId/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ olderThanMs: -1, runsDir }),
    /Invalid olderThanMs/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ olderThanMs: true, runsDir }),
    /Invalid olderThanMs/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ olderThanMs: Number.NaN, runsDir }),
    /Invalid olderThanMs/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ keepLatest: -1, runsDir }),
    /Invalid keepLatest/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ keepLatest: 1.5, runsDir }),
    /Invalid keepLatest/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ keepLatest: false, runsDir }),
    /Invalid keepLatest/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ runIds: "not-an-array", runsDir }),
    /Invalid runIds/i,
  );
  assert.throws(
    () => store.clearFinishedRunsDetailed({ runIds: ["../escape"], runsDir }),
    /Invalid runId/i,
  );
  assert.equal(store.listRuns({ runsDir, reconcileStale: false }).length, 3);

  // Empty runIds array deletes 0 runs (never falls back to delete-all)
  const emptyRes = store.clearFinishedRunsDetailed({ runIds: [], runsDir });
  assert.equal(emptyRes.removed, 0);
  assert.deepEqual(emptyRes.removedIds, []);
  assert.deepEqual(emptyRes.failedIds, []);
  assert.equal(store.listRuns({ runsDir, reconcileStale: false }).length, 3);

  // Intersection of conversationId + runIds deletes only runs matching BOTH
  const interRes = store.clearFinishedRunsDetailed({
    conversationId: "conv-alpha",
    runIds: [rA1.runId, rB1.runId],
    runsDir,
  });
  assert.equal(interRes.removed, 1);
  assert.deepEqual(interRes.removedIds, [rA1.runId]);
  assert.deepEqual(interRes.failedIds, []);
  assert.equal(store.readRun(rA1.runId, { reconcileStale: false, runsDir }), null);
  assert.ok(store.readRun(rA2.runId, { reconcileStale: false, runsDir }), "Unselected conv-alpha run must remain");
  assert.ok(store.readRun(rB1.runId, { reconcileStale: false, runsDir }), "Different-conversation run in runIds must remain");
});

test("P0-4 regression: findActiveRunsUsingWorktree detects active shared follow-up and markWorktreeCleaned syncs all sharing runs", (t) => {
  const root = makeTempDir(t, "p0-4-wt-shared-");
  const runsDir = path.join(root, "runs");
  const repoRoot = path.join(root, "repo");
  const wtPath = path.join(root, "worktrees", "shared-wt-01");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(wtPath, { recursive: true });

  const sharedWorktree = {
    path: wtPath,
    branch: "ext-swarm/shared-wt-01",
    baseBranch: "main",
    repoRoot,
    managed: true,
    cleaned: false,
  };

  const oldRun = store.createRun({
    agent: "claude",
    title: "Initial Worktree Run",
    prompt: "first",
    cwd: wtPath,
    worktree: sharedWorktree,
    runsDir,
  });
  store.updateRun(oldRun.runId, { status: "done", finishedAt: Date.now() - 2000 }, { runsDir });

  const followRun = store.createRun({
    agent: "claude",
    title: "Follow-up Sharing Worktree",
    prompt: "second",
    cwd: wtPath,
    parentRunId: oldRun.runId,
    worktree: sharedWorktree,
    runsDir,
  });
  store.updateRun(followRun.runId, { status: "running", pid: process.pid }, { runsDir });

  // Active follow-up sharing the managed worktree must be detected
  const holders = store.findActiveRunsUsingWorktree(wtPath, sharedWorktree.branch, { runsDir });
  assert.equal(holders.length, 1);
  assert.equal(holders[0].runId, followRun.runId);

  // Once follow-up finishes, no active holders remain
  store.updateRun(followRun.runId, { status: "done", finishedAt: Date.now() }, { runsDir });
  assert.deepEqual(store.findActiveRunsUsingWorktree(wtPath, sharedWorktree.branch, { runsDir }), []);

  // Marking oldRun's worktree cleaned syncs cleaned: true across ALL runs sharing that worktree
  const cleaned = store.markWorktreeCleaned(oldRun.runId, { runsDir });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.run.worktree.cleaned, true);
  assert.equal(
    store.readRun(oldRun.runId, { reconcileStale: false, runsDir }).worktree.cleaned,
    true,
  );
  assert.equal(
    store.readRun(followRun.runId, { reconcileStale: false, runsDir }).worktree.cleaned,
    true,
  );
  assert.ok(Array.isArray(cleaned.updatedIds), "markWorktreeCleaned should return updatedIds");
  assert.ok(cleaned.updatedIds.includes(oldRun.runId));
  assert.ok(cleaned.updatedIds.includes(followRun.runId));
});

test("P1-4 regression: Codex Live Steer post-turn turn/start rejection cleanly closes stdin without hanging", async (t) => {
  const root = makeTempDir(t, "p1-4-codex-post-turn-reject-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const rejectCodexBin = createMockCli(
    binDir,
    "codex-post-turn-reject",
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const threadId = "01900000-0000-7000-8000-000000009999";
let turnStartCount = 0;
function send(obj) { console.log(JSON.stringify(obj)); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex-reject" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId, model: "gpt-6.2-astra" } } });
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: threadId, model: "gpt-6.2-astra" } } });
    return;
  }
  if (msg.method === "turn/start") {
    turnStartCount += 1;
    if (turnStartCount === 1) {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
      send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId: "turn-1", item: { type: "commandExecution", id: "cmd-1", command: "TURN1_ACTIVE" } } });
      return;
    }
    // Wait longer than the 80ms closeTimer to verify startingTurnCount guards against early close,
    // then reject post-turn turn/start to verify idle close is rescheduled instead of hanging stdin.
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Post-turn start rejected" } });
    }, 130);
    return;
  }
  if (msg.method === "turn/steer") {
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed", items: [] } } });
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Turn already completed" } });
    return;
  }
  if (msg.method === "thread/archive") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
rl.on("close", () => process.exit(0));
`,
  );

  const handle = await spawnRun({
    agent: "codex",
    bin: rejectCodexBin,
    cwd: workDir,
    prompt: "Initial turn",
    liveSteer: true,
    injectMcp: false,
    wait: false,
    timeoutSec: 5,
    env: { ...sandboxEnv(), AGY_SWARM_CONSOLE_DIR: swarmRoot },
    swarmRoot,
    runsDir,
  });

  // Wait deterministically until turn-1 is active on the runner
  const readyDeadline = Date.now() + 5000;
  while (Date.now() < readyDeadline) {
    const events = store.readRunEvents(handle.runId, { runsDir });
    if (events.some((ev) => String(ev.text || "").includes("TURN1_ACTIVE"))) break;
    await new Promise((r) => setTimeout(r, 15));
  }

  const steerRes = await steerRun(
    handle.runId,
    { message: "POST_TURN_FAIL", sender: "claude", mode: "steer", waitForDeliveryMs: 4000 },
    { runsDir },
  );
  assert.equal(steerRes.ok, false);
  assert.equal(steerRes.delivered, false);
  assert.match(steerRes.reason || "", /Post-turn start rejected/i);

  const finalRes = await handle.promise;
  assert.equal(
    finalRes.timedOut,
    false,
    "Codex Live Steer must close stdin cleanly after post-turn turn/start rejection instead of hanging",
  );
  assert.equal(finalRes.ok, true, finalRes.stderrTail);
});

test("P1-8, P1-9, P1-12, and P2-2 regressions: closeRunQuestion, strict dangerFullAccess, buildTreeMarkdown finalOutput, and porcelain -z spaces", async (t) => {
  const root = makeTempDir(t, "p1-p2-regressions-");
  const swarmRoot = path.join(root, "swarm");
  const runsDir = path.join(swarmRoot, "runs");
  const repoDir = path.join(root, "repo");
  initTempGitRepo(repoDir);

  // P1-8: closeRunQuestion clears needsInput cleanly (and respects questionId)
  const qRun = store.createRun({ agent: "claude", title: "Question Close Run", prompt: "q", runsDir });
  store.updateRun(qRun.runId, { status: "running", pid: process.pid }, { runsDir });
  const asked1 = store.askRunQuestion(qRun.runId, { prompt: "Continue?" }, { runsDir });
  assert.equal(asked1.ok, true);
  assert.equal(store.readRun(qRun.runId, { reconcileStale: false, runsDir }).needsInput, true);

  const wrongIdClose = store.closeRunQuestion(qRun.runId, "q_mismatch", { reason: "wrong id", runsDir });
  assert.equal(wrongIdClose.ok, true);
  assert.equal(wrongIdClose.closed, false);
  assert.equal(store.readRun(qRun.runId, { reconcileStale: false, runsDir }).needsInput, true);

  const closed1 = store.closeRunQuestion(qRun.runId, asked1.question.id, {
    reason: "Timed out waiting for answer",
    runsDir,
  });
  assert.equal(closed1.ok, true);
  assert.equal(closed1.closed, true);
  assert.equal(closed1.run.needsInput, false);
  assert.ok(closed1.run.pendingQuestion?.closedAt > 0);
  assert.equal(closed1.run.pendingQuestion?.closeReason, "Timed out waiting for answer");
  assert.equal(store.readRun(qRun.runId, { reconcileStale: false, runsDir }).needsInput, false);

  // Empty questionId closes any active unanswered question
  const asked2 = store.askRunQuestion(qRun.runId, { prompt: "Second?" }, { runsDir });
  assert.equal(asked2.ok, true);
  const closed2 = store.closeRunQuestion(qRun.runId, "", { reason: "Run finished", runsDir });
  assert.equal(closed2.ok, true);
  assert.equal(closed2.closed, true);
  assert.equal(closed2.run.needsInput, false);

  // P1-9: followUpRun & spawnRun reject string "false" for dangerFullAccess instead of coercing to true
  const doneRun = store.createRun({
    agent: "claude",
    cwd: repoDir,
    title: "FollowUp Strict Bool",
    prompt: "init",
    runsDir,
  });
  store.updateRun(
    doneRun.runId,
    { status: "done", finishedAt: Date.now(), sessionId: "sess-p1-9-strict" },
    { runsDir },
  );
  await assert.rejects(
    () =>
      followUpRun(doneRun.runId, {
        prompt: "follow up",
        dangerFullAccess: "false",
        runsDir,
        swarmRoot,
      }),
    /dangerFullAccess/i,
  );
  await assert.rejects(
    () =>
      spawnRun({
        agent: "claude",
        cwd: repoDir,
        prompt: "spawn strict",
        dangerFullAccess: "false",
        runsDir,
        swarmRoot,
      }),
    /dangerFullAccess/i,
  );

  // P1-12: buildTreeMarkdown prefers actual finalOutput / assistant text over "Turn completed" lifecycle markers
  const mdRun1 = store.createRun({
    agent: "codex",
    title: "Markdown FinalOutput Meta",
    prompt: "summarize",
    runsDir,
  });
  store.updateRun(
    mdRun1.runId,
    {
      status: "done",
      finishedAt: Date.now(),
      finalTextPreview: "Actual assistant conclusion...",
      finalOutput: "Actual assistant conclusion:\n- Root cause resolved cleanly.",
    },
    { runsDir },
  );
  store.appendEvent(mdRun1.runId, { kind: "text", label: "MSG", text: "Earlier text" }, { runsDir });
  store.appendEvent(mdRun1.runId, { kind: "final", label: "DONE", text: "Turn completed" }, { runsDir });
  const md1 = store.buildTreeMarkdown(mdRun1.runId, { runsDir });
  assert.ok(
    md1.includes("**Final Output**\n\nActual assistant conclusion:\n- Root cause resolved cleanly."),
    `Expected finalOutput in markdown Final Output section, got:\n${md1}`,
  );
  assert.equal(md1.includes("**Final Output**\n\nTurn completed"), false);

  const mdRun2 = store.createRun({
    agent: "codex",
    title: "Markdown FinalOutput Fallback Text",
    prompt: "summarize 2",
    runsDir,
  });
  store.updateRun(
    mdRun2.runId,
    { status: "done", finishedAt: Date.now(), finalTextPreview: "Short preview" },
    { runsDir },
  );
  store.appendEvent(
    mdRun2.runId,
    { kind: "text", label: "MSG", text: "Assistant response from timeline event." },
    { runsDir },
  );
  store.appendEvent(mdRun2.runId, { kind: "final", label: "DONE", text: "Turn completed" }, { runsDir });
  const md2 = store.buildTreeMarkdown(mdRun2.runId, { runsDir });
  assert.ok(
    md2.includes("**Final Output**\n\nAssistant response from timeline event."),
    `Expected assistant text event over Turn completed marker, got:\n${md2}`,
  );
  assert.equal(md2.includes("**Final Output**\n\nTurn completed"), false);

  // P2-2: inspectChangedFiles properly parses filenames with spaces via porcelain=v1 -z
  fs.writeFileSync(path.join(repoDir, "file with spaces.txt"), "v1\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "old file name.txt"), "rename me\n", "utf8");
  runGit(repoDir, ["add", "file with spaces.txt", "old file name.txt"]);
  runGit(repoDir, ["commit", "-m", "add spaced files"]);

  fs.writeFileSync(path.join(repoDir, "file with spaces.txt"), "v2\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "untracked report with spaces.txt"), "draft\n", "utf8");
  runGit(repoDir, ["mv", "old file name.txt", "renamed file with spaces.txt"]);

  const changed = inspectChangedFiles(repoDir);
  assert.equal(changed.isGit, true);
  assert.ok(
    changed.files.some((f) => f.status === "M" && f.path === "file with spaces.txt"),
    `Expected modified spaced filename without leading-char truncation: ${JSON.stringify(changed.files)}`,
  );
  assert.ok(
    changed.files.some((f) => f.status === "??" && f.path === "untracked report with spaces.txt"),
    `Expected untracked spaced filename without quotes: ${JSON.stringify(changed.files)}`,
  );
  assert.ok(
    changed.files.some(
      (f) =>
        f.status === "R" &&
        f.path.includes("renamed file with spaces.txt") &&
        !f.path.includes('"'),
    ),
    `Expected renamed spaced filename parsed cleanly: ${JSON.stringify(changed.files)}`,
  );
});

// ---------------------------------------------------------------------------
// 10. Portability scan across v2.1 backend-core files
// ---------------------------------------------------------------------------
test("v2.1 backend-core files contain zero hardcoded personal username or machine-specific paths", () => {
  const forbiddenUser = ["CIA", "LLO"].join("");
  const filesToScan = [
    "lib/worktree.mjs",
    "lib/models.mjs",
    "lib/store.mjs",
    "lib/runner.mjs",
    "tests/unit/v21-core.test.mjs",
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
