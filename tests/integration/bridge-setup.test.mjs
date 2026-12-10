import assert from "node:assert/strict";
import { isolateHostContextEnv } from "../e2e/helpers/env.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findCodexBin, needsShellForBin } from "../../lib/paths.mjs";
import { buildMcpInjectionArgs, followUpRun, spawnRun } from "../../lib/runner.mjs";
import { getProviderMcpStatus, removeProviderMcp, resolveProviderMcpPaths, resolveProviderMcpTarget, syncProviderMcp } from "../../lib/host-mcp.mjs";
import * as store from "../../lib/store.mjs";
import {
  extractTomlSection,
  getCliInstallPlan,
  parseCodexSectionVerify,
  removeTomlSection,
  runSetup,
} from "../../scripts/setup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const SETUP_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "setup.mjs");
const MCP_SERVER_SCRIPT = path.join(PLUGIN_ROOT, "lib", "mcp-server.mjs");
const COMPAT_WRAPPER_SCRIPT = path.join(
  PLUGIN_ROOT,
  "skills",
  "delegate-claude-codex",
  "scripts",
  "delegate.mjs",
);

function makeTempDir(t, prefix = "ext-swarm-int-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeSandboxEnv(t, prefix = "ext-swarm-sandbox-") {
  const root = makeTempDir(t, prefix);
  const home = path.join(root, "home");
  const localAppData = path.join(root, "localAppData");
  const appData = path.join(root, "appData");
  const xdgConfig = path.join(root, "xdgConfig");
  const xdgState = path.join(root, "xdgState");
  const codexHome = path.join(home, ".codex");
  const swarmRoot = path.join(root, "swarm");
  const workDir = path.join(root, "work");
  const binDir = path.join(root, "bin");
  for (const d of [
    home,
    localAppData,
    appData,
    xdgConfig,
    xdgState,
    codexHome,
    swarmRoot,
    workDir,
    binDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const env = {
    ...isolateHostContextEnv(process.env),
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    CODEX_HOME: codexHome,
    AGY_SWARM_CONSOLE_DIR: swarmRoot,
  };
  delete env.ANTIGRAVITY_CONFIG_DIR;
  delete env.CLAUDE_CONFIG_PATH;
  for (const key of [
    "AGY_BIN", "MINIMAX_BIN", "MCODE_BIN", "MINIMAX_DATA_DIR", "DSH_BIN", "DSH_HOME",
    "DSH_BASE", "KIMI_BIN", "KIMI_CODE_HOME", "EXTERNAL_SWARM_ENABLED_AGENTS", "CLAUDE_CONFIG_DIR",
  ]) delete env[key];
  delete env.EXTERNAL_SWARM_PARENT_RUN_ID;
  delete env.EXTERNAL_SWARM_ROOT_RUN_ID;
  delete env.EXTERNAL_SWARM_CALLER;
  delete env.AGY_DELEGATION_DEPTH;

  return {
    root,
    home,
    localAppData,
    codexHome,
    swarmRoot,
    runsDir: path.join(swarmRoot, "runs"),
    workDir,
    binDir,
    env,
  };
}

function createMockCli(dir, name, jsBody) {
  const jsPath = path.join(dir, `${name}.mjs`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }
  const shPath = path.join(dir, name);
  fs.writeFileSync(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`,
    "utf8",
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function createMcpClient({ command = process.execPath, args = [MCP_SERVER_SCRIPT], env, cwd }) {
  const child = spawn(command, args, {
    cwd: cwd || PLUGIN_ROOT,
    env: env || process.env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let buffer = "";
  let stderr = "";
  let closed = false;
  let exitInfo = null;
  const pending = new Map();
  const notifications = [];
  const rawLines = [];

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    stderr += d;
  });

  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      const trimmed = rawLine.replace(/\r$/, "").trim();
      if (!trimmed) continue;
      rawLines.push(trimmed);
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        for (const [, entry] of pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`Non-JSON line on MCP stdout: ${trimmed} (${err.message})`));
        }
        pending.clear();
        return;
      }
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      } else if (msg.id === null && msg.error && pending.has("__parse__")) {
        const entry = pending.get("__parse__");
        pending.delete("__parse__");
        clearTimeout(entry.timer);
        entry.resolve(msg);
      } else if (msg.method && msg.id === undefined) {
        notifications.push(msg);
      }
    }
  });

  const closePromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      closed = true;
      exitInfo = { code, signal };
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP exited prematurely (code=${code}): ${stderr}`));
      }
      pending.clear();
      resolve(exitInfo);
    });
  });

  function request(method, params = {}, timeoutMs = 10000) {
    assert.ok(!closed, `MCP server closed: ${stderr}`);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}. stderr=${stderr}`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function sendRawLine(line) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete("__parse__");
        reject(new Error("Timeout waiting for parse error"));
      }, 5000);
      timer.unref();
      pending.set("__parse__", { resolve, reject, timer });
      child.stdin.write(`${line}\n`);
    });
  }

  function notify(method, params = {}) {
    if (!closed) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    }
  }

  async function initialize(protocolVersion = "2025-03-26", clientName = "codex-mcp-client") {
    const res = await request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0.0" },
    });
    notify("notifications/initialized", {});
    return res;
  }

  async function closeGracefully() {
    if (!closed) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    }
    return closePromise;
  }

  function forceKill() {
    if (!closed && child.pid) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  return {
    child,
    notifications,
    rawLines,
    get stderr() {
      return stderr;
    },
    initialize,
    request,
    notify,
    sendRawLine,
    closeGracefully,
    forceKill,
  };
}

// ---------------------------------------------------------------------------
// F6: setup.mjs & TOML section handling
// ---------------------------------------------------------------------------

test("F6: setup.mjs --dry-run, --yes, --verify, idempotency, corrupt JSON safety, --uninstall, unknown flag", (t) => {
  const sb = makeSandboxEnv(t, "setup-full-");

  // 1) Unknown flag exits non-zero
  const unknown = spawnSync(process.execPath, [SETUP_SCRIPT, "--no-such-flag"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown option/);

  // 2) --dry-run makes zero filesystem mutations
  const dry = spawnSync(process.execPath, [SETUP_SCRIPT, "--dry-run", "--json"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(fs.existsSync(path.join(sb.home, ".gemini", "config", "config.json")), false);
  assert.equal(fs.existsSync(path.join(sb.home, ".claude.json")), false);
  assert.equal(fs.existsSync(path.join(sb.codexHome, "config.toml")), false);

  // 3) Seed pre-existing user configs including multiline TOML strings
  const agyConfigPath = path.join(sb.home, ".gemini", "config", "config.json");
  fs.mkdirSync(path.dirname(agyConfigPath), { recursive: true });
  fs.writeFileSync(
    agyConfigPath,
    JSON.stringify(
      {
        plugins: { swarm: { enabled: true } },
        sidecars: {
          "external-swarm/board": {
            projectId: "keep-uuid-1234",
            resolvedPermissions: { fs: true },
            schemaVersion: 1,
          },
        },
        userSettings: { theme: "dark" },
      },
      null,
      2,
    ),
    "utf8",
  );

  const claudeConfigPath = path.join(sb.home, ".claude.json");
  fs.writeFileSync(
    claudeConfigPath,
    JSON.stringify(
      {
        numStartups: 9,
        mcpServers: {
          "project-graph": { type: "stdio", command: "node", args: ["pg.mjs"], env: {} },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const codexConfigPath = path.join(sb.codexHome, "config.toml");
  const initialToml = [
    "# Top comment must survive",
    'model_provider = "custom"',
    "",
    "[features]",
    "multi_agent = true",
    'note = """',
    "[mcp_servers.external_swarm]",
    'inside_multiline_string = "must not be stripped"',
    '"""',
    "",
    "[mcp_servers.external_swarm]",
    'command = "old-node"',
    'args = ["old.mjs"]',
    "",
    "[mcp_servers.external_swarm.env]",
    'OLD_KEY = "1"',
    "",
    "[windows]",
    'sandbox = "elevated"',
    "",
  ].join("\n");
  fs.writeFileSync(codexConfigPath, initialToml, "utf8");

  // 4) Install twice to confirm idempotency
  for (let i = 0; i < 2; i += 1) {
    const res = spawnSync(process.execPath, [SETUP_SCRIPT, "--yes", "--json"], {
      env: sb.env,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
  }

  const agyAfter = JSON.parse(fs.readFileSync(agyConfigPath, "utf8"));
  assert.equal(agyAfter.plugins.swarm.enabled, true);
  assert.equal(agyAfter.plugins["external-swarm"].enabled, true);
  assert.equal(agyAfter.sidecars["external-swarm/board"].projectId, "keep-uuid-1234");
  assert.deepEqual(agyAfter.sidecars["external-swarm/board"].resolvedPermissions, { fs: true });
  assert.equal(agyAfter.userSettings.theme, "dark");

  const claudeAfter = JSON.parse(fs.readFileSync(claudeConfigPath, "utf8"));
  assert.equal(claudeAfter.numStartups, 9);
  assert.ok(claudeAfter.mcpServers["project-graph"]);
  assert.deepEqual(claudeAfter.mcpServers.external_swarm.env, {});
  assert.ok(fs.existsSync(claudeAfter.mcpServers.external_swarm.args[0]));

  const tomlAfter = fs.readFileSync(codexConfigPath, "utf8");
  assert.match(tomlAfter, /# Top comment must survive/);
  assert.match(tomlAfter, /inside_multiline_string = "must not be stripped"/);
  assert.match(tomlAfter, /\[windows\]/);
  assert.equal(/OLD_KEY/.test(tomlAfter), false);
  assert.equal(/old-node/.test(tomlAfter), false);
  const extracted = extractTomlSection(tomlAfter, "mcp_servers.external_swarm");
  assert.equal(extracted.found, true);
  assert.equal(/env\s*=/.test(extracted.body), false, "config.toml must not bake static env");

  // 5) --verify passes & hooks.json + hooks/swarm-hook.mjs are packaged
  const installedPluginDir = path.join(sb.home, ".gemini", "config", "plugins", "external-swarm");
  assert.equal(fs.existsSync(path.join(installedPluginDir, "hooks.json")), true);
  assert.equal(fs.existsSync(path.join(installedPluginDir, "hooks", "swarm-hook.mjs")), true);

  const verifyOk = spawnSync(process.execPath, [SETUP_SCRIPT, "--verify", "--json"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.equal(verifyOk.status, 0, verifyOk.stdout);
  assert.equal(JSON.parse(verifyOk.stdout).ok, true);

  // Missing hooks.json causes --verify to fail, repaired by --yes
  const hooksJsonInstalled = path.join(installedPluginDir, "hooks.json");
  fs.unlinkSync(hooksJsonInstalled);
  const verifyMissingHooks = spawnSync(process.execPath, [SETUP_SCRIPT, "--verify", "--json"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.notEqual(verifyMissingHooks.status, 0);
  const verifyMissingJson = JSON.parse(verifyMissingHooks.stdout);
  assert.equal(verifyMissingJson.verification.antigravity.ok, false);
  const repairHooks = spawnSync(process.execPath, [SETUP_SCRIPT, "--yes"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.equal(repairHooks.status, 0, repairHooks.stderr);
  assert.equal(fs.existsSync(hooksJsonInstalled), true);

  // 6) Installed MCP commands from .claude.json and .codex/config.toml both launch working MCP server
  const claudeMcp = claudeAfter.mcpServers.external_swarm;
  const cmdM = extracted.body.match(/command\s*=\s*"((?:\\.|[^"\\])*)"/);
  const argsM = extracted.body.match(/args\s*=\s*(\[[^\]]*\])/);
  assert.ok(cmdM && argsM);
  const codexCmd = JSON.parse(`"${cmdM[1]}"`);
  const codexArgs = JSON.parse(argsM[1]);
  assert.equal(codexCmd, claudeMcp.command);
  assert.deepEqual(codexArgs, claudeMcp.args);

  // 7) Partial registration detected by --verify, repaired by --yes
  const stripped = removeTomlSection(tomlAfter, "mcp_servers.external_swarm");
  fs.writeFileSync(codexConfigPath, stripped.text, "utf8");
  const verifyFail = spawnSync(process.execPath, [SETUP_SCRIPT, "--verify"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.notEqual(verifyFail.status, 0);

  const repair = spawnSync(process.execPath, [SETUP_SCRIPT, "--yes"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.equal(repair.status, 0, repair.stderr);
  const verifyRepaired = spawnSync(process.execPath, [SETUP_SCRIPT, "--verify"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.equal(verifyRepaired.status, 0, verifyRepaired.stdout);

  // 8) Malformed .claude.json fails non-zero without touching file
  const savedClaude = fs.readFileSync(claudeConfigPath, "utf8");
  const corrupt = "{broken json";
  fs.writeFileSync(claudeConfigPath, corrupt, "utf8");
  const corruptRes = spawnSync(process.execPath, [SETUP_SCRIPT, "--yes"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.notEqual(corruptRes.status, 0);
  assert.equal(fs.readFileSync(claudeConfigPath, "utf8"), corrupt);
  fs.writeFileSync(claudeConfigPath, savedClaude, "utf8");

  // 9) --uninstall removes only external-swarm entries and preserves user config
  const uninst = spawnSync(process.execPath, [SETUP_SCRIPT, "--uninstall", "--yes"], {
    env: sb.env,
    encoding: "utf8",
  });
  assert.equal(uninst.status, 0, uninst.stderr);
  const agyUninst = JSON.parse(fs.readFileSync(agyConfigPath, "utf8"));
  assert.equal(agyUninst.plugins["external-swarm"], undefined);
  assert.equal(agyUninst.sidecars["external-swarm/board"], undefined);
  assert.equal(agyUninst.plugins.swarm.enabled, true);
  const claudeUninst = JSON.parse(fs.readFileSync(claudeConfigPath, "utf8"));
  assert.equal(claudeUninst.mcpServers.external_swarm, undefined);
  assert.ok(claudeUninst.mcpServers["project-graph"]);
  const tomlUninst = fs.readFileSync(codexConfigPath, "utf8");
  assert.equal(extractTomlSection(tomlUninst, "mcp_servers.external_swarm").found, false);
  assert.match(tomlUninst, /inside_multiline_string = "must not be stripped"/);
  assert.equal(
    fs.existsSync(path.join(sb.home, ".gemini", "config", "plugins", "external-swarm")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(sb.home, ".gemini", "config", "skills", "external-swarm")),
    false,
  );
});

test("F6 regression: --link install -> --verify -> copy-mode --yes replacement preserves source files", (t) => {
  const sb = makeSandboxEnv(t, "setup-link-copy-");
  const srcRepo = path.join(sb.root, "source-repo");
  fs.cpSync(PLUGIN_ROOT, srcRepo, {
    recursive: true,
    filter: (p) => !p.includes(`${path.sep}.git`) && !p.includes(`${path.sep}tests`),
  });
  const srcMarker = path.join(srcRepo, "lib", "mcp-server.mjs");
  const srcSkillDoc = path.join(srcRepo, "skills", "external-swarm", "SKILL.md");
  assert.equal(fs.existsSync(srcMarker), true);
  assert.equal(fs.existsSync(srcSkillDoc), true);

  const linkRes = runSetup(
    { yes: true, link: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: srcRepo },
  );
  assert.equal(linkRes.ok, true);
  assert.equal(
    linkRes.steps.find((s) => s.target === "antigravity-plugin")?.action,
    "link",
  );
  assert.equal(
    linkRes.steps.find((s) => s.target === "skill:external-swarm")?.action,
    "link",
  );
  assert.equal(
    linkRes.steps.find((s) => s.target === "skill:delegate-claude-codex")?.action,
    "link",
  );

  const pluginDst = path.join(sb.home, ".gemini", "config", "plugins", "external-swarm");
  const skillDst1 = path.join(sb.home, ".gemini", "config", "skills", "external-swarm");
  const skillDst2 = path.join(sb.home, ".gemini", "config", "skills", "delegate-claude-codex");
  assert.equal(fs.lstatSync(pluginDst).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(skillDst1).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(skillDst2).isSymbolicLink(), true);

  const verifyLinked = runSetup(
    { verify: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: srcRepo },
  );
  assert.equal(verifyLinked.ok, true, JSON.stringify(verifyLinked.verification));

  // Re-run without --link to switch back to copy mode
  const copyRes = runSetup(
    { yes: true, link: false },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: srcRepo },
  );
  assert.equal(copyRes.ok, true);
  assert.equal(
    copyRes.steps.find((s) => s.target === "antigravity-plugin")?.action,
    "copy",
  );
  assert.equal(
    copyRes.steps.find((s) => s.target === "skill:external-swarm")?.action,
    "copy",
  );
  assert.equal(
    copyRes.steps.find((s) => s.target === "skill:delegate-claude-codex")?.action,
    "copy",
  );

  assert.equal(fs.lstatSync(pluginDst).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(skillDst1).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(skillDst2).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(pluginDst, "lib", "mcp-server.mjs")), true);
  assert.equal(fs.existsSync(srcMarker), true);
  assert.equal(fs.existsSync(srcSkillDoc), true);

  const verifyCopied = runSetup(
    { verify: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: srcRepo },
  );
  assert.equal(verifyCopied.ok, true, JSON.stringify(verifyCopied.verification));
});

test("F6 regression: --link install -> --uninstall removes links without deleting source files, while true in-place stays skip-self", (t) => {
  const sb = makeSandboxEnv(t, "setup-link-uninst-");
  const srcRepo = path.join(sb.root, "source-repo");
  fs.cpSync(PLUGIN_ROOT, srcRepo, {
    recursive: true,
    filter: (p) => !p.includes(`${path.sep}.git`) && !p.includes(`${path.sep}tests`),
  });
  const srcSentinel = path.join(srcRepo, "lib", "mcp-server.mjs");
  const srcSkillSentinel = path.join(srcRepo, "skills", "external-swarm", "SKILL.md");

  const linkRes = runSetup(
    { yes: true, link: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: srcRepo },
  );
  assert.equal(linkRes.ok, true);

  const pluginDst = path.join(sb.home, ".gemini", "config", "plugins", "external-swarm");
  const skillDst1 = path.join(sb.home, ".gemini", "config", "skills", "external-swarm");
  const skillDst2 = path.join(sb.home, ".gemini", "config", "skills", "delegate-claude-codex");
  assert.equal(fs.lstatSync(pluginDst).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(skillDst1).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(skillDst2).isSymbolicLink(), true);

  const pluginsAlias = path.join(sb.root, "plugins alias");
  fs.symlinkSync(path.dirname(pluginDst), pluginsAlias, process.platform === "win32" ? "junction" : "dir");
  const aliasUninst = runSetup(
    { uninstall: true, yes: true, skipClaude: true, skipCodex: true, skipSkills: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: path.join(pluginsAlias, "external-swarm") },
  );
  assert.equal(aliasUninst.steps.find((s) => s.target === "antigravity-plugin")?.action, "skip-self");
  assert.equal(fs.lstatSync(pluginDst).isSymbolicLink(), true);

  const uninstRes = runSetup(
    { uninstall: true, yes: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: srcRepo },
  );
  assert.equal(uninstRes.ok, true);
  assert.equal(
    uninstRes.steps.find((s) => s.target === "antigravity-plugin")?.action,
    "remove",
  );
  assert.equal(
    uninstRes.steps.find((s) => s.target === "skill:external-swarm")?.action,
    "remove",
  );
  assert.equal(
    uninstRes.steps.find((s) => s.target === "skill:delegate-claude-codex")?.action,
    "remove",
  );

  // Links are gone, source files remain untouched
  assert.throws(() => fs.lstatSync(pluginDst));
  assert.throws(() => fs.lstatSync(skillDst1));
  assert.throws(() => fs.lstatSync(skillDst2));
  assert.equal(fs.existsSync(srcSentinel), true);
  assert.equal(fs.existsSync(srcSkillSentinel), true);
  assert.equal(fs.existsSync(path.join(srcRepo, "plugin.json")), true);

  // True in-place directory (not a symlink) must remain protected as skip-self on --uninstall
  const inPlacePluginDir = path.join(sb.home, ".gemini", "config", "plugins", "external-swarm");
  fs.cpSync(srcRepo, inPlacePluginDir, { recursive: true });
  const inPlaceUninst = runSetup(
    { uninstall: true, yes: true, skipClaude: true, skipCodex: true, skipSkills: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: inPlacePluginDir },
  );
  assert.equal(
    inPlaceUninst.steps.find((s) => s.target === "antigravity-plugin")?.action,
    "skip-self",
  );
  assert.equal(fs.existsSync(path.join(inPlacePluginDir, "plugin.json")), true);
});

test("F6 regression: --verify parses Codex TOML args containing brackets (repo[1]), single-quoted literal strings, and multiline arrays", (t) => {
  const sb = makeSandboxEnv(t, "setup-bracket-toml-");
  const bracketSrc = path.join(sb.root, "repo[1]");
  fs.mkdirSync(path.join(bracketSrc, "lib"), { recursive: true });
  const mcpScript = path.join(bracketSrc, "lib", "mcp-server.mjs");
  fs.writeFileSync(mcpScript, "// ok\n", "utf8");

  const installRes = runSetup(
    { yes: true, skipAntigravity: true, skipSkills: true, skipClaude: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: bracketSrc },
  );
  assert.equal(installRes.ok, true);

  const verifyWritten = runSetup(
    { verify: true, skipAntigravity: true, skipSkills: true, skipClaude: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: bracketSrc },
  );
  assert.equal(verifyWritten.ok, true, JSON.stringify(verifyWritten.verification));

  // Hand-edited multiline + single-quoted literal strings + comments containing ']' + trailing comma
  const codexConfigPath = path.join(sb.codexHome, "config.toml");
  const customToml = [
    "[mcp_servers.external_swarm]",
    'note = """',
    'args = ["decoy]"]',
    '"""',
    `command = '${process.execPath}'`,
    "args = [ # comment with ]",
    `  '${mcpScript}', # literal string with [1]`,
    '  "--flag",',
    "]",
    "enabled = true",
    "",
  ].join("\n");
  fs.writeFileSync(codexConfigPath, customToml, "utf8");

  const verifyCustom = runSetup(
    { verify: true, skipAntigravity: true, skipSkills: true, skipClaude: true },
    { env: sb.env, homeDir: sb.home, sourcePluginDir: bracketSrc },
  );
  assert.equal(verifyCustom.ok, true, JSON.stringify(verifyCustom.verification));

  const parsed = parseCodexSectionVerify(customToml);
  assert.deepEqual(parsed, {
    command: process.execPath,
    args: [mcpScript, "--flag"],
  });
});

