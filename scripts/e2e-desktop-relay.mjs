#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { CODEX_HOOK_TRUST_HELP, inspectCodexStopHook } from "../shared/codex-hook-trust.mjs";
import { findCodexRolloutPath } from "../shared/codex-hygiene.mjs";
import { callBridge, getBridgePipePath } from "../shared/protocol.mjs";

export const SMOKE_TOKEN = "BATON-DESKTOP-RELAY-OK";
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const usage = "Usage: node scripts/e2e-desktop-relay.mjs <nested-task-cwd> <disposable-codex-origin-thread-id>";

function isStrictAncestor(parent, child) {
  const normalized = (value) => path.resolve(value).replace(/\\/g, "/").toLowerCase();
  const root = normalized(parent).replace(/\/+$/, "") + "/";
  const cwd = normalized(child).replace(/\/+$/, "") + "/";
  return root !== cwd && cwd.startsWith(root);
}

export async function runDesktopRelaySmoke({ cwd, originThreadId, timeoutMs = 240_000, pollMs = 2000,
  bridge = (action, payload, timeout = 5000) => callBridge(action, payload, {
    autoStartBroker: false, timeoutMs: timeout, pipePath: getBridgePipePath(),
  }), inspect = inspectCodexStopHook,
  originAvailable = async (id) => Boolean((await findCodexRolloutPath(id))?.rolloutPath),
} = {}) {
  if (!cwd || !UUID.test(originThreadId || "")) throw new Error(usage);
  cwd = path.resolve(cwd);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Task cwd must be an existing nested directory.");
  const ready = await bridge("ping", {});
  if (!ready.codexRelayOnline) throw new Error("Codex Desktop Relay is offline. Start $baton-relay and retry.");
  if (ready.codexRelayThreadId?.toLowerCase() === originThreadId.toLowerCase()) throw new Error("Use a separate disposable Codex thread as the reply target, not the Relay tab.");
  const hook = await inspect({ cwd });
  if (hook.trustStatus !== "trusted") throw new Error(`Codex Stop hook is not trusted (${hook.trustStatus ?? hook.status}). ${CODEX_HOOK_TRUST_HELP}`);
  if (!await originAvailable(originThreadId)) throw new Error("Reply target does not have a local Codex rollout. Open a disposable Codex Desktop chat and send a message first.");
  const { task: originTask } = await bridge("codex_task_status", { codexThreadId: originThreadId });
  if (originTask) throw new Error("Reply target is a tracked task; use an untracked disposable Codex thread.");

  const started = Date.now();
  const { taskId } = await bridge("codex_new_task", {
    cwd, codexThreadId: originThreadId, originKind: "codex", mode: "desktop_relay", modelCheck: false,
    title: "Agent Baton Desktop Relay smoke test",
    prompt: `Reply with exactly this token: ${SMOKE_TOKEN}`,
  }, 40_000);
  if (!taskId) throw new Error("Broker did not return a task ID.");
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    const { task } = await bridge("codex_task_status", { taskId });
    if (task?.status === "error") throw new Error(`${taskId}: ${task.lastError || "desktop dispatch failed"}`);
    if (task?.lastDeliveryError) throw new Error(`${taskId}: ${task.lastDeliveryError}`);
    if (task?.lastReplyDeliveredAt) {
      if (!isStrictAncestor(task.codexProjectPath || cwd, cwd)) throw new Error(`${taskId}: Relay did not ACK a strict ancestor project; choose a cwd not registered as a project.`);
      if (task.lastReplySummary?.trim() !== SMOKE_TOKEN) throw new Error(`${taskId}: reply did not match the smoke token.`);
      if (!["hook", "rollout"].includes(task.lastReplySource)) throw new Error(`${taskId}: Broker did not record the reply source.`);
      return { taskId, codexThreadId: task.codexThreadId, source: task.lastReplySource, elapsedMs: Date.now() - started };
    }
    await sleep(Math.max(0, Math.min(pollMs, deadline - Date.now())));
  }
  throw new Error(`${taskId}: timed out after ${(Date.now() - started) / 1000}s waiting for the reply delivery ACK.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , cwd, originThreadId] = process.argv;
  if (cwd === "--help" || cwd === "-h") {
    console.log(usage);
  } else {
    try {
      const result = await runDesktopRelaySmoke({ cwd, originThreadId });
      console.log(`PASS ${result.taskId} (${result.codexThreadId}) in ${(result.elapsedMs / 1000).toFixed(1)}s; reply source: ${result.source}`);
    } catch (err) {
      console.error(`FAIL: ${err.message}`);
      process.exitCode = 1;
    }
  }
}
