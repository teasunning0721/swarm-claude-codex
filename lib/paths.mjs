import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isWindowsPathLike(value) {
  const s = String(value || "");
  return /^[A-Za-z]:(?:[\\/]|$)|^\\\\/.test(s) || s.includes("\\");
}

function pathImplFor(platform, basePath = "") {
  const raw = String(basePath || "");
  if (isWindowsPathLike(raw)) {
    return path.win32;
  }
  if (raw.startsWith("/")) {
    return path.posix;
  }
  return platform === "win32" ? path.win32 : path.posix;
}

function tryRealpathExact(candidate) {
  if (typeof fs.realpathSync.native === "function") {
    try {
      return fs.realpathSync.native(candidate);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return null;
      }
    }
  }
  try {
    return fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

export function realpathNativeSafe(targetPath) {
  if (!targetPath) return "";
  const resolved = path.resolve(String(targetPath));
  const direct = tryRealpathExact(resolved);
  if (direct) return direct;

  const missingParts = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
    const ancestorReal = tryRealpathExact(cursor);
    if (ancestorReal) {
      return path.join(ancestorReal, ...missingParts);
    }
  }
}

function joinForDir(basePath, platform, ...segments) {
  return pathImplFor(platform, basePath).join(basePath, ...segments);
}

function resolveOverridePath(rawPath, platform) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (isWindowsPathLike(trimmed)) {
    return path.win32.resolve(trimmed);
  }
  if (trimmed.startsWith("/")) {
    return path.posix.resolve(trimmed);
  }
  return pathImplFor(platform).resolve(trimmed);
}

export function getPluginRoot() {
  return path.resolve(__dirname, "..");
}

export function getSwarmRoot(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  const override = resolveOverridePath(env?.AGY_SWARM_CONSOLE_DIR, platform);
  if (override) {
    return override;
  }

  const home = String(homeDir || os.homedir());
  if (platform === "win32") {
    const localAppData =
      String(env?.LOCALAPPDATA || "").trim() ||
      joinForDir(home, platform, "AppData", "Local");
    return joinForDir(localAppData, platform, "agy-external-swarm");
  }

  if (platform === "darwin") {
    return joinForDir(home, platform, "Library", "Application Support", "agy-external-swarm");
  }

  const xdgState =
    String(env?.XDG_STATE_HOME || "").trim() ||
    joinForDir(home, platform, ".local", "state");
  return joinForDir(xdgState, platform, "agy-external-swarm");
}

export function getRunsDir(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  const root = getSwarmRoot(env, platform, homeDir);
  return joinForDir(root, platform, "runs");
}

export function getSettingsPath(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  const root = getSwarmRoot(env, platform, homeDir);
  return joinForDir(root, platform, "settings.json");
}

export function getHostConfigPaths(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  const home = String(homeDir || os.homedir());
  const geminiConfigDir =
    resolveOverridePath(env?.ANTIGRAVITY_CONFIG_DIR, platform) ||
    joinForDir(home, platform, ".gemini", "config");
  const claudeConfigOverride = resolveOverridePath(env?.CLAUDE_CONFIG_PATH, platform);
  const codexHome =
    resolveOverridePath(env?.CODEX_HOME, platform) ||
    joinForDir(home, platform, ".codex");

  return {
    antigravityConfig: joinForDir(geminiConfigDir, platform, "config.json"),
    antigravityPluginsDir: joinForDir(geminiConfigDir, platform, "plugins"),
    antigravitySkillsDir: joinForDir(geminiConfigDir, platform, "skills"),
    claudeConfig: claudeConfigOverride || joinForDir(home, platform, ".claude.json"),
    codexConfig: joinForDir(codexHome, platform, "config.toml"),
  };
}

export function isStaleRootCodexExe(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  return normalized.endsWith("/openai/codex/bin/codex.exe");
}

export function needsShellForBin(binPath, platform = process.platform) {
  return platform === "win32" && /\.(cmd|bat)$/i.test(String(binPath || "").trim());
}

function isExecutableFile(filePath, platform) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32" && process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function newestExistingFile(candidates, platform) {
  const existing = [];
  for (const filePath of candidates) {
    if (!isExecutableFile(filePath, platform)) continue;
    try {
      const st = fs.statSync(filePath);
      existing.push({ filePath, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore inaccessible candidate paths.
    }
  }
  existing.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.filePath.localeCompare(a.filePath);
  });
  return existing[0]?.filePath || "";
}

