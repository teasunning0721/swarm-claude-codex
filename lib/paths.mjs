import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { getProvider } from "./providers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isWindowsPathLike(value) {
  const s = String(value || "");
  return /^[A-Za-z]:(?:[\\/]|$)|^\\\\/.test(s) || s.includes("\\");
}

function pathImplFor(platform, basePath = "") {
  const raw = String(basePath || "");
  if (raw.startsWith("/")) {
    return path.posix;
  }
  if (isWindowsPathLike(raw)) {
    return path.win32;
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

export function joinForDir(basePath, platform, ...segments) {
  return pathImplFor(platform, basePath).join(basePath, ...segments);
}

function resolveOverridePath(rawPath, platform) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    return path.posix.resolve(trimmed);
  }
  if (isWindowsPathLike(trimmed)) {
    return path.win32.resolve(trimmed);
  }
  return pathImplFor(platform).resolve(trimmed);
}

export function getPluginRoot() {
  return path.resolve(__dirname, "..");
}

export function resolveHomeDir(env = process.env, platform = process.platform) {
  return (platform === "win32" ? env?.USERPROFILE || env?.HOME : env?.HOME || env?.USERPROFILE) || os.homedir();
}

export function getSwarmRoot(
  env = process.env,
  platform = process.platform,
  homeDir = resolveHomeDir(env, platform),
) {
  const override = resolveOverridePath(env?.AGY_SWARM_CONSOLE_DIR, platform);
  if (override) {
    return override;
  }

  const home = String(homeDir || resolveHomeDir(env, platform));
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
  homeDir = resolveHomeDir(env, platform),
) {
  const root = getSwarmRoot(env, platform, homeDir);
  return joinForDir(root, platform, "runs");
}

export function getSettingsPath(
  env = process.env,
  platform = process.platform,
  homeDir = resolveHomeDir(env, platform),
) {
  const root = getSwarmRoot(env, platform, homeDir);
  return joinForDir(root, platform, "settings.json");
}

