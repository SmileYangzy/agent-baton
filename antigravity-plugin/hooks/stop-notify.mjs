import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { callBridge, getStopSpoolDir } from "../shared/protocol.mjs";

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;

let payload = null;
try {
  payload = JSON.parse(raw || "{}");
} catch (err) {
  process.stderr.write(`[agent-baton stop-notify] Invalid stdin JSON: ${err?.message || err}\n`);
}

if (payload?.conversationId) {
  try {
    await callBridge("stop_event", payload, { timeoutMs: 12_000 });
  } catch (err) {
    process.stderr.write(`[agent-baton stop-notify] IPC failed, spooling Stop event for replay: ${err?.message || err}\n`);
    try {
      const spoolDir = getStopSpoolDir();
      fs.mkdirSync(spoolDir, { recursive: true });
      const filename = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`;
      const tmp = path.join(spoolDir, `${filename}.tmp`);
      const dst = path.join(spoolDir, filename);
      fs.writeFileSync(tmp, JSON.stringify({ ...payload, _spooledAt: Date.now() }) + "\n", "utf8");
      fs.renameSync(tmp, dst);
    } catch (spoolErr) {
      process.stderr.write(`[agent-baton stop-notify] Failed to spool Stop event: ${spoolErr?.message || spoolErr}\n`);
    }
  }
}

process.stdout.write("{}");
