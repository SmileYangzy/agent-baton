#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  BRIDGE_VERSION,
  MAX_IPC_BYTES,
  callBridge,
  getAgyAdapterPipePath,
  readOrCreateControlSecret,
} from "../../shared/protocol.mjs";

const HEARTBEAT_INTERVAL_MS = 15_000;
const token = crypto.randomBytes(32).toString("hex");
const tokenBuf = Buffer.from(token, "utf8");

function buildAdapterPipePath() {
  const base = getAgyAdapterPipePath();
  if (process.platform === "win32") {
    return `${base}-${process.pid}`;
  }
  const ext = path.extname(base);
  return `${base.slice(0, base.length - ext.length)}-${process.pid}${ext || ".sock"}`;
}

const adapterPipePath = buildAdapterPipePath();

function log(msg) {
  try {
    process.stderr.write(`[agent-baton-adapter v${BRIDGE_VERSION} pid=${process.pid}] ${msg}\n`);
  } catch {}
}

function verifyToken(candidate) {
  if (typeof candidate !== "string" || !candidate) return false;
  const candBuf = Buffer.from(candidate, "utf8");
  if (candBuf.length !== tokenBuf.length) return false;
  return crypto.timingSafeEqual(candBuf, tokenBuf);
}

async function execCallLs(method, body = {}, opts = {}) {
  const address = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!address || !csrf) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable in Antigravity adapter environment.");
  }
  const timeoutMs = Math.max(1000, Math.min(Number(opts.timeoutMs) || 10_000, 60_000));
  const res = await fetch(`http://${address}/product.v1.ConversationService/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      "x-antigravity-csrf-token": csrf,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Antigravity ConversationService/${method} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

function execRunAgentApi(subArgs, opts = {}) {
  const exe = (process.env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
  if (!exe) {
    return Promise.reject(new Error("ANTIGRAVITY_AGENTAPI_EXE is not set; Antigravity adapter must be launched by Antigravity Desktop."));
  }
  const argsList = Array.isArray(subArgs) ? subArgs.map((a) => String(a)) : [];
  const fullArgs = /(?:language_server|agy)(?:\.exe)?$/i.test(exe) ? ["agentapi", ...argsList] : argsList;
  const childEnv = { ...process.env };
  if (opts?.projectId) childEnv.ANTIGRAVITY_PROJECT_ID = String(opts.projectId);
  const timeoutMs = Math.max(1000, Math.min(Number(opts?.timeoutMs) || 45_000, 120_000));

  return new Promise((resolve, reject) => {
    const child = spawn(exe, fullArgs, {
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      if (stderr.length < 1024 * 1024) stderr += chunk;
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    });
  });
}

if (process.platform !== "win32") {
  fs.mkdirSync(path.dirname(adapterPipePath), { recursive: true });
  try { fs.unlinkSync(adapterPipePath); } catch {}
}

const server = net.createServer((socket) => {
  let buf = Buffer.alloc(0);
  let responded = false;

  const reply = (obj) => {
    if (responded || socket.destroyed) return;
    responded = true;
    try { socket.end(JSON.stringify(obj) + "\n"); } catch {}
  };

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > MAX_IPC_BYTES) {
      reply({ ok: false, error: "Adapter request exceeds size limit" });
      socket.destroy();
      return;
    }
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    let req;
    try {
      req = JSON.parse(buf.subarray(0, nl).toString("utf8"));
    } catch (err) {
      reply({ ok: false, error: `Invalid JSON: ${err.message}` });
      return;
    }
    if (!verifyToken(req?.token)) {
      reply({ ok: false, error: "Unauthorized adapter call", code: "UNAUTHORIZED" });
      return;
    }
    const run = async () => {
      if (req.op === "runAgentApi") {
        return await execRunAgentApi(req.payload?.subArgs, req.payload?.opts);
      }
      if (req.op === "callLs") {
        return await execCallLs(req.payload?.method, req.payload?.body, req.payload?.opts);
      }
      throw new Error(`Unknown adapter op: ${req.op}`);
    };
    void run()
      .then((result) => reply({ ok: true, result }))
      .catch((err) => reply({ ok: false, error: err?.message || String(err), code: err?.code || null }));
  });

  socket.on("error", () => {});
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(adapterPipePath, () => {
    server.removeListener("error", reject);
    resolve();
  });
});

log(`Antigravity adapter listening on ${adapterPipePath}`);

async function registerWithBroker() {
  try {
    await callBridge("register_agy_adapter", {
      pipePath: adapterPipePath,
      token,
      controlSecret: readOrCreateControlSecret(),
      pid: process.pid,
      lsVersion: process.env.ANTIGRAVITY_LS_VERSION || null,
      projectId: process.env.ANTIGRAVITY_PROJECT_ID || null,
    }, { timeoutMs: 8000 });
  } catch (err) {
    log(`Broker registration retry pending: ${err?.message || err}`);
  }
}

await registerWithBroker();
const heartbeat = setInterval(() => {
  void registerWithBroker();
}, HEARTBEAT_INTERVAL_MS);
heartbeat.unref?.();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat);
  try {
    await callBridge("unregister_agy_adapter", { token, controlSecret: readOrCreateControlSecret() }, { timeoutMs: 2500, autoStartBroker: false });
  } catch {}
  try {
    await new Promise((resolve) => server.close(() => resolve()));
  } catch {}
  if (process.platform !== "win32") {
    try { fs.unlinkSync(adapterPipePath); } catch {}
  }
  log(`Stopped (${signal})`);
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
