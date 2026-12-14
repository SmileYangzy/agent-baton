import { callBridge } from "../shared/protocol.mjs";
import { readTasksSnapshot } from "../shared/store.mjs";

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;

let payload = {};
try {
  payload = JSON.parse(raw || "{}");
} catch {}

const sessionId = String(payload?.session_id || process.env.CLAUDE_CODE_SESSION_ID || "").trim();
const eventName = String(payload?.hook_event_name || "").trim();

// Startup context may never reach a model turn. Leave the reply queued for maintenance or a prompt.
if (!sessionId || eventName !== "UserPromptSubmit") {
  process.exit(0);
}

function readOfflinePending(sid) {
  const snap = readTasksSnapshot();
  const list = [];
  for (const t of Object.values(snap.tasks || {})) {
    if (!Array.isArray(t?.pendingReplies)) continue;
    for (const r of t.pendingReplies) {
      const target = r?.targetSessionId || t?.originClaude?.sessionId || null;
      if (target === sid) list.push({ conversationId: t.conversationId, title: t.title, ...r });
    }
  }
  for (const ct of Object.values(snap.claudeTasks || {})) {
    if (!Array.isArray(ct?.pendingClaudeDeliveries)) continue;
    for (const r of ct.pendingClaudeDeliveries) {
      if (r?.targetSessionId === sid) list.push({ claudeSessionId: ct.claudeSessionId, title: ct.title, ...r });
    }
  }
  for (const xt of Object.values(snap.codexTasks || {})) {
    if (!Array.isArray(xt?.pendingReplies)) continue;
    for (const r of xt.pendingReplies) {
      if (r?.targetSessionId === sid) list.push({ codexThreadId: xt.codexThreadId || xt.taskId, title: xt.title, ...r });
    }
  }
  for (const c of Object.values(snap.councils || {})) {
    const r = c?.pendingClaudeDelivery;
    if (r && r.targetSessionId === sid) list.push({ councilId: c.councilId, title: r.title, ...r });
  }
  list.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  return list;
}

let replies = [];
let remaining = 0;
let online = false;

try {
  // The desktop tab id (local_…) lets the Broker hand over replies addressed to this tab's earlier CLI session ids.
  const hostSessionId = String(process.env.CLAUDE_CODE_HOST_SESSION_ID || "").trim() || undefined;
  const res = await callBridge("peek_pending", { sessionId, hostSessionId, limit: 10, maxBytes: 512 * 1024 }, { timeoutMs: 2500, autoStartBroker: false });
  if (Array.isArray(res?.replies)) replies = res.replies;
  remaining = Number(res?.remaining || 0);
  online = true;
} catch {
  const offlineAll = readOfflinePending(sessionId);
  if (offlineAll.length > 10) {
    remaining = offlineAll.length - 10;
    replies = offlineAll.slice(0, 10);
  } else {
    replies = offlineAll;
  }
}

if (replies.length === 0) {
  process.exit(0);
}

const header = online
  ? `以下为本会话离线/重启期间错过的跨端任务回报${remaining > 0 ? `（本次显示 ${replies.length} 条，另有 ${remaining} 条待下次提示补收）` : ""}：`
  : "以下是 Agent Baton Broker 离线期间的待收回报，只读显示，尚未确认：";

const body = [header, ...replies.map((r) => r.text)].join("\n\n---\n\n");
const out = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: eventName,
    additionalContext: body,
  },
}) + "\n";

await new Promise((resolve, reject) => {
  process.stdout.write(out, (err) => (err ? reject(err) : resolve()));
});

if (online) {
  const replyIds = replies.map((r) => r.replyId).filter(Boolean);
  if (replyIds.length > 0) {
    try {
      await callBridge("ack_pending", { sessionId, replyIds }, { timeoutMs: 1500, autoStartBroker: false });
    } catch {}
  }
}
