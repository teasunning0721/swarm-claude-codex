import { fork } from "node:child_process";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { recoverInterruptedUpdate } from "../../lib/update-recovery.mjs";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const host = "127.0.0.1";
const recoveryOptions = { pluginRoot: path.resolve(dirname, "../.."), env: process.env };
const recoveryDeadline = Date.now() + 7000;
while (recoverInterruptedUpdate(recoveryOptions).reason === "update_in_progress") {
  if (Date.now() >= recoveryDeadline) {
    console.error("[sidecar] startup deferred: an update is still applying.");
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function resolvePort() {
  const raw = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? process.env.EXTERNAL_SWARM_PORT ?? process.env.PORT ?? "0";
  const port = Number.parseInt(raw, 10);
  return Number.isInteger(port) && port >= 0 ? port : 0;
}

let activeWorker = null;
let activeWorkerPort = 0;
let publicPort = 0;
let shuttingDown = false;
let reloadInFlight = false;
const workers = new Set();
const drainingWorkers = new Set();
const proxySockets = new Set();

const server = net.createServer((socket) => {
  socket.on("error", () => socket.destroy());
  if (!activeWorkerPort || shuttingDown) {
    socket.destroy();
    return;
  }
  const upstream = net.connect({ host, port: activeWorkerPort });
  proxySockets.add(socket);
  proxySockets.add(upstream);
  upstream.on("error", () => upstream.destroy());
  socket.on("close", () => { proxySockets.delete(socket); upstream.destroy(); });
  upstream.on("close", (hadError) => {
    proxySockets.delete(upstream);
    if (hadError || !upstream.readableEnded) socket.destroy();
  });
  socket.pipe(upstream).pipe(socket);
});

function tell(worker, type, onError = () => {}) {
  if (worker.connected) {
    try { worker.send({ type }, (err) => { if (err) onError(err); }); }
    catch (err) { onError(err); }
  } else {
    onError(new Error("Worker IPC is disconnected."));
  }
}

function terminate(worker, signal = "SIGTERM") {
  try { worker.kill(signal); } catch { /* already exited */ }
}

function startWorker() {
  return new Promise((resolve, reject) => {
    const worker = fork(path.join(dirname, "server.mjs"), [], {
      cwd: dirname,
      env: { ...process.env, EXTERNAL_SWARM_INTERNAL_WORKER: "1", EXTERNAL_SWARM_LAUNCHER_VERSION: "1" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    workers.add(worker);
    worker.stdout.pipe(process.stdout, { end: false });
    worker.stderr.pipe(process.stderr, { end: false });

    let ready = false;
    const failure = (err) => {
      if (ready) return;
      clearTimeout(deadline);
      terminate(worker, "SIGKILL");
      reject(err);
    };
    const deadline = setTimeout(() => failure(new Error("Worker readiness timed out.")), 10_000);
    worker.on("error", failure);
    worker.once("exit", (code, signal) => {
      workers.delete(worker);
      drainingWorkers.delete(worker);
      failure(new Error("Worker exited before readiness: " + (signal || code)));
      if (worker === activeWorker && !shuttingDown) shutdown(1);
      if (shuttingDown && workers.size === 0) process.exit(process.exitCode || 0);
    });
    worker.on("message", (message) => {
      if (!ready && message?.type === "ready" && Number.isInteger(message.port) &&
          message.port > 0 && message.port <= 65535 && typeof message.version === "string" &&
          typeof message.bootId === "string") {
        ready = true;
        clearTimeout(deadline);
        resolve({ worker, port: message.port });
      } else if (message?.type === "hot-reload" && worker === activeWorker) {
        void reload();
      }
    });
  });
}

async function reload() {
  if (reloadInFlight || shuttingDown) return;
  reloadInFlight = true;
  try {
    const next = await startWorker();
    if (shuttingDown) { terminate(next.worker); return; }
    const old = activeWorker;
    activeWorker = next.worker;
    activeWorkerPort = next.port;
    drainingWorkers.add(old);
    tell(old, "drain", () => terminate(old));
  } catch (err) {
    if (!shuttingDown) console.error("[sidecar] hot-reload failed:", err.message);
  } finally {
    reloadInFlight = false;
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exitCode = code;
  server.close();
  for (const socket of proxySockets) socket.destroy();
  for (const worker of workers) {
    tell(worker, "shutdown");
    terminate(worker);
  }
  if (!workers.size) process.exit(code);
  setTimeout(() => {
    for (const worker of workers) terminate(worker, "SIGKILL");
    process.exit(code);
  }, 900).unref();
}

server.on("error", (err) => {
  console.error("[sidecar] listener failed:", err.message);
  shutdown(1);
});
process.once("SIGTERM", () => shutdown());
process.once("SIGINT", () => shutdown());

try {
  await Promise.all([
    new Promise((resolve) => server.listen(resolvePort(), host, () => {
      publicPort = server.address().port;
      resolve();
    })),
    startWorker().then(({ worker, port }) => {
      activeWorker = worker;
      activeWorkerPort = port;
    }),
  ]);
  if (!shuttingDown) console.log(`[sidecar] listening on 127.0.0.1:${publicPort}`);
} catch (err) {
  if (!shuttingDown) console.error("[sidecar] startup failed:", err.message);
  shutdown(1);
}
