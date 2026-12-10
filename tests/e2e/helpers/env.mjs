import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..", "..", "..");
export const REAL_LIVE_PORT = 3846;

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function getRealSwarmRoots(env = process.env, homeDir = os.homedir()) {
  const roots = [
    path.join(homeDir, "AppData", "Local", "agy-external-swarm"),
    path.join(homeDir, "Library", "Application Support", "agy-external-swarm"),
    path.join(homeDir, ".local", "state", "agy-external-swarm"),
    path.join(homeDir, ".local", "share", "agy-external-swarm"),
  ];
  if (env.LOCALAPPDATA) {
    roots.push(path.join(env.LOCALAPPDATA, "agy-external-swarm"));
  }
  if (env.XDG_STATE_HOME) {
    roots.push(path.join(env.XDG_STATE_HOME, "agy-external-swarm"));
  }
  return [...new Set(roots.map((r) => path.resolve(r)))];
}

export function assertIsolatedStore(swarmDir) {
  assert.ok(typeof swarmDir === "string" && swarmDir.trim().length > 0, "swarmDir must be a non-empty path");
  const resolved = path.resolve(swarmDir);
  const norm = normalizeForCompare(resolved);
  const tmpNorm = normalizeForCompare(os.tmpdir());

  const tmpPrefix = tmpNorm.endsWith(path.sep) ? tmpNorm : tmpNorm + path.sep;
  assert.ok(
    norm.startsWith(tmpPrefix) && norm.length > tmpPrefix.length,
    `Refusing non-isolated swarmDir (must be a strict subdirectory of os.tmpdir()): ${resolved}`,
  );

  for (const realRoot of getRealSwarmRoots()) {
    assert.notEqual(
      norm,
      normalizeForCompare(realRoot),
      `Refusing to touch real swarm root: ${realRoot}`,
    );
  }
  return resolved;
}

export function isolateHostContextEnv(baseEnv) {
  const env = { ...baseEnv };
  // Keep host contexts and Grok's CLI routing, credentials and flavor out of every test sandbox.
  const hostKeys = new Set([
    "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_CONVERSATION_ID",
    "CODEX_HOME", "CODEX_THREAD_ID", "CLAUDE_CONFIG_DIR", "CLAUDE_SESSION_ID", "EXTERNAL_SWARM_HOST_CONTEXT",
    "GROK_BIN", "GROK_HOME", "GROK_BASE_URL", "GROK_MODEL", "GROK_CONFIG", "GROK_CONFIG_PATH",
    "GROK_API_KEY", "XAI_API_KEY", "EXTERNAL_SWARM_GROK_FLAVOR",
  ]);
  for (const key of Object.keys(env)) {
    if (hostKeys.has(key.toUpperCase()) || /^EXTERNAL_SWARM_UPDATE_/i.test(key)) delete env[key];
  }
  env.EXTERNAL_SWARM_HOST_CONTEXT = "0";
  env.EXTERNAL_SWARM_UPDATE_CHECK = "0";
  env.EXTERNAL_SWARM_UPDATE_NO_RESTART = "1";
  return env;
}

function stripInjectedEnv(baseEnv) {
  const env = { ...baseEnv };
  let pathVal;
  for (const key of Object.keys(env)) {
    if (/^path$/i.test(key)) {
      if (pathVal === undefined || env[key]) {
        pathVal = env[key];
      }
      delete env[key];
      continue;
    }
    if (
      key.startsWith("EXTERNAL_SWARM_") ||
      key.startsWith("ANTIGRAVITY_SIDECAR_")
    ) {
      delete env[key];
    }
  }
  if (pathVal !== undefined) {
    env.PATH = pathVal;
  }
  delete env.AGY_DELEGATION_DEPTH;
  delete env.AGY_MAX_DELEGATION_DEPTH;
  delete env.AGY_SWARM_CONSOLE_DIR;
  delete env.ANTIGRAVITY_CONFIG_DIR;
  delete env.CLAUDE_CONFIG_PATH;
  delete env.PORT;
  for (const key of ["CLAUDE_BIN", "CODEX_BIN", "AGY_BIN", "MINIMAX_BIN", "MCODE_BIN",
    "MINIMAX_DATA_DIR", "DSH_BIN", "DSH_HOME", "DSH_BASE", "KIMI_BIN", "KIMI_CODE_HOME"]) delete env[key];
  return isolateHostContextEnv(env);
}

export function removeDirBestEffort(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 120,
    });
  } catch {
    // Best-effort cleanup on Windows when transient handles linger
  }
}

/**
 * Profile A: Full config & store isolation for setup.mjs and path discovery tests.
 * Sandboxes HOME, USERPROFILE, LOCALAPPDATA, APPDATA, XDG_*, CODEX_HOME, CLAUDE_CONFIG_DIR, AGY_SWARM_CONSOLE_DIR.
 */