function splitPathEnv(rawPath, platform) {
  const raw = String(rawPath || "");
  if (!raw) return [];
  if (platform === "win32") {
    return raw.split(";");
  }
  // Do not split Windows drive prefixes (e.g. "C:\" or "C:/") when tests
  // simulate POSIX platforms on a Windows host with temp directories.
  const parts = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== ":") continue;
    const isWinDrive =
      i >= 1 &&
      (i === 1 || raw[i - 2] === ":") &&
      /[A-Za-z]/.test(raw[i - 1]) &&
      (raw[i + 1] === "\\" || raw[i + 1] === "/");
    if (isWinDrive) continue;
    parts.push(raw.slice(start, i));
    start = i + 1;
  }
  parts.push(raw.slice(start));
  return parts;
}

function getPathEnvValue(env) {
  const direct = [env?.PATH, env?.Path, env?.path].find(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
  if (direct) return direct;
  if (env && typeof env === "object") {
    for (const [k, v] of Object.entries(env)) {
      if (/^path$/i.test(k) && typeof v === "string" && v.trim().length > 0) {
        return v;
      }
    }
  }
  return "";
}

function findOnPath(exeNames, env, platform, shouldSkip) {
  const rawPath = getPathEnvValue(env);
  for (const rawDir of splitPathEnv(rawPath, platform)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const exeName of exeNames) {
      const candidate = joinForDir(dir, platform, exeName);
      if (shouldSkip && shouldSkip(candidate)) continue;
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return "";
}

function safeReaddir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function getWinLocalAppData(env, homeDir) {
  return (
    String(env?.LOCALAPPDATA || "").trim() ||
    joinForDir(homeDir, "win32", "AppData", "Local")
  );
}

function getWinAppData(env, homeDir) {
  return (
    String(env?.APPDATA || "").trim() ||
    joinForDir(homeDir, "win32", "AppData", "Roaming")
  );
}

export function findClaudeBin(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  opts = {},
) {
  const override = String(env?.CLAUDE_BIN || "").trim();
  if (override) {
    return isExecutableFile(override, platform)
      ? { bin: override, source: "env" }
      : null;
  }

  const exeNames =
    platform === "win32"
      ? ["claude.exe", "claude.cmd", "claude.bat"]
      : ["claude"];
  const fromPath = findOnPath(exeNames, env, platform);
  if (fromPath) {
    return { bin: fromPath, source: "path" };
  }

  if (opts.skipFallbacks) {
    return null;
  }

  const home = String(homeDir || os.homedir());

  if (platform === "win32") {
    const localAppData = getWinLocalAppData(env, home);
    const appData = getWinAppData(env, home);

    const packagesDir = joinForDir(localAppData, "win32", "Packages");
    const storeCandidates = [];
    for (const pkgEntry of safeReaddir(packagesDir)) {
      if (!pkgEntry.isDirectory() || !pkgEntry.name.startsWith("Claude_")) continue;
      const ccRoot = joinForDir(
        packagesDir,
        "win32",
        pkgEntry.name,
        "LocalCache",
        "Roaming",
        "Claude",
        "claude-code",
      );
      for (const verEntry of safeReaddir(ccRoot)) {
        if (verEntry.isDirectory()) {
          storeCandidates.push(joinForDir(ccRoot, "win32", verEntry.name, "claude.exe"));
        }
      }
    }
    const storeBin = newestExistingFile(storeCandidates, platform);
    if (storeBin) {
      return { bin: storeBin, source: "windows-store" };
    }

    const fallbacks = [
      joinForDir(home, "win32", ".local", "bin", "claude.exe"),
      joinForDir(home, "win32", ".local", "bin", "claude.cmd"),
      joinForDir(localAppData, "win32", "Programs", "claude", "claude.exe"),
      joinForDir(localAppData, "win32", "AnthropicClaude", "claude.exe"),
      joinForDir(appData, "win32", "npm", "claude.cmd"),
    ];
    for (const candidate of fallbacks) {
      if (isExecutableFile(candidate, platform)) {
        return { bin: candidate, source: "fallback" };
      }
    }
    return null;
  }

  const systemDirs = Array.isArray(opts.systemDirs)
    ? opts.systemDirs
    : platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin", "/Applications/Claude.app/Contents/Helpers"]
      : ["/usr/local/bin", "/usr/bin"];

  const posixFallbacks = [
    joinForDir(home, platform, ".local", "bin", "claude"),
    joinForDir(home, platform, ".npm-global", "bin", "claude"),
    ...systemDirs.map((dir) => joinForDir(dir, platform, "claude")),
  ];
  for (const candidate of posixFallbacks) {
    if (isExecutableFile(candidate, platform)) {
      return { bin: candidate, source: "fallback" };
    }
  }

  return null;
}

export function findCodexBin(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  opts = {},
) {
  const override = String(env?.CODEX_BIN || "").trim();
  if (override) {
    return isExecutableFile(override, platform)
      ? { bin: override, source: "env" }
      : null;
  }

  const home = String(homeDir || os.homedir());

  if (platform === "win32" && !opts.skipFallbacks) {
    const localAppData = getWinLocalAppData(env, home);

    // Desktop Codex places updated builds under OpenAI\Codex\bin\<hash>\codex.exe
    // while leaving a stale root OpenAI\Codex\bin\codex.exe and non-codex hash dirs.
    const desktopBinRoot = joinForDir(localAppData, "win32", "OpenAI", "Codex", "bin");
    const desktopCandidates = [];
    for (const entry of safeReaddir(desktopBinRoot)) {
      if (entry.isDirectory()) {
        desktopCandidates.push(
          joinForDir(desktopBinRoot, "win32", entry.name, "codex.exe"),
        );
      }
    }
    const desktopBin = newestExistingFile(desktopCandidates, platform);
    if (desktopBin) {
      return { bin: desktopBin, source: "codex-desktop" };
    }

    // Windows Store Codex hash subdirectories.
    const packagesDir = joinForDir(localAppData, "win32", "Packages");
    const storeSubdirCandidates = [];
    const storeRootCandidates = [];
    for (const pkgEntry of safeReaddir(packagesDir)) {
      if (!pkgEntry.isDirectory() || !pkgEntry.name.startsWith("OpenAI.Codex_")) continue;
      const pkgBinRoot = joinForDir(
        packagesDir,
        "win32",
        pkgEntry.name,
        "LocalCache",
        "Local",
        "OpenAI",
        "Codex",
        "bin",
      );
      for (const entry of safeReaddir(pkgBinRoot)) {
        if (entry.isDirectory()) {
          storeSubdirCandidates.push(joinForDir(pkgBinRoot, "win32", entry.name, "codex.exe"));
        }
      }
      storeRootCandidates.push(joinForDir(pkgBinRoot, "win32", "codex.exe"));
    }
    const storeSubdirBin = newestExistingFile(storeSubdirCandidates, platform);
    if (storeSubdirBin) {
      return { bin: storeSubdirBin, source: "windows-store" };
    }

    const exeNames = ["codex.exe", "codex.cmd", "codex.bat"];
    const fromPath = findOnPath(exeNames, env, platform, isStaleRootCodexExe);
    if (fromPath) {
      return { bin: fromPath, source: "path" };
    }

    const appData = getWinAppData(env, home);
    const fallbacks = [
      joinForDir(appData, "win32", "npm", "codex.cmd"),
      joinForDir(appData, "win32", "npm", "codex.exe"),
      joinForDir(home, "win32", ".local", "bin", "codex.exe"),
      joinForDir(home, "win32", ".local", "bin", "codex.cmd"),
      joinForDir(localAppData, "win32", "Programs", "codex", "codex.exe"),
    ];
    for (const candidate of fallbacks) {
      if (isExecutableFile(candidate, platform)) {
        return { bin: candidate, source: "fallback" };
      }
    }

    const storeRootBin = newestExistingFile(storeRootCandidates, platform);
    if (storeRootBin) {
      return { bin: storeRootBin, source: "windows-store" };
    }
    return null;
  }

  const exeNames =
    platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat"] : ["codex"];
  const fromPath = findOnPath(
    exeNames,
    env,
    platform,
    platform === "win32" ? isStaleRootCodexExe : null,
  );
  if (fromPath) {
    return { bin: fromPath, source: "path" };
  }

  if (opts.skipFallbacks) {
    return null;
  }

  const systemDirs = Array.isArray(opts.systemDirs)
    ? opts.systemDirs
    : platform === "darwin"
      ? [
          "/Applications/Codex.app/Contents/Resources",
          "/Applications/Codex.app/Contents/MacOS",
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ]
      : ["/usr/local/bin", "/usr/bin"];

  const posixFallbacks = [
    joinForDir(home, platform, ".local", "bin", "codex"),
    joinForDir(home, platform, ".npm-global", "bin", "codex"),
    joinForDir(home, platform, ".cargo", "bin", "codex"),
    ...(platform === "darwin"
      ? [joinForDir(home, platform, "Applications", "Codex.app", "Contents", "Resources", "codex")]
      : []),
    ...systemDirs.map((dir) => joinForDir(dir, platform, "codex")),
  ];

  for (const candidate of posixFallbacks) {
    if (isExecutableFile(candidate, platform)) {
      return { bin: candidate, source: "fallback" };
    }
  }

  return null;
}
