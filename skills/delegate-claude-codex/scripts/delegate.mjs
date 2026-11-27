#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveDelegateTarget() {
  const candidates = [];

  const envPluginDir = String(process.env.EXTERNAL_SWARM_PLUGIN_DIR || "").trim();
  if (envPluginDir) {
    candidates.push(path.join(path.resolve(envPluginDir), "scripts", "delegate.mjs"));
  }

  // Installed layout: <gemini_config>/skills/delegate-claude-codex/scripts/delegate.mjs
  // -> <gemini_config>/plugins/external-swarm/scripts/delegate.mjs
  candidates.push(
    path.resolve(__dirname, "../../../plugins/external-swarm/scripts/delegate.mjs"),
  );

  // In-repo layout: <plugin_root>/skills/delegate-claude-codex/scripts/delegate.mjs
  // -> <plugin_root>/scripts/delegate.mjs
  candidates.push(path.resolve(__dirname, "../../../scripts/delegate.mjs"));

  const agyConfigDir = String(process.env.ANTIGRAVITY_CONFIG_DIR || "").trim()
    ? path.resolve(String(process.env.ANTIGRAVITY_CONFIG_DIR).trim())
    : path.join(os.homedir(), ".gemini", "config");
  candidates.push(
    path.join(agyConfigDir, "plugins", "external-swarm", "scripts", "delegate.mjs"),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "";
}

const target = resolveDelegateTarget();
if (!target) {
  console.error(
    "delegate.mjs error: Unable to locate external-swarm/scripts/delegate.mjs. Run `node scripts/setup.mjs` inside the external-swarm plugin or set EXTERNAL_SWARM_PLUGIN_DIR.",
  );
  process.exit(1);
}

await import(pathToFileURL(target).href);
