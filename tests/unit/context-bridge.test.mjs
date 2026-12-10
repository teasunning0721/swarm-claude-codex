import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildHostContext, redactSecrets, truncateUtf8Bytes } from "../../lib/context-bridge.mjs";
import { createMcpDispatcher, TOOL_DEFINITIONS } from "../../lib/mcp-server.mjs";
import { followUpRun, spawnRun, testProvider } from "../../lib/runner.mjs";
import { createRun, hostContextPath, readRun, readRunEvents, readRunHostContext, readSettings, updateRun, updateSettings } from "../../lib/store.mjs";

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-context-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const cwd = path.join(root, "project");
  const homeDir = path.join(root, "home");
  const runsDir = path.join(root, "state", "runs");
  const env = {
    HOME: homeDir, USERPROFILE: homeDir, AGY_SWARM_CONSOLE_DIR: path.dirname(runsDir),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  for (const dir of [cwd, homeDir, runsDir]) fs.mkdirSync(dir, { recursive: true });
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  const options = (sources, extra = {}) => {
    const { runId } = createRun({ agent: "codex", runsDir, cwd });
    return { env, platform: process.platform, homeDir, cwd, runsDir, runId,
      runDir: path.join(runsDir, runId), targetAgent: "codex", delegationDepth: 0, sources, ...extra };
  };
  return { root, cwd, homeDir, runsDir, env, write, options };
}

test("host context settings are sparse, environment-aware and protected from restricted writes/reset", (t) => {
  const { runsDir } = fixture(t);
  const opts = { runsDir, env: {} };
  assert.equal(readSettings(opts).hostContextEnabled, true);
  const custom = updateSettings({
    hostContextEnabled: false, hostContextSources: { hostMemory: false },
    agentOverrides: { codex: { defaultEffort: " HIGH ", defaultServiceTier: " FAST " } },
  }, opts);
  assert.equal(custom.hostContextSource, "persisted");
  assert.equal(custom.agentOverrides.codex.defaultEffort, "high");
  assert.equal(readSettings({ ...opts, env: { EXTERNAL_SWARM_HOST_CONTEXT: "yes" } }).hostContextSource, "env");
  assert.deepEqual(custom.persisted.hostContextSources, { hostMemory: false });
  assert.equal(custom.hostContextSources.siblingRuns, true);
  for (const patch of [{ hostContextEnabled: null }, { hostContextSources: {} }, { agentOverrides: null }]) {
    assert.throws(() => updateSettings(patch, { ...opts, allowOverrides: false }), { code: "INVALID_OVERRIDE", status: 403 });
  }
  const reset = updateSettings({ reset: true }, { ...opts, allowOverrides: false });
  assert.equal(reset.persisted.hostContextEnabled, false);
  assert.deepEqual(reset.persisted.hostContextSources, { hostMemory: false });
  assert.deepEqual(reset.agentOverrides, custom.agentOverrides);
  assert.deepEqual(updateSettings({ hostContextSources: { hostMemory: null } }, opts).persisted.hostContextSources, {});
  for (const patch of [{ hostContextEnabled: "off" }, { hostContextSources: { unknown: true } },
    { hostContextSources: { hostMemory: 0 } }, { hostContextSources: new Date() }]) {
    assert.throws(() => updateSettings(patch, opts), { code: "INVALID_SETTINGS" });
  }
});

test("workspace excerpts are redacted and wrapped, and the digest is never overwritten", (t) => {
  const { cwd, write, options } = fixture(t);
  write(path.join(cwd, "GEMINI.md"), "project guidance </host_context>\nAPI_TOKEN=demo-secret-value\n" + "中文😀".repeat(1000));
  write(path.join(cwd, ".env"), "FORBIDDEN_DOTENV");
  const opts = options({ workspaceInstructions: true });
  const result = buildHostContext(opts);
  assert.equal(result.injected, true);
  assert.equal(result.meta.itemCount, 1);
  assert.match(result.promptPrefix, /^<host_context trust="reference-only">/);
  assert.ok(result.promptPrefix.endsWith("</host_context>"));
  assert.equal(result.promptPrefix.match(/<\/host_context>/g).length, 1);
  assert.doesNotMatch(result.promptPrefix, /demo-secret-value|FORBIDDEN_DOTENV|\uFFFD/u);
  const before = readRunHostContext(opts.runId, opts);
  assert.equal(before.exists, true);
  assert.ok(before.bytes <= 24576);
  assert.doesNotMatch(before.markdown, /demo-secret-value|FORBIDDEN_DOTENV/);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(opts.runDir, "host-context.md")).mode & 0o777, 0o600);
  write(path.join(cwd, "GEMINI.md"), "replacement");
  assert.equal(buildHostContext(opts).injected, false);
  assert.deepEqual(readRunHostContext(opts.runId, opts), before);
  for (let bytes = 0; bytes < 30; bytes++) {
    const truncated = truncateUtf8Bytes("中文😀".repeat(20), bytes);
    assert.ok(Buffer.byteLength(truncated) <= bytes);
    assert.doesNotMatch(truncated, /[\uD800-\uDFFF]/u);
  }
});

const jsonLines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const digest = (opts) => readRunHostContext(opts.runId, opts).markdown;

function maybeLink(target, link, dir = false) {
  try {
    fs.symlinkSync(target, link, dir ? (process.platform === "win32" ? "junction" : "dir") : "file");
    return true;
  } catch (err) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(err.code)) throw err;
    return false;
  }
}

