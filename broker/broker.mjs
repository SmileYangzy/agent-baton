#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_VERSION,
  getBridgePipePath,
  getStateDir,
  launchBrokerViaWmi,
} from "../shared/protocol.mjs";
import { listSessionScopedEnvKeys, shouldRelaunchBrokerCleanly } from "../shared/runtime-env.mjs";
import { createBridgeController, startBridgeServer } from "./controller.mjs";

const stateDir = getStateDir();
fs.mkdirSync(stateDir, { recursive: true });
const logFile = path.join(stateDir, "broker.log");
const pidFile = path.join(stateDir, "broker.pid");

function writeLog(msg) {
  const line = `[${new Date().toISOString()}] [agent-baton-broker v${BRIDGE_VERSION} pid=${process.pid}] ${msg}\n`;
  try {
    fs.appendFileSync(logFile, line, "utf8");
  } catch {}
  try {
    process.stderr.write(line);
  } catch {}
}

function pipeAlive(pipePath) {
  return new Promise((resolve) => {
    const s = net.connect({ path: pipePath });
    const done = (v) => {
      try { s.destroy(); } catch {}
      resolve(v);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

// Started directly by some client (an older MCP server, the Antigravity adapter, a hook): hand over to a clean copy
// started through WMI (user's default environment, outside the caller's job object) before taking the pipe.
if (shouldRelaunchBrokerCleanly(process.env, process.argv)) {
  const pipePath = getBridgePipePath();
  if (await pipeAlive(pipePath)) process.exit(0);
  const inherited = listSessionScopedEnvKeys(process.env);
  const res = await launchBrokerViaWmi({
    nodeBin: process.execPath,
    script: fileURLToPath(import.meta.url),
    extraArgs: ["--relaunched"],
    cwd: stateDir,
  });
  if (res.ok) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await pipeAlive(pipePath)) {
        const carried = inherited.length > 8 ? `${inherited.slice(0, 8).join(", ")} … (${inherited.length} in total)` : inherited.join(", ");
        writeLog(`Handed over to a clean WMI-started Broker (pid ${res.pid}); this direct start${inherited.length ? ` carried ${carried}` : " came from a client's direct spawn"}.`);
        process.exit(0);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    writeLog(`WMI-started Broker (pid ${res.pid}) did not take the pipe within 8s; continuing in this process.`);
  } else {
    writeLog(`Clean WMI relaunch failed (${res.error}); continuing in this process.`);
  }
}

let srv = null;
let exiting = false;

async function gracefulShutdown(signal = "shutdown") {
  if (exiting) return;
  exiting = true;
  writeLog(`Shutting down (${signal})`);
  try {
    if (srv) await srv.close();
  } catch {}
  try {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
      fs.unlinkSync(pidFile);
    }
  } catch {}
  process.exit(0);
}

const controller = createBridgeController({
  onShutdown: () => gracefulShutdown("ipc_shutdown"),
  log: writeLog,
});

try {
  srv = await startBridgeServer({
    pipePath: getBridgePipePath(),
    controller,
    log: writeLog,
  });
  try {
    fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
  } catch {}
} catch (err) {
  if (err?.code === "EADDRINUSE") {
    // Another Broker instance already owns the named pipe (normal on concurrent auto-start).
    process.exit(0);
  }
  writeLog(`Fatal startup error: ${err?.message || err}`);
  process.exit(1);
}

process.once("SIGINT", () => void gracefulShutdown("SIGINT"));
process.once("SIGTERM", () => void gracefulShutdown("SIGTERM"));
