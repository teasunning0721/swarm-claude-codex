import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createStreamParser } from "../../lib/parsers.mjs";
import * as runner from "../../lib/runner.mjs";
import * as mcp from "../../lib/mcp-server.mjs";
import * as providers from "../../lib/providers.mjs";
import * as models from "../../lib/models.mjs";
import { PROVIDER_ORDER, SwarmError } from "../../lib/providers.mjs";
import { getProviderConfigPaths, getRunsDir, getSwarmRoot } from "../../lib/paths.mjs";
import { createRun, readRun, readRunEvents, runDir, readSettings, updateRun, updateSettings } from "../../lib/store.mjs";
import { detectGrokFlavor, getCachedGrokFlavor, getProviderMcpStatus, syncProviderMcp } from "../../lib/host-mcp.mjs";
import { getCliInstallPlan, runSetup } from "../../scripts/setup.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Verbatim anonymized NDJSON from Phase 0 sections 1a, 1b, 2a and 3c.
const AGY = String.raw`{"event":"init","conversation_id":"<conv-id-1>","init":{"model":"gemini-4-carbon-low","cwd":"<workspace>","tools":["ask_custom_permission","ask_permission","ask_question","...","run_command","view_file","write_to_file"],"permission_mode":"always-proceed"}}
{"event":"step_update","step_update":{"conversation_id":"<conv-id-1>","step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"<conv-id-1>","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"OK\n","duration_seconds":4.5335669,"usage":{"input_tokens":9312,"output_tokens":5,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":9317}}}
{"event":"result","result":{"conversation_id":"<conv-id-1>","status":"SUCCESS","response":"OK\n","duration_seconds":4.5791542,"num_turns":1,"usage":{"input_tokens":9312,"output_tokens":5,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":9317}}}`;

const AGY_DENIED = String.raw`{"event":"init","conversation_id":"<conv-id-2>","init":{"model":"gemini-4-carbon-low","cwd":"<workspace>","tools":["...","run_command","view_file","write_to_file"],"permission_mode":"request-review"}}
{"event":"step_update","step_update":{"conversation_id":"<conv-id-2>","step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"<conv-id-2>","step_index":1,"state":"DONE","step_type":"agent_response","duration_seconds":4.4358931,"usage":{"input_tokens":9707,"output_tokens":64,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":9771}}}
{"event":"step_update","step_update":{"conversation_id":"<conv-id-2>","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"Set-Content -Path \"sandbox_test.txt\" -Value \"hi\""}}}}
{"event":"step_update","step_update":{"conversation_id":"<conv-id-2>","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","duration_seconds":0.1068574,"tool_info":{"name":"run_command","parameters":{"CommandLine":"Set-Content -Path \"sandbox_test.txt\" -Value \"hi\""},"error":{"type":"TOOL_ERROR","message":"permission check failed for unsandboxed \"Set-Content -Path \\\"sandbox_test.txt\\\" -Value \\\"hi\\\"\": user denied permission to run command:\nSet-Content -Path \"sandbox_test.txt\" -Value \"hi\"\nDo not attempt to circumvent this denial..."}}}}
{"event":"result","result":{"conversation_id":"<conv-id-2>","status":"SUCCESS","response":"","duration_seconds":4.4645246,"num_turns":1,"usage":{"input_tokens":9707,"output_tokens":64,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":9771},"denied_actions":[{"action":"command","display_name":"Bash"}]}}`;

const KIMI_ONLINE = String.raw`{"role":"meta","type":"system.version","version":"2.5.3"}
{"role":"assistant","content":"OK"}
{"role":"meta","type":"session.resume_hint","session_id":"session_<uuid>","command":"kimi -r session_<uuid>","content":"To resume this session: kimi -r session_<uuid>"}`;

const KIMI = String.raw`{"role":"meta","type":"system.version","version":"2.5.3"}
{"role":"assistant","tool_calls":[{"type":"function","id":"call_1","function":{"name":"Read","arguments":"{\"path\":\"<workspace>/sample.txt\"}"}}]}
{"role":"tool","tool_call_id":"call_1","content":"1\thello-from-sample"}
{"role":"assistant","content":"OK"}
{"role":"meta","type":"session.resume_hint","session_id":"session_<uuid>","command":"kimi -r session_<uuid>","content":"To resume this session: kimi -r session_<uuid>"}`;

const DSH = String.raw`{"type":"session","sessionId":"session-00000000-0000-0000-0000-000000000001","cwd":"<workspace>"}
{"type":"status","phase":"turn_start","turn":1}
{"type":"status","phase":"step_start","turn":1,"step":1}
{"type":"thinking","text":"Inspecting file..."}
{"type":"text","text":"Let me check."}
{"type":"tool_call","callId":"call_1","tool":"fs_read","input":{"path":"README.md"}}
{"type":"tool_result","callId":"call_1","status":"completed","result":"# Hello"}
{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":1200,"outputTokens":45,"totalTokens":1245,"cacheReadTokens":800,"reasoningTokens":20}}
{"type":"status","phase":"step_start","turn":1,"step":2}
{"type":"text","text":"OK"}
{"type":"status","phase":"step_end","turn":1,"step":2,"usage":{"inputTokens":1300,"outputTokens":2,"totalTokens":1302,"cacheReadTokens":1100}}
{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}
{"type":"final","sessionId":"session-00000000-0000-0000-0000-000000000001","reason":{"kind":"completed"},"text":"OK"}`;

const DSH_ERROR = String.raw`{"type":"error","message":"a task is required, for example: dsh --profile headless \"run the tests\""}`;

function parse(agent, ndjson) {
  const events = [], raw = [];
  const p = createStreamParser(agent, { onRawMessage: (event) => raw.push(event) });
  const buf = Buffer.from(ndjson.trim());
  for (let i = 0; i < buf.length; i += 13) {
    p.feedStdout(buf.subarray(i, i + 13), (event) => events.push(event));
  }
  p.flush((event) => events.push(event));
  assert.deepEqual(raw, ndjson.trim().split("\n").map((line) => JSON.parse(line)));
  return { ...p.getState(), events };
}

test("AGY real NDJSON: result usage, deduplicated tool error and denied actions", () => {
  const ok = parse("antigravity-cli", AGY);
  assert.equal(ok.sessionId, "<conv-id-1>");
  assert.equal(ok.model, "gemini-4-carbon-low");
  assert.equal(ok.finalText, "OK\n");
  assert.deepEqual(ok.usage, { inputTokens: 9312, cachedInputTokens: 0, outputTokens: 5, reasoningTokens: 0 });
  assert.equal(ok.terminalStatus, "done");

  const denied = parse("agy", AGY_DENIED);
  assert.equal(denied.toolCount, 1);
  assert.equal(denied.terminalStatus, "done");
  assert.ok(denied.events.some((event) => event.label === "T-ERR" && event.kind === "warn"));
  assert.ok(denied.events.some((event) => event.kind === "warn" && /denied/i.test(event.text)));
});

test("AGY terminal status: print_timeout wins over SUCCESS", () => {
  for (const [status, terminalStatus, finished_reason, flag, label] of [
    ["SUCCESS", "failed", "print_timeout", "timedOut", "TIMEOUT"],
    ["CANCELED", "stopped", "", "isError", "STOP"],
    ["INTERRUPTED", "stopped", "", "isError", "STOP"],
    ["WAITING", "failed", "", "needsInput", "WAIT"],
    ["ERROR", "failed", "", "isError", "FAIL"],
  ]) {
    const state = parse("agy", JSON.stringify({ event: "result", result: { status, finished_reason } }));
    assert.equal(state.terminalStatus, terminalStatus);
    assert.equal(state.isError, true);
    assert.equal(state[flag], true);
    assert.ok(state.events.some((event) => event.label === label));
  }
});

test("DSH real NDJSON: both steps contribute usage and final retains all text", () => {
  const state = parse("dsh", DSH);
  assert.equal(state.sessionId, "session-00000000-0000-0000-0000-000000000001");
  assert.equal(state.finalText, "OK");
  assert.equal(state.toolCount, 1);
  assert.equal(state.terminalStatus, "done");
  assert.deepEqual(state.usage, { inputTokens: 2500, cachedInputTokens: 1900, outputTokens: 47, reasoningTokens: 20 });
  assert.match(parse("dsh", DSH_ERROR).protocolError, /a task is required/);
  const text = "长".repeat(12000);
  const aborted = parse("dsh", JSON.stringify({ type: "final", reason: { kind: "aborted" }, text }));
  assert.equal(aborted.finalText, text);
  assert.equal(aborted.terminalStatus, "stopped");
  assert.equal(aborted.isError, true);
});

test("Kimi real NDJSON: tool-bearing assistant text is not final and unreported usage stays null", () => {
  assert.equal(parse("kimi", KIMI_ONLINE).finalText, "OK");
  const state = parse("kimi", KIMI + '\n{"role":"assistant","content":"not final","tool_calls":[{"id":"call_2","function":{"name":"Read"}}]}');
  assert.equal(state.sessionId, "session_<uuid>");
  assert.equal(state.finalText, "OK");
  assert.equal(state.lastAssistantText, "OK");
  assert.equal(state.toolCount, 2);
  assert.equal(state.usage, null);
  assert.ok(state.events.some((event) => event.label === "T-OK" && event.text.includes("Read")));
});

test("All seven builders use their own protocol flags; long prompts use UTF-8 byte limits", (t) => {
  const opts = { bin: process.execPath, prompt: "汉".repeat(7000), tempDir: sandbox(t).home, injectMcp: false };
  const agy = runner.buildProviderInvocation("agy", { ...opts, model: "gemini-4-carbon-low", effort: "high" });
  assert.deepEqual(agy.args, ["--output-format", "stream-json", "--print-timeout", "0s", "--mode", "plan", "--model", "gemini-4-carbon-low", "--input-format", "stream-json"]);
  assert.equal(JSON.parse(agy.stdinText).message.content, opts.prompt);
  assert.equal(agy.keepStdinOpen, true);
  assert.equal(agy.closeStdinOnEvent, "agy-result");
  const minimax = runner.buildProviderInvocation("mcode", { ...opts, bin: "entry.mjs" });
  assert.equal(minimax.runtime, "node");
  assert.equal(minimax.readonlyEnforcement, "prompt-only");
  assert.match(minimax.stdinText, /read.only/i);
  const dsh = runner.buildProviderInvocation("deepseek", opts);
  assert.equal(dsh.args[0], "headless");
  assert.equal(dsh.permissionPreset, "read-only");
  const kimi = runner.buildProviderInvocation("kimi-code", opts);
  assert.equal(kimi.extraEnv.KIMI_CODE_SESSION_LOCK, "0");
  assert.equal(kimi.readonlyEnforcement, "tool-filtered");
  assert.ok(kimi.args.includes("--agent-file"));
  assert.equal(runner.buildProviderInvocation("cc", opts).args.includes("--verbose"), true);
  assert.equal(runner.buildProviderInvocation("gpt", opts).args.includes("exec"), true);
  assert.ok(runner.buildProviderInvocation("grok", { ...opts, grokFlavor: "grok-build" }).args.includes("--prompt-file"));
});

test("MCP matches a parent PID directly or through up to six hops", () => {
  const parent = { pid: 20, runId: "parent", rootRunId: "root", agent: "dsh", depth: 2, conversationId: "chat", status: "running" };
  for (const hops of [0, 1, 3, 6, 7]) {
    let calls = 0;
    const result = mcp.resolveParentRunFromProcessTree({
      env: {}, startPid: parent.pid + hops, listRunsFn: () => [parent],
      getParentPid: (pid) => { calls++; return pid - 1; },
    });
    assert.equal(result?.parentRunId ?? null, hops === 7 ? null : parent.runId);
    assert.equal(calls, Math.min(hops, 6));
    if (result) assert.deepEqual(result, { parentRunId: "parent", rootRunId: "root", conversationId: "chat", depth: 3, caller: "dsh" });
  }
});

