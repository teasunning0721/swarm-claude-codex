import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { launchCdp } from "./helpers/cdp.mjs";
import {
  initTempGitRepo,
  isPidAlive,
  parseJsonStdout,
  readRunFromStore,
  readRunsFromStore,
  requirePluginFile,
  runNodeScript,
  seedRunFixture,
  spawnMcpClient,
  waitForCondition,
} from "./helpers/cli.mjs";
import {
  PLUGIN_ROOT,
  REAL_LIVE_PORT,
  createCliStub,
  createIsolatedConfigEnv,
  createRealCliEnv,
} from "./helpers/env.mjs";
import { FETCH_BAD_PORTS, startSidecar } from "./helpers/sidecar.mjs";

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

const SCAN_EXTS = new Set([".mjs", ".js", ".json", ".html", ".css", ".md", ".svg", ".toml", ".yaml", ".yml", ".sh", ".ps1", ".cmd"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".agents", "tests"]);

function collectRepoFiles(dir = PLUGIN_ROOT, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRepoFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SCAN_EXTS.has(ext) || entry.name === ".gitignore") {
        out.push(full);
      }
    }
  }
  return out;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPersonalPathPatterns() {
  const user = os.userInfo().username;
  const patterns = [
    { name: "win-users-dir", re: new RegExp(`[A-Za-z]:\\\\${"Users"}\\\\[^\\\\\\s"'\`<>]+`, "g") },
    { name: "mac-users-dir", re: new RegExp(`${["", "Users", ""].join("/")}(?!<user>|user\\b|<username>)[A-Za-z0-9._-]+`, "g") },
    { name: "linux-home-dir", re: new RegExp(`${["", "home", ""].join("/")}(?!<user>|user\\b|<username>)[A-Za-z0-9._-]+`, "g") },
  ];
  if (user && user.length >= 3 && !["root", "user", "admin", "runner"].includes(user.toLowerCase())) {
    patterns.push({ name: "os-username", re: new RegExp(`\\b${escapeRegExp(user)}\\b`, "gi") });
  }
  return patterns;
}

function buildSecretPatterns() {
  return [
    { name: "openai-anthropic-key", re: new RegExp(`\\b${["sk", "-"].join("")}[A-Za-z0-9_-]{16,}`, "g") },
    { name: "github-pat", re: new RegExp(`\\b${["ghp", "_"].join("")}[A-Za-z0-9]{16,}`, "g") },
    { name: "github-oauth", re: new RegExp(`\\b${["gho", "_"].join("")}[A-Za-z0-9]{16,}`, "g") },
    { name: "bearer-token", re: new RegExp(`${["Bearer", " "].join("")}[A-Za-z0-9._-]{20,}`, "g") },
  ];
}

// ===========================================================================
// Area 1: Portability & Repo Hygiene (5 tests)
// ===========================================================================

test("T1-A1-01: Zero hardcoded personal paths or OS usernames in plugin artifacts", () => {
  const files = collectRepoFiles();
  assert.ok(files.length > 0, "Expected non-empty plugin file list");
  const patterns = buildPersonalPathPatterns();
  const hits = [];

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const p of patterns) {
        p.re.lastIndex = 0;
        const m = line.match(p.re);
        if (m) {
          hits.push(`${path.relative(PLUGIN_ROOT, file)}:${idx + 1} [${p.name}] ${m[0]}`);
        }
      }
    });
  }
  assert.deepEqual(hits, [], `Hardcoded personal paths/usernames found:\n${hits.join("\n")}`);
});

test("T1-A1-02: Valid manifests and asset integrity (plugin.json, package.json, sidecar.json)", () => {
  const pluginJson = JSON.parse(fs.readFileSync(requirePluginFile("plugin.json"), "utf8"));
  assert.equal(pluginJson.name, "external-swarm");
  assert.ok(pluginJson.version && typeof pluginJson.version === "string", "plugin.json missing version");
  assert.ok(pluginJson.logo, "plugin.json missing logo");
  requirePluginFile(pluginJson.logo);

  const rootPkg = JSON.parse(fs.readFileSync(requirePluginFile("package.json"), "utf8"));
  assert.equal(rootPkg.type, "module", "Root package.json must declare type: module");

  const sidecarJson = JSON.parse(fs.readFileSync(requirePluginFile("sidecars/board/sidecar.json"), "utf8"));
  assert.equal(sidecarJson.command, "node");
  assert.ok(Array.isArray(sidecarJson.args) && sidecarJson.args.includes("main.mjs"));
  assert.equal(sidecarJson.restart_policy, "always");
  assert.equal(sidecarJson.has_web_ui, true);

  const sidecarPkg = JSON.parse(fs.readFileSync(requirePluginFile("sidecars/board/package.json"), "utf8"));
  assert.equal(sidecarPkg.type, "module");
});

test("T1-A1-03: Zero external npm runtime dependencies and runnable without node_modules", async (t) => {
  const rootPkg = JSON.parse(fs.readFileSync(requirePluginFile("package.json"), "utf8"));
  const sidecarPkg = JSON.parse(fs.readFileSync(requirePluginFile("sidecars/board/package.json"), "utf8"));
  assert.equal(Object.keys(rootPkg.dependencies || {}).length, 0, "Root package.json must have 0 runtime dependencies");
  assert.equal(Object.keys(sidecarPkg.dependencies || {}).length, 0, "Sidecar package.json must have 0 runtime dependencies");

  const helpRes = await runNodeScript("scripts/delegate.mjs", ["--help"], { timeoutMs: 8000 });
  assert.equal(helpRes.exitCode, 0, `delegate.mjs --help failed: ${helpRes.stderr}`);

  const sandbox = createIsolatedConfigEnv("t1-a1-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());
  const res = await sidecar.fetchJson("/api/runs");
  assert.equal(res.status, 200);
});

test("T1-A1-04: Clean .gitignore and zero secrets or run logs in repository", () => {
  const gitignorePath = requirePluginFile(".gitignore");
  const gi = fs.readFileSync(gitignorePath, "utf8");
  assert.match(gi, /node_modules/, ".gitignore must ignore node_modules");
  assert.match(gi, /\.DS_Store/, ".gitignore must ignore .DS_Store");
  assert.match(gi, /\*\.log/, ".gitignore must ignore *.log");

  const files = collectRepoFiles();
  const secretPatterns = buildSecretPatterns();
  const leaks = [];
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    for (const sp of secretPatterns) {
      sp.re.lastIndex = 0;
      const m = content.match(sp.re);
      if (m) leaks.push(`${path.relative(PLUGIN_ROOT, file)} [${sp.name}]`);
    }
  }
  assert.deepEqual(leaks, [], `Potential secret literals found:\n${leaks.join("\n")}`);

  const jsonlFiles = [];
  (function walkJsonl(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkJsonl(full);
      else if (entry.name.endsWith(".jsonl")) jsonlFiles.push(path.relative(PLUGIN_ROOT, full));
    }
  })(PLUGIN_ROOT);
  assert.deepEqual(jsonlFiles, [], `Run log .jsonl files committed in repo: ${jsonlFiles.join(", ")}`);
});