export function createIsolatedConfigEnv(prefix = "ext-swarm-iso-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, "home");
  const localAppData = path.join(root, "localappdata");
  const appData = path.join(root, "appdata");
  const xdgConfig = path.join(root, "xdg-config");
  const xdgState = path.join(root, "xdg-state");
  const xdgData = path.join(root, "xdg-data");
  const codexHome = path.join(home, ".codex");
  const claudeConfigDir = path.join(home, ".claude");
  const swarmDir = path.join(root, "swarm");
  const cwd = path.join(root, "workspace");
  const binDir = path.join(root, "bin");

  for (const dir of [home, localAppData, appData, xdgConfig, xdgState, xdgData, cwd, binDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  assertIsolatedStore(swarmDir);

  const env = stripInjectedEnv(process.env);
  env.HOME = home;
  env.USERPROFILE = home;
  env.LOCALAPPDATA = localAppData;
  env.APPDATA = appData;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_STATE_HOME = xdgState;
  env.XDG_DATA_HOME = xdgData;
  env.CODEX_HOME = codexHome;
  env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  env.AGY_SWARM_CONSOLE_DIR = swarmDir;

  if (process.platform === "win32") {
    const parsed = path.parse(home);
    env.HOMEDRIVE = parsed.root.replace(/\\$/, "");
    env.HOMEPATH = home.slice(env.HOMEDRIVE.length);
  }

  function seedHostConfigs({ agyConfigJson, claudeJson, codexToml } = {}) {
    if (agyConfigJson !== undefined) {
      const agyPath = path.join(home, ".gemini", "config", "config.json");
      fs.mkdirSync(path.dirname(agyPath), { recursive: true });
      fs.writeFileSync(
        agyPath,
        typeof agyConfigJson === "string" ? agyConfigJson : JSON.stringify(agyConfigJson, null, 2),
        "utf8",
      );
    }
    if (claudeJson !== undefined) {
      const claudePath = path.join(home, ".claude.json");
      fs.writeFileSync(
        claudePath,
        typeof claudeJson === "string" ? claudeJson : JSON.stringify(claudeJson, null, 2),
        "utf8",
      );
    }
    if (codexToml !== undefined) {
      const codexPath = path.join(codexHome, "config.toml");
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, String(codexToml), "utf8");
    }
  }

  return {
    root,
    home,
    localAppData,
    appData,
    xdgConfig,
    xdgState,
    xdgData,
    codexHome,
    claudeConfigDir,
    swarmDir,
    runsDir: path.join(swarmDir, "runs"),
    cwd,
    binDir,
    env,
    seedHostConfigs,
    cleanup() {
      removeDirBestEffort(root);
    },
  };
}

/**
 * Profile B: Real CLI execution isolation.
 * Preserves real HOME/USERPROFILE/LOCALAPPDATA/APPDATA so claude & codex keep provider auth & binaries,
 * while isolating AGY_SWARM_CONSOLE_DIR and clearing injected EXTERNAL_SWARM_* / ANTIGRAVITY_SIDECAR_* vars.
 */
export function createRealCliEnv(prefix = "ext-swarm-real-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const swarmDir = path.join(root, "swarm");
  const cwd = path.join(root, "workspace");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  assertIsolatedStore(swarmDir);

  const env = stripInjectedEnv(process.env);
  env.AGY_SWARM_CONSOLE_DIR = swarmDir;

  return {
    root,
    swarmDir,
    runsDir: path.join(swarmDir, "runs"),
    cwd,
    binDir,
    env,
    cleanup() {
      removeDirBestEffort(root);
    },
  };
}

/**
 * Creates an executable synthetic CLI stub (claude or codex) emitting authentic stream-json / --json lines.
 * On Windows creates <name>.cmd + <name>.impl.mjs; on POSIX creates executable <name>.
 */
export function createCliStub(dir, name, options = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const agent = options.agent || (name.toLowerCase().includes("codex") ? "codex" : "claude");
  const sessionId = options.sessionId || "11111111-2222-4333-8444-555555555555";
  const responseText = options.responseText ?? `STUB_${agent.toUpperCase()}_OK`;
  const sleepMs = Number(options.sleepMs || 0);
  const exitCode = Number(options.exitCode ?? 0);
  const stderrText = options.stderrText ?? "";
  const echoFile = options.echoFile || "";
  const writeOutputFileOnly = Boolean(options.writeOutputFileOnly);
  const emitToolEvent = Boolean(options.emitToolEvent);

  const implCode = `import fs from "node:fs";
import process from "node:process";

const CFG = ${JSON.stringify({
    agent,
    sessionId,
    responseText,
    sleepMs,
    exitCode,
    stderrText,
    echoFile,
    writeOutputFileOnly,
    emitToolEvent,
  })};

function readStdinQuick(timeoutMs = 300) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY || process.stdin.readableEnded) return resolve("");
    let data = "";
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      clearTimeout(timer);
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    process.stdin.resume();
  });
}

function getArgValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
}

async function main() {
  const argv = process.argv.slice(2);
  const stdinText = await readStdinQuick(argv.includes("-") ? 2000 : 300);
  const joinedText = [argv.join(" "), stdinText].join(" ");

  if (CFG.echoFile) {
    const record = {
      agent: CFG.agent,
      argv,
      cwd: process.cwd(),
      stdinLength: stdinText.length,
      stdinText,
      env: {
        AGY_DELEGATION_DEPTH: process.env.AGY_DELEGATION_DEPTH || "",
        AGY_SWARM_CONSOLE_DIR: process.env.AGY_SWARM_CONSOLE_DIR || "",
        EXTERNAL_SWARM_PARENT_RUN_ID: process.env.EXTERNAL_SWARM_PARENT_RUN_ID || "",
        EXTERNAL_SWARM_ROOT_RUN_ID: process.env.EXTERNAL_SWARM_ROOT_RUN_ID || "",
        EXTERNAL_SWARM_CALLER: process.env.EXTERNAL_SWARM_CALLER || "",
      },
    };
    fs.appendFileSync(CFG.echoFile, JSON.stringify(record) + "\\n", "utf8");
  }

  let effectiveSleep = CFG.sleepMs;
  const sleepMatch = joinedText.match(/__STUB_SLEEP_MS__=(\\d+)/);
  if (sleepMatch) effectiveSleep = Number(sleepMatch[1]);
  if (process.env.STUB_SLEEP_MS) effectiveSleep = Number(process.env.STUB_SLEEP_MS);

  if (effectiveSleep > 0) {
    await new Promise((r) => setTimeout(r, effectiveSleep));
  }

  if (CFG.stderrText) {
    process.stderr.write(CFG.stderrText + "\\n");
  }

  const outFile = getArgValue(argv, "-o");
  if (outFile) {
    fs.writeFileSync(outFile, CFG.responseText + "\\n", "utf8");
  }

  if (CFG.exitCode !== 0) {
    process.exit(CFG.exitCode);
  }

  const finalMsg = stdinText.length > 1000
    ? CFG.responseText + " STDIN_LEN=" + stdinText.length
    : CFG.responseText;

  if (CFG.agent === "codex") {
    console.log(JSON.stringify({ type: "thread.started", thread_id: CFG.sessionId }));
    console.log(JSON.stringify({ type: "turn.started" }));
    console.log(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "reasoning", text: "Stub reasoning step" } }));
    if (CFG.emitToolEvent) {
      console.log(JSON.stringify({ type: "item.started", item: { id: "i2", type: "command_execution", command: "echo stub" } }));
      console.log(JSON.stringify({ type: "item.completed", item: { id: "i2", type: "command_execution", command: "echo stub", exit_code: 0, aggregated_output: "stub" } }));
    }
    if (!CFG.writeOutputFileOnly) {
      console.log(JSON.stringify({ type: "item.completed", item: { id: "i3", type: "agent_message", text: finalMsg } }));
    }
    console.log(JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 12, cached_input_tokens: 0, output_tokens: 6, reasoning_output_tokens: 2 },
    }));
  } else {
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: CFG.sessionId }));
    const content = [{ type: "thinking", thinking: "Stub thinking step" }];
    if (CFG.emitToolEvent) {
      content.push({ type: "tool_use", name: "Read", input: { file_path: "stub.txt" } });
    }
    content.push({ type: "text", text: finalMsg });
    console.log(JSON.stringify({
      type: "assistant",
      session_id: CFG.sessionId,
      message: { model: "claude-stub-model", content },
    }));
    console.log(JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      session_id: CFG.sessionId,
      result: finalMsg,
      total_cost_usd: 0.001,
      usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 5 },
    }));
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
`;

  return createNodeCliShim(dir, name, implCode);
}

export function createNodeCliShim(dir, name, source) {
  const win = process.platform === "win32";
  const base = win ? name.replace(/\.(cmd|bat|exe)$/i, "") : name;
  const implPath = path.join(dir, `${base}.impl.mjs`);
  fs.writeFileSync(implPath, source, "utf8");
  if (win) {
    const cmdPath = path.join(dir, `${base}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${implPath}" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }

  const binPath = path.join(dir, name);
  // A shebang interpreter cannot be a Node path containing spaces.
  const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  fs.writeFileSync(binPath, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(implPath)} "$@"\n`, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}