test("MCP caller inference preserves Antigravity App and recognizes each CLI", () => {
  for (const [name, expected] of [
    ["Antigravity", "antigravity"], ["antigravity-cli", "agy"], ["agy", "agy"],
    ["Claude Code", "claude"], ["Codex", "codex"], ["mcode", "minimax"],
    ["MiniMax Code", "minimax"], ["DeepSeek Harness", "dsh"], ["dsh", "dsh"],
    ["Kimi Code", "kimi"], ["Grok Build", "grok"], ["unknown", ""],
  ]) assert.equal(mcp.inferCallerFromClientInfo({ name }), expected);
});

function sandbox(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-providers-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"),
    LOCALAPPDATA: path.join(home, "local"), AGY_SWARM_CONSOLE_DIR: path.join(home, "swarm"),
    EXTERNAL_SWARM_HOST_CONTEXT: "0",
    PATH: path.join(home, "bin"), npm_config_prefix: path.join(home, "npm"),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
  };
  return { home, env, runsDir: path.join(env.AGY_SWARM_CONSOLE_DIR, "runs") };
}

test("setup supports seven install plans and verifies optional providers", (t) => {
  for (const id of PROVIDER_ORDER) assert.equal(getCliInstallPlan(id).agent, id);
  assert.throws(() => getCliInstallPlan("unknown"), /Unsupported CLI agent/);
  const { home, env } = sandbox(t);
  const report = runSetup({ verify: true, skipAntigravity: true, skipSkills: true, skipClaude: true, skipCodex: true }, { env, homeDir: home });
  assert.equal(report.ok, true);
  assert.deepEqual(Object.keys(report.binaries), PROVIDER_ORDER);
  assert.deepEqual(Object.keys(report.providers), PROVIDER_ORDER);
});


// Phase 0 section 4 is source verification, not a live MiniMax recording.
// This contract fixture follows the upstream ExecEventProjector / ExecResult.
const MINIMAX = [
  { type: "exec.started", sessionId: "session-1" },
  { type: "session.started", sessionId: "session-1" },
  { type: "turn.started" },
  { type: "item.started", item: { id: "i:reasoning", type: "reasoning", contentDelta: "Inspecting" } },
  { type: "item.started", item: { id: "i:tool", type: "tool_call", toolCall: { name: "Read", input: { path: "README.md" } } } },
  { type: "item.completed", item: { id: "i:tool", type: "tool_call", toolCall: { name: "Read", output: "OK" } } },
  { type: "item.started", item: { id: "i:message", type: "agent_message", contentDelta: "Str" } },
  { type: "item.updated", item: { id: "i:message", type: "agent_message", contentDelta: "eam answer" } },
  { type: "turn.completed", model: { providerId: "default-provider", modelId: "default-model" }, usage: { inputTokens: 22, cacheReadTokens: 8, outputTokens: 5 } },
  { type: "exec.completed", result: { schemaVersion: 1, type: "exec.result", sessionId: "session-1", status: "succeeded", output: "OK" } },
].map((line, i) => JSON.stringify({ schemaVersion: 1, sequence: i + 1, timestampMs: 1, runId: "run-1", sessionId: "session-1", turnId: "turn-1", ...line })).join("\n");

test("MiniMax source contract: streamed deltas, model identity, tool calls, result, and structured review", () => {
  const parsed = parse("minimax", MINIMAX);
  assert.equal(parsed.lastAssistantText, "Stream answer");
  assert.equal(parsed.sessionId, "session-1");
  assert.equal(parsed.model, "default-provider/default-model");
  assert.equal(parsed.finalText, "OK");
  assert.equal(parsed.toolCount, 1);
  assert.equal(parsed.terminalStatus, "done");
  assert.ok(parsed.events.some((e) => e.label === "TOOL" && e.text === "Read README.md"));
  assert.deepEqual(parsed.usage, { inputTokens: 22, cachedInputTokens: 8, outputTokens: 5, reasoningTokens: 0 });
  const output = { type: "review.result", verdict: "needs_changes" };
  const json = (event) => JSON.stringify({ schemaVersion: 1, ...event });
  assert.deepEqual(JSON.parse(parse("minimax", json({
    type: "exec.completed", result: { status: "succeeded", output },
  })).finalText), output);
  for (const type of ["exec.failed", "turn.failed", "error", "exec.completed"]) {
    const state = parse("minimax", json({ type, status: "failed", error: { message: "fixture failed" } }));
    assert.equal(state.protocolError, "fixture failed");
    assert.equal(state.isError, true);
    assert.equal(state.terminalStatus, "failed");
  }
});

test("builder permissions, review flags, resume flags and model/effort don't cross protocols", (t) => {
  const { home, env } = sandbox(t);
  const opts = { env, bin: process.execPath, cwd: home, tempDir: home, prompt: "Task" };
  const agy = runner.buildAgyInvocation({ ...opts, mode: "review", base: "main", dangerFullAccess: false, effort: "max", resume: "prev" });
  assert.deepEqual(agy.args.slice(4, -1), ["--disable-slash-commands", "--mode", "accept-edits", "--effort", "max", "--conversation", "prev", "-p"]);
  assert.match(agy.args.at(-1), /base ref "main"/);
  const full = runner.buildAgyInvocation({ ...opts, mode: "write" });
  assert.ok(full.args.includes("--dangerously-skip-permissions"));
  assert.equal(runner.buildAgyInvocation({ ...opts, prompt: "x".repeat(20 * 1024) }).keepStdinOpen, false);

  const mm = runner.buildMinimaxInvocation({ ...opts, mode: "review", uncommitted: true, model: "model", effort: "high" });
  const promptFile = after(mm.args, "--append-system-prompt-file");
  assert.ok(mm.tempOutputFile && promptFile);
  assert.deepEqual(mm.args, ["exec", "review", "--cwd", home, "--output-format", "stream-json", "-o", mm.tempOutputFile,
    "--append-system-prompt-file", promptFile, "--model", "model", "--effort", "high"]);
  assert.equal(mm.stdinText, null);
  assert.deepEqual(mm.tempFiles, [promptFile]);
  assert.equal(fs.readFileSync(promptFile, "utf8"), "Task");
  if (process.platform !== "win32") assert.equal(fs.statSync(promptFile).mode & 0o777, 0o600);
  for (const dangerFullAccess of [true, false]) {
    const write = runner.buildMinimaxInvocation({ ...opts, mode: "write", dangerFullAccess });
    assert.equal(after(write.args, "--permission"), dangerFullAccess ? "full" : "smart");
    assert.equal(write.stdinText, "Task");
  }
  const bareReview = runner.buildMinimaxInvocation({ ...opts, mode: "review", prompt: "" });
  assert.equal(bareReview.stdinText, null);
  assert.equal(bareReview.args.includes("--append-system-prompt-file"), false);
  assert.deepEqual(bareReview.tempFiles, []);

  const kimi = runner.buildKimiInvocation({ ...opts, resume: "prev", model: "model", effort: "max" });
  assert.equal(after(kimi.args, "-S"), "prev");
  assert.equal(after(kimi.args, "-m"), "model");
  assert.equal(kimi.readonlyEnforcement, "prompt-only");
  assert.match(after(kimi.args, "-p"), /^Read-only task:/);
  assert.equal(kimi.args.includes("--agent-file"), false);
  assert.ok(["-y", "--yolo", "--auto", "--plan"].every((flag) => !kimi.args.includes(flag)));
  assert.deepEqual(kimi.extraEnv, { KIMI_CODE_SESSION_LOCK: "0", KIMI_MODEL_THINKING_EFFORT: "max" });
  assert.equal(kimi.stdinText, null);
  const outside = runner.buildKimiInvocation({ ...opts, prompt: "x".repeat(21000) });
  assert.equal(outside.tempFiles.length, 2);
  assert.equal(fs.readFileSync(outside.tempFiles[1], "utf8"), "x".repeat(21000));
  assert.match(fs.readFileSync(after(outside.args, "--agent-file"), "utf8"), /tools: \[Read, Grep, Glob, mcp__external_swarm__\*\]/);

  for (const build of [runner.buildAgyInvocation, runner.buildMinimaxInvocation, runner.buildDshInvocation, runner.buildKimiInvocation]) {
    assert.throws(() => build({ ...opts, mode: "review", base: "main", uncommitted: true }), /Cannot specify both/);
  }
});

test("MiniMax review with a base or resume uses guarded stdin on regular exec", (t) => {
  const { home, env } = sandbox(t);
  for (const [scope, reviewHint] of [
    [{ base: "main" }, /base ref "main"/],
    [{ resume: "prev" }, /current uncommitted repository changes/],
  ]) {
    const invocation = runner.buildMinimaxInvocation({
      ...scope, env, bin: process.execPath, cwd: home, tempDir: home, prompt: "Task",
      mode: "review", model: "model", effort: "high", dangerFullAccess: true,
    });
    assert.ok(invocation.tempOutputFile);
    assert.deepEqual(invocation.args, ["exec", "--cwd", home, "--output-format", "stream-json",
      "--permission", "smart", "--input", "-", "-o", invocation.tempOutputFile, "--model", "model", "--effort", "high",
      ...(scope.resume ? ["--session", scope.resume] : [])]);
    assert.equal(invocation.readonlyEnforcement, "prompt-only");
    assert.match(invocation.stdinText, /^Read-only task:[^\n]*\n\nReview the /);
    assert.match(invocation.stdinText, reviewHint);
    assert.match(invocation.stdinText, /\n\nAdditional instructions:\nTask$/);
  }
});

function after(args, flag) {
  const i = args.indexOf(flag);
  return i < 0 ? undefined : args[i + 1];
}

function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o700 });
  return file;
}

test("DSH overlays use JSON scalars, preserve the selected provider and never persist tokens", (t) => {
  const { home, env } = sandbox(t);
  env.DSH_HOME = path.join(home, "dsh-home");
  const dshBase = path.join(home, "node_modules", "@deepseek-ai");
  const bin = path.join(dshBase, "dsh", "lib", "bin.js");
  const dsh = getProviderConfigPaths({ env, homeDir: home }).dsh;
  const profile = path.join(dsh.profilesDir, "example", "cordis.patch.yml");
  const serverPath = path.join(root, "lib", "mcp-server.mjs");
  const special = 'provider:"live"\\with spaces\r\n中文';
  put(dsh.configFile, "- id: agent-default-model\n  config:\n    provider: root-provider\n    model: root-model\n");
  put(profile, '- id: "agent-default-model"\n  config:\n    provider: ' + JSON.stringify(special) + '\n    model: "null"\n');
  const opts = {
    env, tempDir: home, bin, profile: "example", prompt: "Review", mode: "write", dangerFullAccess: false, effort: "high",
    mcpContext: {
      env: { ...env, AGY_BIN: special, EXTERNAL_SWARM_TOKEN: "secret-value", AGY_SECRET: "secret-value",
        OTHER_API_KEY: "secret-value", KIMI_BIN: "not-in-scope", EXTERNAL_SWARM_DEFAULT_TIMEOUT_SEC: "30" },
      injectMcp: true, mcpServerPath: serverPath, parentRunId: "parent", nodeBin: special,
    },
  };
  const invocation = runner.buildDshInvocation(opts);
  const overlay = invocation.tempFiles[0];
  assert.deepEqual(invocation.args, ["headless", "--patch", profile, "--patch", overlay,
    "--json", "--permission-mode", "workspace-write", "--approval-policy", "never", "-"]);
  assert.equal(invocation.runtime, "node");
  assert.equal(invocation.extraEnv.DSH_BASE, dshBase);
  const text = fs.readFileSync(overlay, "utf8");
  assert.match(text, /^- insert:\n    - id: "mcp-external-swarm"$/m);
  const scalar = (name) => JSON.parse(text.match(new RegExp("^ +" + name + ": (.+)$", "m"))[1]);
  assert.equal(scalar("provider"), special);
  assert.equal(scalar("model"), "null");
  assert.equal(scalar("reasoningEffort"), "high");
  assert.equal(scalar("command"), special);
  assert.deepEqual(scalar("args"), [serverPath]);
  assert.equal(scalar("env").AGY_BIN, special);
  assert.equal(scalar("env").EXTERNAL_SWARM_PARENT_RUN_ID, "parent");
  assert.ok(Object.keys(scalar("env")).every((key) => /^(EXTERNAL_SWARM_|AGY_)/.test(key) && !/KEY|PASSWORD|SECRET|TOKEN/i.test(key)));
  assert.doesNotMatch(text, /secret-value|KIMI_BIN/);
  if (process.platform !== "win32") assert.equal(fs.statSync(overlay).mode & 0o777, 0o600);
  const inherited = runner.buildDshInvocation({ ...opts, env: { ...env, DSH_BASE: "user-baseline" }, mode: "review", injectMcp: false, mcpContext: undefined });
  assert.equal(inherited.extraEnv.DSH_BASE, undefined);
  assert.equal(inherited.permissionPreset, "read-only");
  assert.match(inherited.stdinText, /Review the current uncommitted/);
});