test("T1-A1-05: Self-contained portable skills docs consolidated inside repository", () => {
  const extSkill = fs.readFileSync(requirePluginFile("skills/external-swarm/SKILL.md"), "utf8");
  const delSkill = fs.readFileSync(requirePluginFile("skills/delegate-claude-codex/SKILL.md"), "utf8");

  for (const [name, content] of [["external-swarm", extSkill], ["delegate-claude-codex", delSkill]]) {
    assert.ok(content.trim().length > 100, `${name} SKILL.md is unexpectedly short`);
    assert.match(content, /external-swarm/i, `${name} SKILL.md should reference external-swarm`);
    assert.ok(
      content.includes("[External Swarm](sidecar://external-swarm/board/)"),
      `${name} SKILL.md should document the sidecar://external-swarm/board/ pill`,
    );
    for (const p of buildPersonalPathPatterns()) {
      p.re.lastIndex = 0;
      assert.equal(p.re.test(content), false, `${name} SKILL.md matched ${p.name}`);
    }
  }
});

// ===========================================================================
// Area 2: Clean Setup & Initialization (scripts/setup.mjs) (5 tests)
// ===========================================================================

test("T1-A2-01: setup.mjs --dry-run makes zero filesystem mutations", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a2-01-");
  t.after(() => sandbox.cleanup());

  const res = await runNodeScript("scripts/setup.mjs", ["--dry-run", "--yes"], {
    env: sandbox.env,
    cwd: PLUGIN_ROOT,
  });
  assert.equal(res.exitCode, 0, `setup.mjs --dry-run failed: ${res.stderr}\n${res.stdout}`);
  assert.ok(res.stdout.trim().length > 0, "Expected dry-run summary output on stdout");

  assert.equal(fs.existsSync(path.join(sandbox.home, ".gemini", "config", "config.json")), false, "config.json should not be created on --dry-run");
  assert.equal(fs.existsSync(path.join(sandbox.home, ".claude.json")), false, ".claude.json should not be created on --dry-run");
  assert.equal(fs.existsSync(path.join(sandbox.codexHome, "config.toml")), false, "config.toml should not be created on --dry-run");
});

test("T1-A2-02: setup.mjs --yes creates valid Antigravity, Claude, Codex, and skill registrations", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a2-02-");
  t.after(() => sandbox.cleanup());

  const res = await runNodeScript("scripts/setup.mjs", ["--yes"], {
    env: sandbox.env,
    cwd: PLUGIN_ROOT,
  });
  assert.equal(res.exitCode, 0, `setup.mjs --yes failed: ${res.stderr}\n${res.stdout}`);

  const agyPath = path.join(sandbox.home, ".gemini", "config", "config.json");
  assert.ok(fs.existsSync(agyPath), "Expected ~/.gemini/config/config.json to be created");
  const agyCfg = JSON.parse(fs.readFileSync(agyPath, "utf8"));
  assert.ok(agyCfg.plugins?.["external-swarm"], "Missing external-swarm in config.json plugins");
  assert.ok(agyCfg.sidecars?.["external-swarm/board"], "Missing external-swarm/board in config.json sidecars");

  const claudePath = path.join(sandbox.home, ".claude.json");
  assert.ok(fs.existsSync(claudePath), "Expected ~/.claude.json to be created");
  const claudeCfg = JSON.parse(fs.readFileSync(claudePath, "utf8"));
  assert.ok(claudeCfg.mcpServers?.external_swarm, "Missing mcpServers.external_swarm in .claude.json");

  const codexPath = path.join(sandbox.codexHome, "config.toml");
  assert.ok(fs.existsSync(codexPath), "Expected ~/.codex/config.toml to be created");
  const codexToml = fs.readFileSync(codexPath, "utf8");
  assert.match(codexToml, /\[mcp_servers\.external_swarm\]/, "Missing [mcp_servers.external_swarm] in config.toml");

  const installedSkill = path.join(sandbox.home, ".gemini", "config", "skills", "external-swarm", "SKILL.md");
  assert.ok(fs.existsSync(installedSkill), "Expected external-swarm skill registered in ~/.gemini/config/skills/");
});

test("T1-A2-03: setup.mjs --verify passes after clean install", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a2-03-");
  t.after(() => sandbox.cleanup());

  const installRes = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(installRes.exitCode, 0, `setup.mjs --yes failed: ${installRes.stderr}`);

  const verifyRes = await runNodeScript("scripts/setup.mjs", ["--verify"], { env: sandbox.env });
  assert.equal(verifyRes.exitCode, 0, `setup.mjs --verify failed: ${verifyRes.stderr}\n${verifyRes.stdout}`);
});

test("T1-A2-04: setup.mjs is idempotent and preserves pre-existing user configs", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a2-04-");
  t.after(() => sandbox.cleanup());

  sandbox.seedHostConfigs({
    agyConfigJson: {
      plugins: { swarm: { enabled: true } },
      sidecars: { "swarm/swarm_board": { projectId: "swarm" } },
    },
    claudeJson: {
      numStartups: 5,
      mcpServers: {
        "project-graph": { command: "npx", args: ["project-graph"] },
      },
    },
    codexToml: 'model_provider = "custom"\nmodel = "gpt-5"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:8317/v1"\n',
  });

  const r1 = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(r1.exitCode, 0, `1st setup failed: ${r1.stderr}`);
  const r2 = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(r2.exitCode, 0, `2nd setup failed: ${r2.stderr}`);

  const agyCfg = JSON.parse(fs.readFileSync(path.join(sandbox.home, ".gemini", "config", "config.json"), "utf8"));
  assert.equal(agyCfg.plugins?.swarm?.enabled, true, "Existing swarm plugin config must be preserved");
  assert.ok(agyCfg.sidecars?.["swarm/swarm_board"], "Existing swarm sidecar must be preserved");
  assert.ok(agyCfg.plugins?.["external-swarm"]);

  const claudeCfg = JSON.parse(fs.readFileSync(path.join(sandbox.home, ".claude.json"), "utf8"));
  assert.equal(claudeCfg.numStartups, 5);
  assert.ok(claudeCfg.mcpServers?.["project-graph"], "Existing project-graph MCP must be preserved");
  assert.ok(claudeCfg.mcpServers?.external_swarm);

  const codexToml = fs.readFileSync(path.join(sandbox.codexHome, "config.toml"), "utf8");
  assert.match(codexToml, /model_provider\s*=\s*"custom"/);
  const sectionMatches = codexToml.match(/\[mcp_servers\.external_swarm\]/g) || [];
  assert.equal(sectionMatches.length, 1, "Idempotent setup must not duplicate [mcp_servers.external_swarm]");
});

