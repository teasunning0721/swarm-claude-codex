#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { getRunsDir, getSwarmRoot, realpathNativeSafe } from "../lib/paths.mjs";
import {
  isPidAlive,
  isValidConversationId,
  isValidRunId,
  listRuns,
  readJsonSafe,
  writeJsonAtomic,
} from "../lib/store.mjs";

const ACTIVE_STATUSES = new Set(["starting", "running"]);
const TERMINAL_STATUSES = new Set(["done", "failed", "timeout", "killed", "interrupted"]);
const TERMINAL_ORDER = ["done", "failed", "timeout", "killed", "interrupted"];
const SAFE_QUESTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_STDIN_TIMEOUT_MS = 250;
const MAX_STDIN_TIMEOUT_MS = 300;
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_DISPLAY_RUN_IDS = 5;
const HOOK_LOCK_TIMEOUT_MS = 80;
const HOOK_LOCK_STALE_AGE_MS = 30000;
const HOOK_LOCK_CORRUPT_GRACE_MS = 50;
const IS_POSIX = process.platform !== "win32";
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_SAB = new SharedArrayBuffer(4);
const SLEEP_INT32 = new Int32Array(SLEEP_SAB);

function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(SLEEP_INT32, 0, 0, ms);
}

function parseLockPayload(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        pid: parsed.pid,
        ts: Number.isFinite(Number(parsed.ts)) ? Number(parsed.ts) : null,
        token: parsed.token,
      };
    }
  } catch {
    // invalid/corrupt lock JSON
  }
  return null;
}

function parseCliEvent(argv = []) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || "");
    if (arg === "--event" && i + 1 < argv.length) {
      return String(argv[i + 1] || "").trim();
    }
    if (arg.startsWith("--event=")) {
      return arg.slice("--event=".length).trim();
    }
  }
  return "";
}

function resolveStdinTimeoutMs(env = process.env) {
  const raw = env?.EXTERNAL_SWARM_HOOK_STDIN_TIMEOUT_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(MAX_STDIN_TIMEOUT_MS, Math.max(10, Math.trunc(parsed)));
    }
  }
  return DEFAULT_STDIN_TIMEOUT_MS;
}

function readStdinWithTimeout(stream = process.stdin, timeoutMs = DEFAULT_STDIN_TIMEOUT_MS) {
  if (!stream || stream.isTTY) {
    return Promise.resolve("");
  }
  const boundedMs = Math.min(MAX_STDIN_TIMEOUT_MS, Math.max(10, Math.trunc(timeoutMs)));
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      try {
        stream.pause();
      } catch {
        // ignore pause errors
      }
      resolve(text);
    };

    const onData = (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (totalBytes + buf.length > MAX_STDIN_BYTES) {
        const remaining = Math.max(0, MAX_STDIN_BYTES - totalBytes);
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        finish(Buffer.concat(chunks).toString("utf8"));
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    };

    const onEnd = () => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = () => {
      finish("");
    };

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString("utf8"));
    }, boundedMs);
    timer.unref();

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    try {
      stream.resume();
    } catch {
      finish("");
    }
  });
}

export function getHookStatePath(conversationId, swarmRoot) {
  const digest = crypto
    .createHash("sha256")
    .update(String(conversationId))
    .digest("hex")
    .slice(0, 32);
  return path.join(swarmRoot, "hook-state", `${digest}.json`);
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return false;
  }
}

function isSafeHookStateTarget(swarmRoot, statePath) {
  const rootStat = lstatSafe(swarmRoot);
  if (rootStat === false) return false;
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    return false;
  }

  const stateDir = path.dirname(statePath);
  const dirStat = lstatSafe(stateDir);
  if (dirStat === false) return false;
  if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
    return false;
  }

  const fileStat = lstatSafe(statePath);
  if (fileStat === false) return false;
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    return false;
  }

  const lockStat = lstatSafe(`${statePath}.lock`);
  if (lockStat === false) return false;
  if (lockStat && (lockStat.isSymbolicLink() || !lockStat.isFile())) {
    return false;
  }

  return true;
}

