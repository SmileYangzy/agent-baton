#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  callBridge,
  getStateDir,
  getTasksFilePath,
} from "../shared/protocol.mjs";
import { readTasksSnapshot } from "../shared/store.mjs";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function spoolEvent(payload) {
  try {
    const dir = path.join(getStateDir(), "spool-codex-stops");
    fs.mkdirSync(dir, { recursive: true });
    const fn = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`;
    const tmp = path.join(dir, `${fn}.tmp`);
    const dst = path.join(dir, fn);
    fs.writeFileSync(tmp, JSON.stringify({ ...payload, _spooledAt: Date.now() }) + "\n", "utf8");
    fs.renameSync(tmp, dst);
  } catch {}
}

try {
  const raw = (await readStdin()).trim();
  if (!raw) process.exit(0);
  const payload = JSON.parse(raw);
  const threadId = String(payload.thread_id || payload.threadId || payload.session_id || payload.sessionId || "").trim();
  if (!threadId) process.exit(0);

  // Fast-path exit for untracked normal Codex threads so regular Codex turns pay zero IPC overhead.
  const snap = readTasksSnapshot(getTasksFilePath());
  const isTracked = Boolean(snap.codexTasks?.[threadId]);
  const hasInFlightCreate = Object.values(snap.codexRelayJobs || {}).some(
    (j) => j?.type === "create_thread" && (j.status === "pending" || j.status === "dispatched" || j.status === "needs_reconcile"),
  );
  if (!isTracked && !hasInFlightCreate) {
    process.exit(0);
  }

  try {
    await callBridge("codex_stop_event", payload, { timeoutMs: 8000 });
  } catch {
    spoolEvent(payload);
  }
} catch {}

process.exit(0);