test("T1-A2-05: setup.mjs --uninstall removes only external-swarm entries", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a2-05-");
  t.after(() => sandbox.cleanup());

  sandbox.seedHostConfigs({
    agyConfigJson: { plugins: { swarm: { enabled: true } } },
    claudeJson: { mcpServers: { "project-graph": { command: "npx", args: ["pg"] } } },
    codexToml: 'model_provider = "custom"\n',
  });

  const installRes = await runNodeScript("scripts/setup.mjs", ["--yes"], { env: sandbox.env });
  assert.equal(installRes.exitCode, 0, `install failed: ${installRes.stderr}`);

  const uninstRes = await runNodeScript("scripts/setup.mjs", ["--uninstall", "--yes"], { env: sandbox.env });
  assert.equal(uninstRes.exitCode, 0, `uninstall failed: ${uninstRes.stderr}`);

  const agyCfg = JSON.parse(fs.readFileSync(path.join(sandbox.home, ".gemini", "config", "config.json"), "utf8"));
  assert.equal(agyCfg.plugins?.["external-swarm"], undefined);
  assert.equal(agyCfg.sidecars?.["external-swarm/board"], undefined);
  assert.equal(agyCfg.plugins?.swarm?.enabled, true);

  const claudeCfg = JSON.parse(fs.readFileSync(path.join(sandbox.home, ".claude.json"), "utf8"));
  assert.equal(claudeCfg.mcpServers?.external_swarm, undefined);
  assert.ok(claudeCfg.mcpServers?.["project-graph"]);

  const codexToml = fs.readFileSync(path.join(sandbox.codexHome, "config.toml"), "utf8");
  assert.equal(/\[mcp_servers\.external_swarm\]/.test(codexToml), false);
  assert.match(codexToml, /model_provider\s*=\s*"custom"/);

  const verifyAfter = await runNodeScript("scripts/setup.mjs", ["--verify"], { env: sandbox.env });
  assert.notEqual(verifyAfter.exitCode, 0, "--verify should fail after --uninstall");
});

// ===========================================================================
// Area 3: Cross-Platform Path & CLI Discovery (5 tests)
// ===========================================================================

test("T1-A3-01: AGY_SWARM_CONSOLE_DIR override honored by sidecar API and store", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a3-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const customDir = path.join(sandbox.root, "custom-console");

  const sidecar = await startSidecar({ swarmDir: customDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const runsRes = await sidecar.fetchJson("/api/runs");
  assert.equal(runsRes.status, 200);
  assert.equal(path.resolve(runsRes.json.runsDir), path.resolve(path.join(customDir, "runs")));
  assert.ok(fs.existsSync(path.join(customDir, "runs")), "runs directory should be created automatically");

  const capRes = await sidecar.fetchJson("/api/capabilities");
  assert.equal(capRes.status, 200, `GET /api/capabilities failed (${capRes.status})`);
  assert.equal(path.resolve(capRes.json.runsDir), path.resolve(path.join(customDir, "runs")));
});

test("T1-A3-02: CLAUDE_BIN and CODEX_BIN overrides honored by /api/capabilities", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a3-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const claudeBin = createCliStub(sandbox.binDir, "custom-claude", { agent: "claude" });
  const codexBin = createCliStub(sandbox.binDir, "custom-codex", { agent: "codex" });

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: claudeBin, CODEX_BIN: codexBin },
  });
  onCleanup(() => sidecar.stop());

  const capRes = await sidecar.fetchJson("/api/capabilities");
  assert.equal(capRes.status, 200, `GET /api/capabilities failed (${capRes.status})`);
  assert.equal(capRes.json.claude?.available, true);
  assert.equal(path.resolve(capRes.json.claude?.bin), path.resolve(claudeBin));
  assert.equal(capRes.json.codex?.available, true);
  assert.equal(path.resolve(capRes.json.codex?.bin), path.resolve(codexBin));
});

test("T1-A3-03: PATH binary discovery without CLAUDE_BIN or CODEX_BIN overrides", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a3-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const claudeStub = createCliStub(sandbox.binDir, "claude", { agent: "claude" });
  const codexStub = createCliStub(sandbox.binDir, "codex", { agent: "codex" });

  const envWithPath = {
    ...sandbox.env,
    PATH: `${sandbox.binDir}${path.delimiter}${sandbox.env.PATH || ""}`,
  };
  delete envWithPath.CLAUDE_BIN;
  delete envWithPath.CODEX_BIN;

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: envWithPath });
  onCleanup(() => sidecar.stop());

  const capRes = await sidecar.fetchJson("/api/capabilities");
  assert.equal(capRes.status, 200, `GET /api/capabilities failed (${capRes.status})`);
  assert.equal(capRes.json.claude?.available, true);
  assert.equal(path.resolve(capRes.json.claude?.bin), path.resolve(claudeStub));
  assert.equal(capRes.json.codex?.available, true);
  assert.equal(path.resolve(capRes.json.codex?.bin), path.resolve(codexStub));
});

test("T1-A3-04: Default OS store base honors isolated LOCALAPPDATA / XDG_STATE_HOME when AGY_SWARM_CONSOLE_DIR is unset", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a3-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const mainPath = requirePluginFile("sidecars/board/main.mjs");
  const { spawn } = await import("node:child_process");
  const { killPidTree } = await import("./helpers/cli.mjs");

  const childEnv = { ...sandbox.env };
  delete childEnv.AGY_SWARM_CONSOLE_DIR;
  childEnv.ANTIGRAVITY_SIDECAR_WEB_PORT = "0";
  childEnv.EXTERNAL_SWARM_PORT = "0";
  childEnv.PORT = "0";

  async function spawnDefaultStoreSidecar() {
    const child = spawn(process.execPath, [mainPath], {
      cwd: path.dirname(mainPath),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let exited = false;
    let out = "";
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (child.pid) killPidTree(child.pid);
        reject(new Error(`Timeout waiting for sidecar. out=${out}`));
      }, 8000);
      timer.unref();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => {
        out += c;
        const m = out.match(/\[sidecar\]\s+listening on\s+127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on("close", (code) => {
        exited = true;
        clearTimeout(timer);
        reject(new Error(`Exited ${code}`));
      });
    });
    child.on("close", () => {
      exited = true;
    });
    async function stopChild() {
      if (exited || !child.pid) return;
      const closed = new Promise((resolve) => {
        if (exited) {
          resolve();
          return;
        }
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
    return { port, stopChild };
  }

  let instance = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = await spawnDefaultStoreSidecar();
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
  assert.ok(instance, "Failed to bind safe ephemeral sidecar port in T1-A3-04");
  onCleanup(() => instance.stopChild());

  const res = await fetch(`http://127.0.0.1:${instance.port}/api/runs`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const expectedBase = process.platform === "win32"
    ? path.join(sandbox.localAppData, "agy-external-swarm", "runs")
    : process.platform === "darwin"
      ? path.join(sandbox.home, "Library", "Application Support", "agy-external-swarm", "runs")
      : path.join(sandbox.xdgState, "agy-external-swarm", "runs");
  assert.equal(path.resolve(body.runsDir), path.resolve(expectedBase));
});

test("T1-A3-05: GET /api/capabilities returns full contract schema", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a3-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const res = await sidecar.fetchJson("/api/capabilities");
  assert.equal(res.status, 200, `GET /api/capabilities returned ${res.status}`);
  assert.equal(typeof res.json.platform, "string");
  assert.equal(typeof res.json.runsDir, "string");
  assert.equal(typeof res.json.version, "string");
  assert.equal(typeof res.json.claude?.available, "boolean");
  assert.equal(typeof res.json.codex?.available, "boolean");
});

// ===========================================================================
// Area 4: Antigravity -> claude CLI Delegation (scripts/delegate.mjs) (5 tests)
// ===========================================================================

test("T1-A4-01: Real claude readonly smoke delegation emits structured --json", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a4-01-");
  t.after(() => realEnv.cleanup());

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--title", "E2E Claude Smoke", "--timeout", "120", "--json", "--", "Reply with exactly: CLAUDE_E2E_OK"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `claude delegation failed (${res.exitCode}): ${res.stderr}\n${res.stdout}`);
  const payload = parseJsonStdout(res, "T1-A4-01");
  assert.equal(payload.ok, true);
  assert.equal(payload.agent, "claude");
  assert.ok(payload.runId, "Missing runId");
  assert.ok(payload.sessionId, "Missing sessionId");
  assert.match(payload.text, /CLAUDE_E2E_OK/);
});

test("T1-A4-02: Real claude run persists meta.json and events.jsonl on disk", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a4-02-");
  t.after(() => realEnv.cleanup());

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--title", "E2E Claude Persist", "--timeout", "120", "--json", "--", "Reply with exactly: CLAUDE_PERSIST_OK"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `claude delegation failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T1-A4-02");

  const stored = readRunFromStore(realEnv.swarmDir, payload.runId);
  assert.ok(stored && stored.meta, `Missing meta.json for ${payload.runId}`);
  assert.equal(stored.meta.status, "done");
  assert.equal(stored.meta.title, "E2E Claude Persist");
  assert.equal(stored.meta.depth, 0);
  assert.equal(stored.meta.rootRunId, payload.runId);
  assert.equal(stored.meta.parentRunId, null);
  assert.ok(stored.events.some((e) => e.kind === "final"), "events.jsonl should contain a final event");
});

