import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { launchCdp } from "./helpers/cdp.mjs";
import {
  isPidAlive,
  parseJsonStdout,
  readRunFromStore,
  readRunsFromStore,
  requirePluginFile,
  runNodeScript,
  seedRunFixture,
  spawnMcpClient,
  spawnNodeBackground,
  waitForCondition,
} from "./helpers/cli.mjs";
import {
  PLUGIN_ROOT,
  createCliStub,
  createIsolatedConfigEnv,
} from "./helpers/env.mjs";
import { startSidecar } from "./helpers/sidecar.mjs";

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPersonalPathChecks() {
  const user = os.userInfo().username;
  const list = [
    new RegExp(`[A-Za-z]:\\\\${"Users"}\\\\[^\\\\\\s"'\`<>]+`, "i"),
    new RegExp(`[A-Za-z]:\\\\`, "i"),
    new RegExp(`${["", "Users", ""].join("/")}(?!<user>|user\\b|<username>)[A-Za-z0-9._-]+`, "i"),
  ];
  if (user && user.length >= 3 && !["root", "user", "admin", "runner"].includes(user.toLowerCase())) {
    list.push(new RegExp(`\\b${escapeRegExp(user)}\\b`, "i"));
  }
  return list;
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

// ===========================================================================
// Area 1 Boundaries: Portability & Packaging (5 tests)
// ===========================================================================

test("T2-A1-01: Workspace paths with spaces handled cleanly by delegate.mjs and sidecar", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a1-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const spacedCwd = path.join(sandbox.root, "workspace with spaces");
  fs.mkdirSync(spacedCwd, { recursive: true });
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "SPACES_OK" });

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", spacedCwd, "--title", "Spaces CWD", "--json", "--", "hi"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub }, cwd: spacedCwd },
  );
  assert.equal(res.exitCode, 0, `delegate.mjs failed with spaces in cwd: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T2-A1-01");
  assert.equal(path.resolve(payload.cwd), path.resolve(spacedCwd));

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());
  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.json.runs.length, 1);
});

test("T2-A1-02: All skills/*.md and README.md contain zero absolute user home paths", () => {
  const readmePath = requirePluginFile("README.md");
  const mdFiles = [readmePath];
  const skillsDir = requirePluginFile("skills");
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".md")) mdFiles.push(full);
    }
  })(skillsDir);

  const checks = buildPersonalPathChecks();
  for (const file of mdFiles) {
    const text = fs.readFileSync(file, "utf8");
    for (const re of checks) {
      re.lastIndex = 0;
      const m = text.match(re);
      assert.equal(m, null, `Disallowed path literal in ${path.relative(PLUGIN_ROOT, file)}: ${m?.[0]}`);
    }
  }
});

test("T2-A1-03: Zero stray scratch/metadata files inside plugin source directories", () => {
  const dirs = ["lib", "scripts", "sidecars", "skills"];
  const forbidden = [];
  for (const d of dirs) {
    const abs = path.join(PLUGIN_ROOT, d);
    if (!fs.existsSync(abs)) continue;
    (function walk(cur) {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.name === ".agents" || entry.name === "AGENTS.md" || entry.name === "GEMINI.md" || /\.(tmp|bak)$/i.test(entry.name)) {
          forbidden.push(path.relative(PLUGIN_ROOT, full));
        }
        if (entry.isDirectory() && entry.name !== "node_modules") walk(full);
      }
    })(abs);
  }
  assert.deepEqual(forbidden, [], `Stray scratch/agent metadata files in plugin: ${forbidden.join(", ")}`);
});

test("T2-A1-04: plugin.json and sidecar.json strict schema invariants", () => {
  const pluginJson = JSON.parse(fs.readFileSync(requirePluginFile("plugin.json"), "utf8"));
  assert.equal(pluginJson.name, "external-swarm");
  assert.ok(Array.isArray(pluginJson.suggestedPrompts) && pluginJson.suggestedPrompts.length > 0);
  for (const prompt of pluginJson.suggestedPrompts) {
    assert.equal(typeof prompt, "string");
    assert.ok(prompt.trim().length > 0);
  }

  const sidecarJson = JSON.parse(fs.readFileSync(requirePluginFile("sidecars/board/sidecar.json"), "utf8"));
  assert.equal(sidecarJson.ui_config?.views?.[0]?.path, "/");
  assert.equal(typeof sidecarJson.ui_config?.views?.[0]?.title, "string");
});

test("T2-A1-05: README.md documents Windows, macOS, Linux paths and setup.mjs onboarding", () => {
  const readme = fs.readFileSync(requirePluginFile("README.md"), "utf8");
  assert.match(readme, /LOCALAPPDATA/i, "README.md should document Windows %LOCALAPPDATA% path");
  assert.match(readme, /Application Support/i, "README.md should document macOS Application Support path");
  assert.match(readme, /XDG_STATE_HOME|\.local\/state/i, "README.md should document Linux state path");
  assert.match(readme, /setup\.mjs/, "README.md should document setup.mjs");
});

// ===========================================================================
// Area 2 Boundaries: Setup & Initialization (5 tests)
// ===========================================================================

test("T2-A2-01: setup.mjs rejects malformed JSON in .claude.json without wiping it", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a2-01-");
  t.after(() => sandbox.cleanup());

  const corrupt = "{invalid json !!!";
  sandbox.seedHostConfigs({ claudeJson: corrupt });

  const res = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.notEqual(res.exitCode, 0, "setup.mjs must fail on malformed .claude.json");
  assert.ok((res.stderr + res.stdout).trim().length > 0, "Expected error diagnostic");
  const after = fs.readFileSync(path.join(sandbox.home, ".claude.json"), "utf8");
  assert.equal(after, corrupt, "Corrupt .claude.json must not be silently wiped");
});

test("T2-A2-02: setup.mjs preserves comments and unrelated TOML tables in .codex/config.toml", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a2-02-");
  t.after(() => sandbox.cleanup());

  const initialToml = [
    "# keep me comment",
    'model_provider = "custom"',
    "",
    "[features]",
    "multi_agent = true",
    "",
  ].join("\n");
  sandbox.seedHostConfigs({ codexToml: initialToml });

  const installRes = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(installRes.exitCode, 0, `setup.mjs --yes failed: ${installRes.stderr}`);

  const midToml = fs.readFileSync(path.join(sandbox.codexHome, "config.toml"), "utf8");
  assert.match(midToml, /# keep me comment/);
  assert.match(midToml, /\[features\]/);
  assert.match(midToml, /multi_agent\s*=\s*true/);
  assert.match(midToml, /\[mcp_servers\.external_swarm\]/);

  const uninstRes = await runNodeScript("scripts/setup.mjs", ["--uninstall", "--yes"], { env: sandbox.env });
  assert.equal(uninstRes.exitCode, 0, `setup.mjs --uninstall failed: ${uninstRes.stderr}`);

  const afterToml = fs.readFileSync(path.join(sandbox.codexHome, "config.toml"), "utf8");
  assert.match(afterToml, /# keep me comment/);
  assert.match(afterToml, /multi_agent\s*=\s*true/);
  assert.equal(/\[mcp_servers\.external_swarm\]/.test(afterToml), false);
});

test("T2-A2-03: Partial registration state detected by --verify and repaired by --yes", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a2-03-");
  t.after(() => sandbox.cleanup());

  sandbox.seedHostConfigs({
    agyConfigJson: {
      plugins: { "external-swarm": { enabled: true } },
      sidecars: { "external-swarm/board": { projectId: "external-swarm" } },
    },
  });

  const verify1 = await runNodeScript("scripts/setup.mjs", ["--verify"], { env: sandbox.env });
  assert.notEqual(verify1.exitCode, 0, "--verify must fail when Claude/Codex MCP registrations are missing");

  const repair = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(repair.exitCode, 0, `setup.mjs --yes repair failed: ${repair.stderr}`);

  const verify2 = await runNodeScript("scripts/setup.mjs", ["--verify"], { env: sandbox.env });
  assert.equal(verify2.exitCode, 0, `setup.mjs --verify after repair failed: ${verify2.stderr}\n${verify2.stdout}`);
});

test("T2-A2-04: setup.mjs --uninstall on completely empty home exits 0 gracefully", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a2-04-");
  t.after(() => sandbox.cleanup());

  const res = await runNodeScript("scripts/setup.mjs", ["--uninstall", "--yes"], { env: sandbox.env });
  assert.equal(res.exitCode, 0, `Expected graceful exit 0 on empty uninstall, got ${res.exitCode}: ${res.stderr}`);
});

test("T2-A2-05: Unknown CLI flag to setup.mjs exits non-zero with diagnostic", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a2-05-");
  t.after(() => sandbox.cleanup());

  const res = await runNodeScript("scripts/setup.mjs", ["--bogus-flag-xyz"], { env: sandbox.env });
  assert.notEqual(res.exitCode, 0, "Expected non-zero exit on unknown flag");
  assert.ok((res.stderr + res.stdout).trim().length > 0, "Expected usage/error message");
});

// ===========================================================================
// Area 3 Boundaries: Path & CLI Discovery (5 tests)
// ===========================================================================

test("T2-A3-01: Skips stale root codex.exe and empty hash dirs, resolves valid newer binary", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a3-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  if (process.platform === "win32") {
    const codexRoot = path.join(sandbox.localAppData, "OpenAI", "Codex", "bin");
    const staleRoot = path.join(codexRoot, "codex.exe");
    const emptyHashDir = path.join(codexRoot, "emptyhash123");
    const validHashDir = path.join(codexRoot, "validhash456");
    fs.mkdirSync(emptyHashDir, { recursive: true });
    fs.mkdirSync(validHashDir, { recursive: true });
    fs.writeFileSync(staleRoot, "stale", "utf8");
    fs.writeFileSync(path.join(emptyHashDir, "rg.exe"), "not codex", "utf8");
    const validExe = path.join(validHashDir, "codex.exe");
    fs.writeFileSync(validExe, "valid", "utf8");

    const envNoCodexPath = { ...sandbox.env, PATH: sandbox.binDir };
    delete envNoCodexPath.CODEX_BIN;

    const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: envNoCodexPath });
    onCleanup(() => sidecar.stop());
    const cap = await sidecar.fetchJson("/api/capabilities");
    assert.equal(cap.status, 200, `GET /api/capabilities returned ${cap.status}`);
    assert.equal(cap.json.codex?.available, true);
    assert.equal(path.resolve(cap.json.codex?.bin), path.resolve(validExe));
  } else {
    // On POSIX, verify PATH resolution skips non-executable files and picks executable stub
    const nonExecDir = path.join(sandbox.root, "nonexec");
    fs.mkdirSync(nonExecDir, { recursive: true });
    fs.writeFileSync(path.join(nonExecDir, "codex"), "not executable", { mode: 0o644 });
    const validStub = createCliStub(sandbox.binDir, "codex", { agent: "codex" });
    const envPosix = { ...sandbox.env, PATH: `${nonExecDir}${path.delimiter}${sandbox.binDir}` };

    const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: envPosix });
    onCleanup(() => sidecar.stop());
    const cap = await sidecar.fetchJson("/api/capabilities");
    assert.equal(cap.status, 200);
    assert.equal(cap.json.codex?.available, true);
    assert.equal(path.resolve(cap.json.codex?.bin), path.resolve(validStub));
  }
});

test("T2-A3-02: Missing CLAUDE_BIN path fails cleanly in delegate.mjs and reports unavailable in capabilities", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a3-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const bogus = path.join(sandbox.root, "does-not-exist", "claude.exe");

  const delRes = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--", "hi"],
    { env: { ...sandbox.env, CLAUDE_BIN: bogus }, cwd: sandbox.cwd },
  );
  assert.notEqual(delRes.exitCode, 0);
  assert.match(delRes.stderr, /CLAUDE_BIN|missing|not found|unable/i);

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: bogus },
  });
  onCleanup(() => sidecar.stop());
  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200, `GET /api/capabilities returned ${cap.status}`);
  assert.equal(cap.json.claude?.available, false);
});

test("T2-A3-03: AGY_SWARM_CONSOLE_DIR with spaces and Unicode characters works end-to-end", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a3-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const unicodeSwarm = path.join(sandbox.root, "swarm space 中文");
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "UNICODE_DIR_OK" });

  const env = { ...sandbox.env, AGY_SWARM_CONSOLE_DIR: unicodeSwarm, CLAUDE_BIN: stub };
  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--json", "--", "hi"],
    { env, cwd: sandbox.cwd },
  );
  assert.equal(res.exitCode, 0, `delegate.mjs failed with Unicode AGY_SWARM_CONSOLE_DIR: ${res.stderr}`);

  const sidecar = await startSidecar({ swarmDir: unicodeSwarm, baseEnv: env });
  onCleanup(() => sidecar.stop());
  const apiRes = await sidecar.fetchJson("/api/runs");
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.json.runs.length, 1);
});

test("T2-A3-04: Empty PATH and missing platform install dirs return available: false without crashing", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a3-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const emptyEnv = { ...sandbox.env, PATH: "" };
  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: emptyEnv });
  onCleanup(() => sidecar.stop());

  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200, `GET /api/capabilities returned ${cap.status}`);
  assert.equal(cap.json.claude?.available, false);
  assert.equal(cap.json.codex?.available, false);
});

test("T2-A3-05: Directory named claude on PATH is skipped cleanly (isFile check)", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a3-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const decoyDir = path.join(sandbox.root, "decoy-path");
  const dirNames = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const name of dirNames) {
    fs.mkdirSync(path.join(decoyDir, name), { recursive: true });
  }
  const realStub = createCliStub(sandbox.binDir, "claude", { agent: "claude" });

  const env = {
    ...sandbox.env,
    PATH: `${decoyDir}${path.delimiter}${sandbox.binDir}`,
  };
  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: env });
  onCleanup(() => sidecar.stop());

  const cap = await sidecar.fetchJson("/api/capabilities");
  assert.equal(cap.status, 200, `GET /api/capabilities returned ${cap.status}`);
  assert.equal(cap.json.claude?.available, true);
  assert.equal(path.resolve(cap.json.claude?.bin), path.resolve(realStub));
});

// ===========================================================================
// Area 4 Boundaries: claude Delegation (5 tests)
// ===========================================================================

test("T2-A4-01: Large prompt (> 35KB) delivered via stdin without ENAMETOOLONG", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a4-01-");
  t.after(() => sandbox.cleanup());
  const echoFile = path.join(sandbox.root, "echo-claude.jsonl");
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", echoFile });

  const bigPrompt = "LARGE_START_" + "X".repeat(36000) + "_LARGE_END";
  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--prompt", "-", "--json"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub }, cwd: sandbox.cwd, stdin: bigPrompt },
  );
  assert.equal(res.exitCode, 0, `Large prompt claude run failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T2-A4-01");
  assert.equal(payload.ok, true);

  const stored = readRunFromStore(sandbox.swarmDir, payload.runId);
  assert.equal(stored?.meta?.prompt?.length, bigPrompt.length);
  const echoLine = JSON.parse(fs.readFileSync(echoFile, "utf8").trim().split(/\r?\n/)[0]);
  assert.ok(echoLine.stdinLength >= 36000 || echoLine.argv.join(" ").length >= 36000);
});

