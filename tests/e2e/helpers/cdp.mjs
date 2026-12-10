import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { killPidTree } from "./cli.mjs";
import { removeDirBestEffort } from "./env.mjs";

export function findBrowserBin(env = process.env, platform = process.platform) {
  for (const key of ["CHROME_BIN", "EDGE_BIN", "BROWSER_BIN"]) {
    const val = (env[key] || "").trim();
    if (val && fs.existsSync(val)) return val;
  }

  const candidates = [];
  if (platform === "win32") {
    const progFiles = env.ProgramFiles || "C:\\Program Files";
    const progFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(progFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(progFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(progFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(progFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    const rawPath = env.PATH || "";
    for (const dir of rawPath.split(path.delimiter)) {
      if (!dir) continue;
      for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
        candidates.push(path.join(dir, name));
      }
    }
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
    );
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // Try next
    }
  }
  return "";
}

async function resolveDevToolsEndpoint(userDataDir, stderrRef, timeoutMs) {
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = stderrRef.text.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/);
    if (m) {
      return { port: Number.parseInt(m[2], 10), browserWsUrl: m[1] };
    }
    if (fs.existsSync(portFile)) {
      const lines = fs.readFileSync(portFile, "utf8").split(/\r?\n/).filter(Boolean);
      const port = Number.parseInt(lines[0] || "", 10);
      if (Number.isInteger(port) && port > 0) {
        return { port, browserWsUrl: `ws://127.0.0.1:${port}${lines[1] || ""}` };
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Object.assign(
    new Error(`Browser DevTools endpoint not ready within ${timeoutMs}ms. stderr=${stderrRef.text}`),
    { code: "CDP_ENDPOINT_TIMEOUT" },
  );
}

async function launchCdpOnce({ browserBin, url, width, height, timeoutMs }) {
  const userDataDir = (fs.realpathSync.native || fs.realpathSync)(
    fs.mkdtempSync(path.join(os.tmpdir(), "ext-swarm-cdp-")),
  );
  const stderrRef = { text: "" };
  const args = [
    "--headless=new",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--window-size=${width},${height}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];

  const child = spawn(browserBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderrRef.text += chunk; });

  let ws = null;
  let closed = false;

  async function cleanup() {
    if (closed) return;
    closed = true;
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const t = setTimeout(resolve, 1000);
      t.unref();
      child.once("close", () => { clearTimeout(t); resolve(); });
    });
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id: 0, method: "Browser.close", params: {} }));
        await new Promise((r) => setTimeout(r, 150));
        ws.close();
      }
    } catch {
      // ignore
    }
    if (child.pid) killPidTree(child.pid);
    await exited;
    await new Promise((r) => setTimeout(r, 150));
    removeDirBestEffort(userDataDir);
  }

  try {
    const { port } = await resolveDevToolsEndpoint(userDataDir, stderrRef, timeoutMs);
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    assert.equal(listRes.status, 200, "Failed to query browser /json/list");
    const targets = await listRes.json();
    let pageTarget = Array.isArray(targets)
      ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
      : null;

    if (!pageTarget) {
      const newRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
      pageTarget = await newRes.json();
    }
    assert.ok(pageTarget?.webSocketDebuggerUrl, "No page WebSocket debugger URL found");

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket connect timeout")), 8000);
      timer.unref();
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
      ws.addEventListener("error", (ev) => { clearTimeout(timer); reject(new Error(`WebSocket error: ${ev.message || "unknown"}`)); });
    });

    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];
    const pageExceptions = [];
    const eventListeners = new Map();

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} error: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? JSON.stringify(a)).join(" ");
        consoleErrors.push(text);
      } else if (msg.method === "Log.entryAdded" && msg.params?.entry?.level === "error") {
        const entry = msg.params.entry;
        if (!String(entry.url || "").endsWith("/favicon.ico")) {
          consoleErrors.push(`${entry.source || "log"}: ${entry.text} (${entry.url || ""})`);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const ex = msg.params?.exceptionDetails;
        pageExceptions.push(ex?.exception?.description || ex?.text || JSON.stringify(ex));
      }

      if (msg.method && eventListeners.has(msg.method)) {
        for (const cb of [...eventListeners.get(msg.method)]) {
          cb(msg.params || {});
        }
      }
    });

    function send(method, params = {}, cmdTimeoutMs = 20000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP command ${method} timed out after ${cmdTimeoutMs}ms`));
        }, cmdTimeoutMs);
        timer.unref();
        pending.set(id, { method, resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    function once(eventName, waitMs = 8000) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          eventListeners.get(eventName)?.delete(handler);
          resolve(null);
        }, waitMs);
        timer.unref();
        const handler = (params) => {
          clearTimeout(timer);
          eventListeners.get(eventName)?.delete(handler);
          resolve(params);
        };
        if (!eventListeners.has(eventName)) eventListeners.set(eventName, new Set());
        eventListeners.get(eventName).add(handler);
      });
    }

    await send("Page.enable");
    await send("Runtime.enable");
    await send("DOM.enable");
    await send("Log.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    async function evaluate(expression, { awaitPromise = true } = {}) {
      const res = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise,
      });
      if (res.exceptionDetails) {
        const desc =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          JSON.stringify(res.exceptionDetails);
        throw new Error(`Page evaluation error: ${desc}`);
      }
      return res.result?.value;
    }

    async function navigate(targetUrl) {
      const loaded = once("Page.loadEventFired", 15000);
      await send("Page.navigate", { url: targetUrl }, 20000);
      await loaded;
      await waitForFunction(() => document.readyState === "complete", 15000);
    }

    async function waitForFunction(fnOrExpr, waitMs = 8000) {
      const expr = typeof fnOrExpr === "function" ? `Boolean((${fnOrExpr.toString()})())` : `Boolean(${fnOrExpr})`;
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        try {
          const val = await evaluate(expr);
          if (val) return true;
        } catch {
          // Retry until timeout
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.fail(`CDP waitForFunction timed out after ${waitMs}ms: ${expr.slice(0, 200)}`);
    }

    async function waitForSelector(selector, waitMs = 8000) {
      const expr = `(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
        return els.some((el) => {
          const st = getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden") return false;
          return el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0;
        });
      })()`;
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        const ok = await evaluate(expr);
        if (ok) return true;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.fail(`CDP waitForSelector timed out after ${waitMs}ms for selector: ${selector}`);
    }

    async function exists(selector) {
      return Boolean(await evaluate(`document.querySelector(${JSON.stringify(selector)}) !== null`));
    }

    async function text(selector) {
      return evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
    }

    async function click(selector) {
      const ok = await evaluate(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = els.find((node) => {
          const st = getComputedStyle(node);
          if (st.display === "none" || st.visibility === "hidden" || node.disabled) return false;
          return node.checkVisibility ? node.checkVisibility() : node.getClientRects().length > 0;
        });
        if (!el) return false;
        el.scrollIntoView({ block: "nearest" });
        el.click();
        return true;
      })()`);
      assert.ok(ok, `CDP click failed — visible element not found: ${selector}`);
    }

    async function clickByText(selector, pattern, waitMs = 5000) {
      const patSource = pattern instanceof RegExp ? pattern.source : String(pattern);
      const patFlags = pattern instanceof RegExp ? pattern.flags : "i";
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        const clicked = await evaluate(`(() => {
          const re = new RegExp(${JSON.stringify(patSource)}, ${JSON.stringify(patFlags)});
          const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
          for (const el of els) {
            const st = getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden" || el.disabled) continue;
            const visible = el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0;
            if (!visible) continue;
            const label = (el.textContent || el.getAttribute("aria-label") || el.title || "").trim();
            if (re.test(label)) {
              el.scrollIntoView({ block: "nearest" });
              el.click();
              return true;
            }
          }
          return false;
        })()`);
        if (clicked) return true;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.fail(`CDP clickByText failed — no visible ${selector} matching ${patSource}`);
    }

    async function fill(selector, value) {
      const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        el.value = ${JSON.stringify(String(value))};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      assert.ok(ok, `CDP fill failed — element not found: ${selector}`);
    }

    async function resize(newWidth, newHeight) {
      await send("Emulation.setDeviceMetricsOverride", {
        width: newWidth,
        height: newHeight,
        deviceScaleFactor: 1,
        mobile: false,
      });
    }

    async function postMessage(payload) {
      await evaluate(`window.postMessage(${JSON.stringify(payload)}, "*")`);
    }

    function assertNoRuntimeErrors() {
      assert.equal(
        consoleErrors.length,
        0,
        `Unexpected browser console errors:\n${consoleErrors.join("\n")}`,
      );
      assert.equal(
        pageExceptions.length,
        0,
        `Unexpected browser page exceptions:\n${pageExceptions.join("\n")}`,
      );
    }

    if (url) {
      await navigate(url);
    }

    return {
      consoleErrors,
      pageExceptions,
      send,
      evaluate,
      navigate,
      waitForFunction,
      waitForSelector,
      exists,
      text,
      click,
      clickByText,
      fill,
      resize,
      postMessage,
      assertNoRuntimeErrors,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function launchCdp({ url, width = 1100, height = 820, timeoutMs = 25000 } = {}) {
  if (typeof WebSocket !== "function") {
    throw new Error("Global WebSocket API is not available in this Node.js runtime (requires Node >= 22)");
  }
  const browserBin = findBrowserBin();
  assert.ok(browserBin, "No Chrome/Edge/Chromium binary found for CDP E2E tests");

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await launchCdpOnce({ browserBin, url, width, height, timeoutMs });
    } catch (err) {
      if (err?.code === "CDP_ENDPOINT_TIMEOUT" && attempt < 2) {
        continue;
      }
      throw err;
    }
  }
}