test("T1-A4-03: Real claude --resume multi-turn follow-up recalls session context", { timeout: 180000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a4-03-");
  t.after(() => realEnv.cleanup());

  const first = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--timeout", "120", "--json", "--", "Remember this exact token for later: ALPHA_7391. Reply with OK."],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 130000 },
  );
  assert.equal(first.exitCode, 0, `Initial claude call failed: ${first.stderr}`);
  const firstJson = parseJsonStdout(first, "T1-A4-03 step 1");
  assert.ok(firstJson.sessionId, "Expected sessionId from initial claude call");

  const second = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--resume", firstJson.sessionId, "--mode", "readonly", "--timeout", "120", "--json", "--", "What exact token did I ask you to remember? Reply with just the token."],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 130000 },
  );
  assert.equal(second.exitCode, 0, `claude --resume failed: ${second.stderr}`);
  const secondJson = parseJsonStdout(second, "T1-A4-03 step 2");
  assert.equal(secondJson.ok, true);
  assert.match(secondJson.text, /ALPHA_7391/);
  assert.notEqual(secondJson.runId, firstJson.runId);
});

test("T1-A4-04: Real claude --mode write performs scoped file edit", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a4-04-");
  t.after(() => realEnv.cleanup());
  initTempGitRepo(realEnv.cwd);

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "write", "--timeout", "120", "--json", "--", "Create a file named hello_claude.txt in the current working directory containing exactly HELLO_CLAUDE"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `claude --mode write failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T1-A4-04");
  assert.equal(payload.ok, true);
  const targetFile = path.join(realEnv.cwd, "hello_claude.txt");
  assert.ok(fs.existsSync(targetFile), "Expected hello_claude.txt to be created");
  assert.match(fs.readFileSync(targetFile, "utf8"), /HELLO_CLAUDE/);
});

test("T1-A4-05: CLI management flags --list, --status, and --kill", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a4-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const fastStub = createCliStub(sandbox.binDir, "claude-fast", { agent: "claude", responseText: "LIST_OK" });
  const envFast = { ...sandbox.env, CLAUDE_BIN: fastStub };

  const runRes = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--title", "Managed Stub Run", "--json", "--", "hi"],
    { env: envFast, cwd: sandbox.cwd },
  );
  assert.equal(runRes.exitCode, 0, `Stub delegation failed: ${runRes.stderr}`);
  const runJson = parseJsonStdout(runRes, "T1-A4-05");

  const listRes = await runNodeScript("scripts/delegate.mjs", ["--list"], { env: envFast });
  assert.equal(listRes.exitCode, 0, `--list failed: ${listRes.stderr}`);
  assert.ok(listRes.stdout.includes(runJson.runId), "--list output must include runId");

  const statusRes = await runNodeScript("scripts/delegate.mjs", ["--status", runJson.runId], { env: envFast });
  assert.equal(statusRes.exitCode, 0, `--status failed: ${statusRes.stderr}`);
  assert.ok(statusRes.stdout.includes(runJson.runId) && /done/i.test(statusRes.stdout), "--status must display run status");

  const slowStub = createCliStub(sandbox.binDir, "claude-slow", { agent: "claude", sleepMs: 30000 });
  const envSlow = { ...sandbox.env, CLAUDE_BIN: slowStub };
  const bg = (await import("./helpers/cli.mjs")).spawnNodeBackground(
    "scripts/delegate.mjs",
    ["claude", "--cwd", sandbox.cwd, "--title", "Kill Target", "--", "sleep"],
    { env: envSlow, cwd: sandbox.cwd },
  );
  onCleanup(async () => {
    bg.kill();
    await new Promise((r) => setTimeout(r, 80));
  });

  const activeRun = await waitForCondition(() => {
    const runs = readRunsFromStore(sandbox.swarmDir);
    return runs.find((r) => r.meta?.title === "Kill Target" && r.meta?.status === "running" && r.meta?.pid);
  }, { timeoutMs: 8000, label: "Kill Target run to enter running state" });

  const killRes = await runNodeScript("scripts/delegate.mjs", ["--kill", activeRun.runId], { env: envSlow });
  assert.equal(killRes.exitCode, 0, `--kill failed: ${killRes.stderr}`);

  const after = readRunFromStore(sandbox.swarmDir, activeRun.runId);
  assert.equal(after?.meta?.status, "killed");
  await waitForCondition(() => !isPidAlive(activeRun.meta.pid), { timeoutMs: 5000, label: "stub pid exit" });
});

// ===========================================================================
// Area 5: Antigravity -> codex CLI Delegation (scripts/delegate.mjs) (5 tests)
// ===========================================================================

test("T1-A5-01: Real codex readonly smoke delegation emits structured --json", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a5-01-");
  t.after(() => realEnv.cleanup());

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "readonly", "--effort", "low", "--title", "E2E Codex Smoke", "--timeout", "120", "--json", "--", "Reply with exactly: CODEX_E2E_OK"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `codex delegation failed (${res.exitCode}): ${res.stderr}\n${res.stdout}`);
  const payload = parseJsonStdout(res, "T1-A5-01");
  assert.equal(payload.ok, true);
  assert.equal(payload.agent, "codex");
  assert.ok(payload.runId, "Missing runId");
  assert.ok(payload.sessionId, "Missing sessionId");
  assert.match(payload.text, /CODEX_E2E_OK/);
});

test("T1-A5-02: Real codex --mode review on temp git repo with uncommitted change", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a5-02-");
  t.after(() => realEnv.cleanup());
  initTempGitRepo(realEnv.cwd);
  fs.writeFileSync(path.join(realEnv.cwd, "sample.js"), "export function add(a, b) {\n  return a - b; // bug\n}\n", "utf8");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "review", "--effort", "low", "--timeout", "120", "--json"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `codex --mode review failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T1-A5-02");
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, "review");
  assert.ok(payload.text.trim().length > 0, "Expected non-empty review text");
  const stored = readRunFromStore(realEnv.swarmDir, payload.runId);
  assert.equal(stored?.meta?.status, "done");
});