test("F6 regression: extractTomlSection & removeTomlSection ignore nested multiline arrays, comments, and bracketed strings", () => {
  const toml = [
    "[mcp_servers.other]",
    'command = "other"',
    "",
    "[mcp_servers.external_swarm]",
    "nested = [ # [comment open bracket",
    '  ["foo", "has ] bracket", \'has [ bracket\'], # ] comment close',
    "  # [commented_header]",
    '  ["bar"]',
    "]",
    'command = "node"',
    'args = ["C:\\\\mcp.mjs"]',
    "enabled = true",
    "",
    "[after]",
    "x = 1",
    "",
  ].join("\n");

  const extracted = extractTomlSection(toml, "mcp_servers.external_swarm");
  assert.equal(extracted.found, true);
  assert.deepEqual(parseCodexSectionVerify(extracted.body), {
    command: "node",
    args: ["C:\\mcp.mjs"],
  });
  assert.equal(extracted.body.includes("[after]"), false);

  const removed = removeTomlSection(toml, "mcp_servers.external_swarm");
  assert.equal(removed.removed, true);
  assert.equal(removed.text.includes("args ="), false);
  assert.equal(removed.text.includes('["foo"'), false);
  assert.equal(removed.text.includes('command = "node"'), false);
  assert.match(removed.text, /\[mcp_servers\.other\]/);
  assert.match(removed.text, /command = "other"/);
  assert.match(removed.text, /\[after\]/);
  assert.match(removed.text, /x = 1/);
});