test("T2-A4-02: Timeout enforcement terminates slow stub and marks status timeout", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a4-02-");
  t.after(() => sandbox.cleanup());
  const slowStub = createCliStub(sandbox.binDir, "claude", { agent: "claude", sleepMs: 30000 });

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--timeout", "1", "--json", "--", "sleep"],
    { env: { ...sandbox.env, CLAUDE_BIN: slowStub }, cwd: sandbox.cwd, timeoutMs: 15000 },
  );
  assert.notEqual(res.exitCode, 0);
  const payload = parseJsonStdout(res, "T2-A4-02");
  assert.equal(payload.ok, false);
  assert.equal(payload.timedOut, true);

  const stored = readRunFromStore(sandbox.swarmDir, payload.runId);
  assert.equal(stored?.meta?.status, "timeout");
  if (stored?.meta?.pid) {
    await waitForCondition(() => !isPidAlive(stored.meta.pid), { timeoutMs: 4000, label: "timed out pid exit" });
  }
});

test("T2-A4-03: Invalid CLI options fail validation before creating run", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a4-03-");
  t.after(() => sandbox.cleanup());
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude" });
  const env = { ...sandbox.env, CLAUDE_BIN: stub };

  const badCases = [
    ["claude", "--cwd", path.join(sandbox.root, "missing-dir"), "--", "hi"],
    ["claude", "--cwd", sandbox.cwd, "--mode", "bogusmode", "--", "hi"],
    ["claude", "--cwd", sandbox.cwd, "--timeout", "-5", "--", "hi"],
  ];

  for (const args of badCases) {
    const res = await runNodeScript("scripts/delegate.mjs", args, { env, cwd: sandbox.cwd });
    assert.notEqual(res.exitCode, 0, `Expected failure for args: ${args.join(" ")}`);
    assert.ok(res.stderr.trim().length > 0, `Expected stderr message for args: ${args.join(" ")}`);
  }
  assert.equal(readRunsFromStore(sandbox.swarmDir).length, 0, "Invalid args must not create runs");
});

