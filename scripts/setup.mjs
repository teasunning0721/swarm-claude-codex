#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  findProviderBin,
  getProviderConfigPaths,
  getHostConfigPaths,
  getPluginRoot,
  getSwarmRoot,
  realpathNativeSafe,
  resolveHomeDir,
} from "../lib/paths.mjs";
import {
  syncProviderMcp, removeProviderMcp, getProviderMcpStatus, resolveProviderMcpTarget, resolveProviderMcpPaths,
  extractTomlSection, removeTomlSection, parseCodexSectionVerify as verifyCodexSectionBody,
} from "../lib/host-mcp.mjs";
import { getProvider, normalizeAgentId, PROVIDER_ORDER } from "../lib/providers.mjs";
import { readSettings, writeJsonAtomic } from "../lib/store.mjs";

const RUNTIME_DIRS = ["assets", "hooks", "lib", "rules", "scripts", "sidecars", "skills"];
const RUNTIME_FILES = ["plugin.json", "hooks.json", "package.json", "README.md", "LICENSE"];
const SKILL_NAMES = ["external-swarm", "delegate-claude-codex"];
const EXCLUDED_NAMES = new Set([".git", "node_modules", ".agents", "tests"]);
const EXCLUDED_EXT_RE = /\.(jsonl|log|tmp|bak)$/i;

export function getCliInstallPlan(agent, platform = process.platform) {
  const normalized = normalizeAgentId(agent);
  if (normalized === "claude") {
    if (platform === "win32") {
      return {
        agent: "claude",
        platform,
        command: "powershell",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "irm https://claude.ai/install.ps1 | iex",
        ],
        shell: false,
        displayCommand: "irm https://claude.ai/install.ps1 | iex",
        altCommand: "winget install Anthropic.ClaudeCode",
        authHint: 'Run "claude" once in a terminal to sign in (or set ANTHROPIC_API_KEY).',
      };
    }
    return {
      agent: "claude",
      platform,
      command: "bash",
      args: ["-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
      shell: false,
      displayCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      altCommand: platform === "darwin" ? "brew install --cask claude-code" : "",
      authHint: 'Run "claude" once in a terminal to sign in (or set ANTHROPIC_API_KEY).',
    };
  }

  if (normalized === "codex") {
    if (platform === "win32") {
      return {
        agent: "codex",
        platform,
        command: "npm.cmd",
        args: ["install", "-g", "@openai/codex"],
        shell: true,
        displayCommand: "npm install -g @openai/codex",
        altCommand: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
        authHint: 'Run "codex login" once in a terminal to sign in (or set OPENAI_API_KEY).',
      };
    }
    return {
      agent: "codex",
      platform,
      command: "npm",
      args: ["install", "-g", "@openai/codex"],
      shell: false,
      displayCommand: "npm install -g @openai/codex",
      altCommand:
        platform === "darwin"
          ? "brew install --cask codex"
          : "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
      authHint: 'Run "codex login" once in a terminal to sign in (or set OPENAI_API_KEY).',
    };
  }

  const provider = getProvider(normalized);
  if (!provider) throw new Error("Unsupported CLI agent for installation: " + agent);
  const win = platform === "win32";
  const displayCommand = provider.installHint[win ? "win32" : "posix"];
  const autoInstall = normalized !== "agy";
  return {
    agent: normalized, platform, displayCommand, autoInstall,
    ...(displayCommand.startsWith("npm ") ? {
      command: win ? "npm.cmd" : "npm", args: displayCommand.split(" ").slice(1), shell: win,
    } : autoInstall ? {
      command: win ? "powershell" : "bash",
      args: win ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", displayCommand] : ["-lc", displayCommand],
      shell: false,
    } : { command: null, args: [], shell: false }),
    authHint: 'Run "' + provider.binNames[0] + '" once in a terminal to sign in or configure a provider.',
  };
}