test("F6 regression: parseCodexSectionVerify rejects unquoted non-string scalars and non-string args elements", () => {
  assert.equal(parseCodexSectionVerify('command = true\nargs = ["a"]'), null);
  assert.equal(parseCodexSectionVerify('command = "node"\nargs = [123]'), null);
  assert.equal(parseCodexSectionVerify('command = 123\nargs = ["a"]'), null);
  assert.equal(parseCodexSectionVerify('command = "node"\nargs = ["a", false]'), null);
  assert.equal(parseCodexSectionVerify('command = "node"\nargs = [["nested"]]'), null);
  assert.deepEqual(parseCodexSectionVerify('command = "node"\nargs = ["true", "123"]'), {
    command: "node",
    args: ["true", "123"],
  });
});

// ---------------------------------------------------------------------------
// F5: Stdio MCP server handshake, 10 tools, progress, lineage, shutdown
// ---------------------------------------------------------------------------

test("F5: mcp-server.mjs JSON-RPC stdio lifecycle, 10 tools, progress notifications, lineage & clean shutdown", async (t) => {
  const sb = makeSandboxEnv(t, "mcp-bridge-");

  const mockClaudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
const args = process.argv.slice(2);
for await (const _ of process.stdin) {}
if (process.env.MOCK_SLEEP_MS) await new Promise((r) => setTimeout(r, Number(process.env.MOCK_SLEEP_MS)));
const resumeIdx = args.indexOf("--resume");
const sess = resumeIdx >= 0 ? args[resumeIdx + 1] : "sess-mcp-claude-1";
const out = {
  parent: process.env.EXTERNAL_SWARM_PARENT_RUN_ID || "",
  root: process.env.EXTERNAL_SWARM_ROOT_RUN_ID || "",
  caller: process.env.EXTERNAL_SWARM_CALLER || "",
  depth: process.env.AGY_DELEGATION_DEPTH || "",
  resume: resumeIdx >= 0 ? args[resumeIdx + 1] : "",
};
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sess }));
console.log(JSON.stringify({ type: "assistant", message: { model: "claude-mock", content: [{ type: "text", text: JSON.stringify(out) }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  const mockCodexBin = createMockCli(
    sb.binDir,
    "codex",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");
if (prompt.includes("SLEEP_30S")) await new Promise((r) => setTimeout(r, 30000));
if (prompt.includes("ASYNC_SHORT")) await new Promise((r) => setTimeout(r, 200));
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "01900000-0000-7000-8000-000000000123" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "CODEX_MCP_OK" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4 } }));
if (outFile) fs.writeFileSync(outFile, "CODEX_MCP_OK", "utf8");
`,
  );

  const parentRun = store.createRun({
    agent: "claude",
    title: "Root Parent",
    prompt: "parent",
    runsDir: sb.runsDir,
  });

  const mcp = createMcpClient({
    cwd: sb.workDir,
    env: {
      ...sb.env,
      CLAUDE_BIN: mockClaudeBin,
      CODEX_BIN: mockCodexBin,
      EXTERNAL_SWARM_PARENT_RUN_ID: parentRun.runId,
      EXTERNAL_SWARM_ROOT_RUN_ID: parentRun.rootRunId,
      EXTERNAL_SWARM_CALLER: "claude",
      AGY_DELEGATION_DEPTH: "1",
    },
  });
  t.after(() => mcp.forceKill());

  // 1) Protocol negotiation & tools/list
  const initRes = await mcp.initialize("2025-11-25", "claude-code");
  assert.equal(initRes.result.protocolVersion, "2025-11-25");
  assert.equal(initRes.result.serverInfo.name, "external-swarm");
  assert.equal(initRes.result.serverInfo.version, "2.6.0");

  const pingRes = await mcp.request("ping", {});
  assert.deepEqual(pingRes.result, {});

  const listToolsRes = await mcp.request("tools/list", {});
  assert.deepEqual(listToolsRes.result.tools.find((tool) => tool.name === "external_swarm_spawn").inputSchema.properties.agent.enum,
    ["claude", "codex", "agy", "minimax", "dsh", "kimi", "grok"]);
  const toolNames = listToolsRes.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [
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
  ]);

  // 1b) external_swarm_settings read/update/reset round-trip via MCP
  const getCfgRes = await mcp.request("tools/call", {
    name: "external_swarm_settings",
    arguments: {},
  });
  const getCfgPayload = JSON.parse(getCfgRes.result.content[0].text);
  assert.equal(getCfgPayload.ok, true);
  assert.equal(getCfgPayload.settings.autoTimeoutEnabled, true);
  assert.equal(getCfgPayload.settings.defaultTimeoutSec, 3600);

  const offCfgRes = await mcp.request("tools/call", {
    name: "external_swarm_settings",
    arguments: { autoTimeoutEnabled: false },
  });
  const offCfgPayload = JSON.parse(offCfgRes.result.content[0].text);
  assert.equal(offCfgPayload.ok, true);
  assert.equal(offCfgPayload.settings.autoTimeoutEnabled, false);
  assert.equal(offCfgPayload.settings.effectiveTimeoutSec, null);

  const resetCfgRes = await mcp.request("tools/call", {
    name: "external_swarm_settings",
    arguments: { reset: true },
  });
  const resetCfgPayload = JSON.parse(resetCfgRes.result.content[0].text);
  assert.equal(resetCfgPayload.ok, true);
  assert.equal(resetCfgPayload.settings.autoTimeoutEnabled, true);
  assert.equal(resetCfgPayload.settings.defaultTimeoutSec, 3600);

  // 2) Unknown tool & invalid JSON error handling
  const parseErr = await mcp.sendRawLine("{not json");
  assert.equal(parseErr.error.code, -32700);

  const unknownTool = await mcp.request("tools/call", { name: "no_such_tool", arguments: {} });
  assert.equal(unknownTool.error.code, -32602);

  // 3) Spawn wait=true with progressToken -> emits notifications/progress & links lineage
  const spawnRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: {
      agent: "claude",
      prompt: "child task",
      cwd: sb.workDir,
      title: "MCP Child",
      wait: true,
    },
    _meta: { progressToken: "prog-1" },
  });
  assert.equal(spawnRes.result.isError, false);
  const spawnPayload = JSON.parse(spawnRes.result.content[0].text);
  assert.equal(spawnPayload.ok, true);
  assert.equal(spawnPayload.parentRunId, parentRun.runId);
  assert.equal(spawnPayload.rootRunId, parentRun.rootRunId);
  assert.equal(spawnPayload.depth, 1);
  assert.ok(
    mcp.notifications.some(
      (n) => n.method === "notifications/progress" && n.params?.progressToken === "prog-1",
    ),
    "Expected notifications/progress for progressToken",
  );

  const updatedParent = store.readRun(parentRun.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.ok(updatedParent.childRunIds.includes(spawnPayload.runId));
  const parentEvents = store.readRunEvents(parentRun.runId, { runsDir: sb.runsDir });
  assert.ok(parentEvents.some((e) => e.kind === "child_spawn" && e.childRunId === spawnPayload.runId));

  // 4) Status & List
  const statusRes = await mcp.request("tools/call", {
    name: "external_swarm_status",
    arguments: { runId: spawnPayload.runId, tailEvents: 10 },
  });
  const statusPayload = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusPayload.ok, true);
  assert.equal(statusPayload.run.runId, spawnPayload.runId);
  assert.ok(statusPayload.events.length > 0);

  const statusZeroRes = await mcp.request("tools/call", {
    name: "external_swarm_status",
    arguments: { runId: spawnPayload.runId, tailEvents: 0 },
  });
  const statusZeroPayload = JSON.parse(statusZeroRes.result.content[0].text);
  assert.equal(statusZeroPayload.ok, true);
  assert.equal(statusZeroPayload.run.runId, spawnPayload.runId);
  assert.deepEqual(statusZeroPayload.events, []);

  const listRes = await mcp.request("tools/call", {
    name: "external_swarm_list",
    arguments: { rootRunId: parentRun.rootRunId, limit: 10 },
  });
  const listPayload = JSON.parse(listRes.result.content[0].text);
  assert.equal(listPayload.ok, true);
  assert.ok(listPayload.runs.some((r) => r.runId === spawnPayload.runId));

  // 5) Followup links under target runId & preserves callerRunId from EXTERNAL_SWARM_PARENT_RUN_ID
  const followRes = await mcp.request("tools/call", {
    name: "external_swarm_followup",
    arguments: { runId: spawnPayload.runId, prompt: "follow up turn", wait: true },
  });
  const followPayload = JSON.parse(followRes.result.content[0].text);
  assert.equal(followPayload.ok, true);
  assert.equal(followPayload.parentRunId, spawnPayload.runId);
  assert.equal(followPayload.rootRunId, parentRun.rootRunId);
  const followMeta = store.readRun(followPayload.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.equal(followMeta.callerRunId, parentRun.runId);

  // 6) Async wait=false spawn + kill cascade
  const asyncSleepRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "codex", prompt: "SLEEP_30S", cwd: sb.workDir, wait: false },
  });
  const asyncSleepPayload = JSON.parse(asyncSleepRes.result.content[0].text);
  assert.equal(asyncSleepPayload.ok, true, JSON.stringify(asyncSleepPayload));
  assert.equal(asyncSleepPayload.async, true);
  assert.ok(asyncSleepPayload.runId);

  const killRes = await mcp.request("tools/call", {
    name: "external_swarm_kill",
    arguments: { runId: asyncSleepPayload.runId, cascade: true },
  });
  const killPayload = JSON.parse(killRes.result.content[0].text);
  assert.equal(killPayload.ok, true);
  assert.ok(killPayload.killedIds.includes(asyncSleepPayload.runId));

  // 7) Depth guard blocks at depth >= 4
  const mcpDeep = createMcpClient({
    cwd: sb.workDir,
    env: { ...sb.env, CLAUDE_BIN: mockClaudeBin, AGY_DELEGATION_DEPTH: "4" },
  });
  t.after(() => mcpDeep.forceKill());
  await mcpDeep.initialize();
  const deepRes = await mcpDeep.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "claude", prompt: "blocked", cwd: sb.workDir },
  });
  assert.equal(deepRes.result.isError, true);
  assert.match(deepRes.result.content[0].text, /recursion guard/i);
  await mcpDeep.closeGracefully();

  // 8) Stdin close while wait=false run is active awaits completion before exit 0
  const asyncShortRes = await mcp.request("tools/call", {
    name: "external_swarm_spawn",
    arguments: { agent: "codex", prompt: "ASYNC_SHORT", cwd: sb.workDir, wait: false },
  });
  const asyncShortPayload = JSON.parse(asyncShortRes.result.content[0].text);
  const exitInfo = await mcp.closeGracefully();
  assert.equal(exitInfo.code, 0, mcp.stderr);
  const shortMeta = store.readRun(asyncShortPayload.runId, {
    reconcileStale: false,
    runsDir: sb.runsDir,
  });
  assert.equal(shortMeta.status, "done");
  assert.equal(mcp.rawLines.length > 0, true);
});

// ---------------------------------------------------------------------------
// F5: Runner Codex -c MCP injection & env passthrough + followUpRun callerRunId
// ---------------------------------------------------------------------------

test("F5: buildMcpInjectionArgs(codex) adds timeout/approval flags after indices 0..5 and forwards binary env vars", async (t) => {
  const sb = makeSandboxEnv(t, "runner-mcp-");

  const args = buildMcpInjectionArgs("codex", {
    nodeBin: process.execPath,
    parentRunId: "run-p1",
    rootRunId: "run-r1",
    depth: 1,
    swarmRoot: sb.swarmRoot,
    timeoutSec: 700,
    env: {
      ...sb.env,
      CLAUDE_BIN: "/mock/bin/claude",
      CODEX_BIN: "/mock/bin/codex",
      AGY_MAX_DELEGATION_DEPTH: "6",
    },
  });

  // Preserve M1 indices 0..5
  assert.equal(args[0], "-c");
  assert.ok(args[1].startsWith("mcp_servers.external_swarm.command="));
  assert.equal(args[2], "-c");
  assert.ok(args[3].startsWith("mcp_servers.external_swarm.args="));
  assert.equal(args[4], "-c");
  assert.ok(args[5].includes('EXTERNAL_SWARM_PARENT_RUN_ID="run-p1"'));
  assert.ok(args[5].includes('CLAUDE_BIN="/mock/bin/claude"'));
  assert.ok(args[5].includes('CODEX_BIN="/mock/bin/codex"'));
  assert.ok(args[5].includes('AGY_MAX_DELEGATION_DEPTH="6"'));

  // Appended reliability & approval flags
  assert.ok(args.includes("mcp_servers.external_swarm.enabled=true"));
  assert.ok(args.includes("mcp_servers.external_swarm.startup_timeout_sec=30"));
  assert.ok(args.includes("mcp_servers.external_swarm.tool_timeout_sec=760"));
  assert.ok(args.includes('mcp_servers.external_swarm.default_tools_approval_mode="auto"'));

  // Optional real Codex config parser check (no LLM calls, isolated CODEX_HOME)
  const realCodex = findCodexBin(process.env);
  if (realCodex && !needsShellForBin(realCodex.bin, process.platform)) {
    const check = spawnSync(
      realCodex.bin,
      [...args, "mcp", "get", "external_swarm", "--json"],
      { env: sb.env, encoding: "utf8", shell: false, windowsHide: true },
    );
    assert.equal(check.status, 0, check.stderr);
    const parsed = JSON.parse(check.stdout);
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.startup_timeout_sec, 30);
    assert.equal(parsed.tool_timeout_sec, 760);
  }

  // followUpRun preserves explicit callerRunId
  const mockClaudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-fu-1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "OK" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );
  const baseRun = await spawnRun({
    agent: "claude",
    cwd: sb.workDir,
    prompt: "first",
    env: { ...sb.env, CLAUDE_BIN: mockClaudeBin },
    runsDir: sb.runsDir,
    swarmRoot: sb.swarmRoot,
  });
  const fu = await followUpRun(baseRun.runId, {
    prompt: "second",
    caller: "codex",
    callerRunId: "caller-run-99",
    env: { ...sb.env, CLAUDE_BIN: mockClaudeBin },
    runsDir: sb.runsDir,
    swarmRoot: sb.swarmRoot,
  });
  assert.equal(fu.parentRunId, baseRun.runId);
  assert.equal(fu.meta.callerRunId, "caller-run-99");
});

// ---------------------------------------------------------------------------
// F7: Thin delegate-claude-codex compatibility wrapper
// ---------------------------------------------------------------------------

test("F7: skills/delegate-claude-codex/scripts/delegate.mjs forwards CLI args and writes M1 tree metadata", (t) => {
  const sb = makeSandboxEnv(t, "compat-wrapper-");
  const mockClaudeBin = createMockCli(
    sb.binDir,
    "claude",
    `
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-compat-1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "COMPAT_WRAPPER_OK" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`,
  );

  const res = spawnSync(
    process.execPath,
    [
      COMPAT_WRAPPER_SCRIPT,
      "claude",
      "--cwd",
      sb.workDir,
      "--title",
      "Compat Wrapper Integration",
      "--json",
      "--",
      "hello",
    ],
    {
      env: {
        ...sb.env,
        EXTERNAL_SWARM_PLUGIN_DIR: PLUGIN_ROOT,
        CLAUDE_BIN: mockClaudeBin,
      },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.text, "COMPAT_WRAPPER_OK");
  assert.equal(payload.rootRunId, payload.runId);
  assert.equal(payload.depth, 0);
  const stored = store.readRun(payload.runId, { reconcileStale: false, runsDir: sb.runsDir });
  assert.equal(stored.title, "Compat Wrapper Integration");
});

test("F6 extension: bundled rules/AGENTS.md packaging & --install-clis cross-platform auto-installer", (t) => {
  const sb = makeSandboxEnv(t, "rules-cli-install-");

  // 1. Cross-platform CLI install plans
  const winClaude = getCliInstallPlan("claude", "win32");
  assert.match(winClaude.displayCommand, /claude\.ai\/install\.ps1/);
  const macClaude = getCliInstallPlan("claude", "darwin");
  assert.match(macClaude.displayCommand, /claude\.ai\/install\.sh/);
  const linCodex = getCliInstallPlan("codex", "linux");
  assert.match(linCodex.displayCommand, /@openai\/codex/);
  assert.throws(() => getCliInstallPlan("unknown", "linux"), /Unsupported CLI agent/);

  // 2. Dry-run with --install-clis when binaries are absent plans installs without mutating
  const isolatedEnv = {
    ...sb.env,
    PATH: "",
    Path: "",
    LOCALAPPDATA: path.join(sb.home, "AppData", "Local"),
    APPDATA: path.join(sb.home, "AppData", "Roaming"),
  };
  delete isolatedEnv.CLAUDE_BIN;
  delete isolatedEnv.CODEX_BIN;

  const dryReport = runSetup(
    { installClis: true, dryRun: true },
    { env: isolatedEnv, platform: "linux", homeDir: sb.home, sourcePluginDir: PLUGIN_ROOT },
  );
  assert.equal(dryReport.ok, true);
  assert.equal(dryReport.steps.find((s) => s.target === "cli:claude")?.action, "install");
  assert.equal(dryReport.steps.find((s) => s.target === "cli:codex")?.action, "install");

  // 3. Real install copies rules/AGENTS.md, skips already-installed claude, installs missing codex via mock executor
  const fakeClaude = createMockCli(sb.binDir, "claude", "console.log('ok');\n");
  const installedCalls = [];
  const execInstall = (plan) => {
    installedCalls.push(plan.agent);
    if (plan.agent === "codex") {
      const binDir = path.join(sb.home, ".local", "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const binPath = path.join(binDir, "codex");
      fs.writeFileSync(binPath, "#!/usr/bin/env sh\necho ok\n", { mode: 0o755 });
    }
    return { ok: true, exitCode: 0 };
  };

  const installReport = runSetup(
    { yes: true, installClis: true },
    {
      env: { ...isolatedEnv, CLAUDE_BIN: fakeClaude },
      platform: "linux",
      homeDir: sb.home,
      sourcePluginDir: PLUGIN_ROOT,
      execInstall,
    },
  );
  assert.equal(installReport.ok, true);
  assert.deepEqual(installedCalls, ["codex"]);
  assert.equal(installReport.steps.find((s) => s.target === "cli:claude")?.action, "already-installed");
  assert.equal(installReport.steps.find((s) => s.target === "cli:codex")?.action, "installed");
  assert.ok(installReport.binaries.codex?.bin.endsWith("codex"));

  // Installed plugin copy contains rules/AGENTS.md and passes --verify
  const installedRule = path.join(installReport.paths.installedPluginDir, "rules", "AGENTS.md");
  assert.equal(fs.existsSync(installedRule), true, "Expected rules/AGENTS.md to be copied by setup.mjs");
  const ruleText = fs.readFileSync(installedRule, "utf8");
  assert.match(ruleText, /--install-clis/);
  assert.match(ruleText, /external_swarm_spawn/);
  const personalUserRe = new RegExp(["CIA", "LLO"].join(""), "i");
  assert.equal(personalUserRe.test(ruleText), false, "rules/AGENTS.md must not contain personal paths");

  const verifyReport = runSetup(
    { verify: true },
    { env: isolatedEnv, platform: "linux", homeDir: sb.home, sourcePluginDir: PLUGIN_ROOT },
  );
  assert.equal(verifyReport.ok, true, JSON.stringify(verifyReport.verification));

  // 4. Failing installer surfaces ok: false and install-failed step
  const failReport = runSetup(
    { yes: true, installCodex: true, skipAntigravity: true, skipSkills: true, skipClaude: true, skipCodex: true },
    {
      env: { ...isolatedEnv, CODEX_BIN: path.join(sb.home, "missing-codex") },
      platform: "linux",
      homeDir: sb.home,
      sourcePluginDir: PLUGIN_ROOT,
      execInstall: () => ({ ok: false, exitCode: 1, error: "network offline" }),
    },
  );
  assert.equal(failReport.ok, false);
  assert.equal(failReport.steps.find((s) => s.target === "cli:codex")?.action, "install-failed");
});

test("Codex and Grok Build MCP timeout values round-trip and preserve valid TOML numbers", (t) => {
  const sb = makeSandboxEnv(t);
  const opts = { env: sb.env, homeDir: sb.home, pluginRoot: PLUGIN_ROOT };
  for (const id of ["codex", "grok"]) {
    const config = resolveProviderMcpTarget(id, { ...opts, flavor: "grok-build" }).path;
    const options = { ...opts, flavor: "grok-build" };
    const first = syncProviderMcp(id, options);
    assert.equal(first.ok, true, first.error);
    const initial = fs.readFileSync(config, "utf8");
    assert.match(initial, /^tool_timeout_sec = 86400$/m);
    if (id === "grok") {
      assert.match(initial, /^startup_timeout_sec = 30$/m);
      fs.writeFileSync(config, initial.replace("enabled = true", "enabled = false"));
      assert.equal(getProviderMcpStatus(id, options).stale, true);
      fs.writeFileSync(config, initial);
    }
    assert.equal(syncProviderMcp(id, options).changed, false);
    for (const literal of ["6_000", "+6e2", "0x258", "0o1130", "0b1001011000", "600.5"]) {
      const modified = initial.replace("= 86400", "= " + literal).replace("startup_timeout_sec = 30", "startup_timeout_sec = +4.5e1");
      fs.writeFileSync(config, modified);
      assert.equal(syncProviderMcp(id, options).changed, false, literal);
      assert.equal(fs.readFileSync(config, "utf8"), modified);
      assert.equal(getProviderMcpStatus(id, options).stale, false);
    }
    fs.writeFileSync(config, initial.replace("= 86400", "= 12").replace("startup_timeout_sec = 30", "startup_timeout_sec = 0"));
    assert.equal(syncProviderMcp(id, options).changed, true);
    assert.match(fs.readFileSync(config, "utf8"), /^tool_timeout_sec = 86400$/m);
    assert.equal(removeProviderMcp(id, options).changed, true);
    assert.equal(getProviderMcpStatus(id, options).registered, false);
  }
});

test("Grok CLI MCP JSON changes only its entry and refuses ambiguous or corrupt config", (t) => {
  const sb = makeSandboxEnv(t);
  const opts = { env: { ...sb.env, GROK_HOME: path.join(sb.root, "grok-build") },
    homeDir: sb.home, pluginRoot: PLUGIN_ROOT, flavor: "grok-cli" };
  const [toml, json] = resolveProviderMcpPaths("grok", opts);
  const source = '{"defaultModel":"grok-4.3","future":90071992547409931234,"mcp":{"custom":90071992547409931235,"servers":[{"id":"other","custom":90071992547409931236}]}}';
  fs.mkdirSync(path.dirname(json), { recursive: true });
  fs.writeFileSync(json, source);
  const result = syncProviderMcp("grok", opts);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.path, json);
  assert.ok(!fs.existsSync(toml));
  assert.equal(fs.readFileSync(json + ".bak", "utf8"), source);
  const next = fs.readFileSync(json, "utf8");
  assert.ok(next.startsWith(source.slice(0, -3)));
  assert.deepEqual(JSON.parse(next).mcp.servers[1], {
    id: "external_swarm", label: "External Swarm", enabled: true, transport: "stdio",
    command: process.execPath, args: [MCP_SERVER_SCRIPT], env: {},
  });
  assert.equal(syncProviderMcp("grok", opts).changed, false);
  assert.equal(getProviderMcpStatus("grok", opts).registered, true);
  fs.writeFileSync(json, next.replace(JSON.stringify(process.execPath), '""'));
  assert.equal(getProviderMcpStatus("grok", opts).stale, true);
  fs.writeFileSync(json, next);
  assert.equal(getProviderMcpStatus("grok", { ...opts, flavor: "grok-build" }).registered, false);
  assert.equal(removeProviderMcp("grok", { ...opts, flavor: "grok-build" }).path, json);
  assert.equal(fs.readFileSync(json, "utf8"), source);
  for (const invalid of ['{"mcp":', '{"mcp":4}', '{"mcp":{"servers":{}}}',
    '{"mcp":{"servers":[{"id":"external_swarm"},{"id":"external_swarm"}]}}']) {
    fs.writeFileSync(json, invalid);
    for (const action of [syncProviderMcp, removeProviderMcp]) {
      assert.equal(action("grok", opts).code, "MCP_CONFIG_CONFLICT");
      assert.equal(fs.readFileSync(json, "utf8"), invalid);
    }
  }
});

test("Grok cold status never spawns, switching uses known flavor, and uninstall removes both targets", (t) => {
  const sb = makeSandboxEnv(t);
  const env = { ...sb.env };
  const opts = { env, homeDir: sb.home, pluginRoot: PLUGIN_ROOT };
  const calls = path.join(sb.root, "help-called");
  const bin = path.join(sb.binDir, "grok.mjs");
  fs.writeFileSync(bin, 'import fs from "node:fs"; fs.appendFileSync(' + JSON.stringify(calls) + ', "1"); console.log("OpenTUI");');
  env.GROK_BIN = bin;
  assert.ok(syncProviderMcp("grok", { ...opts, flavor: "grok-build" }).ok);
  assert.equal(getProviderMcpStatus("grok", opts).flavor, "grok-build");
  assert.ok(!fs.existsSync(calls));
  assert.equal(syncProviderMcp("grok", opts).flavor, "grok-cli");
  assert.equal(fs.readFileSync(calls, "utf8"), "1");
  assert.equal(getProviderMcpStatus("grok", opts).flavor, "grok-cli");
  assert.equal(getProviderMcpStatus("grok", { ...opts, env: { ...env, EXTERNAL_SWARM_GROK_FLAVOR: "grok-build" } }).flavor, "grok-build");
  assert.equal(fs.readFileSync(calls, "utf8"), "1");
  const removed = removeProviderMcp("grok", { ...opts, allTargets: true });
  assert.equal(removed.ok, true, removed.error);
  assert.deepEqual(new Set(removed.paths), new Set(resolveProviderMcpPaths("grok", opts)));
  for (const flavor of ["grok-build", "grok-cli"]) {
    assert.equal(getProviderMcpStatus("grok", { ...opts, flavor }).registered, false);
    assert.ok(syncProviderMcp("grok", { ...opts, flavor }).ok);
  }
  delete env.GROK_BIN;
  const uninstall = runSetup({ uninstall: true, yes: true, skipAntigravity: true, skipSkills: true,
    skipClaude: true, skipCodex: true }, { ...opts, sourcePluginDir: PLUGIN_ROOT });
  assert.equal(uninstall.ok, true);
  for (const flavor of ["grok-build", "grok-cli"]) assert.equal(getProviderMcpStatus("grok", { ...opts, flavor }).registered, false);
});

test("Codex MCP default lifetime is independent of the run timer and forwards only Grok routing hints", (t) => {
  const sb = makeSandboxEnv(t);
  const env = { ...sb.env, GROK_BIN: "grok", GROK_HOME: "grok-home", EXTERNAL_SWARM_GROK_FLAVOR: "grok-cli",
    GROK_API_KEY: "secret", XAI_API_KEY: "secret", GROK_MODEL: "other-model", GROK_BASE_URL: "proxy" };
  for (const [source, expectedTimeout] of [["default", 86400], ["explicit", 760]]) {
    const args = buildMcpInjectionArgs("codex", { env, timeoutSource: source, timeoutSec: 700, mcpServerPath: MCP_SERVER_SCRIPT });
    const config = args.join("\n");
    assert.ok(args.includes("mcp_servers.external_swarm.tool_timeout_sec=" + expectedTimeout));
    for (const k of ["GROK_BIN", "GROK_HOME", "EXTERNAL_SWARM_GROK_FLAVOR"]) assert.ok(config.includes(k));
    assert.doesNotMatch(config, /GROK_BASE_URL|GROK_API_KEY|XAI_API_KEY|GROK_MODEL|secret/);
  }
});