test("T1-A5-03: Real codex --resume multi-turn follow-up recalls previous reply", { timeout: 180000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a5-03-");
  t.after(() => realEnv.cleanup());

  const first = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "readonly", "--effort", "low", "--timeout", "120", "--json", "--", "Remember this exact token: BETA_9428. Reply with BETA_9428."],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 130000 },
  );
  assert.equal(first.exitCode, 0, `Initial codex call failed: ${first.stderr}`);
  const firstJson = parseJsonStdout(first, "T1-A5-03 step 1");
  assert.ok(firstJson.sessionId, "Expected sessionId from initial codex call");

  const second = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--resume", firstJson.sessionId, "--mode", "readonly", "--effort", "low", "--timeout", "120", "--json", "--", "Repeat the exact token from your previous reply."],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 130000 },
  );
  assert.equal(second.exitCode, 0, `codex --resume failed: ${second.stderr}`);
  const secondJson = parseJsonStdout(second, "T1-A5-03 step 2");
  assert.equal(secondJson.ok, true);
  assert.match(secondJson.text, /BETA_9428/);
});

test("T1-A5-04: Real codex --mode write performs scoped file edit", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a5-04-");
  t.after(() => realEnv.cleanup());
  initTempGitRepo(realEnv.cwd);

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "write", "--effort", "low", "--timeout", "120", "--json", "--", "Write exactly CODEX_WROTE_IT to hello_codex.txt"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `codex --mode write failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T1-A5-04");
  assert.equal(payload.ok, true);
  const targetFile = path.join(realEnv.cwd, "hello_codex.txt");
  assert.ok(fs.existsSync(targetFile), "Expected hello_codex.txt to be created");
  assert.match(fs.readFileSync(targetFile, "utf8"), /CODEX_WROTE_IT/);
});

test("T1-A5-05: Real codex event stream and usage metrics persisted on disk", { timeout: 150000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a5-05-");
  t.after(() => realEnv.cleanup());

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "readonly", "--effort", "low", "--timeout", "120", "--json", "--", "Reply with exactly: USAGE_OK"],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 140000 },
  );
  assert.equal(res.exitCode, 0, `codex delegation failed: ${res.stderr}`);
  const payload = parseJsonStdout(res, "T1-A5-05");
  const stored = readRunFromStore(realEnv.swarmDir, payload.runId);
  assert.ok(stored?.meta, "Missing meta.json");
  assert.ok(stored.events.some((e) => e.kind === "system"), "Missing system event");
  assert.ok(stored.events.some((e) => e.kind === "text"), "Missing text event");
  assert.ok(stored.events.some((e) => e.kind === "final"), "Missing final event");
  assert.equal(typeof stored.meta.usage?.inputTokens, "number");
  assert.equal(typeof stored.meta.usage?.outputTokens, "number");
});

// ===========================================================================
// Area 6: Sidecar HTTP & SSE API (sidecars/board/main.mjs) (5 tests)
// ===========================================================================

test("T1-A6-01: Sidecar boot, static assets, /preload.js, and conversation metadata endpoint", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a6-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  for (const assetPath of ["/", "/styles.css", "/app.js", "/preload.js"]) {
    const res = await sidecar.fetch(assetPath, { useToken: false });
    assert.equal(res.status, 200, `GET ${assetPath} returned ${res.status}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `Expected no-store on ${assetPath}`);
    const text = await res.text();
    assert.ok(text.length > 0, `Empty body on ${assetPath}`);
  }

  const metaRes = await sidecar.fetchJson("/_sidecar/get-conversation-metadata", {
    method: "POST",
    body: JSON.stringify({ conversationId: "test-conv" }),
  });
  assert.equal(metaRes.status, 200);
  assert.deepEqual(metaRes.json, {});
});

test("T1-A6-02: Tree-aware GET /api/runs and GET /api/runs/:runId", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a6-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const parentId = "run-parent-001";
  const childId = "run-child-002";
  seedRunFixture(sandbox.swarmDir, {
    runId: parentId,
    agent: "claude",
    title: "Parent Run",
    rootRunId: parentId,
    parentRunId: null,
    depth: 0,
    childRunIds: [childId],
  }, [{ kind: "system", label: "INIT", text: "Started parent" }]);

  seedRunFixture(sandbox.swarmDir, {
    runId: childId,
    agent: "codex",
    title: "Child Run",
    rootRunId: parentId,
    parentRunId: parentId,
    caller: "claude",
    callerRunId: parentId,
    depth: 1,
    childRunIds: [],
  }, [{ kind: "text", label: "MSG", text: "Child output" }]);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const listRes = await sidecar.fetchJson("/api/runs");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.runs.length, 2);
  assert.ok(Array.isArray(listRes.json.tree), "GET /api/runs must include tree array");
  assert.ok(Array.isArray(listRes.json.roots), "GET /api/runs must include roots array");

  const childDetail = await sidecar.fetchJson(`/api/runs/${childId}`);
  assert.equal(childDetail.status, 200);
  assert.equal(childDetail.json.run.runId, childId);
  assert.equal(childDetail.json.parent?.runId, parentId, "Child detail must include parent reference");

  const parentDetail = await sidecar.fetchJson(`/api/runs/${parentId}`);
  assert.equal(parentDetail.status, 200);
  assert.ok(Array.isArray(parentDetail.json.children) && parentDetail.json.children.some((c) => c.runId === childId));
  assert.ok(parentDetail.json.treeNode, "Detail response must include treeNode");
});

test("T1-A6-03: Live SSE /api/events emits initial snapshot and live updates", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a6-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  seedRunFixture(sandbox.swarmDir, {
    runId: "run-sse-seed-01",
    agent: "claude",
    status: "done",
    title: "SSE Seed",
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const sse = await sidecar.openSse("/api/events");
  onCleanup(() => sse.close());

  const initial = await sse.nextEvent(4000);
  assert.equal(initial.event, "runs");
  assert.equal(initial.data.runs.length, 1);

  const clearRes = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}" });
  assert.equal(clearRes.status, 200);

  const updated = await sse.waitForEvent(
    (ev) => ev.event === "runs" && Array.isArray(ev.data?.runs) && ev.data.runs.length === 0,
    4000,
  );
  assert.equal(updated.data.runs.length, 0);
});