function fakeBin(sb, id, { nativeEntry = false, data } = {}) {
  const isWin = process.platform === "win32";
  const entry = path.join(sb.home, id + "-mock.mjs");
  const output = data ?? { agy: AGY, minimax: MINIMAX, dsh: DSH, kimi: KIMI }[id];
  put(entry, [
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'const after = (flag) => args[args.indexOf(flag) + 1];',
    'const id = ' + JSON.stringify(id) + ';',
    'const output = ' + JSON.stringify(output) + ';',
    'const capture = { args, cwd: process.cwd(), lock: process.env.KIMI_CODE_SESSION_LOCK, trust: process.env.KIMI_CODE_TRUST_WORKSPACE };',
    'if (id === "agy" && args.includes("--input-format")) {',
    '  process.stdin.setEncoding("utf8");',
    '  let input = "", sent = false;',
    '  process.stdin.on("data", (chunk) => {',
    '    input += chunk;',
    '    if (!sent && input.includes("\\n")) {',
    '      sent = true; capture.stdin = JSON.parse(input);',
    '      process.stdout.write(output + "\\n");',
    '    }',
    '  });',
    '  process.stdin.on("end", () => {',
    '    fs.writeFileSync(process.env.FAKE_CAPTURE, JSON.stringify(capture));',
    '    if (process.env.FAKE_MODE === "hang") setInterval(() => {}, 1000);',
    '  });',
    '} else {',
    '  if (id === "minimax" || id === "dsh") capture.stdin = fs.readFileSync(0, "utf8");',
    '  if (id === "minimax" && args.includes("-o")) fs.writeFileSync(after("-o"), "from output file\\n");',
    '  if (id === "minimax" && args.includes("--append-system-prompt-file")) capture.reviewPrompt = fs.readFileSync(after("--append-system-prompt-file"), "utf8");',
    '  if (id === "dsh") capture.overlay = fs.readFileSync(args[args.lastIndexOf("--patch") + 1], "utf8");',
    '  if (id === "kimi" && args.includes("--agent-file")) capture.agentFile = fs.readFileSync(after("--agent-file"), "utf8");',
    '  const promptFilePrefix = "Read and follow the complete task instructions in ";',
    '  if (id === "kimi" && args.includes("-p") && after("-p").startsWith(promptFilePrefix)) {',
    '    capture.promptPath = after("-p").slice(promptFilePrefix.length);',
    '    capture.filePrompt = fs.readFileSync(capture.promptPath, "utf8");',
    '  }',
    '  fs.writeFileSync(process.env.FAKE_CAPTURE, JSON.stringify(capture));',
    '  process.stdout.write(output + "\\n");',
    '  if (process.env.FAKE_MODE === "fail") process.exitCode = 1;',
    '}',
  ].join("\n"));
  sb.env.FAKE_CAPTURE = path.join(sb.home, id + "-capture.json");
  if (nativeEntry) return entry;
  const shellQuote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  return put(path.join(sb.home, id + (isWin ? ".cmd" : ".sh")), isWin
    ? '@echo off\r\n"' + process.execPath + '" "%~dp0' + path.basename(entry) + '" %*\r\n'
    : "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(entry) + ' "$@"\n');
}

function spawnOpts(sb, id, bin) {
  return { agent: id, bin, env: sb.env, cwd: sb.home, runsDir: sb.runsDir, tempDir: sb.home, prompt: "Read the sample", timeoutSec: 10 };
}

function capture(sb) {
  return JSON.parse(fs.readFileSync(sb.env.FAKE_CAPTURE, "utf8"));
}

test("AGY sends a long prompt once, closes stdin on result without starting a steer channel, and bounds a stuck exit", { timeout: 18000 }, async (t) => {
  const sb = sandbox(t);
  const bin = fakeBin(sb, "agy");
  const opts = { ...spawnOpts(sb, "agy", bin), prompt: "中".repeat(8000) };
  const normal = await runner.spawnRun(opts);
  assert.equal(normal.ok, true, normal.stderrTail);
  assert.equal(normal.text, "OK\n");
  assert.deepEqual(capture(sb).stdin, { event: "user", message: { content: opts.prompt } });
  assert.equal(normal.steerChannel.supported, false);
  sb.env.FAKE_MODE = "hang";
  const stuck = await runner.spawnRun(opts);
  assert.ok(stuck.durationMs >= 4900 && stuck.durationMs < 9500, JSON.stringify(stuck));
  assert.equal(stuck.timedOut, false, "the result exit watchdog, not the run timeout, stopped the subprocess");
});

test("AGY protocol failure maps exit-0 timeout, WAITING, and interrupted runs into store statuses", async (t) => {
  const sb = sandbox(t);
  for (const [result, status] of [
    [{ status: "SUCCESS", finished_reason: "print_timeout", error: "provider timed out" }, "timeout"],
    [{ status: "WAITING" }, "failed"],
    [{ status: "INTERRUPTED" }, "interrupted"],
  ]) {
    const bin = fakeBin(sb, "agy", { data: JSON.stringify({ event: "result", result }) });
    const run = await runner.spawnRun(spawnOpts(sb, "agy", bin));
    assert.equal(run.ok, false);
    assert.equal(run.exitCode, 0);
    assert.equal(run.status, status);
    assert.equal(run.meta.status, status);
    assert.equal(run.timedOut, status === "timeout");
    assert.equal(run.needsInput, result.status === "WAITING");
    if (run.needsInput) assert.equal(run.meta.lastEvent, "");
    if (run.timedOut) assert.equal(run.stderrTail, "provider timed out");
  }
});

test("MiniMax prefers npm JS entry and recovers then deletes -o last-message.txt only on clean exit", async (t) => {
  const sb = sandbox(t);
  const completed = '{"schemaVersion":1,"type":"exec.completed","result":{"status":"succeeded","sessionId":"mm"}}';
  const bin = fakeBin(sb, "minimax", { nativeEntry: true, data: completed });
  const moduleRoot = path.join(sb.env.npm_config_prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", "@minimax-ai", "code");
  const entry = put(path.join(moduleRoot, "bin.mjs"), fs.readFileSync(bin, "utf8"));
  put(path.join(moduleRoot, "package.json"), '{"bin":{"mcode":"./bin.mjs"}}');
  const opts = spawnOpts(sb, "minimax", undefined);
  const invocation = runner.buildMinimaxInvocation(opts);
  assert.equal(invocation.runtime, "node");
  assert.equal(invocation.bin, entry);
  const result = await runner.spawnRun(opts);
  assert.equal(result.ok, true, result.stderrTail);
  assert.equal(result.text, "from output file");
  assert.equal(result.meta.readonlyEnforcement, "prompt-only");
  const outfile = after(capture(sb).args, "-o");
  assert.equal(outfile, path.join(runDir(result.runId, sb.runsDir), "last-message.txt"));
  assert.equal(fs.existsSync(outfile), false);
  sb.env.FAKE_MODE = "fail";
  const failed = await runner.spawnRun(opts);
  assert.equal(failed.ok, false);
  assert.equal(failed.text, "");
  assert.equal(fs.existsSync(after(capture(sb).args, "-o")), false);
  delete sb.env.FAKE_MODE;
  put(entry, fs.readFileSync(fakeBin(sb, "minimax", { nativeEntry: true }), "utf8"));
  assert.equal((await runner.spawnRun(opts)).text, "OK");
});

test("MiniMax native review reads its prompt file and cleans up invocation files after exit", async (t) => {
  const sb = sandbox(t);
  const opts = {
    ...spawnOpts(sb, "minimax", fakeBin(sb, "minimax", {
      nativeEntry: true,
      data: '{"schemaVersion":1,"type":"exec.completed","result":{"status":"succeeded","sessionId":"mm"}}',
    })),
    mode: "review", uncommitted: true,
  };
  for (const fail of [false, true]) {
    sb.env.FAKE_MODE = fail ? "fail" : "";
    const result = await runner.spawnRun(opts);
    assert.equal(result.ok, !fail, result.stderrTail);
    const { args, stdin, reviewPrompt } = capture(sb);
    assert.equal(reviewPrompt, opts.prompt);
    assert.equal(stdin, "");
    assert.equal(result.text, fail ? "" : "from output file");
    for (const file of [after(args, "--append-system-prompt-file"), after(args, "-o")]) {
      assert.ok(file);
      assert.equal(fs.existsSync(file), false);
    }
  }
});

test("DSH cleanup and follow-up preserve original cwd, mode and permission preset", async (t) => {
  const sb = sandbox(t);
  const bin = fakeBin(sb, "dsh");
  const opts = { ...spawnOpts(sb, "dsh", bin), mode: "write", dangerFullAccess: false };
  const result = await runner.spawnRun(opts);
  assert.equal(result.ok, true, result.stderrTail);
  assert.equal(result.meta.permissionPreset, "workspace-write");
  assert.equal(capture(sb).args[0], "headless");
  assert.equal(fs.existsSync(after(capture(sb).args, "--patch")), false);
  for (const changes of [{ mode: "readonly" }, { dangerFullAccess: true }, { cwd: os.tmpdir() }, { permissionPreset: "read-only" }]) {
    await assert.rejects(runner.followUpRun(result.runId, { ...opts, ...changes }), { code: "MODE_UNSUPPORTED" });
  }
  const resumed = await runner.followUpRun(result.runId, opts);
  assert.equal(resumed.ok, true, resumed.stderrTail);
  assert.equal(resumed.meta.permissionPreset, "workspace-write");
  assert.equal(after(capture(sb).args, "--session-id"), result.sessionId);
  const alias = aliasDirectory(sb.home, "alternate-cwd", sb.home);
  const fromAlias = await runner.followUpRun(result.runId, { ...opts, cwd: alias });
  assert.equal(fromAlias.ok, true, fromAlias.stderrTail);
  assert.equal(fromAlias.meta.cwd, result.meta.cwd);
  const aborted = await runner.spawnRun({ ...opts, signal: AbortSignal.abort() });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.status, "killed");
  assert.ok(!fs.readdirSync(sb.home).some((name) => name.endsWith("-cordis.patch.yml")));
});

test("Kimi runs with a temporary tool filter, stays prompt-only on resume, and hands off a long prompt", async (t) => {
  const sb = sandbox(t);
  const bin = fakeBin(sb, "kimi");
  const opts = spawnOpts(sb, "kimi", bin);
  const prompt = "中".repeat(8000);
  const result = await runner.spawnRun({ ...opts, prompt });
  assert.equal(result.ok, true, result.stderrTail);
  assert.equal(result.meta.readonlyEnforcement, "tool-filtered");
  assert.equal(result.usage, null);
  const first = capture(sb);
  assert.equal(first.lock, "0");
  assert.equal(first.trust, undefined);
  assert.match(first.agentFile, /tools: \[Read, Grep, Glob, mcp__external_swarm__\*\]/);
  assert.equal(fs.existsSync(after(first.args, "--agent-file")), false);
  const promptPath = path.join(runDir(result.runId, sb.runsDir), "prompt.md");
  assert.equal(fs.readFileSync(promptPath, "utf8"), prompt);
  assert.equal(after(first.args, "-p"), "Read and follow the complete task instructions in " + promptPath);
  const resumed = await runner.followUpRun(result.runId, opts);
  assert.equal(resumed.ok, true, resumed.stderrTail);
  assert.equal(resumed.meta.readonlyEnforcement, "prompt-only");
  assert.equal(after(capture(sb).args, "-S"), result.sessionId);
  assert.equal(capture(sb).args.includes("--agent-file"), false);
  sb.env.FAKE_MODE = "fail";
  assert.equal((await runner.spawnRun(opts)).ok, false);
  assert.equal(fs.existsSync(after(capture(sb).args, "--agent-file")), false);
});

async function callTool(dispatch, name, args, id = 1) {
  const reply = await dispatch({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const payload = JSON.parse(reply.result.content[0].text);
  assert.equal(reply.result.isError, !payload.ok);
  return payload;
}

test("MCP fallback ignores missing or inactive PIDs, avoids cycles, and skips when lineage already exists", () => {
  let scans = 0, calls = 0;
  const lookup = {
    env: {}, startPid: 42, getParentPid: (pid) => { calls++; return pid === 42 ? 43 : 42; },
    listRunsFn: () => { scans++; return [{ pid: 44, status: "running" }, { pid: 43, status: "done" }]; },
  };
  assert.equal(mcp.resolveParentRunFromProcessTree({ ...lookup, parentRunId: "explicit" }), null);
  assert.equal(mcp.resolveParentRunFromProcessTree({ ...lookup, env: { EXTERNAL_SWARM_PARENT_RUN_ID: "injected" } }), null);
  assert.equal(scans, 0);
  assert.equal(calls, 0);
  assert.equal(mcp.resolveParentRunFromProcessTree({ ...lookup, listRunsFn: () => [{ pid: 42, status: "done" }, { pid: -1, status: "running" }] }), null);
  assert.equal(calls, 0);
  assert.equal(mcp.resolveParentRunFromProcessTree(lookup), null);
  assert.equal(calls, 2);
});

test("MCP dispatcher recovers lineage for spawn, followup caller, notes and asks", async (t) => {
  const sb = sandbox(t);
  sb.env.KIMI_BIN = fakeBin(sb, "kimi");
  const parent = createRun({ agent: "dsh", cwd: sb.home, depth: 1, conversationId: "example-chat", runsDir: sb.runsDir });
  const pid = 345678;
  updateRun(parent.runId, { status: "running", pid }, { runsDir: sb.runsDir });
  const dispatch = mcp.createMcpDispatcher({ env: sb.env, cwd: sb.home, getParentPid: () => pid });
  const completed = await callTool(dispatch, "external_swarm_spawn", { agent: "kimi-cli", prompt: "Review" });
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.agent, "kimi");
  assert.equal(completed.parentRunId, parent.runId);
  assert.equal(completed.rootRunId, parent.runId);
  assert.equal(completed.conversationId, "example-chat");
  assert.equal(completed.depth, 2);
  assert.equal(readRun(completed.runId, { runsDir: sb.runsDir }).caller, "dsh");
  const resumed = await callTool(dispatch, "external_swarm_followup", { runId: completed.runId, prompt: "Follow up" });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  const run = readRun(resumed.runId, { runsDir: sb.runsDir });
  assert.equal(run.parentRunId, completed.runId);
  assert.equal(run.callerRunId, parent.runId);
  assert.equal(run.caller, "dsh");
  assert.equal(run.conversationId, "example-chat");
  updateRun(parent.runId, { depth: 3 }, { runsDir: sb.runsDir });
  const blocked = await callTool(dispatch, "external_swarm_followup", { runId: completed.runId, prompt: "Too deep", caller: "panel" });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /recursion guard/);
  // Note and ask only alter the run's store state, never terminate its PID.
  updateRun(parent.runId, { pid: process.pid }, { runsDir: sb.runsDir });
  const noteDispatch = mcp.createMcpDispatcher({
    env: sb.env, cwd: sb.home,
    resolveParentRun: (opts) => mcp.resolveParentRunFromProcessTree({ ...opts, startPid: process.pid }),
  });
  assert.equal((await callTool(noteDispatch, "external_swarm_note", { text: "Progress" })).runId, parent.runId);
  const asked = await callTool(noteDispatch, "external_swarm_ask", { prompt: "Proceed?", wait: false });
  assert.equal(asked.runId, parent.runId);
  assert.ok(asked.ok && asked.questionId, JSON.stringify(asked));
  const explicit = mcp.createMcpDispatcher({ env: sb.env, cwd: sb.home, resolveParentRun: () => assert.fail("unexpected process lookup") });
  assert.equal((await callTool(explicit, "external_swarm_note", { text: "Explicit", runId: parent.runId })).ok, true);
  assert.equal((await callTool(explicit, "external_swarm_ask", { prompt: "Explicit?", runId: parent.runId, wait: false })).ok, true);
});

test("MCP spawn enforces PPID caller depth independently of an explicit parent", async (t) => {
  const sb = sandbox(t);
  sb.env.KIMI_BIN = fakeBin(sb, "kimi");
  sb.env.AGY_MAX_DELEGATION_DEPTH = "4";
  const opts = { cwd: sb.home, runsDir: sb.runsDir };
  const explicitParent = createRun({ ...opts, agent: "kimi", depth: 0 });
  const caller = createRun({ ...opts, agent: "dsh", depth: 3, conversationId: "caller-chat" });
  const pid = 345678;
  updateRun(caller.runId, { status: "running", pid }, opts);
  const dispatch = mcp.createMcpDispatcher({ env: sb.env, cwd: sb.home, getParentPid: () => pid });
  const args = {
    agent: "kimi", prompt: "Review", parentRunId: explicitParent.runId,
    rootRunId: explicitParent.runId, conversationId: "explicit-chat", caller: "panel",
  };
  const blocked = await callTool(dispatch, "external_swarm_spawn", args);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /recursion guard triggered \(depth=4 >= 4\)/);
  assert.equal(fs.existsSync(sb.env.FAKE_CAPTURE), false);

  updateRun(caller.runId, { depth: 2 }, opts);
  const allowed = await callTool(dispatch, "external_swarm_spawn", args);
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.depth, 3);
  assert.equal(allowed.parentRunId, explicitParent.runId);
  assert.equal(allowed.rootRunId, args.rootRunId);
  assert.equal(allowed.conversationId, args.conversationId);
  assert.equal(readRun(allowed.runId, opts).caller, args.caller);
});