test("T2-A4-04: Recursion depth guard rejects high depth while allowing depth 2", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a4-04-");
  t.after(() => sandbox.cleanup());
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "DEPTH_OK" });

  const blocked = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--", "hi"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub, AGY_DELEGATION_DEPTH: "8" }, cwd: sandbox.cwd },
  );
  assert.notEqual(blocked.exitCode, 0, "AGY_DELEGATION_DEPTH=8 must trigger recursion guard");
  assert.match(blocked.stderr, /depth|recursion/i);

  const allowed = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--json", "--", "hi"],
    { env: { ...sandbox.env, CLAUDE_BIN: stub, AGY_DELEGATION_DEPTH: "2" }, cwd: sandbox.cwd },
  );
  assert.equal(allowed.exitCode, 0, `AGY_DELEGATION_DEPTH=2 must be allowed (MAX >= 4): ${allowed.stderr}`);
});

test("T2-A4-05: Child non-zero exit code and stderrTail captured on failure", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a4-05-");
  t.after(() => sandbox.cleanup());
  const failStub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    exitCode: 2,
    stderrText: "fatal: synthetic claude error 42",
  });

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--json", "--", "fail"],
    { env: { ...sandbox.env, CLAUDE_BIN: failStub }, cwd: sandbox.cwd },
  );
  assert.notEqual(res.exitCode, 0);
  const payload = parseJsonStdout(res, "T2-A4-05");
  assert.equal(payload.ok, false);
  assert.equal(payload.exitCode, 2);
  assert.match(payload.stderrTail, /synthetic claude error 42/);

  const stored = readRunFromStore(sandbox.swarmDir, payload.runId);
  assert.equal(stored?.meta?.status, "failed");
});

