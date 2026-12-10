import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const UPDATE_BOOTSTRAP_FILES = Object.freeze(["sidecars/board/main.mjs", "lib/update-recovery.mjs"]);
export const UPDATE_LOCK_STALE_MS = 180_000;

function pathFor(value, platform) {
  if (value.startsWith("/")) return path.posix;
  return /^[A-Za-z]:(?:[\\/]|$)|^\\\\/.test(value) || value.includes("\\") || platform === "win32"
    ? path.win32 : path.posix;
}

export function resolveSwarmRootStandalone(env = process.env, platform = process.platform, homeDir) {
  const override = String(env.AGY_SWARM_CONSOLE_DIR || "").trim();
  if (override) return pathFor(override, platform).resolve(override);
  const home = String(homeDir || (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir());
  const join = (base, ...parts) => pathFor(base, platform).join(base, ...parts);
  const base = platform === "win32"
    ? String(env.LOCALAPPDATA || "").trim() || join(home, "AppData", "Local")
    : platform === "darwin"
      ? join(home, "Library", "Application Support")
      : String(env.XDG_STATE_HOME || "").trim() || join(home, ".local", "state");
  return join(base, "agy-external-swarm");
}

export function realpathNative(target) {
  const resolved = path.resolve(target);
  if (typeof fs.realpathSync.native === "function") {
    try {
      return fs.realpathSync.native(resolved);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw err;
    }
  }
  try {
    return fs.realpathSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw err;
    return resolved;
  }
}

export function isStrictlyInside(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

// Use the same portable path grammar for archive names and journal replay.
export function safeRelativeParts(rel) {
  if (typeof rel !== "string" || /[\x00-\x1f\\:*?"<>|\x7f]/.test(rel)) throw new Error("Unsafe update path");
  const parts = rel.split("/");
  if (parts.some((part) => !part || /[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part))) {
    throw new Error("Unsafe update path: " + rel);
  }
  return parts;
}

export function safeUpdatePath(root, rel) {
  const parts = safeRelativeParts(rel);
  const target = path.resolve(root, ...parts);
  if (!isStrictlyInside(root, target)) throw new Error("Update path escapes its root");
  let cursor = root;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink() || (index < parts.length - 1 && !st.isDirectory())) {
      throw new Error("Unsafe filesystem entry: " + rel);
    }
  }
  return target;
}

export function retryUpdateIo(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (process.platform !== "win32" || attempt >= 5 || !["EBUSY", "EPERM", "EACCES"].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt);
    }
  }
}

export function replaceUpdateFile(source, target, { atomicWorkDir } = {}) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (atomicWorkDir) {
    // On the same volume, keep the launcher and recovery module loadable
    // even if the updater dies between write-ahead steps.
    const scratch = fs.mkdtempSync(path.join(atomicWorkDir, "replace-"));
    try {
      const next = path.join(scratch, "next");
      retryUpdateIo(() => fs.copyFileSync(source, next));
      try {
        retryUpdateIo(() => fs.renameSync(next, target));
        return;
      } catch (err) {
        if (err.code !== "EXDEV") throw err;
        // A cross-volume install cannot rename from the state directory.
      }
    } finally {
      retryUpdateIo(() => fs.rmSync(scratch, { recursive: true, force: true }));
    }
  }
  // Unlink first: copying over an existing hard link could write outside the tree.
  retryUpdateIo(() => {
    fs.rmSync(target, { force: true });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  });
}

export function pruneUpdateDirs(root, dir) {
  while (isStrictlyInside(root, dir)) {
    try {
      retryUpdateIo(() => fs.rmdirSync(dir));
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
      if (err.code !== "ENOENT") break;
    }
    dir = path.dirname(dir);
  }
}

export function removeUpdateFile(root, target) {
  retryUpdateIo(() => fs.rmSync(target, { force: true }));
  pruneUpdateDirs(root, path.dirname(target));
}