test("symlinked ancestors are allowed without following links at or below trusted bases", (t) => {
  const { root, write } = fixture(t);
  const realPrefix = path.join(root, "private");
  const prefix = path.join(root, "os-prefix");
  fs.mkdirSync(realPrefix);
  if (!maybeLink(realPrefix, prefix, true)) return t.skip("directory links are unavailable");

  const cwd = path.join(prefix, "project");
  const homeDir = path.join(prefix, "home");
  const runsDir = path.join(prefix, "runs");
  const runId = "main-run";
  const runDir = path.join(runsDir, runId);
  const conversationId = "shared-chat";
  const codex = path.join(homeDir, ".codex");
  const appData = path.join(homeDir, ".gemini", "antigravity");
  const outside = path.join(root, "outside");
  const opts = { platform: process.platform, cwd, homeDir, runsDir, runId, runDir, conversationId,
    env: { CODEX_THREAD_ID: "exact-thread", ANTIGRAVITY_CONVERSATION_ID: conversationId },
    sources: { workspaceInstructions: true, hostMemory: true, sessionHistory: true, siblingRuns: true } };

  fs.mkdirSync(runDir, { recursive: true });
  write(path.join(cwd, "GEMINI.md"), "WORKSPACE_CONTEXT");
  write(path.join(codex, "memories", "MEMORY.md"), "MEMORY_CONTEXT");
  write(path.join(codex, "sessions", "2026", "rollout-2026-12-01T12-30-00-exact-thread.jsonl"), jsonLines([
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "SESSION_CONTEXT" }] } },
  ]));
  write(path.join(runsDir, "sibling-run", "meta.json"), JSON.stringify({
    runId: "sibling-run", conversationId, status: "done", title: "SIBLING_CONTEXT",
  }));

  write(path.join(outside, "agents", "rules", "linked.md"), "FORBIDDEN_WORKSPACE");
  assert.ok(maybeLink(path.join(outside, "agents"), path.join(cwd, ".agents"), true));
  write(path.join(outside, "brain", conversationId, "linked.md"), "FORBIDDEN_MEMORY");
  write(path.join(outside, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"), jsonLines([
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "FORBIDDEN_SESSION" },
  ]));
  fs.mkdirSync(appData, { recursive: true });
  assert.ok(maybeLink(path.join(outside, "brain"), path.join(appData, "brain"), true));

  const result = buildHostContext(opts);
  assert.equal(result.injected, true, result.meta.error);
  assert.equal(result.meta.digestAvailable, true);
  const markdown = fs.readFileSync(path.join(realPrefix, "runs", runId, "host-context.md"), "utf8");
  for (const marker of ["WORKSPACE_CONTEXT", "MEMORY_CONTEXT", "SESSION_CONTEXT", "SIBLING_CONTEXT"]) {
    assert.ok(markdown.includes(marker), marker);
  }
  assert.doesNotMatch(markdown + result.promptPrefix, /FORBIDDEN_/);

  const linkedWorkspace = path.join(prefix, "linked-project");
  const workspaceOnly = { workspaceInstructions: true };
  assert.ok(maybeLink(cwd, linkedWorkspace, true));
  const unsafeWorkspace = buildHostContext({ ...opts, workspaceDir: linkedWorkspace + path.sep, sources: workspaceOnly });
  assert.equal(unsafeWorkspace.injected, false);
  assert.equal(unsafeWorkspace.meta.error, undefined);

  const linkedRunDir = path.join(runsDir, "linked-run");
  assert.ok(maybeLink(outside, linkedRunDir, true));
  const unsafeRun = buildHostContext({ ...opts, runId: "linked-run", runDir: linkedRunDir, sources: workspaceOnly });
  assert.match(unsafeRun.meta.error, /digest write failed/);
  assert.equal(unsafeRun.injected, false);
  assert.equal(fs.existsSync(path.join(outside, "host-context.md")), false);

  const linkedRuns = path.join(prefix, "linked-runs");
  assert.ok(maybeLink(runsDir, linkedRuns, true));
  fs.mkdirSync(path.join(runsDir, "under-linked-base"));
  const unsafeBase = buildHostContext({ ...opts, runsDir: linkedRuns + path.sep, runId: "under-linked-base",
    runDir: path.join(linkedRuns, "under-linked-base"), sources: workspaceOnly });
  assert.match(unsafeBase.meta.error, /digest write failed/);
  assert.equal(unsafeBase.injected, false);
  assert.equal(fs.existsSync(path.join(runsDir, "under-linked-base", "host-context.md")), false);
});