function withHookStateLock(swarmRoot, statePath, fn, timeoutMs = HOOK_LOCK_TIMEOUT_MS) {
  if (!isSafeHookStateTarget(swarmRoot, statePath)) {
    return {};
  }
  const stateDir = path.dirname(statePath);
  const lockPath = `${statePath}.lock`;
  try {
    if (IS_POSIX) {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(stateDir, 0o700);
      } catch {
        // ignore chmod errors on unsupported filesystems
      }
    } else {
      fs.mkdirSync(stateDir, { recursive: true });
    }
  } catch {
    return {};
  }
  if (!isSafeHookStateTarget(swarmRoot, statePath)) {
    return {};
  }

  const deadline = Date.now() + Math.max(1, timeoutMs);
  const token = crypto.randomBytes(8).toString("hex");
  let acquired = false;

  while (true) {
    try {
      const fd = IS_POSIX
        ? fs.openSync(lockPath, "wx", 0o600)
        : fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(
          fd,
          JSON.stringify({ pid: process.pid, ts: Date.now(), token }),
          null,
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST" && !RETRYABLE_FS_CODES.has(err?.code)) {
        return {};
      }
      const st = lstatSafe(lockPath);
      if (st === false) {
        return {};
      }
      if (st) {
        if (st.isSymbolicLink() || !st.isFile()) {
          return {};
        }
        const ageMs = Date.now() - st.mtimeMs;
        let content = "";
        try {
          content = fs.readFileSync(lockPath, "utf8");
        } catch {
          content = "";
        }
        const parsed = parseLockPayload(content);
        const isStale =
          (!parsed && ageMs >= HOOK_LOCK_CORRUPT_GRACE_MS) ||
          (parsed && parsed.pid !== process.pid && !isPidAlive(parsed.pid)) ||
          ageMs > HOOK_LOCK_STALE_AGE_MS;
        if (isStale) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch {
            // another process raced to unlink or holds handle
          }
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {};
      }
      sleepSync(Math.min(4, remaining));
    }
  }

  if (!acquired) return {};
  try {
    return fn();
  } finally {
    for (let i = 0; i < 3; i += 1) {
      try {
        const st = lstatSafe(lockPath);
        if (!st || st === false || st.isSymbolicLink() || !st.isFile()) break;
        const current = parseLockPayload(fs.readFileSync(lockPath, "utf8"));
        if (!current || current.token !== token) {
          break;
        }
        fs.unlinkSync(lockPath);
        break;
      } catch (err) {
        if (err?.code === "ENOENT") break;
        if (!RETRYABLE_FS_CODES.has(err?.code)) break;
        sleepSync(2);
      }
    }
  }
}

function normalizeState(raw) {
  const runs = {};
  if (raw && typeof raw === "object" && raw.runs && typeof raw.runs === "object") {
    for (const [id, entry] of Object.entries(raw.runs)) {
      if (!isValidRunId(id) || !entry || typeof entry !== "object") continue;
      const status = ACTIVE_STATUSES.has(entry.status) || TERMINAL_STATUSES.has(entry.status)
        ? entry.status
        : "";
      if (!status) continue;
      const questionId =
        typeof entry.questionId === "string" && SAFE_QUESTION_ID_RE.test(entry.questionId)
          ? entry.questionId
          : "";
      runs[id] = {
        status,
        needsInput: Boolean(entry.needsInput),
        questionId,
      };
    }
  }
  const remindedActiveKey =
    typeof raw?.remindedActiveKey === "string" ? raw.remindedActiveKey : "";
  return { runs, remindedActiveKey };
}

function statesEqual(a, b) {
  if (a.remindedActiveKey !== b.remindedActiveKey) return false;
  const aKeys = Object.keys(a.runs);
  const bKeys = Object.keys(b.runs);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const av = a.runs[key];
    const bv = b.runs[key];
    if (!bv) return false;
    if (
      av.status !== bv.status ||
      av.needsInput !== bv.needsInput ||
      av.questionId !== bv.questionId
    ) {
      return false;
    }
  }
  return true;
}

function formatSafeRunIds(runIds, maxShown = MAX_DISPLAY_RUN_IDS) {
  const safe = [...new Set(runIds.filter((id) => isValidRunId(id)))];
  if (safe.length <= maxShown) {
    return safe.join(", ");
  }
  const shown = safe.slice(0, maxShown).join(", ");
  return `${shown} (+${safe.length - maxShown} more)`;
}