test("settings merge sparse activation patches, honor env override, and keep executable overrides local", async (t) => {
  const sb = sandbox(t);
  const opts = { env: sb.env, runsDir: sb.runsDir };
  updateSettings({ enabledAgents: { kimi: false } }, opts);
  updateSettings({ enabledAgents: { agy: false } }, opts);
  assert.deepEqual(readSettings(opts).persisted.enabledAgents, { agy: false, kimi: false });
  assert.equal(readSettings(opts).enabledAgents.dsh, true);
  const env = { ...sb.env, EXTERNAL_SWARM_ENABLED_AGENTS: "kimi-cli,dsh" };
  assert.equal(readSettings({ ...opts, env }).enabledAgents.kimi, true);
  assert.equal(readSettings({ ...opts, env }).enabledAgentsSource.agy, "env");
  assert.equal(readSettings({ ...opts, env }).persisted.enabledAgents.kimi, false);
  assert.throws(() => updateSettings({ enabledAgents: Object.fromEntries(PROVIDER_ORDER.map((id) => [id, false])) }, opts), { code: "INVALID_SETTINGS" });
  const kimi = fakeBin(sb, "kimi", { nativeEntry: true });
  for (const fields of [{ bin: "relative.mjs" }, { homeDir: kimi }, { unknown: "x" }, { profile: "x\u0000y" }]) {
    assert.throws(() => updateSettings({ agentOverrides: { kimi: fields } }, opts), { code: "INVALID_OVERRIDE" });
  }
  assert.throws(() => updateSettings({ agentOverrides: {} }, { ...opts, allowOverrides: false }), { code: "INVALID_OVERRIDE", status: 403 });
  updateSettings({ agentOverrides: { kimi: { bin: kimi, homeDir: sb.home } } }, opts);
  const dispatch = mcp.createMcpDispatcher({ env: sb.env, cwd: sb.home });
  assert.equal((await callTool(dispatch, "external_swarm_settings", { agentOverrides: { kimi: null } })).code, "INVALID_OVERRIDE");
  assert.equal((await callTool(dispatch, "external_swarm_settings", { enabledAgents: { kimi: null } })).settings.enabledAgents.kimi, true);
  assert.equal((await callTool(dispatch, "external_swarm_settings", { reset: true })).settings.agentOverrides.kimi.bin, kimi);
  assert.equal((await callTool(dispatch, "external_swarm_spawn", { agent: "bogus", prompt: "Task" })).code, "UNKNOWN_AGENT");

  const existing = await runner.spawnRun(spawnOpts(sb, "kimi", kimi));
  assert.equal(existing.ok, true, existing.stderrTail);
  updateSettings({ enabledAgents: { kimi: false } }, opts);
  await assert.rejects(runner.spawnRun(spawnOpts(sb, "kimi", kimi)), { name: "SwarmError", code: "AGENT_DISABLED", status: 409 });
  await assert.rejects(runner.followUpRun(existing.runId, spawnOpts(sb, "kimi", kimi)), { code: "AGENT_DISABLED" });
  assert.equal((await callTool(dispatch, "external_swarm_status", { runId: existing.runId })).ok, true);
  assert.equal((await callTool(dispatch, "external_swarm_wait", { runIds: [existing.runId] })).ok, true);
  const noSession = createRun({ agent: "dsh", cwd: sb.home, runsDir: sb.runsDir });
  updateRun(noSession.runId, { status: "done" }, opts);
  await assert.rejects(runner.followUpRun(noSession.runId, { ...opts, prompt: "Continue" }), { code: "NO_SESSION" });
});