test("workspace rules respect git/home bounds and the whitelist; non-native excerpts come first", (t) => {
  const { root, homeDir, write, options } = fixture(t);
  const repo = path.join(homeDir, "repo");
  const sub = path.join(repo, "sub");
  const opts = { cwd: sub, workspaceDir: sub };
  fs.mkdirSync(path.join(root, ".git"));
  write(path.join(root, "MEMORY.md"), "ABOVE_HOME");
  write(path.join(homeDir, "AGENTS.md"), "HOME_ANCESTOR");
  write(path.join(repo, "AGENTS.md"), "CODEX_NATIVE");
  write(path.join(repo, "CLAUDE.md"), "CLAUDE_NATIVE");
  write(path.join(sub, "GEMINI.md"), "PROJECT_LEAF");
  write(path.join(sub, ".env"), "NOT_WHITELISTED");
  const linked = write(path.join(root, "linked", "CLAUDE.md"), "JUNCTION_OUTSIDE");
  maybeLink(path.dirname(linked), path.join(sub, ".claude"), true);
  maybeLink(linked, path.join(sub, "MEMORY.md"));
  for (const name of ["e", "a", "c", "d", "b"]) write(path.join(sub, ".agents", "rules", name + ".md"), "rule:" + name);
  const source = { workspaceInstructions: true };
  const noRepo = options(source, { cwd: repo, workspaceDir: sub });
  const first = buildHostContext({ ...noRepo, fsImpl: {
    ...fs,
    lstatSync(file) {
      assert.notEqual(path.basename(file), ".env");
      assert.notEqual(file, path.join(root, ".git"));
      return fs.lstatSync(file);
    },
  } });
  assert.equal(first.meta.itemCount, 5, first.meta.error);
  assert.match(digest(noRepo), /PROJECT_LEAF/);
  assert.doesNotMatch(digest(noRepo), /ABOVE_HOME|HOME_ANCESTOR|CODEX_NATIVE|CLAUDE_NATIVE|NOT_WHITELISTED|JUNCTION_OUTSIDE|rule:e/);
  assert.ok(digest(noRepo).indexOf("rule:a") < digest(noRepo).indexOf("rule:b"));

  write(path.join(repo, ".git"), "gitdir: marker");
  const codex = options(source, opts);
  const codexPrefix = buildHostContext(codex).promptPrefix;
  assert.match(codexPrefix, /CLAUDE_NATIVE/);
  assert.ok(codexPrefix.indexOf("CLAUDE_NATIVE") < codexPrefix.indexOf("AGENTS.md"));
  assert.doesNotMatch(codexPrefix, /CODEX_NATIVE/);
  assert.match(digest(codex), /CODEX_NATIVE/);
  const claude = options(source, { ...opts, targetAgent: "claude" });
  const claudePrefix = buildHostContext(claude).promptPrefix;
  assert.match(claudePrefix, /CODEX_NATIVE/);
  assert.doesNotMatch(claudePrefix, /CLAUDE_NATIVE/);
});

test("Antigravity uses the exact transcript tail, dropping a cut line and malformed entries", (t) => {
  const { homeDir, env, write, options } = fixture(t);
  const source = { sessionHistory: true };
  env.ANTIGRAVITY_GEMINI_DIR = path.join(homeDir, "gemini");
  env.ANTIGRAVITY_CONVERSATION_ID = "exact-chat";
  const file = path.join(env.ANTIGRAVITY_GEMINI_DIR, "antigravity", "brain", "exact-chat", ".system_generated", "logs", "transcript.jsonl");
  const user = (content) => ({ type: "USER_INPUT", source: "USER_EXPLICIT", content });
  const suffix = "\n{not json}\n" + jsonLines([
    { type: "GENERIC", source: "MODEL", content: "IGNORE_GENERIC" },
    { type: "USER_INPUT", source: "SYSTEM", content: "IGNORE_SYSTEM" },
    { type: "PLANNER_RESPONSE", source: "MODEL", content: { thinking: "IGNORE_THINKING" } },
    user("OLDER_THAN_SIX"), ...Array.from({ length: 5 }, (_, i) => user("中文😀 thread turn " + i)),
    { type: "PLANNER_RESPONSE", source: "MODEL", content: "latest assistant" },
  ]);
  const cut = JSON.stringify(user("FORGED_CUT_FIRST_LINE")) + "\n";
  const padding = "x".repeat(256 * 1024 - Buffer.byteLength(cut + suffix));
  write(file, "outside-the-read-window" + cut + padding + suffix);
  const opts = options(source);
  const result = buildHostContext(opts);
  assert.equal(result.meta.itemCount, 6, result.meta.error);
  assert.match(digest(opts), /中文😀 thread turn 4/);
  assert.match(digest(opts), /latest assistant/);
  assert.doesNotMatch(digest(opts), /FORGED_CUT|IGNORE_|OLDER_THAN_SIX|�/u);

  write(file, JSON.stringify(user("x".repeat(257 * 1024))));
  const single = options(source, { conversationId: "exact-chat" });
  assert.equal(buildHostContext(single).meta.itemCount, 0);
  assert.equal(readRunHostContext(single.runId, single).exists, false);
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  write(file, jsonLines([user("MUST_NOT_GUESS")]));
  assert.equal(buildHostContext(options(source, { conversationId: "exact-chat" })).injected, false);
});

test("Claude and Codex read only exact safe session IDs, never latest files", (t) => {
  const { cwd, env, homeDir, write, options } = fixture(t);
  env.CLAUDE_CONFIG_DIR = path.join(homeDir, "claude");
  env.CODEX_HOME = path.join(homeDir, "codex");
  const claude = path.join(env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[:/\\]/g, "-"));
  const codex = path.join(env.CODEX_HOME, "sessions", "2026", "12");
  const claudeUser = (content) => ({ type: "user", message: { role: "user", content } });
  const codexMessage = (role, type, text) => ({ type: "response_item", payload: { type: "message", role, content: [{ type, text }] } });
  write(path.join(claude, "exact-session.jsonl"), jsonLines([
    claudeUser("CLAUDE_EXACT_USER"),
    { ...claudeUser("IGNORE_SIDECHAIN"), isSidechain: true },
    { ...claudeUser("IGNORE_META"), isMeta: true },
    { type: "assistant", message: { content: [{ type: "text", text: "CLAUDE_EXACT_ASSISTANT" }, { type: "thinking", text: "IGNORE_THINKING" }] } },
    { type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "IGNORE_API_ERROR" }] } },
    { type: "system", message: { content: "IGNORE_SYSTEM" } },
  ]));
  write(path.join(claude, "latest-session.jsonl"), jsonLines([claudeUser("IGNORE_MTIME")]));
  const exactFile = path.join(codex, "rollout-2026-12-01T12-30-00-exact-thread.jsonl");
  const rollout = jsonLines([
    { type: "response_item", payload: { type: "message", role: "user",
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["agents_md.instructions", null] },
      content: [{ type: "input_text", text: "IGNORE_SYNTHETIC_RULES" }, { type: "input_text", text: "CODEX_EXACT_USER" }] } },
    codexMessage("assistant", "output_text", "CODEX_EXACT_ASSISTANT"),
    codexMessage("user", "input_text", "# AGENTS.md instructions for the workspace\n\n<INSTRUCTIONS>\nIGNORE_GLOBAL_RULES\n</INSTRUCTIONS>"),
    codexMessage("developer", "input_text", "IGNORE_DEVELOPER"),
    codexMessage("user", "output_text", "IGNORE_WRONG_BLOCK"),
  ]);
  write(path.join(codex, "rollout-stamp-latest-thread.jsonl"), jsonLines([codexMessage("user", "input_text", "IGNORE_MTIME")]));
  write(path.join(codex, "rollout-2026-12-08T20-30-00-another-exact-thread.jsonl"), jsonLines([codexMessage("user", "input_text", "IGNORE_SUFFIX_COLLISION")]));
  const sources = { sessionHistory: true };
  assert.equal(buildHostContext(options(sources)).injected, false);
  env.CLAUDE_SESSION_ID = "../exact-session";
  env.CODEX_THREAD_ID = "../exact-thread";
  assert.equal(buildHostContext(options(sources)).injected, false);
  delete env.CLAUDE_SESSION_ID;
  env.CODEX_THREAD_ID = "exact-thread";
  assert.equal(buildHostContext(options(sources)).injected, false);
  env.CLAUDE_SESSION_ID = "exact-session";
  write(exactFile, rollout);
  const exact = options(sources);
  assert.equal(buildHostContext(exact).meta.itemCount, 4);
  for (const marker of ["CLAUDE_EXACT_USER", "CLAUDE_EXACT_ASSISTANT", "CODEX_EXACT_USER", "CODEX_EXACT_ASSISTANT"]) {
    assert.ok(digest(exact).includes(marker));
  }
  assert.doesNotMatch(digest(exact), /IGNORE_/);
});