// ===========================================================================
// Area 5 Boundaries: codex Delegation (5 tests)
// ===========================================================================

test("T2-A5-01: Large prompt (> 35KB) delivered cleanly to codex without ENAMETOOLONG", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a5-01-");
  t.after(() => sandbox.cleanup());
  const echoFile = path.join(sandbox.root, "echo-codex.jsonl");
  const stub = createCliStub(sandbox.binDir, "codex", { agent: "codex", echoFile });

  const bigPrompt = "CODEX_BIG_" + "Y".repeat(36000) + "_END";
  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", sandbox.cwd, "--prompt", "-", "--json"],
    { env: { ...sandbox.env, CODEX_BIN: stub }, cwd: sandbox.cwd, stdin: bigPrompt },
  );
  assert.equal(res.exitCode, 0, `Large prompt codex run failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T2-A5-01");
  assert.equal(payload.ok, true);

  const echoLine = JSON.parse(fs.readFileSync(echoFile, "utf8").trim().split(/\r?\n/)[0]);
  assert.ok(echoLine.stdinLength >= 36000 || echoLine.argv.join(" ").length >= 36000);
});

test("T2-A5-02: Special characters, quotes, env vars, and Unicode preserved intact (shell: false)", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a5-02-");
  t.after(() => sandbox.cleanup());
  const echoFile = path.join(sandbox.root, "echo-special.jsonl");
  const stub = createCliStub(sandbox.binDir, "codex", { agent: "codex", echoFile });

  const trickyPrompt = `Check "double" 'single' $PATH %USERPROFILE% \`backticks\`\nline2 中文`;
  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", sandbox.cwd, "--title", `Title "Q" & 'S'`, "--json", "--", trickyPrompt],
    { env: { ...sandbox.env, CODEX_BIN: stub }, cwd: sandbox.cwd },
  );
  assert.equal(res.exitCode, 0, `Special chars test failed: ${res.stderr}`);

  const echoLine = JSON.parse(fs.readFileSync(echoFile, "utf8").trim().split(/\r?\n/)[0]);
  const received = echoLine.stdinText || echoLine.argv.join(" ");
  assert.ok(received.includes("$PATH"), "Literal $PATH must not be shell-expanded");
  assert.ok(received.includes("`backticks`"), "Backticks must be preserved");
  assert.ok(received.includes("中文"), "Unicode must be preserved");
});

test("T2-A5-03: --danger-full-access and --base HEAD flags forwarded and temp -o file cleaned up", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a5-03-");
  t.after(() => sandbox.cleanup());
  const echoFile = path.join(sandbox.root, "echo-flags.jsonl");
  const stub = createCliStub(sandbox.binDir, "codex", { agent: "codex", echoFile });

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", sandbox.cwd, "--mode", "review", "--base", "HEAD", "--danger-full-access", "--json"],
    { env: { ...sandbox.env, CODEX_BIN: stub }, cwd: sandbox.cwd },
  );
  assert.equal(res.exitCode, 0, `review flags test failed: ${res.stderr}`);

  const echoLine = JSON.parse(fs.readFileSync(echoFile, "utf8").trim().split(/\r?\n/)[0]);
  assert.ok(echoLine.argv.includes("review"), "Expected review subcommand");
  assert.ok(echoLine.argv.includes("--base") && echoLine.argv.includes("HEAD"), "Expected --base HEAD");
  assert.ok(echoLine.argv.includes("--disable") && echoLine.argv.includes("hooks"), "Expected --disable hooks");
  assert.ok(
    echoLine.argv.some((arg, i) => arg === "-c" && echoLine.argv[i + 1] === 'sandbox_mode="danger-full-access"'),
    `Expected -c sandbox_mode="danger-full-access" in argv: ${JSON.stringify(echoLine.argv)}`,
  );
  const outIdx = echoLine.argv.indexOf("-o");
  assert.ok(outIdx >= 0 && echoLine.argv[outIdx + 1], "Expected -o <tempOutputFile>");
  assert.equal(fs.existsSync(echoLine.argv[outIdx + 1]), false, "Temp -o output file must be cleaned up");
});

