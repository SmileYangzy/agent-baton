import { randomUUID } from "node:crypto";

// The caller chooses importance. Do not infer it from the prompt or title.
export function launchPolicy(target, payload, { handoff = false, needsDesktop = false } = {}) {
  const background = target === "codex" ? "exec" : "background";
  const mode = String(payload.mode ?? "auto").trim().toLowerCase();
  if (!["auto", "desktop_relay", background].includes(mode)) {
    throw new Error(`Unsupported mode '${mode}'. Use 'auto', 'desktop_relay', or '${background}'.`);
  }
  const visibility = payload.visibility ?? (mode === background ? "background"
    : mode === "desktop_relay" || handoff || needsDesktop ? "required" : "preferred");
  if (!["required", "preferred", "background"].includes(visibility)) {
    throw new Error("Invalid visibility. Use required, preferred or background.");
  }
  if (needsDesktop && (mode === background || visibility === "background")) {
    throw new Error("Requested capabilities require Codex Desktop host access and cannot run in external 'codex exec'.");
  }
  if ((mode === background && visibility !== "background") ||
      (mode === "desktop_relay" && visibility !== "required") ||
      (payload.relaySessionId && visibility === "background")) {
    throw new Error("Conflicting mode, visibility or relay_session_id. Use visibility alone or mode='auto'.");
  }
  return needsDesktop ? "required" : visibility;
}

// No timestamp is inferred from an empty queue: old ledgers and untracked results have no receipt.
export function taskPhase(task, relay) {
  if (!task) {
    if (relay?.status === "relaying") return "awaiting_confirmation";
    return relay?.status === "bound" ? "created" : relay?.status ?? "unknown";
  }
  switch (task.status) {
    case "waiting_for_desktop": return "queued";
    case "relaying": return "dispatched";
    case "running": return task.mode === "exec" && !task.codexThreadId ? "dispatched" : "created";
    case "completed": return task.lastReplyDeliveredAt && task.lastReplyTurnSeq === task.turnSeq ? "returned" : "completed";
    default: return task.status ?? "unknown";
  }
}

export function beginReply(task, replyId) {
  task.lastReplyId = replyId;
  task.lastReplyTurnSeq = task.turnSeq;
  task.lastReplyDeliveredAt = null;
}

export function retargetReply(task, previousId) {
  const id = randomUUID();
  if (previousId && previousId === task.lastReplyId) task.lastReplyId = id;
  return id;
}

// Record delivery only when an ACK removes the exact reply for this turn, in the same store transaction.
export function acknowledge(task, queue, matches, now = new Date().toISOString()) {
  task[queue] = task[queue].filter(item => {
    if (!matches(item)) return true;
    if (item.replyId && task.lastReplyId === item.replyId && task.lastReplyTurnSeq === task.turnSeq) {
      task.lastReplyDeliveredAt = now;
    }
    return false;
  });
}