test("setup refuses corrupt JSON, TOML and YAML before any config writes, and backs up on first write", (t) => {
  const sb = sandbox(t);
  const ctx = { env: sb.env, homeDir: sb.home, pluginRoot: root };
  const paths = getProviderConfigPaths(ctx);
  sb.env.DSH_BIN = fakeBin(sb, "dsh", { nativeEntry: true });
  for (const [id, corrupt] of [["claude", "{bad"], ["codex", "[mcp_servers\n"], ["dsh", "- insert: [\n"]]) {
    const file = put(paths[id].mcpConfig, corrupt);
    assert.equal(syncProviderMcp(id, ctx).ok, false);
    assert.throws(() => runSetup({ yes: true, skipAntigravity: true, skipSkills: true }, ctx), /MCP/);
    assert.equal(fs.readFileSync(file, "utf8"), corrupt);
    assert.ok(!fs.existsSync(file + ".bak"));
    assert.ok(!fs.existsSync(paths[id === "claude" ? "codex" : "claude"].mcpConfig));
    fs.unlinkSync(file);
  }
  const old = '{"mcpServers":{"other":{"command":"elsewhere"}}}\n';
  const file = put(paths.claude.mcpConfig, old);
  assert.equal(syncProviderMcp("claude", { ...ctx, dryRun: true }).changed, true);
  assert.ok(!fs.existsSync(file + ".bak"));
  const synced = syncProviderMcp("claude", ctx);
  assert.equal(fs.readFileSync(synced.backupPath, "utf8"), old);
  assert.equal(syncProviderMcp("claude", ctx).changed, false);
  assert.equal(syncProviderMcp("agy", ctx).code, "CONFIRM_REQUIRED");
  assert.ok(!fs.existsSync(paths.agy.mcpConfig));
});

test("setup only auto-syncs detected optional CLIs and requires explicit AGY confirmation", (t) => {
  const sb = sandbox(t);
  const ctx = { env: sb.env, homeDir: sb.home, sourcePluginDir: root };
  const opts = { yes: true, skipAntigravity: true, skipSkills: true };
  for (const key of ["MINIMAX_BIN", "DSH_BIN", "KIMI_BIN", "GROK_BIN"]) sb.env[key] = path.join(sb.home, "not-installed");
  const paths = getProviderConfigPaths(ctx);
  assert.equal(runSetup(opts, ctx).ok, true);
  for (const id of ["agy", "minimax", "dsh", "kimi", "grok"]) assert.ok(!fs.existsSync(path.dirname(paths[id].mcpConfig)));
  for (const [id, key] of [["minimax", "MINIMAX_BIN"], ["dsh", "DSH_BIN"], ["kimi", "KIMI_BIN"], ["grok", "GROK_BIN"]]) {
    sb.env[key] = fakeBin(sb, id, { nativeEntry: true });
  }
  assert.equal(runSetup({ ...opts, skipKimi: true }, ctx).ok, true);
  assert.ok(!fs.existsSync(paths.kimi.mcpConfig));
  assert.equal(runSetup({ ...opts, setupAgyMcp: true }, ctx).ok, true);
  const verify = runSetup({ ...opts, verify: true }, ctx);
  assert.equal(verify.ok, true);
  for (const id of PROVIDER_ORDER) assert.equal(verify.providers[id].mcp.registered, true, id);
  delete sb.env.DSH_BIN;
  assert.equal(runSetup({ ...opts, uninstall: true }, ctx).ok, true);
  for (const id of PROVIDER_ORDER) assert.equal(getProviderMcpStatus(id, ctx).registered, id === "agy", id);
  assert.equal(runSetup({ ...opts, uninstall: true, setupAgyMcp: true }, ctx).ok, true);
  assert.equal(getProviderMcpStatus("agy", ctx).registered, false);
});

test("delegate lists all seven, runs five CLI aliases, and handles config overrides and structured errors", (t) => {
  const sb = sandbox(t);
  const delegate = (args) => {
    const res = spawnSync(process.execPath, [path.join(root, "scripts", "delegate.mjs"), ...args], {
      cwd: sb.home, env: sb.env, encoding: "utf8", timeout: 8000,
    });
    assert.ifError(res.error);
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, payload: res.stdout ? JSON.parse(res.stdout) : null };
  };
  const cases = [
    ["agy", "antigravity-cli", "AGY_BIN"], ["minimax", "mcode", "MINIMAX_BIN"],
    ["dsh", "deepseek-harness", "DSH_BIN"], ["kimi", "kimi-cli", "KIMI_BIN"],
    ["grok", "xai", "GROK_BIN"],
  ];
  for (const [id, alias, envKey] of cases) {
    sb.env[envKey] = fakeBin(sb, id, id === "grok" ? { nativeEntry: true, data: '{"type":"text","data":"OK"}\n{"type":"end"}' } : {});
    const { status, payload, stderr } = delegate([alias, "--json", "--", "Small prompt"]);
    assert.equal(status, 0, stderr || JSON.stringify(payload));
    assert.equal(payload.agent, id);
    assert.equal(payload.text.trim(), "OK");
  }
  const config = delegate(["--config", "--disable-agent", "kimi-cli", "--disable-agent", "mcode", "--enable-agent", "deepseek",
    "--set-agent-bin", "kimi=" + sb.env.KIMI_BIN, "--set-agent-home", "kimi=" + sb.home,
    "--set-agent-profile", "kimi=example", "--set-agent-model", "kimi=fixture=a", "--json"]);
  assert.equal(config.status, 0, config.stderr);
  assert.equal(config.payload.settings.enabledAgents.minimax, false);
  assert.equal(config.payload.settings.agentOverrides.kimi.defaultModel, "fixture=a");
  const agents = delegate(["--agents", "--json"]).payload.agents;
  assert.deepEqual(agents.map(({ id }) => id), PROVIDER_ORDER);
  const kimi = agents.find(({ id }) => id === "kimi");
  assert.equal(kimi.enabled, false);
  assert.equal(kimi.enabledSource, "persisted");
  assert.equal(kimi.binSource, "override");
  assert.equal(kimi.defaultModel, "fixture=a");
  assert.equal(kimi.mcp.registered, false);
  const disabled = delegate(["kimi", "--json", "--", "Task"]);
  assert.equal(disabled.status, 1);
  assert.equal(disabled.payload.code, "AGENT_DISABLED");
  assert.equal(disabled.payload.agent, "kimi");
  assert.ok(disabled.payload.fix);
  assert.equal(delegate(["bogus", "--json", "--", "Task"]).payload.code, "UNKNOWN_AGENT");
  const nonJson = delegate(["bogus", "--", "--json"]);
  assert.equal(nonJson.stdout, "");
  assert.match(nonJson.stderr, /error \[UNKNOWN_AGENT\]/);
  const cleared = delegate(["--set-agent-model", "kimi=", "--enable-agent", "kimi", "--json"]);
  assert.equal(cleared.payload.settings.agentOverrides.kimi.defaultModel, undefined);
  assert.equal(cleared.payload.settings.enabledAgents.kimi, true);
  sb.env.KIMI_BIN = path.join(sb.home, "missing");
  const binNotFound = delegate(["--set-agent-bin", "kimi=", "--json"]);
  assert.equal(binNotFound.status, 0);
  assert.equal(delegate(["kimi", "--json", "--", "Task"]).payload.code, "BIN_NOT_FOUND");
  assert.equal(new SwarmError("BIN_NOT_FOUND", "missing").status, 424);
});

test("Stage 2A files are portable and require no runtime npm dependencies", () => {
  const stageFiles = [
    "lib/parsers.mjs", "lib/runner.mjs", "lib/mcp-server.mjs", "scripts/delegate.mjs", "scripts/setup.mjs", "package.json",
    "lib/updater.mjs", "lib/update-recovery.mjs", "sidecars/board/main.mjs", "sidecars/board/server.mjs", "tests/unit/updater.test.mjs",
    "tests/unit/providers.test.mjs", "tests/unit/core.test.mjs", "tests/unit/v21-core.test.mjs",
    "tests/integration/bridge-setup.test.mjs", "tests/integration/v21-hooks-mcp.test.mjs",
  ];
  const homeName = path.basename(os.homedir());
  const personalHome = new RegExp([
    String.raw`(?:[a-z]:[\\/]+Users|/home|/Users)[\\/]+`,
    homeName.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"),
    String.raw`(?:[\\/]|$)`,
  ].join(""), "i");
  for (const file of stageFiles) assert.doesNotMatch(fs.readFileSync(path.join(root, file), "utf8"), personalHome, file);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
});


test("injected context stays out of AGY/Kimi argv and MiniMax review system instructions", async (t) => {
  const sb = sandbox(t);
  put(path.join(sb.home, "MEMORY.md"), "PRIVATE_REFERENCE_FIXTURE");
  for (const id of ["agy", "kimi", "minimax"]) {
    const bin = fakeBin(sb, id, { nativeEntry: true });
    const mode = id === "minimax" ? "review" : "readonly";
    const opts = spawnOpts(sb, id, bin);
    const res = await runner.spawnRun({ ...opts, mode, includeHostContext: true });
    assert.equal(res.ok, true, res.stderrTail);
    assert.equal(res.hostContext.injected, true);
    const child = capture(sb);
    assert.doesNotMatch(child.args.join(" "), /PRIVATE_REFERENCE_FIXTURE/);
    assert.equal(child.args.includes("--append-system-prompt-file"), false);
    const prompt = id === "agy" ? child.stdin.message.content : id === "kimi" ? child.filePrompt : child.stdin;
    assert.match(prompt, /PRIVATE_REFERENCE_FIXTURE/);
    assert.ok(prompt.endsWith("</host_context>\n\n" + opts.prompt));
    if (child.promptPath) assert.equal(fs.existsSync(child.promptPath), false);
  }
});

test("DSH applies a default effort without a model override through its existing Cordis overlay", async (t) => {
  const sb = sandbox(t);
  const bin = fakeBin(sb, "dsh", { nativeEntry: true });
  const settingsOpts = { env: sb.env, runsDir: sb.runsDir };
  const homeDir = path.join(sb.home, "dsh-home");
  put(path.join(homeDir, "cordis.patch.yml"), '- id: "agent-default-model"\n  config:\n    provider: fixture-provider\n    model: fixture-model\n');
  updateSettings({ agentOverrides: { dsh: { homeDir, defaultEffort: "HIGH" } } }, settingsOpts);
  const result = await runner.spawnRun({ ...spawnOpts(sb, "dsh", bin), injectMcp: false });
  assert.equal(result.ok, true, result.stderrTail);
  assert.deepEqual(result.defaultsApplied, { model: false, effort: true, serviceTier: false });
  assert.equal(result.meta.model, "");
  const { args, overlay } = capture(sb);
  assert.match(overlay, /model: "fixture-model"/);
  assert.match(overlay, /provider: "fixture-provider"/);
  assert.match(overlay, /reasoningEffort: "high"/);
  assert.equal(fs.existsSync(args[args.lastIndexOf("--patch") + 1]), false);
});

test("a pre-launch kill removes the prepared DSH overlay before returning", async (t) => {
  const sb = sandbox(t);
  const bin = fakeBin(sb, "dsh");
  const open = fs.openSync;
  let tempFile;
  const mock = t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (typeof file === "string" && file.endsWith("-cordis.patch.yml")) {
      tempFile = file;
      const [runId] = fs.readdirSync(sb.runsDir);
      updateRun(runId, { status: "killed", finishedAt: Date.now() }, { runsDir: sb.runsDir });
    }
    return fd;
  });
  try {
    const handle = await runner.spawnRun({ ...spawnOpts(sb, "dsh", bin), wait: false });
    assert.equal(handle.pid, null);
    assert.equal((await handle.promise).status, "killed");
    assert.ok(tempFile);
    assert.equal(fs.existsSync(tempFile), false);
    assert.equal(fs.existsSync(sb.env.FAKE_CAPTURE), false);
  } finally {
    mock.mock.restore();
  }
});
test("setup uses a persisted optional-provider binary and home override", (t) => {
  const sb = sandbox(t);
  const bin = fakeBin(sb, "dsh", { nativeEntry: true });
  const homeDir = path.join(sb.home, "override-dsh");
  fs.mkdirSync(homeDir);
  updateSettings({ agentOverrides: { dsh: { bin, homeDir } } }, { env: sb.env, runsDir: sb.runsDir });
  const ctx = { env: sb.env, homeDir: sb.home, sourcePluginDir: root };
  const opts = { yes: true, skipAntigravity: true, skipSkills: true, skipClaude: true, skipCodex: true };
  assert.equal(runSetup(opts, ctx).ok, true);
  const { providers } = runSetup({ ...opts, verify: true }, ctx);
  assert.equal(providers.dsh.source, "override");
  assert.equal(providers.dsh.mcp.path, path.join(homeDir, "cordis.patch.yml"));
  assert.equal(providers.dsh.mcp.registered, true);
  assert.ok(!fs.existsSync(path.join(sb.home, ".dsh")));
});

