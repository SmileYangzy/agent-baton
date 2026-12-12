import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { callBridge, getStateDir } from "../shared/protocol.mjs";
import { readTasksSnapshot } from "../shared/store.mjs";
import { findDesktopRecordByHostId } from "../shared/desktop-sessions.mjs";

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;

let payload = null;
try {
  payload = JSON.parse(raw || "{}");
} catch (err) {
  process.stderr.write(`[agent-baton claude-stop] Invalid stdin JSON: ${err?.message || err}\n`);
}

const sessionId = String(payload?.session_id || process.env.CLAUDE_CODE_SESSION_ID || "").trim();
if (sessionId) {
  // Capture timestamp & reserved turnSeq AT HOOK ENTRY so a slow IPC timeout can never masquerade as a newer turn.
  const observedAt = Date.now();
  let expectedTurnSeq = null;
  let trackedAwaiting = false;
  const hostSessionId = String(process.env.CLAUDE_CODE_HOST_SESSION_ID || "").trim();
  try {
    const snap = readTasksSnapshot();
    const taskFor = (id) => snap?.claudeTasks?.[id] || snap?.claudeTasks?.[`bg:${String(id).slice(0, 8).toLowerCase()}`];
    let cur = taskFor(sessionId);
    if (!cur && hostSessionId) {
      // This tab may continue a bridge task under a new CLI id (imported into the sidebar, model switch): check its
      // earlier ids, preferring a task still waiting for this turn over one that already finished.
      const rec = findDesktopRecordByHostId(hostSessionId);
      const found = (rec?.priorCliSessionIds || []).map(taskFor).filter(Boolean);
      cur = found.find((t) => t.awaitingReply) || found[0];
    }
    if (cur && typeof cur.turnSeq === "number") expectedTurnSeq = cur.turnSeq;
    trackedAwaiting = Boolean(cur?.awaitingReply);
  } catch {}

  const event = {
    ...payload,
    session_id: sessionId,
    ...(hostSessionId ? { host_session_id: hostSessionId } : {}),
    _observedAt: observedAt,
    ...(expectedTurnSeq !== null ? { _expectedTurnSeq: expectedTurnSeq } : {}),
  };

  try {
    await callBridge("claude_stop_event", event, { timeoutMs: 12_000, autoStartBroker: trackedAwaiting });
  } catch (err) {
    if (trackedAwaiting) {
      try {
        const spoolDir = path.join(getStateDir(), "spool-claude-stops");
        fs.mkdirSync(spoolDir, { recursive: true });
        const fn = `${observedAt}-${crypto.randomBytes(4).toString("hex")}.json`;
        const tmp = path.join(spoolDir, `${fn}.tmp`);
        const dst = path.join(spoolDir, fn);
        fs.writeFileSync(tmp, JSON.stringify(event) + "\n", "utf8");
        fs.renameSync(tmp, dst);
      } catch {}
    }
    process.stderr.write(`[agent-baton claude-stop] ${err?.message || err}\n`);
  }
}