test("T1-A6-04: POST /api/runs/spawn and POST /api/runs/:id/followup with stub CLI", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a6-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const claudeStub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-api-spawn-1",
    responseText: "API_SPAWN_OK",
  });

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: claudeStub },
  });
  onCleanup(() => sidecar.stop());

  const spawnRes = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "hi", cwd: sandbox.cwd, title: "API Spawn" }),
  });
  assert.ok([201, 202].includes(spawnRes.status), `POST /api/runs/spawn returned ${spawnRes.status}: ${spawnRes.text}`);
  assert.equal(spawnRes.json?.ok, true);
  const spawnedId = spawnRes.json?.run?.runId;
  assert.ok(spawnedId, "Expected spawned runId");

  await waitForCondition(async () => {
    const r = await sidecar.fetchJson(`/api/runs/${spawnedId}`);
    return r.status === 200 && r.json?.run?.status === "done";
  }, { timeoutMs: 10000, label: "spawned run to complete" });

  const followRes = await sidecar.fetchJson(`/api/runs/${spawnedId}/followup`, {
    method: "POST",
    body: JSON.stringify({ prompt: "next step" }),
  });
  assert.ok([201, 202].includes(followRes.status), `POST /api/runs/:id/followup returned ${followRes.status}: ${followRes.text}`);
  assert.equal(followRes.json?.ok, true);
  const followId = followRes.json?.run?.runId;
  assert.ok(followId && followId !== spawnedId);
  assert.equal(followRes.json?.run?.parentRunId, spawnedId);
  assert.equal(followRes.json?.run?.rootRunId, spawnedId);
  assert.equal(followRes.json?.run?.depth, 1);

  await waitForCondition(async () => {
    const r = await sidecar.fetchJson(`/api/runs/${followId}`);
    return r.status === 200 && r.json?.run?.status === "done";
  }, { timeoutMs: 10000, label: "follow-up run to complete" });
});

test("T1-A6-05: POST /api/runs/:id/kill and POST /api/runs/clear", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a6-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const slowStub = createCliStub(sandbox.binDir, "claude", { agent: "claude", sleepMs: 30000 });

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: slowStub },
  });
  onCleanup(() => sidecar.stop());

  const spawnRes = await sidecar.fetchJson("/api/runs/spawn", {
    method: "POST",
    body: JSON.stringify({ agent: "claude", prompt: "sleep", cwd: sandbox.cwd, title: "Slow Spawn" }),
  });
  assert.ok([201, 202].includes(spawnRes.status), `POST /api/runs/spawn returned ${spawnRes.status}`);
  const runId = spawnRes.json?.run?.runId;
  assert.ok(runId);

  await waitForCondition(async () => {
    const r = await sidecar.fetchJson(`/api/runs/${runId}`);
    return r.json?.run?.status === "running" && r.json?.run?.pid;
  }, { timeoutMs: 8000, label: "slow run pid" });

  const killRes = await sidecar.fetchJson(`/api/runs/${runId}/kill`, {
    method: "POST",
    body: JSON.stringify({ cascade: true }),
  });
  assert.equal(killRes.status, 200);
  assert.equal(killRes.json?.ok, true);

  const detail = await sidecar.fetchJson(`/api/runs/${runId}`);
  assert.equal(detail.json?.run?.status, "killed");

  const clearRes = await sidecar.fetchJson("/api/runs/clear", { method: "POST", body: "{}" });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json?.ok, true);
  assert.ok(clearRes.json.removed >= 1);
});

// ===========================================================================
// Area 7: Sidecar UI Rendering & Interactive Controls (Headless Chrome CDP) (5 tests)
// ===========================================================================

test("T1-A7-01: Headless Chrome clean initial load, empty state, and theme luminance sync", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a7-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector("#view-board");
  await cdp.waitForSelector("#empty-state");

  await cdp.postMessage({
    type: "theme-change",
    payload: { cssVariables: { "--background": "#121212" } },
  });
  await cdp.waitForFunction(() => document.documentElement.dataset.theme === "dark", 4000);

  cdp.assertNoRuntimeErrors();
});

test("T1-A7-02: Multi-tab switching (Overview, Tree, Graph, Raw) on 3-level seeded tree", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a7-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const r0 = "run-root-0";
  const r1 = "run-child-1";
  const r2 = "run-grand-2";
  seedRunFixture(sandbox.swarmDir, {
    runId: r0,
    agent: "claude",
    caller: "antigravity",
    title: "Root Claude",
    rootRunId: r0,
    parentRunId: null,
    depth: 0,
    childRunIds: [r1],
  });
  seedRunFixture(sandbox.swarmDir, {
    runId: r1,
    agent: "codex",
    caller: "claude",
    title: "Child Codex",
    rootRunId: r0,
    parentRunId: r0,
    depth: 1,
    childRunIds: [r2],
  });
  seedRunFixture(sandbox.swarmDir, {
    runId: r2,
    agent: "claude",
    caller: "codex",
    title: "Grandchild Claude",
    rootRunId: r0,
    parentRunId: r1,
    depth: 2,
    childRunIds: [],
  });

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForFunction(() => document.body.textContent.includes("Root Claude"), 5000);

  await cdp.clickByText('[role="tab"], button', /^Overview$/i);
  await cdp.clickByText('[role="tab"], button', /^Tree$/i);
  await cdp.waitForFunction(`(() => {
    const isVis = (el) => Boolean(el && (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0));
    const treeTab = [...document.querySelectorAll('[role="tab"], button')].find((el) => /^Tree$/i.test((el.textContent || "").trim()));
    const tabActive = Boolean(treeTab && (treeTab.getAttribute("aria-selected") === "true" || treeTab.classList.contains("active")));
    if (!tabActive) return false;
    const treePanel = [...document.querySelectorAll('#view-tree, #tree-view, [data-testid*="tree" i], [data-tab-panel="tree"], .tree-view, .tree-container, .tree-list, .tree-root, [role="tabpanel"]')]
      .find((el) => isVis(el) && !el.matches('button, [role="tab"], a') && !el.closest('[role="tablist"]'));
    if (treePanel) return (treePanel.textContent || "").includes("Grandchild Claude");
    const runsList = document.querySelector("#runs-list");
    const overviewHidden = !runsList || !isVis(runsList);
    return overviewHidden && (document.querySelector("main")?.textContent || "").includes("Grandchild Claude");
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
  const svgNodes = await cdp.evaluate(`(() => {
    const graphSvg = ${findGraphSvgJs};
    return graphSvg ? graphSvg.querySelectorAll('circle, rect, g.graph-node, [data-node-id], [data-run-id]').length : 0;
  })()`);
  assert.ok(svgNodes >= 3, `Expected >= 3 graph nodes in SVG, got ${svgNodes}`);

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
    const txt = rawEl.value !== undefined ? rawEl.value : (ta ? ta.value : (rawEl.textContent || ""));
    return txt.includes(${JSON.stringify(r2)});
  })()`, 4000);

  cdp.assertNoRuntimeErrors();
});