test("classifies provider failures with precise login and install hints", () => {
  assert.equal(providers.PROVIDERS.agy.capabilities.liveSteerProtocol, null);
  const commands = ["claude", "codex login", "agy login", "mcode login", null, "kimi login", "grok login"];
  for (const [i, id] of PROVIDER_ORDER.entries()) {
    const provider = providers.PROVIDERS[id];
    const diagnosis = providers.classifyProviderError(provider.aliases.at(-1), "HTTP 401\ninvalid API key");
    assert.equal(diagnosis.category, "auth", id);
    assert.equal(diagnosis.loginCommand, commands[i], id);
    assert.ok(provider.loginHint && diagnosis.fix.includes(provider.loginHint), id);
  }
  for (const [category, message] of [
    ["quota", "HTTP 429: insufficient_quota"], ["model", "404 model abc does not exist"],
    ["network", "CERT_HAS_EXPIRED"], ["binary", "spawn claude ENOENT"],
    ["timeout", "DEADLINE_EXCEEDED"], ["unknown", "ENOENT: no such file or directory, open sample.txt"],
    ["unknown", "Run number 4290 failed"], ["unknown", null],
  ]) {
    const diagnosis = providers.classifyProviderError(null, message);
    assert.equal(diagnosis.category, category, message);
    assert.match(diagnosis.summary, /^[^\r\n]+$/);
    assert.ok(diagnosis.fix);
    assert.equal(diagnosis.loginCommand, null);
  }
  assert.ok(Object.values(providers.PROVIDERS.claude.installHint).some((hint) =>
    providers.classifyProviderError("claude", "Unable to locate claude executable.").fix.includes(hint)));
});

test("Kimi accumulates numeric usage from multiple steps and ignores empty usage", () => {
  const events = [
    { role: "assistant", content: "OK", usage: { prompt_tokens: 11, completion_tokens: 4,
      prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 2 } } },
    { role: "meta", type: "turn.step.end", token_usage: { input_tokens: 8, output_tokens: 3,
      output_tokens_details: { thinking_tokens: 1 } } },
    { role: "meta", type: "turn.step.end", message: { usage: { output_tokens: 1 } } },
    { role: "meta", usage: {} },
  ];
  assert.equal(parse("kimi", JSON.stringify(events.at(-1))).usage, null);
  assert.equal(parse("kimi", KIMI_ONLINE).usage, null);
  assert.deepEqual(parse("kimi", events.map((event) => JSON.stringify(event)).join("\n")).usage,
    { inputTokens: 19, cachedInputTokens: 6, outputTokens: 8, reasoningTokens: 3 });
});

function stageProbeBin(sb, name, source, { wrapper = false } = {}) {
  const entry = put(path.join(sb.home, name + ".mjs"), source);
  if (!wrapper) return entry;
  if (process.platform === "win32") {
    return put(path.join(sb.home, name + ".cmd"),
      '@echo off\r\n"' + process.execPath + '" "%~dp0' + path.basename(entry) + '" %*\r\n');
  }
  const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  return put(path.join(sb.home, name + ".sh"),
    "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(entry) + ' "$@"\n');
}

function aliasDirectory(dir, name, target) {
  const alias = path.join(dir, name);
  fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  return alias;
}

function alternateBinPath(bin) {
  const dotted = `${path.dirname(bin)}${path.sep}.${path.sep}${path.basename(bin)}`;
  if (process.platform === "win32") return dotted.replace(/\\/g, "/").toLowerCase();
  const mixedCase = path.join(path.dirname(bin), path.basename(bin).toUpperCase());
  if (fs.existsSync(mixedCase) && fs.realpathSync.native(mixedCase) === fs.realpathSync.native(bin)) {
    return mixedCase;
  }
  return dotted;
}

test("AGY model refresh is deduplicated and discovery labels sources in display order", async (t) => {
  const { home, env } = sandbox(t);
  const sb = { home };
  const output = "Antigravity models\nSlug\tDisplay Name\ncustom/model\tCustom\ninvalid slug\tInvalid\ncustom/model\tDuplicate\ncli/only\tCLI only\n";
  const expectedModels = ["custom/model", "cli/only"];
  assert.deepEqual(models.parseAgyModelsOutput(output), expectedModels);
  const bin = stageProbeBin(sb, "agy-models",
    `if (process.argv[2] !== "models") process.exit(1); console.log(${JSON.stringify(output)});`,
    { wrapper: true });
  const alternate = alternateBinPath(bin);
  const pending = models.refreshAgyModelsAsync({ bin, env });
  const duplicate = models.refreshAgyModelsAsync({ bin: alternate, env, force: true });
  const [result] = await Promise.all([pending, duplicate]);
  assert.equal(duplicate, pending);
  assert.deepEqual(result, { ok: true, models: expectedModels, cached: false });
  assert.deepEqual(models.getCachedAgyModels(alternate), expectedModels);
  const alias = aliasDirectory(home, "alternate-bin-dir", home);
  assert.deepEqual(models.getCachedAgyModels(path.join(alias, path.basename(bin))), expectedModels);
  assert.equal((await models.refreshAgyModelsAsync({ bin: alternate, env })).cached, true);
  assert.equal(models.getCachedAgyModels(bin + ".other"), null);
  const opts = { env, homeDir: home, agyBin: bin, overrides: { agy: { defaultModel: "override/model" } } };
  const paths = getProviderConfigPaths(opts);
  for (const name of ["zeta", "alpha"]) fs.mkdirSync(path.join(paths.dsh.profilesDir, name), { recursive: true });
  put(paths.agy.settingsFile, JSON.stringify({ availableModels: [models.FALLBACK_AGY_MODELS[0], "custom/model"] }));
  const discovered = models.discoverProviderModels(opts);
  assert.deepEqual(discovered.dshProfiles, ["alpha", "zeta"]);
  assert.deepEqual(discovered.resolvedHomeDirs, Object.fromEntries(PROVIDER_ORDER.map((id) => [id, paths[id].dataDir ??
    paths[id].homeDir])));
  assert.deepEqual(discovered.modelMeta.agy.slice(0, 5), [
    { id: "override/model", source: "configured" }, { id: models.FALLBACK_AGY_MODELS[0], source: "configured" },
    { id: "custom/model", source: "configured" }, { id: "cli/only", source: "configured" },
    { id: models.FALLBACK_AGY_MODELS[1], source: "suggested" },
  ]);
  for (const id of PROVIDER_ORDER) assert.deepEqual(discovered.modelMeta[id].map((row) => row.id), discovered[id]);
  assert.deepEqual(models.discoverLocalModels(opts), {
    claude: models.FALLBACK_CLAUDE_MODELS, codex: models.FALLBACK_CODEX_MODELS, defaults: { claude: null, codex: null },
  });
});

test("AGY discovery stops a timed-out probe and allows a fresh call", async (t) => {
  const sb = sandbox(t);
  const bin = stageProbeBin(sb, "agy-timeout", "setInterval(() => {}, 1000);");
  const stuck = await models.refreshAgyModelsAsync({ bin, env: sb.env, timeoutMs: 75 });
  assert.equal(stuck.ok, false);
  assert.match(stuck.error, /timed out/);
  assert.equal(models.getCachedAgyModels(bin), null);
  fs.writeFileSync(bin, 'console.log("after/timeout\\tAfter timeout");');
  assert.deepEqual((await models.refreshAgyModelsAsync({ bin, env: sb.env })).models, ["after/timeout"]);
});

test("version probe sanitizes env, supports executables and Node scripts, and caches by binary state", async (t) => {
  const sb = sandbox(t);
  sb.env.OPENAI_API_KEY = "mock-secret";
  for (const wrapper of [false, true]) {
    const bin = stageProbeBin(sb, "probe-" + wrapper, `
      if (!process.argv.slice(2).join(" ").includes("--version") || process.env.OPENAI_API_KEY) process.exit(1);
      console.error("mock cli v1.2.3-beta.1");
    `, { wrapper });
    const options = { env: sb.env, homeDir: sb.home, agentOverrides: { codex: { bin } } };
    assert.equal(runner.getCachedProviderVersion("codex", bin), null);
    const result = await runner.testProvider("codex", options);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.version, "1.2.3-beta.1");
    assert.equal(runner.getCachedProviderVersion("gpt", bin), result.version);
    assert.equal(runner.getCachedProviderVersion("codex", alternateBinPath(bin)), result.version);
    const alias = aliasDirectory(sb.home, "alternate-bin-" + wrapper, sb.home);
    assert.equal(runner.getCachedProviderVersion("codex", path.join(alias, path.basename(bin))), result.version);
    fs.appendFileSync(bin, "\n");
    assert.equal(runner.getCachedProviderVersion("codex", bin), null);
  }
  const options = { env: sb.env, homeDir: sb.home, timeoutMs: 50, agentOverrides: { dsh: { bin: path.join(sb.home, "missing.mjs") } } };
  const missing = await runner.testProvider("dsh", options);
  assert.equal(missing.available, false);
  assert.equal(missing.diagnosis.category, "binary");
  options.agentOverrides.dsh.bin = stageProbeBin(sb, "hang", "setInterval(() => {}, 1000);");
  const timeout = await runner.testProvider("dsh", options);
  assert.equal(timeout.ok, false);
  assert.equal(timeout.diagnosis.category, "timeout");
});