function defaultExecInstall(plan, env = process.env) {
  const res = spawnSync(plan.command, plan.args, {
    env,
    encoding: "utf8",
    shell: Boolean(plan.shell),
    windowsHide: true,
    timeout: 5 * 60 * 1000,
  });
  if (res.error) {
    return {
      ok: false,
      exitCode: null,
      error: res.error.message,
      stdout: String(res.stdout || ""),
      stderr: String(res.stderr || ""),
    };
  }
  const ok = res.status === 0;
  return {
    ok,
    exitCode: res.status,
    error: ok
      ? ""
      : (String(res.stderr || res.stdout || "").trim() || `Installer exited with code ${res.status}`),
    stdout: String(res.stdout || ""),
    stderr: String(res.stderr || ""),
  };
}

export function printSetupUsage(stream = process.stderr) {
  const lines = [
    "Usage: node scripts/setup.mjs [options]",
    "",
    "Options:",
    "  -y, --yes             Non-interactive install/uninstall confirmation (default behavior)",
    "  --dry-run             Preview planned changes without modifying any files",
    "  --verify              Verify plugin, hooks, rules, sidecar, skills, and MCP registrations (read-only)",
    "  --uninstall           Remove external-swarm registrations and installed copies",
    "  --install-clis        Auto-install missing Claude Code and/or Codex CLIs (skips already installed)",
    "  --install-claude      Auto-install Claude Code CLI if missing",
    "  --install-codex       Auto-install OpenAI Codex CLI if missing",
    "  --install-minimax / --install-dsh / --install-kimi / --install-grok  Auto-install missing optional CLIs",
    "  --setup-agy-mcp      Allow changes to the shared Antigravity CLI MCP config",
    "  --skip-minimax / --skip-kimi / --skip-dsh / --skip-grok  Skip these optional MCP registrations",
    "  --skip-antigravity    Skip Antigravity plugin files and config.json registration",
    "  --skip-skills         Skip installing skills into Antigravity skills directory",
    "  --skip-claude         Skip registering MCP server in ~/.claude.json",
    "  --skip-codex          Skip registering MCP server in ~/.codex/config.toml",
    "  --link                Symlink/junction plugin & skills instead of copying",
    "  --json                Emit structured JSON output to stdout",
    "  -h, --help            Show this help message",
  ];
  stream.write(`${lines.join("\n")}\n`);
}

export function parseSetupArgs(argv) {
  const opts = {
    yes: false,
    dryRun: false,
    uninstall: false,
    verify: false,
    installClis: false,
    installClaude: false,
    installCodex: false,
    skipAntigravity: false,
    skipClaude: false,
    skipCodex: false,
    skipSkills: false,
    link: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-y":
      case "--yes":
        opts.yes = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--uninstall":
        opts.uninstall = true;
        break;
      case "--verify":
        opts.verify = true;
        break;
      case "--install-clis":
        opts.installClis = true;
        break;
      case "--install-claude":
        opts.installClaude = true;
        break;
      case "--install-codex":
        opts.installCodex = true;
        break;
      case "--install-minimax":
        opts.installMinimax = true;
        break;
      case "--install-dsh":
        opts.installDsh = true;
        break;
      case "--install-grok":
        opts.installGrok = true;
        break;
      case "--install-kimi":
        opts.installKimi = true;
        break;
      case "--setup-agy-mcp":
        opts.setupAgyMcp = true;
        break;
      case "--skip-minimax":
        opts.skipMinimax = true;
        break;
      case "--skip-dsh":
        opts.skipDsh = true;
        break;
      case "--skip-grok":
        opts.skipGrok = true;
        break;
      case "--skip-kimi":
        opts.skipKimi = true;
        break;
      case "--skip-antigravity":
        opts.skipAntigravity = true;
        break;
      case "--skip-claude":
        opts.skipClaude = true;
        break;
      case "--skip-codex":
        opts.skipCodex = true;
        break;
      case "--skip-skills":
        opts.skipSkills = true;
        break;
      case "--link":
        opts.link = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        return opts;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function realpathSafe(p) {
  return realpathNativeSafe(p);
}

function lstatSafe(p, options) {
  try {
    return fs.lstatSync(p, options);
  } catch {
    return null;
  }
}

function isInPlaceDir(srcDir, dstDir) {
  const dstStat = lstatSafe(dstDir, { bigint: true });
  if (!dstStat) return false;
  if (dstStat.isSymbolicLink()) {
    // Compare the link itself, not its target. An independently installed link
    // must still be removable even when it points at the source directory.
    const srcStat = lstatSafe(srcDir, { bigint: true });
    return srcStat?.isSymbolicLink() && srcStat.dev === dstStat.dev && srcStat.ino === dstStat.ino;
  }
  return realpathSafe(srcDir) === realpathSafe(dstDir);
}

function removeTargetPath(targetPath) {
  const stat = lstatSafe(targetPath);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch {
      try {
        fs.rmdirSync(targetPath);
        return;
      } catch {
        // fall through to rmSync
      }
    }
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_INT32 = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(SLEEP_INT32, 0, 0, ms);
}

function writeTextAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  let lastErr = null;
  try {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_FS_CODES.has(err?.code)) {
          throw err;
        }
        sleepSync(Math.min(20, 2 + attempt));
      }
    }
    throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

function readJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) {
    throw new Error(`Invalid JSON in ${filePath}: file is empty`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Malformed JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid JSON structure in ${filePath}: expected top-level object`);
  }
  return { exists: true, data: parsed };
}

function shouldCopyEntry(name) {
  if (EXCLUDED_NAMES.has(name)) return false;
  if (EXCLUDED_EXT_RE.test(name)) return false;
  return true;
}

function copyFilteredDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!shouldCopyEntry(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, dstPath);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function createDirLink(srcDir, dstDir, platform = process.platform) {
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  const type = platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(srcDir, dstDir, type);
}

export { extractTomlSection, removeTomlSection };

export function parseCodexSectionVerify(sectionOrBody) {
  try {
    const extracted = extractTomlSection(sectionOrBody);
    return verifyCodexSectionBody(extracted.found ? extracted.body : sectionOrBody);
  } catch {
    return null;
  }
}

export function runSetup(options = {}, context = {}) {
  const env = context.env || process.env;
  const platform = context.platform || process.platform;
  const homeDir = context.homeDir || resolveHomeDir(env, platform);
  const sourcePluginDir = context.sourcePluginDir || getPluginRoot();
  const hostPaths = getHostConfigPaths(env, platform, homeDir);

  const installedPluginDir = options.skipAntigravity
    ? sourcePluginDir
    : path.join(hostPaths.antigravityPluginsDir, "external-swarm");
  const mcpServerPath = path.join(installedPluginDir, "lib", "mcp-server.mjs");

  const steps = [];
  const verification = {};
  const { agentOverrides: overrides } = readSettings({ env, platform, swarmRoot: getSwarmRoot(env, platform, homeDir) });
  const hostOpts = { env, platform, homeDir, pluginRoot: installedPluginDir, overrides };
  const providerPaths = getProviderConfigPaths(hostOpts);
  const findBinaries = () => Object.fromEntries(PROVIDER_ORDER.map((id) => [
    id, findProviderBin(id, { env, platform, homeDir, overrides }),
  ]));
  const reportBinaries = (found) => Object.fromEntries(PROVIDER_ORDER.map((id) => [
    id, found[id].available ? { bin: found[id].bin, source: found[id].rawSource || found[id].source } : null,
  ]));
  const skipped = (id) => options["skip" + id[0].toUpperCase() + id.slice(1)];
  const selectedForInstall = (id) => options["install" + id[0].toUpperCase() + id.slice(1)] ||
    (options.installClis && (id === "claude" || id === "codex"));
  const applyMcp = options.uninstall ? removeProviderMcp : syncProviderMcp;
  const known = findBinaries();
  const selectedMcp = (id, found, preflight = false) => {
    if (skipped(id)) return false;
    if (id === "agy") return Boolean(options.setupAgyMcp);
    if (id === "claude" || id === "codex") return true;
    if (options.uninstall) return resolveProviderMcpPaths(id, hostOpts).some((file) => Boolean(lstatSafe(file)));
    return found[id].available || (preflight && selectedForInstall(id));
  };
  function updateHostMcp(id, dryRun, flavor) {
    const result = applyMcp(id, { ...hostOpts, dryRun, flavor, allTargets: Boolean(options.uninstall && id === "grok"),
      confirm: id === "agy" && options.setupAgyMcp });
    if (!result.ok) throw new Error(id + " MCP (" + result.path + "): " + result.error);
    return result;
  }
  function recordHostMcp(found) {
    for (const id of PROVIDER_ORDER.filter((id) => selectedMcp(id, found))) {
      const target = resolveProviderMcpTarget(id, { ...hostOpts, allowProbe: true });
      const preexisting = new Set(resolveProviderMcpPaths(id, hostOpts).filter((file) => Boolean(lstatSafe(file))));
      const result = updateHostMcp(id, options.dryRun === true, target.flavor);
      const existed = preexisting.has(result.path);
      if (!existed && id === "codex" && platform === "win32" && !options.dryRun && result.changed) {
        // Preserve setup's legacy line ending for a newly created config.
        // The shared writer owns the TOML structure and all existing files.
        const text = fs.readFileSync(result.path, "utf8");
        if (!text.includes("\r\n") && parseCodexSectionVerify(text)?.args[0] === mcpServerPath) {
          writeTextAtomic(result.path, text.replace(/\n/g, "\r\n"));
        }
      }
      steps.push({
        target: id + "-mcp", path: result.path, dryRun: options.dryRun,
        action: !result.changed ? "noop" : options.uninstall ? "update" : existed ? "merge" : "create",
        ...(result.backupPath ? { backupPath: result.backupPath } : {}),
      });
    }
  }

  if (options.verify) {
    let allPassed = true;

    if (!options.skipAntigravity) {
      const issues = [];
      const requiredFiles = [
        "plugin.json",
        "hooks.json",
        "hooks/swarm-hook.mjs",
        "rules/AGENTS.md",
        "lib/mcp-server.mjs",
        "scripts/delegate.mjs",
        "sidecars/board/sidecar.json",
      ];
      for (const rel of requiredFiles) {
        const p = path.join(installedPluginDir, rel);
        if (!fs.existsSync(p)) {
          issues.push(`Missing plugin file: ${p}`);
        }
      }
      const hooksJsonPath = path.join(installedPluginDir, "hooks.json");
      if (fs.existsSync(hooksJsonPath)) {
        try {
          readJsonStrict(hooksJsonPath);
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (!fs.existsSync(hostPaths.antigravityConfig)) {
        issues.push(`Missing Antigravity config: ${hostPaths.antigravityConfig}`);
      } else {
        try {
          const { data } = readJsonStrict(hostPaths.antigravityConfig);
          const pluginEntry = data.plugins?.["external-swarm"];
          if (!isPlainObject(pluginEntry) || pluginEntry.enabled === false) {
            issues.push("plugins['external-swarm'] is missing or disabled in config.json");
          }
          if (!isPlainObject(data.sidecars?.["external-swarm/board"])) {
            issues.push("sidecars['external-swarm/board'] is missing in config.json");
          }
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.antigravity = {
        ok,
        pluginDir: installedPluginDir,
        configPath: hostPaths.antigravityConfig,
        issues,
      };
    }

    if (!options.skipSkills) {
      const issues = [];
      for (const skillName of SKILL_NAMES) {
        const skillDoc = path.join(hostPaths.antigravitySkillsDir, skillName, "SKILL.md");
        if (!fs.existsSync(skillDoc)) {
          issues.push(`Missing skill doc: ${skillDoc}`);
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.skills = {
        ok,
        skillsDir: hostPaths.antigravitySkillsDir,
        issues,
      };
    }

    if (!options.skipClaude) {
      const issues = [];
      if (!fs.existsSync(hostPaths.claudeConfig)) {
        issues.push(`Missing Claude config: ${hostPaths.claudeConfig}`);
      } else {
        try {
          const { data } = readJsonStrict(hostPaths.claudeConfig);
          const entry = data.mcpServers?.external_swarm;
          if (!isPlainObject(entry) || !entry.command) {
            issues.push("mcpServers.external_swarm is missing or invalid in .claude.json");
          } else if (!Array.isArray(entry.args) || !entry.args[0] || !fs.existsSync(entry.args[0])) {
            issues.push(`Claude MCP script does not exist on disk: ${entry.args?.[0] || "(none)"}`);
          }
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.claude = {
        ok,
        configPath: hostPaths.claudeConfig,
        issues,
      };
    }

    if (!options.skipCodex) {
      const issues = [];
      if (!fs.existsSync(providerPaths.codex.mcpConfig)) {
        issues.push(`Missing Codex config: ${providerPaths.codex.mcpConfig}`);
      } else {
        try {
          const raw = fs.readFileSync(providerPaths.codex.mcpConfig, "utf8");
          const parsed = parseCodexSectionVerify(raw);
          if (!parsed?.command) {
            issues.push("Missing or invalid [mcp_servers.external_swarm] in Codex config.toml");
          } else if (!parsed.args[0] || !fs.existsSync(parsed.args[0])) {
            issues.push("Codex MCP script does not exist on disk: " + (parsed.args[0] || "(none)"));
          }
        } catch (err) {
          issues.push(err instanceof Error ? err.message : String(err));
        }
      }
      const ok = issues.length === 0;
      if (!ok) allPassed = false;
      verification.codex = {
        ok,
        configPath: providerPaths.codex.mcpConfig,
        issues,
      };
    }

    const providers = Object.fromEntries(PROVIDER_ORDER.map((id) => [
      id, { id, label: getProvider(id).label, ...known[id], mcp: getProviderMcpStatus(id, hostOpts) },
    ]));

    return {
      ok: allPassed,
      mode: "verify",
      dryRun: true,
      paths: { sourcePluginDir, installedPluginDir, ...hostPaths },
      verification,
      binaries: reportBinaries(known),
      providers,
    };
  }

  // Validate every target before installing CLIs, copying files or writing registrations.
  const agyState = !options.skipAntigravity
    ? readJsonStrict(hostPaths.antigravityConfig)
    : null;
  for (const id of PROVIDER_ORDER.filter((id) => selectedMcp(id, known, true))) {
    updateHostMcp(id, true);
  }

  if (options.uninstall) {
    if (!options.skipAntigravity) {
      const sameDir = isInPlaceDir(sourcePluginDir, installedPluginDir);
      const exists = Boolean(lstatSafe(installedPluginDir));
      if (exists && !sameDir) {
        if (!options.dryRun) {
          removeTargetPath(installedPluginDir);
        }
        steps.push({
          target: "antigravity-plugin",
          action: "remove",
          path: installedPluginDir,
          dryRun: options.dryRun,
        });
      } else {
        steps.push({
          target: "antigravity-plugin",
          action: sameDir ? "skip-self" : "noop",
          path: installedPluginDir,
          dryRun: options.dryRun,
        });
      }

      if (agyState.exists) {
        const nextAgy = { ...agyState.data };
        let changed = false;
        if (isPlainObject(nextAgy.plugins) && "external-swarm" in nextAgy.plugins) {
          nextAgy.plugins = { ...nextAgy.plugins };
          delete nextAgy.plugins["external-swarm"];
          changed = true;
        }
        if (isPlainObject(nextAgy.sidecars) && "external-swarm/board" in nextAgy.sidecars) {
          nextAgy.sidecars = { ...nextAgy.sidecars };
          delete nextAgy.sidecars["external-swarm/board"];
          changed = true;
        }
        if (changed && !options.dryRun) {
          writeJsonAtomic(hostPaths.antigravityConfig, nextAgy);
        }
        steps.push({
          target: "antigravity-config",
          action: changed ? "update" : "noop",
          path: hostPaths.antigravityConfig,
          dryRun: options.dryRun,
        });
      }
    }

    if (!options.skipSkills) {
      for (const skillName of SKILL_NAMES) {
        const srcSkill = path.join(sourcePluginDir, "skills", skillName);
        const dstSkill = path.join(hostPaths.antigravitySkillsDir, skillName);
        const sameDir = isInPlaceDir(srcSkill, dstSkill);
        const exists = Boolean(lstatSafe(dstSkill));
        if (exists && !sameDir) {
          if (!options.dryRun) {
            removeTargetPath(dstSkill);
          }
          steps.push({
            target: `skill:${skillName}`,
            action: "remove",
            path: dstSkill,
            dryRun: options.dryRun,
          });
        } else {
          steps.push({
            target: `skill:${skillName}`,
            action: sameDir ? "skip-self" : "noop",
            path: dstSkill,
            dryRun: options.dryRun,
          });
        }
      }
    }

    recordHostMcp(known);

    return {
      ok: true,
      mode: "uninstall",
      dryRun: options.dryRun,
      paths: { sourcePluginDir, installedPluginDir, ...hostPaths },
      steps,
    };
  }

  let installOk = true;
  const requestedAgents = PROVIDER_ORDER.filter(selectedForInstall);

  const execInstall =
    typeof context.execInstall === "function"
      ? context.execInstall
      : (plan) => defaultExecInstall(plan, env);

  for (const agent of requestedAgents) {
    const existing = known[agent];
    if (existing.available) {
      steps.push({
        target: `cli:${agent}`,
        action: "already-installed",
        path: existing.bin,
        source: existing.source,
        dryRun: options.dryRun,
      });
      continue;
    }

    const plan = getCliInstallPlan(agent, platform);
    if (options.dryRun) {
      steps.push({
        target: `cli:${agent}`,
        action: "install",
        command: plan.displayCommand,
        altCommand: plan.altCommand || undefined,
        authHint: plan.authHint,
        dryRun: true,
      });
      continue;
    }

    const res = execInstall(plan, { env, platform, homeDir });
    const detected = findProviderBin(agent, { env, platform, homeDir, overrides });
    if (!res?.ok) {
      installOk = false;
    }
    steps.push({
      target: `cli:${agent}`,
      action: res?.ok ? "installed" : "install-failed",
      command: plan.displayCommand,
      altCommand: plan.altCommand || undefined,
      path: detected?.bin || null,
      ok: Boolean(res?.ok),
      error: res?.ok ? undefined : res?.error || "Installation failed",
      authHint: plan.authHint,
      dryRun: false,
    });
  }

  const found = findBinaries();
  for (const id of PROVIDER_ORDER.filter((id) => selectedMcp(id, found) && !selectedMcp(id, known, true))) {
    updateHostMcp(id, true);
  }

  // Install / update mode
  if (!options.skipAntigravity) {
    const sameDir = isInPlaceDir(sourcePluginDir, installedPluginDir);
    if (!sameDir) {
      if (!options.dryRun) {
        const existingStat = lstatSafe(installedPluginDir);
        if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
          removeTargetPath(installedPluginDir);
        }
        if (options.link) {
          if (existingStat && !existingStat.isSymbolicLink() && existingStat.isDirectory()) {
            removeTargetPath(installedPluginDir);
          }
          createDirLink(sourcePluginDir, installedPluginDir, platform);
        } else {
          fs.mkdirSync(installedPluginDir, { recursive: true });
          for (const dirName of RUNTIME_DIRS) {
            const srcSub = path.join(sourcePluginDir, dirName);
            const dstSub = path.join(installedPluginDir, dirName);
            if (!fs.existsSync(srcSub)) continue;
            removeTargetPath(dstSub);
            copyFilteredDir(srcSub, dstSub);
          }
          for (const fileName of RUNTIME_FILES) {
            const srcFile = path.join(sourcePluginDir, fileName);
            const dstFile = path.join(installedPluginDir, fileName);
            if (fs.existsSync(srcFile)) {
              fs.copyFileSync(srcFile, dstFile);
            }
          }
        }
      }
      steps.push({
        target: "antigravity-plugin",
        action: options.link ? "link" : "copy",
        path: installedPluginDir,
        dryRun: options.dryRun,
      });
    } else {
      steps.push({
        target: "antigravity-plugin",
        action: "in-place",
        path: installedPluginDir,
        dryRun: options.dryRun,
      });
    }

    const nextAgy = { ...agyState.data };
    nextAgy.plugins = isPlainObject(nextAgy.plugins) ? { ...nextAgy.plugins } : {};
    const existingPlugin = isPlainObject(nextAgy.plugins["external-swarm"])
      ? nextAgy.plugins["external-swarm"]
      : {};
    nextAgy.plugins["external-swarm"] = { ...existingPlugin, enabled: true };

    nextAgy.sidecars = isPlainObject(nextAgy.sidecars) ? { ...nextAgy.sidecars } : {};
    const existingSidecar = isPlainObject(nextAgy.sidecars["external-swarm/board"])
      ? nextAgy.sidecars["external-swarm/board"]
      : {};
    nextAgy.sidecars["external-swarm/board"] = {
      ...existingSidecar,
      schemaVersion: existingSidecar.schemaVersion ?? 1,
    };

    if (!options.dryRun) {
      writeJsonAtomic(hostPaths.antigravityConfig, nextAgy);
    }
    steps.push({
      target: "antigravity-config",
      action: agyState.exists ? "merge" : "create",
      path: hostPaths.antigravityConfig,
      dryRun: options.dryRun,
    });
  }

  if (!options.skipSkills) {
    for (const skillName of SKILL_NAMES) {
      const srcSkill = path.join(sourcePluginDir, "skills", skillName);
      const dstSkill = path.join(hostPaths.antigravitySkillsDir, skillName);
      if (!fs.existsSync(srcSkill)) continue;
      if (isInPlaceDir(srcSkill, dstSkill)) {
        steps.push({
          target: `skill:${skillName}`,
          action: "in-place",
          path: dstSkill,
          dryRun: options.dryRun,
        });
        continue;
      }
      if (!options.dryRun) {
        removeTargetPath(dstSkill);
        if (options.link) {
          createDirLink(srcSkill, dstSkill, platform);
        } else {
          copyFilteredDir(srcSkill, dstSkill);
        }
      }
      steps.push({
        target: `skill:${skillName}`,
        action: options.link ? "link" : "copy",
        path: dstSkill,
        dryRun: options.dryRun,
      });
    }
  }

  recordHostMcp(found);

  return {
    ok: installOk,
    mode: "install",
    dryRun: options.dryRun,
    paths: { sourcePluginDir, installedPluginDir, ...hostPaths },
    steps,
    binaries: reportBinaries(found),
  };
}

function formatHumanSummary(report) {
  const lines = [];
  const dryTag = report.dryRun && report.mode !== "verify" ? " (dry-run)" : "";
  lines.push(`[external-swarm setup] mode=${report.mode}${dryTag} ok=${report.ok}`);

  if (report.mode === "verify") {
    for (const [name, info] of Object.entries(report.verification || {})) {
      lines.push(`- ${name}: ${info.ok ? "OK" : "FAIL"}`);
      for (const issue of info.issues || []) {
        lines.push(`    * ${issue}`);
      }
    }
  } else {
    for (const step of report.steps || []) {
      const detail = step.path || step.command || "";
      lines.push(`- ${step.target}: ${step.action}${detail ? ` -> ${detail}` : ""}`);
      if (step.error) {
        lines.push(`    * error: ${step.error}`);
      }
      if (step.action === "installed" && step.authHint) {
        lines.push(`    * next: ${step.authHint}`);
      }
    }
  }

  for (const [id, bin] of Object.entries(report.binaries || {})) {
    const mcp = report.providers?.[id]?.mcp;
    const mcpText = mcp ? "; MCP: " + (mcp.stale ? "stale" : mcp.registered ? "registered" : "not registered") : "";
    lines.push("- " + id + " binary: " + (bin ? bin.bin + " (" + bin.source + ")" : "not found") + mcpText);
  }

  return lines.join("\n");
}

function main() {
  let opts;
  try {
    opts = parseSetupArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`setup.mjs error: ${err instanceof Error ? err.message : String(err)}`);
    printSetupUsage(process.stderr);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printSetupUsage(process.stdout);
    process.exitCode = 0;
    return;
  }

  let report;
  try {
    report = runSetup(opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`setup.mjs error: ${message}`);
    }
    process.exitCode = 1;
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanSummary(report));
  }
  process.exitCode = report.ok ? 0 : 1;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  realpathSafe(process.argv[1]) === realpathSafe(fileURLToPath(import.meta.url));

if (isMainModule) {
  main();
}