test("T1-A7-03: Detail view inspection, event filters, and parent/child navigation", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a7-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const pId = "run-det-parent";
  const cId = "run-det-child";
  seedRunFixture(sandbox.swarmDir, {
    runId: pId,
    agent: "claude",
    title: "Detail Parent",
    rootRunId: pId,
    parentRunId: null,
    depth: 0,
    childRunIds: [cId],
  }, [{ kind: "text", label: "MSG", text: "Parent summary" }]);

  seedRunFixture(sandbox.swarmDir, {
    runId: cId,
    agent: "codex",
    title: "Detail Child",
    rootRunId: pId,
    parentRunId: pId,
    caller: "claude",
    depth: 1,
    childRunIds: [],
  }, [
    { kind: "think", label: "THINK", text: "Reasoning trace alpha" },
    { kind: "tool", label: "TOOL", text: "Read sample.js" },
    { kind: "text", label: "MSG", text: "Final message beta" },
    { kind: "warn", label: "WARN", text: "Minor warning gamma" },
  ]);

  const sidecar = await startSidecar({ swarmDir: sandbox.swarmDir, baseEnv: sandbox.env });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector(`[data-run-id="${cId}"]`);
  await cdp.click(`[data-run-id="${cId}"]`);
  await cdp.waitForSelector("#view-detail");
  await cdp.waitForFunction(() => document.querySelector("#detail-title")?.textContent?.includes("Detail Child"), 4000);

  await cdp.click('.ev-filter[data-ev-filter="think"]');
  await cdp.waitForFunction(() => {
    const tl = document.querySelector("#timeline")?.textContent || "";
    return tl.includes("Reasoning trace alpha") && !tl.includes("Read sample.js");
  });
  await cdp.click('.ev-filter[data-ev-filter="tool"]');
  await cdp.waitForFunction(() => {
    const tl = document.querySelector("#timeline")?.textContent || "";
    return tl.includes("Read sample.js") && !tl.includes("Reasoning trace alpha");
  });
  await cdp.click('.ev-filter[data-ev-filter="all"]');

  // Navigate to parent via parent link in detail view
  await cdp.clickByText('#view-detail a, #view-detail button, #view-detail [data-run-id]', /Detail Parent|Parent/i);
  await cdp.waitForFunction(() => document.querySelector("#detail-title")?.textContent?.includes("Detail Parent"), 4000);

  cdp.assertNoRuntimeErrors();
});

test("T1-A7-04: In-panel Spawn Subagent modal workflow", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a7-04-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "UI_SPAWNED_OK" });

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: stub },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector("#view-board");
  await cdp.clickByText("button", /Spawn/i);

  const hasPromptInput = await cdp.evaluate(`Boolean(document.querySelector('[data-testid="spawn-prompt"], #spawn-prompt, textarea[name="prompt"]'))`);
  assert.ok(hasPromptInput, "Spawn modal prompt input not found");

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
  await cdp.fill('[data-testid="spawn-title"], #spawn-title, input[name="title"]', "UI Modal Task");
  await cdp.fill('[data-testid="spawn-cwd"], #spawn-cwd, input[name="cwd"]', sandbox.cwd);
  await cdp.fill('[data-testid="spawn-prompt"], #spawn-prompt, textarea[name="prompt"]', "Run modal test");
  await cdp.clickByText('form button[type="submit"], [role="dialog"] button', /Launch|Start|Spawn|Run|Submit/i);

  await cdp.waitForFunction(() => Number(document.querySelector("#count-done")?.textContent || "0") >= 1, 8000);
  await cdp.waitForSelector(".run-card", 4000);
  const cardText = await cdp.text(".run-card");
  assert.ok(cardText?.includes("UI Modal Task"), `Expected .run-card to include "UI Modal Task", got: ${cardText}`);

  const storedRuns = readRunsFromStore(sandbox.swarmDir);
  assert.equal(storedRuns.length, 1, "Expected 1 spawned run persisted in store");
  assert.equal(storedRuns[0].meta?.title, "UI Modal Task");
  assert.equal(storedRuns[0].meta?.status, "done");
  cdp.assertNoRuntimeErrors();
});

test("T1-A7-05: In-panel Send Follow-up and Kill workflows", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a7-05-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-ui-followup-1",
    responseText: "UI_FOLLOWUP_OK",
  });

  seedRunFixture(sandbox.swarmDir, {
    runId: "run-ui-completed-1",
    agent: "claude",
    status: "done",
    sessionId: "sess-ui-followup-1",
    cwd: sandbox.cwd,
    title: "Completed Parent UI",
  });

  const sidecar = await startSidecar({
    swarmDir: sandbox.swarmDir,
    baseEnv: sandbox.env,
    extraEnv: { CLAUDE_BIN: stub },
  });
  onCleanup(() => sidecar.stop());

  const cdp = await launchCdp({ url: sidecar.uiUrl() });
  onCleanup(() => cdp.close());

  await cdp.waitForSelector('[data-run-id="run-ui-completed-1"]');
  await cdp.click('[data-run-id="run-ui-completed-1"]');
  await cdp.waitForSelector("#view-detail");

  const hasFollowup = await cdp.evaluate(`Boolean(document.querySelector('[data-testid="followup-input"], #followup-prompt, #followup-input, textarea[name="followup"]'))`);
  assert.ok(hasFollowup, "Follow-up prompt input not found in Detail view");

  await cdp.fill('[data-testid="followup-input"], #followup-prompt, #followup-input, textarea[name="followup"]', "__STUB_SLEEP_MS__=30000");
  await cdp.clickByText("#view-detail button", /Send|Follow/i);

  // Wait for slow follow-up run to appear and enter running state, then Kill via UI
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
      const parentId = "run-ui-completed-1";
      const childEl = [...document.querySelectorAll('#detail-children [data-run-id], [data-testid*="children" i] [data-run-id], .detail-children [data-run-id], #detail-children a, #detail-children button, #view-detail [data-run-id]')]
        .find((el) => {
          if (el.closest('form, #followup-form') || el.type === "submit") return false;
          const rid = el.getAttribute("data-run-id");
          if (rid && rid === parentId) return false;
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

// ===========================================================================
// Area 8: Bidirectional Mutual Invocation & Stdio MCP Bridge (5 tests)
// ===========================================================================

test("T1-A8-01: MCP initialize and tools/list expose all 10 external_swarm_* tools", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a8-01-");
  const onCleanup = withSandboxCleanup(t, sandbox);

  const mcp = spawnMcpClient({ env: sandbox.env, cwd: sandbox.cwd });
  onCleanup(() => mcp.close());

  const initRes = await mcp.initialize();
  assert.ok(initRes.result?.protocolVersion, "Missing protocolVersion in initialize result");
  assert.ok(initRes.result?.serverInfo?.name, "Missing serverInfo.name");

  const listRes = await mcp.request("tools/list", {});
  const names = (listRes.result?.tools || []).map((tool) => tool.name);
  for (const expected of [
    "external_swarm_spawn",
    "external_swarm_followup",
    "external_swarm_status",
    "external_swarm_list",
    "external_swarm_kill",
    "external_swarm_settings",
    "external_swarm_wait",
    "external_swarm_note",
    "external_swarm_ask",
    "external_swarm_steer",
  ]) {
    assert.ok(names.includes(expected), `Missing MCP tool: ${expected} (got ${names.join(", ")})`);
  }
});

test("T1-A8-02: MCP external_swarm_spawn inherits lineage from environment", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a8-02-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", { agent: "claude", responseText: "MCP_CHILD_OK" });

  const rootId = "run-mcp-root-1";
  const parentId = "run-mcp-parent-1";
  seedRunFixture(sandbox.swarmDir, { runId: rootId, depth: 0, rootRunId: rootId, childRunIds: [parentId] });
  seedRunFixture(sandbox.swarmDir, { runId: parentId, depth: 1, rootRunId: rootId, parentRunId: rootId, childRunIds: [] });

  const mcp = spawnMcpClient({
    env: {
      ...sandbox.env,
      CLAUDE_BIN: stub,
      EXTERNAL_SWARM_PARENT_RUN_ID: parentId,
      EXTERNAL_SWARM_ROOT_RUN_ID: rootId,
      EXTERNAL_SWARM_CALLER: "codex",
      AGY_DELEGATION_DEPTH: "1",
    },
    cwd: sandbox.cwd,
  });
  onCleanup(() => mcp.close());

  await mcp.initialize();
  const callRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "say hi", cwd: sandbox.cwd, wait: true },
  });
  assert.ok(!callRes.error && !callRes.result?.isError, `external_swarm_spawn failed: ${JSON.stringify(callRes)}`);

  const runs = readRunsFromStore(sandbox.swarmDir);
  const child = runs.find((r) => r.runId !== rootId && r.runId !== parentId);
  assert.ok(child?.meta, "Expected child run created on disk");
  assert.equal(child.meta.parentRunId, parentId);
  assert.equal(child.meta.rootRunId, rootId);
  assert.equal(child.meta.depth, 2);

  const refreshedParent = readRunFromStore(sandbox.swarmDir, parentId);
  assert.ok(refreshedParent?.meta?.childRunIds?.includes(child.runId), "Parent childRunIds must include child runId");
});