export function rollbackUpdateJournal(journalPath, {
  updateRoot = path.dirname(journalPath), pluginRoot, recoveredOnBoot = false,
} = {}) {
  let journal;
  try {
    if (!fs.lstatSync(journalPath).isFile()) return { recovered: false, reason: "none" };
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch {
    return { recovered: false, reason: "none" };
  }
  if (!journal || typeof journal.state !== "string") return { recovered: false, reason: "none" };
  if (journal.state !== "applying") return { recovered: false, state: journal.state };
  if (!["pluginRoot", "backupDir"].every((key) => typeof journal[key] === "string" && path.isAbsolute(journal[key])) ||
      !Array.isArray(journal.written) || !Array.isArray(journal.deleted)) return { recovered: false, reason: "none" };
  if (recoveredOnBoot && hasLiveUpdateOwner(path.dirname(updateRoot))) {
    return { recovered: false, reason: "update_in_progress" };
  }

  const root = realpathNative(updateRoot);
  const journalDir = realpathNative(path.dirname(journalPath));
  if (fs.lstatSync(updateRoot).isSymbolicLink() ||
      path.relative(root, journalDir) !== "") throw new Error("Invalid update journal root");
  const backupStat = fs.lstatSync(journal.backupDir);
  const backupResolved = path.resolve(journal.backupDir);
  const backupParent = realpathNative(path.dirname(backupResolved));
  const backup = realpathNative(backupResolved);
  const recordedPlugin = realpathNative(journal.pluginRoot);
  const target = pluginRoot ? realpathNative(pluginRoot) : recordedPlugin;
  if (backupStat.isSymbolicLink() || !backupStat.isDirectory() ||
      !isStrictlyInside(root, path.join(backupParent, path.basename(backupResolved))) ||
      !isStrictlyInside(root, backup) ||
      path.relative(target, recordedPlugin) || !path.relative(root, target) ||
      isStrictlyInside(root, target) || isStrictlyInside(target, root)) {
    throw new Error("Invalid update recovery paths");
  }

  // Validate the entire journal before touching any path. A missing backup is
  // permitted only for a write-ahead record that created a new file.
  const entry = (rel, deleted) => {
    const original = safeUpdatePath(backup, rel);
    const destination = safeUpdatePath(target, rel);
    const saved = fs.lstatSync(original, { throwIfNoEntry: false });
    const current = fs.lstatSync(destination, { throwIfNoEntry: false });
    if ((saved && !saved.isFile()) || (deleted && !saved) || (current && !current.isFile())) {
      throw new Error("Invalid rollback entry: " + rel);
    }
    return { rel, original, destination, restore: Boolean(saved), current: Boolean(current) };
  };
  const plan = [
    ...[...journal.written].reverse().map((rel) => entry(rel, false)),
    ...journal.deleted.map((rel) => entry(rel, true)),
  ];
  let restoredCount = 0;
  let removedCount = 0;
  for (const { rel, original, destination, restore, current } of plan) {
    if (restore) {
      const atomicWorkDir = UPDATE_BOOTSTRAP_FILES.includes(rel) ? root : undefined;
      replaceUpdateFile(original, destination, { atomicWorkDir });
      restoredCount++;
    } else {
      removeUpdateFile(target, destination);
      if (current) removedCount++;
    }
  }
  const scratch = fs.mkdtempSync(path.join(root, "recovery-"));
  const temp = path.join(scratch, "journal.json");
  const canonicalJournalPath = path.join(root, path.basename(journalPath));
  try {
    fs.writeFileSync(temp, JSON.stringify({
      ...journal, state: "rolled_back", rolledBackAt: new Date().toISOString(), recoveredOnBoot,
    }, null, 2), { mode: 0o600 });
    retryUpdateIo(() => fs.renameSync(temp, canonicalJournalPath));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (typeof journal.stagingDir === "string" && path.isAbsolute(journal.stagingDir)) {
    const stagingResolved = path.resolve(journal.stagingDir);
    const stagingStat = fs.lstatSync(stagingResolved, { throwIfNoEntry: false });
    if (stagingStat && !stagingStat.isSymbolicLink() && stagingStat.isDirectory()) {
      const staging = realpathNative(stagingResolved);
      if (path.basename(staging).startsWith("staging-") &&
          path.relative(root, path.dirname(staging)) === "" &&
          isStrictlyInside(root, staging)) {
        try { retryUpdateIo(() => fs.rmSync(staging, { recursive: true, force: true })); }
        catch { /* rollback is committed; a busy staging directory does not undo it */ }
      }
    }
  }
  return { recovered: true, from: journal.from, to: journal.to, restoredCount, removedCount };
}

function hasLiveUpdateOwner(stateRoot) {
  try {
    const lockPath = path.join(stateRoot, "update.lock");
    const stat = fs.lstatSync(lockPath);
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const claimedAt = Number.isFinite(lock?.createdAt) ? lock.createdAt : stat.mtimeMs;
    if (Date.now() - claimedAt >= UPDATE_LOCK_STALE_MS) return false;
    if (!Number.isInteger(lock?.pid) || lock.pid <= 0) return false;
    process.kill(lock.pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function recoverInterruptedUpdate({
  swarmRoot, runsDir, pluginRoot, env = process.env, platform = process.platform,
} = {}) {
  const stateRoot = swarmRoot ?? (runsDir ? path.dirname(runsDir) : resolveSwarmRootStandalone(env, platform));
  const updateRoot = path.join(stateRoot, "update");
  try {
    return rollbackUpdateJournal(path.join(updateRoot, "journal.json"), { updateRoot, pluginRoot, recoveredOnBoot: true });
  } catch {
    // A malformed journal or an inaccessible tree must not prevent sidecar boot.
    return { recovered: false, reason: "none" };
  }
}