function formatTerminalBreakdown(items) {
  const counts = new Map();
  for (const item of items) {
    if (!TERMINAL_STATUSES.has(item.status)) continue;
    counts.set(item.status, (counts.get(item.status) || 0) + 1);
  }
  const parts = [];
  for (const status of TERMINAL_ORDER) {
    const count = counts.get(status) || 0;
    if (count > 0) {
      parts.push(`${count} ${status}`);
    }
  }
  return parts.join(", ");
}

function persistHookState(swarmRoot, statePath, state) {
  try {
    if (!isSafeHookStateTarget(swarmRoot, statePath)) {
      return false;
    }
    const stateDir = path.dirname(statePath);
    if (process.platform !== "win32") {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(stateDir, 0o700);
      } catch {
        // ignore chmod errors on unsupported filesystems
      }
    } else {
      fs.mkdirSync(stateDir, { recursive: true });
    }
    if (!isSafeHookStateTarget(swarmRoot, statePath)) {
      return false;
    }
    writeJsonAtomic(statePath, {
      version: 1,
      updatedAt: Date.now(),
      runs: state.runs,
      remindedActiveKey: state.remindedActiveKey,
    });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(statePath, 0o600);
      } catch {
        // ignore chmod errors on unsupported filesystems
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function evaluateHookEvent(input, { env = process.env, cliEvent = "" } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }

  const rawConvId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  if (!rawConvId || !isValidConversationId(rawConvId)) {
    return {};
  }

  const rawHookEvent =
    typeof input.hookEventName === "string" && input.hookEventName.trim()
      ? input.hookEventName.trim()
      : String(cliEvent || "").trim();
  if (rawHookEvent !== "PreInvocation" && rawHookEvent !== "Stop") {
    return {};
  }

  const swarmRoot = getSwarmRoot(env);
  const runsDir = getRunsDir(env);
  const rootStat = lstatSafe(swarmRoot);
  if (rootStat === false || (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory()))) {
    return {};
  }
  const runsStat = lstatSafe(runsDir);
  if (!runsStat || runsStat.isSymbolicLink() || !runsStat.isDirectory()) {
    return {};
  }

  const runs = listRuns({
    limit: 0,
    reconcileStale: true,
    runsDir,
    conversationId: rawConvId,
  }).filter((r) => r && isValidRunId(r.runId));

  if (runs.length === 0) {
    return {};
  }

  runs.sort((a, b) => a.runId.localeCompare(b.runId));

  const statePath = getHookStatePath(rawConvId, swarmRoot);
  if (!isSafeHookStateTarget(swarmRoot, statePath)) {
    return {};
  }

  if (rawHookEvent === "PreInvocation") {
    return withHookStateLock(swarmRoot, statePath, () => {
      const stateExists = Boolean(lstatSafe(statePath));
      const prevState = normalizeState(stateExists ? readJsonSafe(statePath) : null);

      const nextRuns = {};
      const newlyNeedsInputIds = [];
      const newlyFinished = [];
      let hasActiveRun = false;

      for (const run of runs) {
        const id = run.runId;
        const status = ACTIVE_STATUSES.has(run.status)
          ? run.status
          : TERMINAL_STATUSES.has(run.status)
            ? run.status
            : "failed";
        const isActive = ACTIVE_STATUSES.has(status);
        const isTerminal = TERMINAL_STATUSES.has(status);
        if (isActive) {
          hasActiveRun = true;
        }

        const needsInput = Boolean(isActive && run.needsInput);
        const rawQid =
          typeof run.pendingQuestion?.id === "string" ? run.pendingQuestion.id.trim() : "";
        const questionId = needsInput
          ? (SAFE_QUESTION_ID_RE.test(rawQid) ? rawQid : "pending")
          : "";

        const prev = prevState.runs[id];
        if (needsInput) {
          const alreadyNotified = Boolean(
            prev && prev.needsInput && prev.questionId === questionId,
          );
          if (!alreadyNotified) {
            newlyNeedsInputIds.push(id);
          }
        }

        if (isTerminal) {
          const alreadyTerminal = Boolean(prev && TERMINAL_STATUSES.has(prev.status));
          if (!alreadyTerminal) {
            newlyFinished.push({ runId: id, status });
          }
        }

        nextRuns[id] = { status, needsInput, questionId };
      }

      const nextState = {
        runs: nextRuns,
        remindedActiveKey: hasActiveRun ? prevState.remindedActiveKey : "",
      };

      if (!stateExists || !statesEqual(prevState, nextState)) {
        const saved = persistHookState(swarmRoot, statePath, nextState);
        if (!saved) {
          return {};
        }
      }

      if (newlyNeedsInputIds.length === 0 && newlyFinished.length === 0) {
        return {};
      }

      const parts = [];
      if (newlyNeedsInputIds.length > 0) {
        parts.push(
          `External Swarm: ${newlyNeedsInputIds.length} subagent run(s) require input (${formatSafeRunIds(newlyNeedsInputIds)}). Inspect via external_swarm_status or answer in the External Swarm panel.`,
        );
      }
      if (newlyFinished.length > 0) {
        const breakdown = formatTerminalBreakdown(newlyFinished);
        const finishedIds = formatSafeRunIds(newlyFinished.map((item) => item.runId));
        parts.push(
          `External Swarm: ${newlyFinished.length} subagent run(s) finished (${breakdown}; runs: ${finishedIds}). Inspect results via external_swarm_status.`,
        );
      }

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: parts.join(" "),
            },
          },
        ],
      };
    });
  }

  // Stop event
  if (input.continuationActive === true) {
    return {};
  }
  const termReason =
    typeof input.terminationReason === "string" ? input.terminationReason.trim() : "";
  if (termReason && termReason !== "NO_TOOL_CALL") {
    return {};
  }

  const activeRuns = runs.filter((r) => ACTIVE_STATUSES.has(r.status) && isValidRunId(r.runId));
  const activeIds = activeRuns.map((r) => r.runId).sort();
  if (activeIds.length === 0 && !lstatSafe(statePath)) {
    return {};
  }

  return withHookStateLock(swarmRoot, statePath, () => {
    const stateExists = Boolean(lstatSafe(statePath));
    const prevState = normalizeState(stateExists ? readJsonSafe(statePath) : null);

    if (activeIds.length === 0) {
      if (prevState.remindedActiveKey !== "") {
        persistHookState(swarmRoot, statePath, {
          runs: prevState.runs,
          remindedActiveKey: "",
        });
      }
      return {};
    }

    const activeKey = activeIds.join(",");
    if (prevState.remindedActiveKey === activeKey) {
      return {};
    }

    // Only emit a continue decision if we successfully recorded the watermark
    // so Stop cannot loop on a read-only filesystem.
    const saved = persistHookState(swarmRoot, statePath, {
      runs: prevState.runs,
      remindedActiveKey: activeKey,
    });
    if (!saved) {
      return {};
    }

    const needsInputIds = activeRuns
      .filter((r) => Boolean(r.needsInput))
      .map((r) => r.runId)
      .sort();

    const activeList = formatSafeRunIds(activeIds);
    const reason =
      needsInputIds.length > 0
        ? `External Swarm: ${activeIds.length} background subagent run(s) are still active (${activeList}), including ${needsInputIds.length} waiting for input (${formatSafeRunIds(needsInputIds)}). Use external_swarm_wait or external_swarm_status before stopping.`
        : `External Swarm: ${activeIds.length} background subagent run(s) are still active (${activeList}). Use external_swarm_wait or external_swarm_status to check them before finishing, or inform the user they remain running.`;

    return {
      decision: "continue",
      reason,
    };
  });
}

async function main() {
  let output = {};
  try {
    const cliEvent = parseCliEvent(process.argv.slice(2));
    const timeoutMs = resolveStdinTimeoutMs(process.env);
    const raw = await readStdinWithTimeout(process.stdin, timeoutMs);
    const trimmed = String(raw || "").trim();
    if (trimmed) {
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        output = evaluateHookEvent(parsed, { env: process.env, cliEvent });
      }
    }
  } catch {
    output = {};
  }

  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdout.removeListener("error", done);
      resolve();
    };
    const timer = setTimeout(done, 2000);
    if (typeof timer.unref === "function") timer.unref();
    process.stdout.once("error", done);
    try {
      process.stdout.write(`${JSON.stringify(output)}\n`, done);
    } catch {
      done();
    }
  });
  process.exit(0);
}

function realpathSafe(p) {
  return realpathNativeSafe(p);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  realpathSafe(process.argv[1]) === realpathSafe(fileURLToPath(import.meta.url));

if (isMainModule) {
  main();
}