test("T2-A5-04: Temp -o file fallback recovers finalText when JSONL lacks agent_message", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a5-04-");
  t.after(() => sandbox.cleanup());
  const stub = createCliStub(sandbox.binDir, "codex", {
    agent: "codex",
    responseText: "FROM_TEMP_O_FILE",
    writeOutputFileOnly: true,
  });

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", sandbox.cwd, "--json", "--", "hi"],
    { env: { ...sandbox.env, CODEX_BIN: stub }, cwd: sandbox.cwd },
  );
  assert.equal(res.exitCode, 0, `fallback test failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T2-A5-04");
  assert.equal(payload.text, "FROM_TEMP_O_FILE");
});

test("T2-A5-05: Missing prompt fails in readonly mode but succeeds in review mode", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a5-05-");
  t.after(() => sandbox.cleanup());
  const stub = createCliStub(sandbox.binDir, "codex", { agent: "codex", responseText: "REVIEW_OK" });
  const env = { ...sandbox.env, CODEX_BIN: stub };

  const missingRes = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", sandbox.cwd, "--mode", "readonly"],
    { env, cwd: sandbox.cwd },
  );
  assert.notEqual(missingRes.exitCode, 0);
  assert.match(missingRes.stderr, /prompt/i);

  const reviewRes = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", sandbox.cwd, "--mode", "review", "--json"],
    { env, cwd: sandbox.cwd },
  );
  assert.equal(reviewRes.exitCode, 0, `review mode without prompt failed: ${reviewRes.stderr}`);
});

// ===========================================================================
// Area 6 Boundaries: Sidecar HTTP / SSE API (5 tests)
// ===========================================================================

test("T2-A6-01: Token auth enforces X-Sidecar-Token and ?token= on mutations", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a6-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const token = "secret123";

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, token, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const noTok = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}", useToken: false });
  assert.equal(noTok.status, 401);
  assert.equal(noTok.json?.error, "unauthorized");

  const wrongTok = await sidecar.fetchJson("/api/runs/clear", {
    method: "POST",
    body: "{}",
    useToken: false,
    headers: { "X-Sidecar-Token": "wrong" },
  });
  assert.equal(wrongTok.status, 401);

  const goodHeader = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}" });
  assert.equal(goodHeader.status, 200);

  const goodQuery = await sidecar.fetchJson(`/api/runs/clear?token=${token}`, {
    method: "POST",
    body: "{}",
    useToken: false,
  });
  assert.equal(goodQuery.status, 200);
});

test("T2-A6-02: Invalid runId path traversal and length bounds return 400", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a6-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const traversal = await sidecar.fetchJson("/api/runs/..%2F..%2Fetc");
  assert.equal(traversal.status, 400);

  const tooShort = await sidecar.fetchJson("/api/runs/abc");
  assert.equal(tooShort.status, 400);

  const tooLong = await sidecar.fetchJson(`/api/runs/${"a".repeat(130)}/kill`, { method: "POST", body: "{}" });
  assert.equal(tooLong.status, 400);
});

test("T2-A6-03: 404 on nonexistent runId across GET, kill, and followup", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a6-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const g = await sidecar.fetchJson("/api/runs/missing_run_0001");
  assert.equal(g.status, 404);

  const k = await sidecar.fetchJson("/api/runs/missing_run_0001/kill", { method: "POST", body: "{}" });
  assert.equal(k.status, 404);

  const f = await sidecar.fetchJson("/api/runs/missing_run_0001/followup", {
    method: "POST",
    body: JSON.stringify({ prompt: "hi" }),
  });
  assert.equal(f.status, 404);
});

test("T2-A6-04: Corrupt meta.json, truncated events.jsonl, and stale PID reconciliation", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a6-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  // 1. Corrupt meta.json
  const corruptDir = path.join(sandbox.runsDir, "run-corrupt-01");
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, "meta.json"), "{bad json", "utf8");

  // 2. Partial trailing line in events.jsonl
  seedRunFixture(sandbox.swarmDir, { runId: "run-partial-ev-02", status: "done", title: "Partial Events" });
  fs.writeFileSync(
    path.join(sandbox.runsDir, "run-partial-ev-02", "events.jsonl"),
    `${JSON.stringify({ ts: Date.now(), kind: "text", label: "MSG", text: "good line" })}\n{"partial": true, "unclosed`,
    "utf8",
  );

  // 3. Stale running PID
  seedRunFixture(sandbox.swarmDir, {
    runId: "run-stale-pid-03",
    status: "running",
    pid: 999999,
    parentPid: 999998,
    startedAt: Date.now() - 20000,
    updatedAt: Date.now() - 15000,
    finishedAt: null,
    exitCode: null,
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const listRes = await sidecar.fetchJson("/api/runs");
  assert.equal(listRes.status, 200);
  const stale = listRes.json.runs.find((r) => r.runId === "run-stale-pid-03");
  assert.equal(stale?.status, "interrupted");

  const detailRes = await sidecar.fetchJson("/api/runs/run-partial-ev-02");
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.json.events.length, 1);
  assert.equal(detailRes.json.events[0].text, "good line");
});

