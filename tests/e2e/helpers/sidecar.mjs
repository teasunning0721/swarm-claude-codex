import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import process from "node:process";
import { killPidTree, requirePluginFile } from "./cli.mjs";
import { REAL_LIVE_PORT, assertIsolatedStore } from "./env.mjs";

// WHATWG Fetch blocked ports (rejected by undici fetch() with "bad port" and Chrome ERR_UNSAFE_PORT).
// On Windows hosts with dynamic TCP port range starting at 1024, 127.0.0.1:0 can occasionally land on one.
export const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);

export async function startSidecar({
  swarmDir,
  token = crypto.randomBytes(12).toString("hex"),
  baseEnv = process.env,
  extraEnv = {},
  timeoutMs = 10000,
} = {}) {
  assertIsolatedStore(swarmDir);
  const mainPath = requirePluginFile("sidecars/board/main.mjs");

  const childEnv = {
    ...baseEnv,
    ...extraEnv,
    AGY_SWARM_CONSOLE_DIR: swarmDir,
    ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
    EXTERNAL_SWARM_PORT: "0",
    PORT: "0",
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
  };

  async function spawnOnce() {
    const child = spawn(process.execPath, [mainPath], {
      cwd: path.dirname(mainPath),
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let exited = false;

    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (child.pid) killPidTree(child.pid);
        reject(new Error(`Sidecar did not listen within ${timeoutMs}ms. stdout=${stdout} stderr=${stderr}`));
      }, timeoutMs);
      timer.unref();

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        const m = stdout.match(/\[sidecar\]\s+listening on\s+127\.0\.0\.1:(\d+)\r?\n/);
        if (m) {
          clearTimeout(timer);
          resolve(Number.parseInt(m[1], 10));
        }
      });

      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        exited = true;
        clearTimeout(timer);
        reject(new Error(`Sidecar exited prematurely (code=${code}). stdout=${stdout} stderr=${stderr}`));
      });
    });

    child.on("close", () => {
      exited = true;
    });

    async function stopChild() {
      if (exited || !child.pid) return;
      const closed = new Promise((resolve) => {
        if (exited) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1500);
        timer.unref();
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      killPidTree(child.pid);
      await closed;
    }

    return {
      child,
      port,
      stopChild,
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    };
  }

  let instance = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = await spawnOnce();
    if (
      Number.isInteger(candidate.port) &&
      candidate.port > 0 &&
      candidate.port !== REAL_LIVE_PORT &&
      !FETCH_BAD_PORTS.has(candidate.port)
    ) {
      instance = candidate;
      break;
    }
    await candidate.stopChild();
  }

  assert.ok(
    instance,
    `Failed to bind safe ephemeral sidecar port (avoiding ${REAL_LIVE_PORT} and FETCH_BAD_PORTS)`,
  );
  const { child, port, stopChild } = instance;

  const baseUrl = `http://127.0.0.1:${port}`;

  function url(p = "/") {
    return p.startsWith("http") ? p : `${baseUrl}${p.startsWith("/") ? p : `/${p}`}`;
  }

  function uiUrl(extraParams = {}) {
    const u = new URL(baseUrl + "/");
    if (token) u.searchParams.set("token", token);
    for (const [k, v] of Object.entries(extraParams)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async function rawFetch(p, opts = {}) {
    const { useToken = true, headers: customHeaders = {}, ...rest } = opts;
    const headers = new Headers(customHeaders);
    if (useToken && token && !headers.has("X-Sidecar-Token")) {
      headers.set("X-Sidecar-Token", token);
    }
    if (rest.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return fetch(url(p), { ...rest, headers });
  }

  async function fetchJson(p, opts = {}) {
    const res = await rawFetch(p, opts);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Leave json null if non-JSON response
    }
    return { status: res.status, ok: res.ok, headers: res.headers, text, json };
  }

  async function openSse(p = "/api/events", { useToken = true } = {}) {
    const ac = new AbortController();
    const res = await rawFetch(p, {
      useToken,
      signal: ac.signal,
      headers: { Accept: "text/event-stream" },
    });
    assert.equal(res.status, 200, `Expected SSE 200 on ${p}, got ${res.status}`);
    assert.ok(res.body, "SSE response missing readable body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const queue = [];
    const waiters = [];
    let closed = false;

    function pushFrame(rawFrame) {
      const lines = rawFrame.split(/\r?\n/);
      let eventName = "message";
      const dataLines = [];
      for (const line of lines) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join("\n");
      let data = rawData;
      try {
        data = JSON.parse(rawData);
      } catch {
        // Keep string
      }
      const frame = { event: eventName, data, raw: rawData };
      if (waiters.length > 0) {
        const w = waiters.shift();
        w.resolve(frame);
      } else {
        queue.push(frame);
      }
    }

    (async () => {
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split(/\r?\n\r?\n/);
          buf = parts.pop() ?? "";
          for (const part of parts) {
            pushFrame(part);
          }
        }
      } catch {
        // Aborted/closed
      } finally {
        closed = true;
        while (waiters.length > 0) {
          const w = waiters.shift();
          w.reject(new Error("SSE stream closed"));
        }
      }
    })();

    function nextEvent(waitMs = 5000) {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift());
      }
      if (closed) {
        return Promise.reject(new Error("SSE stream closed"));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting ${waitMs}ms for SSE event`));
        }, waitMs);
        timer.unref();
        const wrappedResolve = (frame) => {
          clearTimeout(timer);
          resolve(frame);
        };
        const wrappedReject = (err) => {
          clearTimeout(timer);
          reject(err);
        };
        waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
      });
    }

    async function waitForEvent(predicate, waitMs = 6000) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        const rem = Math.max(50, deadline - Date.now());
        const ev = await nextEvent(rem);
        if (predicate(ev)) return ev;
      }
      throw new Error(`Timed out waiting ${waitMs}ms for matching SSE event`);
    }

    function close() {
      closed = true;
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }

    return { nextEvent, waitForEvent, close };
  }

  async function stop() {
    await stopChild();
  }

  return {
    port,
    baseUrl,
    token,
    pid: child.pid,
    get stdout() { return instance.stdout; },
    get stderr() { return instance.stderr; },
    url,
    uiUrl,
    fetch: rawFetch,
    fetchJson,
    openSse,
    stop,
  };
}