export function getHostConfigPaths(
  env = process.env,
  platform = process.platform,
  homeDir = resolveHomeDir(env, platform),
) {
  const home = String(homeDir || resolveHomeDir(env, platform));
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
  if (process.platform !== "win32") return raw.split(":");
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

export function getProviderConfigPaths({
  env = process.env, platform = process.platform, homeDir = resolveHomeDir(env, platform), overrides = {},
} = {}) {
  const host = getHostConfigPaths(env, platform, homeDir);
  const { antigravityConfig, claudeConfig } = host;
  const antigravityConfigDir = pathImplFor(platform, antigravityConfig).dirname(antigravityConfig);
  const fromHome = (...parts) => joinForDir(homeDir || resolveHomeDir(env, platform), platform, ...parts);
  const providerHome = (id, ...parts) => {
    const override = overrides?.[id]?.homeDir;
    if (typeof override === "string" && override.trim()) return override;
    return (id === "agy" ? "" : resolveOverridePath(env?.[getProvider(id).envHomeVar], platform)) ||
      fromHome(...parts);
  };
  const join = (base, name) => joinForDir(base, platform, name);
  const claude = providerHome("claude", ".claude");
  const codex = providerHome("codex", ".codex");
  const agy = providerHome("agy", ".gemini", "antigravity-cli");
  const minimax = providerHome("minimax", ".minimax");
  const dsh = providerHome("dsh", ".dsh");
  const kimi = providerHome("kimi", ".kimi-code");
  const grok = providerHome("grok", ".grok");
  const grokConfig = join(grok, "config.toml");
  const codexConfig = join(codex, "config.toml");
  const dshConfig = join(dsh, "cordis.patch.yml");
  return {
    antigravityConfigDir,
    claude: { configDir: claude, settingsFile: join(claude, "settings.json"), mcpConfig: claudeConfig, dataDir: claude },
    codex: { homeDir: codex, configFile: codexConfig, mcpConfig: codexConfig, dataDir: codex },
    agy: { configDir: agy, settingsFile: join(agy, "settings.json"), mcpConfig: join(antigravityConfigDir, "mcp_config.json"), dataDir: agy },
    minimax: { dataDir: minimax, configFile: join(minimax, "config.yaml"), mcpConfig: join(minimax, "mcp.json") },
    dsh: { homeDir: dsh, configFile: dshConfig, mcpConfig: dshConfig, profilesDir: join(dsh, "profiles") },
    grok: { homeDir: grok, config: grokConfig, configFile: grokConfig, mcpConfig: grokConfig,
      cliUserSettings: fromHome(".grok", "user-settings.json") },
    kimi: { homeDir: kimi, configFile: join(kimi, "config.toml"), mcpConfig: join(kimi, "mcp.json"), dataDir: kimi },
  };
}

export function deriveDshBaseFromBin(binPath) {
  return typeof binPath === "string"
    ? binPath.match(/^((?:.*[\\/])?node_modules[\\/]@deepseek-ai)[\\/]dsh[\\/].+/i)?.[1] ?? null
    : null;
}

function isNodeEntry(bin) {
  return /\.(?:js|mjs)$/i.test(bin);
}

function isRunnable(bin, platform) {
  if (!isNodeEntry(bin)) return isExecutableFile(bin, platform);
  try {
    return fs.statSync(bin).isFile();
  } catch {
    return false;
  }
}

function npmModuleDirs(prefix, platform) {
  return prefix ? [
    joinForDir(prefix, platform, "node_modules"),
    ...(platform === "win32" ? [] : [joinForDir(prefix, platform, "lib", "node_modules")]),
  ] : [];
}

function npmNodeEntry(id, moduleDirs, platform) {
  for (const modules of new Set(moduleDirs)) {
    const packageDir = joinForDir(modules, platform, ...getProvider(id).installHint.npm.split("/"));
    const candidates = id === "grok" ? ["bin/grok.js", "bin/grok.mjs", "dist/cli.js"]
      : id === "dsh" ? ["lib/bin.js"] : ["dist/cli.js", "bin/mcode.js", "lib/bin.js", "dist/index.js"];
    if (id === "minimax" || id === "grok") {
      try {
        const manifest = joinForDir(packageDir, platform, "package.json");
        const st = fs.statSync(manifest);
        if (st.isFile() && st.size <= 128 * 1024) {
          const { bin } = JSON.parse(fs.readFileSync(manifest, "utf8"));
          const entry = typeof bin === "string" ? bin : bin?.[getProvider(id).binNames[0]];
          if (typeof entry === "string") {
            const impl = pathImplFor(platform, packageDir);
            const relative = impl.relative(packageDir, impl.resolve(packageDir, entry));
            if (relative && !impl.isAbsolute(relative) && !/^\.\.(?:[\\/]|$)/.test(relative)) {
              candidates.unshift(relative);
            }
          }
        }
      } catch {
        // An absent or unreadable manifest does not rule out a known entry.
      }
    }
    for (const entry of candidates) {
      const bin = joinForDir(packageDir, platform, entry);
      if (isNodeEntry(bin) && isRunnable(bin, platform)) return bin;
    }
  }
  return null;
}

export function findProviderBin(agentId, {
  env = process.env, platform = process.platform, homeDir = resolveHomeDir(env, platform),
  overrides = {}, skipFallbacks = false, systemDirs,
} = {}) {
  const unavailable = { available: false, bin: null, source: null, runtime: null };
  const provider = getProvider(agentId);
  if (!provider) return unavailable;
  const { id, envBinVars, binNames: [name] } = provider;
  const found = (bin, source, extra = {}) => ({
    available: true, bin, source, runtime: isNodeEntry(bin) ? "node" : null,
    ...(id === "dsh" ? { dshBase: deriveDshBaseFromBin(bin) } : {}),
    ...extra,
  });
  const override = overrides?.[id]?.bin;
  const trimmed = typeof override === "string" ? override.trim() : "";
  if (trimmed) {
    try {
      if (!fs.lstatSync(trimmed).isFile()) return unavailable;
      if (platform === "win32" && !/\.(?:exe|cmd|bat|js|mjs)$/i.test(trimmed)) return unavailable;
      return isRunnable(trimmed, platform) ? found(trimmed, "override") : unavailable;
    } catch {
      return unavailable;
    }
  }
  if (id === "claude" || id === "codex") {
    const envBin = String(env?.[envBinVars[0]] || "").trim();
    if (isNodeEntry(envBin) && isRunnable(envBin, platform)) return found(envBin, "env", { rawSource: "env" });
    const finder = id === "claude" ? findClaudeBin : findCodexBin;
    const result = finder(env, platform, homeDir, { skipFallbacks, systemDirs });
    if (!result) return unavailable;
    const rawSource = result.source;
    return found(result.bin, ["env", "path"].includes(rawSource) ? rawSource : "fallback", { rawSource });
  }
  for (const key of envBinVars) {
    const bin = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (bin) return isRunnable(bin, platform) ? found(bin, "env") : unavailable;
  }

  const pathDirs = splitPathEnv(getPathEnvValue(env), platform)
    .map((dir) => dir.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const win = platform === "win32";
  const home = homeDir || resolveHomeDir(env, platform);
  const explicitPrefix = String(env?.npm_config_prefix || "").trim();
  const globalPrefixes = skipFallbacks ? [] : [
    ...(win ? [joinForDir(getWinAppData(env, home), platform, "npm")] : []),
    joinForDir(home, platform, ".npm-global"),
    path.dirname(process.execPath),
    ...(!win ? ["/usr/local", "/opt/homebrew"] : []),
  ];
  const globalModules = () => [explicitPrefix, ...globalPrefixes].flatMap((prefix) => npmModuleDirs(prefix, platform));
  const nearbyModules = (dir) => [
    joinForDir(dir, platform, "node_modules"),
    ...npmModuleDirs(pathImplFor(platform, dir).dirname(dir), platform),
  ];
  if (id === "minimax") {
    const bin = npmNodeEntry(id, globalModules(), platform);
    if (bin) {
      const onPath = pathDirs.some((dir) => nearbyModules(dir).some((modules) =>
        pathImplFor(platform, modules).relative(modules, bin).startsWith("@minimax-ai"),
      ));
      return found(bin, onPath ? "path" : "fallback");
    }
    if (skipFallbacks) {
      const pathEntry = npmNodeEntry(id, pathDirs.flatMap(nearbyModules), platform);
      if (pathEntry) return found(pathEntry, "path");
    }
  }

  const exeNames = win
    ? id === "minimax" ? ["mcode.cmd", "mcode.exe", "mcode.bat", "mcode"]
      : [name + ".exe", name + ".cmd", name + ".bat", ...(id === "agy" ? [] : [name])]
    : [name];
  for (const dir of pathDirs) {
    for (const exe of exeNames) {
      const bin = joinForDir(dir, platform, exe);
      if (!isRunnable(bin, platform)) continue;
      if ((id === "minimax" || id === "dsh") && /\.cmd$/i.test(bin)) {
        const entry = npmNodeEntry(id, nearbyModules(dir), platform);
        if (entry) return found(entry, "path");
      }
      return found(bin, "path");
    }
  }
  if (skipFallbacks) return unavailable;
  const paths = getProviderConfigPaths({ env, platform, homeDir: home, overrides });
  const localBin = joinForDir(home, platform, ".local", "bin");
  const posixSystemDirs = systemDirs ?? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  const fallbackDirs = {
    agy: [
      ...(win ? [joinForDir(getWinLocalAppData(env, home), platform, "agy", "bin")] : []),
      localBin, ...(!win ? posixSystemDirs : []),
    ],
    minimax: [joinForDir(paths.minimax.dataDir, platform, "bin")],
    grok: [joinForDir(paths.grok.homeDir, platform, "bin"), joinForDir(home, platform, ".grok", "bin"),
      ...(!win ? posixSystemDirs : [])],
    kimi: [joinForDir(paths.kimi.homeDir, platform, "bin"), localBin, ...(!win ? posixSystemDirs : [])],
  };
  if (id === "dsh") {
    const bin = npmNodeEntry(id, globalModules(), platform);
    return bin ? found(bin, "fallback") : unavailable;
  }
  for (const dir of new Set(fallbackDirs[id])) {
    for (const exe of exeNames) {
      const bin = joinForDir(dir, platform, exe);
      if (isRunnable(bin, platform)) return found(bin, "fallback");
    }
  }
  if (id === "grok") {
    for (const prefix of [explicitPrefix, ...globalPrefixes].filter(Boolean)) {
      const dir = win ? prefix : joinForDir(prefix, platform, "bin");
      for (const exe of exeNames) {
        const bin = joinForDir(dir, platform, exe);
        if (isRunnable(bin, platform)) return found(bin, "fallback");
      }
    }
    const bin = npmNodeEntry(id, globalModules(), platform);
    if (bin) return found(bin, "fallback");
  }
  return unavailable;
}

export function buildSanitizedProbeEnv(env = process.env) {
  const out = {};
  for (const key of [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "ComSpec",
    "WINDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    if (env && env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

export function quoteCmdBin(bin) {
  const s = String(bin);
  if (/[\r\n\0"]/.test(s)) {
    throw new Error(
      "Executable path contains unsupported characters for Windows .cmd/.bat shim.",
    );
  }
  return `"${s}"`;
}
