#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  DEFAULT_TIMEOUT_SEC,
  VALID_AGENTS,
  VALID_EFFORTS,
  VALID_MODES,
  spawnRun,
} from "../lib/runner.mjs";
import {
  isPidAlive,
  killRun,
  listRunsTree,
  readRun,
  readRunEvents,
} from "../lib/store.mjs";

function printUsage() {
  const usage = [
    "Usage:",
    "  node delegate.mjs <claude|codex> [options] -- <prompt>",
    "  node delegate.mjs --list [--json]",
    "  node delegate.mjs --status <runId> [--json]",
    "  node delegate.mjs --kill <runId> [--cascade] [--json]",
    "",
    "Options:",
    "  --cwd <dir>            Target working directory (default: current directory)",
    "  --mode <mode>          readonly (default) | write | review",
    "  --model <model>        Optional model override",
    "  --effort <level>       Optional effort: low | medium | high | xhigh",
    "  --title <text>         Short task title displayed in External Swarm panel",
    "  --resume <id>          Resume an existing session/thread ID",
    "  --parent-run-id <id>   Parent runId for task-tree lineage",
    "  --caller <name>        Caller label (antigravity | claude | codex | cli | panel)",
    "  --base <branch>        Base branch/ref for review mode",
    "  --uncommitted          Review uncommitted changes (review mode)",
    "  --timeout <sec>        Timeout in seconds (default: 300)",
    "  --prompt <text>        Prompt text (use '-' to read from stdin)",
    "  --danger-full-access   Opt-in unsandboxed execution (Codex danger-full-access / Claude bypassPermissions)",
    "  --list                 List runs in parent-child tree order",
    "  --status <runId>       Show run status and recent events",
    "  --kill <runId>         Terminate a running subagent",
    "  --cascade              With --kill, also terminate child runs",
    "  --json                 Emit structured JSON result to stdout",
    "  -h, --help             Show this help message",
  ];
  console.error(usage.join("\n"));
}

async function readStdinText() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCliArgs(argv) {
  const opts = {
    action: "run",
    agent: "",
    cwd: process.cwd(),
    mode: "readonly",
    modeExplicit: false,
    model: "",
    effort: "",
    title: "",
    resume: "",
    parentRunId: "",
    caller: "",
    base: "",
    uncommitted: false,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    prompt: "",
    promptFromStdin: false,
    dangerFullAccess: false,
    json: false,
    statusRunId: "",
    killRunId: "",
    cascade: false,
  };

  const positionals = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      opts.action = "help";
      return opts;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--danger-full-access") {
      opts.dangerFullAccess = true;
      continue;
    }
    if (arg === "--uncommitted") {
      opts.uncommitted = true;
      continue;
    }
    if (arg === "--list") {
      opts.action = "list";
      continue;
    }
    if (arg === "--cascade") {
      opts.cascade = true;
      continue;
    }

    if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for option: ${arg}`);
      }
      i += 1;
      switch (arg) {
        case "--cwd":
          opts.cwd = value;
          break;
        case "--mode":
          opts.mode = value;
          opts.modeExplicit = true;
          break;
        case "--model":
          opts.model = value;
          break;
        case "--effort":
          opts.effort = value;
          break;
        case "--title":
          opts.title = value;
          break;
        case "--resume":
          opts.resume = value;
          break;
        case "--parent-run-id":
          opts.parentRunId = value;
          break;
        case "--caller":
          opts.caller = value;
          break;
        case "--base":
          opts.base = value;
          break;
        case "--timeout": {
          const parsed = Number.parseFloat(value);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error(`Invalid --timeout value: ${value}`);
          }
          opts.timeoutSec = parsed;
          break;
        }
        case "--prompt":
          if (value === "-") {
            opts.promptFromStdin = true;
          } else {
            opts.prompt = value;
          }
          break;
        case "--status":
          opts.action = "status";
          opts.statusRunId = value;
          break;
        case "--kill":
          opts.action = "kill";
          opts.killRunId = value;
          break;
        default:
          throw new Error(`Unknown option: ${arg}`);
      }
      continue;
    }
    positionals.push(arg);
  }

  if (opts.action !== "run") {
    return opts;
  }

  if (positionals.length === 0) {
    throw new Error("Missing target agent (<claude|codex>).");
  }
  opts.agent = positionals[0].toLowerCase();
  if (!VALID_AGENTS.has(opts.agent)) {
    throw new Error(`Unsupported agent "${positionals[0]}". Expected "claude" or "codex".`);
  }
  if (!opts.modeExplicit && (opts.uncommitted || opts.base)) {
    opts.mode = "review";
  }
  opts.mode = String(opts.mode).trim().toLowerCase();
  if (!VALID_MODES.has(opts.mode)) {
    throw new Error(`Invalid --mode "${opts.mode}". Expected readonly, write, or review.`);
  }
  if (opts.base && opts.uncommitted) {
    throw new Error("Cannot specify both --base and --uncommitted in review mode.");
  }
  opts.effort = String(opts.effort || "").trim().toLowerCase();
  if (opts.effort && !VALID_EFFORTS.has(opts.effort)) {
    throw new Error(`Invalid --effort "${opts.effort}". Expected low, medium, high, or xhigh.`);
  }

  if (!opts.prompt && !opts.promptFromStdin && positionals.length > 1) {
    opts.prompt = positionals.slice(1).join(" ").trim();
  }

  opts.cwd = path.resolve(opts.cwd);
  if (!fs.existsSync(opts.cwd) || !fs.statSync(opts.cwd).isDirectory()) {
    throw new Error(`Target --cwd directory does not exist: ${opts.cwd}`);
  }

  if (!opts.prompt && !opts.promptFromStdin && opts.mode !== "review" && !opts.resume) {
    throw new Error("Prompt is required (pass via `-- \"...\"` or `--prompt \"...\"`).");
  }

  return opts;
}