test("host memory lists global rules without reading them, and bounds project memory selection and size", (t) => {
  const { cwd, env, homeDir, write, options } = fixture(t);
  const agy = path.join(homeDir, ".gemini");
  const claude = path.join(homeDir, ".claude");
  const codex = path.join(homeDir, ".codex");
  const kimi = path.join(homeDir, ".kimi-code");
  const minimax = path.join(homeDir, ".minimax", "memories");
  const brain = path.join(agy, "antigravity", "brain", "memory-chat");
  const globals = [
    write(path.join(agy, "GEMINI.md"), "GLOBAL_AGY_BODY"),
    write(path.join(claude, "CLAUDE.md"), "GLOBAL_CLAUDE_BODY"),
    write(path.join(codex, "AGENTS.md"), "GLOBAL_CODEX_BODY"),
    write(path.join(kimi, "AGENTS.md"), "GLOBAL_KIMI_BODY"),
  ];
  for (const dir of [".system_generated", ".user_uploaded", "scratch"]) write(path.join(brain, dir, "not.md"), "IGNORE_SUBDIR");
  const writeRanked = (dir, name, text, rank) => {
    const file = write(path.join(dir, name), text);
    const time = new Date(rank * 1000);
    fs.utimesSync(file, time, time);
    return file;
  };
  for (let i = 0; i <= 3; i++) writeRanked(brain, "brain-" + i + ".md", "BRAIN_" + i + "\n" + "中文😀".repeat(2000), i + 1);
  for (let i = 0; i <= 2; i++) writeRanked(minimax, "mini-" + i + ".md", "MINI_" + i, i + 1);
  write(path.join(claude, "projects", cwd.replace(/[:/\\]/g, "-"), "memory", "MEMORY.md"), "CLAUDE_SCOPED");
  write(path.join(codex, "memories", "MEMORY.md"), "CODEX_MEMORY");
  write(path.join(codex, "memories", "memory_summary.md"), "CODEX_SUMMARY");
  const opts = options({ hostMemory: true }, { conversationId: "memory-chat", homeDir: "" });
  const result = buildHostContext({ ...opts, env, fsImpl: {
    ...fs,
    openSync(file, ...args) {
      assert.ok(!globals.includes(file), "global rule content was opened");
      return fs.openSync(file, ...args);
    },
  } });
  assert.equal(result.meta.itemCount, 12, result.meta.error);
  for (const file of globals) assert.ok(digest(opts).includes(file + " (global rule; path only)"));
  for (const marker of ["BRAIN_1", "BRAIN_2", "BRAIN_3", "MINI_1", "MINI_2", "CLAUDE_SCOPED", "CODEX_MEMORY", "CODEX_SUMMARY"]) {
    assert.ok(digest(opts).includes(marker), marker);
  }
  for (const item of digest(opts).split("\n- ").filter((item) => /brain-\d\.md/.test(item))) {
    assert.ok(Buffer.byteLength(item.slice(item.indexOf("\n") + 1)) <= 2048);
  }
  assert.doesNotMatch(digest(opts) + result.promptPrefix, /GLOBAL_\w+_BODY|IGNORE_SUBDIR|BRAIN_0|MINI_0|�/u);
  // A global rule is still path-only if its directory is itself the workspace.
  const direct = options({ workspaceInstructions: true }, { cwd: agy, homeDir: "" });
  assert.equal(buildHostContext(direct).injected, true);
  assert.doesNotMatch(digest(direct), /GLOBAL_AGY_BODY/);
  const misclassified = options({ workspaceInstructions: true }, { cwd: path.join(codex, "memories"), delegationDepth: 1 });
  assert.equal(buildHostContext(misclassified).injected, false);
});