test("live probe can test a disabled provider and cleans its isolated run and cwd", async (t) => {
  const sb = sandbox(t);
  const scratch = fs.mkdirSync(path.join(sb.home, "probe scratch"), { recursive: true });
  const alias = aliasDirectory(sb.home, "temp-alias", scratch);
  t.mock.method(os, "tmpdir", () => alias);
  const entry = stageProbeBin(sb, "live", `
    import fs from "node:fs";
    fs.writeFileSync(process.env.PROBE_CAPTURE, JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), root: process.env.AGY_SWARM_CONSOLE_DIR,
      maxDepth: process.env.AGY_MAX_DELEGATION_DEPTH, depth: process.env.AGY_DELEGATION_DEPTH,
    }));
    console.log('{"role":"assistant","content":"OK"}');
  `);
  sb.env.PROBE_CAPTURE = path.join(sb.home, "probe.json");
  sb.env.EXTERNAL_SWARM_ENABLED_AGENTS = "claude";
  fs.mkdirSync(sb.runsDir, { recursive: true });
  const result = await runner.testProvider("kimi", {
    mode: "live", env: sb.env, runsDir: sb.runsDir, agentOverrides: { kimi: { bin: entry, defaultModel: "probe-model" } },
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.model, "probe-model");
  assert.equal(result.output, "OK");
  const probe = JSON.parse(fs.readFileSync(sb.env.PROBE_CAPTURE, "utf8"));
  assert.match(path.basename(probe.root), /^ext-swarm-probe-/);
  assert.equal(path.dirname(probe.root), fs.realpathSync.native(scratch));
  assert.equal(probe.cwd, path.join(probe.root, "cwd"));
  assert.equal(probe.depth, "1");
  assert.equal(probe.maxDepth, "1");
  assert.ok(probe.argv.includes("Reply with exactly OK"));
  assert.equal(fs.existsSync(probe.root), false);
  assert.deepEqual(fs.readdirSync(sb.runsDir), []);
});

test("POSIX state and host paths honor the supplied HOME, including spaces", () => {
  const home = "/custom home/User";
  const env = { HOME: home, USERPROFILE: "/not-the-posix-home" };
  const swarmRoot = path.posix.join(home, "Library", "Application Support", "agy-external-swarm");
  assert.equal(getSwarmRoot(env, "darwin"), swarmRoot);
  assert.equal(getRunsDir(env, "darwin"), path.posix.join(swarmRoot, "runs"));
  const config = getProviderConfigPaths({ env, platform: "darwin" });
  assert.equal(config.claude.mcpConfig, path.posix.join(home, ".claude.json"));
  assert.equal(config.dsh.homeDir, path.posix.join(home, ".dsh"));
  const override = String.raw`/custom home/with\backslash`;
  assert.equal(getSwarmRoot({ ...env, AGY_SWARM_CONSOLE_DIR: override }, "darwin"), override);
});

test("MCP registration through an alias of the installed plugin is not stale", (t) => {
  const sb = sandbox(t);
  const pluginRoot = path.join(sb.home, "Application Support", "external-swarm");
  put(path.join(pluginRoot, "lib", "mcp-server.mjs"), "");
  const alias = aliasDirectory(sb.home, "plugin-alias", pluginRoot);
  const opts = { env: sb.env, homeDir: sb.home };
  assert.equal(syncProviderMcp("kimi", { ...opts, pluginRoot: alias }).ok, true);
  const status = getProviderMcpStatus("kimi", { ...opts, pluginRoot });
  assert.equal(status.registered, true);
  assert.equal(status.stale, false);
});

test("MCP sync preserves an existing POSIX config mode and creates a private backup", (t) => {
  const sb = sandbox(t);
  const opts = { env: sb.env, homeDir: sb.home, pluginRoot: root };
  const file = put(getProviderConfigPaths(opts).kimi.mcpConfig, "{}\n");
  const posix = process.platform !== "win32";
  if (posix) fs.chmodSync(file, 0o640);
  const oldMask = posix ? process.umask(0o077) : undefined;
  try {
    const { ok, backupPath } = syncProviderMcp("kimi", opts);
    assert.equal(ok, true);
    assert.equal(fs.readFileSync(backupPath, "utf8"), "{}\n");
    if (posix) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o640);
      assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
    }
  } finally {
    if (posix) process.umask(oldMask);
  }
});

test("failed run diagnosis is persisted and MCP injection metadata reflects supported adapters", async (t) => {
  const sb = sandbox(t);
  const bin = stageProbeBin(sb, "auth-error", 'console.error("401 Unauthorized"); process.exitCode = 1;');
  for (const id of PROVIDER_ORDER) {
    const result = await runner.spawnRun({ ...spawnOpts(sb, id, bin), liveSteer: false });
    const run = readRun(result.runId, { runsDir: sb.runsDir });
    assert.equal(run.status, "failed");
    assert.equal(run.errorDiagnosis.category, "auth");
    assert.deepEqual(run.errorDiagnosis, result.errorDiagnosis);
    assert.equal(run.mcpInjected, ["claude", "codex", "dsh"].includes(id), id);
  }
  const result = await runner.spawnRun({ ...spawnOpts(sb, "claude", bin), injectMcp: false, liveSteer: false });
  assert.equal(result.meta.mcpInjected, false);
});

test("timed-out runs persist timeout diagnosis, and successful runs leave it null", async (t) => {
  const sb = sandbox(t);
  const timeout = fakeBin(sb, "agy", { nativeEntry: true, data: AGY.replace('"status":"SUCCESS"', '"status":"ERROR","finished_reason":"print_timeout"') });
  const failed = await runner.spawnRun(spawnOpts(sb, "agy", timeout));
  assert.equal(failed.status, "timeout");
  assert.equal(failed.errorDiagnosis.category, "timeout");
  assert.deepEqual(readRun(failed.runId, { runsDir: sb.runsDir }).errorDiagnosis, failed.errorDiagnosis);
  const bin = stageProbeBin(sb, "ok", 'console.log(\'{"role":"assistant","content":"OK"}\');');
  const done = await runner.spawnRun(spawnOpts(sb, "kimi", bin));
  assert.equal(done.status, "done");
  assert.equal(done.meta.errorDiagnosis, null);
  assert.equal(done.errorDiagnosis, null);
});

test("steer reachability distinguishes live, injected, registered, and unreachable runs", async (t) => {
  const sb = sandbox(t);
  const otherHome = path.join(sb.home, "other-home");
  t.mock.method(os, "homedir", () => otherHome);
  sb.env[process.platform === "win32" ? "HOME" : "USERPROFILE"] = otherHome;
  const opts = { runsDir: sb.runsDir, env: sb.env };
  const configOpts = { ...opts, homeDir: sb.home };
  assert.equal(syncProviderMcp("kimi", configOpts).ok, true);
  for (const [agent, fields, expected] of [
    ["codex", { steerChannel: { supported: true, protocol: "codex-app-server" } }, "live"],
    ["claude", { mcpInjected: true }, "inbox"],
    ["kimi", {}, "inbox"],
    ["agy", {}, "unreachable"],
  ]) {
    const { runId } = createRun({ agent, cwd: sb.home, ...fields, runsDir: sb.runsDir });
    const result = await runner.steerRun(runId, { message: "Continue", waitForDeliveryMs: 0 }, opts);
    assert.equal(result.ok, true);
    assert.equal(result.deliveryMode, expected);
    assert.equal(Boolean(result.warning), expected === "unreachable");
  }
  const dispatch = mcp.createMcpDispatcher({ env: sb.env, cwd: sb.home });
  const settings = await callTool(dispatch, "external_swarm_settings", {});
  assert.equal(settings.agents.find(({ id }) => id === "kimi").mcpRegistered, true);
  put(getProviderConfigPaths(configOpts).kimi.mcpConfig,
    JSON.stringify({ mcpServers: { external_swarm: { command: "node", args: ["missing-server.mjs"] } } }));
  assert.equal(getProviderMcpStatus("kimi", configOpts).stale, true);
  const { runId } = createRun({ agent: "kimi", cwd: sb.home, runsDir: sb.runsDir });
  assert.equal((await runner.steerRun(runId, { message: "Continue" }, opts)).deliveryMode, "unreachable");
});

test("Grok CLI golden NDJSON captures sessionID and step usage; errors are terminal", () => {
  const state = parse("grok-cli", `{"type":"step_start","stepNumber":0,"timestamp":1796878656241,"sessionID":"0dfb5bea2fb2"}
{"type":"text","stepNumber":0,"text":"OK","timestamp":1796878657822,"sessionID":"0dfb5bea2fb2"}
{"type":"step_finish","stepNumber":0,"timestamp":1796878657822,"finishReason":"stop","usage":{"inputTokens":8984,"outputTokens":49,"totalTokens":9033},"sessionID":"0dfb5bea2fb2"}`);
  assert.equal(state.sessionId, "0dfb5bea2fb2");
  assert.equal(state.finalText, "OK");
  assert.equal(state.hasTerminalResult, true);
  assert.equal(state.usage.inputTokens, 8984);
  assert.equal(state.usage.totalTokens, 9033);
  const err = parse("grok", `{"type":"step_start","stepNumber":0,"timestamp":1796878679309,"sessionID":"d8ccbe87f95e"}
{"type":"error","message":"Cannot connect to API: Unable to connect. Is the computer able to access the url?","timestamp":1796878679324,"sessionID":"d8ccbe87f95e"}`);
  assert.equal(err.isError, true);
  assert.equal(err.terminalStatus, "failed");
  assert.equal(providers.classifyProviderError("grok", err.protocolError).category, "network");
});