function printTreeNodes(nodes, indent = 0) {
  const prefix = indent > 0 ? `${"  ".repeat(indent)}└─ ` : "";
  for (const node of nodes) {
    const r = node.run;
    console.log(
      `${prefix}${r.runId} [${r.agent}:${r.status}] depth=${r.depth ?? 0} ${r.title}`,
    );
    if (Array.isArray(node.children) && node.children.length > 0) {
      printTreeNodes(node.children, indent + 1);
    }
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.action === "help") {
    printUsage();
    process.exit(0);
  }

  if (opts.action === "list") {
    const treeData = listRunsTree();
    if (opts.json) {
      console.log(JSON.stringify(treeData, null, 2));
    } else {
      const s = treeData.summary;
      console.log(
        `Runs: total=${s.total} running=${s.running} done=${s.done} failed=${s.failed}`,
      );
      if (treeData.tree.length === 0) {
        console.log("(no runs)");
      } else {
        printTreeNodes(treeData.tree);
      }
    }
    process.exit(0);
  }

  if (opts.action === "status") {
    const run = readRun(opts.statusRunId, { reconcileStale: true });
    if (!run) {
      if (opts.json) {
        console.log(
          JSON.stringify({ ok: false, error: "Run not found", runId: opts.statusRunId }, null, 2),
        );
      } else {
        console.error(`Run not found: ${opts.statusRunId}`);
      }
      process.exit(1);
    }
    const events = readRunEvents(opts.statusRunId, { maxEvents: 50 });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, run, events }, null, 2));
    } else {
      console.log(
        `${run.runId} [${run.agent}:${run.status}] mode=${run.mode} depth=${run.depth ?? 0}`,
      );
      console.log(`Title: ${run.title}`);
      if (run.parentRunId) console.log(`Parent: ${run.parentRunId} (root: ${run.rootRunId})`);
      if (run.sessionId) console.log(`Session: ${run.sessionId}`);
      if (run.lastEvent) console.log(`Last: ${run.lastEvent}`);
      if (events.length > 0) {
        console.log(`--- Recent Events (${events.length}) ---`);
        for (const ev of events.slice(-10)) {
          console.log(`[${ev.label || ev.kind}] ${ev.text}`);
        }
      }
    }
    process.exit(0);
  }

  if (opts.action === "kill") {
    const res = killRun(opts.killRunId, { cascade: opts.cascade });
    if (process.platform !== "win32" && res.ok) {
      const targetIds =
        Array.isArray(res.killedIds) && res.killedIds.length > 0
          ? res.killedIds
          : [opts.killRunId];
      const pids = targetIds
        .map((id) => readRun(id, { reconcileStale: false })?.pid)
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      const start = Date.now();
      let escalated = false;
      while (pids.some((pid) => isPidAlive(pid)) && Date.now() - start < 2000) {
        if (!escalated && Date.now() - start >= 1500) {
          escalated = true;
          for (const pid of pids) {
            if (!isPidAlive(pid)) continue;
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              try {
                process.kill(pid, "SIGKILL");
              } catch {
                // ignore already-exited race
              }
            }
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(
        `Killed ${opts.killRunId}: ${res.reason} (affected: ${(res.killedIds || [opts.killRunId]).join(", ")})`,
      );
    } else {
      console.error(`Failed to kill ${opts.killRunId}: ${res.reason}`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (opts.promptFromStdin) {
    opts.prompt = (await readStdinText()).trim();
    if (!opts.prompt && opts.mode !== "review" && !opts.resume) {
      throw new Error("Prompt from stdin was empty.");
    }
  }

  const result = await spawnRun({
    agent: opts.agent,
    cwd: opts.cwd,
    mode: opts.mode,
    model: opts.model,
    effort: opts.effort,
    title: opts.title,
    resume: opts.resume,
    parentRunId: opts.parentRunId || undefined,
    caller: opts.caller || undefined,
    base: opts.base,
    uncommitted: opts.uncommitted,
    timeoutSec: opts.timeoutSec,
    prompt: opts.prompt,
    dangerFullAccess: opts.dangerFullAccess,
    wait: true,
  });

  const payload = {
    ok: result.ok,
    runId: result.runId,
    rootRunId: result.rootRunId,
    parentRunId: result.parentRunId,
    depth: result.depth,
    agent: result.agent,
    mode: result.mode,
    cwd: result.cwd,
    model: result.model,
    sessionId: result.sessionId,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    usage: result.usage,
    costUsd: result.costUsd,
    text: result.text,
    stderrTail: result.stderrTail,
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    const header = [
      `[${payload.agent}:${payload.mode}]`,
      `ok=${payload.ok}`,
      `exit=${payload.exitCode}`,
      `duration=${(payload.durationMs / 1000).toFixed(1)}s`,
      payload.model ? `model=${payload.model}` : "",
      payload.sessionId ? `sessionId=${payload.sessionId}` : "",
      `runId=${payload.runId}`,
    ]
      .filter(Boolean)
      .join(" ");
    console.log(header);
    if (payload.text) {
      console.log("");
      console.log(payload.text);
    }
    if (!payload.ok && payload.stderrTail) {
      console.error(`\n--- stderr ---\n${payload.stderrTail}`);
    }
  }

  process.exit(result.ok ? 0 : (result.exitCode || 1));
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`delegate.mjs error: ${message}`);
  process.exit(1);
});