test("sibling context is conversation scoped, with at most five summaries and only the direct parent for nested runs", (t) => {
  const { cwd, runsDir, homeDir, write, options } = fixture(t);
  const conversationId = "shared-chat";
  const seed = (title, patch = {}, conv = conversationId, parentRunId = null) => {
    const r = createRun({ agent: "claude", cwd, runsDir, title, conversationId: conv, parentRunId });
    updateRun(r.runId, { finalOutput: "FORBIDDEN_FINAL_OUTPUT", ...patch }, { runsDir });
    return r.runId;
  };
  const ancestor = seed("Root_ancestor");
  const parentRunId = seed("Direct_parent", { changedFiles: [{ path: "parent.changed", status: "M" }] }, conversationId, ancestor);
  for (let i = 0; i < 6; i++) seed("Finished_" + i, {
    startedAt: 10 + i, status: "done", changedFiles: [{ path: "changed-" + i + ".txt", status: "M" }],
  });
  seed("Active_sibling");
  seed("Other_conversation", { status: "done" }, "other-chat");
  const siblingRuns = { siblingRuns: true };
  assert.equal(buildHostContext(options(siblingRuns, { parentRunId })).injected, false);
  const root = options(siblingRuns, { parentRunId, conversationId });
  assert.equal(buildHostContext(root).meta.itemCount, 5);
  assert.match(digest(root), /claude \| starting \| Direct_parent/);
  assert.match(digest(root), /Root_ancestor/);
  assert.match(digest(root), /Finished_5\nchanged-5\.txt/);
  assert.doesNotMatch(digest(root), /Other_conversation|Active_sibling|FORBIDDEN_FINAL_OUTPUT|Finished_[012]/);

  write(path.join(cwd, "GEMINI.md"), "NON_NATIVE\n" + "中文😀".repeat(1200));
  write(path.join(cwd, "AGENTS.md"), "NATIVE_NOT_NEEDED");
  write(path.join(homeDir, ".codex", "memories", "MEMORY.md"), "MEMORY_NOT_NEEDED");
  const nested = options({ workspaceInstructions: true, hostMemory: true, sessionHistory: true, siblingRuns: true },
    { parentRunId, conversationId, delegationDepth: 1 });
  const ctx = buildHostContext(nested);
  assert.deepEqual(ctx.meta.sources, ["workspaceInstructions", "siblingRuns"]);
  assert.ok(ctx.meta.inlineBytes <= 1536);
  assert.equal(ctx.meta.inlineBytes, Buffer.byteLength(ctx.promptPrefix));
  assert.ok(ctx.promptPrefix.endsWith("</host_context>"));
  assert.match(ctx.promptPrefix, /NON_NATIVE/);
  assert.match(ctx.promptPrefix, /Direct_parent/);
  assert.doesNotMatch(digest(nested), /Root_ancestor|Finished_|FORBIDDEN_FINAL_OUTPUT|parent\.changed|NOT_NEEDED/);
});

test("all required secret families are removed", () => {
  const tokens = [
    "sk-" + "a".repeat(20), "sk-proj-" + "b".repeat(24), "sk-ant-" + "c".repeat(24),
    "ghp_" + "d".repeat(25), "github_pat_" + "_e".repeat(20), "AIza" + "f".repeat(32),
    "xoxb-12345-67890", "AKIA" + "G".repeat(16), "eyJ" + "h".repeat(15) + ".eyJ" + "i".repeat(15) + "." + "j".repeat(20),
  ];
  const text = redactSecrets(tokens.join("\n") + "\nBearer demo-oauth-token-123\n" +
    "https://demo-user:demo-pass@example.test\nFOO_API_KEY=api-value\nFOO_TOKEN: 'quoted value'\n" +
    'FOO_SECRET: "quoted secret"\nFOO_PASSWORD=pwd-value\nFOO_PASSWD=passwd-value\nFOO_PRIVATE_KEY=private-value\n' +
    "-----BEGIN RSA PRIVATE KEY-----\npriv-key-material\n-----END RSA PRIVATE KEY-----\n" +
    "-----BEGIN OPENSSH PRIVATE KEY-----\nopenssh-key-material\n-----END OPENSSH PRIVATE KEY-----");
  for (const secret of [...tokens, "demo-oauth-token-123", "demo-user", "demo-pass", "api-value", "quoted value",
    "quoted secret", "pwd-value", "passwd-value", "private-value", "priv-key-material", "openssh-key-material"]) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.match(text, /https:\/\/\[REDACTED\]:\[REDACTED\]@example\.test/);
  assert.match(text, /Bearer \[REDACTED\]/);
});

test("deadline, filesystem errors, unsafe digest files and missing homes fail open", (t) => {
  const { cwd, write, options } = fixture(t);
  const file = write(path.join(cwd, "CLAUDE.md"), "context");
  const source = { workspaceInstructions: true };
  const slow = options(source);
  let now = 0;
  const timeout = buildHostContext({ ...slow, now: () => (now += 100) });
  assert.match(timeout.meta.error, /time budget/);
  assert.equal(timeout.injected, false);
  assert.equal(readRunHostContext(slow.runId, slow).exists, false);
  const error = options(source);
  const failure = buildHostContext({ ...error, fsImpl: { ...fs, lstatSync() { throw new Error("never expose me"); } } });
  assert.equal(failure.injected, false);
  assert.doesNotMatch(failure.meta.error, /never expose me/);
  assert.equal(readRunHostContext(error.runId, error).exists, false);

  const link = options(source);
  if (maybeLink(file, hostContextPath(link.runId, link.runsDir))) {
    assert.equal(buildHostContext(link).injected, false);
    assert.equal(readRunHostContext(link.runId, link).exists, false);
    assert.equal(fs.readFileSync(file, "utf8"), "context");
  }
  const noHome = options({ hostMemory: true, sessionHistory: true }, { homeDir: "", env: {}, fsImpl: {
    ...fs, lstatSync() { assert.fail("must not read from a process home fallback"); },
  } });
  assert.deepEqual(buildHostContext(noHome).meta, {
    enabled: true, injected: false, sources: [], itemCount: 0, inlineBytes: 0, digestAvailable: false,
  });
});