test("T2-A6-05: Malformed JSON, >64KB body, and invalid spawn params handled without crashing server", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a6-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const badJson = await sidecar.fetchJson("/api/runs/spawn", { method: "POST", body: "{not json" });
  assert.ok([400, 500].includes(badJson.status), `Expected 400/500 on malformed JSON, got ${badJson.status}`);

  try {
    const big = await sidecar.fetchJson("/api/runs/spawn", { method: "POST", body: "x".repeat(70 * 1024) });
    assert.ok(big.status >= 400, `Expected 4xx/5xx on >64KB body, got ${big.status}`);
  } catch (err) {
    if (err?.name === "AssertionError" || err?.code === "ERR_ASSERTION") throw err;
    // Connection destroy on >64KB body is acceptable as long as server remains alive
  }

  const badAgent = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "unknown", prompt: "" }),
  });
  assert.ok([400, 422].includes(badAgent.status), `Expected 400/422 on invalid spawn params, got ${badAgent.status}`);

  const health = await sidecar.fetchJson("/api/runs");
  assert.equal(health.status, 200, "Server must remain healthy after malformed requests");
});

// ===========================================================================
// Area 7 Boundaries: Sidecar UI (Chrome CDP) (5 tests)
// ===========================================================================

test("T2-A7-01: XSS payloads in title, prompt, and events are safely escaped across UI views", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a7-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  seedRunFixture(sandbox.swarmDir, {
    runId: "run-xss-01",
    agent: "claude",
    title: `<img src=x onerror="window.__xss=1">`,
    prompt: `<script>window.__xss=2</script>`,
  }, [
    { kind: "text", label: "MSG", text: `<script>window.__xss=3</script><img src=x onerror="window.__xss=4">` },
  ]);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector('[data-run-id="run-xss-01"]');
  await cdp.click('[data-run-id="run-xss-01"]');
  await cdp.waitForSelector("#view-detail");

  const xssVal = await cdp.evaluate("window.__xss");
  assert.equal(xssVal, undefined, "XSS payload executed in UI!");
  const titleText = await cdp.text("#detail-title");
  assert.ok(titleText?.includes("<img"), "Escaped title text should be visible as text");

  cdp.assertNoRuntimeErrors();
});