test("Grok registry and readonly/review/write invocation contracts", (t) => {
  const sb = sandbox(t);
  assert.equal(PROVIDER_ORDER.length, 7);
  for (const alias of ["grok-cli", "grok-build", "grokbuild", "xai"]) {
    assert.equal(providers.normalizeAgentId(alias), "grok", alias);
    if (alias !== "xai") assert.equal(providers.normalizeCaller(alias), "grok");
  }
  assert.equal(providers.getProvider("xai").installHint.npm, "@xai-official/grok");
  for (const error of ["XAI_API_KEY", "GROK_API_KEY", "accounts.x.ai/oauth2/device", "Incorrect API key"]) {
    const diagnosis = providers.classifyProviderError("grok", error);
    assert.equal(diagnosis.category, "auth");
    assert.equal(diagnosis.loginCommand, "grok login");
  }
  const cwd = sb.home;
  const runDir = path.join(cwd, "run");
  fs.mkdirSync(runDir);
  const opts = { bin: process.execPath, tempDir: cwd, cwd, prompt: "inspect", model: "grok-4.7", effort: "high", resume: "sess" };
  const build = (grokFlavor, extra = {}) => runner.buildGrokInvocation({ ...opts, ...extra, grokFlavor });
  const native = build("grok-build");
  assert.deepEqual(native.args, ["--output-format", "streaming-json", "--cwd", cwd,
    "--permission-mode", "dontAsk", "--tools", "read_file,grep,list_dir,web_fetch,web_search",
    "--allow", "MCPTool(external_swarm*)", "-m", "grok-4.7", "--effort", "high", "-r", "sess", "-p", "inspect"]);
  assert.equal(native.extraEnv.GROK_DISABLE_AUTOUPDATER, "1");
  const review = build("grok-build", { mode: "review", base: "main" });
  assert.ok(review.args.includes("Bash(git *)") && review.args.includes("MCPTool"));
  assert.equal(review.args[review.args.indexOf("--disallowed-tools") + 1], "search_replace");
  assert.ok(!review.args.includes("--always-approve"));
  assert.match(review.args.at(-1), /against base ref "main"/);
  assert.ok(build("grok-build", { mode: "write" }).args.includes("--always-approve"));
  assert.ok(build("grok-build", { mode: "write", dangerFullAccess: false }).args.includes("acceptEdits"));

  const community = build("grok-cli");
  assert.deepEqual(community.args.slice(0, -1), ["--format", "json", "-d", cwd, "--no-sandbox", "-s", "sess", "-p"]);
  assert.deepEqual(community.extraEnv, { GROK_TRUST_WORKSPACE: "1", GROK_MODEL: "grok-4.7" });
  assert.equal(community.readonlyEnforcement, "prompt-only");
  assert.match(community.args.at(-1), /read.only/i);
  const communityReview = build("grok-cli", { mode: "review", uncommitted: true });
  assert.equal(communityReview.readonlyEnforcement, "prompt-only");
  assert.match(communityReview.args.at(-1), /uncommitted/);

  for (const [flavor, suffix, length] of [["grok-build", ".txt", 1334], ["grok-cli", ".md", 6667]]) {
    const long = "汉".repeat(length);
    const result = build(flavor, { mode: "write", prompt: long });
    const [file] = result.tempFiles;
    assert.equal(path.extname(file), suffix);
    assert.equal(fs.readFileSync(file, "utf8"), long);
    for (const mode of ["readonly", "review", "write"]) {
      const marker = "INJECTED_HOST_CONTEXT";
      const priv = build(flavor, { mode, runDir, hostContextInjected: true, prompt: marker });
      const [file] = priv.tempFiles;
      assert.ok(file && path.dirname(file) === cwd);
      assert.equal(path.extname(file), suffix);
      assert.match(fs.readFileSync(file, "utf8"), new RegExp(marker));
      assert.ok(priv.args.every((arg) => !arg.includes(marker)));
      assert.ok(!priv.args.includes("--no-auto-update"));
      if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  }
  assert.deepEqual(fs.readdirSync(runDir), []);
});

test("Grok Build wire-format fixtures: thought, tool completion, and authoritative end usage", () => {
  const input = { path: "sample.txt" };
  const usage = { input_tokens: 7210, cache_read_input_tokens: 41000,
    cache_creation_input_tokens: 0, output_tokens: 1893, reasoning_tokens: 412, total_tokens: 50103 };
  const fixture = [
    { type: "thought", data: "Inspecting" },
    { type: "tool_call", toolCallId: "call_1", title: "Read", kind: "read", status: "in_progress",
      toolName: "read_file", rawInput: input, content: [], locations: [] },
    { type: "tool_call_update", toolCallId: "call_1", status: "in_progress" },
    { type: "tool_call_update", toolCallId: "call_1", status: "completed", rawOutput: "OK", content: [], locations: [] },
    { type: "text", data: "OK" },
    { type: "usage", messageId: "resp_1", stopReason: "end_turn", usage },
    { type: "end", stopReason: "end_turn", sessionId: "abc123", requestId: "xyz789", usage, num_turns: 7 },
  ];
  const parser = (rows) => parse("grok", rows.map((row) => JSON.stringify(row)).join("\n"));
  const state = parser(fixture);
  assert.equal(state.sessionId, "abc123");
  assert.equal(state.finalText, "OK");
  assert.equal(state.hasTerminalResult, true);
  assert.equal(state.toolCount, 1);
  assert.deepEqual(state.usage, { inputTokens: 7210, cachedInputTokens: 41000, cacheCreationInputTokens: 0,
    outputTokens: 1893, reasoningTokens: 412, totalTokens: 50103 });
  assert.equal(state.events.filter((event) => event.label === "T-OK").length, 1);
  assert.ok(state.events.some((event) => event.kind === "think"));
  const fallback = parser([{ text: "OK", thought: "Inspecting", stopReason: "end_turn", sessionId: "abc123", usage }]);
  assert.equal(fallback.finalText, "OK");
  assert.deepEqual(fallback.usage, state.usage);
  const pretty = createStreamParser("grok");
  const emit = () => {};
  for (const fragment of ['{\n  "text": "OK",\n', '  "usage": {\n    "input_tokens": 123\n  },\n', '  "stopReason": "end_turn"\n}\n']) {
    pretty.feedStdout(fragment, emit);
  }
  pretty.flush(emit);
  assert.equal(pretty.getState().finalText, "OK");
  assert.equal(pretty.getState().hasTerminalResult, true);
  assert.equal(pretty.getState().usage.inputTokens, 123);
  const compat = parser([
    { type: "assistant", message: { content: [{ type: "text", text: "draft" }] } },
    { type: "usage", usage },
    { type: "result", session_id: "abc123", result: "OK", usage, stop_reason: "end_turn" },
  ]);
  assert.equal(compat.finalText, "OK");
  assert.equal(compat.sessionId, "abc123");
  assert.deepEqual(compat.usage, state.usage);
  const err = parse("grok", '{"type":"error","message":"Couldn\'t set model \'nonexistent-model-xyz\': Invalid params: \\"unknown model id\\". Run \'grok models\' to see available models."}');
  assert.match(err.protocolError, /Couldn't set model/);
  assert.equal(err.terminalStatus, "failed");

  const community = parser([
    { type: "step_start", sessionID: "sess" },
    { type: "text", text: "not final" },
    { type: "tool_use", toolCall: { name: "mcp_external_swarm__external_swarm_spawn", args: { agent: "codex" } },
      toolResult: { output: "started" } },
    { type: "step_finish", finishReason: "tool-calls", usage: { inputTokens: 10, outputTokens: 2 } },
    { type: "step_start" },
    { type: "tool_call", toolName: "external_swarm__external_swarm_spawn", rawInput: { agent: "codex" } },
    { type: "text", text: "OK" },
    { type: "step_finish", finishReason: "stop", usage: { inputTokens: 15, outputTokens: 3 } },
  ]);
  assert.equal(community.finalText, "OK");
  assert.equal(community.usage.inputTokens, 25);
  assert.equal(community.usage.outputTokens, 5);
  assert.equal(community.events.filter((event) => event.label === "SPAWN").length, 2);
});

test("MiniMax, DeepSeek and Grok distinguish provider timeouts from cancellation", () => {
  for (const [agent, format] of [
    ["minimax", (status) => ({ type: "exec.completed", result: { status } })],
    ["dsh", (status) => ({ type: "final", reason: { kind: status } })],
    ["grok", (status) => ({ type: "end", stopReason: status })],
    ["grok", (status) => ({ type: "step_finish", finishReason: status })],
    ["grok", (status) => ({ type: "result", stop_reason: status })],
  ]) {
    const timeout = parse(agent, JSON.stringify(format("timeout")));
    assert.equal(timeout.timedOut, true, agent);
    assert.ok(timeout.events.some(({ label }) => label === "TIMEOUT"));
    for (const token of ["canceled", "cancelled"]) {
      const cancelled = parse(agent, JSON.stringify(format(token)));
      assert.equal(cancelled.terminalStatus, "stopped", agent);
      assert.equal(cancelled.timedOut, false);
    }
  }
});

test("Grok discovery merges config, user settings, bounded cache, environment and override", (t) => {
  const sb = sandbox(t);
  const env = { ...sb.env, GROK_HOME: path.join(sb.home, "override-home"), GROK_MODEL: "env-model" };
  const opts = { env, homeDir: sb.home };
  const paths = getProviderConfigPaths(opts).grok;
  assert.equal(paths.cliUserSettings, path.join(sb.home, ".grok", "user-settings.json"));
  put(paths.configFile, '[unrelated]\ndefault = "ignored"\n[models]\ndefault = "toml-default"\n[model."grok-4.7"]\n[model.grok-4.6]\n');
  put(paths.cliUserSettings, '{"defaultModel":"community-default","modeModels":{"normal":"mode-model","invalid":1}}');
  const cache = path.join(paths.homeDir, "models_cache.json");
  put(cache, '{"models":[{"id":"cache-id"},{"model":"cache-model"},"cache-string"]}');
  const data = models.discoverProviderModels({ ...opts, overrides: { grok: { defaultModel: "override" } } });
  assert.deepEqual(data.grok.slice(0, 10), ["override", "env-model", "toml-default", "grok-4.7", "grok-4.6",
    "community-default", "mode-model", "cache-id", "cache-model", "cache-string"]);
  assert.equal(data.defaults.grok, "override");
  assert.equal(data.resolvedHomeDirs.grok, env.GROK_HOME);
  assert.equal(models.discoverProviderModels(opts).defaults.grok, env.GROK_MODEL);
  delete env.GROK_MODEL;
  assert.equal(models.discoverProviderModels(opts).defaults.grok, "toml-default");
  fs.unlinkSync(paths.configFile);
  put(cache, '{"data":["oversized"]}' + " ".repeat(1024 * 1024));
  const fallback = models.discoverProviderModels(opts);
  assert.equal(fallback.defaults.grok, "community-default");
  assert.ok(!fallback.grok.includes("oversized"));
  put(cache, '{"schemaVersion":1,"lastUpdated":"not-a-model","data":{"entry":{"model":"cached-object"}}}');
  const objectCache = models.discoverProviderModels(opts).grok;
  assert.ok(objectCache.includes("cached-object"));
  assert.ok(!objectCache.includes("schemaVersion") && !objectCache.includes("not-a-model"));
  put(cache, '{"schemaVersion":1,"lastUpdated":"not-a-model"}');
  assert.ok(!models.discoverProviderModels(opts).grok.includes("not-a-model"));
});

test("Grok help probes are isolated, cache by executable identity, and never probe on reads", async (t) => {
  const sb = sandbox(t);
  const marker = path.join(sb.home, "probe-count");
  const bin = stageProbeBin(sb, "community", 'import fs from "node:fs";\n' +
    'if (process.env.GROK_API_KEY || process.env.GROK_DISABLE_AUTOUPDATER !== "1" || process.env.GROK_HOME !== process.env.HOME) process.exit(2);\n' +
    'fs.appendFileSync(' + JSON.stringify(marker) + ', "1"); console.log(process.argv.includes("--version") ? "grok 1.1.7" : "OpenTUI --format <format>");');
  const opts = { env: { ...sb.env, GROK_API_KEY: "not-for-probe" }, homeDir: sb.home };
  assert.equal(getCachedGrokFlavor(bin, opts), null);
  assert.equal(detectGrokFlavor(bin, { env: { ...opts.env, EXTERNAL_SWARM_GROK_FLAVOR: " GROK-BUILD " } }), "grok-build");
  assert.equal(getCachedGrokFlavor(bin, opts), null);
  assert.ok(!fs.existsSync(marker));
  assert.equal(detectGrokFlavor(bin, opts), "grok-cli");
  assert.equal(detectGrokFlavor(bin, opts), "grok-cli");
  assert.equal(getCachedGrokFlavor(bin, opts), "grok-cli");
  assert.equal(fs.readFileSync(marker, "utf8"), "1");
  opts.env.GROK_BIN = bin;
  const version = await runner.testProvider("grok", opts);
  assert.equal(version.version, "1.1.7");
  assert.equal(version.flavor, "grok-cli");
  assert.equal(fs.readFileSync(marker, "utf8"), "11");
  const wrapper = stageProbeBin(sb, "grok help wrapper", 'console.log("OpenTUI");', { wrapper: true });
  assert.equal(detectGrokFlavor(wrapper, opts), "grok-cli");
  put(bin, 'console.log("Grok Build --output-format");');
  assert.equal(getCachedGrokFlavor(bin, opts), null);
  assert.equal(detectGrokFlavor(bin, opts), "grok-build");
});

test("Grok runner rejects exit-zero errors and empty terminal streams; device auth fails fast", async (t) => {
  const sb = sandbox(t);
  for (const [name, source, stderr] of [
    ["error", 'console.log(JSON.stringify({ type: "error", message: "Cannot connect to API" }));', /Cannot connect to API/],
    ["no-terminal", 'console.log(JSON.stringify({ type: "text", text: "not final" }));', /without a terminal result/],
  ]) {
    const bin = stageProbeBin(sb, name, source);
    const result = await runner.spawnRun({ ...spawnOpts(sb, "grok", bin), grokFlavor: "grok-cli" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, "failed");
    assert.match(result.stderrTail, stderr);
  }
  const bin = stageProbeBin(sb, "device-auth", 'process.stderr.write("https://accounts.x.ai/oauth2/");\n' +
    'setTimeout(() => process.stderr.write("device?user_code=TEST"), 30); setInterval(() => {}, 5000);');
  const env = { ...sb.env, EXTERNAL_SWARM_GROK_FLAVOR: "grok-build" };
  const result = await runner.spawnRun({ ...spawnOpts(sb, "grok", bin), env, timeoutSec: 5 });
  assert.equal(result.status, "failed");
  assert.equal(result.errorDiagnosis.category, "auth");
  assert.equal(result.errorDiagnosis.loginCommand, "grok login");
  assert.ok(result.meta.durationMs < 1000, "duration: " + result.meta.durationMs);
  const events = readRunEvents(result.runId, { runsDir: sb.runsDir });
  assert.ok(events.some((ev) => ev.kind === "error" && ev.label === "AUTH"));
  assert.doesNotMatch(JSON.stringify({ events, meta: result.meta }), /user_code=TEST/);
  const live = await runner.testProvider("grok", { mode: "live", env: { ...env, GROK_BIN: bin }, timeoutMs: 5000 });
  assert.equal(live.diagnosis.category, "auth");
  assert.doesNotMatch(JSON.stringify(live), /user_code=TEST/);
  assert.ok(live.elapsedMs < 1000, "elapsed: " + live.elapsedMs);
});
