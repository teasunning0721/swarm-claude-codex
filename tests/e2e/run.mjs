#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TIERS = [
  {
    tier: 1,
    name: "Tier 1 — Feature Coverage",
    file: path.join(__dirname, "tier1.test.mjs"),
    expectedCount: 40,
    description: "8 feature areas x 5 core opaque-box tests (portability, setup, paths, claude, codex, sidecar, UI, MCP)",
  },
  {
    tier: 2,
    name: "Tier 2 — Boundary & Corner Cases",
    file: path.join(__dirname, "tier2.test.mjs"),
    expectedCount: 40,
    description: "8 feature areas x 5 boundary/error/security tests (traversal, auth, XSS, >35KB stdin, depth guard, stale PIDs)",
  },
  {
    tier: 3,
    name: "Tier 3 — Cross-Feature Pairwise Combinations",
    file: path.join(__dirname, "tier3.test.mjs"),
    expectedCount: 12,
    description: "Pairwise combinations across CLI, MCP, Setup, Sidecar API, SSE, Auth, Chrome CDP UI, and Compat",
  },
  {
    tier: 4,
    name: "Tier 4 — Real-World Application Scenarios",
    file: path.join(__dirname, "tier4.test.mjs"),
    expectedCount: 6,
    description: "End-to-end workloads (Claude->Codex, Codex->Claude, Interactive CDP panel, Onboarding, Audit, Compat)",
  },
];

function printHelp() {
  console.log(`Usage: node tests/e2e/run.mjs [options]

Options:
  --tier <1|2|3|4>   Select tier(s) to run (repeatable or comma-separated, e.g. --tier 1,3)
  --all              Run all tiers sequentially (1 -> 2 -> 3 -> 4)
  --list             List tiers and test files without executing
  --bail             Stop immediately after the first failing tier
  --verbose          Use detailed spec reporter
  --filter <pattern> Pass --test-name-pattern=<pattern> to node --test
  -h, --help         Show this help message
`);
}

function parseArgs(argv) {
  const selected = new Set();
  let runAll = false;
  let listOnly = false;
  let bail = false;
  let verbose = false;
  let filter = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--all") {
      runAll = true;
    } else if (arg === "--list") {
      listOnly = true;
    } else if (arg === "--bail") {
      bail = true;
    } else if (arg === "--verbose") {
      verbose = true;
    } else if (arg === "--filter") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --filter");
      filter = val;
    } else if (arg === "--tier") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --tier");
      for (const part of val.split(",")) {
        const trimmed = part.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(`Invalid tier "${part}". Expected 1, 2, 3, or 4.`);
        }
        const num = Number(trimmed);
        if (![1, 2, 3, 4].includes(num)) {
          throw new Error(`Invalid tier "${part}". Expected 1, 2, 3, or 4.`);
        }
        selected.add(num);
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (runAll || selected.size === 0) {
    for (const t of TIERS) selected.add(t.tier);
  }

  return {
    tiers: TIERS.filter((t) => selected.has(t.tier)),
    listOnly,
    bail,
    verbose,
    filter,
  };
}

function runTierFile(tierInfo, { verbose, filter }) {
  return new Promise((resolve) => {
    const args = ["--test"];
    const ghaReporterPath = path.join(__dirname, "..", "gha-reporter.mjs");
    if (process.env.GITHUB_ACTIONS === "true" && fs.existsSync(ghaReporterPath)) {
      args.push(
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        `--test-reporter=${pathToFileURL(ghaReporterPath).href}`,
        "--test-reporter-destination=stdout",
      );
    } else if (verbose) {
      args.push("--test-reporter=spec");
    }
    if (filter) args.push(`--test-name-pattern=${filter}`);
    args.push(tierInfo.file);

    const startedAt = Date.now();
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      windowsHide: true,
    });
    child.on("close", (code) => {
      resolve({
        tier: tierInfo.tier,
        name: tierInfo.name,
        exitCode: code ?? 1,
        durationMs: Date.now() - startedAt,
      });
    });
    child.on("error", () => {
      resolve({
        tier: tierInfo.tier,
        name: tierInfo.name,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.listOnly) {
    let total = 0;
    console.log("external-swarm E2E Test Suite:");
    for (const t of opts.tiers) {
      total += t.expectedCount;
      console.log(`  [Tier ${t.tier}] ${t.name} (${t.expectedCount} tests)`);
      console.log(`           File: ${path.relative(process.cwd(), t.file)}`);
      console.log(`           ${t.description}`);
    }
    console.log(`Total listed tests: ${total}`);
    process.exit(0);
  }

  const results = [];
  let anyFailed = false;

  for (const t of opts.tiers) {
    console.log(`\n=== Running ${t.name} ===`);
    const res = await runTierFile(t, opts);
    results.push(res);
    if (res.exitCode !== 0) {
      anyFailed = true;
      if (opts.bail) break;
    }
  }

  console.log("\n=== E2E Suite Summary ===");
  for (const r of results) {
    const status = r.exitCode === 0 ? "PASS" : "FAIL";
    console.log(`  [${status}] Tier ${r.tier} (${(r.durationMs / 1000).toFixed(1)}s) — ${r.name}`);
  }

  process.exit(anyFailed ? 1 : 0);
}

main().catch((err) => {
  console.error(`run.mjs error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