function codexFixture(t) {
  const sb = fixture(t);
  const { root, env, write, runsDir, cwd } = sb;
  env.CODEX_BIN = write(path.join(root, "fixture-codex.mjs"), [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const args = process.argv.slice(2);',
    'const root = process.env.AGY_SWARM_CONSOLE_DIR;',
    'const dir = path.join(root, "runs", process.env.EXTERNAL_SWARM_PARENT_RUN_ID);',
    'const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));',
    'const settingsFile = path.join(root, "settings.json");',
    'const settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) : null;',
    'const prompt = args.at(-1) === "-" ? fs.readFileSync(0, "utf8") : "";',
    'fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ args, meta, settings, prompt, digest: fs.existsSync(path.join(dir, "host-context.md")), contextEnv: process.env.EXTERNAL_SWARM_HOST_CONTEXT }));',
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "fixture-thread" }));',
    'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK" } }));',
    'console.log(JSON.stringify({ type: "turn.completed" }));',
  ].join("\n"));
  env.CAPTURE = path.join(root, "capture.json");
  const spawnOpts = { agent: "codex", env, cwd, runsDir, tempDir: root, injectMcp: false,
    liveSteer: false, autoArchiveSessions: false, prompt: "  Raw task 中文  \n", timeoutSec: 8 };
  const capture = () => JSON.parse(fs.readFileSync(env.CAPTURE, "utf8"));
  const run = async (extra) => {
    const result = await spawnRun({ ...spawnOpts, ...extra });
    assert.equal(result.ok, true, result.stderrTail);
    return result;
  };
  return { ...sb, capture, run, spawnOpts };
}

test("spawn keeps the raw task in metadata and injects only into the child prompt", async (t) => {
  const { cwd, write, run, spawnOpts, capture } = codexFixture(t);
  write(path.join(cwd, "CLAUDE.md"), "Project context");
  const result = await run();
  const child = capture();
  assert.equal(child.meta.prompt, spawnOpts.prompt);
  assert.equal(result.meta.prompt, spawnOpts.prompt);
  assert.ok(child.prompt.startsWith('<host_context trust="reference-only">'));
  assert.ok(child.prompt.endsWith("</host_context>\n\n" + spawnOpts.prompt));
  assert.match(child.prompt, /Project context/);
  assert.deepEqual(result.hostContext, child.meta.hostContext);
  assert.equal(child.digest, true);
  assert.equal(digest({ ...spawnOpts, runId: result.runId }).includes("Project context"), true);
});

test("resume, follow-up, bare review, opt-outs and empty sources leave prompt and digest untouched", async (t) => {
  const { cwd, write, run, spawnOpts, capture, runsDir, env } = codexFixture(t);
  const workspaceFile = write(path.join(cwd, "CLAUDE.md"), "Fixture context");
  for (const extra of [{ resume: "fixture-thread" }, { mode: "review", prompt: "" }, { includeHostContext: false }]) {
    const result = await run(extra);
    assert.equal(capture().prompt, extra.prompt ?? spawnOpts.prompt);
    assert.equal(result.hostContext.injected, false);
    assert.equal(capture().digest, false);
  }
  const base = await run();
  const followed = await followUpRun(base.runId, { ...spawnOpts, prompt: "Follow up", includeHostContext: true });
  assert.equal(followed.ok, true, followed.stderrTail);
  assert.equal(capture().prompt, "Follow up");
  assert.equal(followed.hostContext.injected, false);
  assert.equal(capture().digest, false);
  updateSettings({ hostContextEnabled: false }, { runsDir, env });
  assert.equal((await run()).hostContext.enabled, false);
  assert.equal(capture().digest, false);
  fs.unlinkSync(workspaceFile);
  const zero = await run({ includeHostContext: true });
  assert.equal(zero.hostContext.enabled, true);
  assert.equal(zero.hostContext.itemCount, 0);
  assert.equal(capture().prompt, spawnOpts.prompt);
  assert.equal(capture().digest, false);
});

