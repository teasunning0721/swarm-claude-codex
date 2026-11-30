import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { getSwarmRoot, realpathNativeSafe } from "./paths.mjs";
import { isValidRunId } from "./store.mjs";

const IS_POSIX = process.platform !== "win32";
const BRANCH_PREFIX_RE = /^[A-Za-z0-9._/-]{1,64}$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/;

function runGit(repoDir, args, { timeout = 15000 } = {}) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    timeout,
  });
}

function formatGitError(err, fallback) {
  if (!err) return fallback;
  const stderr =
    typeof err.stderr === "string"
      ? err.stderr.trim()
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : "";
  if (stderr) return stderr;
  if (err instanceof Error && err.message) return err.message;
  return String(err) || fallback;
}

function isValidBranchPart(value, re) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s || !re.test(s)) return false;
  if (
    s.startsWith("-") ||
    s.startsWith("/") ||
    s.endsWith("/") ||
    s.endsWith(".") ||
    s.includes("..") ||
    s.includes("//") ||
    s.includes("@{") ||
    s.includes(".lock")
  ) {
    return false;
  }
  return true;
}

function tryRealpath(targetPath) {
  return realpathNativeSafe(targetPath);
}

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyInsideDir(targetPath, baseDir) {
  const rel = path.relative(
    normalizeForCompare(baseDir),
    normalizeForCompare(targetPath),
  );
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSameOrInsideDir(targetPath, baseDir) {
  const rel = path.relative(
    normalizeForCompare(baseDir),
    normalizeForCompare(targetPath),
  );
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isPathManagedWorktree(worktreePath, swarmRoot) {
  if (
    typeof worktreePath !== "string" ||
    !worktreePath.trim() ||
    typeof swarmRoot !== "string" ||
    !swarmRoot.trim()
  ) {
    return false;
  }

  const resolvedSwarmRoot = path.resolve(swarmRoot);
  try {
    if (fs.lstatSync(resolvedSwarmRoot).isSymbolicLink()) {
      return false;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
  }

  const managedBase = path.join(resolvedSwarmRoot, "worktrees");
  const resolvedWorktree = path.resolve(worktreePath);

  try {
    const baseStat = fs.lstatSync(managedBase);
    if (baseStat.isSymbolicLink()) {
      return false;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
  }

  try {
    const st = fs.lstatSync(resolvedWorktree);
    if (st.isSymbolicLink()) {
      return false;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
  }

  const compareBase = tryRealpath(managedBase);
  const compareTarget = tryRealpath(resolvedWorktree);

  return isStrictlyInsideDir(compareTarget, compareBase);
}

export function isGitRepo(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  try {
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return false;
    }
    const out = runGit(resolved, ["rev-parse", "--is-inside-work-tree"], {
      timeout: 10000,
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
}

export function createManagedWorktree({
  repoDir,
  runId,
  swarmRoot,
  branchPrefix = "ext-swarm",
} = {}) {
  const emptyResult = {
    ok: false,
    worktreePath: "",
    branch: "",
    baseBranch: "",
    repoRoot: "",
  };

  if (!isValidRunId(runId)) {
    return { ...emptyResult, error: `Invalid runId: ${String(runId)}` };
  }

  const cleanPrefix = String(branchPrefix ?? "ext-swarm").trim();
  if (!isValidBranchPart(cleanPrefix, BRANCH_PREFIX_RE)) {
    return {
      ...emptyResult,
      error: `Invalid branchPrefix: ${String(branchPrefix)}`,
    };
  }

  if (typeof repoDir !== "string" || !repoDir.trim()) {
    return { ...emptyResult, error: "repoDir is required." };
  }

  const resolvedRepoDir = path.resolve(repoDir);
  try {
    if (!fs.existsSync(resolvedRepoDir) || !fs.statSync(resolvedRepoDir).isDirectory()) {
      return {
        ...emptyResult,
        error: `Target directory does not exist: ${resolvedRepoDir}`,
      };
    }
  } catch (err) {
    return {
      ...emptyResult,
      error: formatGitError(err, `Unable to access directory: ${resolvedRepoDir}`),
    };
  }

  let repoRoot = "";
  try {
    const topLevel = runGit(resolvedRepoDir, ["rev-parse", "--show-toplevel"]).trim();
    if (!topLevel) {
      return {
        ...emptyResult,
        error: `Target directory is not inside a git repository: ${resolvedRepoDir}`,
      };
    }
    repoRoot = path.resolve(topLevel);
  } catch (err) {
    return {
      ...emptyResult,
      error: formatGitError(
        err,
        `Target directory is not inside a git repository: ${resolvedRepoDir}`,
      ),
    };
  }

  let baseBranch = "";
  try {
    baseBranch = runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]).trim();
  } catch {
    try {
      baseBranch = runGit(repoRoot, ["rev-parse", "--short", "HEAD"]).trim();
    } catch (err) {
      return {
        ...emptyResult,
        repoRoot,
        error: formatGitError(
          err,
          "Git repository has no commits (HEAD cannot be resolved).",
        ),
      };
    }
  }

  const resolvedSwarmRoot = path.resolve(
    typeof swarmRoot === "string" && swarmRoot.trim() ? swarmRoot : getSwarmRoot(),
  );
  const worktreesBase = path.join(resolvedSwarmRoot, "worktrees");
  const worktreePath = path.join(worktreesBase, runId);
  const branch = `${cleanPrefix}/${runId}`;

  if (!isStrictlyInsideDir(worktreePath, worktreesBase)) {
    return {
      ...emptyResult,
      baseBranch,
      repoRoot,
      error: "Computed worktree path escapes managed worktrees directory.",
    };
  }

  try {
    if (fs.existsSync(resolvedSwarmRoot) && fs.lstatSync(resolvedSwarmRoot).isSymbolicLink()) {
      return {
        ...emptyResult,
        baseBranch,
        repoRoot,
        error: "Refusing to create worktree under symlinked swarmRoot.",
      };
    }
    if (fs.existsSync(worktreesBase) && fs.lstatSync(worktreesBase).isSymbolicLink()) {
      return {
        ...emptyResult,
        baseBranch,
        repoRoot,
        error: "Refusing to create worktree under symlinked worktrees directory.",
      };
    }
    const preRealRepoRoot = tryRealpath(repoRoot);
    const preRealWorktreesBase = tryRealpath(worktreesBase);
    if (
      isSameOrInsideDir(worktreePath, repoRoot) ||
      isSameOrInsideDir(path.join(preRealWorktreesBase, runId), preRealRepoRoot)
    ) {
      return {
        ...emptyResult,
        baseBranch,
        repoRoot,
        error: "Managed worktree path cannot reside inside the target repository tree.",
      };
    }
    fs.mkdirSync(
      worktreesBase,
      IS_POSIX ? { recursive: true, mode: 0o700 } : { recursive: true },
    );
    if (IS_POSIX) {
      try {
        fs.chmodSync(worktreesBase, 0o700);
      } catch {
        // best-effort permission hardening
      }
    }
  } catch (err) {
    return {
      ...emptyResult,
      baseBranch,
      repoRoot,
      error: formatGitError(err, "Failed to prepare managed worktrees directory."),
    };
  }

  const realRepoRoot = tryRealpath(repoRoot);
  const realWorktreesBase = tryRealpath(worktreesBase);
  const candidateRealWorktree = path.join(realWorktreesBase, runId);
  if (
    isSameOrInsideDir(worktreePath, repoRoot) ||
    isSameOrInsideDir(candidateRealWorktree, realRepoRoot)
  ) {
    return {
      ...emptyResult,
      baseBranch,
      repoRoot,
      error: "Managed worktree path cannot reside inside the target repository tree.",
    };
  }

  try {
    runGit(realRepoRoot, ["worktree", "add", "-b", branch, candidateRealWorktree, "HEAD"], {
      timeout: 30000,
    });
    return {
      ok: true,
      worktreePath,
      branch,
      baseBranch,
      repoRoot,
    };
  } catch (err) {
    return {
      ok: false,
      worktreePath,
      branch,
      baseBranch,
      repoRoot,
      error: formatGitError(err, "Failed to create git worktree."),
    };
  }
}

export function inspectChangedFiles(dirPath, { limit = 200 } = {}) {
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    return { isGit: false, files: [], summary: "" };
  }

  const resolved = path.resolve(dirPath);
  if (!isGitRepo(resolved)) {
    return { isGit: false, files: [], summary: "" };
  }

  let stdout;
  try {
    stdout = runGit(
      resolved,
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z"],
      { timeout: 15000 },
    );
  } catch (err) {
    return {
      isGit: true,
      files: [],
      summary: "Git status failed",
      error: formatGitError(err, "Failed to inspect git status."),
    };
  }

  const allFiles = [];
  const counts = new Map();
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length < 4 || record[2] !== " ") continue;
    const x = record[0];
    const y = record[1];
    const rawStatus = record.slice(0, 2);
    const status = rawStatus.trim() || rawStatus;
    let filePath = record.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = i + 1 < records.length ? records[i + 1] : "";
      i += 1;
      if (origPath) {
        filePath = `${origPath} -> ${filePath}`;
      }
    }
    if (!filePath) continue;
    allFiles.push({ status, path: filePath });
    counts.set(status, (counts.get(status) || 0) + 1);
  }

  const maxItems =
    Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.trunc(Number(limit))
      : 200;
  const files = allFiles.slice(0, maxItems);

  if (allFiles.length === 0) {
    return { isGit: true, files: [], summary: "Clean working tree" };
  }

  const breakdown = Array.from(counts.entries())
    .map(([st, count]) => `${st}: ${count}`)
    .join(", ");
  const truncatedSuffix =
    allFiles.length > files.length ? ` (showing ${files.length})` : "";
  const summary = `${allFiles.length} file${allFiles.length === 1 ? "" : "s"} changed (${breakdown})${truncatedSuffix}`;

  return {
    isGit: true,
    files,
    summary,
  };
}

export function cleanupManagedWorktree({
  repoRoot,
  worktreePath,
  branch,
  swarmRoot,
  branchPrefix = "ext-swarm",
  force = false,
} = {}) {
  const resolvedSwarmRoot =
    typeof swarmRoot === "string" && swarmRoot.trim()
      ? path.resolve(swarmRoot)
      : getSwarmRoot();

  if (!isPathManagedWorktree(worktreePath, resolvedSwarmRoot)) {
    return {
      ok: false,
      removedWorktree: false,
      deletedBranch: false,
      reason: "Refusing to remove worktree outside managed worktrees directory.",
    };
  }

  const cleanPrefix = String(branchPrefix ?? "ext-swarm").trim();
  if (!isValidBranchPart(cleanPrefix, BRANCH_PREFIX_RE)) {
    return {
      ok: false,
      removedWorktree: false,
      deletedBranch: false,
      reason: `Invalid branchPrefix: ${String(branchPrefix)}`,
    };
  }

  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    return {
      ok: false,
      removedWorktree: false,
      deletedBranch: false,
      reason: "repoRoot is required.",
    };
  }

  const resolvedRepoRoot = path.resolve(repoRoot);
  if (!isGitRepo(resolvedRepoRoot)) {
    return {
      ok: false,
      removedWorktree: false,
      deletedBranch: false,
      reason: `Repository root is not a valid git repository: ${resolvedRepoRoot}`,
    };
  }
  const gitRepoRoot = tryRealpath(resolvedRepoRoot);

  const resolvedWorktree = path.resolve(worktreePath);
  const worktreeExists = fs.existsSync(resolvedWorktree);
  const gitWorktreePath = worktreeExists ? tryRealpath(resolvedWorktree) : resolvedWorktree;
  const cleanBranch = typeof branch === "string" ? branch.trim() : "";
  if (cleanBranch) {
    if (!isValidBranchPart(cleanBranch, BRANCH_NAME_RE)) {
      return {
        ok: false,
        removedWorktree: false,
        deletedBranch: false,
        reason: `Invalid managed branch name: ${cleanBranch}`,
      };
    }
    const prefixSlash = `${cleanPrefix}/`;
    const suffix = cleanBranch.startsWith(prefixSlash)
      ? cleanBranch.slice(prefixSlash.length)
      : "";
    if (!suffix || !isValidRunId(suffix)) {
      return {
        ok: false,
        removedWorktree: false,
        deletedBranch: false,
        reason: `Refusing to delete non-managed branch "${cleanBranch}" (expected "${prefixSlash}<runId>").`,
      };
    }
    if (worktreeExists) {
      let checkedOutBranch = "";
      try {
        checkedOutBranch = runGit(gitWorktreePath, [
          "symbolic-ref",
          "--short",
          "HEAD",
        ]).trim();
      } catch {
        checkedOutBranch = "";
      }
      if (checkedOutBranch && checkedOutBranch !== cleanBranch) {
        return {
          ok: false,
          removedWorktree: false,
          deletedBranch: false,
          reason: `Worktree branch mismatch (worktree is on "${checkedOutBranch}", requested "${cleanBranch}").`,
        };
      }
    } else if (suffix !== path.basename(resolvedWorktree)) {
      return {
        ok: false,
        removedWorktree: false,
        deletedBranch: false,
        reason: `Refusing to delete branch "${cleanBranch}" for mismatched missing worktree path.`,
      };
    }
  }

  let removedWorktree = false;

  if (worktreeExists) {
    const removeArgs = ["worktree", "remove"];
    if (force) removeArgs.push("--force");
    removeArgs.push(gitWorktreePath);
    try {
      runGit(gitRepoRoot, removeArgs, { timeout: 30000 });
      removedWorktree = true;
    } catch (err) {
      return {
        ok: false,
        removedWorktree: false,
        deletedBranch: false,
        reason: formatGitError(err, "Failed to remove git worktree."),
      };
    }
  } else {
    try {
      runGit(gitRepoRoot, ["worktree", "prune"], { timeout: 15000 });
    } catch {
      // best-effort prune when directory is already removed
    }
  }

  let deletedBranch = false;
  if (cleanBranch) {
    let branchExists = false;
    try {
      runGit(gitRepoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${cleanBranch}`,
      ]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      try {
        runGit(gitRepoRoot, ["branch", force ? "-D" : "-d", "--", cleanBranch]);
        deletedBranch = true;
      } catch (err) {
        return {
          ok: false,
          removedWorktree,
          deletedBranch: false,
          reason: formatGitError(err, `Failed to delete branch ${cleanBranch}.`),
        };
      }
    }
  }

  return {
    ok: true,
    removedWorktree,
    deletedBranch,
  };
}