test("T2-A7-02: Deep 4-level tree and wide 5-child fan-out render cleanly at narrow 380px width", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a7-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const cIds = ["fan-c1", "fan-c2", "fan-c3", "fan-c4", "fan-c5"];
  seedRunFixture(sandbox.swarmDir, {
    runId: "deep-0",
    agent: "claude",
    title: "Depth0",
    rootRunId: "deep-0",
    parentRunId: null,
    depth: 0,
    childRunIds: cIds,
  });
  for (const cid of cIds) {
    seedRunFixture(sandbox.swarmDir, {
      runId: cid,
      agent: "codex",
      title: `Child-${cid}`,
      rootRunId: "deep-0",
      parentRunId: "deep-0",
      depth: 1,
      childRunIds: cid === "fan-c1" ? ["deep-2"] : [],
    });
  }
  seedRunFixture(sandbox.swarmDir, {
    runId: "deep-2",
    agent: "claude",
    title: "Depth2",
    rootRunId: "deep-0",
    parentRunId: "fan-c1",
    depth: 2,
    childRunIds: ["deep-3"],
  });
  seedRunFixture(sandbox.swarmDir, {
    runId: "deep-3",
    agent: "codex",
    title: "Depth3",
    rootRunId: "deep-0",
    parentRunId: "deep-2",
    depth: 3,
    childRunIds: [],
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl(), width: 380, height: 780 });
  onCleanup(() => cdp.close());

  await cdp.waitForFunction(() => document.body.textContent.includes("Depth0"), 5000);
  await cdp.clickByText('[role="tab"], button', /^Tree$/i);
  await cdp.waitForFunction(`(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    const treeTab = [...document.querySelectorAll('[role="tab"], button')].find((el) => /^Tree$/i.test((el.textContent || "").trim()));
    const tabActive = Boolean(treeTab && (treeTab.getAttribute("aria-selected") === "true" || treeTab.classList.contains("active")));
    if (!tabActive) return false;
    const treePanel = [...document.querySelectorAll('#view-tree, #tree-view, [data-testid*="tree" i], [data-tab-panel="tree"], .tree-view, .tree-container, .tree-list, .tree-root, [role="tabpanel"]')]
      .find((el) => isVis(el) && !el.matches('button, [role="tab"], a') && !el.closest('[role="tablist"]'));
    if (treePanel) return (treePanel.textContent || "").includes("Depth3");
    const runsList = document.querySelector("#runs-list");
    const overviewHidden = !runsList || !isVis(runsList);
    return overviewHidden && (document.querySelector("main")?.textContent || "").includes("Depth3");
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
  const graphCheck = await cdp.evaluate(`(() => {
    const graphSvg = ${findGraphSvgJs};
    return {
      outerHTML: graphSvg ? graphSvg.outerHTML : "",
      nodeCount: graphSvg ? graphSvg.querySelectorAll('circle, rect, g.graph-node, [data-node-id], [data-run-id]').length : 0,
      scrollWidth: document.documentElement.scrollWidth,
    };
  })()`);
  assert.ok(graphCheck.outerHTML.length > 0, "Expected visible non-icon Graph SVG");
  assert.equal(/NaN/.test(graphCheck.outerHTML), false, "SVG graph contains NaN coordinates");
  assert.ok(graphCheck.nodeCount >= 8, `Expected >= 8 graph nodes for 4-level fan-out tree, got ${graphCheck.nodeCount}`);
  assert.ok(
    graphCheck.scrollWidth <= 380,
    `Expected no horizontal overflow at 380px width, got scrollWidth=${graphCheck.scrollWidth}`,
  );

  cdp.assertNoRuntimeErrors();
});

test("T2-A7-03: Search and status filters yielding zero matches show empty matching state and recover cleanly", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a7-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  seedRunFixture(sandbox.swarmDir, { runId: "run-filter-01", status: "done", title: "Filterable Run" });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector('[data-run-id="run-filter-01"]');
  await cdp.fill("#board-search", "zzz_no_match_zzz");
  await cdp.waitForSelector("#empty-state:not(.hidden)", 4000);

  await cdp.fill("#board-search", "");
  await cdp.waitForSelector('[data-run-id="run-filter-01"]', 4000);

  await cdp.click('.stat-pill[data-filter="running"]');
  await cdp.waitForSelector("#empty-state:not(.hidden)", 4000);
  await cdp.click('.stat-pill[data-filter="all"]');
  await cdp.waitForSelector('[data-run-id="run-filter-01"]', 4000);

  cdp.assertNoRuntimeErrors();
});

test("T2-A7-04: Detail view returns gracefully to board with toast when run is cleared externally", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a7-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  seedRunFixture(sandbox.swarmDir, { runId: "run-clear-det-01", status: "done", title: "Will Be Cleared" });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector('[data-run-id="run-clear-det-01"]');
  await cdp.click('[data-run-id="run-clear-det-01"]');
  await cdp.waitForSelector("#view-detail:not(.hidden)");

  const clearRes = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}" });
  assert.equal(clearRes.status, 200);

  await cdp.waitForSelector("#view-board:not(.hidden)", 6000);
  const toastText = await cdp.text("#toast");
  assert.match(String(toastText || ""), /removed|cleared/i);

  cdp.assertNoRuntimeErrors();
});

test("T2-A7-05: Graph replay controls and empty Raw tab operate without runtime errors", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a7-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector("#view-board");
  await cdp.clickByText('[role="tab"], button', /^Raw$/i);
  await cdp.waitForFunction(`(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    const rawTab = [...document.querySelectorAll('[role="tab"], button')].find((el) => /^Raw$/i.test((el.textContent || "").trim()));
    const tabActive = Boolean(rawTab && (rawTab.getAttribute("aria-selected") === "true" || rawTab.classList.contains("active")));
    if (!tabActive) return false;
    const rawEl = [...document.querySelectorAll('#view-raw, #raw-view, [data-testid*="raw" i], [data-tab-panel="raw"], #raw-json, pre, code, textarea')]
      .find((el) => isVis(el) && !el.closest('#empty-state') && !el.matches('button, [role="tab"], a') && !el.closest('[role="tablist"]'));
    if (!rawEl) return false;
    const ta = rawEl.querySelector?.("textarea");
    const txt = (rawEl.value !== undefined ? rawEl.value : (ta ? ta.value : (rawEl.textContent || ""))).trim();
    if (!txt) return false;
    try {
      const parsed = JSON.parse(txt);
      return Array.isArray(parsed) || (typeof parsed === "object" && parsed !== null && ("runs" in parsed || "summary" in parsed || "tree" in parsed));
    } catch {
      return /"runs"\\s*:|\\[\\s*\\]|"summary"\\s*:/.test(txt);
    }
  })()`, 4000);

  // Seed 2-node run and wait for SSE/poll ingestion before switching to Graph tab
  seedRunFixture(sandbox.swarmDir, { runId: "g-root", title: "G Root", rootRunId: "g-root", childRunIds: ["g-child"] });
  seedRunFixture(sandbox.swarmDir, { runId: "g-child", title: "G Child", rootRunId: "g-root", parentRunId: "g-root", depth: 1 });
  await cdp.waitForFunction(
    () => Number(document.querySelector("#count-total")?.textContent || "0") >= 2 ||
      document.body.textContent.includes("g-root"),
    6000,
  );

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
      nodes: graphSvg ? graphSvg.querySelectorAll('circle, rect, g.graph-node, [data-node-id], [data-run-id]').length : 0,
      edges: graphSvg ? graphSvg.querySelectorAll('path, line, polyline').length : 0,
    };
  })()`);
  assert.ok(graphStats.nodes >= 2, `Expected >= 2 nodes in Graph SVG, got ${graphStats.nodes}`);
  assert.ok(graphStats.edges >= 1, `Expected >= 1 edge in Graph SVG, got ${graphStats.edges}`);

  const hasReplay = await cdp.evaluate(`(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    if (document.querySelector('[data-testid*="replay" i], [data-testid*="play" i], input[type="range"], button[aria-label*="Play" i], button[title*="Play" i]')) {
      return true;
    }
    const btns = [...document.querySelectorAll('button')].filter((b) => isVis(b));
    return btns.some((b) => /\\b(Play|Replay|Step|Pause)\\b/i.test((b.textContent || b.getAttribute("aria-label") || b.title || "").trim()));
  })()`);
  assert.ok(hasReplay, "Expected Graph replay controls to be present");

  await cdp.click("#replay-start");
  await cdp.waitForFunction(() => /^Step\s+1\//i.test((document.querySelector("#replay-label")?.textContent || "").trim()), 4000);
  await cdp.click("#replay-fwd");
  await cdp.waitForFunction(() => /^Step\s+2\//i.test((document.querySelector("#replay-label")?.textContent || "").trim()), 4000);
  await cdp.click("#replay-live");
  await cdp.waitForFunction(() => /^Live\b/i.test((document.querySelector("#replay-label")?.textContent || "").trim()), 4000);

  cdp.assertNoRuntimeErrors();
});

// ===========================================================================
// Area 8 Boundaries: Mutual Calls & MCP Bridge (5 tests)
// ===========================================================================