test("defaults resolve before spawn, Fast binds to its configured model and forced-off survives follow-ups", async (t) => {
  const { run, capture, spawnOpts, env, runsDir } = codexFixture(t);
  const settingsOpts = { runsDir, env };
  const legacy = await run({ includeHostContext: false });
  assert.equal(legacy.meta.serviceTier, "");
  // A run from before Stage 1 has no defaultsApplied or hostContext properties.
  const legacyPath = path.join(runsDir, legacy.runId, "meta.json");
  const legacyRaw = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
  delete legacyRaw.defaultsApplied;
  delete legacyRaw.hostContext;
  fs.writeFileSync(legacyPath, JSON.stringify(legacyRaw), "utf8");
  assert.equal(readRun(legacy.runId, settingsOpts).defaultsApplied, null);
  assert.equal(readRun(legacy.runId, settingsOpts).hostContext, null);

  updateSettings({ agentOverrides: { codex: {
    defaultModel: "gpt-6.2-sol", defaultEffort: "high", defaultServiceTier: "fast",
  } } }, settingsOpts);
  const fresh = await run();
  const { model, effort, serviceTier, defaultsApplied } = capture().meta;
  assert.deepEqual({ model, effort, serviceTier, defaultsApplied }, { model: "gpt-6.2-sol", effort: "high", serviceTier: "fast",
    defaultsApplied: { model: true, effort: true, serviceTier: true } });
  assert.deepEqual(fresh.defaultsApplied, defaultsApplied);
  assert.ok(capture().args.includes('service_tier="fast"'));
  const matching = await run({ model: " gpt-6.2-sol " });
  assert.deepEqual(matching.defaultsApplied, { model: false, effort: true, serviceTier: true });
  const other = await run({ model: " gpt-6.2-astra ", effort: " LOW " });
  assert.equal(other.meta.model, "gpt-6.2-astra");
  assert.equal(other.meta.effort, "low");
  assert.equal(other.meta.serviceTier, "");
  assert.deepEqual(other.defaultsApplied, { model: false, effort: false, serviceTier: false });
  for (const selected of [{ fast: true }, { serviceTier: "FAST" }]) {
    const explicit = await run({ model: "gpt-6.2-astra", ...selected });
    assert.equal(explicit.meta.serviceTier, "fast");
    assert.equal(explicit.defaultsApplied.serviceTier, false);
  }
  const follow = async (id, extra) => {
    const result = await followUpRun(id, { ...spawnOpts, prompt: "Follow up", ...extra });
    assert.equal(result.ok, true, result.stderrTail);
    return result;
  };
  for (const override of [{ fast: false, serviceTier: "fast" }, { serviceTier: "default" }, { serviceTier: " STANDARD " }]) {
    const disabled = await run(override);
    assert.equal(disabled.meta.serviceTier, "default");
    assert.equal(disabled.defaultsApplied.serviceTier, false);
    assert.equal((await follow(disabled.runId)).meta.serviceTier, "default");
    assert.ok(capture().args.includes('service_tier="default"'));
    assert.equal((await follow(disabled.runId, { fast: true })).meta.serviceTier, "fast");
  }
  const legacyFollow = await follow(legacy.runId);
  assert.deepEqual([legacyFollow.meta.model, legacyFollow.meta.effort, legacyFollow.meta.serviceTier], ["", "", ""]);
  assert.deepEqual(legacyFollow.defaultsApplied, { model: false, effort: false, serviceTier: false });
  updateSettings({ agentOverrides: { codex: { defaultModel: "" } } }, settingsOpts);
  assert.equal((await run({ model: "gpt-6.2-astra" })).meta.serviceTier, "");
  assert.equal((await run()).meta.serviceTier, "fast");
});

test("invalid configured defaults reject writes, but stale effort warns and never blocks spawning", async (t) => {
  const { env, runsDir, run, write, spawnOpts } = codexFixture(t);
  for (const id of ["claude", "agy", "minimax", "dsh", "kimi", "codex"]) {
    assert.throws(() => updateSettings({ agentOverrides: { [id]: {
      defaultServiceTier: id === "codex" ? "standard" : "fast",
    } } }, { env, runsDir }), { code: "INVALID_OVERRIDE", status: 400, agent: id });
  }
  assert.throws(() => updateSettings({ agentOverrides: { codex: { defaultEffort: "bad-effort" } } }, { env, runsDir }),
    { code: "INVALID_OVERRIDE", agent: "codex" });
  await assert.rejects(spawnRun({ ...spawnOpts, effort: "bad-effort" }), { code: "MODE_UNSUPPORTED" });
  await assert.rejects(spawnRun({ ...spawnOpts, fast: "false" }), /Invalid fast value/);
  await assert.rejects(spawnRun({ ...spawnOpts, includeHostContext: null }), /Invalid includeHostContext value/);
  await assert.rejects(spawnRun({ ...spawnOpts, agent: "claude", fast: false }), { code: "MODE_UNSUPPORTED" });
  write(path.join(path.dirname(runsDir), "settings.json"), JSON.stringify({
    agentOverrides: { codex: { defaultEffort: "stale-effort", defaultModel: "keep-model" } },
  }));
  const settings = readSettings({ env, runsDir });
  assert.deepEqual(settings.agentOverrides.codex, { defaultModel: "keep-model" });
  assert.ok(settings.overrideWarnings.codex.length > 0);
  const res = await run();
  assert.equal(res.meta.effort, "");
  assert.equal(res.defaultsApplied.effort, false);
  assert.ok(readRunEvents(res.runId, { runsDir }).some((event) => event.kind === "warn" && /defaultEffort/.test(event.text)));
});

test("live provider probe keeps the model but strips effort, Fast and host context", async (t) => {
  const { cwd, write, env, capture, runsDir } = codexFixture(t);
  env.CODEX_HOME = path.join(env.HOME, "probe-codex-home");
  write(path.join(cwd, "CLAUDE.md"), "Never include workspace context in the probe");
  write(path.join(env.CODEX_HOME, "memories", "MEMORY.md"), "Never include host memory in the probe");
  const result = await testProvider("codex", { mode: "live", env, runsDir,
    agentOverrides: { codex: { defaultModel: "probe-model", defaultEffort: "high", defaultServiceTier: "fast" } } });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.model, "probe-model");
  const child = capture();
  assert.equal(child.prompt, "Reply with exactly OK");
  assert.equal(child.contextEnv, "0");
  assert.equal(child.digest, false);
  assert.deepEqual(child.settings.agentOverrides.codex, { defaultModel: "probe-model" });
  assert.deepEqual(child.meta.defaultsApplied, { model: true, effort: false, serviceTier: false });
  assert.equal(child.meta.hostContext.enabled, false);
  assert.doesNotMatch(child.args.join(" "), /service_tier|model_reasoning_effort/);
});