test("T1-A8-03: MCP external_swarm_status, list, followup, and kill tools", async (t) => {
  const sandbox = createIsolatedConfigEnv("t1-a8-03-");
  const onCleanup = withSandboxCleanup(t, sandbox);
  const stub = createCliStub(sandbox.binDir, "claude", {
    agent: "claude",
    sessionId: "sess-mcp-03",
    responseText: "MCP_TOOL_OK",
  });

  const mcp = spawnMcpClient({
    env: { ...sandbox.env, CLAUDE_BIN: stub },
    cwd: sandbox.cwd,
  });
  onCleanup(() => mcp.close());
  await mcp.initialize();

  const spawnRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "hello", cwd: sandbox.cwd, wait: true },
  });
  assert.ok(!spawnRes.result?.isError, JSON.stringify(spawnRes));

  const runs = readRunsFromStore(sandbox.swarmDir);
  assert.equal(runs.length, 1);
  const runId = runs[0].runId;

  const statusRes = await mcp.request("tools/call", {
    name: "external_swarm_status",
    arguments: { runId, tailEvents: 5 },
  });
  assert.ok(!statusRes.result?.isError);
  assert.ok(JSON.stringify(statusRes.result).includes(runId));

  const listRes = await mcp.request("tools/call", {
    name: "external_swarm_list",
    arguments: { limit: 10, status: "done" },
  });
  assert.ok(!listRes.result?.isError);
  assert.ok(JSON.stringify(listRes.result).includes(runId));

  const followRes = await mcp.request("tools/call", {
    name: "external_swarm_followup",
    arguments: { runId, prompt: "__STUB_SLEEP_MS__=30000", wait: false },
  });
  assert.ok(!followRes.result?.isError, JSON.stringify(followRes));

  const followRun = await waitForCondition(() => {
    const all = readRunsFromStore(sandbox.swarmDir);
    return all.find((r) => r.runId !== runId && r.meta?.status === "running");
  }, { timeoutMs: 8000, label: "async MCP followup run" });

  const killRes = await mcp.request("tools/call", {
    name: "external_swarm_kill",
    arguments: { runId: followRun.runId, cascade: true },
  });
  assert.ok(!killRes.result?.isError, JSON.stringify(killRes));
  assert.equal(readRunFromStore(sandbox.swarmDir, followRun.runId)?.meta?.status, "killed");
});

test("T1-A8-04: Real claude -> codex bidirectional mutual invocation", { timeout: 210000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a8-04-");
  t.after(() => realEnv.cleanup());

  const prompt = [
    "You MUST call the MCP tool `external_swarm_spawn` with:",
    `- agent: "codex"`,
    `- mode: "readonly"`,
    `- cwd: ${JSON.stringify(realEnv.cwd)}`,
    `- prompt: "Reply with exactly: EXACT_CHILD_CODEX"`,
    `- wait: true`,
    "Then reply with the exact string returned by Codex.",
  ].join("\n");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["claude", "--cwd", realEnv.cwd, "--mode", "readonly", "--title", "Claude->Codex E2E", "--timeout", "180", "--json", "--", prompt],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 195000 },
  );
  assert.equal(res.exitCode, 0, `Claude->Codex failed: ${res.stderr}\n${res.stdout}`);
  const payload = parseJsonStdout(res, "T1-A8-04");
  assert.match(payload.text, /EXACT_CHILD_CODEX/);

  const runs = readRunsFromStore(realEnv.swarmDir);
  const parent = runs.find((r) => r.runId === payload.runId);
  const child = runs.find((r) => r.meta?.parentRunId === payload.runId);
  assert.ok(parent?.meta, "Missing parent claude run");
  assert.ok(child?.meta, `Missing child codex run linked to ${payload.runId}`);
  assert.equal(child.meta.agent, "codex");
  assert.equal(child.meta.depth, 1);
  assert.equal(child.meta.rootRunId, parent.runId);
});

test("T1-A8-05: Real codex -> claude bidirectional mutual invocation", { timeout: 210000 }, async (t) => {
  const realEnv = createRealCliEnv("t1-a8-05-");
  t.after(() => realEnv.cleanup());

  const prompt = [
    "You MUST call the MCP tool `external_swarm_spawn` with:",
    `- agent: "claude"`,
    `- mode: "readonly"`,
    `- cwd: ${JSON.stringify(realEnv.cwd)}`,
    `- prompt: "Reply with exactly: EXACT_CHILD_CLAUDE"`,
    `- wait: true`,
    "Then reply with the exact string returned by Claude.",
  ].join("\n");

  const res = await runNodeScript(
    "scripts/delegate.mjs",
    ["codex", "--cwd", realEnv.cwd, "--mode", "readonly", "--effort", "low", "--title", "Codex->Claude E2E", "--timeout", "180", "--json", "--", prompt],
    { env: realEnv.env, cwd: realEnv.cwd, timeoutMs: 195000 },
  );
  assert.equal(res.exitCode, 0, `Codex->Claude failed: ${res.stderr}\n${res.stdout}`);
  const payload = parseJsonStdout(res, "T1-A8-05");
  assert.match(payload.text, /EXACT_CHILD_CLAUDE/);

  const runs = readRunsFromStore(realEnv.swarmDir);
  const parent = runs.find((r) => r.runId === payload.runId);
  const child = runs.find((r) => r.meta?.parentRunId === payload.runId);
  assert.ok(parent?.meta, "Missing parent codex run");
  assert.ok(child?.meta, `Missing child claude run linked to ${payload.runId}`);
  assert.equal(child.meta.agent, "claude");
  assert.equal(child.meta.depth, 1);
  assert.equal(child.meta.rootRunId, parent.runId);
});