test("T2-A8-01: MCP depth limit guard rejects AGY_DELEGATION_DEPTH=10 without spawning child", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a8-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const echoFile = path.join(sandbox.root, "should-not-exist.jsonl");
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", echoFile });

  const mcp = spawnMcpClient({
    env: { ...sandbox.env, CLAUDE_BIN: stub, AGY_DELEGATION_DEPTH: "10" },
    cwd: sandbox.cwd,
  });
  onCleanup(() => mcp.close());
  await mcp.initialize();

  const res = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "hi", cwd: sandbox.cwd },
  });
  assert.ok(res.error || res.result?.isError, "Expected MCP error when depth limit exceeded");
  assert.match(JSON.stringify(res), /depth|recursion/i);
  assert.equal(fs.existsSync(echoFile), false, "Child CLI must NOT be spawned when depth exceeded");
});

test("T2-A8-02: MCP unknown tool and invalid params return structured error without crashing server", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a8-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const mcp = spawnMcpClient({ env: sandbox.env, cwd: sandbox.cwd });
  onCleanup(() => mcp.close());
  await mcp.initialize();

  const unknown = await mcp.request("tools/call", { name: "nonexistent_tool", arguments: {} });
  assert.ok(unknown.error || unknown.result?.isError, "Unknown tool should return error");

  const badAgent = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "invalid_agent", prompt: "" },
  });
  assert.ok(badAgent.error || badAgent.result?.isError, "Invalid spawn arguments should return error");

  const stillAlive = await mcp.request("tools/list", {});
  assert.ok(Array.isArray(stillAlive.result?.tools), "MCP server must stay alive after errors");
});

test("T2-A8-03: MCP external_swarm_followup rejects missing runId and empty sessionId", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a8-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  seedRunFixture(sandbox.swarmDir, { runId: "run-no-session", sessionId: "", status: "done" });

  const mcp = spawnMcpClient({ env: sandbox.env, cwd: sandbox.cwd });
  onCleanup(() => mcp.close());
  await mcp.initialize();

  const missing = await mcp.request("tools/call", {
    name: "external_swarm_followup",
    arguments: { runId: "no_such_run_999", prompt: "hi" },
  });
  assert.ok(missing.error || missing.result?.isError, "Expected error for nonexistent runId");

  const noSession = await mcp.request("tools/call", {
    name: "external_swarm_followup",
    arguments: { runId: "run-no-session", prompt: "hi" },
  });
  assert.ok(noSession.error || noSession.result?.isError, "Expected error for run without sessionId");
});

test("T2-A8-04: MCP external_swarm_kill with cascade=true kills parent and child", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a8-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const slowStub = createCliStub(sandbox.binDir, "claude", { agent: "claude", sleepMs: 30000 });

  const mcp = spawnMcpClient({
    env: { ...sandbox.env, CLAUDE_BIN: slowStub },
    cwd: sandbox.cwd,
  });
  onCleanup(() => mcp.close());
  await mcp.initialize();

  const pRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "sleep", cwd: sandbox.cwd, wait: false },
  });
  assert.ok(!pRes.error && !pRes.result?.isError, JSON.stringify(pRes));

  const parent = await waitForCondition(() => {
    const runs = readRunsFromStore(sandbox.swarmDir);
    return runs.find((r) => r.meta?.status === "running" && r.meta?.pid);
  }, { timeoutMs: 8000, label: "parent running" });

  // Spawn child linked to parent via MCP with explicit parentRunId/env
  const mcpChild = spawnMcpClient({
    env: {
      ...sandbox.env,
      CLAUDE_BIN: slowStub,
      EXTERNAL_SWARM_PARENT_RUN_ID: parent.runId,
      EXTERNAL_SWARM_ROOT_RUN_ID: parent.runId,
      AGY_DELEGATION_DEPTH: "1",
    },
    cwd: sandbox.cwd,
  });
  onCleanup(() => mcpChild.close());
  await mcpChild.initialize();

  const cRes = await mcpChild.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "sleep", cwd: sandbox.cwd, wait: false },
  });
  assert.ok(!cRes.error && !cRes.result?.isError, JSON.stringify(cRes));

  const child = await waitForCondition(() => {
    const runs = readRunsFromStore(sandbox.swarmDir);
    return runs.find((r) => r.runId !== parent.runId && r.meta?.parentRunId === parent.runId && r.meta?.pid);
  }, { timeoutMs: 8000, label: "child running" });

  const killRes = await mcp.request("tools/call", {
    name: "external_swarm_kill",
    arguments: { runId: parent.runId, cascade: true },
  });
  assert.ok(!killRes.error && !killRes.result?.isError, JSON.stringify(killRes));
  const killPayload = JSON.stringify(killRes.result);
  assert.ok(killPayload.includes(parent.runId) && killPayload.includes(child.runId), `Expected both IDs in kill result: ${killPayload}`);
  assert.equal(readRunFromStore(sandbox.swarmDir, parent.runId)?.meta?.status, "killed");
  assert.equal(readRunFromStore(sandbox.swarmDir, child.runId)?.meta?.status, "killed");
});

test("T2-A8-05: MCP tool names are strictly prefixed external_swarm_* to avoid plugin collisions", async (t) => {
  const sandbox = createIsolatedConfigEnv("t2-a8-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const mcp = spawnMcpClient({ env: sandbox.env, cwd: sandbox.cwd });
  onCleanup(() => mcp.close());
  await mcp.initialize();

  const listRes = await mcp.request("tools/list", {});
  const tools = listRes.result?.tools || [];
  assert.ok(tools.length >= 5);
  for (const tool of tools) {
    assert.ok(tool.name.startsWith("external_swarm_"), `Tool "${tool.name}" must be prefixed external_swarm_`);
  }
});