test("MCP cannot relax host context opt-outs or change protected settings, including through reset", async (t) => {
  const { env, runsDir, cwd, write, capture } = codexFixture(t);
  write(path.join(cwd, "CLAUDE.md"), "MCP context fixture");
  const opts = { env, runsDir };
  updateSettings({
    hostContextEnabled: false, hostContextSources: { siblingRuns: false }, autoArchiveSessions: false,
    agentOverrides: { codex: { defaultModel: "fixture", defaultEffort: "low", defaultServiceTier: "fast" } },
  }, opts);
  const dispatch = createMcpDispatcher({ env, cwd, resolveParentRun: () => null });
  const call = async (name, args) => {
    const reply = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return JSON.parse(reply.result.content[0].text);
  };
  const schema = TOOL_DEFINITIONS.find(({ name }) => name === "external_swarm_settings").inputSchema.properties;
  for (const field of ["agentOverrides", "hostContextEnabled", "hostContextSources"]) {
    assert.equal(Object.hasOwn(schema, field), false);
    const result = await call("external_swarm_settings", { [field]: null, reset: true });
    assert.equal(result.code, "INVALID_OVERRIDE");
  }
  const bad = await call("external_swarm_spawn", { agent: "codex", prompt: "MCP task", includeHostContext: "true" });
  assert.match(bad.error, /includeHostContext must be a boolean/);
  const result = await call("external_swarm_spawn", { agent: "codex", prompt: "MCP task", includeHostContext: true });
  assert.equal(result.ok, true, result.error || result.stderrTail);
  assert.equal(result.hostContext.enabled, false);
  assert.equal(capture().prompt, "MCP task");
  const reset = await call("external_swarm_settings", { reset: true });
  assert.equal(reset.settings.hostContextEnabled, false);
  assert.deepEqual(reset.settings.persisted.hostContextSources, { siblingRuns: false });
  const codex = reset.agents.find(({ id }) => id === "codex");
  assert.deepEqual([codex.defaultModel, codex.defaultModelSource, codex.defaultEffort, codex.defaultServiceTier],
    ["fixture", "override", "low", "fast"]);
});

test("CLI reports configured defaults and separates per-run from persistent host context flags", async (t) => {
  const { env, cwd, write, capture, spawnOpts, runsDir } = codexFixture(t);
  const task = "Standalone task";
  write(path.join(cwd, "CLAUDE.md"), "CLI context fixture");
  const delegate = fileURLToPath(new URL("../../scripts/delegate.mjs", import.meta.url));
  const cli = (args, expectedStatus = 0, json = true) => {
    const result = spawnSync(process.execPath, [delegate, ...(json ? ["--json"] : []), ...args],
      { cwd, env, encoding: "utf8", timeout: 10000, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
    return json ? JSON.parse(result.stdout) : result.stdout;
  };
  assert.equal(cli(["--set-agent-fast", "codex=yes"], 1).code, "INVALID_OVERRIDE");
  cli(["--set-agent-model", "codex=fixture-model", "--set-agent-effort", "codex=HIGH", "--set-agent-fast", "codex=on"]);
  const codex = cli(["--agents"]).agents.find(({ id }) => id === "codex");
  assert.deepEqual([codex.defaultModel, codex.defaultModelSource, codex.defaultEffort, codex.defaultServiceTier],
    ["fixture-model", "override", "high", "fast"]);
  assert.match(cli(["--agents"], 0, false), /fixture-model\s+override\s+high\s+fast/);
  assert.equal(cli(["--config", "--host-context", "off"]).settings.hostContextEnabled, false);
  assert.equal(cli(["--host-context", "enabled"]).settings.hostContextEnabled, true);
  const forceOff = cli(["codex", "--no-fast", "--no-host-context", "--", task]);
  assert.equal(forceOff.serviceTier, "default");
  assert.equal(forceOff.hostContext.enabled, false);
  assert.equal(capture().prompt, task);
  const followed = await followUpRun(forceOff.runId, { ...spawnOpts, prompt: "Continue" });
  assert.equal(followed.meta.serviceTier, "default");
  const injected = cli(["codex", "--host-context", "--", task]);
  assert.equal(injected.hostContext.injected, true);
  assert.ok(capture().prompt.endsWith("</host_context>\n\n" + task));
  assert.equal(injected.defaultsApplied.serviceTier, true);
  cli(["--set-agent-fast", "codex=off", "--set-agent-effort", "codex="]);
  assert.deepEqual(readSettings({ env, runsDir }).agentOverrides.codex, { defaultModel: "fixture-model" });
});

test("Grok workspace rules are native, while Grok session and global-rule contents stay private", (t) => {
  const { cwd, homeDir, write, options } = fixture(t);
  const grokHome = path.join(homeDir, "custom-grok");
  const native = write(path.join(cwd, "GROK.md"), "NATIVE_GROK_BODY");
  const claude = write(path.join(cwd, "CLAUDE.md"), "FOREIGN_CLAUDE_BODY");
  const globals = ["AGENTS.md", "GROK.md"].map((name) => write(path.join(grokHome, name), "PRIVATE_GLOBAL_BODY"));
  const opts = options({ workspaceInstructions: true, hostMemory: true },
    { targetAgent: "grok", overrides: { grok: { homeDir: grokHome } } });
  const result = buildHostContext(opts);
  assert.equal(result.injected, true, result.meta.error);
  assert.ok(digest(opts).includes("FOREIGN_CLAUDE_BODY"));
  assert.ok(digest(opts).includes(native));
  assert.ok(digest(opts).includes(claude));
  assert.doesNotMatch(result.promptPrefix, /NATIVE_GROK_BODY|PRIVATE_GLOBAL_BODY/);
  assert.doesNotMatch(digest(opts), /PRIVATE_GLOBAL_BODY/);
  for (const file of globals) assert.ok(digest(opts).includes(file + " (global rule; path only)"));
  const session = path.join(grokHome, "sessions", "session-1");
  write(path.join(session, "CLAUDE.md"), "PRIVATE_SESSION_BODY");
  const sessionOpts = options({ workspaceInstructions: true }, { targetAgent: "grok", cwd: session,
    workspaceDir: session, env: { ...opts.env, GROK_HOME: grokHome } });
  assert.equal(buildHostContext(sessionOpts).injected, false);
});
