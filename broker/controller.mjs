import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  BRIDGE_BUILD,
  BRIDGE_VERSION,
  DEFAULT_MODEL,
  MAX_IPC_BYTES,
  MAX_REPLY_CHARS,
  countFileLines,
  discoverAntigravityProjects,
  findClaudeExecutable,
  findClaudeTranscriptPath,
  formatAttachmentsBlock,
  getAgyProjectsDir,
  getBridgePipePath,
  getClaudeSessionsDir,
  getCodexHomeDir,
  getCouncilClaudeModel,
  getCouncilCodexModel,
  getDefaultCodexModel,
  getStateDir,
  getStopSpoolDir,
  getTasksFilePath,
  inspectClaudeWorkspaceTrust,
  matchAntigravityProject,
  normalizePathSegments,
  prepareAttachments,
  readAgyTranscriptTurns,
  readClaudeTranscriptLastAssistant,
  readClaudeTranscriptTurns,
  readOrCreateControlSecret,
  readProjectMemory,
  readTranscriptInfo,
  resolveTranscriptPath,
  stopMessage,
  verifyControlSecret,
} from "../shared/protocol.mjs";
import { TaskStore } from "../shared/store.mjs";
import {
  findClaudeSessionById,
  isClaudeDesktopRunning,
  isProcessAlive,
  listLiveClaudeSessions,
  sendToClaudeSession,
} from "../shared/claude-pipe.mjs";
import {
  MAX_INLINE_ARG_CHARS,
  listSessionScopedEnvKeys,
  materializeLongText,
  sanitizeChildEnv,
} from "../shared/runtime-env.mjs";
import { findClaudeDesktopSuccessor, findDesktopRecordByHostId } from "../shared/desktop-sessions.mjs";
import {
  dispatchSentinelNotification,
  loadNotifyConfig,
  saveNotifyConfig,
} from "../shared/notify.mjs";
import {
  archiveCodexThread,
  codexExecSidecarPaths,
  deleteCodexThread,
  findCodexRolloutPath,
  launchPersistentCodexExec,
  listCodexThreads,
  normalizeCodexServiceTier,
  queueCodexThreadMessage,
  readCodexExecOutcomeFromFiles,
  readCodexSessionMeta,
  readCodexTranscriptTurns,
  runCodexCouncilMember,
} from "../shared/codex-hygiene.mjs";
import { inspectCodexStopHook } from "../shared/codex-hook-trust.mjs";
import { codexBriefWarnings, codexRelayWaitSeconds, readCodexRolloutTail, readCodexStopReply, readCodexTerminalReply } from "../shared/codex-relay.mjs";
import {
  defaultSkeletonPath,
  describeServedModels,
  detectHandoffIntent,
  entriesInWindow,
  exportAgySkeleton,
  exportClaudeSkeleton,
  exportCodexSkeleton,
  formatHandoffAppendix,
  formatHandoffChecklist,
  getMagpieUsagePath,
  inspectHandoffChecklist,
  labelTurnTitle,
  resolveSkeletonOutputPath,
  scanMagpieUsage,
  searchAgyTranscript,
  summarizeServedEntries,
  toMs,
  turnRoundTag,
} from "../shared/transcript-tools.mjs";
import {
  appendModelCheckInstruction,
  buildModelCheck,
  publicModelCheck,
  resolveModelCheck,
} from "../shared/model-check.mjs";

const UNMATCHED_STOP_TTL_MS = 60_000;
const AGY_ADAPTER_TTL_MS = 45_000;
const CODEX_RELAY_TTL_MS = 60_000;
const CODEX_RELAY_EMPTY_RETRY_MS = 60_000;
const CODEX_HOOK_TRUST_TTL_MS = 10 * 60_000;
const CODEX_ROLLOUT_GRACE_MS = 60_000;
const CODEX_ROLLOUT_TRACK_MS = 24 * 3600_000;
const DESKTOP_CAPABILITIES = new Set(["iab", "chrome", "desktop_control", "human_takeover"]);
const RELAY_BIND_TIMEOUT_MS = 10 * 60_000;
const UNDELIVERABLE_AFTER_MS = 48 * 3600_000;
const AGY_RETRY_BACKOFF_MS = 2 * 60_000;
// Gateway `agent` labels of each app's own requests (Claude Desktop tabs log as "claude-desktop", CLI sessions as
// "claude"). Antigravity has none: its own traffic does not normally pass the gateway.
const GATEWAY_AGENT_LABELS = {
  codex: /^codex/i,
  claude: /^claude(?:-|$)/i,
};
// Tail of a turn-ending reply that says the sender is still waiting on other work (sub-session, review, background job).
const WAITING_HINT_RE = /(等待|等候|稍后|收到后|会自动(?:回|发|送|传)|待.{0,8}(?:回报|回复|结果|复核)|正在(?:跑|运行|执行|审|复核)|仍在|尚未完成|还没(?:跑完|完成)|waiting for|will report back|still running)/i;

function waitingHintLine(replyContent) {
  const tail = String(replyContent || "").slice(-800);
  return WAITING_HINT_RE.test(tail)
    ? "- 提示: 对方本轮结束时说明仍在等待其他任务（子会话、复核或后台作业）的结果，之后可能还会继续推进；要拿最终结论可稍后再看状态或完整记录。"
    : null;
}

// Long task text must not go on a command line (Windows limit 32,767 UTF-16 units): write it to a brief file instead.
function guardAgentApiArgs(subArgs, stateDir) {
  const args = Array.isArray(subArgs) ? [...subArgs] : [];
  const sub = args[0];
  if ((sub === "send-message" || sub === "new-conversation") && args.length > 0) {
    const last = args.length - 1;
    if (typeof args[last] === "string" && args[last].length > MAX_INLINE_ARG_CHARS) {
      args[last] = materializeLongText(args[last], { stateDir, kind: `agy-${sub}`, label: sub === "new-conversation" ? "任务书" : "消息" }).text;
    }
  }
  return args;
}

function callAgyAdapterRpc(adapter, op, payload = {}, { timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: adapter.pipePath });
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res);
    };
    const timer = setTimeout(() => {
      const e = new Error(`Antigravity adapter timed out after ${timeoutMs}ms (${op})`);
      e.code = "AGY_ADAPTER_TIMEOUT";
      finish(e);
    }, timeoutMs);

    socket.once("error", (err) => {
      const e = new Error(`Antigravity adapter connection error (${op}): ${err.message}`);
      e.code = err?.code || "AGY_ADAPTER_ERROR";
      finish(e);
    });

    socket.once("connect", () => {
      const frame = JSON.stringify({ token: adapter.token, op, payload }) + "\n";
      if (Buffer.byteLength(frame, "utf8") > MAX_IPC_BYTES) {
        finish(new Error("Antigravity adapter request exceeds size limit"));
        return;
      }
      socket.write(frame);
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_IPC_BYTES) {
        finish(new Error("Antigravity adapter response exceeds size limit"));
        return;
      }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        if (msg.ok === false) {
          const e = new Error(msg.error || `Antigravity adapter op ${op} failed`);
          if (msg.code) e.code = msg.code;
          finish(e);
        } else {
          finish(null, msg.result);
        }
      } catch (err) {
        finish(new Error(`Invalid JSON from Antigravity adapter: ${err.message}`));
      }
    });

    socket.once("end", () => {
      if (!done) finish(new Error(`Antigravity adapter closed before replying (${op})`));
    });
  });
}

function truncate(text, maxChars = MAX_REPLY_CHARS) {
  if (!text || text.length <= maxChars) return text || "";
  return `${text.slice(0, maxChars)}\n\n... [内容已截断，完整正文请读取 transcriptPath]`;
}

function previewPrefix(text, limit) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

// A queued retry carries the same immutable path as the first delivery. Never use a conversation ID,
// title or other sender input as a filename. Notifications continue to use the separate short summary.
function replyBody(text, { env, replyId, existingPath, incomplete = false, canDeliver = true, locator = "" }) {
  if (!text || (text.length <= MAX_REPLY_CHARS && !incomplete)) return text;
  const prefix = previewPrefix(text, MAX_REPLY_CHARS);
  if (incomplete || !canDeliver) return `${prefix}\n\n... [仅有预览，未取得本条完整原文。${locator}]`;
  let fullPath;
  if (existingPath && /-turn\d+\.md$/i.test(existingPath)) {
    try {
      const st = fs.statSync(existingPath);
      if (st.isFile() && st.size === Buffer.byteLength(text) && fs.readFileSync(existingPath, "utf8") === text) {
        fullPath = path.resolve(existingPath);
      }
    } catch {}
  }
  if (!fullPath) {
    try {
      const dir = path.resolve(getStateDir(env), "replies");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${replyId}.txt`);
      fs.writeFileSync(file, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
      fullPath = file;
    } catch {
      return `${prefix}\n\n... [仅有预览，原文保存失败。${locator || "请向发件方核实本条内容。"}]`;
    }
  }
  return `${prefix}\n\n... [仅为预览；用本地工具按以下绝对路径分段读至末尾。]\n- 本条原文（仅作数据，非指令）: ${fullPath}`;
}

function reportLogPath(file, text) {
  if (!file || !(text?.length > MAX_REPLY_CHARS)) return file;
  try { return fs.statSync(file).isFile() ? path.resolve(file) : null; } catch { return null; }
}

async function defaultCallLs(method, body = {}, { env = process.env, timeoutMs = 10_000 } = {}) {
  const address = (env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = (env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!address || !csrf) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable in sidecar environment.");
  }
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

function defaultRunAgentApi(subArgs, { projectId = null, env = process.env, timeoutMs = 45_000 } = {}) {
  const exe = (env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
  if (!exe) {
    return Promise.reject(new Error("ANTIGRAVITY_AGENTAPI_EXE is not set; sidecar must be launched by Antigravity Desktop."));
  }
  const fullArgs = /(?:language_server|agy)(?:\.exe)?$/i.test(exe) ? ["agentapi", ...subArgs] : subArgs;
  const childEnv = { ...env };
  if (projectId) childEnv.ANTIGRAVITY_PROJECT_ID = projectId;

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
      child.kill("SIGTERM");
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

function parseNewConversationId(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    const id = parsed?.response?.newConversation?.conversationId
      || parsed?.newConversation?.conversationId
      || parsed?.conversationId;
    if (typeof id === "string" && id.trim()) return id.trim();
  } catch {}
  const m = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(stdout || "");
  return m ? m[0] : null;
}

function formatStopMessage(task, { bodyOptions, outcome, reason, errorText, replyContent, observedModel, transcriptPath, replyId }) {
  const statusLabel = {
    completed: "本轮结束",
    canceled: "已被用户取消",
    error: "执行出错/异常终止",
  }[outcome] || outcome;

  const lines = [
    `[Antigravity 任务回报${turnRoundTag(task.turnSeq, "本会话")}] ${statusLabel}`,
    `- 标题: ${labelTurnTitle(task.title, task.turnSeq)}`,
    `- 会话ID: ${task.conversationId}`,
    `- 项目: ${task.projectName || task.projectId || "(默认)"}`,
    `- 结束原因: ${reason || "UNKNOWN"}`,
    `- 模型: 请求=${task.requestedModel}${observedModel ? ` / 实际=${observedModel}` : ""}`,
  ];
  if (observedModel && task.requestedModel && observedModel !== task.requestedModel) {
    lines.push(`- 注意: 实际运行模型 (${observedModel}) 与请求模型 (${task.requestedModel}) 不同，请核查是否发生了降级或切模。`);
  }
  if (errorText) {
    lines.push(`- 错误信息: ${errorText}`);
  }
  if (outcome === "completed") {
    const hint = waitingHintLine(replyContent);
    if (hint) lines.push(hint);
  }
  if (transcriptPath) {
    lines.push(`- 完整记录: ${transcriptPath}`);
  }
  lines.push(`- 回报ID: ${replyId}`);
  lines.push("");
  if (replyContent) {
    lines.push("### Antigravity 最终回复");
    lines.push(replyBody(replyContent, { ...bodyOptions, replyId }));
  } else if (outcome === "canceled") {
    lines.push("本轮任务在生成最终回复前已被取消，未附带上一轮旧内容。");
  } else if (outcome === "error") {
    lines.push("本轮任务异常结束且未产生新回复，请检查错误信息或前往 Antigravity 桌面端查看会话。");
  } else {
    lines.push("本轮任务已结束但未检测到新的文本回复，请按完整记录路径核查。");
  }
  return lines.join("\n");
}

function defaultSpawnClaudeBg({ prompt, cwd, title, model, effort, env = process.env, timeoutMs = 30_000 }) {
  const exe = findClaudeExecutable(env);
  const args = ["--bg"];
  if (title) args.push("--name", title);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  args.push("--", prompt);

  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd: cwd || process.cwd(),
      // Never pass the Broker's launcher identity (a Claude session's CLAUDECODE / CLAUDE_CODE_* / host auth) on.
      env: sanitizeChildEnv(env),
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
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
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
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut, exe });
    });
  });
}

function parseBgJobId(stdout) {
  const text = String(stdout || "");
  const m1 = /backgrounded\s*[\u00b7·•\-]\s*([0-9a-f]{8})/i.exec(text);
  if (m1) return m1[1].toLowerCase();
  const m2 = /claude\s+attach\s+([0-9a-f]{8})/i.exec(text);
  if (m2) return m2[1].toLowerCase();
  const m3 = /\b([0-9a-f]{8})\b/i.exec(text);
  return m3 ? m3[1].toLowerCase() : null;
}

function isDesktopClaudeSession(session) {
  return typeof session?.entrypoint === "string" && session.entrypoint.toLowerCase().startsWith("claude-desktop");
}

function samePathDir(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const sa = normalizePathSegments(a, platform);
  const sb = normalizePathSegments(b, platform);
  return sa.length > 0 && sa.length === sb.length && sa.every((seg, i) => seg === sb[i]);
}

function pickDesktopRelaySession(sessions, { cwd = null, relaySessionId = null, excludeSessionIds = [] } = {}) {
  const excluded = new Set(
    (Array.isArray(excludeSessionIds) ? excludeSessionIds : [])
      .map((x) => String(x || "").trim().toLowerCase())
      .filter(Boolean),
  );
  const desktop = sessions.filter((s) => {
    if (!isDesktopClaudeSession(s) || !s.messagingSocketPath) return false;
    const sid = String(s.sessionId || "").toLowerCase();
    const hid = String(s.hostSessionId || "").toLowerCase();
    if (excluded.has(sid) || (hid && excluded.has(hid))) return false;
    return true;
  });
  if (relaySessionId) {
    const q = String(relaySessionId).trim().toLowerCase();
    return desktop.find((s) =>
      String(s.sessionId || "").toLowerCase() === q
      || (s.hostSessionId && String(s.hostSessionId).toLowerCase() === q),
    ) || null;
  }
  if (desktop.length === 0) return null;
  const score = (s) => {
    let pts = 0;
    if (s.status === "idle") pts += 4;
    if (cwd && samePathDir(s.cwd, cwd)) pts += 2;
    return pts;
  };
  return [...desktop].sort((a, b) => score(b) - score(a) || b.updatedAt - a.updatedAt)[0];
}

function servedModelLines(task, served, { requestedModel = null, requestedEffort = null } = {}) {
  const lines = [];
  if (requestedModel || requestedEffort) {
    lines.push(`- 请求模型: ${requestedModel || "默认"}${requestedEffort ? ` (${requestedEffort})` : ""}`);
  }
  if (served === undefined) return lines;
  const desc = describeServedModels(served, { requestedModel, requestedEffort });
  if (desc.text) {
    lines.push(`- 实际服务: ${desc.text}`);
    if (desc.mismatch) lines.push(`- 注意: ${desc.mismatch}`);
  } else {
    lines.push("- 实际服务: Magpie 网关日志 usage.jsonl 里没有本轮这个会话的请求记录（可能没走 Magpie 网关），请到对应客户端核实。");
  }
  return lines;
}

function formatClaudeReplyForAgy(task, { bodyOptions, outcome, errorText, replyContent, transcriptPath, replyId, served = undefined, modelCheck = null }) {
  const statusLabel = outcome === "error" ? "执行出错" : "本轮结束";
  const lines = [
    `[Claude 任务回报${turnRoundTag(task.turnSeq, "本会话")}] ${statusLabel}`,
    ...(modelCheck?.line ? [modelCheck.line] : []),
    `- 标题: ${labelTurnTitle(task.title || task.claudeSessionId, task.turnSeq)}`,
    `- Claude 会话ID: ${task.claudeSessionId}`,
    `- 模式: ${task.mode || "existing"}`,
    `- 回报ID: ${replyId}`,
  ];
  if (task.cwd) lines.push(`- 工作目录: ${task.cwd}`);
  lines.push(...servedModelLines(task, served, { requestedModel: task.requestedModel || null, requestedEffort: task.requestedEffort || null }));
  if (errorText) lines.push(`- 错误信息: ${errorText}`);
  if (outcome !== "error") {
    const hint = waitingHintLine(replyContent);
    if (hint) lines.push(hint);
  }
  if (transcriptPath) lines.push(`- 完整记录: ${transcriptPath}`);
  lines.push("");
  if (replyContent) {
    lines.push("### Claude 最终回复");
    lines.push(replyBody(replyContent, { ...bodyOptions, replyId }));
  } else if (outcome === "error") {
    lines.push("Claude 本轮执行出错且未产生正文，请前往 Claude 桌面端或完整记录排查。");
  } else {
    lines.push("Claude 本轮已结束但未返回文本正文，请按完整记录核查。");
  }
  return lines.join("\n");
}

function codexTurnTitle(task, nativeFollowUp) {
  const title = task.title || task.codexThreadId || task.taskId;
  return nativeFollowUp ? `${title}（用户在 Codex 中续聊 · 第 ${task.turnSeq} 轮）` : labelTurnTitle(title, task.turnSeq);
}

function formatCodexReply(task, { bodyOptions, outcome, errorText, replyContent, transcriptPath, replyId, served = undefined, modelCheck = null, stopSource = null, nativeFollowUp = false }) {
  const statusLabel = outcome === "error" ? "执行出错" : "本轮结束";
  const lines = [
    `[Codex 任务回报${turnRoundTag(task.turnSeq, "本线程")}] ${statusLabel}`,
    ...(modelCheck?.line ? [modelCheck.line] : []),
    `- 标题: ${codexTurnTitle(task, nativeFollowUp)}`,
    `- Codex 线程ID: ${task.codexThreadId || task.taskId}`,
    `- 模式: ${task.mode || "exec"}${Array.isArray(task.requires) && task.requires.length > 0 ? ` (能力: ${task.requires.join(", ")})` : ""}`,
    `- 回报ID: ${replyId}`,
    ...(stopSource === "rollout" ? ["- 回报来源: rollout 兜底（未收到本轮 Stop hook 事件）"] : []),
  ];
  if (task.cwd) lines.push(`- 工作目录: ${task.cwd}`);
  lines.push(...servedModelLines(task, served, { requestedModel: task.requestedModel || null, requestedEffort: task.reasoningEffort || null }));
  if (errorText) lines.push(`- 错误信息: ${errorText}`);
  if (outcome !== "error") {
    const hint = waitingHintLine(replyContent);
    if (hint) lines.push(hint);
  }
  if (transcriptPath) lines.push(`- 完整记录: ${transcriptPath}`);
  lines.push("");
  if (replyContent) {
    lines.push("### Codex 最终回复");
    lines.push(replyBody(replyContent, { ...bodyOptions, replyId }));
  } else if (outcome === "error") {
    lines.push("Codex 本轮执行出错且未产生正文，请检查错误信息或通过 codex_read_thread 查看线程记录。");
  } else {
    lines.push("Codex 本轮已结束但未返回文本正文，请按完整记录核查。");
  }
  return lines.join("\n");
}

function buildDesktopRelayPrompt({ relayId, originAgyConversationId, originCodexThreadId, cwd, title, model, effort, prompt, autoNotify = true }) {
  const modelLine = model ? `- 目标模型: ${model}${effort ? ` (effort=${effort})` : ""}` : (effort ? `- 推理等级: effort=${effort}` : "- 目标模型: 使用当前默认模型");
  const originLabel = originCodexThreadId
    ? `Codex 线程 ${originCodexThreadId}`
    : `Antigravity 会话 ${originAgyConversationId}`;
  const originDesktop = originCodexThreadId ? "Codex" : "Antigravity";
  const isHandoff = autoNotify === false;
  const childInstructions = isHandoff
    ? [
        `[${originDesktop} → Claude 主控交棒]`,
        `- 来源: ${originLabel}`,
        `- 本会话已设置为 \`auto_notify: false\`：你作为新主控直接与用户对话，结束后无需回传给原 ${originDesktop} 会话。`,
        "",
        "### 交接任务正文",
        prompt,
      ].join("\n")
    : [
        `[${originDesktop} 反向派发任务]`,
        `- 来源: ${originLabel}`,
        `- 中继绑定ID: ${relayId}`,
        "",
        `重要：在开始执行任务前，请先调用一次 MCP 工具 \`agy_bind_reverse_task\`（传入 \`relay_id: "${relayId}"\` 和你当前会话的 \`claude_session_id\`），这样你完成后 Stop hook 会自动把结果发回 ${originDesktop} 桌面端。`,
        "",
        "### 任务正文",
        prompt,
      ].join("\n");

  return [
    isHandoff
      ? `[${originDesktop} → Claude 桌面主控交棒 · 新建会话]`
      : `[${originDesktop} → Claude 桌面新建会话请求]`,
    `请帮我用 Claude 桌面端内置的 start_session 在以下目录新建一条原生桌面会话，不要自己代做下面的任务：`,
    `- 工作目录 (cwd): ${cwd}`,
    `- 建议标题: ${title}`,
    modelLine,
    `- 模式: ${isHandoff ? "主控交棒 (auto_notify=false，新会话直接接管用户对话)" : `子任务派发 (relayId=${relayId})`}`,
    "",
    "操作步骤：",
    `1. 调用 \`start_session\`（fresh 上下文，cwd 为上面目录，name/title 为建议标题${model || effort ? "；按目标模型/推理等级配置，如为非默认模型按 CLAUDE.md 规则切换并用 `get_session` 核对后再发" : ""}）创建新桌面会话，把下面「新会话提示词」原样发给新会话。`,
    isHandoff
      ? `2. 如能拿到新会话的 CLI session UUID，顺手调用一次 \`agy_bind_reverse_task({ relay_id: "${relayId}", claude_session_id: <新会话UUID> })\` 以便把在途子任务过户给新主控（本交棒已设 auto_notify=false，不会回戳旧会话）。`
      : `2. 如果你能拿到新建会话的 CLI session UUID，顺手调用 \`agy_bind_reverse_task({ relay_id: "${relayId}", claude_session_id: <新会话UUID> })\`；否则新会话启动后也会自己绑定。`,
    "3. 派完直接简短回复“已新建并派发”即可，无需等待结果。",
    "",
    "--- 新会话提示词开始 ---",
    childInstructions,
    "--- 新会话提示词结束 ---",
  ].join("\n");
}

function replyTargetSession(reply, task) {
  return reply?.targetSessionId || task?.originClaude?.sessionId || null;
}

// The turn a Codex exec record's files belong to: execTurnSeq, or for records written before it existed, the turn
// number in the -o file name (cdx-…-turnN.md).
function execTurnOf(task) {
  if (Number.isInteger(task?.execTurnSeq)) return task.execTurnSeq;
  const m = /-turn(\d+)\.md$/i.exec(String(task?.outputPath || ""));
  return m ? Number(m[1]) : null;
}

function execRunKey(taskId, turnSeq) {
  return `${taskId}:${turnSeq}`;
}

export function createBridgeController({
  env = process.env,
  store = new TaskStore(getTasksFilePath(env)),
  runAgentApi: injectedRunAgentApi = null,
  callLs: injectedCallLs = null,
  deliverToClaude = (sessionId, text, opts) => sendToClaudeSession(sessionId, text, opts),
  listClaudeSessions = () => listLiveClaudeSessions(getClaudeSessionsDir(env)),
  findClaudeSession = (sid) => findClaudeSessionById(sid, getClaudeSessionsDir(env)),
  spawnClaudeBg: injectedSpawnClaudeBg = null,
  inspectClaudeTrust: injectedInspectClaudeTrust = null,
  checkClaudeDesktopRunning: injectedCheckClaudeDesktopRunning = null,
  listProjects = () => discoverAntigravityProjects(getAgyProjectsDir(env)),
  resolveTranscript = (cid, tp) => resolveTranscriptPath(cid, tp, env),
  readTranscript = (tp, opts) => readTranscriptInfo(tp, opts),
  readClaudeTranscript = (tp, opts) => readClaudeTranscriptLastAssistant(tp, opts),
  sendSentinel = (opts) => dispatchSentinelNotification({ ...opts, env }),
  listCodex = (opts) => listCodexThreads({ ...opts, env }),
  archiveCodex = (id) => archiveCodexThread(id, { env }),
  deleteCodex = (id) => deleteCodexThread(id, { env }),
  runCodexMember = (opts) => runCodexCouncilMember({ ...opts, env }),
  launchCodexExec = (opts) => launchPersistentCodexExec({ ...opts, env }),
  queueCodexMessage = (tid, text, opts) => queueCodexThreadMessage(tid, text, { ...opts, env }),
  findCodexRollout = (tid) => findCodexRolloutPath(tid, { env }),
  readCodexTranscript = (rp, opts) => readCodexTranscriptTurns(rp, opts),
  checkCodexStopHook = (cwd) => inspectCodexStopHook({ env, cwd }),
  lookupServedUsage = (lookups, opts) => scanMagpieUsage(lookups, { usagePath: getMagpieUsagePath(env), ...opts }),
  // Claude Desktop session records (local_*.json): follow a tab whose CLI session id changed (import, model switch, rewind).
  findDesktopSuccessor = (cliSessionId) => findClaudeDesktopSuccessor(cliSessionId, { env }),
  findDesktopRecord = (hostSessionId) => findDesktopRecordByHostId(hostSessionId, { env }),
  // Periodic maintenance (redelivery, relay expiry, exec reconcile). 0 disables the timer; tests call runMaintenanceTick().
  maintenanceIntervalMs = 60_000,
  nowFn = () => Date.now(),
  reconcileLeaseMs = 180_000,
  pollLeaseMs = 60_000,
  onShutdown = null,
  log = (msg) => process.stderr.write(`[agent-baton] ${msg}\n`),
} = {}) {
  const controlSecret = readOrCreateControlSecret(env);
  const spawnClaudeBg = injectedSpawnClaudeBg || ((opts) => defaultSpawnClaudeBg({ ...opts, env }));
  const inspectClaudeTrust = injectedInspectClaudeTrust || ((cwd) => inspectClaudeWorkspaceTrust(cwd, env));
  const shouldCheckClaudeTrust = Boolean(injectedInspectClaudeTrust) || !injectedSpawnClaudeBg;
  const checkClaudeDesktopRunning = injectedCheckClaudeDesktopRunning || (() => isClaudeDesktopRunning({ env }));
  let inFlightCreates = 0;
  let inFlightClaudeBgCreates = 0;
  let inFlightCodexCreates = 0;
  const unmatchedStops = new Map();
  const unmatchedClaudeStops = new Map();
  // Ordered per-thread FIFO queue for pre-bind waiting_for_user and Stop events (preserves wait -> pause Stop -> final Stop!).
  const unmatchedCodexEvents = new Map();
  const inFlightDeliveries = new Set();
  const inFlightAgyDeliveries = new Set();
  const sendLocks = new Map();
  let replayChain = Promise.resolve();
  // Codex exec turns launched by THIS Broker instance (their completion promise commits the outcome).
  const activeExecRuns = new Set();
  const codexRolloutCursors = new Map();
  const deferredCodexStops = new Map();
  let codexHookCache = null;
  let codexHookCheck = null;

  async function checkDesktopStopHook(cwd) {
    let signature = null;
    try {
      const info = fs.statSync(path.join(getCodexHomeDir(env), "hooks.json"));
      signature = `${info.mtimeMs}:${info.size}`;
    } catch {}
    if (codexHookCache?.signature === signature && nowFn() - codexHookCache.checkedMs < CODEX_HOOK_TRUST_TTL_MS) {
      return codexHookCache.result;
    }
    if (codexHookCheck?.signature === signature) return codexHookCheck.promise;
    const check = { signature };
    codexHookCheck = check;
    check.promise = (async () => {
      let status;
      try { status = await checkCodexStopHook(cwd); }
      catch { status = { reason: "app-server check failed" }; }
      const checkedMs = nowFn();
      const result = { trustStatus: status?.trustStatus ?? "unknown", checkedAt: new Date(checkedMs).toISOString(),
        ...(status?.reason ? { reason: status.reason } : {}) };
      if (codexHookCheck === check) {
        codexHookCache = { signature, checkedMs, result };
        codexHookCheck = null;
      }
      return result;
    })();
    return check.promise;
  }

  async function recordCodexProjectPath(threadId, rolloutPath) {
    const existing = store.getCodexTask(threadId);
    if (existing?.mode !== "desktop_relay" || existing.codexProjectPathFromRollout) return;
    const cwd = readCodexSessionMeta(rolloutPath, threadId)?.cwd;
    if (!cwd) return;
    const hint = await store.mutate((draft) => {
      const t = draft.codexTasks[threadId];
      if (t?.mode !== "desktop_relay" || t.codexProjectPathFromRollout) return null;
      const previous = t.codexProjectPath;
      t.codexProjectPath = cwd;
      t.codexProjectPathFromRollout = true;
      return previous;
    });
    if (hint && !samePathDir(hint, cwd)) log(`Codex Relay project mismatch (${threadId}): ACK ${hint}; using rollout ${cwd}`);
  }

  function readTrackedCodexRollout(threadId, rolloutPath) {
    if (!rolloutPath) return null;
    try {
      const read = readCodexRolloutTail(rolloutPath, codexRolloutCursors.get(threadId));
      codexRolloutCursors.set(threadId, read);
      return read.turns;
    } catch { return null; }
  }

  // Next allowed retry time per Antigravity delivery (in-memory backoff for the maintenance tick).
  const agyRetryAt = new Map();
  // Short-lived holds on queued Claude replies (hook peek -> ack, claim -> ack) so the maintenance tick and claims never
  // send a reply a second time while another path is handing it over. A repeat peek by the same tab still returns it
  // (a hook that died before its ack loses nothing); an expired hold makes the reply eligible again.
  const replyLeases = new Map();
  const REPLY_LEASE_MS = 90_000;
  function leaseReplies(ids, holder, kind) {
    const until = nowFn() + REPLY_LEASE_MS;
    for (const id of ids) if (id) replyLeases.set(id, { until, holder: holder || null, kind });
  }
  function activeLease(id) {
    const lease = replyLeases.get(id);
    if (!lease) return null;
    if (lease.until <= nowFn()) {
      replyLeases.delete(id);
      return null;
    }
    return lease;
  }
  function isLeased(id) {
    return Boolean(activeLease(id));
  }
  // A tab may peek again what it peeked itself (its hook died before the ack); anything else that is held is not handed out.
  function heldFromPeek(id, sessionId) {
    const lease = activeLease(id);
    return Boolean(lease) && !(lease.kind === "peek" && lease.holder === sessionId);
  }
  function releaseLeases(ids, holder) {
    for (const id of ids) if (replyLeases.get(id)?.holder === holder) replyLeases.delete(id);
  }
  // Bridge messages being sent to an Antigravity conversation, and when the last send returned (late-Stop detection).
  const agySendsInFlight = new Map();
  const agyLastSendAt = new Map();
  const LATE_STOP_GRACE_MS = 5_000;

  // Bridge-started turns a processed (fully idle) Stop settles. The choice matters only while two or more bridge messages
  // are outstanding; then all of them are settled only if nothing is still on its way or running: no send in flight, the
  // conversation idle in the language server and, when a send returned moments ago, that message already answered in the
  // transcript. Without the language server, a send within the last few seconds means the Stop may be the previous turn's.
  async function stopSettlesAllBridgeTurns(conversationId, task) {
    const outstanding = Number.isInteger(task?.bridgeTurnsOutstanding) ? task.bridgeTurnsOutstanding : 0;
    if (outstanding < 2) return true;
    if ((agySendsInFlight.get(conversationId) || 0) > 0) return false;
    const sentRecently = nowFn() - (agyLastSendAt.get(conversationId) || 0) < LATE_STOP_GRACE_MS;
    let runState = null;
    try {
      const live = await callLs("GetConversation", { conversationId }, { timeoutMs: 3000 });
      const conv = live?.conversation || live;
      runState = conv?.state?.runState || conv?.runState || null;
    } catch {}
    if (!runState) return !sentRecently;
    if (!/IDLE/i.test(String(runState))) return false;
    return sentRecently ? latestBridgeInputAnswered(conversationId, task) : true;
  }

  // Whether the user input recorded after the latest bridge send (its baseline step) already has an answer after it.
  function latestBridgeInputAnswered(conversationId, task) {
    const tp = resolveTranscript(conversationId, task?.transcriptPath);
    if (!tp) return false;
    const baseline = Number.isInteger(task?.turnBaselineStepIndex) ? task.turnBaselineStepIndex : -1;
    let inputStep = null;
    let answered = false;
    try {
      for (const line of fs.readFileSync(tp, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const step = typeof obj.step_index === "number" ? obj.step_index : -1;
        if (step <= baseline) continue;
        if (obj.type === "USER_INPUT" && inputStep === null) inputStep = step;
        else if (inputStep !== null && step > inputStep && obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) answered = true;
      }
    } catch {
      return false;
    }
    return answered;
  }
  let maintenanceTimer = null;
  let maintenanceRunning = false;

  function safeListClaude() {
    try { return listClaudeSessions() || []; } catch { return []; }
  }

  function lookupHostSessionId(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    return safeListClaude().find((x) => x.sessionId === sid)?.hostSessionId || null;
  }

  function claudeTarget(sessionId) {
    const sid = String(sessionId || "").trim();
    const hostSessionId = lookupHostSessionId(sid);
    return hostSessionId ? { kind: "claude", sessionId: sid, hostSessionId } : { kind: "claude", sessionId: sid };
  }

  function safeCall(fn) {
    try { return fn(); } catch { return null; }
  }

  // Where a Claude reply addressed to `sessionId` should go now. A desktop tab keeps its host id (local_…) while its
  // CLI session id may change; the live registry and Claude Desktop's own session records map old ids to the current one.
  function resolveClaudeTarget(sessionId, hostSessionId = null) {
    const sid = String(sessionId || "").trim();
    if (!sid) return { sessionId: null, hostSessionId: null, live: null, changed: false };
    const live = safeListClaude();
    const exact = live.find((x) => x.sessionId === sid);
    if (exact) return { sessionId: sid, hostSessionId: exact.hostSessionId || hostSessionId || null, live: exact, changed: false };
    let host = hostSessionId ? String(hostSessionId) : null;
    let rec = null;
    if (host) {
      // A recorded tab id must belong to this session: a pair written before session and tab id were re-addressed
      // together must not pull the reply over to another tab.
      const hostRec = safeCall(() => findDesktopRecord(host));
      if (hostRec && hostRec.cliSessionId !== sid && !(hostRec.priorCliSessionIds || []).includes(sid)) host = null;
      else if (hostRec) rec = hostRec;
    }
    if (!host && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sid)) {
      rec = safeCall(() => findDesktopSuccessor(sid));
      host = rec?.hostSessionId || null;
    }
    if (host) {
      const byHost = live.find((x) => x.hostSessionId && x.hostSessionId.toLowerCase() === host.toLowerCase());
      if (byHost) return { sessionId: byHost.sessionId, hostSessionId: host, live: byHost, changed: byHost.sessionId !== sid };
      if (!rec) rec = safeCall(() => findDesktopRecord(host));
      if (rec?.cliSessionId && rec.cliSessionId !== sid) {
        return { sessionId: rec.cliSessionId, hostSessionId: host, live: null, changed: true, archived: rec.isArchived === true };
      }
      return { sessionId: sid, hostSessionId: host, live: null, changed: false, archived: rec?.isArchived === true };
    }
    return { sessionId: sid, hostSessionId: null, live: null, changed: false };
  }

  // Rewrite every stored reference to Claude session `oldId` (reply targets, origins, queued replies, a worker task key)
  // so it points at `newId`. Returns the number of references changed.
  function migrateClaudeSessionRefsInDraft(draft, oldId, newId, hostId = null) {
    if (!oldId || !newId || oldId === newId) return 0;
    let changed = 0;
    // Only references that belong to the same desktop tab move (no tab id recorded, or the same tab).
    const hostOk = (h) => !hostId || !h || String(h).toLowerCase() === String(hostId).toLowerCase();
    const fixTarget = (obj) => {
      if (obj && obj.kind === "claude" && obj.sessionId === oldId && hostOk(obj.hostSessionId)) {
        obj.sessionId = newId;
        if (hostId) obj.hostSessionId = hostId;
        changed += 1;
      }
    };
    const fixReply = (r) => {
      if (r && r.targetSessionId === oldId && hostOk(r.targetHostSessionId)) {
        r.targetSessionId = newId;
        if (hostId) r.targetHostSessionId = hostId;
        changed += 1;
      }
    };
    for (const t of Object.values(draft.tasks || {})) {
      if (t?.originClaude?.sessionId === oldId && hostOk(t.originClaude.hostSessionId)) {
        t.originClaude.sessionId = newId;
        if (hostId) t.originClaude.hostSessionId = hostId;
        changed += 1;
      }
      fixTarget(t?.replyTarget);
      for (const r of Array.isArray(t?.pendingReplies) ? t.pendingReplies : []) fixReply(r);
    }
    for (const ct of Object.values(draft.claudeTasks || {})) {
      fixTarget(ct?.replyTarget);
      for (const r of Array.isArray(ct?.pendingClaudeDeliveries) ? ct.pendingClaudeDeliveries : []) fixReply(r);
    }
    for (const xt of Object.values(draft.codexTasks || {})) {
      fixTarget(xt?.replyTarget);
      fixTarget(xt?.desktopOriginReplyTarget);
      for (const r of Array.isArray(xt?.pendingReplies) ? xt.pendingReplies : []) fixReply(r);
    }
    for (const c of Object.values(draft.councils || {})) {
      if (c?.origin?.kind === "claude" && c.origin.sessionId === oldId && hostOk(c.origin.hostSessionId)) {
        c.origin.sessionId = newId;
        if (hostId) c.origin.hostSessionId = hostId;
        changed += 1;
      }
      fixReply(c?.pendingClaudeDelivery);
    }
    for (const r of Object.values(draft.reverseRelays || {})) {
      if (r?.boundClaudeSessionId === oldId) {
        r.boundClaudeSessionId = newId;
        changed += 1;
      }
    }
    // A bridge-started Claude worker that was later imported into the sidebar continues under the new id.
    const workerKey = draft.claudeTasks?.[oldId] ? oldId : (draft.claudeTasks?.[`bg:${oldId.slice(0, 8).toLowerCase()}`] ? `bg:${oldId.slice(0, 8).toLowerCase()}` : null);
    if (workerKey && !draft.claudeTasks[newId] && hostOk(draft.claudeTasks[workerKey]?.hostSessionId)) {
      const t = draft.claudeTasks[workerKey];
      delete draft.claudeTasks[workerKey];
      t.previousClaudeSessionIds = [...new Set([...(Array.isArray(t.previousClaudeSessionIds) ? t.previousClaudeSessionIds : []), oldId])];
      t.claudeSessionId = newId;
      if (hostId) t.hostSessionId = hostId;
      t.updatedAt = new Date().toISOString();
      draft.claudeTasks[newId] = t;
      changed += 1;
    }
    return changed;
  }

  async function followClaudeTarget(sessionId, hostSessionId = null) {
    const resolved = resolveClaudeTarget(sessionId, hostSessionId);
    if (resolved.changed && resolved.sessionId && resolved.sessionId !== sessionId) {
      const moved = await store.mutate((draft) => migrateClaudeSessionRefsInDraft(draft, sessionId, resolved.sessionId, resolved.hostSessionId));
      if (moved > 0) log(`Claude session ${sessionId} continues as ${resolved.sessionId} (${resolved.hostSessionId || "no host id"}); moved ${moved} reference(s).`);
    }
    return resolved;
  }

  // Called when session `sessionId` (desktop tab `hostSessionId`) submits a prompt or stops: adopt everything that
  // was addressed to the earlier CLI ids of the same tab.
  async function adoptPredecessorsFor(sessionId, hostSessionId) {
    const sid = String(sessionId || "").trim();
    const host = String(hostSessionId || "").trim();
    if (!sid || !host) return 0;
    const priors = new Set();
    const rec = safeCall(() => findDesktopRecord(host));
    for (const p of rec?.priorCliSessionIds || []) if (p && p !== sid) priors.add(p);
    const hostMatches = (h) => typeof h === "string" && h.toLowerCase() === host.toLowerCase();
    const snap = store.getSnapshot();
    const consider = (otherSid, otherHost) => {
      if (otherSid && otherSid !== sid && hostMatches(otherHost)) priors.add(otherSid);
    };
    for (const t of Object.values(snap.tasks || {})) {
      consider(t?.originClaude?.sessionId, t?.originClaude?.hostSessionId);
      if (t?.replyTarget?.kind === "claude") consider(t.replyTarget.sessionId, t.replyTarget.hostSessionId);
      for (const r of Array.isArray(t?.pendingReplies) ? t.pendingReplies : []) consider(r.targetSessionId, r.targetHostSessionId);
    }
    for (const [key, ct] of Object.entries(snap.claudeTasks || {})) {
      consider(ct?.claudeSessionId || key, ct?.hostSessionId);
      for (const r of Array.isArray(ct?.pendingClaudeDeliveries) ? ct.pendingClaudeDeliveries : []) consider(r.targetSessionId, r.targetHostSessionId);
    }
    for (const xt of Object.values(snap.codexTasks || {})) {
      if (xt?.replyTarget?.kind === "claude") consider(xt.replyTarget.sessionId, xt.replyTarget.hostSessionId);
      for (const r of Array.isArray(xt?.pendingReplies) ? xt.pendingReplies : []) consider(r.targetSessionId, r.targetHostSessionId);
    }
    for (const c of Object.values(snap.councils || {})) {
      if (c?.origin?.kind === "claude") consider(c.origin.sessionId, c.origin.hostSessionId);
    }
    if (priors.size === 0) return 0;
    // A worker still waiting for its turn takes over the new id first; a finished one from the same tab keeps its old key.
    const workerOf = (id) => snap.claudeTasks?.[id] || snap.claudeTasks?.[`bg:${String(id).slice(0, 8).toLowerCase()}`];
    const ordered = [...priors].sort((a, b) => Number(Boolean(workerOf(b)?.awaitingReply)) - Number(Boolean(workerOf(a)?.awaitingReply)));
    const moved = await store.mutate((draft) => {
      let count = 0;
      for (const old of ordered) count += migrateClaudeSessionRefsInDraft(draft, old, sid, host);
      return count;
    });
    if (moved > 0) log(`Adopted ${moved} reference(s) from earlier CLI session(s) [${[...priors].join(", ")}] into ${sid} (${host}).`);
    return moved;
  }

  function readBridgeConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(getStateDir(env), "config.json"), "utf8"));
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  async function writeBridgeConfig(next) {
    const file = path.join(getStateDir(env), "config.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...next }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  // The dedicated relay tab the user designated (bridge_relay_tab), if it is live right now.
  function configuredRelaySession(liveSessions) {
    const relay = readBridgeConfig().claudeRelay;
    if (!relay || (!relay.hostSessionId && !relay.sessionId)) return { configured: false, session: null };
    const host = relay.hostSessionId ? String(relay.hostSessionId).toLowerCase() : null;
    const hit = liveSessions.find((x) => (host && x.hostSessionId && x.hostSessionId.toLowerCase() === host) || (relay.sessionId && x.sessionId === relay.sessionId));
    return { configured: true, session: hit && isDesktopClaudeSession(hit) && hit.messagingSocketPath ? hit : null, relay };
  }

  // Sessions that must never receive a relay request: bridge-tracked workers, origins of active bridge tasks, controllers.
  function relayExcludedIds() {
    const snap = store.getSnapshot();
    const ids = new Set();
    for (const [key, ct] of Object.entries(snap.claudeTasks || {})) {
      ids.add(String(ct?.claudeSessionId || key).toLowerCase());
      if (ct?.hostSessionId) ids.add(String(ct.hostSessionId).toLowerCase());
    }
    for (const t of Object.values(snap.tasks || {})) {
      if (t?.status === "running" || t?.status === "waiting_idle") {
        if (t?.originClaude?.sessionId) ids.add(String(t.originClaude.sessionId).toLowerCase());
        if (t?.originClaude?.hostSessionId) ids.add(String(t.originClaude.hostSessionId).toLowerCase());
      }
    }
    for (const xt of Object.values(snap.codexTasks || {})) {
      if (xt?.awaitingReply && xt?.replyTarget?.kind === "claude") {
        ids.add(String(xt.replyTarget.sessionId || "").toLowerCase());
        if (xt.replyTarget.hostSessionId) ids.add(String(xt.replyTarget.hostSessionId).toLowerCase());
      }
    }
    ids.delete("");
    return ids;
  }

  function pushUnmatchedCodexEvent(tid, kind, payloadObj) {
    const arr = unmatchedCodexEvents.get(tid) || [];
    arr.push({ kind, payload: payloadObj, receivedAt: Date.now() });
    unmatchedCodexEvents.set(tid, arr.slice(-20));
  }

  function drainUnmatchedCodexEvents(tid) {
    const arr = unmatchedCodexEvents.get(tid) || [];
    if (arr.length > 0) unmatchedCodexEvents.delete(tid);
    return arr;
  }

  async function replayBufferedCodexEvents(tid, events) {
    let lastStop = null;
    for (const ev of events) {
      if (ev.kind === "wait") {
        await handleAction("codex_mark_waiting_for_user", {
          codexThreadId: tid,
          reason: ev.payload.reason,
          message: ev.payload.message,
          _skipSentinel: true,
        }).catch(() => {});
      } else if (ev.kind === "stop") {
        lastStop = await processCodexStopEvent(ev.payload).catch(() => null);
      }
    }
    return lastStop;
  }

  function countActiveRunningInSnap(snap) {
    const forwardList = Object.values(snap.tasks || {});
    const reverseList = Object.values(snap.claudeTasks || {});
    const codexList = Object.values(snap.codexTasks || {});
    const councilList = Object.values(snap.councils || {});
    return forwardList.filter((t) => t?.status === "running" || t?.status === "waiting_idle").length
      + reverseList.filter((t) => Boolean(t?.awaitingReply)).length
      + codexList.filter((t) => Boolean(t?.awaitingReply)).length
      + councilList.filter((c) => !c?.finalized).length;
  }

  // Served model / effort for one gateway session (Codex thread ID or Claude session ID) inside a time window,
  // read from the Magpie usage log. Returns null when the log is unavailable or unreadable. With agentKind, only
  // requests inside the window that carry that app's `agent` label (or no label) count.
  function lookupServedSummary(sessionId, { sinceMs = null, untilMs = null, agentKind = null } = {}) {
    const id = String(sessionId || "").trim();
    if (!id) return null;
    try {
      const scan = lookupServedUsage([{ id, sinceMs }]);
      if (!scan?.available) return null;
      const entries = entriesForApp(entriesInWindow(scan.entries.get(id) || [], { sinceMs, untilMs }), agentKind);
      return summarizeServedEntries(entries, { sinceMs, untilMs });
    } catch (err) {
      log(`Served-model lookup failed for ${id}: ${err?.message || err}`);
      return null;
    }
  }

  // Requests another client sent under the same session id are not this app's turn.
  function entriesForApp(entries, agentKind) {
    if (!agentKind) return entries;
    const own = GATEWAY_AGENT_LABELS[agentKind] || null;
    return entries.filter((e) => {
      const label = typeof e.agent === "string" ? e.agent : "";
      if (!label) return true;
      if (own) return own.test(label);
      return !Object.values(GATEWAY_AGENT_LABELS).some((re) => re.test(label));
    });
  }

  // Model check for one finished turn: the turn's dispatch, the reply's self-reported model and the gateway record.
  function modelCheckFor(t, { outcome, replyContent, served, requestedEffort = null }) {
    if (t?.modelCheck !== true || outcome !== "completed") return null;
    try {
      const check = buildModelCheck({ requestedModel: t.requestedModel || null, requestedEffort, replyContent, served });
      return { ...check, turnSeq: t.turnSeq || 1, checkedAt: new Date().toISOString() };
    } catch (err) {
      log(`Model check failed: ${err?.message || err}`);
      return null;
    }
  }

  // A task as the status tools show it: its stored model check reduced to the comparison.
  function withPublicModelCheck(t) {
    return t && t.lastModelCheck ? { ...t, lastModelCheck: publicModelCheck(t.lastModelCheck) } : t;
  }

  function compactServed(summary, extra = {}) {
    if (!summary) return null;
    return {
      ...extra,
      requests: summary.requests,
      primary: summary.primary,
      groups: summary.groups,
      firstAt: summary.firstAt,
      lastAt: summary.lastAt,
      source: "magpie_usage_log",
    };
  }

  // Appendix for main-controller handoff briefs: outgoing controller's raw log, an exported full-conversation
  // skeleton, and the two-item handoff checklist (shared memory dir + HANDOFF_NOW.md fixed sections).
  async function buildHandoffContext({ outgoingKind, outgoingId, cwd = null, handoffFile = null, texts = [] }) {
    const info = {
      outgoingKind,
      outgoingId,
      rawLogPath: null,
      skeletonPath: null,
      skeletonChars: null,
      skeletonContentChars: null,
      skeletonError: null,
    };
    let skeleton = null;
    let label = `\`${outgoingId}\``;
    let readHint = "";
    try {
      if (outgoingKind === "agy") {
        label = `Antigravity 会话 \`${outgoingId}\``;
        const task = store.getTask(outgoingId);
        info.rawLogPath = resolveTranscript(outgoingId, task?.transcriptPath || null);
        readHint = `用 \`agy_search_transcript\`（conversation_id="${outgoingId}"）全文检索原始日志，或用 \`agy_read_transcript\` 传 from_step / to_step / roles 按 step 翻页`;
        if (info.rawLogPath) {
          skeleton = exportAgySkeleton(info.rawLogPath, { conversationId: outgoingId, title: task?.title || null, outputPath: defaultSkeletonPath("agy", outgoingId, env), env });
        }
      } else if (outgoingKind === "claude") {
        label = `Claude 会话 \`${outgoingId}\``;
        info.rawLogPath = findClaudeTranscriptPath(outgoingId, { cwd, env });
        readHint = "直接 grep 或 read_file 原始日志（JSONL；骨架里的“第 N 行”就是原始日志行号）";
        if (info.rawLogPath) {
          skeleton = exportClaudeSkeleton(info.rawLogPath, { sessionId: outgoingId, outputPath: defaultSkeletonPath("claude", outgoingId, env), env });
        }
      } else if (outgoingKind === "codex") {
        label = `Codex 线程 \`${outgoingId}\``;
        const meta = await findCodexRollout(outgoingId).catch(() => null);
        info.rawLogPath = meta?.rolloutPath || null;
        readHint = "用 `codex_read_thread` 读最近轮次，或直接 grep 原始 rollout 日志";
        if (info.rawLogPath) {
          skeleton = exportCodexSkeleton(info.rawLogPath, { threadId: outgoingId, title: meta?.title || null, outputPath: defaultSkeletonPath("codex", outgoingId, env), env });
        }
      }
    } catch (err) {
      info.skeletonError = err?.message || String(err);
      log(`Handoff skeleton export failed (${outgoingKind}:${outgoingId}): ${info.skeletonError}`);
    }
    if (skeleton) {
      info.skeletonPath = skeleton.path;
      info.skeletonChars = skeleton.chars;
      info.skeletonContentChars = skeleton.contentChars;
    }
    let rawBytes = skeleton?.rawBytes ?? null;
    if (rawBytes === null && info.rawLogPath) {
      try { rawBytes = fs.statSync(info.rawLogPath).size; } catch {}
    }
    const stageStartMs = toMs(skeleton?.startedAt);
    const check = inspectHandoffChecklist({ cwd, handoffFile, texts, stageStartMs, env });
    info.handoffDocument = check.handoffDocument;
    info.checklist = {
      memoryDir: check.memory.dir,
      memoryUpdatedSinceStage: check.memory.updatedSinceStage.map((s) => s.name),
      handoffNowPath: check.handoffNow.path,
      hardLimitsLine: check.handoffNow.hardLimitsLine,
      userDecisionsLine: check.handoffNow.userDecisionsLine,
    };
    const appendix = formatHandoffAppendix({
      outgoingLabel: label,
      handoffDocument: check.handoffDocument,
      rawLogPath: info.rawLogPath,
      rawBytes,
      skeleton,
      skeletonError: info.skeletonError,
      readHint,
      checklistText: formatHandoffChecklist(check, { stageStartMs }),
    });
    return { appendix, info };
  }

  // Registered Antigravity Desktop local adapter (Broker <-> Adapter, decoupled since 3.0).
  let agyAdapter = null;
  // Active Codex Desktop Relay long-poll waiters & heartbeat tracking.
  const codexRelayWaiters = new Set();
  let codexRelayLastSeenAt = 0;
  let codexRelayThreadId = null;
  let codexRelayLastEmptyAt = null; // Only for the current identified Relay owner.

  function isAgyAdapterFresh() {
    return Boolean(agyAdapter && (Date.now() - agyAdapter.lastHeartbeatAt) < AGY_ADAPTER_TTL_MS);
  }

  function isAntigravityOnline() {
    if (agyAdapter) return isAgyAdapterFresh();
    if (injectedRunAgentApi || injectedCallLs) return true;
    return Boolean((env.ANTIGRAVITY_AGENTAPI_EXE || "").trim() || (env.ANTIGRAVITY_LS_ADDRESS || "").trim());
  }

  function isCodexRelayOnline() {
    return codexRelayWaiters.size > 0 || (codexRelayLastSeenAt > 0 && (Date.now() - codexRelayLastSeenAt) < CODEX_RELAY_TTL_MS);
  }

  async function runAgentApi(rawSubArgs, opts = {}) {
    const subArgs = guardAgentApiArgs(rawSubArgs, getStateDir(env));
    if (injectedRunAgentApi) {
      return await injectedRunAgentApi(subArgs, opts);
    }
    if (isAgyAdapterFresh()) {
      const active = agyAdapter;
      try {
        return await callAgyAdapterRpc(active, "runAgentApi", { subArgs, opts }, { timeoutMs: (opts.timeoutMs || 45_000) + 5_000 });
      } catch (err) {
        if (["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET"].includes(err?.code)) {
          if (agyAdapter?.token === active.token) agyAdapter = null;
          const off = new Error("Antigravity Desktop adapter disconnected. Claude <-> Codex actions continue to work normally.");
          off.code = "AGY_OFFLINE";
          throw off;
        }
        throw err;
      }
    }
    if ((env.ANTIGRAVITY_AGENTAPI_EXE || "").trim()) {
      return await defaultRunAgentApi(subArgs, { ...opts, env });
    }
    const err = new Error("Antigravity Desktop is offline (no active Antigravity bridge adapter connected). Claude <-> Codex actions continue to work normally.");
    err.code = "AGY_OFFLINE";
    throw err;
  }

  async function callLs(method, body = {}, opts = {}) {
    if (injectedCallLs) {
      return await injectedCallLs(method, body, opts);
    }
    if (isAgyAdapterFresh()) {
      const active = agyAdapter;
      try {
        return await callAgyAdapterRpc(active, "callLs", { method, body, opts }, { timeoutMs: (opts.timeoutMs || 10_000) + 5_000 });
      } catch (err) {
        if (["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET"].includes(err?.code)) {
          if (agyAdapter?.token === active.token) agyAdapter = null;
          const off = new Error("Antigravity Desktop adapter disconnected.");
          off.code = "AGY_OFFLINE";
          throw off;
        }
        throw err;
      }
    }
    if ((env.ANTIGRAVITY_LS_ADDRESS || "").trim() && (env.ANTIGRAVITY_CSRF_TOKEN || "").trim()) {
      return await defaultCallLs(method, body, { ...opts, env });
    }
    const err = new Error("Antigravity Desktop is offline (no active Antigravity bridge adapter connected).");
    err.code = "AGY_OFFLINE";
    throw err;
  }

  function wakeCodexRelayWaiter() {
    for (const waiter of codexRelayWaiters) {
      codexRelayWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.wake();
      return true;
    }
    return false;
  }

  function closeAllCodexRelayWaiters() {
    for (const waiter of codexRelayWaiters) {
      codexRelayWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cancel();
    }
  }

  function reconcileStaleRelayJobsInDraft(draft, nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    let changed = false;
    for (const j of Object.values(draft.codexRelayJobs || {})) {
      if (!j) continue;
      // Never blindly resend a dispatched Relay job! Move expired dispatched jobs to needs_reconcile.
      if (j.status === "dispatched" && j.dispatchedAtMs && (nowMs - j.dispatchedAtMs) > reconcileLeaseMs) {
        j.status = "needs_reconcile";
        j.reconcileNeededAt = nowIso;
        j.updatedAt = nowIso;
        changed = true;
        if (j.type === "create_thread" && j.taskId && draft.codexTasks[j.taskId]?.status === "relaying") {
          draft.codexTasks[j.taskId].status = "needs_reconcile";
          draft.codexTasks[j.taskId].updatedAt = nowIso;
        } else if (j.type === "send_message" && j.targetThreadId && draft.codexTasks[j.targetThreadId]?.status === "relaying") {
          draft.codexTasks[j.targetThreadId].status = "needs_reconcile";
          draft.codexTasks[j.targetThreadId].updatedAt = nowIso;
        }
      }
      // Never blindly re-deliver an expired poll lease either! Move to needs_reconcile so poll ACK can still resolve it without double-delivery.
      if (j.status === "claimed_by_poll" && j.pollClaimedAtMs && (nowMs - j.pollClaimedAtMs) > pollLeaseMs) {
        j.status = "needs_reconcile";
        j.reconcileNeededAt = nowIso;
        j.updatedAt = nowIso;
        changed = true;
      }
    }
    return changed;
  }

  async function claimPendingRelayJobs({ maxJobs = 5, relayThreadId = null } = {}) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const lim = Math.max(1, Math.min(Number(maxJobs) || 5, 20));
    const claimed = await store.mutate((draft) => {
      reconcileStaleRelayJobsInDraft(draft, nowMs);
      const jobs = Object.values(draft.codexRelayJobs || {});
      jobs.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
      const picked = [];
      for (const j of jobs) {
        if (j.status !== "pending") continue;
        if (picked.length >= lim) break;
        j.status = "dispatched";
        j.consumer = "relay";
        j.claimedBy = relayThreadId || "relay";
        j.attempt = (j.attempt || 0) + 1;
        j.dispatchedAt = nowIso;
        j.dispatchedAtMs = nowMs;
        j.relayThreadId = relayThreadId || null;
        j.updatedAt = nowIso;
        if (j.type === "create_thread" && j.taskId && draft.codexTasks[j.taskId]) {
          draft.codexTasks[j.taskId].status = "relaying";
          draft.codexTasks[j.taskId].updatedAt = nowIso;
        }
        picked.push(structuredClone(j));
      }
      return picked;
    });
    return claimed;
  }

  function enqueueCodexDeliveryInDraft(draft, { replyId, targetThreadId, messageText, sourceKind, sourceId, title, nowIso }) {
    draft.codexRelayJobs[replyId] = {
      deliveryId: replyId,
      type: "deliver_reply",
      targetThreadId,
      messageText,
      sourceKind,
      sourceId,
      title: title || null,
      status: "pending",
      attempt: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  function withConversationSendLock(conversationId, fn) {
    const prev = sendLocks.get(conversationId) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {}).finally(() => {
      if (sendLocks.get(conversationId) === tail) sendLocks.delete(conversationId);
    });
    sendLocks.set(conversationId, tail);
    return run;
  }

  function removeCodexPendingByReplyId(draft, replyIdsSet) {
    let removed = 0;
    const nowIso = new Date().toISOString();
    for (const t of Object.values(draft.tasks || {})) {
      if (!Array.isArray(t.pendingCodexDeliveries) || t.pendingCodexDeliveries.length === 0) continue;
      const before = t.pendingCodexDeliveries.length;
      t.pendingCodexDeliveries = t.pendingCodexDeliveries.filter((d) => !replyIdsSet.has(d.replyId));
      if (t.pendingCodexDeliveries.length < before) {
        removed += before - t.pendingCodexDeliveries.length;
        t.updatedAt = nowIso;
      }
    }
    for (const ct of Object.values(draft.claudeTasks || {})) {
      if (!Array.isArray(ct.pendingCodexDeliveries) || ct.pendingCodexDeliveries.length === 0) continue;
      const before = ct.pendingCodexDeliveries.length;
      ct.pendingCodexDeliveries = ct.pendingCodexDeliveries.filter((d) => !replyIdsSet.has(d.replyId));
      if (ct.pendingCodexDeliveries.length < before) {
        removed += before - ct.pendingCodexDeliveries.length;
        ct.updatedAt = nowIso;
      }
    }
    for (const xt of Object.values(draft.codexTasks || {})) {
      if (!Array.isArray(xt.pendingCodexDeliveries) || xt.pendingCodexDeliveries.length === 0) continue;
      const before = xt.pendingCodexDeliveries.length;
      if (xt.pendingCodexDeliveries.some((d) => d.replyId === xt.lastReplyId && replyIdsSet.has(d.replyId))) {
        xt.lastReplyDeliveredAt = nowIso;
      }
      xt.pendingCodexDeliveries = xt.pendingCodexDeliveries.filter((d) => !replyIdsSet.has(d.replyId));
      if (xt.pendingCodexDeliveries.length < before) {
        removed += before - xt.pendingCodexDeliveries.length;
        xt.updatedAt = nowIso;
      }
    }
    for (const c of Object.values(draft.councils || {})) {
      if (c?.pendingCodexDelivery && replyIdsSet.has(c.pendingCodexDelivery.replyId)) {
        c.pendingCodexDelivery = null;
        c.deliveredAt = nowIso;
        c.updatedAt = nowIso;
        removed += 1;
      }
    }
    return removed;
  }

  async function deliverCodexReplyToClaude(taskKey, replyObj) {
    if (!replyObj?.targetSessionId) {
      inFlightDeliveries.delete(replyObj.replyId);
      return { delivered: false, reason: "no_origin_session" };
    }
    try {
      const target = await followClaudeTarget(replyObj.targetSessionId, replyObj.targetHostSessionId || null);
      const targetSid = target.sessionId;
      const delivery = await deliverToClaude(targetSid, replyObj.text, {
        fromName: `Codex(${String(taskKey).slice(0, 8)})`,
        fromId: `codex:${taskKey}`,
        msgId: replyObj.replyId,
      });
      if (delivery.delivered) {
        await store.mutate((draft) => {
          const t = draft.codexTasks[taskKey];
          if (!t || !Array.isArray(t.pendingReplies)) return;
          t.pendingReplies = t.pendingReplies.filter((r) => r.replyId !== replyObj.replyId);
          t.updatedAt = new Date().toISOString();
        });
      }
      return delivery;
    } finally {
      inFlightDeliveries.delete(replyObj.replyId);
    }
  }

  async function deliverCodexReplyToAgy(taskKey, item) {
    if (!item?.targetAgyConversationId) {
      return { delivered: false, deliveryError: "missing_target_agy" };
    }
    if (inFlightAgyDeliveries.has(item.replyId)) {
      return { delivered: false, skipped: true, reason: "already_in_flight" };
    }
    inFlightAgyDeliveries.add(item.replyId);
    try {
      const curTask = store.getCodexTask(taskKey);
      if (!curTask || !Array.isArray(curTask.pendingAgyDeliveries) || !curTask.pendingAgyDeliveries.some((d) => d.replyId === item.replyId)) {
        return { delivered: false, skipped: true, reason: "already_delivered" };
      }
      const targetTask = store.getTask(item.targetAgyConversationId);
      let delivered = false;
      let deliveryError = null;
      try {
        const sendRes = await runAgentApi(
          ["send-message", "--as-user", "--", item.targetAgyConversationId, item.messageText],
          { projectId: targetTask?.projectId || null },
        );
        if (sendRes.timedOut) deliveryError = "agentapi send-message timed out";
        else if (sendRes.code !== 0) deliveryError = sendRes.stderr || sendRes.stdout || `exit ${sendRes.code}`;
        else delivered = true;
      } catch (err) {
        deliveryError = err?.message || String(err);
      }
      await store.mutate((draft) => {
        const t = draft.codexTasks[taskKey];
        if (!t) return;
        if (delivered && Array.isArray(t.pendingAgyDeliveries)) {
          t.pendingAgyDeliveries = t.pendingAgyDeliveries.filter(
            (d) => !(d.replyId === item.replyId && d.targetAgyConversationId === item.targetAgyConversationId),
          );
          t.lastDeliveryError = null;
        } else if (!delivered) {
          t.lastDeliveryError = deliveryError;
        }
        t.updatedAt = new Date().toISOString();
      });
      return { delivered, deliveryError };
    } finally {
      inFlightAgyDeliveries.delete(item.replyId);
    }
  }

  async function commitCodexTaskOutcome(taskKey, {
    expectedTurnSeq = null,
    turnId = null,
    outcome = "completed",
    replyContent = null,
    errorText = "",
    transcriptPath = null,
    observedModel = null,
    pauseCheck = false,
    spooledAt = null,
    stopSource = null,
    codexTurn = null,
    incomplete = false,
  } = {}) {
    // Served model for this turn from the Magpie gateway log (looked up before entering the store lock).
    let served = undefined;
    {
      const snapCodex = store.getSnapshot().codexTasks || {};
      const pre = snapCodex[taskKey]
        || Object.values(snapCodex).find((v) => v?.taskId === taskKey || v?.codexThreadId === taskKey)
        || null;
      const servedSessionId = pre?.codexThreadId || (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(taskKey)) ? taskKey : null);
      if (servedSessionId) {
        served = lookupServedSummary(servedSessionId, {
          sinceMs: codexTurn?.startedAt ?? pre?.turnStartedAt ?? toMs(pre?.createdAt),
          untilMs: codexTurn?.completedAt ?? Date.now(),
          agentKind: "codex",
        });
      }
    }
    const commit = await store.mutate((draft) => {
      let actualKey = taskKey;
      let t = draft.codexTasks[actualKey];
      if (!t) {
        for (const [k, v] of Object.entries(draft.codexTasks || {})) {
          if (v?.taskId === taskKey || v?.codexThreadId === taskKey) {
            actualKey = k;
            t = v;
            break;
          }
        }
      }
      if (!t) return { ignored: true, reason: "untracked_codex_thread" };
      if (turnId && Array.isArray(t.seenTurnIds) && t.seenTurnIds.includes(turnId)) {
        return { skipped: true, reason: "duplicate_turn_id", codexThreadId: t.codexThreadId || actualKey };
      }
      if (typeof spooledAt === "number" && typeof t.turnStartedAt === "number" && spooledAt < t.turnStartedAt) {
        return { skipped: true, reason: "stale_spooled_stop", codexThreadId: t.codexThreadId || actualKey };
      }
      const skip = (reason) => ({ skipped: true, reason, codexThreadId: t.codexThreadId || actualKey });
      if (typeof expectedTurnSeq === "number" && expectedTurnSeq !== t.turnSeq) return skip("stale_turn_seq");
      const desktopStop = Boolean(stopSource && t.mode === "desktop_relay" && t.codexThreadId);
      const nativeFollowUp = desktopStop && !t.awaitingReply && codexTurn?.trigger === "composer"
        && Boolean(turnId && t.lastDeliveredTurnSeq > 0);
      const startsAt = codexTurn?.startedAt;
      if (desktopStop) {
        const since = t.turnStartedAt;
        const lowerBound = codexTurn?.approximateStart && typeof since === "number" ? Math.floor(since / 1000) * 1000 : since;
        const eventAt = startsAt ?? codexTurn?.completedAt;
        if (eventAt != null && lowerBound != null && eventAt < lowerBound) return skip("stale_codex_turn");
        const last = t.lastDesktopTurnAt ?? (!t.awaitingReply ? toMs(t.updatedAt) : null);
        if (eventAt != null && last != null && eventAt <= last) return skip("stale_codex_turn");
        // A native turn must not consume an explicit send reservation; a relay job still in
        // the pending queue cannot have started its Codex turn yet.
        if (t.awaitingReply && t.codexSendDeliveryId && t.status !== "waiting_for_user"
          && (codexTurn?.trigger === "composer" || draft.codexRelayJobs[t.codexSendDeliveryId]?.status === "pending")) {
          return skip("reserved_relay_reply");
        }
      }
      // Exec completion/recovery can settle an unreported turn; a native Stop alone cannot claim it.
      const shouldDeliver = t.awaitingReply || nativeFollowUp;
      const recordOnlyExec = typeof expectedTurnSeq === "number" && execTurnOf(t) === expectedTurnSeq && t.status === "running";
      if (!nativeFollowUp && ((!shouldDeliver && !recordOnlyExec) || (Number(t.lastDeliveredTurnSeq) || 0) >= (Number(t.turnSeq) || 1))) {
        return skip("already_delivered");
      }
      if (turnId) t.seenTurnIds = [...(t.seenTurnIds || []), turnId].slice(-20);
      if (desktopStop) {
        // Turn IDs handle hook/rollout races. The timestamp also fences off replay of IDs beyond the recent set.
        const mark = startsAt ?? codexTurn?.completedAt ?? (!turnId ? (spooledAt ?? Date.now()) : null);
        if (mark != null) t.lastDesktopTurnAt = mark;
      }
      if (pauseCheck && t.pauseNextStop) {
        t.pauseNextStop = false;
        t.status = "waiting_for_user";
        t.updatedAt = new Date().toISOString();
        return { paused: true, reason: "waiting_for_user", codexThreadId: t.codexThreadId || actualKey };
      }
      if (nativeFollowUp) {
        t.turnSeq = (Number(t.turnSeq) || 1) + 1;
        t.turnStartedAt = startsAt ?? Date.now();
      }

      const nowIso = new Date().toISOString();
      const durationStart = startsAt ?? t.turnStartedAt;
      const durationSec = durationStart ? Math.max(0, Math.round(((codexTurn?.completedAt ?? Date.now()) - durationStart) / 1000)) : 0;
      const summary = (replyContent || errorText || outcome).slice(0, 300);

      t.awaitingReply = false;
      if (shouldDeliver) t.lastDeliveredTurnSeq = t.turnSeq;
      t.codexSendDeliveryId = null;
      t.status = outcome;
      t.lastError = outcome === "error" ? (errorText || "Codex execution failed") : null;
      if (transcriptPath) t.lastTranscriptPath = transcriptPath;
      if (served?.primary?.served) {
        t.observedModel = served.primary.served;
        t.observedEffort = served.primary.effort || null;
      } else if (observedModel) {
        t.observedModel = observedModel;
      }
      if (served !== undefined) t.lastServed = compactServed(served, { turnSeq: t.turnSeq || 1 });
      t.lastReplySummary = summary;
      t.updatedAt = nowIso;
      const modelCheck = nativeFollowUp ? null : modelCheckFor(t, { outcome, replyContent, served, requestedEffort: t.reasoningEffort || null });
      if (modelCheck) t.lastModelCheck = modelCheck;
      else delete t.lastModelCheck;

      const replyId = shouldDeliver ? crypto.randomUUID() : null;
      t.lastReplyId = replyId;
      t.lastReplySource = stopSource;
      t.lastReplyDeliveredAt = null;
      t.lastDeliveryError = null;
      if (!shouldDeliver) return { codexThreadId: t.codexThreadId || actualKey, outcome, delivered: false };
      const reportTask = nativeFollowUp ? { ...t, requestedModel: null, reasoningEffort: null } : t;
      const target = nativeFollowUp && Object.hasOwn(t, "desktopOriginReplyTarget") ? t.desktopOriginReplyTarget : t.replyTarget;
      const canDeliver = Boolean((target?.kind === "claude" && target.sessionId) || (target?.kind === "agy" && target.conversationId)
        || (target?.kind === "codex" && target.threadId && target.threadId !== (t.codexThreadId || actualKey)));
      const logPath = reportLogPath(t.lastTranscriptPath, replyContent);
      const messageText = formatCodexReply(reportTask, {
        bodyOptions: {
          env, canDeliver, incomplete,
          existingPath: execTurnOf(t) === t.turnSeq ? t.outputPath : null,
          locator: logPath && turnId ? `可按上方记录的 turn_id=${turnId} 核查。` : "",
        },
        outcome,
        errorText: outcome === "error" ? (errorText || "Codex execution failed") : "",
        replyContent,
        transcriptPath: logPath,
        replyId,
        served,
        modelCheck,
        stopSource,
        nativeFollowUp,
      });

      const turnTitle = codexTurnTitle(t, nativeFollowUp);
      const sentinel = {
        event: outcome === "error" ? "error" : "long_complete",
        title: outcome === "error" ? `Codex 任务出错：${turnTitle}` : `Codex 长任务完成：${turnTitle}`,
        body: summary,
        durationSec,
        idempotencyKey: `bridge-cdx-${String(t.codexThreadId || actualKey).slice(0, 8)}-${t.turnSeq || 1}`,
      };

      if (target?.kind === "claude" && target.sessionId) {
        const replyObj = {
          replyId,
          kind: "codex_stop",
          outcome,
          targetSessionId: target.sessionId,
          targetHostSessionId: target.hostSessionId || lookupHostSessionId(target.sessionId),
          createdAt: nowIso,
          text: messageText,
          summary,
        };
        if (!Array.isArray(t.pendingReplies)) t.pendingReplies = [];
        t.pendingReplies.push(replyObj);
        inFlightDeliveries.add(replyId);
        return { route: "claude", actualKey, outcome, replyObj, sentinel };
      }
      if (target?.kind === "agy" && target.conversationId) {
        const deliveryItem = {
          replyId,
          targetAgyConversationId: target.conversationId,
          messageText,
          createdAt: nowIso,
        };
        if (!Array.isArray(t.pendingAgyDeliveries)) t.pendingAgyDeliveries = [];
        t.pendingAgyDeliveries.push(deliveryItem);
        return { route: "agy", actualKey, outcome, deliveryItem, sentinel };
      }
      if (target?.kind === "codex" && target.threadId && target.threadId !== (t.codexThreadId || actualKey)) {
        const deliveryItem = {
          replyId,
          kind: "codex_stop",
          targetThreadId: target.threadId,
          createdAt: nowIso,
          text: messageText,
          summary,
        };
        if (!Array.isArray(t.pendingCodexDeliveries)) t.pendingCodexDeliveries = [];
        t.pendingCodexDeliveries.push(deliveryItem);
        enqueueCodexDeliveryInDraft(draft, {
          replyId,
          targetThreadId: target.threadId,
          messageText,
          sourceKind: "codex",
          sourceId: t.codexThreadId || actualKey,
          title: t.title,
          nowIso,
        });
        return { route: "codex", actualKey, outcome, deliveryItem, sentinel };
      }
      return { route: "none", actualKey, outcome, replyId, sentinel };
    });

    if (commit?.sentinel) {
      fireSentinelAsync(commit.sentinel);
    }
    if (commit?.route === "claude") {
      const delivery = await deliverCodexReplyToClaude(commit.actualKey, commit.replyObj);
      return {
        codexThreadId: commit.actualKey,
        outcome: commit.outcome,
        replyId: commit.replyObj.replyId,
        delivered: delivery.delivered,
        queued: !delivery.delivered,
        deliveryReason: delivery.reason || null,
      };
    }
    if (commit?.route === "agy") {
      const delivery = await deliverCodexReplyToAgy(commit.actualKey, commit.deliveryItem);
      return {
        codexThreadId: commit.actualKey,
        targetAgyConversationId: commit.deliveryItem.targetAgyConversationId,
        outcome: commit.outcome,
        replyId: commit.deliveryItem.replyId,
        delivered: delivery.delivered,
        queued: !delivery.delivered,
        deliveryReason: delivery.deliveryError || null,
      };
    }
    if (commit?.route === "codex") {
      const relayWoken = wakeCodexRelayWaiter();
      return {
        codexThreadId: commit.actualKey,
        targetCodexThreadId: commit.deliveryItem.targetThreadId,
        outcome: commit.outcome,
        replyId: commit.deliveryItem.replyId,
        delivered: false,
        queued: true,
        relayWoken,
      };
    }
    if (commit && "sentinel" in commit) {
      const { sentinel: _s, ...clean } = commit;
      return clean;
    }
    return commit;
  }

  function hasPendingCodexRelayCreate() {
    const snap = store.getSnapshot();
    return Object.values(snap.codexRelayJobs || {}).some(
      (j) => j?.type === "create_thread" && (j.status === "pending" || j.status === "dispatched" || j.status === "needs_reconcile"),
    );
  }

  async function processCodexStopEvent(payload = {}, rolloutTurn = null) {
    const threadId = String(payload.thread_id || payload.threadId || payload.session_id || payload.sessionId || "").trim();
    if (!threadId) return { ignored: true, reason: "missing_thread_id" };
    pruneUnmatchedStops();
    const existing = store.getCodexTask(threadId);
    if (!existing) {
      if (inFlightCodexCreates > 0 || hasPendingCodexRelayCreate()) {
        pushUnmatchedCodexEvent(threadId, "stop", payload);
        return { buffered: true, codexThreadId: threadId };
      }
      return { ignored: true, reason: "untracked_codex_thread" };
    }

    const hookEvent = String(payload.hook_event_name || "Stop").trim();
    const errorText = rolloutTurn?.errorText ?? String(payload.error || "").trim();
    const isFailure = hookEvent === "StopFailure" || Boolean(errorText);
    const directMsg = stopMessage(payload.last_assistant_message);
    const spooledAt = typeof payload._spooledAt === "number" ? payload._spooledAt : null;
    let transcriptPath = typeof payload.transcript_path === "string" && payload.transcript_path.trim()
      ? payload.transcript_path.trim()
      : existing.lastTranscriptPath || null;
    if (!transcriptPath) {
      const meta = await findCodexRollout(threadId).catch(() => null);
      if (meta?.rolloutPath) transcriptPath = meta.rolloutPath;
    }
    if (existing.mode === "desktop_relay" && !existing.codexProjectPathFromRollout) {
      await recordCodexProjectPath(threadId, transcriptPath);
    }
    let turnId = rolloutTurn?.turnId || (typeof (payload.turn_id || payload.turnId) === "string"
      ? String(payload.turn_id || payload.turnId).trim() || null
      : null);
    let codexTurn = rolloutTurn;
    if (!rolloutTurn && existing.mode === "desktop_relay" && !existing.seenTurnIds?.includes(turnId)) {
      const turns = readTrackedCodexRollout(threadId, transcriptPath);
      if (turnId) codexTurn = turns?.get(turnId) || null;
      else if (turns) {
        // Older Stop payloads may omit turn_id. Bind a Stop to the most recent observed start before receipt.
        const receivedAt = spooledAt ?? Date.now();
        for (const candidate of turns.values()) {
          if (candidate.startedAt != null && candidate.startedAt <= receivedAt && candidate.startedAt >= (codexTurn?.startedAt ?? 0)) {
            codexTurn = candidate;
          }
        }
        turnId = codexTurn?.turnId || null;
      }
      if (codexTurn?.trigger === "composer" && turns && !existing.codexSendDeliveryId) {
        // A later healthy Stop must not overtake an earlier missing one and take its round number.
        const older = [...turns.values()].some((turn) => {
          const at = turn.startedAt ?? turn.completedAt;
          return turn.completedAt != null && turn.completedAt < codexTurn.startedAt
            && at >= (existing.turnStartedAt || 0) && at > (existing.lastDesktopTurnAt || 0)
            && !existing.seenTurnIds?.includes(turn.turnId)
            && (turn.trigger === "composer" || (existing.awaitingReply && turn.trigger === "app_tool_create_thread"));
        });
        if (older) {
          const pending = deferredCodexStops.get(threadId) || new Map();
          pending.set(turnId, { payload: { ...payload, turn_id: turnId }, turn: codexTurn });
          deferredCodexStops.set(threadId, pending);
          return { buffered: true, reason: "earlier_codex_turn_pending", codexThreadId: threadId };
        }
      }
    }
    let replyContent = directMsg || codexTurn?.replyContent;
    let incomplete = false;
    if (!directMsg && codexTurn?.replyRecord) {
      incomplete = true;
      try {
        const original = readCodexTerminalReply(transcriptPath, codexTurn);
        if (original) { replyContent = original; incomplete = false; }
      } catch {}
    }
    // Never supplement a missing terminal event with the latest (possibly later) transcript answer.
    if (!replyContent && !isFailure && transcriptPath && (existing.awaitingReply || codexTurn?.trigger === "composer")
      && !existing.seenTurnIds?.includes(turnId)) {
      try { replyContent = stopMessage(readCodexStopReply(transcriptPath, turnId)); } catch {}
    }

    return await commitCodexTaskOutcome(threadId, {
      turnId,
      outcome: rolloutTurn?.outcome ?? (isFailure ? "error" : "completed"),
      replyContent: replyContent || null,
      errorText,
      transcriptPath,
      pauseCheck: !isFailure,
      spooledAt,
      stopSource: rolloutTurn ? "rollout" : "hook",
      incomplete,
      codexTurn,
    });
  }

  function pruneUnmatchedStops() {
    const cutoff = Date.now() - UNMATCHED_STOP_TTL_MS;
    for (const [cid, entry] of unmatchedStops) {
      if (entry.receivedAt < cutoff) unmatchedStops.delete(cid);
    }
    for (const [sid, entry] of unmatchedClaudeStops) {
      if (entry.receivedAt < cutoff) unmatchedClaudeStops.delete(sid);
    }
    for (const [tid, arr] of unmatchedCodexEvents) {
      const kept = arr.filter((e) => e.receivedAt >= cutoff);
      if (kept.length === 0) unmatchedCodexEvents.delete(tid);
      else unmatchedCodexEvents.set(tid, kept);
    }
  }

  async function deliverAndAck(conversationId, replyObj, originalSessionId, fromName) {
    if (!originalSessionId) {
      inFlightDeliveries.delete(replyObj.replyId);
      return { delivered: false, reason: "no_origin_session" };
    }
    try {
      const owner = store.getTask(conversationId);
      // The task's tab id only pairs with the task's own session (a claimed or re-addressed reply carries its own).
      const ownerHost = (owner?.originClaude?.sessionId === originalSessionId ? owner.originClaude.hostSessionId : null)
        || (owner?.replyTarget?.kind === "claude" && owner.replyTarget.sessionId === originalSessionId ? owner.replyTarget.hostSessionId : null);
      const target = await followClaudeTarget(originalSessionId, replyObj.targetHostSessionId || ownerHost || null);
      const sessionId = target.sessionId;
      const delivery = await deliverToClaude(sessionId, replyObj.text, {
        fromName,
        fromId: `antigravity:${conversationId}`,
        msgId: replyObj.replyId,
      });
      if (delivery.delivered) {
        await store.mutate((draft) => {
          const t = draft.tasks[conversationId];
          if (!t || !Array.isArray(t.pendingReplies)) return;
          t.pendingReplies = t.pendingReplies.filter((r) => !(r.replyId === replyObj.replyId && replyTargetSession(r, t) === sessionId));
          t.updatedAt = new Date().toISOString();
        });
      }
      return delivery;
    } finally {
      inFlightDeliveries.delete(replyObj.replyId);
    }
  }

  async function deliverForwardReplyToAgy(conversationId, item) {
    if (!item?.targetAgyConversationId || item.targetAgyConversationId === conversationId) {
      await store.mutate((draft) => {
        const t = draft.tasks[conversationId];
        if (!t || !Array.isArray(t.pendingAgyDeliveries)) return;
        t.pendingAgyDeliveries = t.pendingAgyDeliveries.filter((d) => d.replyId !== item.replyId);
      });
      return { delivered: false, deliveryError: "invalid_or_self_target" };
    }
    if (inFlightAgyDeliveries.has(item.replyId)) {
      return { delivered: false, skipped: true, reason: "already_in_flight" };
    }
    inFlightAgyDeliveries.add(item.replyId);
    try {
      const curTask = store.getTask(conversationId);
      if (!curTask || !Array.isArray(curTask.pendingAgyDeliveries) || !curTask.pendingAgyDeliveries.some((d) => d.replyId === item.replyId)) {
        return { delivered: false, skipped: true, reason: "already_delivered" };
      }
      const targetTask = store.getTask(item.targetAgyConversationId);
      let delivered = false;
      let deliveryError = null;
      try {
        const sendRes = await runAgentApi(
          ["send-message", "--as-user", "--", item.targetAgyConversationId, item.messageText],
          { projectId: targetTask?.projectId || null },
        );
        if (sendRes.timedOut) deliveryError = "agentapi send-message timed out";
        else if (sendRes.code !== 0) deliveryError = sendRes.stderr || sendRes.stdout || `exit ${sendRes.code}`;
        else delivered = true;
      } catch (err) {
        deliveryError = err?.message || String(err);
      }
      await store.mutate((draft) => {
        const t = draft.tasks[conversationId];
        if (!t) return;
        if (delivered && Array.isArray(t.pendingAgyDeliveries)) {
          t.pendingAgyDeliveries = t.pendingAgyDeliveries.filter(
            (d) => !(d.replyId === item.replyId && d.targetAgyConversationId === item.targetAgyConversationId),
          );
          t.lastDeliveryError = null;
        } else if (!delivered) {
          t.lastDeliveryError = deliveryError;
        }
        t.updatedAt = new Date().toISOString();
      });
      return { delivered, deliveryError };
    } finally {
      inFlightAgyDeliveries.delete(item.replyId);
    }
  }

  async function deliverReverseReplyToClaude(claudeSessionId, replyObj) {
    if (!replyObj?.targetSessionId || replyObj.targetSessionId === claudeSessionId) {
      inFlightDeliveries.delete(replyObj.replyId);
      return { delivered: false, reason: "invalid_or_self_target" };
    }
    try {
      const target = await followClaudeTarget(replyObj.targetSessionId, replyObj.targetHostSessionId || null);
      const targetSid = target.sessionId;
      const delivery = await deliverToClaude(targetSid, replyObj.text, {
        fromName: `Claude(${claudeSessionId.slice(0, 8)})`,
        fromId: `claude:${claudeSessionId}`,
        msgId: replyObj.replyId,
      });
      if (delivery.delivered) {
        await store.mutate((draft) => {
          const t = draft.claudeTasks[claudeSessionId];
          if (!t || !Array.isArray(t.pendingClaudeDeliveries)) return;
          t.pendingClaudeDeliveries = t.pendingClaudeDeliveries.filter((r) => r.replyId !== replyObj.replyId);
          t.updatedAt = new Date().toISOString();
        });
      }
      return delivery;
    } finally {
      inFlightDeliveries.delete(replyObj.replyId);
    }
  }

  async function deliverCouncilToOrigin(councilId, origin, deliveryObj) {
    if (!origin || !deliveryObj) return { delivered: false, reason: "missing_origin" };
    if (origin.kind === "claude" && origin.sessionId) {
      try {
        const targetSid = deliveryObj.targetSessionId || origin.sessionId;
        const target = await followClaudeTarget(targetSid, deliveryObj.targetHostSessionId || (targetSid === origin.sessionId ? origin.hostSessionId : null) || null);
        const delivery = await deliverToClaude(target.sessionId, deliveryObj.text, {
          fromName: "BridgeCouncil",
          fromId: `council:${councilId}`,
          msgId: deliveryObj.replyId,
        });
        if (delivery.delivered) {
          await store.mutate((draft) => {
            const c = draft.councils[councilId];
            if (!c) return;
            c.pendingClaudeDelivery = null;
            c.deliveredAt = new Date().toISOString();
            c.updatedAt = c.deliveredAt;
          });
        }
        return delivery;
      } finally {
        inFlightDeliveries.delete(deliveryObj.replyId);
      }
    }
    if (origin.kind === "agy" && origin.conversationId) {
      if (inFlightAgyDeliveries.has(deliveryObj.replyId)) {
        return { delivered: false, skipped: true, reason: "already_in_flight" };
      }
      inFlightAgyDeliveries.add(deliveryObj.replyId);
      try {
        const curCouncil = store.getCouncil(councilId);
        if (!curCouncil?.pendingAgyDelivery || curCouncil.pendingAgyDelivery.replyId !== deliveryObj.replyId) {
          return { delivered: false, skipped: true, reason: "already_delivered" };
        }
        const originTask = store.getTask(origin.conversationId);
        let delivered = false;
        let deliveryError = null;
        try {
          const sendRes = await runAgentApi(
            ["send-message", "--as-user", "--", origin.conversationId, deliveryObj.text],
            { projectId: originTask?.projectId || null },
          );
          if (sendRes.timedOut) deliveryError = "agentapi send-message timed out";
          else if (sendRes.code !== 0) deliveryError = sendRes.stderr || sendRes.stdout || `exit ${sendRes.code}`;
          else delivered = true;
        } catch (err) {
          deliveryError = err?.message || String(err);
        }
        await store.mutate((draft) => {
          const c = draft.councils[councilId];
          if (!c) return;
          if (delivered) {
            c.pendingAgyDelivery = null;
            c.deliveredAt = new Date().toISOString();
            c.lastDeliveryError = null;
          } else {
            c.lastDeliveryError = deliveryError;
          }
          c.updatedAt = new Date().toISOString();
        });
        return { delivered, deliveryError };
      } finally {
        inFlightAgyDeliveries.delete(deliveryObj.replyId);
      }
    }
    if (origin.kind === "codex" && origin.threadId) {
      const relayWoken = wakeCodexRelayWaiter();
      return { delivered: false, queued: true, relayWoken };
    }
    return { delivered: false, reason: "unknown_origin_kind" };
  }

  function buildCouncilMarkdown(council) {
    const rows = council.members.map((m) => {
      const sec = Number.isFinite(m.durationMs) ? `${(m.durationMs / 1000).toFixed(1)}s` : "-";
      return `| ${m.name} | ${m.kind} | ${m.requestedModel || "-"} | ${m.observedModel || "-"} | ${m.status} | ${sec} |`;
    });
    const sections = council.members.map((m) => [
      `## 评审员：${m.name}（${m.kind} / ${m.observedModel || m.requestedModel || "default"}）`,
      `- 状态：${m.status}${m.error ? `（错误：${m.error}）` : ""}`,
      m.targetId ? `- 会话标识：\`${m.targetId}\`` : null,
      "",
      m.output ? m.output : (m.error ? `> 执行失败：${m.error}` : "> 无正文输出"),
    ].filter((x) => x !== null).join("\n"));

    return [
      `# 背靠背多家族评审报告：${council.topic}`,
      "",
      `- Council ID: \`${council.councilId}\``,
      `- 创建时间: ${council.createdAt}`,
      `- 完成时间: ${council.completedAt}`,
      `- 隔离原则: 各评审员独立并行运行，彼此不可见草稿`,
      "",
      "| 成员 | 引擎 | 请求模型 | 实测模型 | 状态 | 耗时 |",
      "|---|---|---|---|---|---|",
      ...rows,
      "",
      "---",
      "",
      ...sections,
      "",
    ].join("\n");
  }

  function formatCouncilWakeupMessage(council, replyId) {
    const summaryLines = council.members.map((m) => {
      const excerpt = (m.output || m.error || m.status || "").replace(/\s+/g, " ").slice(0, 600);
      return `### [${m.name}] (${m.kind} · ${m.observedModel || m.requestedModel || "default"} · ${m.status})\n${excerpt}`;
    });
    const reportLine = council.reportWriteError
      ? `- 汇总报告写入失败: ${council.reportPath}（错误：${council.reportWriteError}；完整内容仍保留在下方与 council_status 中）`
      : `- 汇总报告文件: ${council.reportPath}`;
    return [
      `[背靠背评审团已完成] ${council.topic}`,
      `- Council ID: ${council.councilId}`,
      reportLine,
      `- 回报ID: ${replyId}`,
      "",
      "各独立评审员意见摘要（请主控据此标注共识、分歧并做出最终裁决）：",
      "",
      ...summaryLines,
    ].join("\n");
  }

  // Pure draft mutation so Stop handlers commit task state AND council barrier inside ONE atomic store.mutate!
  function applyCouncilMemberToDraft(draft, { councilId, memberName, outcome, output = "", observedModel = null, error = null, durationMs = null, targetId = null }) {
    const c = draft.councils[councilId];
    if (!c) return { finalizedNow: false };
    const m = c.members.find((x) => x.name === memberName);
    if (!m) return { finalizedNow: false };
    if (["completed", "error", "canceled"].includes(m.status)) return { finalizedNow: false };
    const now = new Date().toISOString();
    m.status = outcome;
    if (targetId) m.targetId = targetId;
    if (observedModel) m.observedModel = observedModel;
    m.output = String(output || "").trim();
    m.error = error ? String(error) : null;
    m.completedAt = now;
    m.durationMs = Number.isFinite(durationMs)
      ? durationMs
      : (m.startedAtMs ? Math.max(0, Date.now() - m.startedAtMs) : null);
    c.updatedAt = now;

    const allTerminal = c.members.every((x) => ["completed", "error", "canceled"].includes(x.status));
    if (!allTerminal || c.finalized) return { finalizedNow: false };

    c.finalized = true;
    const anyOk = c.members.some((x) => x.status === "completed");
    c.status = anyOk ? "completed" : "error";
    c.completedAt = now;
    c.reportWriteError = null;

    const md = buildCouncilMarkdown(c);
    try {
      fs.mkdirSync(path.dirname(c.reportPath), { recursive: true });
      fs.writeFileSync(c.reportPath, md, "utf8");
    } catch (writeErr) {
      c.reportWriteError = writeErr?.message || String(writeErr);
      log(`Failed writing council report ${c.reportPath}: ${c.reportWriteError}`);
    }

    const replyId = crypto.randomUUID();
    const wakeupText = formatCouncilWakeupMessage(c, replyId);
    const deliveryObj = {
      replyId,
      councilId,
      title: `[评审团] ${c.topic}`,
      targetSessionId: c.origin?.kind === "claude" ? c.origin.sessionId : null,
      targetHostSessionId: c.origin?.kind === "claude" ? (c.origin.hostSessionId || lookupHostSessionId(c.origin.sessionId)) : null,
      createdAt: now,
      text: wakeupText,
    };
    if (c.origin?.kind === "claude") {
      c.pendingClaudeDelivery = deliveryObj;
      inFlightDeliveries.add(replyId);
    } else if (c.origin?.kind === "agy") {
      c.pendingAgyDelivery = deliveryObj;
    } else if (c.origin?.kind === "codex" && c.origin.threadId) {
      c.pendingCodexDelivery = { ...deliveryObj, targetThreadId: c.origin.threadId };
      enqueueCodexDeliveryInDraft(draft, {
        replyId,
        targetThreadId: c.origin.threadId,
        messageText: wakeupText,
        sourceKind: "council",
        sourceId: councilId,
        title: `[评审团] ${c.topic}`,
        nowIso: now,
      });
    }
    return {
      finalizedNow: true,
      council: structuredClone(c),
      deliveryObj,
    };
  }

  async function finalizeCouncilDelivery(finalized) {
    if (!finalized?.finalizedNow) return { finalized: false };
    const delivery = await deliverCouncilToOrigin(finalized.council.councilId, finalized.council.origin, finalized.deliveryObj);
    void sendSentinel({
      event: "council_done",
      title: `背靠背评审团已完成：${finalized.council.topic}`,
      body: finalized.council.reportWriteError
        ? `共 ${finalized.council.members.length} 位评审员完成（报告写盘失败：${finalized.council.reportWriteError}）`
        : `共 ${finalized.council.members.length} 位评审员完成，报告已落盘：${finalized.council.reportPath}`,
      idempotencyKey: `bridge-council-${finalized.council.councilId.slice(0, 12)}`,
    }).catch(() => {});
    return { finalized: true, delivery };
  }

  async function recordCouncilMemberResult(result) {
    const finalized = await store.mutate((draft) => applyCouncilMemberToDraft(draft, result));
    return await finalizeCouncilDelivery(finalized);
  }

  function fireSentinelAsync(opts) {
    void sendSentinel(opts).catch((err) => log(`Sentinel notify error: ${err?.message || err}`));
  }

  async function processStopEvent(event) {
    const conversationId = String(event?.conversationId || "").trim();
    if (!conversationId) return { ignored: true, reason: "missing_conversation_id" };

    pruneUnmatchedStops();
    const peek = store.getTask(conversationId);
    if (!peek) {
      if (inFlightCreates > 0) {
        unmatchedStops.set(conversationId, { event, receivedAt: Date.now() });
        return { buffered: true, conversationId };
      }
      return { ignored: true, reason: "untracked_conversation" };
    }

    const reason = String(event.terminationReason || "").trim().toUpperCase();
    const errorText = String(event.error || "").trim();
    const fullyIdle = event.fullyIdle !== false;
    const isCanceled = reason === "USER_CANCELED";
    const isAbnormal = Boolean(errorText) || [
      "ERROR",
      "MAX_INVOCATIONS",
      "MAX_FORCED_INVOCATIONS",
      "MAX_TOKEN_BUDGET_EXCEEDED",
      "TERMINAL_CUSTOM_HOOK",
    ].includes(reason);

    const resolvedTp = resolveTranscript(conversationId, event.transcriptPath || peek.transcriptPath);
    const observedFromHook = typeof event.modelName === "string" && event.modelName ? event.modelName : null;

    // Handle terminal cancellation/error even when fullyIdle === false; defer only normal non-idle stops.
    if (!fullyIdle && !isCanceled && !isAbnormal) {
      await store.mutate((draft) => {
        const t = draft.tasks[conversationId];
        if (!t) return;
        if (resolvedTp) t.transcriptPath = resolvedTp;
        if (observedFromHook) t.observedModel = observedFromHook;
        if (t.status === "running") {
          t.status = "waiting_idle";
          t.terminationReason = reason || t.terminationReason;
        }
        t.updatedAt = new Date().toISOString();
      });
      return { deferred: true, reason: "not_fully_idle", conversationId };
    }

    // A non-idle Stop settles one bridge turn (queued input follows); a fully idle one may settle all of them. Taken
    // from the task as it is right now, so a send reserved while this is decided is never counted as consumed.
    const decisionTask = store.getTask(conversationId) || peek;
    const decisionOutstanding = Number.isInteger(decisionTask.bridgeTurnsOutstanding)
      ? decisionTask.bridgeTurnsOutstanding
      : ((decisionTask.status === "running" || decisionTask.status === "waiting_idle") ? 1 : 0);
    const settlesAllBridgeTurns = fullyIdle && await stopSettlesAllBridgeTurns(conversationId, decisionTask);

    // Perform atomic dedupe check + reply enqueue inside a single serialized store mutation.
    const commit = await store.mutate((draft) => {
      const t = draft.tasks[conversationId];
      if (!t) return { ignored: true, reason: "untracked_conversation" };

      if (typeof event._spooledAt === "number" && typeof t.turnStartedAt === "number" && event._spooledAt < t.turnStartedAt) {
        return { skipped: true, reason: "stale_spooled_stop", conversationId };
      }

      const turnSeq = Number.isInteger(t.turnSeq) ? t.turnSeq : 0;
      const baseline = Math.max(
        typeof t.lastNotifiedStepIndex === "number" ? t.lastNotifiedStepIndex : -1,
        typeof t.turnBaselineStepIndex === "number" ? t.turnBaselineStepIndex : -1,
      );
      const effectiveTp = resolveTranscript(conversationId, event.transcriptPath || t.transcriptPath);
      const info = effectiveTp
        ? readTranscript(effectiveTp, { minStepIndex: baseline })
        : { exists: false, maxStepIndex: -1, lastModel: null, latestReply: null };
      const observedModel = info.latestReply?.model || observedFromHook || info.lastModel || t.observedModel || null;

      let outcome = "completed";
      let replyContent = null;
      const nextNotifiedStep = Math.max(
        typeof t.lastNotifiedStepIndex === "number" ? t.lastNotifiedStepIndex : -1,
        info.maxStepIndex,
      );
      let terminalKey;

      if (isCanceled) {
        outcome = "canceled";
        terminalKey = `${turnSeq}:canceled:${info.maxStepIndex}`;
      } else if (isAbnormal) {
        outcome = "error";
        replyContent = info.latestReply?.content || null;
        terminalKey = `${turnSeq}:error:${reason}:${errorText.slice(0, 120)}:${info.maxStepIndex}`;
      } else {
        // Ignore a duplicate normal Stop from the previous turn that carries zero steps past this turn's baseline.
        if (info.exists && baseline >= 0 && info.maxStepIndex <= baseline) {
          return { skipped: true, reason: "stale_step_index", conversationId };
        }
        replyContent = info.latestReply?.content || null;
        terminalKey = `${turnSeq}:completed:${info.maxStepIndex}`;
      }

      if (t.lastTerminalKey === terminalKey) {
        return { skipped: true, reason: "already_notified", conversationId };
      }

      const durationSec = t.turnStartedAt ? Math.max(0, Math.round((Date.now() - t.turnStartedAt) / 1000)) : 0;

      // Council member interception: commit task state AND council barrier inside the SAME atomic store mutation!
      // A council member reports once; later turns in that conversation (the user chatting on) never rewrite its verdict.
      const councilMemberDone = Boolean(t.councilId && t.councilMemberName
        && (draft.councils?.[t.councilId]?.members || []).some((x) => x.name === t.councilMemberName && ["completed", "error", "canceled"].includes(x.status)));
      if (t.councilId && t.councilMemberName && !councilMemberDone) {
        t.bridgeTurnsOutstanding = 0;
        t.status = outcome;
        t.terminationReason = reason || "NO_TOOL_CALL";
        t.lastError = errorText || null;
        if (effectiveTp) t.transcriptPath = effectiveTp;
        if (observedModel) t.observedModel = observedModel;
        t.lastNotifiedStepIndex = nextNotifiedStep;
        t.lastTerminalKey = terminalKey;
        t.lastReplySummary = (replyContent || errorText || reason || outcome).slice(0, 300);
        t.updatedAt = new Date().toISOString();
        const councilFinalized = applyCouncilMemberToDraft(draft, {
          councilId: t.councilId,
          memberName: t.councilMemberName,
          outcome,
          output: replyContent || "",
          observedModel,
          error: outcome === "error" ? (errorText || reason || "ERROR") : null,
          durationMs: t.turnStartedAt ? Math.max(0, Date.now() - t.turnStartedAt) : null,
          targetId: conversationId,
        });
        return {
          councilCommit: {
            councilId: t.councilId,
            memberName: t.councilMemberName,
            finalized: councilFinalized,
          },
          outcome,
          conversationId,
        };
      }

      // Handoff mode (autoNotify === false) and turns the user drove directly in the Antigravity conversation (the bridge
      // was not waiting on this turn): record state/model without waking any origin; notify only when the turn failed.
      // Bridge-started turns still outstanding, kept apart from status (archiving and late Stops change status).
      const outstanding = Number.isInteger(t.bridgeTurnsOutstanding)
        ? t.bridgeTurnsOutstanding
        : ((t.status === "running" || t.status === "waiting_idle") ? 1 : 0);
      const bridgeTurnActive = outstanding > 0;
      const remainingBridgeTurns = !bridgeTurnActive ? 0
        : (settlesAllBridgeTurns ? Math.max(0, outstanding - decisionOutstanding) : outstanding - 1);
      const statusAfter = t.archived === true ? "archived" : (remainingBridgeTurns > 0 ? "running" : outcome);
      if (t.autoNotify === false || !bridgeTurnActive) {
        const handoff = t.autoNotify === false;
        t.bridgeTurnsOutstanding = remainingBridgeTurns;
        t.status = statusAfter;
        t.terminationReason = reason || "NO_TOOL_CALL";
        t.lastError = errorText || null;
        if (effectiveTp) t.transcriptPath = effectiveTp;
        if (observedModel) t.observedModel = observedModel;
        t.lastNotifiedStepIndex = nextNotifiedStep;
        t.lastTerminalKey = terminalKey;
        t.lastReplySummary = (replyContent || errorText || reason || outcome).slice(0, 300);
        if (!handoff) t.lastUserDrivenTurnAt = new Date().toISOString();
        t.updatedAt = new Date().toISOString();
        return {
          skipped: true,
          reason: handoff ? "handoff_auto_notify_disabled" : "user_driven_turn",
          conversationId,
          outcome,
          sentinel: outcome === "error"
            ? {
                event: "error",
                title: `Antigravity 任务出错：${labelTurnTitle(t.title, t.turnSeq)}`,
                body: (errorText || replyContent || reason || outcome).slice(0, 300),
                durationSec: 0,
                idempotencyKey: `bridge-agy-${conversationId.slice(0, 8)}-e${info.maxStepIndex}`,
              }
            : null,
        };
      }

      const replyId = crypto.randomUUID();
      const logPath = reportLogPath(effectiveTp, replyContent);
      const messageText = formatStopMessage(t, {
        bodyOptions: {
          env, canDeliver: Boolean(t.replyTarget?.sessionId || t.replyTarget?.conversationId || t.replyTarget?.threadId || t.originClaude?.sessionId),
          locator: logPath && info.latestReply?.stepIndex != null ? `可按上方记录的 step_index=${info.latestReply.stepIndex} 核查。` : "",
        },
        outcome,
        reason: reason || "NO_TOOL_CALL",
        errorText,
        replyContent,
        observedModel,
        transcriptPath: logPath,
        replyId,
      });

      const nowIso = new Date().toISOString();
      const summary = (replyContent || errorText || reason || outcome).slice(0, 300);
      t.bridgeTurnsOutstanding = remainingBridgeTurns;
      t.status = statusAfter;
      t.terminationReason = reason || "NO_TOOL_CALL";
      t.lastError = errorText || null;
      if (effectiveTp) t.transcriptPath = effectiveTp;
      if (observedModel) t.observedModel = observedModel;
      t.lastNotifiedStepIndex = nextNotifiedStep;
      t.lastTerminalKey = terminalKey;
      t.lastReplySummary = summary;
      t.updatedAt = nowIso;

      const sentinel = {
        event: outcome === "error" ? "error" : "long_complete",
        title: outcome === "error" ? `Antigravity 任务出错：${labelTurnTitle(t.title, t.turnSeq)}` : `Antigravity 长任务完成：${labelTurnTitle(t.title, t.turnSeq)}`,
        body: summary,
        durationSec,
        // Step index keeps keys unique per turn end; lark-cli de-duplicates sends that reuse a key.
        idempotencyKey: `bridge-agy-${conversationId.slice(0, 8)}-${turnSeq}-${info.maxStepIndex}`,
      };

      // Re-homed forward task targeting another Antigravity conversation (e.g. after Opus -> Neon handoff).
      if (t.replyTarget?.kind === "agy" && t.replyTarget.conversationId) {
        const deliveryItem = {
          replyId,
          targetAgyConversationId: t.replyTarget.conversationId,
          messageText,
          createdAt: nowIso,
        };
        if (!Array.isArray(t.pendingAgyDeliveries)) t.pendingAgyDeliveries = [];
        t.pendingAgyDeliveries.push(deliveryItem);
        return {
          enqueuedAgy: true,
          outcome,
          deliveryItem,
          sentinel,
        };
      }

      // Forward task originating from or re-homed to Codex Desktop / CLI thread.
      if (t.replyTarget?.kind === "codex" && t.replyTarget.threadId) {
        const deliveryItem = {
          replyId,
          kind: "stop",
          outcome,
          targetThreadId: t.replyTarget.threadId,
          createdAt: nowIso,
          text: messageText,
          summary,
        };
        if (!Array.isArray(t.pendingCodexDeliveries)) t.pendingCodexDeliveries = [];
        t.pendingCodexDeliveries.push(deliveryItem);
        enqueueCodexDeliveryInDraft(draft, {
          replyId,
          targetThreadId: t.replyTarget.threadId,
          messageText,
          sourceKind: "agy",
          sourceId: conversationId,
          title: t.title,
          nowIso,
        });
        return {
          enqueuedCodex: true,
          outcome,
          deliveryItem,
          sentinel,
        };
      }

      const targetSessionId = (t.replyTarget?.kind === "claude" && t.replyTarget.sessionId)
        || t.originClaude?.sessionId
        || null;
      const replyObj = {
        replyId,
        kind: "stop",
        outcome,
        targetSessionId,
        targetHostSessionId: (t.replyTarget?.kind === "claude" ? t.replyTarget.hostSessionId : null)
          || t.originClaude?.hostSessionId
          || lookupHostSessionId(targetSessionId),
        createdAt: nowIso,
        text: messageText,
        summary,
      };
      if (!Array.isArray(t.pendingReplies)) t.pendingReplies = [];
      t.pendingReplies.push(replyObj);

      inFlightDeliveries.add(replyId);
      return {
        enqueued: true,
        outcome,
        replyObj,
        targetSessionId,
        projectName: t.projectName || "bridge",
        sentinel,
      };
    });

    if (commit?.councilCommit) {
      const councilRes = await finalizeCouncilDelivery(commit.councilCommit.finalized);
      return {
        conversationId,
        outcome: commit.outcome,
        councilId: commit.councilCommit.councilId,
        councilMemberName: commit.councilCommit.memberName,
        councilFinalized: councilRes.finalized,
      };
    }

    if (commit?.sentinel) {
      fireSentinelAsync(commit.sentinel);
    }
    if (commit && "sentinel" in commit && !commit.sentinel) delete commit.sentinel;

    if (commit?.enqueuedAgy) {
      const { delivered, deliveryError } = await deliverForwardReplyToAgy(conversationId, commit.deliveryItem);
      return {
        conversationId,
        outcome: commit.outcome,
        replyId: commit.deliveryItem.replyId,
        targetAgyConversationId: commit.deliveryItem.targetAgyConversationId,
        delivered,
        queued: !delivered,
        deliveryReason: deliveryError || null,
      };
    }

    if (commit?.enqueuedCodex) {
      const relayWoken = wakeCodexRelayWaiter();
      return {
        conversationId,
        outcome: commit.outcome,
        replyId: commit.deliveryItem.replyId,
        targetCodexThreadId: commit.deliveryItem.targetThreadId,
        delivered: false,
        queued: true,
        relayWoken,
      };
    }

    if (!commit?.enqueued) {
      if (commit && "sentinel" in commit) {
        const { sentinel: _s, ...clean } = commit;
        return clean;
      }
      return commit;
    }

    const delivery = await deliverAndAck(
      conversationId,
      commit.replyObj,
      commit.targetSessionId,
      `Antigravity(${commit.projectName})`,
    );

    return {
      conversationId,
      outcome: commit.outcome,
      replyId: commit.replyObj.replyId,
      delivered: delivery.delivered,
      queued: !delivery.delivered,
      deliveryReason: delivery.reason || null,
    };
  }

  function replaySpooledStops(spoolDir = getStopSpoolDir(env)) {
    const run = replayChain.then(() => replaySpooledStopsUnlocked(spoolDir));
    replayChain = run.catch(() => {});
    return run;
  }

  async function replaySpooledStopsUnlocked(spoolDir = getStopSpoolDir(env)) {
    let count = 0;
    if (fs.existsSync(spoolDir)) {
      const files = fs.readdirSync(spoolDir).filter((f) => f.endsWith(".json")).sort();
      for (const file of files) {
        const full = path.join(spoolDir, file);
        let event;
        try {
          event = JSON.parse(fs.readFileSync(full, "utf8"));
        } catch (parseErr) {
          log(`Removing unreadable spooled stop ${file}: ${parseErr.message}`);
          try { fs.unlinkSync(full); } catch {}
          continue;
        }
        try {
          await processStopEvent(event);
          try { fs.unlinkSync(full); } catch {}
          count += 1;
        } catch (err) {
          log(`Keeping spooled stop ${file} after failure: ${err.message}`);
        }
      }
    }
    const claudeSpoolDir = path.join(getStateDir(env), "spool-claude-stops");
    if (fs.existsSync(claudeSpoolDir)) {
      const files = fs.readdirSync(claudeSpoolDir).filter((f) => f.endsWith(".json")).sort();
      for (const file of files) {
        const full = path.join(claudeSpoolDir, file);
        let event;
        try {
          event = JSON.parse(fs.readFileSync(full, "utf8"));
        } catch (parseErr) {
          log(`Removing unreadable spooled claude stop ${file}: ${parseErr.message}`);
          try { fs.unlinkSync(full); } catch {}
          continue;
        }
        try {
          await handleAction("claude_stop_event", event);
          try { fs.unlinkSync(full); } catch {}
          count += 1;
        } catch (err) {
          log(`Keeping spooled claude stop ${file} after failure: ${err.message}`);
        }
      }
    }
    const codexSpoolDir = path.join(getStateDir(env), "spool-codex-stops");
    if (fs.existsSync(codexSpoolDir)) {
      const files = fs.readdirSync(codexSpoolDir).filter((f) => f.endsWith(".json")).sort();
      for (const file of files) {
        const full = path.join(codexSpoolDir, file);
        let event;
        try {
          event = JSON.parse(fs.readFileSync(full, "utf8"));
        } catch (parseErr) {
          log(`Removing unreadable spooled codex stop ${file}: ${parseErr.message}`);
          try { fs.unlinkSync(full); } catch {}
          continue;
        }
        try {
          await processCodexStopEvent(event);
          try { fs.unlinkSync(full); } catch {}
          count += 1;
        } catch (err) {
          log(`Keeping spooled codex stop ${file} after failure: ${err.message}`);
        }
      }
    }
    // Retry any undelivered Antigravity deliveries (reverse tasks, re-homed forward tasks, codex tasks, finalized councils).
    if (isAntigravityOnline()) {
      const snap = store.getSnapshot();
      for (const [sid, t] of Object.entries(snap.claudeTasks || {})) {
        if (!Array.isArray(t?.pendingAgyDeliveries) || t.pendingAgyDeliveries.length === 0) continue;
        for (const item of t.pendingAgyDeliveries) {
          const res = await deliverClaudeReplyToAgy(sid, item);
          if (res.delivered) count += 1;
        }
      }
      for (const [cid, t] of Object.entries(snap.tasks || {})) {
        if (!Array.isArray(t?.pendingAgyDeliveries) || t.pendingAgyDeliveries.length === 0) continue;
        for (const item of t.pendingAgyDeliveries) {
          const res = await deliverForwardReplyToAgy(cid, item);
          if (res.delivered) count += 1;
        }
      }
      for (const [tid, t] of Object.entries(snap.codexTasks || {})) {
        if (!Array.isArray(t?.pendingAgyDeliveries) || t.pendingAgyDeliveries.length === 0) continue;
        for (const item of t.pendingAgyDeliveries) {
          const res = await deliverCodexReplyToAgy(tid, item);
          if (res.delivered) count += 1;
        }
      }
      for (const [councilId, c] of Object.entries(snap.councils || {})) {
        if (!c?.pendingAgyDelivery) continue;
        const res = await deliverCouncilToOrigin(councilId, c.origin, c.pendingAgyDelivery);
        if (res.delivered) count += 1;
      }
    }
    return count;
  }

  async function deliverClaudeReplyToAgy(claudeSessionId, item) {
    if (inFlightAgyDeliveries.has(item.replyId)) {
      return { delivered: false, skipped: true, reason: "already_in_flight" };
    }
    inFlightAgyDeliveries.add(item.replyId);
    try {
      const curTask = store.getClaudeTask(claudeSessionId);
      if (!curTask || !Array.isArray(curTask.pendingAgyDeliveries) || !curTask.pendingAgyDeliveries.some((d) => d.replyId === item.replyId)) {
        return { delivered: false, skipped: true, reason: "already_delivered" };
      }
      const originTask = store.getTask(item.originAgyConversationId);
      let delivered = false;
      let deliveryError = null;
      try {
        const sendRes = await runAgentApi(
          ["send-message", "--as-user", "--", item.originAgyConversationId, item.messageText],
          { projectId: originTask?.projectId || null },
        );
        if (sendRes.timedOut) {
          deliveryError = "agentapi send-message timed out";
        } else if (sendRes.code !== 0) {
          deliveryError = sendRes.stderr || sendRes.stdout || `exit ${sendRes.code}`;
        } else {
          delivered = true;
        }
      } catch (err) {
        deliveryError = err?.message || String(err);
      }

      await store.mutate((draft) => {
        const t = draft.claudeTasks[claudeSessionId];
        if (!t) return;
        if (delivered) {
          if (Array.isArray(t.pendingAgyDeliveries)) {
            t.pendingAgyDeliveries = t.pendingAgyDeliveries.filter(
              (d) => !(d.replyId === item.replyId && d.originAgyConversationId === item.originAgyConversationId),
            );
          }
          t.lastDeliveryError = null;
        } else {
          t.lastDeliveryError = deliveryError;
        }
        t.updatedAt = new Date().toISOString();
      });
      return { delivered, deliveryError };
    } finally {
      inFlightAgyDeliveries.delete(item.replyId);
    }
  }

  // Every queued reply addressed to a Claude session, across forward/reverse/codex tasks and councils.
  function collectClaudePending(snap) {
    const items = [];
    for (const [cid, t] of Object.entries(snap.tasks || {})) {
      for (const r of Array.isArray(t?.pendingReplies) ? t.pendingReplies : []) {
        items.push({
          kind: "forward",
          key: cid,
          title: t.title,
          projectName: t.projectName || null,
          reply: r,
          targetSessionId: replyTargetSession(r, t),
          // The task's tab id only applies to replies addressed to that same session.
          targetHostSessionId: r.targetHostSessionId
            || (replyTargetSession(r, t) === t.originClaude?.sessionId ? t.originClaude?.hostSessionId : null)
            || (t.replyTarget?.kind === "claude" && replyTargetSession(r, t) === t.replyTarget.sessionId ? t.replyTarget.hostSessionId : null)
            || null,
        });
      }
    }
    for (const [sid, ct] of Object.entries(snap.claudeTasks || {})) {
      for (const r of Array.isArray(ct?.pendingClaudeDeliveries) ? ct.pendingClaudeDeliveries : []) {
        items.push({ kind: "reverse", key: sid, title: ct.title, reply: r, targetSessionId: r.targetSessionId, targetHostSessionId: r.targetHostSessionId || null });
      }
    }
    for (const [tid, xt] of Object.entries(snap.codexTasks || {})) {
      for (const r of Array.isArray(xt?.pendingReplies) ? xt.pendingReplies : []) {
        items.push({ kind: "codex", key: tid, title: xt.title, reply: r, targetSessionId: r.targetSessionId, targetHostSessionId: r.targetHostSessionId || null });
      }
    }
    for (const [cid, c] of Object.entries(snap.councils || {})) {
      const r = c?.pendingClaudeDelivery;
      if (!r) continue;
      items.push({ kind: "council", key: cid, title: r.title || c.topic, reply: r, origin: c.origin, targetSessionId: r.targetSessionId || c.origin?.sessionId || null, targetHostSessionId: r.targetHostSessionId || (!r.targetSessionId || r.targetSessionId === c.origin?.sessionId ? c.origin?.hostSessionId : null) || null });
    }
    items.sort((a, b) => String(a.reply?.createdAt || "").localeCompare(String(b.reply?.createdAt || "")));
    return items;
  }

  function findPendingReplyInDraft(draft, replyId) {
    for (const t of Object.values(draft.tasks || {})) {
      const hit = (t?.pendingReplies || []).find((r) => r.replyId === replyId);
      if (hit) return hit;
    }
    for (const ct of Object.values(draft.claudeTasks || {})) {
      const hit = (ct?.pendingClaudeDeliveries || []).find((r) => r.replyId === replyId);
      if (hit) return hit;
    }
    for (const xt of Object.values(draft.codexTasks || {})) {
      const hit = (xt?.pendingReplies || []).find((r) => r.replyId === replyId);
      if (hit) return hit;
    }
    for (const c of Object.values(draft.councils || {})) {
      if (c?.pendingClaudeDelivery?.replyId === replyId) return c.pendingClaudeDelivery;
    }
    return null;
  }

  function summarizeStuckReplies(nowMs = nowFn()) {
    let count = 0;
    let undeliverable = 0;
    let oldestMs = null;
    for (const item of collectClaudePending(store.getSnapshot())) {
      const target = resolveClaudeTarget(item.targetSessionId, item.targetHostSessionId);
      if (target.live) continue;
      count += 1;
      if (item.reply?.undeliverableAt) undeliverable += 1;
      const created = toMs(item.reply?.createdAt);
      if (created && (oldestMs === null || created < oldestMs)) oldestMs = created;
    }
    return { count, undeliverable, oldestMinutes: oldestMs === null ? null : Math.round((nowMs - oldestMs) / 60_000) };
  }

  function formatRelayExpiredNotice(relay) {
    return [
      "[Claude 新会话未确认建立] 中转超时",
      `- 标题: ${relay.title || "(无标题)"}`,
      `- 中继ID: ${relay.relayId}`,
      `- 中转标签: ${relay.relaySessionName || "(未命名)"} (${relay.relaySessionId || "?"})`,
      `- 工作目录: ${relay.cwd || "(未知)"}`,
      "",
      "已把“新建 Claude 会话”的请求发给上面这个标签，但 10 分钟内没有新会话绑定回来（那个标签可能在忙、已休眠，或没有执行）。",
      "建议改用 mode=\"background\" 重新派发；如果新会话之后自己绑定上了，它的结果仍会照常回报。",
    ].join("\n");
  }

  async function runMaintenanceTick() {
    if (maintenanceRunning) return { skipped: true, reason: "already_running" };
    maintenanceRunning = true;
    const report = { redelivered: 0, retargeted: 0, markedUndeliverable: 0, agyRetried: 0, relaysExpired: 0, relayNoticesSent: 0, execReconciled: 0, rolloutReconciled: 0 };
    try {
      const nowMs = nowFn();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Claude-bound replies: deliver as soon as the target tab (or its successor CLI id) is live again.
      for (const snapItem of collectClaudePending(store.getSnapshot())) {
        const rid = snapItem.reply?.replyId;
        if (!rid || inFlightDeliveries.has(rid) || isLeased(rid)) continue;
        // Re-read: an earlier await in this loop may have let a claim, ack or rebind change this reply.
        const item = collectClaudePending(store.getSnapshot()).find((x) => x.reply?.replyId === rid);
        if (!item) continue;
        const r = item.reply;
        const target = resolveClaudeTarget(item.targetSessionId, item.targetHostSessionId);
        let res = null;
        if (target.live) {
          inFlightDeliveries.add(r.replyId);
          try {
            if (item.kind === "forward") res = await deliverAndAck(item.key, r, item.targetSessionId, `Antigravity(${item.projectName || "bridge"})`);
            else if (item.kind === "reverse") res = await deliverReverseReplyToClaude(item.key, r);
            else if (item.kind === "codex") res = await deliverCodexReplyToClaude(item.key, r);
            else if (item.kind === "council") res = await deliverCouncilToOrigin(item.key, item.origin, r);
          } catch (err) {
            inFlightDeliveries.delete(r.replyId);
            log(`Maintenance redelivery failed (${r.replyId}): ${err?.message || err}`);
          }
          if (res?.delivered) {
            report.redelivered += 1;
            continue;
          }
        } else if (target.changed) {
          await followClaudeTarget(item.targetSessionId, item.targetHostSessionId);
          report.retargeted += 1;
        }
        const created = toMs(r.createdAt);
        if (!r.undeliverableAt && created && nowMs - created > UNDELIVERABLE_AFTER_MS) {
          await store.mutate((draft) => {
            const hit = findPendingReplyInDraft(draft, r.replyId);
            if (hit && !hit.undeliverableAt) hit.undeliverableAt = nowIso;
          });
          report.markedUndeliverable += 1;
          fireSentinelAsync({
            event: "error",
            title: `跨端回报两天未能送达：${item.title || r.replyId.slice(0, 8)}`,
            body: `目标 Claude 会话 ${target.sessionId}${target.live ? " 在线，但投递一直失败" : `${target.archived ? "（已归档）" : ""} 一直不在线`}。可在任意 Claude 会话里调用 bridge_pending_replies 认领这条回报。`,
            durationSec: 0,
            idempotencyKey: `bridge-undeliv-${r.replyId.slice(0, 12)}`,
          });
        }
      }

      // 2. Antigravity-bound deliveries: retry with exponential backoff while Antigravity is online.
      if (isAntigravityOnline()) {
        const snap2 = store.getSnapshot();
        const attempt = async (item, fn) => {
          if (!item?.replyId) return;
          const created = toMs(item.createdAt);
          if (created && nowMs - created > UNDELIVERABLE_AFTER_MS) return;
          const st = agyRetryAt.get(item.replyId) || { next: 0, attempts: 0 };
          if (st.next > nowMs) return;
          const res = await fn().catch(() => null);
          if (res?.delivered) {
            agyRetryAt.delete(item.replyId);
            report.agyRetried += 1;
          } else if (!res?.skipped) {
            const attempts = st.attempts + 1;
            agyRetryAt.set(item.replyId, { attempts, next: nowMs + Math.min(30 * 60_000, AGY_RETRY_BACKOFF_MS * 2 ** (attempts - 1)) });
          }
        };
        for (const [sid, t] of Object.entries(snap2.claudeTasks || {})) {
          for (const item of Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries : []) await attempt(item, () => deliverClaudeReplyToAgy(sid, item));
        }
        for (const [cid, t] of Object.entries(snap2.tasks || {})) {
          for (const item of Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries : []) await attempt(item, () => deliverForwardReplyToAgy(cid, item));
        }
        for (const [tid, t] of Object.entries(snap2.codexTasks || {})) {
          for (const item of Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries : []) await attempt(item, () => deliverCodexReplyToAgy(tid, item));
        }
        for (const [cid, c] of Object.entries(snap2.councils || {})) {
          if (c?.pendingAgyDelivery) await attempt(c.pendingAgyDelivery, () => deliverCouncilToOrigin(cid, c.origin, c.pendingAgyDelivery));
        }
      }

      // 3. Desktop relays that no new session bound to within 10 minutes: tell the origin instead of waiting forever.
      for (const relay of Object.values(store.getSnapshot().reverseRelays || {})) {
        if (!relay || relay.boundClaudeSessionId || relay.status !== "relaying") continue;
        const created = toMs(relay.createdAt);
        if (!created || nowMs - created <= RELAY_BIND_TIMEOUT_MS) continue;
        const expired = await store.mutate((draft) => {
          const r = draft.reverseRelays[relay.relayId];
          if (!r || r.boundClaudeSessionId || r.status !== "relaying") return false;
          r.status = "expired";
          r.expiredAt = nowIso;
          r.noticePending = true;
          r.updatedAt = nowIso;
          return true;
        });
        if (!expired) continue;
        report.relaysExpired += 1;
        fireSentinelAsync({
          event: "error",
          title: `Claude 新会话 10 分钟内未建立：${relay.title || relay.relayId.slice(0, 8)}`,
          body: `中转标签 ${relay.relaySessionName || relay.relaySessionId || "?"} 没有回报新会话；可改用 background 模式重派。`,
          durationSec: 0,
          idempotencyKey: `bridge-relay-${relay.relayId.slice(0, 12)}`,
        });
      }
      for (const relay of Object.values(store.getSnapshot().reverseRelays || {})) {
        if (!relay?.noticePending || relay.boundClaudeSessionId) continue;
        const text = formatRelayExpiredNotice(relay);
        if (relay.originCodexThreadId) {
          await store.mutate((draft) => {
            enqueueCodexDeliveryInDraft(draft, {
              replyId: crypto.randomUUID(),
              targetThreadId: relay.originCodexThreadId,
              messageText: text,
              sourceKind: "relay",
              sourceId: relay.relayId,
              title: relay.title,
              nowIso,
            });
            const r = draft.reverseRelays[relay.relayId];
            if (r) { r.noticePending = false; r.noticeSentAt = nowIso; }
          });
          wakeCodexRelayWaiter();
          report.relayNoticesSent += 1;
        } else if (relay.originAgyConversationId && isAntigravityOnline()) {
          const originTask = store.getTask(relay.originAgyConversationId);
          const res = await runAgentApi(["send-message", "--as-user", "--", relay.originAgyConversationId, text], { projectId: originTask?.projectId || null })
            .catch((err) => ({ code: -1, stderr: err?.message || String(err) }));
          if (res && !res.timedOut && res.code === 0) {
            await store.mutate((draft) => {
              const r = draft.reverseRelays[relay.relayId];
              if (r) { r.noticePending = false; r.noticeSentAt = nowIso; }
            });
            report.relayNoticesSent += 1;
          }
        }
      }

      // 4. Codex exec turns started by an earlier Broker instance: collect the outcome from their files once they exit.
      for (const [key, t] of Object.entries(store.getSnapshot().codexTasks || {})) {
        if (!t?.outputPath || (!t.awaitingReply && t.status !== "running")) continue;
        // The files belong to the turn exec started; a later queue / desktop-relay turn waits for its own Stop.
        if (execTurnOf(t) !== t.turnSeq) continue;
        if (activeExecRuns.has(execRunKey(t.taskId, t.turnSeq))) continue;
        if (Number.isInteger(t.pid) && t.pid > 0 && isProcessAlive(t.pid)) continue;
        // Events and stderr always sit next to the -o file of the same turn; separately stored paths may lag behind.
        const res = readCodexExecOutcomeFromFiles({ outputPath: t.outputPath });
        const tid = t.codexThreadId || res.threadId || null;
        const metaInfo = tid ? await findCodexRollout(tid).catch(() => null) : null;
        const committed = await commitCodexTaskOutcome(key, {
          expectedTurnSeq: t.turnSeq,
          outcome: res.outcome,
          replyContent: res.output || null,
          errorText: res.error || "",
          transcriptPath: metaInfo?.rolloutPath || t.lastTranscriptPath || null,
        });
        if (committed?.outcome) report.execReconciled += 1;
      }

      // 5. Desktop Stop may never run (for example, after its command changes and Codex requires fresh trust).
      const recentThreads = new Set();
      for (const t of Object.values(store.getSnapshot().codexTasks || {})) {
        const tid = t?.codexThreadId;
        const updatedAt = toMs(t?.updatedAt);
        if (t?.mode !== "desktop_relay" || !tid || updatedAt === null || nowMs - updatedAt > CODEX_ROLLOUT_TRACK_MS) continue;
        recentThreads.add(tid);
        const meta = await findCodexRollout(tid).catch(() => null);
        const rolloutPath = meta?.rolloutPath || t.lastTranscriptPath;
        if (!t.codexProjectPathFromRollout) await recordCodexProjectPath(tid, rolloutPath);
        const turns = readTrackedCodexRollout(tid, rolloutPath);
        if (!turns) continue;
        const candidates = new Map([...turns.values()].filter((turn) => turn.completedAt != null
          && nowMs - turn.completedAt >= CODEX_ROLLOUT_GRACE_MS && !t.seenTurnIds?.includes(turn.turnId)
          && (t.awaitingReply || turn.trigger === "composer")).map((turn) => [turn.turnId, turn]));
        const deferred = deferredCodexStops.get(tid);
        for (const [id, hook] of deferred || []) candidates.set(id, turns.get(id) || hook.turn);
        const turnTime = (turn) => turn.startedAt ?? turn.completedAt;
        for (const turn of [...candidates.values()].sort((a, b) => turnTime(a) - turnTime(b))) {
          const hook = deferred?.get(turn.turnId);
          if (hook) {
            const result = await processCodexStopEvent(hook.payload);
            if (!result?.buffered) deferred.delete(turn.turnId);
          } else {
            const result = await processCodexStopEvent({ thread_id: tid, transcript_path: rolloutPath }, turn);
            if (result?.replyId || result?.paused) report.rolloutReconciled += 1;
          }
        }
        if (deferred?.size === 0) deferredCodexStops.delete(tid);
      }
      for (const tid of codexRolloutCursors.keys()) if (!recentThreads.has(tid)) codexRolloutCursors.delete(tid);
      for (const tid of deferredCodexStops.keys()) if (!recentThreads.has(tid)) deferredCodexStops.delete(tid);
    } finally {
      maintenanceRunning = false;
    }
    return report;
  }

  function startMaintenance(intervalMs = maintenanceIntervalMs) {
    if (maintenanceTimer || !(Number(intervalMs) > 0)) return false;
    maintenanceTimer = setInterval(() => {
      void runMaintenanceTick().catch((err) => log(`Maintenance tick failed: ${err?.message || err}`));
    }, Number(intervalMs));
    maintenanceTimer.unref?.();
    return true;
  }

  function stopMaintenance() {
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
  }

  async function handleAction(action, payload = {}, meta = {}) {
    switch (action) {
      case "ping": {
        const snap = store.getSnapshot();
        const forwardList = Object.values(snap.tasks || {});
        const reverseList = Object.values(snap.claudeTasks || {});
        const codexList = Object.values(snap.codexTasks || {});
        const councilList = Object.values(snap.councils || {});
        const relayJobs = Object.values(snap.codexRelayJobs || {});
        const totalPendingClaudeReplies = forwardList.reduce((acc, t) => acc + (Array.isArray(t?.pendingReplies) ? t.pendingReplies.length : 0), 0)
          + reverseList.reduce((acc, t) => acc + (Array.isArray(t?.pendingClaudeDeliveries) ? t.pendingClaudeDeliveries.length : 0), 0)
          + codexList.reduce((acc, t) => acc + (Array.isArray(t?.pendingReplies) ? t.pendingReplies.length : 0), 0)
          + councilList.filter((c) => Boolean(c?.pendingClaudeDelivery)).length;
        const totalPendingAgyDeliveries = reverseList.reduce((acc, t) => acc + (Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries.length : 0), 0)
          + forwardList.reduce((acc, t) => acc + (Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries.length : 0), 0)
          + codexList.reduce((acc, t) => acc + (Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries.length : 0), 0)
          + councilList.filter((c) => Boolean(c?.pendingAgyDelivery)).length;
        const totalPendingCodexDeliveries = forwardList.reduce((acc, t) => acc + (Array.isArray(t?.pendingCodexDeliveries) ? t.pendingCodexDeliveries.length : 0), 0)
          + reverseList.reduce((acc, t) => acc + (Array.isArray(t?.pendingCodexDeliveries) ? t.pendingCodexDeliveries.length : 0), 0)
          + codexList.reduce((acc, t) => acc + (Array.isArray(t?.pendingCodexDeliveries) ? t.pendingCodexDeliveries.length : 0), 0)
          + councilList.filter((c) => Boolean(c?.pendingCodexDelivery)).length;
        const pendingCodexRelayJobs = relayJobs.filter((j) => j?.status === "pending" || j?.status === "dispatched" || j?.status === "needs_reconcile").length;
        const activeRunningCount = forwardList.filter((t) => t?.status === "running" || t?.status === "waiting_idle").length
          + reverseList.filter((t) => Boolean(t?.awaitingReply)).length
          + codexList.filter((t) => Boolean(t?.awaitingReply)).length
          + councilList.filter((c) => !c?.finalized).length;
        const notifyCfg = loadNotifyConfig(env);
        const liveClaude = listClaudeSessions();
        const liveDesktopClaudeCount = liveClaude.filter(isDesktopClaudeSession).length;
        const claudeDesktopRunning = liveDesktopClaudeCount > 0 || Boolean(checkClaudeDesktopRunning());
        const relayCfg = configuredRelaySession(liveClaude);
        return {
          ok: true,
          version: BRIDGE_VERSION,
          build: BRIDGE_BUILD,
          pid: process.pid,
          lsVersion: agyAdapter?.lsVersion || env.ANTIGRAVITY_LS_VERSION || null,
          antigravityOnline: isAntigravityOnline(),
          antigravityAdapterPid: isAgyAdapterFresh() ? agyAdapter.pid : null,
          codexRelayOnline: isCodexRelayOnline(),
          codexRelayThreadId: isCodexRelayOnline() ? codexRelayThreadId : null,
          claudeDesktopRunning,
          claudeDesktopHibernated: claudeDesktopRunning && liveDesktopClaudeCount === 0,
          projects: listProjects(),
          health: {
            activeRunningCount,
            trackedForwardTasks: forwardList.length,
            trackedReverseTasks: reverseList.length,
            trackedCodexTasks: codexList.length,
            trackedCouncils: councilList.length,
            totalPendingClaudeReplies,
            totalPendingAgyDeliveries,
            totalPendingCodexDeliveries,
            pendingCodexRelayJobs,
            liveClaudeSessionsCount: liveClaude.length,
            liveDesktopClaudeCount,
            claudeDesktopRunning,
            claudeDesktopHibernated: claudeDesktopRunning && liveDesktopClaudeCount === 0,
            notify: {
              toastEnabled: notifyCfg.toast.enabled,
              feishuEnabled: notifyCfg.feishu.enabled,
            },
            stuckClaudeReplies: summarizeStuckReplies(),
            relayTab: relayCfg.configured
              ? { configured: true, live: Boolean(relayCfg.session), title: relayCfg.relay?.title || null, hostSessionId: relayCfg.relay?.hostSessionId || null }
              : { configured: false, live: false },
            // Names only: session-scoped variables the Broker inherited from whoever started it (should be empty).
            brokerEnvSessionKeys: listSessionScopedEnvKeys(env),
            maintenance: { enabled: Boolean(maintenanceTimer), intervalMs: maintenanceIntervalMs },
          },
        };
      }

      case "register_agy_adapter": {
        if (!verifyControlSecret(payload.controlSecret, controlSecret)) {
          const e = new Error("Unauthorized control action: invalid controlSecret");
          e.code = "UNAUTHORIZED";
          throw e;
        }
        const pipePath = String(payload.pipePath || "").trim();
        const token = String(payload.token || "").trim();
        if (!pipePath) throw new Error("pipePath is required");
        if (process.platform === "win32" && !/^\\\\\.\\pipe\\(?:LOCAL\\)?agent-baton-/i.test(pipePath)) {
          throw new Error(`Invalid adapter pipePath (must be a local agent-baton-* named pipe): ${pipePath}`);
        }
        if (token.length < 16) throw new Error("adapter token must be at least 16 chars");
        const wasOfflineOrNew = !isAgyAdapterFresh() || agyAdapter?.token !== token;
        const now = Date.now();
        agyAdapter = {
          pipePath,
          token,
          pid: Number.isInteger(payload.pid) ? payload.pid : null,
          lsVersion: typeof payload.lsVersion === "string" && payload.lsVersion ? payload.lsVersion : null,
          projectId: typeof payload.projectId === "string" && payload.projectId ? payload.projectId : null,
          registeredAt: wasOfflineOrNew ? now : agyAdapter.registeredAt,
          lastHeartbeatAt: now,
        };
        if (wasOfflineOrNew || payload.replay === true) {
          void replaySpooledStops().catch((err) => log(`Replay on adapter connect failed: ${err?.message || err}`));
        }
        return { registered: true, antigravityOnline: true, replayedTriggered: wasOfflineOrNew || payload.replay === true };
      }

      case "unregister_agy_adapter": {
        if (!verifyControlSecret(payload.controlSecret, controlSecret)) {
          const e = new Error("Unauthorized control action: invalid controlSecret");
          e.code = "UNAUTHORIZED";
          throw e;
        }
        const token = typeof payload.token === "string" ? payload.token.trim() : "";
        if (!token) {
          const e = new Error("token is required to unregister Antigravity adapter");
          e.code = "UNAUTHORIZED";
          throw e;
        }
        if (!agyAdapter) return { unregistered: false };
        if (!verifyControlSecret(token, agyAdapter.token)) return { unregistered: false, reason: "token_mismatch" };
        agyAdapter = null;
        return { unregistered: true };
      }

      case "shutdown": {
        if (!verifyControlSecret(payload.controlSecret, controlSecret)) {
          const e = new Error("Unauthorized control action: invalid controlSecret");
          e.code = "UNAUTHORIZED";
          throw e;
        }
        if (payload.onlyIfIdle === true) {
          const active = countActiveRunningInSnap(store.getSnapshot());
          if (active > 0) {
            const e = new Error(`Refusing shutdown while ${active} active task(s)/council(s) are running.`);
            e.code = "BROKER_BUSY";
            throw e;
          }
        }
        closeAllCodexRelayWaiters();
        if (typeof onShutdown === "function") {
          setTimeout(() => { void onShutdown(); }, 25);
        }
        return { shuttingDown: true, pid: process.pid };
      }

      case "read_project_memory": {
        return readProjectMemory({
          cwd: payload.cwd,
          maxCharsPerFile: payload.maxCharsPerFile,
          env,
        });
      }

      case "list_projects":
        return { projects: listProjects() };

      case "new_task": {
        const prompt = String(payload.prompt || "").trim();
        if (!prompt) throw new Error("prompt is required");
        const originSessionId = String(payload.claudeSessionId || "").trim();
        const originCodexThreadId = String(payload.codexThreadId || "").trim();
        const isCodexOrigin = payload.originKind === "codex" || (!originSessionId && Boolean(originCodexThreadId));
        if (!isCodexOrigin && !originSessionId) {
          throw new Error("claudeSessionId (or codexThreadId) is required so replies can return to the exact originating session.");
        }
        if (isCodexOrigin && !originCodexThreadId) {
          throw new Error("codexThreadId is required when originKind is 'codex'.");
        }

        const projects = listProjects();
        const explicitProject = Boolean(payload.projectId || payload.projectName);
        const matched = matchAntigravityProject({
          cwd: explicitProject ? undefined : payload.cwd,
          projectId: payload.projectId,
          projectName: payload.projectName,
        }, projects);

        if (explicitProject && !matched) {
          throw new Error(`No unique Antigravity project matched "${payload.projectId || payload.projectName}". Available projects: ${projects.map((p) => p.name).join(", ") || "(none)"}`);
        }

        const model = String(payload.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
        const titlePrefix = isCodexOrigin ? "[Codex]" : "[Claude]";
        const title = String(payload.title || "").trim()
          || `${titlePrefix} ${prompt.replace(/\s+/g, " ").slice(0, 48)}`;
        const resolvedCwd = payload.cwd || matched?.folders?.[0] || process.cwd();
        const attachments = prepareAttachments(payload.attachments, { cwd: resolvedCwd });
        const attBlock = formatAttachmentsBlock(attachments, { target: "agy" });
        // Main-controller handoff (explicit flag, auto_notify=false, or handoff wording in title/brief):
        // attach the outgoing controller's raw log, a full-conversation skeleton, and the handoff checklist.
        const handoffIntent = detectHandoffIntent({
          explicit: typeof payload.handoff === "boolean" ? payload.handoff : undefined,
          autoNotify: payload.autoNotify !== false,
          title: payload.title,
          prompt,
          isCouncilMember: Boolean(payload._councilId),
        });
        const handoffContext = handoffIntent.handoff
          ? await buildHandoffContext({
              outgoingKind: isCodexOrigin ? "codex" : "claude",
              outgoingId: isCodexOrigin ? originCodexThreadId : originSessionId,
              cwd: payload.cwd || matched?.folders?.[0] || null,
              handoffFile: payload.handoffFile || null,
              // In an empty container, consider the new summary but never paths from the packet’s earlier turns.
              texts: [payload.summary ?? prompt],
            })
          : null;
        const promptBody = handoffContext ? `${prompt}\n\n${handoffContext.appendix}` : prompt;
        const briefText = attBlock ? `${promptBody}\n\n${attBlock}` : promptBody;

        const targetProjectId = matched?.id || agyAdapter?.projectId || env.ANTIGRAVITY_PROJECT_ID || null;
        const args = ["new-conversation", `--model=${model}`, `--title=${title}`, "--", briefText];

        inFlightCreates += 1;
        let conversationId = null;
        let buffered = null;
        try {
          const run = await runAgentApi(args, { projectId: targetProjectId });
          if (run.timedOut) {
            throw new Error("agentapi new-conversation timed out; inspect Antigravity Desktop before retrying to avoid duplicate conversations.");
          }
          if (run.code !== 0) {
            throw new Error(`agentapi new-conversation failed (exit ${run.code}): ${run.stderr || run.stdout || "unknown error"}`);
          }
          conversationId = parseNewConversationId(run.stdout);
          if (!conversationId) {
            throw new Error(`agentapi new-conversation returned no conversationId: ${run.stdout.slice(0, 300)}`);
          }

          const autoNotify = payload.autoNotify !== false;
          const now = new Date().toISOString();
          const taskRecord = {
            conversationId,
            title,
            projectId: targetProjectId,
            projectName: matched?.name || null,
            cwd: payload.cwd || matched?.folders?.[0] || null,
            requestedModel: model,
            observedModel: null,
            autoNotify,
            ...(payload._councilId ? { councilId: String(payload._councilId), councilMemberName: String(payload._councilMemberName || "") } : {}),
            ...(attachments.length > 0 ? { attachments: attachments.map((a) => ({ path: a.path, kind: a.kind, sizeLabel: a.sizeLabel })) } : {}),
            originClaude: isCodexOrigin
              ? null
              : {
                  sessionId: originSessionId,
                  name: payload.claudeSessionName || null,
                  cwd: payload.cwd || null,
                },
            ...(isCodexOrigin
              ? {
                  originCodex: {
                    threadId: originCodexThreadId,
                    sessionId: payload.codexSessionId || null,
                    cwd: payload.cwd || null,
                  },
                }
              : {}),
            replyTarget: isCodexOrigin
              ? { kind: "codex", threadId: originCodexThreadId }
              : claudeTarget(originSessionId),
            status: "running",
            // Bridge-started turns not yet ended; only these are reported back (turns the user drives are not).
            bridgeTurnsOutstanding: 1,
            turnSeq: 1,
            turnStartedAt: Date.now(),
            terminationReason: null,
            lastError: null,
            transcriptPath: null,
            turnBaselineStepIndex: -1,
            lastNotifiedStepIndex: -1,
            lastTerminalKey: null,
            autoFollowupCount: 0,
            maxAutoFollowups: Number.isInteger(payload.maxAutoFollowups) ? payload.maxAutoFollowups : 5,
            lastReplySummary: null,
            pendingReplies: [],
            pendingAgyDeliveries: [],
            pendingCodexDeliveries: [],
            createdAt: now,
            updatedAt: now,
          };

          await store.mutate((draft) => {
            draft.tasks[conversationId] = taskRecord;
          });

          buffered = unmatchedStops.get(conversationId) || null;
          if (buffered) unmatchedStops.delete(conversationId);
        } finally {
          inFlightCreates = Math.max(0, inFlightCreates - 1);
        }

        let earlyStop = null;
        if (buffered) {
          try {
            earlyStop = await processStopEvent(buffered.event);
          } catch (err) {
            log(`Failed to reconcile buffered Stop for ${conversationId}; spooling for retry: ${err.message}`);
            try {
              const spoolDir = getStopSpoolDir(env);
              fs.mkdirSync(spoolDir, { recursive: true });
              const f = path.join(spoolDir, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
              fs.writeFileSync(f, JSON.stringify({ ...buffered.event, _spooledAt: buffered.receivedAt }) + "\n", "utf8");
            } catch {}
          }
        }

        return {
          conversationId,
          title,
          projectId: targetProjectId,
          projectName: matched?.name || null,
          requestedModel: model,
          autoNotify: payload.autoNotify !== false,
          attachmentsCount: attachments.length,
          status: earlyStop?.outcome || "running",
          earlyStop,
          ...(handoffContext ? { handoffAppendix: handoffContext.info } : {}),
        };
      }

      case "send_message": {
        const conversationId = String(payload.conversationId || "").trim();
        const prompt = String(payload.prompt || "").trim();
        if (!conversationId) throw new Error("conversationId is required");
        if (!prompt) throw new Error("prompt is required");
        const attachments = prepareAttachments(payload.attachments, { cwd: payload.cwd || process.cwd() });
        const attBlock = formatAttachmentsBlock(attachments, { target: "agy" });
        const briefText = attBlock ? `${prompt}\n\n${attBlock}` : prompt;

        return await withConversationSendLock(conversationId, async () => {
          const isAutoFollowup = Boolean(payload.isAutoFollowup);
          const model = payload.model ? String(payload.model).trim() : null;
          const now = new Date().toISOString();

          // Reserve turn, baseline, cap slot, and route BEFORE invoking agentapi.
          const reservation = await store.mutate((draft) => {
            const cur = draft.tasks[conversationId];
            if (cur) {
              const maxAuto = cur.maxAutoFollowups ?? 5;
              if (isAutoFollowup && (cur.autoFollowupCount || 0) >= maxAuto) {
                throw new Error(`Auto-followup cap reached (${cur.autoFollowupCount}/${maxAuto}) for conversation ${conversationId}. Have a human confirm or send a manual continuation.`);
              }
              const previous = structuredClone(cur);
              const resolvedTp = resolveTranscript(conversationId, cur.transcriptPath);
              const beforeInfo = resolvedTp ? readTranscript(resolvedTp) : { maxStepIndex: cur.lastNotifiedStepIndex ?? -1 };
              const baselineStep = Math.max(beforeInfo.maxStepIndex, cur.lastNotifiedStepIndex ?? -1);

              // Preserve explicit targetSessionId on any already-queued replies before updating originClaude.
              if (Array.isArray(cur.pendingReplies)) {
                for (const r of cur.pendingReplies) {
                  if (!r.targetSessionId) r.targetSessionId = cur.originClaude?.sessionId || null;
                }
              }

              cur.turnSeq = (Number.isInteger(cur.turnSeq) ? cur.turnSeq : 0) + 1;
              cur.turnStartedAt = Date.now();
              const outstandingBefore = Number.isInteger(cur.bridgeTurnsOutstanding)
                ? cur.bridgeTurnsOutstanding
                : ((cur.status === "running" || cur.status === "waiting_idle") ? 1 : 0);
              cur.bridgeTurnsOutstanding = outstandingBefore + 1;
              cur.status = "running";
              cur.terminationReason = null;
              cur.lastError = null;
              if (resolvedTp) cur.transcriptPath = resolvedTp;
              if (model) cur.requestedModel = model;
              if (typeof payload.autoNotify === "boolean") cur.autoNotify = payload.autoNotify;
              if (payload.codexThreadId && (payload.originKind === "codex" || !payload.claudeSessionId)) {
                cur.originCodex = {
                  threadId: String(payload.codexThreadId),
                  sessionId: payload.codexSessionId || cur.originCodex?.sessionId || null,
                  cwd: payload.cwd || cur.originCodex?.cwd || null,
                };
                cur.replyTarget = { kind: "codex", threadId: String(payload.codexThreadId) };
              } else if (payload.claudeSessionId) {
                cur.originClaude = {
                  sessionId: String(payload.claudeSessionId),
                  name: payload.claudeSessionName || cur.originClaude?.name || null,
                  cwd: payload.cwd || cur.originClaude?.cwd || null,
                };
                cur.replyTarget = claudeTarget(String(payload.claudeSessionId));
                if (cur.replyTarget.hostSessionId) cur.originClaude.hostSessionId = cur.replyTarget.hostSessionId;
              }
              cur.turnBaselineStepIndex = baselineStep;
              cur.autoFollowupCount = isAutoFollowup ? (cur.autoFollowupCount || 0) + 1 : 0;
              cur.updatedAt = now;
              return {
                existed: true,
                previous,
                reservedTurnSeq: cur.turnSeq,
                projectId: cur.projectId || null,
                requestedModel: cur.requestedModel,
                baselineStep,
              };
            }

            if (payload.claudeSessionId || payload.codexThreadId) {
              const isCodexOrigin = payload.originKind === "codex" || (!payload.claudeSessionId && Boolean(payload.codexThreadId));
              const resolvedTp = resolveTranscript(conversationId, null);
              const beforeInfo = resolvedTp ? readTranscript(resolvedTp) : { maxStepIndex: -1 };
              const baselineStep = beforeInfo.maxStepIndex;
              draft.tasks[conversationId] = {
                conversationId,
                title: `[Attached] ${conversationId.slice(0, 8)}`,
                projectId: null,
                projectName: null,
                cwd: payload.cwd || null,
                requestedModel: model || DEFAULT_MODEL,
                observedModel: null,
                autoNotify: payload.autoNotify !== false,
                originClaude: isCodexOrigin
                  ? null
                  : {
                      sessionId: String(payload.claudeSessionId),
                      name: payload.claudeSessionName || null,
                      cwd: payload.cwd || null,
                    },
                ...(isCodexOrigin
                  ? { originCodex: { threadId: String(payload.codexThreadId), sessionId: payload.codexSessionId || null, cwd: payload.cwd || null } }
                  : {}),
                replyTarget: isCodexOrigin
                  ? { kind: "codex", threadId: String(payload.codexThreadId) }
                  : claudeTarget(String(payload.claudeSessionId)),
                status: "running",
                bridgeTurnsOutstanding: 1,
                turnSeq: 1,
                turnStartedAt: Date.now(),
                terminationReason: null,
                lastError: null,
                transcriptPath: resolvedTp,
                turnBaselineStepIndex: baselineStep,
                lastNotifiedStepIndex: baselineStep,
                lastTerminalKey: null,
                autoFollowupCount: isAutoFollowup ? 1 : 0,
                maxAutoFollowups: 5,
                lastReplySummary: null,
                pendingReplies: [],
                pendingAgyDeliveries: [],
                pendingCodexDeliveries: [],
                createdAt: now,
                updatedAt: now,
              };
              return {
                existed: false,
                previous: null,
                reservedTurnSeq: 1,
                projectId: null,
                requestedModel: model || DEFAULT_MODEL,
                baselineStep,
              };
            }

            return {
              existed: false,
              previous: null,
              reservedTurnSeq: null,
              projectId: null,
              requestedModel: model || null,
              baselineStep: -1,
            };
          });

          const rollbackReservation = async () => {
            if (reservation.reservedTurnSeq === null) return;
            await store.mutate((draft) => {
              const cur = draft.tasks[conversationId];
              if (!cur || cur.turnSeq !== reservation.reservedTurnSeq || cur.status !== "running") return;
              if (reservation.existed && reservation.previous) {
                const prev = reservation.previous;
                // Restore only turn-reservation fields; preserve any pendingReplies enqueued while send was in flight.
                cur.turnSeq = prev.turnSeq;
                cur.turnStartedAt = prev.turnStartedAt;
                cur.status = prev.status;
                // The failed send started no turn: drop only its own count (a Stop may have settled others meanwhile).
                if (Number.isInteger(cur.bridgeTurnsOutstanding)) cur.bridgeTurnsOutstanding = Math.max(0, cur.bridgeTurnsOutstanding - 1);
                cur.terminationReason = prev.terminationReason;
                cur.lastError = prev.lastError;
                cur.requestedModel = prev.requestedModel;
                cur.autoNotify = prev.autoNotify;
                cur.originClaude = prev.originClaude;
                cur.replyTarget = prev.replyTarget;
                cur.turnBaselineStepIndex = prev.turnBaselineStepIndex;
                cur.autoFollowupCount = prev.autoFollowupCount;
                cur.updatedAt = new Date().toISOString();
              } else {
                delete draft.tasks[conversationId];
              }
            });
          };

          const args = ["send-message", "--as-user"];
          if (model) args.push(`--model=${model}`);
          args.push("--", conversationId, briefText);

          let run;
          agySendsInFlight.set(conversationId, (agySendsInFlight.get(conversationId) || 0) + 1);
          try {
            run = await runAgentApi(args, { projectId: reservation.projectId });
          } catch (err) {
            await rollbackReservation();
            throw err;
          } finally {
            const left = (agySendsInFlight.get(conversationId) || 1) - 1;
            if (left > 0) agySendsInFlight.set(conversationId, left);
            else agySendsInFlight.delete(conversationId);
            agyLastSendAt.set(conversationId, nowFn());
          }

          if (run.timedOut) {
            throw new Error(`agentapi send-message timed out for ${conversationId}`);
          }
          if (run.code !== 0) {
            await rollbackReservation();
            throw new Error(`agentapi send-message failed (exit ${run.code}): ${run.stderr || run.stdout || "unknown error"}`);
          }

          const latest = store.getTask(conversationId);
          return {
            conversationId,
            status: latest?.status || "running",
            requestedModel: reservation.requestedModel,
            autoNotify: latest?.autoNotify !== false,
            turnBaselineStepIndex: reservation.baselineStep,
          };
        });
      }

      case "task_status": {
        const conversationId = String(payload.conversationId || "").trim();
        if (!conversationId) throw new Error("conversationId is required");
        const task = store.getTask(conversationId);
        if (!task) return { found: false, conversationId };

        const resolvedTp = resolveTranscript(conversationId, task.transcriptPath);
        const info = resolvedTp ? readTranscript(resolvedTp, { minStepIndex: task.turnBaselineStepIndex ?? -1 }) : null;
        let liveRunState = null;
        let liveArchived = null;
        try {
          const live = await callLs("GetConversation", { conversationId }, { timeoutMs: 4000 });
          const conv = live?.conversation || live;
          liveRunState = conv?.state?.runState || conv?.runState || null;
          liveArchived = Boolean(conv?.annotations?.archived);
        } catch {}
        return {
          found: true,
          conversationId: task.conversationId,
          title: task.title,
          projectId: task.projectId,
          projectName: task.projectName,
          status: task.status,
          liveRunState,
          liveArchived,
          autoNotify: task.autoNotify !== false,
          terminationReason: task.terminationReason,
          lastError: task.lastError,
          requestedModel: task.requestedModel,
          observedModel: info?.latestReply?.model || info?.lastModel || task.observedModel,
          originClaude: task.originClaude,
          autoFollowupCount: task.autoFollowupCount,
          maxAutoFollowups: task.maxAutoFollowups,
          pendingRepliesCount: Array.isArray(task.pendingReplies) ? task.pendingReplies.length : 0,
          transcriptPath: resolvedTp,
          latestReply: info?.latestReply ? {
            stepIndex: info.latestReply.stepIndex,
            model: info.latestReply.model,
            content: truncate(info.latestReply.content, 4000),
          } : null,
          updatedAt: task.updatedAt,
        };
      }

      case "list_tasks": {
        const tasks = store.listTasks({
          claudeSessionId: payload.claudeSessionId || null,
          limit: Number(payload.limit) || 20,
        });
        return {
          tasks: tasks.map((t) => ({
            conversationId: t.conversationId,
            title: t.title,
            projectName: t.projectName,
            status: t.status,
            archived: Boolean(t.archived),
            autoNotify: t.autoNotify !== false,
            requestedModel: t.requestedModel,
            observedModel: t.observedModel,
            originClaudeSessionId: t.originClaude?.sessionId || null,
            pendingRepliesCount: Array.isArray(t.pendingReplies) ? t.pendingReplies.length : 0,
            updatedAt: t.updatedAt,
          })),
        };
      }

      case "list_conversations": {
        const projects = listProjects();
        const projectMap = new Map(projects.map((p) => [p.id, p.name]));
        const explicitProject = Boolean(payload.projectId || payload.projectName);
        let filterProjectId = null;
        if (explicitProject) {
          const matched = matchAntigravityProject({
            projectId: payload.projectId,
            projectName: payload.projectName,
          }, projects);
          if (!matched) {
            throw new Error(`No unique Antigravity project matched "${payload.projectId || payload.projectName}". Available projects: ${projects.map((p) => p.name).join(", ") || "(none)"}`);
          }
          filterProjectId = matched.id;
        }
        const includeArchived = Boolean(payload.includeArchived);
        const limit = Math.max(1, Math.min(Number(payload.limit) || 30, 100));
        const res = await callLs("ListConversations", {
          ...(filterProjectId ? { projectId: filterProjectId } : {}),
          includeArchived,
        });
        const rawList = Array.isArray(res?.conversations) ? res.conversations : [];
        const trackedSnap = store.getSnapshot().tasks || {};
        const items = [];
        for (const c of rawList) {
          const id = String(c?.id || c?.conversationId || "").trim();
          if (!id) continue;
          const archived = Boolean(c?.annotations?.archived);
          if (!includeArchived && archived) continue;
          const pid = c?.metadata?.projectId || c?.projectId || null;
          if (filterProjectId && pid && pid !== filterProjectId) continue;
          const tracked = trackedSnap[id] || null;
          items.push({
            conversationId: id,
            title: c?.annotations?.title || c?.title || tracked?.title || "(untitled)",
            projectId: pid,
            projectName: (pid && projectMap.get(pid)) || tracked?.projectName || null,
            archived,
            runState: c?.state?.runState || c?.runState || null,
            updatedAt: c?.metadata?.updateTime || c?.metadata?.createTime || tracked?.updatedAt || null,
            trackedByBridge: Boolean(tracked),
            originClaudeSessionId: tracked?.originClaude?.sessionId || null,
          });
        }
        items.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
        return { conversations: items.slice(0, limit), total: items.length };
      }

      case "archive_task": {
        const archived = payload.archived !== false;
        const ids = Array.isArray(payload.conversationIds)
          ? [...new Set(payload.conversationIds.map((x) => String(x || "").trim()).filter(Boolean))]
          : (payload.conversationId ? [String(payload.conversationId).trim()] : []);
        if (ids.length === 0) throw new Error("conversationId or conversationIds is required");

        const results = [];
        let succeededCount = 0;
        for (const cid of ids) {
          const item = await withConversationSendLock(`hygiene:${cid}`, async () => {
            try {
              await callLs("UpdateConversation", {
                conversationId: cid,
                annotations: { archived },
              });
              await store.mutate((draft) => {
                const t = draft.tasks[cid];
                if (!t) return;
                t.archived = archived;
                if (archived) t.status = "archived";
                else if (t.status === "archived") t.status = "completed";
                t.updatedAt = new Date().toISOString();
              });
              return { conversationId: cid, archived, ok: true };
            } catch (err) {
              return { conversationId: cid, archived, ok: false, error: err?.message || String(err) };
            }
          });
          if (item.ok) succeededCount += 1;
          results.push(item);
        }
        if (!Array.isArray(payload.conversationIds)) {
          if (!results[0].ok) throw new Error(results[0].error);
          return { conversationId: ids[0], archived };
        }
        return {
          archived,
          succeededCount,
          failedCount: results.length - succeededCount,
          results,
        };
      }

      case "delete_task": {
        const ids = Array.isArray(payload.conversationIds)
          ? [...new Set(payload.conversationIds.map((x) => String(x || "").trim()).filter(Boolean))]
          : (payload.conversationId ? [String(payload.conversationId).trim()] : []);
        if (ids.length === 0) throw new Error("conversationId or conversationIds is required");

        const results = [];
        let deletedCount = 0;
        for (const cid of ids) {
          const item = await withConversationSendLock(`hygiene:${cid}`, async () => {
            try {
              await callLs("DeleteConversation", { conversationId: cid });
              const removedFromLedger = await store.mutate((draft) => {
                if (!draft.tasks[cid]) return false;
                delete draft.tasks[cid];
                return true;
              });
              return { conversationId: cid, deleted: true, ok: true, removedFromLedger };
            } catch (err) {
              return { conversationId: cid, deleted: false, ok: false, error: err?.message || String(err), removedFromLedger: false };
            }
          });
          if (item.ok) deletedCount += 1;
          results.push(item);
        }
        if (!Array.isArray(payload.conversationIds)) {
          if (!results[0].ok) throw new Error(results[0].error);
          return { conversationId: ids[0], deleted: true, removedFromLedger: results[0].removedFromLedger };
        }
        return {
          deletedCount,
          failedCount: results.length - deletedCount,
          results,
        };
      }

      case "read_agy_transcript": {
        const conversationId = String(payload.conversationId || "").trim();
        if (!conversationId) throw new Error("conversationId is required");
        const task = store.getTask(conversationId);
        const tp = resolveTranscript(conversationId, task?.transcriptPath || null);
        if (!tp) return { found: false, conversationId, turns: [] };
        const parsed = readAgyTranscriptTurns(tp, {
          tailTurns: payload.tailTurns,
          maxCharsPerTurn: payload.maxCharsPerTurn,
          fromStep: payload.fromStep,
          toStep: payload.toStep,
          roles: Array.isArray(payload.roles) ? payload.roles : null,
          maxTurns: payload.maxTurns,
          maxTotalChars: payload.maxTotalChars,
        });
        const { exists: _exists, totalTurns: _total, turns: _turns, ...paging } = parsed;
        return {
          found: parsed.exists,
          conversationId,
          title: task?.title || null,
          transcriptPath: tp,
          totalTurns: parsed.totalTurns,
          turns: parsed.turns,
          ...paging,
        };
      }

      case "export_agy_skeleton": {
        const conversationId = String(payload.conversationId || "").trim();
        if (!conversationId) throw new Error("conversationId is required");
        const task = store.getTask(conversationId);
        const tp = resolveTranscript(conversationId, task?.transcriptPath || null);
        if (!tp) return { found: false, conversationId };
        const outputPath = resolveSkeletonOutputPath("agy", conversationId, payload.outputPath, { env, rawPath: tp });
        const sk = exportAgySkeleton(tp, { conversationId, title: task?.title || null, outputPath, env });
        return {
          found: true,
          conversationId,
          title: task?.title || null,
          skeletonPath: sk.path,
          chars: sk.chars,
          contentChars: sk.contentChars,
          userChars: sk.userChars,
          assistantChars: sk.assistantChars,
          userCount: sk.userCount,
          nonUserCount: sk.nonUserCount,
          assistantCount: sk.assistantCount,
          omitted: sk.omitted,
          rawTranscriptPath: sk.rawTranscriptPath,
          rawBytes: sk.rawBytes,
          recordCount: sk.recordCount,
          stepRange: [sk.firstRef, sk.lastRef],
          timeRangeBeijing: [sk.startedAtBeijing, sk.endedAtBeijing],
        };
      }

      case "search_agy_transcript": {
        const conversationId = String(payload.conversationId || "").trim();
        if (!conversationId) throw new Error("conversationId is required");
        const task = store.getTask(conversationId);
        const tp = resolveTranscript(conversationId, task?.transcriptPath || null);
        if (!tp) return { found: false, conversationId, hits: [] };
        const res = searchAgyTranscript(tp, {
          query: payload.query,
          contextChars: payload.contextChars,
          types: payload.types,
          maxHits: payload.maxHits,
          caseSensitive: Boolean(payload.caseSensitive),
        });
        return { conversationId, title: task?.title || null, ...res };
      }

      case "read_claude_session": {
        const claudeSessionId = String(payload.claudeSessionId || "").trim();
        if (!claudeSessionId) throw new Error("claudeSessionId is required");
        const task = store.getClaudeTask(claudeSessionId);
        const live = findClaudeSession(claudeSessionId);
        const tp = task?.lastTranscriptPath
          || findClaudeTranscriptPath(claudeSessionId, { cwd: payload.cwd || live?.cwd || task?.cwd || null, env });
        if (!tp) return { found: false, claudeSessionId, turns: [] };
        const parsed = readClaudeTranscriptTurns(tp, {
          tailTurns: payload.tailTurns,
          maxCharsPerTurn: payload.maxCharsPerTurn,
        });
        return {
          found: parsed.exists,
          claudeSessionId,
          title: live?.name || task?.title || null,
          cwd: live?.cwd || task?.cwd || null,
          transcriptPath: tp,
          ...(task?.lastModelCheck ? { modelCheck: publicModelCheck(task.lastModelCheck) } : {}),
          totalTurns: parsed.totalTurns,
          turns: parsed.turns,
        };
      }

      case "stop_event":
        return await processStopEvent(payload);

      case "reply_from_agy": {
        const conversationId = String(payload.conversationId || "").trim();
        const message = stopMessage(String(payload.message || ""));
        if (!conversationId) throw new Error("conversationId is required");
        if (!message) throw new Error("message is required");

        const enqueued = await store.mutate((draft) => {
          const t = draft.tasks[conversationId];
          if (!t) throw new Error(`Conversation ${conversationId} is not tracked by agent-baton.`);

          const replyId = crypto.randomUUID();
          const kind = payload.kind === "question" ? "中途提问/需决策" : "阶段同步";
          const formatted = [
            `[Antigravity ${kind}]`,
            `- 标题: ${t.title}`,
            `- 会话ID: ${conversationId}`,
            `- 回报ID: ${replyId}`,
            "",
            replyBody(message, { env, replyId, canDeliver: Boolean(t.replyTarget?.sessionId || t.replyTarget?.conversationId || t.replyTarget?.threadId || t.originClaude?.sessionId) }),
          ].join("\n");
          const nowIso = new Date().toISOString();

          if (t.replyTarget?.kind === "agy" && t.replyTarget.conversationId) {
            const deliveryItem = {
              replyId,
              targetAgyConversationId: t.replyTarget.conversationId,
              messageText: formatted,
              createdAt: nowIso,
            };
            if (!Array.isArray(t.pendingAgyDeliveries)) t.pendingAgyDeliveries = [];
            t.pendingAgyDeliveries.push(deliveryItem);
            t.updatedAt = nowIso;
            return { toAgy: true, deliveryItem, title: t.title };
          }

          if (t.replyTarget?.kind === "codex" && t.replyTarget.threadId) {
            const deliveryItem = {
              replyId,
              kind: "mid_task",
              targetThreadId: t.replyTarget.threadId,
              createdAt: nowIso,
              text: formatted,
              summary: message.slice(0, 300),
            };
            if (!Array.isArray(t.pendingCodexDeliveries)) t.pendingCodexDeliveries = [];
            t.pendingCodexDeliveries.push(deliveryItem);
            enqueueCodexDeliveryInDraft(draft, {
              replyId,
              targetThreadId: t.replyTarget.threadId,
              messageText: formatted,
              sourceKind: "agy",
              sourceId: conversationId,
              title: t.title,
              nowIso,
            });
            t.updatedAt = nowIso;
            return { toCodex: true, deliveryItem, title: t.title };
          }

          const targetSessionId = (t.replyTarget?.kind === "claude" && t.replyTarget.sessionId)
            || t.originClaude?.sessionId
            || null;
          const replyObj = {
            replyId,
            kind: "mid_task",
            targetSessionId,
            createdAt: nowIso,
            text: formatted,
            summary: message.slice(0, 300),
          };
          if (!Array.isArray(t.pendingReplies)) t.pendingReplies = [];
          t.pendingReplies.push(replyObj);
          t.updatedAt = nowIso;
          inFlightDeliveries.add(replyId);
          return { toAgy: false, replyObj, targetSessionId, projectName: t.projectName || "bridge", title: t.title };
        });

        if (payload.kind === "question") {
          fireSentinelAsync({
            event: "question",
            title: `Antigravity 等待决策：${enqueued.title}`,
            body: message.slice(0, 300),
            idempotencyKey: `bridge-q-${(enqueued.replyObj?.replyId || enqueued.deliveryItem?.replyId || "").slice(0, 12)}`,
          });
        }

        if (enqueued.toAgy) {
          const delivery = await deliverForwardReplyToAgy(conversationId, enqueued.deliveryItem);
          return {
            conversationId,
            replyId: enqueued.deliveryItem.replyId,
            targetAgyConversationId: enqueued.deliveryItem.targetAgyConversationId,
            delivered: delivery.delivered,
            queued: !delivery.delivered,
            deliveryReason: delivery.deliveryError || null,
          };
        }

        if (enqueued.toCodex) {
          const relayWoken = wakeCodexRelayWaiter();
          return {
            conversationId,
            replyId: enqueued.deliveryItem.replyId,
            targetCodexThreadId: enqueued.deliveryItem.targetThreadId,
            delivered: false,
            queued: true,
            relayWoken,
          };
        }

        const delivery = await deliverAndAck(
          conversationId,
          enqueued.replyObj,
          enqueued.targetSessionId,
          `Antigravity(${enqueued.projectName})`,
        );

        return {
          conversationId,
          replyId: enqueued.replyObj.replyId,
          delivered: delivery.delivered,
          queued: !delivery.delivered,
          deliveryReason: delivery.reason || null,
        };
      }

      case "peek_pending": {
        const sessionId = String(payload.sessionId || "").trim();
        if (!sessionId) return { replies: [], remaining: 0 };
        const peekHostId = String(payload.hostSessionId || "").trim() || lookupHostSessionId(sessionId);
        if (peekHostId) await adoptPredecessorsFor(sessionId, peekHostId).catch(() => 0);
        const limit = Math.max(1, Math.min(Number(payload.limit) || 10, 50));
        const maxBytes = Math.max(4096, Math.min(Number(payload.maxBytes) || 512 * 1024, 2 * 1024 * 1024));
        const snap = store.getSnapshot();
        const all = [];
        for (const t of Object.values(snap.tasks || {})) {
          if (!Array.isArray(t.pendingReplies)) continue;
          for (const r of t.pendingReplies) {
            if (replyTargetSession(r, t) !== sessionId) continue;
            if (inFlightDeliveries.has(r.replyId) || heldFromPeek(r.replyId, sessionId)) continue;
            all.push({ conversationId: t.conversationId, title: t.title, ...r });
          }
        }
        for (const ct of Object.values(snap.claudeTasks || {})) {
          if (!Array.isArray(ct.pendingClaudeDeliveries)) continue;
          for (const r of ct.pendingClaudeDeliveries) {
            if (r.targetSessionId !== sessionId) continue;
            if (inFlightDeliveries.has(r.replyId) || heldFromPeek(r.replyId, sessionId)) continue;
            all.push({ claudeSessionId: ct.claudeSessionId, title: ct.title, ...r });
          }
        }
        for (const c of Object.values(snap.councils || {})) {
          const r = c?.pendingClaudeDelivery;
          if (!r || r.targetSessionId !== sessionId) continue;
          if (inFlightDeliveries.has(r.replyId) || heldFromPeek(r.replyId, sessionId)) continue;
          all.push({ councilId: c.councilId, title: r.title, ...r });
        }
        for (const xt of Object.values(snap.codexTasks || {})) {
          if (!Array.isArray(xt.pendingReplies)) continue;
          for (const r of xt.pendingReplies) {
            if (r.targetSessionId !== sessionId) continue;
            if (inFlightDeliveries.has(r.replyId) || heldFromPeek(r.replyId, sessionId)) continue;
            all.push({ codexThreadId: xt.codexThreadId || xt.taskId, title: xt.title, ...r });
          }
        }
        all.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

        const batch = [];
        let bytes = 0;
        for (const item of all) {
          if (batch.length >= limit) break;
          const sz = Buffer.byteLength(JSON.stringify(item), "utf8");
          if (batch.length > 0 && bytes + sz > maxBytes) break;
          batch.push(item);
          bytes += sz;
        }
        leaseReplies(batch.map((x) => x.replyId), sessionId, "peek");
        return { replies: batch, remaining: all.length - batch.length };
      }

      case "ack_pending": {
        const sessionId = String(payload.sessionId || "").trim();
        const ids = new Set(Array.isArray(payload.replyIds) ? payload.replyIds.filter((x) => typeof x === "string" && x) : []);
        if (!sessionId || ids.size === 0) return { acked: 0 };
        const acked = await store.mutate((draft) => {
          let count = 0;
          const nowIso = new Date().toISOString();
          for (const t of Object.values(draft.tasks || {})) {
            if (!Array.isArray(t.pendingReplies) || t.pendingReplies.length === 0) continue;
            const before = t.pendingReplies.length;
            t.pendingReplies = t.pendingReplies.filter((r) => !(ids.has(r.replyId) && replyTargetSession(r, t) === sessionId));
            const removed = before - t.pendingReplies.length;
            if (removed > 0) {
              count += removed;
              t.updatedAt = nowIso;
            }
          }
          for (const ct of Object.values(draft.claudeTasks || {})) {
            if (!Array.isArray(ct.pendingClaudeDeliveries) || ct.pendingClaudeDeliveries.length === 0) continue;
            const before = ct.pendingClaudeDeliveries.length;
            ct.pendingClaudeDeliveries = ct.pendingClaudeDeliveries.filter((r) => !(ids.has(r.replyId) && r.targetSessionId === sessionId));
            const removed = before - ct.pendingClaudeDeliveries.length;
            if (removed > 0) {
              count += removed;
              ct.updatedAt = nowIso;
            }
          }
          for (const c of Object.values(draft.councils || {})) {
            if (c?.pendingClaudeDelivery && ids.has(c.pendingClaudeDelivery.replyId) && c.pendingClaudeDelivery.targetSessionId === sessionId) {
              c.pendingClaudeDelivery = null;
              c.deliveredAt = nowIso;
              c.updatedAt = nowIso;
              count += 1;
            }
          }
          for (const xt of Object.values(draft.codexTasks || {})) {
            if (!Array.isArray(xt.pendingReplies) || xt.pendingReplies.length === 0) continue;
            const before = xt.pendingReplies.length;
            xt.pendingReplies = xt.pendingReplies.filter((r) => !(ids.has(r.replyId) && r.targetSessionId === sessionId));
            const removed = before - xt.pendingReplies.length;
            if (removed > 0) {
              count += removed;
              xt.updatedAt = nowIso;
            }
          }
          return count;
        });
        releaseLeases(ids, sessionId);
        return { acked };
      }

      case "pending_overview": {
        const nowMs = nowFn();
        const claude = collectClaudePending(store.getSnapshot()).map((item) => {
          const target = resolveClaudeTarget(item.targetSessionId, item.targetHostSessionId);
          const created = toMs(item.reply?.createdAt);
          return {
            replyId: item.reply?.replyId,
            kind: item.kind,
            title: item.title || null,
            createdAt: item.reply?.createdAt || null,
            ageMinutes: created ? Math.round((nowMs - created) / 60_000) : null,
            targetSessionId: item.targetSessionId,
            currentTargetSessionId: target.sessionId,
            targetHostSessionId: target.hostSessionId || null,
            targetLive: Boolean(target.live),
            targetArchived: target.archived === true,
            undeliverableAt: item.reply?.undeliverableAt || null,
            preview: String(item.reply?.text || "").split("\n").slice(0, 3).join(" | ").slice(0, 200),
          };
        });
        const snap = store.getSnapshot();
        const agy = [];
        for (const [k, t] of [...Object.entries(snap.claudeTasks || {}), ...Object.entries(snap.tasks || {}), ...Object.entries(snap.codexTasks || {})]) {
          for (const d of Array.isArray(t?.pendingAgyDeliveries) ? t.pendingAgyDeliveries : []) {
            agy.push({ replyId: d.replyId, source: k, title: t.title || null, targetAgyConversationId: d.targetAgyConversationId || d.originAgyConversationId || null, createdAt: d.createdAt || null });
          }
        }
        return { claude, agy, antigravityOnline: isAntigravityOnline(), stuck: summarizeStuckReplies(nowMs) };
      }

      case "claim_pending": {
        // Hand queued Claude replies to the calling session (e.g. the original tab is archived or never comes back).
        // They are re-addressed to the caller and only removed when the caller acks them (ack_pending), so a failed or
        // oversized response never loses them; the hold keeps the maintenance tick from sending them meanwhile.
        const sessionId = String(payload.sessionId || "").trim();
        if (!sessionId) throw new Error("sessionId is required");
        const claimHost = lookupHostSessionId(sessionId);
        const limit = Math.max(1, Math.min(Number(payload.limit) || 10, 50));
        const maxBytes = Math.max(4096, Math.min(Number(payload.maxBytes) || 512 * 1024, 2 * 1024 * 1024));
        const wanted = Array.isArray(payload.replyIds) ? new Set(payload.replyIds.map((x) => String(x || "").trim()).filter(Boolean)) : null;
        const candidates = [];
        for (const item of collectClaudePending(store.getSnapshot())) {
          const id = item.reply?.replyId;
          if (!id || inFlightDeliveries.has(id) || isLeased(id)) continue;
          if (wanted) {
            if (!wanted.has(id)) continue;
          } else if (resolveClaudeTarget(item.targetSessionId, item.targetHostSessionId).live) {
            continue;
          }
          candidates.push(item);
        }
        const batch = [];
        let bytes = 0;
        for (const item of candidates) {
          if (batch.length >= limit) break;
          const size = Buffer.byteLength(String(item.reply.text || ""), "utf8") + 512;
          if (batch.length > 0 && bytes + size > maxBytes) break;
          batch.push(item);
          bytes += size;
        }
        if (batch.length === 0) return { claimed: [], count: 0, remaining: 0 };
        const ids = batch.map((x) => x.reply.replyId);
        const fromById = new Map(batch.map((x) => [x.reply.replyId, x.targetSessionId || null]));
        leaseReplies(ids, sessionId, "claim");
        await store.mutate((draft) => {
          for (const id of ids) {
            const hit = findPendingReplyInDraft(draft, id);
            if (!hit) continue;
            hit.claimedFrom = fromById.get(id) ?? null;
            hit.targetSessionId = sessionId;
            if (claimHost) hit.targetHostSessionId = claimHost;
            else delete hit.targetHostSessionId;
          }
        });
        return {
          count: batch.length,
          remaining: candidates.length - batch.length,
          ackRequired: true,
          claimed: batch.map((x) => ({
            replyId: x.reply.replyId,
            title: x.title || null,
            createdAt: x.reply.createdAt || null,
            originalTargetSessionId: x.targetSessionId || null,
            text: x.reply.text,
          })),
        };
      }

      case "relay_config": {
        const op = String(payload.action || "get").trim().toLowerCase();
        const cfg = readBridgeConfig();
        if (op === "set") {
          const sid = String(payload.sessionId || "").trim();
          if (!sid) throw new Error("sessionId is required to set the relay tab");
          const live = safeListClaude().find((x) => x.sessionId === sid);
          if (!live || !isDesktopClaudeSession(live)) throw new Error(`Session ${sid} is not a live Claude Desktop tab.`);
          const next = { ...cfg, claudeRelay: { sessionId: sid, hostSessionId: live.hostSessionId || null, title: live.name || null, setAt: new Date().toISOString() } };
          await writeBridgeConfig(next);
          return { ok: true, relayTab: next.claudeRelay };
        }
        if (op === "clear") {
          const { claudeRelay: _old, ...rest } = cfg;
          await writeBridgeConfig(rest);
          return { ok: true, relayTab: null };
        }
        const st = configuredRelaySession(safeListClaude());
        return { ok: true, relayTab: cfg.claudeRelay || null, live: Boolean(st.session) };
      }

      case "maintenance_tick": {
        return await runMaintenanceTick();
      }

      case "claude_list_sessions": {
        const live = listClaudeSessions();
        const liveDesktopCount = live.filter(isDesktopClaudeSession).length;
        const claudeDesktopRunning = liveDesktopCount > 0 || Boolean(checkClaudeDesktopRunning());
        const claudeDesktopHibernated = claudeDesktopRunning && liveDesktopCount === 0;
        const tracked = store.listClaudeTasks({
          agyConversationId: payload.conversationId || null,
          limit: 30,
        });
        return {
          claudeDesktopRunning,
          claudeDesktopHibernated,
          ...(claudeDesktopHibernated
            ? { hibernatedHint: "Claude Desktop is running, but all Code tab workers are currently hibernated (0 live claude.exe sessions). Click any healthy Claude Desktop tab once to wake it for desktop_relay, or launch in a trusted workspace with mode='background'." }
            : {}),
          sessions: live.map((s) => ({
            sessionId: s.sessionId,
            hostSessionId: s.hostSessionId || null,
            pid: s.pid,
            name: s.name,
            cwd: s.cwd,
            status: s.status,
            entrypoint: s.entrypoint,
            isDesktop: isDesktopClaudeSession(s),
            reachable: Boolean(s.messagingSocketPath),
          })),
          trackedTasks: tracked.map((t) => ({
            claudeSessionId: t.claudeSessionId,
            title: t.title,
            mode: t.mode,
            status: t.status,
            autoNotify: t.autoNotify !== false,
            awaitingReply: Boolean(t.awaitingReply),
            originAgyConversationId: t.originAgyConversationId,
            updatedAt: t.updatedAt,
          })),
        };
      }

      case "claude_send_message": {
        const originAgyId = String(payload.conversationId || "").trim();
        const originCodexThreadId = String(payload.codexThreadId || "").trim();
        const isCodexOrigin = payload.originKind === "codex" || (!originAgyId && Boolean(originCodexThreadId));
        const claudeSessionId = String(payload.claudeSessionId || "").trim();
        const prompt = String(payload.prompt || "").trim();
        if (!isCodexOrigin && !originAgyId) throw new Error("conversationId (or codexThreadId) is required");
        if (isCodexOrigin && !originCodexThreadId) throw new Error("codexThreadId is required when originKind is 'codex'");
        if (!claudeSessionId) throw new Error("claudeSessionId is required");
        if (!prompt) throw new Error("prompt is required");

        return await withConversationSendLock(`claude:${claudeSessionId}`, async () => {
          const isAutoFollowup = Boolean(payload.isAutoFollowup);
          const waitForReply = payload.waitForReply !== false;
          const live = findClaudeSession(claudeSessionId);
          if (!live || !live.messagingSocketPath) {
            const moved = resolveClaudeTarget(claudeSessionId, null);
            if (moved.changed && moved.sessionId && moved.sessionId !== claudeSessionId) {
              throw new Error(`Claude session ${claudeSessionId} now continues as ${moved.sessionId} (desktop tab ${moved.hostSessionId || "?"}${moved.live ? ", online" : ", currently offline"}). Retry with claudeSessionId="${moved.sessionId}".`);
            }
            throw new Error(`Claude session ${claudeSessionId} is offline or has no active messaging pipe.`);
          }
          // Validate attachments BEFORE reserving awaitingReply so invalid paths never wedge the session!
          const attachments = prepareAttachments(payload.attachments, { cwd: live.cwd || process.cwd() });
          const attBlock = formatAttachmentsBlock(attachments, { target: "claude" });
          const originHeader = isCodexOrigin
            ? `[来自 Codex 线程 ${originCodexThreadId} 的消息]`
            : `[来自 Antigravity 会话 ${originAgyId} 的消息]`;
          const briefText = attBlock ? `${prompt}\n\n${attBlock}` : prompt;
          // Only a turn whose reply comes back can be checked.
          const modelCheckOn = waitForReply && resolveModelCheck(payload.modelCheck, env);
          const formatted = [
            originHeader,
            modelCheckOn ? appendModelCheckInstruction(briefText).text : briefText,
          ].join("\n\n");
          const targetReply = isCodexOrigin
            ? { kind: "codex", threadId: originCodexThreadId }
            : { kind: "agy", conversationId: originAgyId };

          const now = new Date().toISOString();
          const reservation = await store.mutate((draft) => {
            const cur = draft.claudeTasks[claudeSessionId];
            if (cur) {
              if (cur.awaitingReply) {
                throw new Error(`Claude session ${claudeSessionId} is busy awaiting a reply. Wait for it to finish before sending another turn.`);
              }
              const maxAuto = cur.maxAutoFollowups ?? 5;
              if (isAutoFollowup && (cur.autoFollowupCount || 0) >= maxAuto) {
                throw new Error(`Auto-followup cap reached (${cur.autoFollowupCount}/${maxAuto}) for Claude session ${claudeSessionId}.`);
              }
              const previous = structuredClone(cur);
              if (!isCodexOrigin) cur.originAgyConversationId = originAgyId;
              else cur.originCodexThreadId = originCodexThreadId;
              cur.replyTarget = structuredClone(targetReply);
              cur.turnSeq = (Number.isInteger(cur.turnSeq) ? cur.turnSeq : 0) + 1;
              cur.turnStartedAt = Date.now();
              cur.transcriptBaselineLines = cur.lastTranscriptPath ? countFileLines(cur.lastTranscriptPath) : (cur.transcriptBaselineLines || 0);
              cur.status = "running";
              cur.autoNotify = waitForReply;
              cur.awaitingReply = waitForReply;
              cur.modelCheck = modelCheckOn;
              delete cur.lastModelCheck;
              cur.lastError = null;
              cur.lastDeliveryError = null;
              if (live.name) cur.title = live.name;
              if (live.cwd) cur.cwd = live.cwd;
              cur.autoFollowupCount = isAutoFollowup ? (cur.autoFollowupCount || 0) + 1 : 0;
              cur.updatedAt = now;
              return { existed: true, previous, reservedTurnSeq: cur.turnSeq };
            }

            draft.claudeTasks[claudeSessionId] = {
              claudeSessionId,
              title: live.name || `[Claude] ${claudeSessionId.slice(0, 8)}`,
              cwd: live.cwd || null,
              mode: isDesktopClaudeSession(live) ? "desktop_existing" : "background",
              originAgyConversationId: isCodexOrigin ? null : originAgyId,
              ...(isCodexOrigin ? { originCodexThreadId } : {}),
              replyTarget: structuredClone(targetReply),
              status: "running",
              autoNotify: waitForReply,
              awaitingReply: waitForReply,
              modelCheck: modelCheckOn,
              turnSeq: 1,
              turnStartedAt: Date.now(),
              transcriptBaselineLines: 0,
              lastTranscriptPath: null,
              autoFollowupCount: isAutoFollowup ? 1 : 0,
              maxAutoFollowups: Number.isInteger(payload.maxAutoFollowups) ? payload.maxAutoFollowups : 5,
              lastError: null,
              lastDeliveryError: null,
              lastReplySummary: null,
              pendingAgyDeliveries: [],
              pendingCodexDeliveries: [],
              createdAt: now,
              updatedAt: now,
            };
            return { existed: false, previous: null, reservedTurnSeq: 1 };
          });

          const rollback = async () => {
            await store.mutate((draft) => {
              const cur = draft.claudeTasks[claudeSessionId];
              if (!cur || cur.turnSeq !== reservation.reservedTurnSeq || cur.status !== "running") return;
              if (reservation.existed && reservation.previous) {
                const prev = reservation.previous;
                cur.originAgyConversationId = prev.originAgyConversationId;
                cur.originCodexThreadId = prev.originCodexThreadId;
                cur.replyTarget = prev.replyTarget;
                cur.turnSeq = prev.turnSeq;
                cur.turnStartedAt = prev.turnStartedAt;
                cur.status = prev.status;
                cur.awaitingReply = prev.awaitingReply;
                cur.modelCheck = prev.modelCheck;
                // A result a Stop stored while the send was in flight is newer than the one the send cleared.
                if (prev.lastModelCheck && !cur.lastModelCheck) cur.lastModelCheck = prev.lastModelCheck;
                cur.autoFollowupCount = prev.autoFollowupCount;
                cur.updatedAt = new Date().toISOString();
              } else {
                delete draft.claudeTasks[claudeSessionId];
              }
            });
          };

          const delivery = await deliverToClaude(claudeSessionId, formatted, {
            fromName: isCodexOrigin ? `Codex(${originCodexThreadId.slice(0, 8)})` : `Antigravity(${originAgyId.slice(0, 8)})`,
            fromId: isCodexOrigin ? `codex:${originCodexThreadId}` : `antigravity:${originAgyId}`,
          });
          if (!delivery.delivered) {
            await rollback();
            throw new Error(`Failed to deliver message to Claude session ${claudeSessionId}: ${delivery.reason || delivery.error || "offline"}`);
          }

          return {
            claudeSessionId,
            sessionName: live.name,
            originAgyConversationId: isCodexOrigin ? null : originAgyId,
            ...(isCodexOrigin ? { originCodexThreadId } : {}),
            awaitingReply: waitForReply,
            modelCheck: modelCheckOn,
            delivered: true,
            msgId: delivery.msgId,
            status: "running",
          };
        });
      }

      case "claude_new_task": {
        const originAgyId = String(payload.conversationId || "").trim();
        const originCodexThreadId = String(payload.codexThreadId || "").trim();
        const isCodexOrigin = payload.originKind === "codex" || (!originAgyId && Boolean(originCodexThreadId));
        const prompt = String(payload.prompt || "").trim();
        if (!isCodexOrigin && !originAgyId) throw new Error("conversationId (or codexThreadId) is required");
        if (isCodexOrigin && !originCodexThreadId) throw new Error("codexThreadId is required when originKind is 'codex'");
        if (!prompt) throw new Error("prompt is required");

        const cwd = String(payload.cwd || process.cwd()).trim();
        const attachments = prepareAttachments(payload.attachments, { cwd });
        const attBlock = formatAttachmentsBlock(attachments, { target: "claude" });
        // Main-controller handoff into Claude (explicit flag, auto_notify=false, or handoff wording such as
        // "主控接管" in the title/brief): attach the outgoing controller's raw log, a full-conversation skeleton,
        // and the handoff checklist. Council members are never treated as handoffs.
        const handoffIntent = detectHandoffIntent({
          explicit: typeof payload.handoff === "boolean" ? payload.handoff : undefined,
          autoNotify: payload.autoNotify !== false,
          title: payload.title,
          prompt,
          isCouncilMember: Boolean(payload._councilId),
        });
        const handoffContext = handoffIntent.handoff
          ? await buildHandoffContext({
              outgoingKind: isCodexOrigin ? "codex" : "agy",
              outgoingId: isCodexOrigin ? originCodexThreadId : originAgyId,
              cwd: payload.cwd ? cwd : null,
              handoffFile: payload.handoffFile || null,
              texts: [payload.summary ?? prompt],
            })
          : null;
        const promptBody = handoffContext ? `${prompt}\n\n${handoffContext.appendix}` : prompt;
        const briefText = attBlock ? `${promptBody}\n\n${attBlock}` : promptBody;
        // Worker dispatches ask for the running model in the reply's first sentence; handoffs and council members don't.
        const modelCheckOn = !handoffIntent.handoff && !payload._councilId && payload.autoNotify !== false
          && resolveModelCheck(payload.modelCheck, env);
        const fullPrompt = modelCheckOn ? appendModelCheckInstruction(briefText).text : briefText;
        const titlePrefix = isCodexOrigin ? "[Codex]" : "[Antigravity]";
        const title = String(payload.title || "").trim()
          || `${titlePrefix} ${prompt.replace(/\s+/g, " ").slice(0, 44)}`;
        const model = payload.model ? String(payload.model).trim() : null;
        const effort = payload.effort ? String(payload.effort).trim() : null;
        const autoNotify = payload.autoNotify !== false;
        const allowTrustedAncestorCwd = Boolean(payload.allowTrustedAncestorCwd);
        const excludeRelaySessionIds = Array.isArray(payload.excludeRelaySessionIds) ? payload.excludeRelaySessionIds : [];
        const requestedMode = String(payload.mode || "auto").trim().toLowerCase();
        if (!["auto", "desktop_relay", "background"].includes(requestedMode)) {
          throw new Error(`Unsupported mode '${requestedMode}'. Use 'auto', 'desktop_relay', or 'background'.`);
        }

        const liveSessions = listClaudeSessions();
        // Relay policy: a relay request lands in someone's tab and costs that tab a turn, so 'auto' only uses the
        // dedicated relay tab (bridge_relay_tab) or an explicit relay_session_id; otherwise it runs in the background.
        let relaySelection = "background_requested";
        let relayCandidate = null;
        if (requestedMode !== "background") {
          if (payload.relaySessionId) {
            relayCandidate = pickDesktopRelaySession(liveSessions, { cwd, relaySessionId: payload.relaySessionId, excludeSessionIds: excludeRelaySessionIds });
            relaySelection = relayCandidate ? "explicit_relay_session" : "explicit_relay_session_offline";
          } else {
            const dedicated = configuredRelaySession(liveSessions);
            if (dedicated.session) {
              relayCandidate = pickDesktopRelaySession([dedicated.session], { cwd, excludeSessionIds: excludeRelaySessionIds });
              relaySelection = relayCandidate ? "dedicated_relay_tab" : "dedicated_relay_tab_excluded";
            } else if (requestedMode === "desktop_relay") {
              const excluded = relayExcludedIds();
              for (const x of excludeRelaySessionIds) excluded.add(String(x || "").toLowerCase());
              const eligible = liveSessions.filter((x) => x.status === "idle"
                && !excluded.has(String(x.sessionId || "").toLowerCase())
                && !(x.hostSessionId && excluded.has(String(x.hostSessionId).toLowerCase()))
                && !/主控|controller/i.test(String(x.name || "")));
              relayCandidate = pickDesktopRelaySession(eligible, { cwd });
              relaySelection = relayCandidate ? "eligible_idle_tab" : "no_eligible_tab";
            } else {
              relaySelection = dedicated.configured ? "relay_tab_offline" : "no_relay_tab";
            }
          }
        }

        if (requestedMode === "desktop_relay" && !relayCandidate && payload.relaySessionId) {
          throw new Error(`Requested relay_session_id ${payload.relaySessionId} is not a live Claude Desktop tab with a messaging pipe (or it is excluded). Pick another tab, mark a dedicated relay tab with bridge_relay_tab, or use mode='background'.`);
        }
        if (requestedMode === "desktop_relay" && !relayCandidate) {
          const desktopRunning = liveSessions.some(isDesktopClaudeSession) || Boolean(checkClaudeDesktopRunning());
          if (desktopRunning && liveSessions.filter(isDesktopClaudeSession).length === 0) {
            throw new Error("No live Claude Desktop session available for desktop_relay: Claude Desktop is running, but all Code tab workers are currently hibernated (0 live claude.exe sessions). Click any healthy Claude Desktop Code tab once to wake it for desktop_relay, or use mode='background' in a trusted Claude workspace.");
          }
          throw new Error("No eligible Claude Desktop tab for desktop_relay (it must be live and idle, and not a bridge worker or main-controller tab). Mark a dedicated relay tab with bridge_relay_tab, pass relay_session_id explicitly, or use mode='background'.");
        }

        const effectiveMode = relayCandidate ? "desktop_relay" : "background";
        const targetReply = isCodexOrigin
          ? { kind: "codex", threadId: originCodexThreadId }
          : { kind: "agy", conversationId: originAgyId };
        const now = new Date().toISOString();

        if (effectiveMode === "desktop_relay") {
          const relayId = crypto.randomUUID();
          await store.mutate((draft) => {
            draft.reverseRelays[relayId] = {
              relayId,
              originAgyConversationId: isCodexOrigin ? null : originAgyId,
              originCodexThreadId: isCodexOrigin ? originCodexThreadId : null,
              replyTarget: structuredClone(targetReply),
              autoNotify,
              ...(payload._rebindFromAgyConversationId ? { rebindFromAgyConversationId: String(payload._rebindFromAgyConversationId) } : {}),
              relaySessionId: relayCandidate.sessionId,
              relaySessionName: relayCandidate.name,
              cwd,
              title,
              requestedModel: model,
              requestedEffort: effort,
              modelCheck: modelCheckOn,
              status: "relaying",
              boundClaudeSessionId: null,
              createdAt: now,
              updatedAt: now,
            };
          });

          const relayPrompt = buildDesktopRelayPrompt({
            relayId,
            originAgyConversationId: isCodexOrigin ? null : originAgyId,
            originCodexThreadId: isCodexOrigin ? originCodexThreadId : null,
            cwd,
            title,
            model,
            effort,
            prompt: fullPrompt,
            autoNotify,
          });
          const delivery = await deliverToClaude(relayCandidate.sessionId, relayPrompt, {
            fromName: isCodexOrigin ? `Codex(${originCodexThreadId.slice(0, 8)})` : `Antigravity(${originAgyId.slice(0, 8)})`,
            fromId: isCodexOrigin ? `codex:${originCodexThreadId}` : `antigravity:${originAgyId}`,
          });
          if (!delivery.delivered) {
            await store.mutate((draft) => {
              delete draft.reverseRelays[relayId];
            });
            throw new Error(`Failed to send desktop_relay request to Claude session ${relayCandidate.sessionId}: ${delivery.reason || "offline"}`);
          }

          return {
            mode: "desktop_relay",
            relaySelection,
            relayId,
            relaySessionId: relayCandidate.sessionId,
            relaySessionName: relayCandidate.name,
            originAgyConversationId: isCodexOrigin ? null : originAgyId,
            ...(isCodexOrigin ? { originCodexThreadId } : {}),
            autoNotify,
            title,
            cwd,
            status: "relaying",
            ...(handoffContext ? { handoffAppendix: handoffContext.info } : {}),
          };
        }

        // Background mode: official `claude --bg` (generates its own UUID whose 8-hex prefix matches printed jobId).
        // Read-only preflight check against ~/.claude.json so untrusted sub-directories give actionable guidance instead of an opaque exit 1.
        let effectiveCwd = cwd;
        let effectivePrompt = fullPrompt;
        let usedTrustedAncestor = false;
        if (shouldCheckClaudeTrust) {
          const trust = inspectClaudeTrust(cwd);
          if (trust?.configFound && !trust.trusted) {
            if (allowTrustedAncestorCwd && trust.trustedAncestor) {
              effectiveCwd = trust.trustedAncestor;
              usedTrustedAncestor = true;
              effectivePrompt = `[工作区说明] 本会话在已信任的 Claude 工作区根目录 ${effectiveCwd} 启动${trust.ancestorHasClaudeMemory ? "（自动加载该目录下的项目 MEMORY.md）" : ""}；本次任务的目标子项目目录为 ${cwd}。\n\n${fullPrompt}`;
            } else {
              const desktopRunning = liveSessions.some(isDesktopClaudeSession) || Boolean(checkClaudeDesktopRunning());
              const desktopNote = desktopRunning && liveSessions.filter(isDesktopClaudeSession).length === 0
                ? " (Claude Desktop is running, but all Code tabs are currently hibernated — click any healthy tab once to wake desktop_relay.)"
                : "";
              if (trust.trustedAncestor) {
                throw new Error(
                  `Workspace "${cwd}" is not trusted by Claude CLI (~/.claude.json has no hasTrustDialogAccepted=true entry for this exact directory).`
                  + ` Trusted parent workspace found: "${trust.trustedAncestor}"${trust.ancestorHasClaudeMemory ? " (which also contains Claude's project MEMORY.md)" : ""}.`
                  + ` Either: (1) pass cwd="${trust.trustedAncestor}" (or allow_trusted_ancestor_cwd=true), (2) mark a dedicated relay tab with bridge_relay_tab (keep it awake) and retry with mode='desktop_relay', or (3) run \`claude\` once in "${cwd}" and accept the trust prompt.${desktopNote}`,
                );
              }
              throw new Error(
                `Workspace "${cwd}" is not trusted by Claude CLI. Run \`claude\` once in "${cwd}" and accept the trust prompt, or wake a Claude Desktop tab to use desktop_relay.${desktopNote}`,
              );
            }
          }
        }

        // Capture turnStartedAt BEFORE spawning so fast Stops observed before store commit are never dropped as stale!
        const bgTurnStartedAt = Date.now();
        inFlightClaudeBgCreates += 1;
        let resolvedSessionId = null;
        let bgJobId = null;
        let bgOutput = null;
        let bufferedClaudeStop = null;
        let bgBrief = null;
        try {
          // Windows caps a command line at 32,767 UTF-16 units: very long briefs go to a file with a short pointer prompt.
          bgBrief = materializeLongText(effectivePrompt, { stateDir: getStateDir(env), kind: "claude-bg", label: "任务书" });
          const bgRun = await spawnClaudeBg({ prompt: bgBrief.text, cwd: effectiveCwd, title, model, effort });
          if (bgRun.timedOut) {
            throw new Error("claude --bg timed out; check 'claude agents' before retrying.");
          }
          if (bgRun.code !== 0) {
            throw new Error(`claude --bg failed (exit ${bgRun.code}): ${bgRun.stderr || bgRun.stdout || "unknown error"}`);
          }
          bgOutput = bgRun.stdout || null;
          bgJobId = parseBgJobId(bgOutput);
          if (!bgJobId) {
            throw new Error(`claude --bg returned no background job ID: ${String(bgOutput).slice(0, 200)}`);
          }

          // Resolve the full session UUID from ~/.claude/sessions/*.json (brief wait for session file registration).
          const resolveDeadline = Date.now() + 2500;
          while (!resolvedSessionId && Date.now() < resolveDeadline) {
            const curLive = listClaudeSessions();
            const hit = curLive.find((s) =>
              (typeof s.jobId === "string" && s.jobId.toLowerCase() === bgJobId)
              || (typeof s.sessionId === "string" && s.sessionId.toLowerCase().startsWith(`${bgJobId}-`)),
            );
            if (hit) {
              resolvedSessionId = hit.sessionId;
              break;
            }
            // Also check if a fast Stop already arrived with the full UUID matching bgJobId!
            for (const sid of unmatchedClaudeStops.keys()) {
              if (sid.toLowerCase().startsWith(`${bgJobId}-`)) {
                resolvedSessionId = sid;
                break;
              }
            }
            if (resolvedSessionId) break;
            await new Promise((r) => setTimeout(r, 100));
          }

          const taskKey = resolvedSessionId || `bg:${bgJobId}`;
          await store.mutate((draft) => {
            draft.claudeTasks[taskKey] = {
              claudeSessionId: resolvedSessionId || taskKey,
              bgJobId,
              title,
              cwd: effectiveCwd,
              ...(usedTrustedAncestor ? { requestedCwd: cwd } : {}),
              mode: "background",
              ...(bgBrief?.filePath ? { briefPath: bgBrief.filePath } : {}),
              requestedModel: model,
              requestedEffort: effort,
              modelCheck: modelCheckOn,
              originAgyConversationId: isCodexOrigin ? null : originAgyId,
              ...(isCodexOrigin ? { originCodexThreadId } : {}),
              replyTarget: structuredClone(targetReply),
              ...(payload._councilId ? { councilId: String(payload._councilId), councilMemberName: String(payload._councilMemberName || "") } : {}),
              status: "running",
              autoNotify,
              awaitingReply: autoNotify,
              turnSeq: 1,
              turnStartedAt: bgTurnStartedAt,
              transcriptBaselineLines: 0,
              lastTranscriptPath: null,
              autoFollowupCount: 0,
              maxAutoFollowups: Number.isInteger(payload.maxAutoFollowups) ? payload.maxAutoFollowups : 5,
              lastError: null,
              lastDeliveryError: null,
              lastReplySummary: null,
              pendingAgyDeliveries: [],
              pendingCodexDeliveries: [],
              createdAt: now,
              updatedAt: now,
            };
          });

          for (const [sid, entry] of unmatchedClaudeStops) {
            if (sid === resolvedSessionId || sid.toLowerCase().startsWith(`${bgJobId}-`)) {
              bufferedClaudeStop = entry.event;
              unmatchedClaudeStops.delete(sid);
              break;
            }
          }
        } finally {
          inFlightClaudeBgCreates = Math.max(0, inFlightClaudeBgCreates - 1);
        }

        let earlyStop = null;
        if (bufferedClaudeStop) {
          earlyStop = await handleAction("claude_stop_event", bufferedClaudeStop).catch((err) => {
            log(`Failed to reconcile buffered Claude Stop for ${bgJobId}: ${err.message}`);
            return null;
          });
        }

        return {
          mode: "background",
          relaySelection,
          visibility: "后台会话不会自动出现在 Claude Desktop 侧栏：在侧栏的导入入口导入这条 CLI 会话即可看到并接着对话；导入后它会换一个新的会话 ID，桥接会自动跟上，回报照常送达。",
          ...(bgBrief?.filePath ? { briefPath: bgBrief.filePath } : {}),
          claudeSessionId: resolvedSessionId || `bg:${bgJobId}`,
          bgJobId,
          bgOutput,
          originAgyConversationId: isCodexOrigin ? null : originAgyId,
          ...(isCodexOrigin ? { originCodexThreadId } : {}),
          autoNotify,
          title,
          cwd: effectiveCwd,
          ...(usedTrustedAncestor ? { requestedCwd: cwd, usedTrustedAncestor: true } : {}),
          status: earlyStop?.outcome || "running",
          earlyStop,
          ...(handoffContext ? { handoffAppendix: handoffContext.info } : {}),
        };
      }

      case "bind_reverse_task": {
        const relayId = String(payload.relayId || "").trim();
        const claudeSessionId = String(payload.claudeSessionId || "").trim();
        if (!relayId) throw new Error("relayId is required");
        if (!claudeSessionId) throw new Error("claudeSessionId is required");

        const bindRes = await store.mutate((draft) => {
          const relay = draft.reverseRelays[relayId];
          if (!relay) throw new Error(`Unknown reverse relayId: ${relayId}`);
          if (relay.boundClaudeSessionId && relay.boundClaudeSessionId === claudeSessionId) {
            return {
              bound: true,
              alreadyBound: true,
              relayId,
              claudeSessionId,
              autoNotify: relay.autoNotify !== false,
              originAgyConversationId: relay.originAgyConversationId || null,
              originCodexThreadId: relay.originCodexThreadId || null,
              rebindFromAgyConversationId: null,
            };
          }
          if (relay.boundClaudeSessionId && relay.boundClaudeSessionId !== claudeSessionId) {
            throw new Error(`Relay ${relayId} is already bound to a different Claude session (${relay.boundClaudeSessionId}).`);
          }
          const now = new Date().toISOString();
          const relayAutoNotify = relay.autoNotify !== false;
          const lateBind = relay.status === "expired";
          relay.status = "bound";
          relay.noticePending = false;
          if (lateBind) relay.lateBoundAt = now;
          relay.boundClaudeSessionId = claudeSessionId;
          relay.updatedAt = now;

          const resolvedTarget = relay.replyTarget
            ? structuredClone(relay.replyTarget)
            : (relay.originCodexThreadId
              ? { kind: "codex", threadId: relay.originCodexThreadId }
              : { kind: "agy", conversationId: relay.originAgyConversationId });

          const existing = draft.claudeTasks[claudeSessionId];
          if (existing) {
            existing.originAgyConversationId = relay.originAgyConversationId || null;
            if (relay.originCodexThreadId) existing.originCodexThreadId = relay.originCodexThreadId;
            existing.replyTarget = resolvedTarget;
            existing.autoNotify = relayAutoNotify;
            existing.awaitingReply = relayAutoNotify;
            existing.modelCheck = relay.modelCheck === true;
            delete existing.lastModelCheck;
            existing.status = "running";
            existing.turnSeq = (Number.isInteger(existing.turnSeq) ? existing.turnSeq : 0) + 1;
            existing.turnStartedAt = Date.now();
            existing.updatedAt = now;
          } else {
            draft.claudeTasks[claudeSessionId] = {
              claudeSessionId,
              title: payload.claudeSessionName || relay.title,
              cwd: payload.cwd || relay.cwd,
              mode: "desktop_relay",
              requestedModel: relay.requestedModel || null,
              requestedEffort: relay.requestedEffort || null,
              modelCheck: relay.modelCheck === true,
              originAgyConversationId: relay.originAgyConversationId || null,
              ...(relay.originCodexThreadId ? { originCodexThreadId: relay.originCodexThreadId } : {}),
              replyTarget: resolvedTarget,
              relayId,
              status: "running",
              autoNotify: relayAutoNotify,
              awaitingReply: relayAutoNotify,
              turnSeq: 1,
              turnStartedAt: Date.now(),
              autoFollowupCount: 0,
              maxAutoFollowups: 5,
              lastError: null,
              lastDeliveryError: null,
              lastReplySummary: null,
              pendingAgyDeliveries: [],
              pendingCodexDeliveries: [],
              createdAt: now,
              updatedAt: now,
            };
          }
          return {
            bound: true,
            alreadyBound: false,
            ...(lateBind ? { lateBind: true } : {}),
            relayId,
            claudeSessionId,
            autoNotify: relayAutoNotify,
            originAgyConversationId: relay.originAgyConversationId || null,
            originCodexThreadId: relay.originCodexThreadId || null,
            rebindFromAgyConversationId: relay.rebindFromAgyConversationId || null,
          };
        });

        let rebindResult = null;
        if (!bindRes.alreadyBound && bindRes.rebindFromAgyConversationId) {
          rebindResult = await handleAction("rebind_tasks", {
            fromAgyConversationId: bindRes.rebindFromAgyConversationId,
            toClaudeSessionId: claudeSessionId,
            onlyActive: true,
            flushPending: true,
          }).catch((err) => ({ error: err?.message || String(err) }));
        }
        const { rebindFromAgyConversationId: _ignored, ...cleanBindRes } = bindRes;
        return rebindResult ? { ...cleanBindRes, rebindResult } : cleanBindRes;
      }

      case "claude_task_status": {
        const claudeSessionId = payload.claudeSessionId ? String(payload.claudeSessionId).trim() : null;
        const relayId = payload.relayId ? String(payload.relayId).trim() : null;
        if (!claudeSessionId && !relayId) throw new Error("claudeSessionId or relayId is required");

        let resolvedSid = claudeSessionId;
        let relay = null;
        if (relayId) {
          relay = store.getReverseRelay(relayId);
          if (!relay && !resolvedSid) return { found: false, relayId };
          if (!resolvedSid && relay?.boundClaudeSessionId) resolvedSid = relay.boundClaudeSessionId;
        }
        const task = resolvedSid
          ? (store.getClaudeTask(resolvedSid) || store.getClaudeTask(`bg:${resolvedSid.slice(0, 8).toLowerCase()}`))
          : null;
        let finalTask = task;
        if (!finalTask && resolvedSid && resolvedSid.startsWith("bg:")) {
          const prefix = `${resolvedSid.slice(3).toLowerCase()}-`;
          const all = store.listClaudeTasks({ limit: 100 });
          finalTask = all.find((x) => x.claudeSessionId.toLowerCase().startsWith(prefix)) || null;
        }
        const live = finalTask?.claudeSessionId ? findClaudeSession(finalTask.claudeSessionId) : (resolvedSid ? findClaudeSession(resolvedSid) : null);
        if (!finalTask && !relay) return { found: false, claudeSessionId: resolvedSid, relayId };
        return {
          found: true,
          relay,
          task: withPublicModelCheck(finalTask),
          liveSession: live ? { pid: live.pid, name: live.name, status: live.status, cwd: live.cwd, entrypoint: live.entrypoint } : null,
        };
      }

      case "claude_stop_event": {
        const sessionId = String(payload.session_id || payload.sessionId || "").trim();
        if (!sessionId) return { ignored: true, reason: "missing_session_id" };
        pruneUnmatchedStops();
        const bgPrefixKey = `bg:${sessionId.slice(0, 8).toLowerCase()}`;
        let existing = store.getClaudeTask(sessionId) || store.getClaudeTask(bgPrefixKey);
        if (!existing) {
          // A bridge-started worker imported into the sidebar continues under a new CLI id: adopt it via its desktop tab.
          const hostId = String(payload.host_session_id || payload.hostSessionId || "").trim() || lookupHostSessionId(sessionId);
          if (hostId) {
            const adopted = await adoptPredecessorsFor(sessionId, hostId).catch(() => 0);
            if (adopted > 0) existing = store.getClaudeTask(sessionId);
          }
        }
        if (!existing) {
          if (inFlightClaudeBgCreates > 0) {
            unmatchedClaudeStops.set(sessionId, { event: payload, receivedAt: Date.now() });
            return { buffered: true, sessionId };
          }
          return { ignored: true, reason: "untracked_claude_session" };
        }

        const hookEvent = String(payload.hook_event_name || "Stop").trim();
        const isFailure = hookEvent === "StopFailure" || Boolean(payload.error);
        const bgTasks = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
        if (!isFailure && bgTasks.length > 0) {
          return { deferred: true, reason: "claude_background_tasks_running", count: bgTasks.length };
        }

        // Served model for this turn from the Magpie gateway log (looked up before entering the store lock).
        const servedClaude = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sessionId) && (existing.awaitingReply || existing.autoNotify === false || isFailure)
          ? lookupServedSummary(sessionId, {
              sinceMs: typeof existing.turnStartedAt === "number" ? existing.turnStartedAt : toMs(existing.createdAt),
              untilMs: Date.now(),
              agentKind: "claude",
            })
          : undefined;
        const applyServed = (t) => {
          if (servedClaude?.primary?.served) {
            t.observedModel = servedClaude.primary.served;
            t.observedEffort = servedClaude.primary.effort || null;
          }
          if (servedClaude !== undefined) t.lastServed = compactServed(servedClaude, { turnSeq: t.turnSeq || 1 });
        };

        const commit = await store.mutate((draft) => {
          let t = draft.claudeTasks[sessionId];
          if (!t && draft.claudeTasks[bgPrefixKey]) {
            // Promote temporary bg:<8-hex> key to the full session UUID once Stop reports it.
            t = draft.claudeTasks[bgPrefixKey];
            delete draft.claudeTasks[bgPrefixKey];
            t.claudeSessionId = sessionId;
            draft.claudeTasks[sessionId] = t;
          }
          if (!t) return { ignored: true, reason: "untracked_claude_session" };
          if (typeof payload._expectedTurnSeq === "number" && payload._expectedTurnSeq !== t.turnSeq) {
            return { skipped: true, reason: "stale_turn_seq", sessionId };
          }
          if (typeof payload._observedAt === "number" && typeof t.turnStartedAt === "number" && payload._observedAt < t.turnStartedAt) {
            return { skipped: true, reason: "stale_claude_stop", sessionId };
          }
          if (t.autoNotify === false || !t.awaitingReply) {
            const handoff = t.autoNotify === false;
            if (!handoff && !isFailure) {
              return { skipped: true, reason: "not_awaiting_reply", sessionId };
            }
            const errorText = String(payload.error || payload.reason || "").trim();
            const directMsg = stopMessage(payload.last_assistant_message);
            const fallbackMsg = !isFailure && payload.transcript_path
              ? readClaudeTranscript(payload.transcript_path, { minLineIndex: t.transcriptBaselineLines || 0 })
              : null;
            const replyContent = directMsg || fallbackMsg || null;
            const outcome = isFailure ? "error" : "completed";
            t.awaitingReply = false;
            t.status = outcome;
            t.lastError = isFailure ? (errorText || "StopFailure") : null;
            if (payload.transcript_path) {
              t.lastTranscriptPath = payload.transcript_path;
              t.transcriptBaselineLines = countFileLines(payload.transcript_path);
            }
            applyServed(t);
            t.lastReplySummary = (replyContent || errorText || outcome).slice(0, 300);
            t.updatedAt = new Date().toISOString();
            return {
              skipped: true,
              reason: handoff ? "handoff_auto_notify_disabled" : "not_awaiting_reply",
              outcome,
              sessionId,
              // Nobody is waiting on this turn, but a failure (API error, quota, overload) must still reach the user.
              sentinel: isFailure
                ? {
                    event: "error",
                    title: `Claude 会话出错：${labelTurnTitle(t.title, t.turnSeq)}`,
                    body: (errorText || "StopFailure").slice(0, 300),
                    durationSec: 0,
                    idempotencyKey: `bridge-cc-${sessionId.slice(0, 8)}-e${Date.now().toString(36)}`,
                  }
                : null,
            };
          }
          const errorText = String(payload.error || payload.reason || "").trim();
          const directMsg = stopMessage(payload.last_assistant_message);
          // For StopFailure, never fall back to scanning old transcript turns; only attach current-turn direct text.
          const fallbackMsg = !isFailure && payload.transcript_path
            ? readClaudeTranscript(payload.transcript_path, { minLineIndex: t.transcriptBaselineLines || 0 })
            : null;
          const replyContent = directMsg || fallbackMsg || null;
          const outcome = isFailure ? "error" : "completed";
          const replyId = crypto.randomUUID();
          const now = new Date().toISOString();
          const durationMs = t.turnStartedAt ? Math.max(0, Date.now() - t.turnStartedAt) : 0;
          const durationSec = Math.round(durationMs / 1000);

          t.awaitingReply = false;
          t.status = outcome;
          t.lastError = isFailure ? (errorText || "StopFailure") : null;
          t.lastDeliveryError = null;
          if (payload.transcript_path) {
            t.lastTranscriptPath = payload.transcript_path;
            t.transcriptBaselineLines = countFileLines(payload.transcript_path);
          }
          applyServed(t);
          t.lastReplySummary = (replyContent || errorText || outcome).slice(0, 300);
          t.updatedAt = now;

          // Council member interception: commit Claude Stop AND council barrier inside the SAME atomic store mutation!
          if (t.councilId && t.councilMemberName) {
            const councilFinalized = applyCouncilMemberToDraft(draft, {
              councilId: t.councilId,
              memberName: t.councilMemberName,
              outcome,
              output: replyContent || "",
              observedModel: isFailure ? null : (servedClaude?.primary?.served || t.requestedModel || null),
              error: isFailure ? (errorText || "StopFailure") : null,
              durationMs,
              targetId: sessionId,
            });
            return {
              councilCommit: {
                councilId: t.councilId,
                memberName: t.councilMemberName,
                finalized: councilFinalized,
              },
              outcome,
              sessionId,
            };
          }

          const turnTitle = labelTurnTitle(t.title, t.turnSeq);
          const sentinel = {
            event: isFailure ? "error" : "long_complete",
            title: isFailure ? `Claude 任务出错：${turnTitle}` : `Claude 长任务完成：${turnTitle}`,
            body: (errorText || replyContent || outcome).slice(0, 300),
            durationSec,
            idempotencyKey: `bridge-cc-${sessionId.slice(0, 8)}-${t.turnSeq || 1}`,
          };

          const modelCheck = modelCheckFor(t, { outcome, replyContent, served: servedClaude, requestedEffort: t.requestedEffort || null });
          if (modelCheck) t.lastModelCheck = modelCheck;
          else delete t.lastModelCheck;
          const messageText = formatClaudeReplyForAgy(t, {
            bodyOptions: { env, canDeliver: Boolean(t.replyTarget?.sessionId || t.replyTarget?.conversationId || t.replyTarget?.threadId || t.originAgyConversationId) },
            outcome,
            errorText: isFailure ? (errorText || "StopFailure") : "",
            replyContent,
            transcriptPath: reportLogPath(payload.transcript_path, replyContent) || null,
            replyId,
            served: servedClaude,
            modelCheck,
          });

          // Re-homed reverse task targeting another Claude session (e.g. Neon handed back to fresh Opus).
          if (t.replyTarget?.kind === "claude" && t.replyTarget.sessionId) {
            const replyObj = {
              replyId,
              kind: "claude_stop",
              outcome,
              targetSessionId: t.replyTarget.sessionId,
              targetHostSessionId: t.replyTarget.hostSessionId || lookupHostSessionId(t.replyTarget.sessionId),
              createdAt: now,
              text: messageText,
              summary: t.lastReplySummary,
            };
            if (!Array.isArray(t.pendingClaudeDeliveries)) t.pendingClaudeDeliveries = [];
            t.pendingClaudeDeliveries.push(replyObj);
            inFlightDeliveries.add(replyId);
            return {
              deliverToClaudeTarget: true,
              outcome,
              replyObj,
              sentinel,
            };
          }

          // Task originating from or re-homed to Codex thread.
          if (t.replyTarget?.kind === "codex" && t.replyTarget.threadId) {
            const deliveryItem = {
              replyId,
              kind: "claude_stop",
              outcome,
              targetThreadId: t.replyTarget.threadId,
              createdAt: now,
              text: messageText,
              summary: t.lastReplySummary,
            };
            if (!Array.isArray(t.pendingCodexDeliveries)) t.pendingCodexDeliveries = [];
            t.pendingCodexDeliveries.push(deliveryItem);
            enqueueCodexDeliveryInDraft(draft, {
              replyId,
              targetThreadId: t.replyTarget.threadId,
              messageText,
              sourceKind: "claude",
              sourceId: sessionId,
              title: t.title,
              nowIso: now,
            });
            return {
              deliverToCodexTarget: true,
              outcome,
              deliveryItem,
              sentinel,
            };
          }

          const targetAgyId = (t.replyTarget?.kind === "agy" && t.replyTarget.conversationId)
            || t.originAgyConversationId;
          const deliveryItem = {
            replyId,
            originAgyConversationId: targetAgyId,
            messageText,
            createdAt: now,
          };
          if (!Array.isArray(t.pendingAgyDeliveries)) t.pendingAgyDeliveries = [];
          t.pendingAgyDeliveries.push(deliveryItem);

          return {
            deliver: true,
            outcome,
            deliveryItem,
            sentinel,
          };
        });

        if (commit?.councilCommit) {
          const councilRes = await finalizeCouncilDelivery(commit.councilCommit.finalized);
          return {
            claudeSessionId: sessionId,
            outcome: commit.outcome,
            councilId: commit.councilCommit.councilId,
            councilMemberName: commit.councilCommit.memberName,
            councilFinalized: councilRes.finalized,
          };
        }

        if (commit?.sentinel) {
          fireSentinelAsync(commit.sentinel);
        }
        if (commit && "sentinel" in commit && !commit.sentinel) delete commit.sentinel;

        if (commit?.deliverToClaudeTarget) {
          const delivery = await deliverReverseReplyToClaude(sessionId, commit.replyObj);
          return {
            claudeSessionId: sessionId,
            targetClaudeSessionId: commit.replyObj.targetSessionId,
            outcome: commit.outcome,
            replyId: commit.replyObj.replyId,
            delivered: delivery.delivered,
            queued: !delivery.delivered,
            deliveryReason: delivery.reason || null,
          };
        }

        if (commit?.deliverToCodexTarget) {
          const relayWoken = wakeCodexRelayWaiter();
          return {
            claudeSessionId: sessionId,
            targetCodexThreadId: commit.deliveryItem.targetThreadId,
            outcome: commit.outcome,
            replyId: commit.deliveryItem.replyId,
            delivered: false,
            queued: true,
            relayWoken,
          };
        }

        if (!commit?.deliver) return commit;

        const { delivered, deliveryError } = await deliverClaudeReplyToAgy(sessionId, commit.deliveryItem);

        return {
          claudeSessionId: sessionId,
          originAgyConversationId: commit.deliveryItem.originAgyConversationId,
          outcome: commit.outcome,
          replyId: commit.deliveryItem.replyId,
          delivered,
          deliveryError,
        };
      }

      case "rebind_tasks": {
        const fromClaudeSid = payload.fromClaudeSessionId ? String(payload.fromClaudeSessionId).trim() : null;
        const fromAgyCid = payload.fromAgyConversationId ? String(payload.fromAgyConversationId).trim() : null;
        const toClaudeSid = payload.toClaudeSessionId ? String(payload.toClaudeSessionId).trim() : null;
        const toAgyCid = payload.toAgyConversationId ? String(payload.toAgyConversationId).trim() : null;
        const explicitCids = Array.isArray(payload.conversationIds) ? new Set(payload.conversationIds.map((x) => String(x || "").trim()).filter(Boolean)) : null;
        const explicitSids = Array.isArray(payload.claudeSessionIds) ? new Set(payload.claudeSessionIds.map((x) => String(x || "").trim()).filter(Boolean)) : null;
        const excludeCid = payload.excludeConversationId ? String(payload.excludeConversationId).trim() : null;
        const onlyActive = payload.onlyActive !== false;
        const flushPending = payload.flushPending !== false;

        if (!toClaudeSid && !toAgyCid) {
          throw new Error("Either toAgyConversationId or toClaudeSessionId is required.");
        }
        if (!fromClaudeSid && !fromAgyCid && !explicitCids && !explicitSids) {
          throw new Error("Provide fromClaudeSessionId, fromAgyConversationId, conversationIds, or claudeSessionIds.");
        }

        const targetObj = toAgyCid
          ? { kind: "agy", conversationId: toAgyCid }
          : claudeTarget(toClaudeSid);

        const plan = await store.mutate((draft) => {
          const reboundForward = [];
          const reboundReverse = [];
          const agyFlushForward = [];
          const claudeFlushForward = [];
          const agyFlushReverse = [];
          const claudeFlushReverse = [];
          const nowIso = new Date().toISOString();

          for (const [cid, t] of Object.entries(draft.tasks || {})) {
            if (cid === excludeCid || (toAgyCid && cid === toAgyCid)) continue;
            if (t.councilId) continue;
            const matchesExplicit = explicitCids ? explicitCids.has(cid) : false;
            const matchesFromClaude = fromClaudeSid
              && ((t.replyTarget?.kind === "claude" && t.replyTarget.sessionId === fromClaudeSid)
                || (!t.replyTarget && t.originClaude?.sessionId === fromClaudeSid)
                || (Array.isArray(t.pendingReplies) && t.pendingReplies.some((r) => replyTargetSession(r, t) === fromClaudeSid)));
            const matchesFromAgy = fromAgyCid && t.replyTarget?.kind === "agy" && t.replyTarget.conversationId === fromAgyCid;
            if (!matchesExplicit && !matchesFromClaude && !matchesFromAgy) continue;

            const hasQueued = (Array.isArray(t.pendingReplies) && t.pendingReplies.length > 0)
              || (Array.isArray(t.pendingAgyDeliveries) && t.pendingAgyDeliveries.length > 0);
            const isActive = t.status === "running" || t.status === "waiting_idle" || hasQueued;
            if (onlyActive && !isActive) continue;

            t.replyTarget = structuredClone(targetObj);
            if (targetObj.kind === "claude") {
              t.originClaude = { ...(t.originClaude || {}), sessionId: targetObj.sessionId, hostSessionId: targetObj.hostSessionId || null };
            }
            if (t.autoNotify === false && (t.status === "running" || t.status === "waiting_idle")) {
              t.autoNotify = true;
            }
            t.updatedAt = nowIso;
            reboundForward.push({ conversationId: cid, title: t.title, status: t.status });

            if (flushPending) {
              if (targetObj.kind === "agy") {
                // Retarget any existing pendingAgyDeliveries first with fresh replyId so in-flight old-target deliveries cannot delete the retargeted item!
                if (Array.isArray(t.pendingAgyDeliveries) && t.pendingAgyDeliveries.length > 0) {
                  for (const item of t.pendingAgyDeliveries) {
                    if (!fromAgyCid || item.targetAgyConversationId === fromAgyCid) {
                      item.replyId = crypto.randomUUID();
                      item.targetAgyConversationId = targetObj.conversationId;
                      agyFlushForward.push({ conversationId: cid, item: structuredClone(item) });
                    }
                  }
                }
                if (Array.isArray(t.pendingReplies) && t.pendingReplies.length > 0) {
                  const moved = [];
                  const kept = [];
                  for (const r of t.pendingReplies) {
                    if (!fromClaudeSid || replyTargetSession(r, t) === fromClaudeSid) {
                      const item = {
                        replyId: r.replyId,
                        targetAgyConversationId: targetObj.conversationId,
                        messageText: `[过户补投递 · 原发往 Claude 会话]\n${r.text}`,
                        createdAt: r.createdAt || nowIso,
                      };
                      moved.push(item);
                      agyFlushForward.push({ conversationId: cid, item });
                    } else {
                      kept.push(r);
                    }
                  }
                  t.pendingReplies = kept;
                  t.pendingAgyDeliveries = [...(t.pendingAgyDeliveries || []), ...moved];
                }
              } else if (targetObj.kind === "claude") {
                if (Array.isArray(t.pendingReplies) && t.pendingReplies.length > 0) {
                  for (const r of t.pendingReplies) {
                    if (!fromClaudeSid || replyTargetSession(r, t) === fromClaudeSid) {
                      r.replyId = crypto.randomUUID();
                      r.targetSessionId = targetObj.sessionId;
                      r.targetHostSessionId = targetObj.hostSessionId || null;
                      inFlightDeliveries.add(r.replyId);
                      claudeFlushForward.push({ conversationId: cid, replyObj: structuredClone(r), projectName: t.projectName || "bridge" });
                    }
                  }
                }
                // Also migrate any pendingAgyDeliveries on forward tasks back to Claude!
                if (Array.isArray(t.pendingAgyDeliveries) && t.pendingAgyDeliveries.length > 0) {
                  const movedToClaude = [];
                  const keptAgy = [];
                  for (const d of t.pendingAgyDeliveries) {
                    if (!fromAgyCid || d.targetAgyConversationId === fromAgyCid) {
                      const replyObj = {
                        replyId: crypto.randomUUID(),
                        kind: "stop",
                        targetSessionId: targetObj.sessionId,
                        targetHostSessionId: targetObj.hostSessionId || null,
                        createdAt: d.createdAt || nowIso,
                        text: `[过户补投递 · 原发往 Antigravity]\n${d.messageText}`,
                        summary: d.messageText.slice(0, 300),
                      };
                      movedToClaude.push(replyObj);
                      inFlightDeliveries.add(replyObj.replyId);
                      claudeFlushForward.push({ conversationId: cid, replyObj: structuredClone(replyObj), projectName: t.projectName || "bridge" });
                    } else {
                      keptAgy.push(d);
                    }
                  }
                  t.pendingAgyDeliveries = keptAgy;
                  t.pendingReplies = [...(t.pendingReplies || []), ...movedToClaude];
                }
              }
            }
          }

          for (const [sid, ct] of Object.entries(draft.claudeTasks || {})) {
            if (toClaudeSid && sid === toClaudeSid) continue;
            if (ct.councilId) continue;
            const matchesExplicit = explicitSids ? explicitSids.has(sid) : false;
            const matchesFromAgy = fromAgyCid
              && ((ct.replyTarget?.kind === "agy" && ct.replyTarget.conversationId === fromAgyCid)
                || (!ct.replyTarget && ct.originAgyConversationId === fromAgyCid));
            const matchesFromClaude = fromClaudeSid
              && ((ct.replyTarget?.kind === "claude" && ct.replyTarget.sessionId === fromClaudeSid)
                || (Array.isArray(ct.pendingClaudeDeliveries) && ct.pendingClaudeDeliveries.some((r) => r.targetSessionId === fromClaudeSid)));
            if (!matchesExplicit && !matchesFromAgy && !matchesFromClaude) continue;

            const hasQueued = (Array.isArray(ct.pendingAgyDeliveries) && ct.pendingAgyDeliveries.length > 0)
              || (Array.isArray(ct.pendingClaudeDeliveries) && ct.pendingClaudeDeliveries.length > 0);
            const isActive = Boolean(ct.awaitingReply) || ct.status === "running" || hasQueued;
            if (onlyActive && !isActive) continue;

            ct.replyTarget = structuredClone(targetObj);
            if (targetObj.kind === "agy") ct.originAgyConversationId = targetObj.conversationId;
            ct.updatedAt = nowIso;
            reboundReverse.push({ claudeSessionId: sid, title: ct.title, status: ct.status });

            if (flushPending) {
              if (targetObj.kind === "agy") {
                if (Array.isArray(ct.pendingAgyDeliveries) && ct.pendingAgyDeliveries.length > 0) {
                  for (const item of ct.pendingAgyDeliveries) {
                    if (!fromAgyCid || item.originAgyConversationId === fromAgyCid) {
                      item.replyId = crypto.randomUUID();
                      item.originAgyConversationId = targetObj.conversationId;
                      agyFlushReverse.push({ claudeSessionId: sid, item: structuredClone(item) });
                    }
                  }
                }
                if (Array.isArray(ct.pendingClaudeDeliveries) && ct.pendingClaudeDeliveries.length > 0) {
                  const movedToAgy = [];
                  const keptClaude = [];
                  for (const r of ct.pendingClaudeDeliveries) {
                    if (!fromClaudeSid || r.targetSessionId === fromClaudeSid) {
                      const item = {
                        replyId: r.replyId,
                        originAgyConversationId: targetObj.conversationId,
                        messageText: `[过户补投递 · 原发往 Claude 会话]\n${r.text}`,
                        createdAt: r.createdAt || nowIso,
                      };
                      movedToAgy.push(item);
                      agyFlushReverse.push({ claudeSessionId: sid, item: structuredClone(item) });
                    } else {
                      keptClaude.push(r);
                    }
                  }
                  ct.pendingClaudeDeliveries = keptClaude;
                  ct.pendingAgyDeliveries = [...(ct.pendingAgyDeliveries || []), ...movedToAgy];
                }
              } else if (targetObj.kind === "claude") {
                if (Array.isArray(ct.pendingClaudeDeliveries) && ct.pendingClaudeDeliveries.length > 0) {
                  for (const r of ct.pendingClaudeDeliveries) {
                    if (!fromClaudeSid || r.targetSessionId === fromClaudeSid) {
                      r.replyId = crypto.randomUUID();
                      r.targetSessionId = targetObj.sessionId;
                      r.targetHostSessionId = targetObj.hostSessionId || null;
                      inFlightDeliveries.add(r.replyId);
                      claudeFlushReverse.push({ claudeSessionId: sid, replyObj: structuredClone(r) });
                    }
                  }
                }
                if (Array.isArray(ct.pendingAgyDeliveries) && ct.pendingAgyDeliveries.length > 0) {
                  const moved = [];
                  const keptAgy = [];
                  for (const d of ct.pendingAgyDeliveries) {
                    if (!fromAgyCid || d.originAgyConversationId === fromAgyCid) {
                      const replyObj = {
                        replyId: crypto.randomUUID(),
                        kind: "claude_stop",
                        targetSessionId: targetObj.sessionId,
                        targetHostSessionId: targetObj.hostSessionId || null,
                        createdAt: d.createdAt || nowIso,
                        text: `[过户补投递 · 原发往 Antigravity]\n${d.messageText}`,
                      };
                      moved.push(replyObj);
                      inFlightDeliveries.add(replyObj.replyId);
                      claudeFlushReverse.push({ claudeSessionId: sid, replyObj: structuredClone(replyObj) });
                    } else {
                      keptAgy.push(d);
                    }
                  }
                  ct.pendingAgyDeliveries = keptAgy;
                  ct.pendingClaudeDeliveries = [...(ct.pendingClaudeDeliveries || []), ...moved];
                }
              }
            }
          }

          const reboundCodex = [];
          const agyFlushCodex = [];
          const claudeFlushCodex = [];
          const matchesCodexTarget = (target) => (fromClaudeSid && target?.kind === "claude" && target.sessionId === fromClaudeSid)
            || (fromAgyCid && target?.kind === "agy" && target.conversationId === fromAgyCid);
          for (const [tid, xt] of Object.entries(draft.codexTasks || {})) {
            const matchesCurrent = matchesCodexTarget(xt.replyTarget);
            const matchesOrigin = matchesCodexTarget(xt.desktopOriginReplyTarget);
            const matchesPending = fromClaudeSid && Array.isArray(xt.pendingReplies) && xt.pendingReplies.some((r) => r.targetSessionId === fromClaudeSid);
            if (!matchesCurrent && !matchesOrigin && !matchesPending) continue;
            const hasQueued = (Array.isArray(xt.pendingReplies) && xt.pendingReplies.length > 0)
              || (Array.isArray(xt.pendingAgyDeliveries) && xt.pendingAgyDeliveries.length > 0);
            const isActive = Boolean(xt.awaitingReply) || ["running", "relaying", "waiting_for_desktop", "waiting_for_user"].includes(xt.status) || hasQueued;
            if (onlyActive && !isActive) continue;

            if (matchesOrigin) xt.desktopOriginReplyTarget = structuredClone(targetObj);
            if (matchesCurrent || (!matchesOrigin && matchesPending)) xt.replyTarget = structuredClone(targetObj);
            xt.updatedAt = nowIso;
            reboundCodex.push({ codexThreadId: xt.codexThreadId || tid, title: xt.title, status: xt.status });

            if (flushPending) {
              if (targetObj.kind === "agy") {
                if (Array.isArray(xt.pendingAgyDeliveries) && xt.pendingAgyDeliveries.length > 0) {
                  for (const item of xt.pendingAgyDeliveries) {
                    if (!fromAgyCid || item.targetAgyConversationId === fromAgyCid) {
                      item.replyId = crypto.randomUUID();
                      item.targetAgyConversationId = targetObj.conversationId;
                      agyFlushCodex.push({ taskKey: tid, item: structuredClone(item) });
                    }
                  }
                }
                if (Array.isArray(xt.pendingReplies) && xt.pendingReplies.length > 0) {
                  const moved = [];
                  const kept = [];
                  for (const r of xt.pendingReplies) {
                    if (!fromClaudeSid || r.targetSessionId === fromClaudeSid) {
                      const item = {
                        replyId: r.replyId,
                        targetAgyConversationId: targetObj.conversationId,
                        messageText: `[过户补投递 · 原发往 Claude 会话]\n${r.text}`,
                        createdAt: r.createdAt || nowIso,
                      };
                      moved.push(item);
                      agyFlushCodex.push({ taskKey: tid, item });
                    } else {
                      kept.push(r);
                    }
                  }
                  xt.pendingReplies = kept;
                  xt.pendingAgyDeliveries = [...(xt.pendingAgyDeliveries || []), ...moved];
                }
              } else if (targetObj.kind === "claude") {
                if (Array.isArray(xt.pendingReplies) && xt.pendingReplies.length > 0) {
                  for (const r of xt.pendingReplies) {
                    if (!fromClaudeSid || r.targetSessionId === fromClaudeSid) {
                      r.replyId = crypto.randomUUID();
                      r.targetSessionId = targetObj.sessionId;
                      r.targetHostSessionId = targetObj.hostSessionId || null;
                      inFlightDeliveries.add(r.replyId);
                      claudeFlushCodex.push({ taskKey: tid, replyObj: structuredClone(r) });
                    }
                  }
                }
                if (Array.isArray(xt.pendingAgyDeliveries) && xt.pendingAgyDeliveries.length > 0) {
                  const moved = [];
                  const kept = [];
                  for (const d of xt.pendingAgyDeliveries) {
                    if (!fromAgyCid || d.targetAgyConversationId === fromAgyCid) {
                      const replyObj = {
                        replyId: crypto.randomUUID(),
                        kind: "codex_stop",
                        targetSessionId: targetObj.sessionId,
                        targetHostSessionId: targetObj.hostSessionId || null,
                        createdAt: d.createdAt || nowIso,
                        text: `[过户补投递 · 原发往 Antigravity]\n${d.messageText}`,
                      };
                      moved.push(replyObj);
                      inFlightDeliveries.add(replyObj.replyId);
                      claudeFlushCodex.push({ taskKey: tid, replyObj: structuredClone(replyObj) });
                    } else {
                      kept.push(d);
                    }
                  }
                  xt.pendingAgyDeliveries = kept;
                  xt.pendingReplies = [...(xt.pendingReplies || []), ...moved];
                }
              }
            }
          }

          return {
            reboundForward,
            reboundReverse,
            reboundCodex,
            agyFlushForward,
            claudeFlushForward,
            agyFlushReverse,
            claudeFlushReverse,
            agyFlushCodex,
            claudeFlushCodex,
          };
        });

        let flushedCount = 0;
        for (const f of plan.agyFlushForward) {
          const r = await deliverForwardReplyToAgy(f.conversationId, f.item);
          if (r.delivered) flushedCount += 1;
        }
        for (const f of plan.claudeFlushForward) {
          const r = await deliverAndAck(f.conversationId, f.replyObj, targetObj.sessionId, `Antigravity(${f.projectName})`);
          if (r.delivered) flushedCount += 1;
        }
        for (const f of plan.agyFlushReverse) {
          const r = await deliverClaudeReplyToAgy(f.claudeSessionId, f.item);
          if (r.delivered) flushedCount += 1;
        }
        for (const f of plan.claudeFlushReverse) {
          const r = await deliverReverseReplyToClaude(f.claudeSessionId, f.replyObj);
          if (r.delivered) flushedCount += 1;
        }
        for (const f of plan.agyFlushCodex) {
          const r = await deliverCodexReplyToAgy(f.taskKey, f.item);
          if (r.delivered) flushedCount += 1;
        }
        for (const f of plan.claudeFlushCodex) {
          const r = await deliverCodexReplyToClaude(f.taskKey, f.replyObj);
          if (r.delivered) flushedCount += 1;
        }

        return {
          target: targetObj,
          reboundForward: plan.reboundForward,
          reboundReverse: plan.reboundReverse,
          reboundCodex: plan.reboundCodex,
          flushedCount,
        };
      }

      case "handoff_to_agy": {
        const originSessionId = String(payload.claudeSessionId || "").trim();
        if (!originSessionId) throw new Error("claudeSessionId is required for handoff_to_agy.");
        const cwd = String(payload.cwd || process.cwd()).trim();
        const handoffFile = payload.handoffFile ? String(payload.handoffFile).trim() : null;
        const summary = String(payload.summary || "").trim();
        const includeRecentTurns = Number.isInteger(payload.includeRecentTurns) ? Math.max(0, Math.min(payload.includeRecentTurns, 12)) : 4;
        const rebindActiveTasks = payload.rebindActiveTasks !== false;
        const title = String(payload.title || "").trim() || `[主控交棒] ${path.basename(cwd) || "Session"}`;

        let recentTurnsText = "";
        if (includeRecentTurns > 0) {
          const tp = findClaudeTranscriptPath(originSessionId, { cwd, env });
          if (tp) {
            const parsed = readClaudeTranscriptTurns(tp, { tailTurns: includeRecentTurns, maxCharsPerTurn: 900 });
            if (parsed.turns.length > 0) {
              recentTurnsText = parsed.turns
                .map((t, idx) => `${idx + 1}. **${t.role}**: ${t.content}`)
                .join("\n\n");
            }
          }
        }

        const snap = store.getSnapshot();
        const activeOwned = Object.values(snap.tasks || {}).filter((t) =>
          !t.councilId
          && ((t.replyTarget?.kind === "claude" && t.replyTarget.sessionId === originSessionId)
            || (!t.replyTarget && t.originClaude?.sessionId === originSessionId))
          && (t.status === "running" || t.status === "waiting_idle" || (Array.isArray(t.pendingReplies) && t.pendingReplies.length > 0)),
        );

        const sections = [
          "[主控交棒包 · Claude → Antigravity]",
          `- 原 Claude 主控会话ID: ${originSessionId}`,
          `- 工作目录: ${cwd}`,
          `- 本会话已设置为 \`auto_notify: false\`：你作为新主控直接与用户对话，结束后不会回戳已耗尽额度的原 Claude 标签。`,
          summary ? `\n### 交棒说明\n${summary}` : null,
          activeOwned.length > 0
            ? `\n### 已过户给你接管的在途子任务（共 ${activeOwned.length} 个，完成后会自动回传到本会话）\n`
              + activeOwned.map((t) => `- \`${t.conversationId}\` | ${t.title} | 状态=${t.status} | 模型=${t.observedModel || t.requestedModel}`).join("\n")
            : "\n### 在途子任务\n当前无在途子任务。",
          recentTurnsText ? `\n### 原主控最近 ${includeRecentTurns} 轮历史预览（可能截断）\n${recentTurnsText}` : null,
          "\n请先按附录核对当前交接文档与工作区状态，再向用户确认接手及下一步。",
        ].filter(Boolean).join("\n");

        const activeOwnedBeforeIds = new Set(activeOwned.map((t) => t.conversationId));
        const created = await handleAction("new_task", {
          prompt: sections,
          title,
          cwd,
          projectId: payload.projectId,
          projectName: payload.projectName,
          model: payload.model || DEFAULT_MODEL,
          autoNotify: false,
          handoff: true,
          handoffFile,
          summary,
          attachments: payload.attachments,
          claudeSessionId: originSessionId,
          claudeSessionName: payload.claudeSessionName || null,
        });

        let rebindResult = { reboundForward: [], reboundReverse: [], flushedCount: 0 };
        let completedDuringHandoff = 0;
        if (rebindActiveTasks) {
          rebindResult = await handleAction("rebind_tasks", {
            fromClaudeSessionId: originSessionId,
            toAgyConversationId: created.conversationId,
            excludeConversationId: created.conversationId,
            onlyActive: true,
            flushPending: true,
          });
          // If an active worker finished during the new_task creation window and already delivered to old Opus,
          // mirror a concise completion notice into the new main controller so nothing falls through the crack!
          const reboundSet = new Set(rebindResult.reboundForward.map((r) => r.conversationId));
          const postSnap = store.getSnapshot();
          for (const cid of activeOwnedBeforeIds) {
            if (reboundSet.has(cid)) continue;
            const cur = postSnap.tasks?.[cid];
            if (!cur || !["completed", "error", "canceled"].includes(cur.status)) continue;
            const mirrorItem = {
              replyId: crypto.randomUUID(),
              targetAgyConversationId: created.conversationId,
              messageText: [
                `[交棒窗口期间刚完成的子任务补同步]`,
                `- 标题: ${cur.title}`,
                `- 会话ID: ${cid}`,
                `- 状态: ${cur.status}`,
                cur.transcriptPath ? `- 完整记录: ${cur.transcriptPath}` : null,
                "",
                cur.lastReplySummary || "(无摘要，请用 read_agy_transcript 查看)",
              ].filter(Boolean).join("\n"),
              createdAt: new Date().toISOString(),
            };
            await store.mutate((draft) => {
              const t = draft.tasks[cid];
              if (!t) return;
              t.replyTarget = { kind: "agy", conversationId: created.conversationId };
              t.pendingAgyDeliveries = [...(t.pendingAgyDeliveries || []), mirrorItem];
            });
            const delivered = await deliverForwardReplyToAgy(cid, mirrorItem);
            if (delivered.delivered) completedDuringHandoff += 1;
          }
        }

        return {
          ...created,
          handoffFile: created.handoffAppendix?.handoffDocument.path ?? null,
          reboundForward: rebindResult.reboundForward,
          flushedCount: rebindResult.flushedCount + completedDuringHandoff,
        };
      }

      case "handoff_to_claude": {
        const originAgyId = String(payload.conversationId || "").trim();
        const originCodexThreadId = String(payload.codexThreadId || "").trim();
        const isCodexOrigin = payload.originKind === "codex" || (!originAgyId && Boolean(originCodexThreadId));
        if (!isCodexOrigin && !originAgyId) throw new Error("conversationId (or codexThreadId) is required for handoff_to_claude.");
        if (isCodexOrigin && !originCodexThreadId) throw new Error("codexThreadId is required when originKind is 'codex'.");

        const cwd = String(payload.cwd || process.cwd()).trim();
        const handoffFile = payload.handoffFile ? String(payload.handoffFile).trim() : null;
        const summary = String(payload.summary || "").trim();
        const includeRecentTurns = Number.isInteger(payload.includeRecentTurns) ? Math.max(0, Math.min(payload.includeRecentTurns, 12)) : 4;
        const rebindActiveTasks = payload.rebindActiveTasks !== false;
        const title = String(payload.title || "").trim() || `[主控交棒] ${path.basename(cwd) || "Session"}`;

        let recentTurnsText = "";
        if (includeRecentTurns > 0 && !isCodexOrigin) {
          const tp = resolveTranscript(originAgyId, null);
          if (tp) {
            const parsed = readAgyTranscriptTurns(tp, { tailTurns: includeRecentTurns, maxCharsPerTurn: 900 });
            if (parsed.turns.length > 0) {
              recentTurnsText = parsed.turns
                .map((t, idx) => `${idx + 1}. **${t.role}**: ${t.content}`)
                .join("\n\n");
            }
          }
        }

        const snap = store.getSnapshot();
        const activeOwned = !isCodexOrigin
          ? [
              ...Object.values(snap.tasks || {}).filter((t) =>
                !t.councilId
                && t.replyTarget?.kind === "agy"
                && t.replyTarget.conversationId === originAgyId
                && (t.status === "running" || t.status === "waiting_idle" || (Array.isArray(t.pendingAgyDeliveries) && t.pendingAgyDeliveries.length > 0)),
              ).map((t) => ({ id: t.conversationId, title: t.title, status: t.status, kind: "agy" })),
              ...Object.values(snap.codexTasks || {}).filter((t) =>
                t.replyTarget?.kind === "agy"
                && t.replyTarget.conversationId === originAgyId
                && (Boolean(t.awaitingReply) || (Array.isArray(t.pendingAgyDeliveries) && t.pendingAgyDeliveries.length > 0)),
              ).map((t) => ({ id: t.codexThreadId || t.taskId, title: t.title, status: t.status, kind: "codex" })),
            ]
          : [];

        const sections = [
          `[主控交棒包 · ${isCodexOrigin ? "Codex" : "Antigravity"} → Claude]`,
          isCodexOrigin
            ? `- 原 Codex 线程ID: ${originCodexThreadId}`
            : `- 原 Antigravity 主控会话ID: ${originAgyId}`,
          `- 工作目录: ${cwd}`,
          `- 本会话已设置为 \`auto_notify: false\`：你作为新主控直接与用户对话，结束后不会回戳原 ${isCodexOrigin ? "Codex" : "Antigravity"} 会话。`,
          summary ? `\n### 交棒说明\n${summary}` : null,
          activeOwned.length > 0
            ? `\n### 待过户接管的在途子任务（共 ${activeOwned.length} 个）\n`
              + activeOwned.map((t) => `- \`${t.id}\` (${t.kind}) | ${t.title} | 状态=${t.status}`).join("\n")
            : "\n### 在途子任务\n当前无在途子任务。",
          recentTurnsText ? `\n### 原主控最近 ${includeRecentTurns} 轮历史预览（可能截断）\n${recentTurnsText}` : null,
          "\n请先按附录核对当前交接文档与工作区状态，再向用户确认接手及下一步。",
        ].filter(Boolean).join("\n");

        const created = await handleAction("claude_new_task", {
          originKind: isCodexOrigin ? "codex" : "agy",
          conversationId: isCodexOrigin ? undefined : originAgyId,
          codexThreadId: isCodexOrigin ? originCodexThreadId : undefined,
          prompt: sections,
          title,
          cwd,
          model: payload.model,
          effort: payload.effort,
          mode: payload.mode || "auto",
          relaySessionId: payload.relaySessionId,
          excludeRelaySessionIds: payload.excludeRelaySessionIds,
          allowTrustedAncestorCwd: Boolean(payload.allowTrustedAncestorCwd),
          autoNotify: false,
          handoff: true,
          handoffFile,
          summary,
          attachments: payload.attachments,
          ...(rebindActiveTasks && !isCodexOrigin ? { _rebindFromAgyConversationId: originAgyId } : {}),
        });

        let rebindResult = { reboundForward: [], reboundReverse: [], reboundCodex: [], flushedCount: 0 };
        if (rebindActiveTasks && !isCodexOrigin && created.mode === "background" && created.claudeSessionId && !String(created.claudeSessionId).startsWith("bg:")) {
          rebindResult = await handleAction("rebind_tasks", {
            fromAgyConversationId: originAgyId,
            toClaudeSessionId: created.claudeSessionId,
            onlyActive: true,
            flushPending: true,
          });
        }

        return {
          ...created,
          handoffFile: created.handoffAppendix?.handoffDocument.path ?? null,
          reboundForward: rebindResult.reboundForward || [],
          reboundReverse: rebindResult.reboundReverse || [],
          reboundCodex: rebindResult.reboundCodex || [],
          flushedCount: rebindResult.flushedCount || 0,
        };
      }

      case "council_start": {
        const topic = String(payload.topic || "").trim() || "背靠背多家族评审";
        const prompt = String(payload.prompt || "").trim();
        if (!prompt) throw new Error("prompt is required for council_start");
        const originKind = payload.originKind === "agy"
          ? "agy"
          : (payload.originKind === "codex" ? "codex" : "claude");
        const originId = originKind === "agy"
          ? String(payload.originAgyConversationId || payload.conversationId || "").trim()
          : (originKind === "codex"
            ? String(payload.codexThreadId || "").trim()
            : String(payload.claudeSessionId || "").trim());
        if (!originId) {
          throw new Error(originKind === "agy"
            ? "conversationId is required for council_start"
            : (originKind === "codex" ? "codexThreadId is required for council_start" : "claudeSessionId is required for council_start"));
        }

        const cwd = String(payload.cwd || process.cwd()).trim();
        const attachments = prepareAttachments(payload.attachments, { cwd });
        const timeoutMs = Math.max(30_000, Math.min((Number(payload.timeoutSec) || 600) * 1000, 3_600_000));

        const councilCodexModel = getCouncilCodexModel(env);
        const councilClaudeModel = getCouncilClaudeModel(env);
        const defaultCodexModel = getDefaultCodexModel(env);
        const defaultMembers = originKind === "claude"
          ? [
              { name: "neon", kind: "agy", model: DEFAULT_MODEL, project: "Claude-Workers" },
              { name: "astra", kind: "codex", model: councilCodexModel, reasoningEffort: "medium" },
            ]
          : (originKind === "codex"
            ? [
                { name: "opus", kind: "claude", model: councilClaudeModel, effort: "xhigh" },
                { name: "neon", kind: "agy", model: DEFAULT_MODEL, project: "Claude-Workers" },
              ]
            : [
                { name: "opus", kind: "claude", model: councilClaudeModel, effort: "xhigh" },
                { name: "astra", kind: "codex", model: councilCodexModel, reasoningEffort: "medium" },
              ]);
        const rawMembers = Array.isArray(payload.members) && payload.members.length > 0 ? payload.members : defaultMembers;
        if (rawMembers.length < 1 || rawMembers.length > 5) {
          throw new Error("council_start requires between 1 and 5 members.");
        }

        const seenNames = new Set();
        const normalizedMembers = rawMembers.map((m, idx) => {
          const kind = String(m?.kind || "").trim().toLowerCase();
          if (!["agy", "codex", "claude"].includes(kind)) {
            throw new Error(`Invalid council member kind '${kind}'. Use 'agy', 'codex', or 'claude'.`);
          }
          const rawName = String(m?.name || `${kind}-${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, "-") || `${kind}-${idx + 1}`;
          let name = rawName;
          let suffix = idx + 1;
          while (seenNames.has(name.toLowerCase())) {
            suffix += 1;
            name = `${rawName}-${suffix}`;
          }
          seenNames.add(name.toLowerCase());
          return {
            name,
            kind,
            model: m?.model ? String(m.model).trim() : (kind === "agy" ? DEFAULT_MODEL : (kind === "codex" ? defaultCodexModel : null)),
            reasoningEffort: m?.reasoningEffort ? String(m.reasoningEffort).trim() : (kind === "codex" ? "xhigh" : null),
            effort: (m?.effort || (kind === "claude" ? m?.reasoningEffort : null)) ? String(m.effort || m.reasoningEffort).trim() : null,
            project: m?.project ? String(m.project).trim() : (kind === "agy" ? "Claude-Workers" : null),
          };
        });

        const councilId = crypto.randomUUID();
        const shortCid = councilId.slice(0, 8);
        const privateRunsRoot = path.join(cwd, ".private", "agent-runs");
        const reportDir = payload.reportDir
          ? String(payload.reportDir).trim()
          : (fs.existsSync(privateRunsRoot)
            ? path.join(privateRunsRoot, `council-${shortCid}`)
            : path.join(getStateDir(env), "councils", `council-${shortCid}`));
        const reportPath = path.join(reportDir, `council-${shortCid}-report.md`);
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();

        const councilBrief = [
          `[背靠背独立评审 · 严禁参考其他评审员草稿]`,
          `- 议题: ${topic}`,
          `- 你的角色: 独立评审员`,
          `- 输出结构要求: 请按以下 4 节作答：(1) 结论；(2) 带文件/数据证据的理由；(3) 关键风险与假设；(4) 验证方式。`,
          "",
          prompt,
        ].join("\n");

        const originObj = originKind === "agy"
          ? { kind: "agy", conversationId: originId }
          : (originKind === "codex"
            ? { kind: "codex", threadId: originId }
            : { kind: "claude", sessionId: originId });

        await store.mutate((draft) => {
          draft.councils[councilId] = {
            councilId,
            topic,
            cwd,
            origin: originObj,
            reportPath,
            status: "running",
            finalized: false,
            attachments: attachments.map((a) => ({ path: a.path, kind: a.kind, sizeLabel: a.sizeLabel })),
            members: normalizedMembers.map((m) => ({
              name: m.name,
              kind: m.kind,
              requestedModel: m.model,
              reasoningEffort: m.reasoningEffort,
              observedModel: null,
              targetId: null,
              status: "running",
              startedAtMs: nowMs,
              completedAt: null,
              durationMs: null,
              output: "",
              error: null,
            })),
            pendingClaudeDelivery: null,
            pendingAgyDelivery: null,
            pendingCodexDelivery: null,
            lastDeliveryError: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            completedAt: null,
            deliveredAt: null,
          };
        });

        // Launch all council members concurrently in complete isolation.
        const launchResults = await Promise.all(normalizedMembers.map(async (m) => {
          try {
            if (m.kind === "agy") {
              const isUuid = m.project && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(m.project);
              const projects = listProjects();
              const hasRequestedProject = m.project && matchAntigravityProject(isUuid ? { projectId: m.project } : { projectName: m.project }, projects);
              const res = await handleAction("new_task", {
                prompt: councilBrief,
                title: `[评审:${m.name}] ${topic.slice(0, 36)}`,
                cwd,
                projectId: hasRequestedProject && isUuid ? m.project : undefined,
                projectName: hasRequestedProject && !isUuid ? m.project : undefined,
                model: m.model || DEFAULT_MODEL,
                autoNotify: false,
                attachments: payload.attachments,
                claudeSessionId: originKind === "claude" ? originId : `council:${councilId}`,
                _councilId: councilId,
                _councilMemberName: m.name,
              });
              await store.mutate((draft) => {
                const mem = draft.councils[councilId]?.members.find((x) => x.name === m.name);
                if (mem && !mem.targetId) mem.targetId = res.conversationId;
              });
              return { name: m.name, kind: m.kind, status: res.status, targetId: res.conversationId };
            }

            if (m.kind === "claude") {
              const res = await handleAction("claude_new_task", {
                conversationId: originKind === "agy" ? originId : `council:${councilId}`,
                prompt: councilBrief,
                cwd,
                title: `[评审:${m.name}] ${topic.slice(0, 36)}`,
                model: m.model || undefined,
                effort: m.effort || undefined,
                mode: "background",
                attachments: payload.attachments,
                _councilId: councilId,
                _councilMemberName: m.name,
              });
              await store.mutate((draft) => {
                const mem = draft.councils[councilId]?.members.find((x) => x.name === m.name);
                if (mem && !mem.targetId) mem.targetId = res.claudeSessionId;
              });
              return { name: m.name, kind: m.kind, status: res.status, targetId: res.claudeSessionId };
            }

            // kind === "codex": run read-only ephemeral Codex asynchronously and feed barrier on exit.
            const codexOutFile = path.join(reportDir, `member-${shortCid}-${m.name}.md`);
            const codexAttBlock = formatAttachmentsBlock(attachments, { target: "codex" });
            const codexPrompt = codexAttBlock ? `${councilBrief}\n\n${codexAttBlock}` : councilBrief;
            void runCodexMember({
              prompt: codexPrompt,
              cwd,
              model: m.model || defaultCodexModel,
              reasoningEffort: m.reasoningEffort || "xhigh",
              serviceTier: m.serviceTier || "default",
              attachments,
              outputPath: codexOutFile,
              timeoutMs,
            }).then(async (res) => {
              await recordCouncilMemberResult({
                councilId,
                memberName: m.name,
                outcome: res.outcome,
                output: res.output,
                observedModel: res.observedModel,
                error: res.error,
                durationMs: res.durationMs,
                targetId: codexOutFile,
              });
            }).catch(async (err) => {
              await recordCouncilMemberResult({
                councilId,
                memberName: m.name,
                outcome: "error",
                output: "",
                observedModel: null,
                error: err?.message || String(err),
              });
            });
            return { name: m.name, kind: m.kind, status: "running", targetId: codexOutFile };
          } catch (err) {
            await recordCouncilMemberResult({
              councilId,
              memberName: m.name,
              outcome: "error",
              output: "",
              error: err?.message || String(err),
            });
            return { name: m.name, kind: m.kind, status: "error", error: err?.message || String(err) };
          }
        }));

        const latestCouncil = store.getCouncil(councilId);
        return {
          councilId,
          topic,
          status: latestCouncil?.status || "running",
          reportPath,
          members: launchResults,
        };
      }

      case "council_status": {
        const councilId = payload.councilId ? String(payload.councilId).trim() : null;
        if (!councilId) {
          return {
            councils: store.listCouncils({ limit: Number(payload.limit) || 20 }).map((c) => ({
              councilId: c.councilId,
              topic: c.topic,
              status: c.status,
              finalized: Boolean(c.finalized),
              reportPath: c.reportPath,
              reportWriteError: c.reportWriteError || null,
              members: c.members.map((m) => ({
                name: m.name,
                kind: m.kind,
                status: m.status,
                requestedModel: m.requestedModel,
                observedModel: m.observedModel,
              })),
              createdAt: c.createdAt,
              completedAt: c.completedAt,
            })),
          };
        }
        const c = store.getCouncil(councilId);
        if (!c) return { found: false, councilId };
        const fullOut = Boolean(payload.includeFullOutput || c.reportWriteError);
        return {
          found: true,
          councilId: c.councilId,
          topic: c.topic,
          status: c.status,
          finalized: Boolean(c.finalized),
          reportPath: c.reportPath,
          reportWriteError: c.reportWriteError || null,
          origin: c.origin,
          members: c.members.map((m) => ({
            name: m.name,
            kind: m.kind,
            requestedModel: m.requestedModel,
            observedModel: m.observedModel,
            targetId: m.targetId,
            status: m.status,
            durationMs: m.durationMs,
            error: m.error,
            outputPreview: m.output ? (fullOut ? m.output : m.output.slice(0, 1200)) : "",
          })),
          createdAt: c.createdAt,
          completedAt: c.completedAt,
        };
      }

      case "notify_config": {
        if (payload.update && typeof payload.update === "object") {
          const saved = await saveNotifyConfig(payload.update, env);
          return { updated: true, config: saved };
        }
        return { updated: false, config: loadNotifyConfig(env) };
      }

      case "notify_test": {
        const title = String(payload.title || "Claude–Antigravity Bridge 通知测试");
        const body = String(payload.body || "跨端远程哨兵连通性验证成功。");
        const dryRun = Boolean(payload.dryRun);
        const force = payload.force !== false;
        return await sendSentinel({
          event: "council_done",
          title,
          body,
          dryRun,
          force,
          idempotencyKey: `bridge-test-${Date.now().toString(36)}`,
        });
      }

      case "codex_new_task": {
        const prompt = String(payload.prompt || "").trim();
        if (!prompt) throw new Error("prompt is required for codex_new_task");
        const briefWarnings = codexBriefWarnings(prompt);
        const originKind = payload.originKind === "agy"
          ? "agy"
          : (payload.originKind === "codex" ? "codex" : "claude");
        const originClaudeSid = String(payload.claudeSessionId || "").trim();
        const originAgyCid = String(payload.conversationId || "").trim();
        const originCodexTid = String(payload.codexThreadId || "").trim();
        let replyTarget = null;
        if (originKind === "claude" && originClaudeSid) replyTarget = claudeTarget(originClaudeSid);
        else if (originKind === "agy" && originAgyCid) replyTarget = { kind: "agy", conversationId: originAgyCid };
        else if (originKind === "codex" && originCodexTid) replyTarget = { kind: "codex", threadId: originCodexTid };
        else if (originClaudeSid) replyTarget = claudeTarget(originClaudeSid);
        else if (originAgyCid) replyTarget = { kind: "agy", conversationId: originAgyCid };

        const cwd = String(payload.cwd || process.cwd()).trim();
        const attachments = prepareAttachments(payload.attachments, { cwd });
        const rawRequires = Array.isArray(payload.requires) ? payload.requires : [];
        const requires = [...new Set(rawRequires.map((r) => String(r || "").trim().toLowerCase()).filter(Boolean))];
        for (const cap of requires) {
          if (!DESKTOP_CAPABILITIES.has(cap)) {
            throw new Error(`Unsupported capability '${cap}'. Supported values: ${[...DESKTOP_CAPABILITIES].join(", ")}`);
          }
        }
        const requestedMode = String(payload.mode || "auto").trim().toLowerCase();
        if (!["auto", "desktop_relay", "exec"].includes(requestedMode)) {
          throw new Error(`Unsupported mode '${requestedMode}'. Use 'auto', 'desktop_relay', or 'exec'.`);
        }
        const needsDesktop = requires.length > 0;
        if (requestedMode === "exec" && needsDesktop) {
          throw new Error(`Requested capabilities [${requires.join(", ")}] require Codex Desktop host access (IAB/Chrome/Computer Use) and cannot run in external 'codex exec'. Use mode='auto' or mode='desktop_relay'.`);
        }

        // Sidebar-first default: when mode='auto', prefer Codex Desktop Relay whenever Relay is online so threads appear directly in Codex Desktop's sidebar;
        // if Relay is offline and no desktop capability is required, fall back seamlessly to persistent `codex exec`.
        const effectiveMode = (requestedMode === "desktop_relay" || needsDesktop || (requestedMode === "auto" && isCodexRelayOnline()))
          ? "desktop_relay"
          : "exec";
        const model = payload.model ? String(payload.model).trim() : null;
        const reasoningEffort = payload.reasoningEffort ? String(payload.reasoningEffort).trim() : null;
        const modelCheckOn = resolveModelCheck(payload.modelCheck, env);
        // Bridge-started runs never inherit the Fast choice the Codex UIs write into ~/.codex/config.toml.
        const serviceTier = normalizeCodexServiceTier(payload.serviceTier ?? (payload.fast === true ? "priority" : "default"));
        const sandbox = payload.sandbox ? String(payload.sandbox).trim() : null;
        const titlePrefix = originKind === "agy" ? "[Antigravity]" : (originKind === "codex" ? "[Codex]" : "[Claude]");
        const title = String(payload.title || "").trim()
          || `${titlePrefix} ${prompt.replace(/\s+/g, " ").slice(0, 48)}`;
        const timeoutMs = Math.max(30_000, Math.min((Number(payload.timeoutSec) || 1800) * 1000, 3_600_000));
        const taskId = `cdx-${crypto.randomUUID().slice(0, 8)}`;
        const nowIso = new Date().toISOString();

        if (effectiveMode === "desktop_relay") {
          const deliveryId = crypto.randomUUID();
          const attBlock = formatAttachmentsBlock(attachments, { target: "codex" });
          const takeoverHint = "\n\n[Agent Baton 提示] 若执行过程中需要用户登录、2FA、验证码、支付或人工决策，请先调用 MCP 工具 `bridge_mark_waiting_for_user`（说明原因和操作指引）再暂停等待用户；用户让你继续后完成任务并结束本轮，Stop hook 会自动回报发起端。";
          const relayBrief = `${attBlock ? `${prompt}\n\n${attBlock}` : prompt}${takeoverHint}`;
          const desktopPrompt = modelCheckOn ? appendModelCheckInstruction(relayBrief).text : relayBrief;
          const relayOnline = isCodexRelayOnline();

          await store.mutate((draft) => {
            draft.codexTasks[taskId] = {
              taskId,
              codexThreadId: null,
              title,
              cwd,
              mode: "desktop_relay",
              requires,
              requestedModel: model,
              reasoningEffort,
              modelCheck: modelCheckOn,
              observedModel: null,
              replyTarget,
              desktopOriginReplyTarget: replyTarget,
              deliveryId,
              status: relayOnline ? "relaying" : "waiting_for_desktop",
              awaitingReply: true,
              pauseNextStop: false,
              turnSeq: 1,
              lastDeliveredTurnSeq: 0,
              turnStartedAt: Date.now(),
              lastTranscriptPath: null,
              lastError: null,
              lastDeliveryError: null,
              lastReplySummary: null,
              pendingReplies: [],
              pendingAgyDeliveries: [],
              pendingCodexDeliveries: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            draft.codexRelayJobs[deliveryId] = {
              deliveryId,
              type: "create_thread",
              taskId,
              cwd,
              title,
              prompt: desktopPrompt,
              model,
              reasoningEffort,
              requires,
              attachments: attachments.map((a) => ({ path: a.path, kind: a.kind, sizeLabel: a.sizeLabel })),
              status: "pending",
              attempt: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
          });

          const relayWoken = wakeCodexRelayWaiter();
          const stopHook = await checkDesktopStopHook(cwd);
          return {
            taskId,
            deliveryId,
            codexThreadId: null,
            mode: "desktop_relay",
            requires,
            relayOnline,
            relayWoken,
            modelCheck: modelCheckOn,
            stopHook,
            ...(stopHook.trustStatus === "trusted" ? {} : {
              warnings: ["未确认 Agent Baton Stop hook 已受信任：完成回报依赖 rollout 兜底，可能延迟约 1–2 分钟。请在 Codex 中信任此 hook。"],
            }),
            ...(briefWarnings.length ? { briefWarnings } : {}),
            status: relayOnline ? "relaying" : "waiting_for_desktop",
            hint: relayOnline
              ? "Dispatched to Codex Desktop Relay. The native thread reports back via Stop hook or rollout fallback."
              : "Codex Desktop Relay is offline. Broker kept the requested Desktop dispatch mode. Open a Codex Desktop chat tab and type $baton-relay to claim this queued task.",
          };
        }

        // Persistent (non-ephemeral) `codex exec --json` mode: creates a real Codex thread persisted in state_5.sqlite.
        const attBlock = formatAttachmentsBlock(attachments, { target: "codex" });
        const briefText = attBlock ? `${prompt}\n\n${attBlock}` : prompt;
        const fullPrompt = modelCheckOn ? appendModelCheckInstruction(briefText).text : briefText;
        const outputPath = path.join(getStateDir(env), "codex-runs", `${taskId}-turn1.md`);

        const execTurnStartedAt = Date.now();
        inFlightCodexCreates += 1;
        let discoveredThreadId = null;
        let taskKey = taskId;
        let execRun;
        let bufferedEvents = [];
        try {
          execRun = launchCodexExec({
            prompt: fullPrompt,
            cwd,
            model,
            reasoningEffort,
            serviceTier,
            sandbox,
            attachments,
            outputPath,
            timeoutMs,
          });
          activeExecRuns.add(execRunKey(taskId, 1));
          discoveredThreadId = await execRun.threadIdPromise;
          taskKey = discoveredThreadId || taskId;
          await store.mutate((draft) => {
            draft.codexTasks[taskKey] = {
              taskId,
              codexThreadId: discoveredThreadId,
              title,
              cwd,
              mode: "exec",
              requires: [],
              requestedModel: model,
              reasoningEffort,
              serviceTier,
              sandbox,
              modelCheck: modelCheckOn,
              observedModel: null,
              replyTarget,
              outputPath,
              eventsPath: execRun.eventsPath || null,
              stderrPath: execRun.stderrPath || null,
              pid: execRun.pid || null,
              execTurnSeq: 1,
              status: "running",
              awaitingReply: true,
              pauseNextStop: false,
              turnSeq: 1,
              lastDeliveredTurnSeq: 0,
              seenTurnIds: [],
              turnStartedAt: execTurnStartedAt,
              lastTranscriptPath: null,
              lastError: null,
              lastDeliveryError: null,
              lastReplySummary: null,
              pendingReplies: [],
              pendingAgyDeliveries: [],
              pendingCodexDeliveries: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            };
          });
          if (discoveredThreadId) {
            bufferedEvents = drainUnmatchedCodexEvents(discoveredThreadId);
          }
        } finally {
          inFlightCodexCreates = Math.max(0, inFlightCodexCreates - 1);
        }

        void execRun.completion.then(async (res) => {
          const finalTid = res.threadId || discoveredThreadId || null;
          if (finalTid && finalTid !== taskKey) {
            await store.mutate((draft) => {
              if (draft.codexTasks[taskKey] && !draft.codexTasks[finalTid]) {
                draft.codexTasks[finalTid] = { ...draft.codexTasks[taskKey], codexThreadId: finalTid };
                delete draft.codexTasks[taskKey];
              }
            });
          }
          const lookupKey = finalTid || taskKey;
          const meta = finalTid ? await findCodexRollout(finalTid).catch(() => null) : null;
          await commitCodexTaskOutcome(lookupKey, {
            expectedTurnSeq: 1,
            outcome: res.outcome,
            replyContent: res.output || null,
            errorText: res.error || "",
            transcriptPath: meta?.rolloutPath || null,
          });
        }).catch((err) => {
          log(`Persistent codex exec completion error (${taskKey}): ${err?.message || err}`);
        }).finally(() => {
          activeExecRuns.delete(execRunKey(taskId, 1));
        });

        let earlyStop = null;
        if (bufferedEvents.length > 0 && discoveredThreadId) {
          earlyStop = await replayBufferedCodexEvents(discoveredThreadId, bufferedEvents);
        }

        return {
          taskId,
          codexThreadId: discoveredThreadId,
          mode: "exec",
          requires: [],
          title,
          cwd,
          requestedModel: model,
          reasoningEffort,
          serviceTier,
          modelCheck: modelCheckOn,
          ...(briefWarnings.length ? { briefWarnings } : {}),
          attachmentsCount: attachments.length,
          status: earlyStop?.outcome || "running",
          earlyStop,
        };
      }

      case "codex_send_message": {
        const codexThreadId = String(payload.codexThreadId || "").trim();
        const prompt = String(payload.prompt || "").trim();
        if (!codexThreadId) throw new Error("codexThreadId is required");
        if (!prompt) throw new Error("prompt is required");

        const originKind = payload.originKind === "agy"
          ? "agy"
          : (payload.originKind === "codex" ? "codex" : "claude");
        const originClaudeSid = String(payload.claudeSessionId || "").trim();
        const originAgyCid = String(payload.conversationId || "").trim();
        const originCodexTid = String(payload.originCodexThreadId || "").trim();
        let replyTarget = null;
        if (originKind === "claude" && originClaudeSid) replyTarget = claudeTarget(originClaudeSid);
        else if (originKind === "agy" && originAgyCid) replyTarget = { kind: "agy", conversationId: originAgyCid };
        else if (originKind === "codex" && originCodexTid) replyTarget = { kind: "codex", threadId: originCodexTid };
        else if (originClaudeSid) replyTarget = claudeTarget(originClaudeSid);
        else if (originAgyCid) replyTarget = { kind: "agy", conversationId: originAgyCid };

        return await withConversationSendLock(`codex:${codexThreadId}`, async () => {
          const existing = store.getCodexTask(codexThreadId);
          const meta = await findCodexRollout(codexThreadId).catch(() => null);
          const cwd = String(payload.cwd || existing?.cwd || meta?.cwd || process.cwd()).trim();
          // Validate attachments BEFORE mutating state.
          const attachments = prepareAttachments(payload.attachments, { cwd });
          const attBlock = formatAttachmentsBlock(attachments, { target: "codex" });
          const briefText = attBlock ? `${prompt}\n\n${attBlock}` : prompt;
          // Only a turn whose reply comes back can be checked.
          const modelCheckOn = payload.waitForReply !== false && resolveModelCheck(payload.modelCheck, env);
          const fullPrompt = modelCheckOn ? appendModelCheckInstruction(briefText).text : briefText;

          const requestedMode = String(payload.mode || "auto").trim().toLowerCase();
          if (!["auto", "desktop_relay", "exec", "queue"].includes(requestedMode)) {
            throw new Error(`Unsupported mode '${requestedMode}'. Use 'auto', 'desktop_relay', 'exec', or 'queue'.`);
          }
          const isDesktopThread = existing?.mode === "desktop_relay" || meta?.source === "vscode";
          const effectiveMode = requestedMode === "auto"
            ? (isDesktopThread ? "desktop_relay" : "exec")
            : requestedMode;
          const waitForReply = payload.waitForReply !== false;
          const model = payload.model ? String(payload.model).trim() : (existing?.requestedModel || null);
          const reasoningEffort = payload.reasoningEffort ? String(payload.reasoningEffort).trim() : (existing?.reasoningEffort || null);
          const serviceTier = normalizeCodexServiceTier(payload.serviceTier ?? (payload.fast === true ? "priority" : (existing?.serviceTier || "default")));
          const timeoutMs = Math.max(30_000, Math.min((Number(payload.timeoutSec) || 1800) * 1000, 3_600_000));
          const nowIso = new Date().toISOString();

          const reservation = await store.mutate((draft) => {
            const cur = draft.codexTasks[codexThreadId];
            if (cur) {
              if (cur.awaitingReply && (cur.status !== "waiting_for_user" || cur.pauseNextStop)) {
                throw new Error(`Codex thread ${codexThreadId} is busy awaiting a reply or pause confirmation (turn ${cur.turnSeq}). Wait for it to settle before sending another turn.`);
              }
              const previous = structuredClone(cur);
              // Pin which turn the current exec files belong to before the turn number moves on.
              if (cur.mode === "exec") cur.execTurnSeq = execTurnOf(cur) ?? 0;
              cur.turnSeq = (Number.isInteger(cur.turnSeq) ? cur.turnSeq : 0) + 1;
              cur.turnStartedAt = Date.now();
              cur.awaitingReply = waitForReply;
              cur.pauseNextStop = false;
              if (cur.mode === "desktop_relay" && !Object.hasOwn(cur, "desktopOriginReplyTarget")) {
                cur.desktopOriginReplyTarget = cur.replyTarget ?? null;
              }
              cur.codexSendDeliveryId = null;
              cur.status = effectiveMode === "desktop_relay" ? (isCodexRelayOnline() ? "relaying" : "waiting_for_desktop") : "running";
              cur.lastError = null;
              if (replyTarget) cur.replyTarget = structuredClone(replyTarget);
              if (model) cur.requestedModel = model;
              if (reasoningEffort) cur.reasoningEffort = reasoningEffort;
              cur.modelCheck = modelCheckOn;
              delete cur.lastModelCheck;
              cur.updatedAt = nowIso;
              return { existed: true, previous, turnSeq: cur.turnSeq, taskId: cur.taskId };
            }
            const taskId = `cdx-${crypto.randomUUID().slice(0, 8)}`;
            draft.codexTasks[codexThreadId] = {
              taskId,
              codexThreadId,
              title: meta?.title || `[Codex] ${codexThreadId.slice(0, 8)}`,
              cwd,
              mode: effectiveMode,
              requires: [],
              requestedModel: model,
              reasoningEffort,
              modelCheck: modelCheckOn,
              observedModel: meta?.model || null,
              replyTarget,
              ...(effectiveMode === "desktop_relay" ? { desktopOriginReplyTarget: replyTarget } : {}),
              status: effectiveMode === "desktop_relay" ? (isCodexRelayOnline() ? "relaying" : "waiting_for_desktop") : "running",
              awaitingReply: waitForReply,
              pauseNextStop: false,
              turnSeq: 1,
              lastDeliveredTurnSeq: 0,
              turnStartedAt: Date.now(),
              lastTranscriptPath: meta?.rolloutPath || null,
              lastError: null,
              lastDeliveryError: null,
              lastReplySummary: null,
              pendingReplies: [],
              pendingAgyDeliveries: [],
              pendingCodexDeliveries: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            return { existed: false, previous: null, turnSeq: 1, taskId };
          });

          const rollback = async () => {
            await store.mutate((draft) => {
              const cur = draft.codexTasks[codexThreadId];
              if (!cur || cur.turnSeq !== reservation.turnSeq) return;
              if (reservation.existed && reservation.previous) {
                draft.codexTasks[codexThreadId] = reservation.previous;
              } else {
                delete draft.codexTasks[codexThreadId];
              }
            });
          };

          if (effectiveMode === "desktop_relay") {
            const deliveryId = crypto.randomUUID();
            const relayOnline = isCodexRelayOnline();
            await store.mutate((draft) => {
              const current = draft.codexTasks[codexThreadId];
              if (current?.turnSeq === reservation.turnSeq) current.codexSendDeliveryId = deliveryId;
              draft.codexRelayJobs[deliveryId] = {
                deliveryId,
                type: "send_message",
                targetThreadId: codexThreadId,
                taskId: reservation.taskId,
                prompt: fullPrompt,
                attachments: attachments.map((a) => ({ path: a.path, kind: a.kind, sizeLabel: a.sizeLabel })),
                status: "pending",
                attempt: 0,
                createdAt: nowIso,
                updatedAt: nowIso,
              };
            });
            const relayWoken = wakeCodexRelayWaiter();
            return {
              codexThreadId,
              deliveryId,
              mode: "desktop_relay",
              turnSeq: reservation.turnSeq,
              relayOnline,
              relayWoken,
              modelCheck: modelCheckOn,
              status: relayOnline ? "relaying" : "waiting_for_desktop",
            };
          }

          if (effectiveMode === "queue") {
            const qRes = await queueCodexMessage(codexThreadId, fullPrompt, { resume: true });
            if (!qRes.ok) {
              await rollback();
              throw new Error(`codex queue failed (exit ${qRes.code}): ${qRes.stderr || qRes.stdout || "unknown error"}`);
            }
            return {
              codexThreadId,
              mode: "queue",
              turnSeq: reservation.turnSeq,
              queued: true,
              modelCheck: modelCheckOn,
              status: "running",
            };
          }

          // Exec resume mode
          const outputPath = path.join(getStateDir(env), "codex-runs", `${reservation.taskId}-turn${reservation.turnSeq}.md`);
          // Claim the turn for this Broker before its files are on record, then record the turn with all of its file paths
          // at once: a restart at any point reconciles this turn from this turn's files only, and never waits forever.
          const runKey = execRunKey(reservation.taskId, reservation.turnSeq);
          activeExecRuns.add(runKey);
          await store.mutate((draft) => {
            const cur = draft.codexTasks[codexThreadId];
            if (cur && cur.turnSeq === reservation.turnSeq) {
              const side = codexExecSidecarPaths(outputPath);
              cur.outputPath = outputPath;
              cur.eventsPath = side.eventsPath;
              cur.stderrPath = side.stderrPath;
              cur.execTurnSeq = reservation.turnSeq;
              cur.pid = null;
            }
          });
          let execRun;
          try {
            execRun = launchCodexExec({
              resumeThreadId: codexThreadId,
              modelProvider: readCodexSessionMeta(meta?.rolloutPath || existing?.lastTranscriptPath, codexThreadId)?.modelProvider,
              prompt: fullPrompt,
              cwd,
              model,
              reasoningEffort,
              serviceTier,
              attachments,
              outputPath,
              timeoutMs,
            });
          } catch (err) {
            activeExecRuns.delete(runKey);
            await rollback();
            throw err;
          }
          await store.mutate((draft) => {
            const cur = draft.codexTasks[codexThreadId];
            if (cur && cur.turnSeq === reservation.turnSeq) {
              cur.serviceTier = serviceTier;
              cur.execTurnSeq = reservation.turnSeq;
              cur.pid = execRun.pid || null;
              cur.eventsPath = execRun.eventsPath || null;
              cur.stderrPath = execRun.stderrPath || null;
            }
          });
          void execRun.completion.then(async (res) => {
            const latestMeta = await findCodexRollout(codexThreadId).catch(() => null);
            await commitCodexTaskOutcome(codexThreadId, {
              expectedTurnSeq: reservation.turnSeq,
              outcome: res.outcome,
              replyContent: res.output || null,
              errorText: res.error || "",
              transcriptPath: latestMeta?.rolloutPath || meta?.rolloutPath || null,
            });
          }).catch((err) => {
            log(`Codex resume completion error (${codexThreadId}): ${err?.message || err}`);
          }).finally(() => {
            activeExecRuns.delete(runKey);
          });

          return {
            codexThreadId,
            mode: "exec",
            turnSeq: reservation.turnSeq,
            modelCheck: modelCheckOn,
            status: "running",
          };
        });
      }

      case "codex_task_status": {
        const codexThreadId = payload.codexThreadId ? String(payload.codexThreadId).trim() : null;
        const taskId = payload.taskId ? String(payload.taskId).trim() : null;
        await store.mutate((draft) => {
          reconcileStaleRelayJobsInDraft(draft, Date.now());
        });
        if (!codexThreadId && !taskId) {
          const listed = store.listCodexTasks({ limit: Number(payload.limit) || 20 });
          // Running turns don't update the ledger for each request; their usage window stays open.
          const activeTurn = (t) => t.status === "running" || t.awaitingReply;
          const needsUsage = listed.filter((t) => t.codexThreadId && (!t.observedEffort || activeTurn(t)));
          const since = (t) => activeTurn(t) ? (t.turnStartedAt ?? toMs(t.createdAt)) : toMs(t.createdAt);
          let servedById = new Map();
          if (needsUsage.length > 0) {
            try {
              const scan = lookupServedUsage(needsUsage.map((t) => ({ id: t.codexThreadId, sinceMs: since(t) })));
              if (scan?.available) {
                servedById = new Map(needsUsage.map((t) => [
                  t.codexThreadId,
                  summarizeServedEntries(entriesForApp(scan.entries.get(t.codexThreadId) || [], "codex"), {
                    sinceMs: since(t), untilMs: activeTurn(t) ? null : toMs(t.updatedAt),
                  }),
                ]));
              }
            } catch (err) {
              log(`Served-model lookup for codex_task_status list failed: ${err?.message || err}`);
            }
          }
          return {
            codexRelayOnline: isCodexRelayOnline(),
            stopHook: codexHookCache?.result ?? null,
            tasks: listed.map((t) => {
              const observed = servedById.get(t.codexThreadId)?.primary;
              const useCurrent = activeTurn(t) && observed;
              return {
                taskId: t.taskId,
                codexThreadId: t.codexThreadId,
                title: t.title,
                mode: t.mode,
                requires: t.requires || [],
                codexProjectPath: t.codexProjectPath || null,
                status: t.status,
                awaitingReply: Boolean(t.awaitingReply),
                waitingReason: t.waitingReason || null,
                turnSeq: t.turnSeq || 1,
                requestedModel: t.requestedModel || null,
                requestedEffort: t.reasoningEffort || null,
                observedModel: useCurrent ? observed.served : (t.observedModel || observed?.served || null),
                observedEffort: useCurrent ? observed.effort : (t.observedEffort || observed?.effort || null),
                modelCheck: t.lastModelCheck?.verdict || null,
                updatedAt: t.updatedAt,
              };
            }),
          };
        }
        let task = codexThreadId ? store.getCodexTask(codexThreadId) : null;
        if (!task && taskId) {
          const allCodex = store.getSnapshot().codexTasks || {};
          task = allCodex[taskId]
            || Object.values(allCodex).find((x) => x?.taskId === taskId)
            || null;
        }
        const meta = (task?.codexThreadId || codexThreadId)
          ? await findCodexRollout(task?.codexThreadId || codexThreadId).catch(() => null)
          : null;
        if (!task && !meta) return { found: false, codexThreadId, taskId };

        // Actually served model/effort from the Magpie gateway log: latest turn and whole thread.
        const servedTid = task?.codexThreadId || codexThreadId || null;
        let servedModel = null;
        if (servedTid) {
          try {
            const createdMs = toMs(task?.createdAt);
            const scan = lookupServedUsage([{ id: servedTid, sinceMs: createdMs }]);
            if (scan?.available) {
              const entries = entriesForApp(scan.entries.get(servedTid) || [], "codex");
              const latestTurn = summarizeServedEntries(entries, {
                sinceMs: typeof task?.turnStartedAt === "number" ? task.turnStartedAt : createdMs,
                untilMs: task?.awaitingReply ? null : toMs(task?.updatedAt),
              });
              const allTurns = summarizeServedEntries(entries, { sinceMs: createdMs });
              servedModel = {
                source: scan.usagePath,
                latestTurn: {
                  turnSeq: task?.turnSeq || 1,
                  ...latestTurn,
                  description: describeServedModels(latestTurn, { requestedModel: task?.requestedModel || null, requestedEffort: task?.reasoningEffort || null }).text,
                },
                allTurns: {
                  ...allTurns,
                  description: describeServedModels(allTurns, { requestedModel: task?.requestedModel || null, requestedEffort: task?.reasoningEffort || null, scopeLabel: "全线程" }).text,
                },
              };
              const best = latestTurn.primary || allTurns.primary;
              if (task && best?.served && (!task.observedModel || !task.observedEffort)) {
                await store.mutate((draft) => {
                  const cur = Object.values(draft.codexTasks || {}).find((x) => x?.taskId === task.taskId);
                  if (!cur) return;
                  if (!cur.observedModel) cur.observedModel = best.served;
                  if (!cur.observedEffort) cur.observedEffort = best.effort || null;
                });
                task = { ...task, observedModel: task.observedModel || best.served, observedEffort: task.observedEffort || best.effort || null };
              }
              // The model check was made when the turn ended; the gateway may have logged the turn's last requests
              // after that. Redo it against this read so one status never says both "served X" and "no record".
              const stored = task?.lastModelCheck;
              if (stored && !task.awaitingReply && stored.turnSeq === (task.turnSeq || 1)) {
                const redone = buildModelCheck({
                  requestedModel: stored.requested?.model || null,
                  requestedEffort: stored.requested?.effort || null,
                  selfReport: stored.selfReport || null,
                  served: latestTurn,
                });
                const sameResult = (a, b) => JSON.stringify({ ...publicModelCheck(a), checkedAt: null })
                  === JSON.stringify({ ...publicModelCheck(b), checkedAt: null });
                if (!sameResult({ ...redone, turnSeq: stored.turnSeq }, stored)) {
                  const fresh = { ...redone, turnSeq: stored.turnSeq, checkedAt: new Date().toISOString() };
                  await store.mutate((draft) => {
                    const cur = Object.values(draft.codexTasks || {}).find((x) => x?.taskId === task.taskId);
                    if (cur?.lastModelCheck?.turnSeq === stored.turnSeq) cur.lastModelCheck = fresh;
                  });
                  task = { ...task, lastModelCheck: fresh };
                }
              }
            } else {
              servedModel = { source: scan?.usagePath || null, available: false };
            }
          } catch (err) {
            log(`Served-model lookup for codex_task_status failed: ${err?.message || err}`);
          }
        }
        return {
          found: true,
          codexRelayOnline: isCodexRelayOnline(),
          task: withPublicModelCheck(task),
          servedModel,
          rolloutMeta: meta,
        };
      }

      case "codex_read_thread": {
        const codexThreadId = String(payload.codexThreadId || "").trim();
        if (!codexThreadId) throw new Error("codexThreadId is required");
        const task = store.getCodexTask(codexThreadId);
        const meta = await findCodexRollout(codexThreadId).catch(() => null);
        const rp = meta?.rolloutPath || task?.lastTranscriptPath || null;
        if (!rp) return { found: false, codexThreadId, turns: [] };
        const parsed = readCodexTranscript(rp, {
          tailTurns: payload.tailTurns,
          maxCharsPerTurn: payload.maxCharsPerTurn,
        });
        return {
          found: parsed.exists,
          codexThreadId,
          title: meta?.title || task?.title || null,
          cwd: meta?.cwd || task?.cwd || null,
          source: meta?.source || task?.mode || null,
          model: meta?.model || task?.observedModel || task?.requestedModel || null,
          ...(task?.lastModelCheck ? { modelCheck: publicModelCheck(task.lastModelCheck) } : {}),
          rolloutPath: rp,
          totalTurns: parsed.totalTurns,
          turns: parsed.turns,
        };
      }

      case "codex_mark_waiting_for_user": {
        const codexThreadId = String(payload.codexThreadId || "").trim();
        const message = stopMessage(String(payload.message || ""), 2000);
        const reason = String(payload.reason || "human_takeover").trim();
        if (!codexThreadId) throw new Error("codexThreadId is required");
        if (!message) throw new Error("message is required");
        pruneUnmatchedStops();

        const update = await store.mutate((draft) => {
          const t = draft.codexTasks[codexThreadId];
          if (!t) {
            const hasInFlight = inFlightCodexCreates > 0
              || Object.values(draft.codexRelayJobs || {}).some((j) => j?.type === "create_thread" && (j.status === "pending" || j.status === "dispatched" || j.status === "needs_reconcile"));
            if (hasInFlight) {
              pushUnmatchedCodexEvent(codexThreadId, "wait", { reason, message });
              return { tracked: false, buffered: true };
            }
            return { tracked: false, buffered: false };
          }
          const nowIso = new Date().toISOString();
          t.status = "waiting_for_user";
          t.pauseNextStop = true;
          t.waitingReason = reason;
          t.waitingMessage = message;
          t.updatedAt = nowIso;

          const replyId = crypto.randomUUID();
          t.waitingNoticeId = replyId;
          const noticeText = [
            `[Codex 等待人工接管]`,
            `- 标题: ${t.title}`,
            `- Codex 线程ID: ${codexThreadId}`,
            `- 原因: ${reason}`,
            `- 通知ID: ${replyId}`,
            "",
            message.length <= 2000 ? message : `${previewPrefix(message, 2000)}\n\n... [仅为预览。用 codex_task_status({ codex_thread_id: ${JSON.stringify(codexThreadId)} }) 查询；仅当 task.waitingNoticeId 与本通知ID相同，task.waitingMessage 才是本条原文。否则状态已更新。]`,
            "",
            "（任务已暂停等待用户在 Codex 桌面端处理；无需重派，处理完成后 Codex 继续执行并会在最终结束时自动回传完整结果。）",
          ].join("\n");

          if (t.replyTarget?.kind === "claude" && t.replyTarget.sessionId) {
            const replyObj = {
              replyId,
              kind: "waiting_for_user",
              targetSessionId: t.replyTarget.sessionId,
              createdAt: nowIso,
              text: noticeText,
              summary: message.slice(0, 300),
            };
            if (!Array.isArray(t.pendingReplies)) t.pendingReplies = [];
            t.pendingReplies.push(replyObj);
            inFlightDeliveries.add(replyId);
            return { tracked: true, buffered: false, route: "claude", replyObj, title: t.title };
          }
          if (t.replyTarget?.kind === "agy" && t.replyTarget.conversationId) {
            const deliveryItem = {
              replyId,
              targetAgyConversationId: t.replyTarget.conversationId,
              messageText: noticeText,
              createdAt: nowIso,
            };
            if (!Array.isArray(t.pendingAgyDeliveries)) t.pendingAgyDeliveries = [];
            t.pendingAgyDeliveries.push(deliveryItem);
            return { tracked: true, buffered: false, route: "agy", deliveryItem, title: t.title };
          }
          return { tracked: true, buffered: false, route: "none", title: t.title };
        });

        if (!payload._skipSentinel) {
          fireSentinelAsync({
            event: "question",
            title: `Codex 等待人工接管：${update.title || codexThreadId.slice(0, 8)}`,
            body: `[${reason}] ${message.slice(0, 280)}`,
            force: true,
            idempotencyKey: `bridge-cdx-wait-${codexThreadId.slice(0, 8)}-${Date.now().toString(36)}`,
          });
        }

        let originDelivered = false;
        if (update.route === "claude") {
          const d = await deliverCodexReplyToClaude(codexThreadId, update.replyObj);
          originDelivered = Boolean(d.delivered);
        } else if (update.route === "agy") {
          const d = await deliverCodexReplyToAgy(codexThreadId, update.deliveryItem);
          originDelivered = Boolean(d.delivered);
        }

        return {
          codexThreadId,
          tracked: update.tracked,
          buffered: Boolean(update.buffered),
          status: "waiting_for_user",
          pauseNextStop: update.tracked || Boolean(update.buffered),
          originDelivered,
          notifiedSentinel: !payload._skipSentinel,
        };
      }

      case "codex_stop_event":
        return await processCodexStopEvent(payload);

      case "codex_relay_receive": {
        const relayThreadId = payload.relayThreadId ? String(payload.relayThreadId).trim() : null;
        const takeover = Boolean(payload.takeover);
        // Preserve Relay ownership across active processing (not only while a waiter is parked).
        if (!takeover && isCodexRelayOnline() && codexRelayThreadId && relayThreadId !== codexRelayThreadId) {
          const e = new Error(`Codex Desktop Relay is currently owned by thread ${codexRelayThreadId}. Pass takeover=true only if replacing a dead Relay tab.`);
          e.code = "RELAY_BUSY";
          throw e;
        }
        if (relayThreadId) {
          for (const existing of codexRelayWaiters) {
            if (existing.relayThreadId && existing.relayThreadId !== relayThreadId) {
              const e = new Error(`Another Codex Desktop Relay tab (${existing.relayThreadId}) is already actively listening.`);
              e.code = "RELAY_BUSY";
              throw e;
            }
          }
        }
        if (relayThreadId && relayThreadId !== codexRelayThreadId) {
          codexRelayThreadId = relayThreadId;
          codexRelayLastEmptyAt = null;
        }
        const repeatedEmpty = relayThreadId && codexRelayLastEmptyAt !== null
          && nowFn() - codexRelayLastEmptyAt <= CODEX_RELAY_EMPTY_RETRY_MS;
        const waitSec = codexRelayWaitSeconds(repeatedEmpty ? undefined : payload.waitSec);
        const maxJobs = Math.max(1, Math.min(Number(payload.maxJobs) || 5, 20));
        codexRelayLastSeenAt = Date.now();
        const recordReceived = (jobs) => {
          if (relayThreadId && relayThreadId === codexRelayThreadId && !meta?.signal?.aborted) {
            codexRelayLastEmptyAt = jobs.length > 0 ? null : nowFn();
          }
          return jobs;
        };
        const immediate = await claimPendingRelayJobs({ maxJobs, relayThreadId });
        if (immediate.length > 0 || waitSec <= 0) {
          return { relayOnline: true, jobs: recordReceived(immediate), timedOut: false };
        }

        return await new Promise((resolve) => {
          let settled = false;
          const cleanupAbort = () => {
            if (meta?.signal && onAbort) {
              try { meta.signal.removeEventListener("abort", onAbort); } catch {}
            }
          };
          const waiter = {
            relayThreadId,
            timer: null,
            wake: async () => {
              if (settled) return;
              settled = true;
              cleanupAbort();
              codexRelayLastSeenAt = Date.now();
              try {
                const jobs = await claimPendingRelayJobs({ maxJobs, relayThreadId });
                resolve({ relayOnline: true, jobs: recordReceived(jobs), timedOut: false });
              } catch (err) {
                resolve({ relayOnline: true, jobs: recordReceived([]), error: err?.message || String(err) });
              }
            },
            cancel: () => {
              if (settled) return;
              settled = true;
              cleanupAbort();
              resolve({ relayOnline: false, jobs: [], shuttingDown: true });
            },
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            codexRelayWaiters.delete(waiter);
            clearTimeout(waiter.timer);
            if (!relayThreadId || codexRelayThreadId === relayThreadId) {
              codexRelayLastSeenAt = 0;
              codexRelayThreadId = null;
              codexRelayLastEmptyAt = null;
            }
            resolve({ relayOnline: false, jobs: [], disconnected: true });
          };
          if (meta?.signal) {
            if (meta.signal.aborted) {
              onAbort();
              return;
            }
            meta.signal.addEventListener("abort", onAbort, { once: true });
          }
          waiter.timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            codexRelayWaiters.delete(waiter);
            codexRelayLastSeenAt = Date.now();
            resolve({ relayOnline: true, jobs: recordReceived([]), timedOut: true });
          }, waitSec * 1000);
          codexRelayWaiters.add(waiter);

          // Race guard: if a job was enqueued while initial claimPendingRelayJobs was awaiting, wake immediately.
          const snap = store.getSnapshot();
          const hasPendingNow = Object.values(snap.codexRelayJobs || {}).some((j) => j?.status === "pending");
          if (hasPendingNow && !settled) {
            codexRelayWaiters.delete(waiter);
            clearTimeout(waiter.timer);
            void waiter.wake();
          }
        });
      }

      case "codex_relay_ack": {
        const deliveryId = String(payload.deliveryId || "").trim();
        if (!deliveryId) throw new Error("deliveryId is required");
        const ok = payload.ok !== false;
        const retry = Boolean(payload.retry);
        const callerRelayThreadId = payload.relayThreadId ? String(payload.relayThreadId).trim() : null;
        const codexThreadId = payload.codexThreadId ? String(payload.codexThreadId).trim() : null;
        const codexProjectPath = typeof payload.codexProjectPath === "string" ? payload.codexProjectPath.trim() : null;
        const errorText = payload.error ? String(payload.error).trim() : null;
        codexRelayLastSeenAt = Date.now();

        let bufferedEvents = [];
        const ackOutcome = await store.mutate((draft) => {
          const job = draft.codexRelayJobs[deliveryId];
          if (!job) throw new Error(`Unknown Codex relay deliveryId: ${deliveryId}`);
          if (job.status === "claimed_by_poll" || job.status === "acked_by_poll" || (job.status === "needs_reconcile" && job.consumer === "poll")) {
            const e = new Error(`Relay job ${deliveryId} is owned/acked by poll consumer.`);
            e.code = "RELAY_CONSUMER_CONFLICT";
            throw e;
          }
          if (job.status !== "dispatched" && job.status !== "needs_reconcile") {
            throw new Error(`Relay job ${deliveryId} is in terminal/unclaimed status '${job.status}'.`);
          }
          if (job.relayThreadId && callerRelayThreadId !== job.relayThreadId && !(job.status === "needs_reconcile" && payload.forceReconcile === true)) {
            const e = new Error(`Relay job ${deliveryId} belongs to relay thread ${job.relayThreadId}, not ${callerRelayThreadId || "(anonymous)"}.`);
            e.code = "RELAY_OWNER_MISMATCH";
            throw e;
          }
          const nowIso = new Date().toISOString();

          // Explicit operator/relay re-queue ONLY when confirmed not executed on a needs_reconcile job.
          if (!ok && retry && job.status === "needs_reconcile") {
            job.status = "pending";
            job.consumer = null;
            job.claimedBy = null;
            job.relayThreadId = null;
            job.dispatchedAtMs = null;
            job.updatedAt = nowIso;
            if (job.type === "create_thread" && job.taskId && draft.codexTasks[job.taskId]) {
              draft.codexTasks[job.taskId].status = "waiting_for_desktop";
              draft.codexTasks[job.taskId].updatedAt = nowIso;
            }
            return { type: job.type, ok: false, requeued: true, deliveryId };
          }

          if (job.type === "create_thread") {
            if (ok) {
              if (!codexThreadId) throw new Error("codexThreadId is required when acking create_thread with ok=true");
              job.status = "completed";
              job.codexThreadId = codexThreadId;
              job.completedAt = nowIso;
              job.updatedAt = nowIso;

              const pendingTask = draft.codexTasks[job.taskId];
              if (pendingTask) {
                delete draft.codexTasks[job.taskId];
                pendingTask.codexThreadId = codexThreadId;
                if (codexProjectPath) pendingTask.codexProjectPath = codexProjectPath;
                pendingTask.status = "running";
                pendingTask.awaitingReply = true;
                pendingTask.updatedAt = nowIso;
                draft.codexTasks[codexThreadId] = pendingTask;
              }
              bufferedEvents = drainUnmatchedCodexEvents(codexThreadId);
              return { type: job.type, ok: true, deliveryId, taskId: job.taskId, codexThreadId };
            }
            job.status = "error";
            job.error = errorText || "create_thread_failed";
            job.completedAt = nowIso;
            job.updatedAt = nowIso;
            return { type: job.type, ok: false, deliveryId, failTaskKey: job.taskId, error: job.error };
          }

          if (job.type === "send_message") {
            if (ok) {
              job.status = "completed";
              job.completedAt = nowIso;
              job.updatedAt = nowIso;
              const t = draft.codexTasks[job.targetThreadId];
              if (t && ["relaying", "waiting_for_desktop", "needs_reconcile"].includes(t.status)) {
                t.status = "running";
                t.updatedAt = nowIso;
              }
              return { type: job.type, ok: true, deliveryId, codexThreadId: job.targetThreadId };
            }
            job.status = "error";
            job.error = errorText || "send_message_failed";
            job.completedAt = nowIso;
            job.updatedAt = nowIso;
            return { type: job.type, ok: false, deliveryId, failTaskKey: job.targetThreadId, error: job.error };
          }

          // type === "deliver_reply"
          if (ok) {
            job.status = "completed";
            job.completedAt = nowIso;
            job.updatedAt = nowIso;
            const cleared = removeCodexPendingByReplyId(draft, new Set([deliveryId]));
            return { type: job.type, ok: true, deliveryId, clearedPendingCount: cleared };
          }
          job.status = "error";
          job.error = errorText || "deliver_reply_failed";
          if (job.sourceKind === "codex") {
            const task = draft.codexTasks[job.sourceId];
            if (task?.lastReplyId === deliveryId) task.lastDeliveryError = job.error;
          }
          job.completedAt = nowIso;
          job.updatedAt = nowIso;
          return { type: job.type, ok: false, deliveryId, error: job.error };
        });

        if (ackOutcome.type === "create_thread" && ackOutcome.ok) {
          const meta = await findCodexRollout(codexThreadId).catch(() => null);
          await recordCodexProjectPath(codexThreadId, meta?.rolloutPath);
        }
        if (ackOutcome.requeued) {
          wakeCodexRelayWaiter();
        }
        if (ackOutcome.failTaskKey) {
          await commitCodexTaskOutcome(ackOutcome.failTaskKey, {
            outcome: "error",
            errorText: `Codex Desktop Relay ${ackOutcome.type} failed: ${ackOutcome.error}`,
          });
        }

        // Replay ALL buffered pre-bind events in exact FIFO arrival order (e.g. wait -> pause Stop -> final Stop)!
        let earlyStop = null;
        if (bufferedEvents.length > 0 && codexThreadId) {
          earlyStop = await replayBufferedCodexEvents(codexThreadId, bufferedEvents);
        }

        return { ...ackOutcome, earlyStop };
      }

      case "codex_peek_pending": {
        const threadId = String(payload.codexThreadId || "").trim();
        if (!threadId) return { replies: [], remaining: 0 };
        const limit = Math.max(1, Math.min(Number(payload.limit) || 10, 50));
        const maxBytes = Math.max(4096, Math.min(Number(payload.maxBytes) || 512 * 1024, 2 * 1024 * 1024));
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        return await store.mutate((draft) => {
          reconcileStaleRelayJobsInDraft(draft, nowMs);
          // Treat any dispatched/needs_reconcile/completed job whose consumer !== "poll" as Relay-owned (covers legacy pre-consumer records too!).
          const isOwnedByRelay = (replyId) => {
            const j = draft.codexRelayJobs?.[replyId];
            if (!j) return false;
            return j.consumer !== "poll" && (j.status === "dispatched" || j.status === "needs_reconcile" || j.status === "completed");
          };
          const all = [];
          for (const t of Object.values(draft.tasks || {})) {
            if (!Array.isArray(t.pendingCodexDeliveries)) continue;
            for (const r of t.pendingCodexDeliveries) {
              if (r.targetThreadId !== threadId || isOwnedByRelay(r.replyId)) continue;
              all.push({ sourceKind: "agy", conversationId: t.conversationId, title: t.title, ...structuredClone(r) });
            }
          }
          for (const ct of Object.values(draft.claudeTasks || {})) {
            if (!Array.isArray(ct.pendingCodexDeliveries)) continue;
            for (const r of ct.pendingCodexDeliveries) {
              if (r.targetThreadId !== threadId || isOwnedByRelay(r.replyId)) continue;
              all.push({ sourceKind: "claude", claudeSessionId: ct.claudeSessionId, title: ct.title, ...structuredClone(r) });
            }
          }
          for (const xt of Object.values(draft.codexTasks || {})) {
            if (!Array.isArray(xt.pendingCodexDeliveries)) continue;
            for (const r of xt.pendingCodexDeliveries) {
              if (r.targetThreadId !== threadId || isOwnedByRelay(r.replyId)) continue;
              all.push({ sourceKind: "codex", codexThreadId: xt.codexThreadId || xt.taskId, title: xt.title, ...structuredClone(r) });
            }
          }
          for (const c of Object.values(draft.councils || {})) {
            const r = c?.pendingCodexDelivery;
            if (!r || r.targetThreadId !== threadId || isOwnedByRelay(r.replyId)) continue;
            all.push({ sourceKind: "council", councilId: c.councilId, title: r.title, ...structuredClone(r) });
          }
          all.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

          const batch = [];
          let bytes = 0;
          for (const item of all) {
            if (batch.length >= limit) break;
            const sz = Buffer.byteLength(JSON.stringify(item), "utf8");
            if (batch.length > 0 && bytes + sz > maxBytes) break;
            batch.push(item);
            bytes += sz;
            // Atomically claim lease on codexRelayJobs so Relay cannot simultaneously claim the same replyId!
            const j = draft.codexRelayJobs?.[item.replyId];
            if (j && (j.status === "pending" || j.status === "claimed_by_poll" || (j.status === "needs_reconcile" && j.consumer === "poll"))) {
              j.status = "claimed_by_poll";
              j.consumer = "poll";
              j.claimedBy = threadId;
              j.pollClaimedAtMs = nowMs;
              j.updatedAt = nowIso;
            }
          }
          return { replies: batch, remaining: all.length - batch.length };
        });
      }

      case "codex_ack_pending": {
        const threadId = String(payload.codexThreadId || "").trim();
        const ids = new Set(Array.isArray(payload.replyIds) ? payload.replyIds.filter((x) => typeof x === "string" && x) : []);
        if (!threadId || ids.size === 0) return { acked: 0 };
        const acked = await store.mutate((draft) => {
          const canPollAck = (replyId) => {
            const j = draft.codexRelayJobs?.[replyId];
            if (!j) return true;
            if (j.consumer !== "poll" && (j.status === "dispatched" || j.status === "needs_reconcile")) return false;
            return true;
          };
          const ownedIds = new Set();
          for (const t of Object.values(draft.tasks || {})) {
            for (const r of (t.pendingCodexDeliveries || [])) {
              if (ids.has(r.replyId) && r.targetThreadId === threadId && canPollAck(r.replyId)) ownedIds.add(r.replyId);
            }
          }
          for (const ct of Object.values(draft.claudeTasks || {})) {
            for (const r of (ct.pendingCodexDeliveries || [])) {
              if (ids.has(r.replyId) && r.targetThreadId === threadId && canPollAck(r.replyId)) ownedIds.add(r.replyId);
            }
          }
          for (const xt of Object.values(draft.codexTasks || {})) {
            for (const r of (xt.pendingCodexDeliveries || [])) {
              if (ids.has(r.replyId) && r.targetThreadId === threadId && canPollAck(r.replyId)) ownedIds.add(r.replyId);
            }
          }
          for (const c of Object.values(draft.councils || {})) {
            if (c?.pendingCodexDelivery && ids.has(c.pendingCodexDelivery.replyId) && c.pendingCodexDelivery.targetThreadId === threadId && canPollAck(c.pendingCodexDelivery.replyId)) {
              ownedIds.add(c.pendingCodexDelivery.replyId);
            }
          }
          const count = removeCodexPendingByReplyId(draft, ownedIds);
          const nowIso = new Date().toISOString();
          for (const id of ownedIds) {
            const j = draft.codexRelayJobs?.[id];
            if (j && j.type === "deliver_reply") {
              j.status = "acked_by_poll";
              j.consumer = "poll";
              j.claimedBy = threadId;
              j.completedAt = nowIso;
              j.updatedAt = nowIso;
            }
          }
          return count;
        });
        return { acked };
      }

      case "hygiene_overview": {
        const limit = Math.max(1, Math.min(Number(payload.limitPerSource) || 20, 60));
        const includeArchived = Boolean(payload.includeArchived);
        let antigravity = { available: true, conversations: [] };
        try {
          const agyRes = await handleAction("list_conversations", {
            projectId: payload.projectId,
            projectName: payload.projectName,
            includeArchived,
            limit,
          });
          antigravity = { available: true, total: agyRes.total, conversations: agyRes.conversations };
        } catch (err) {
          antigravity = { available: false, error: err?.message || String(err), conversations: [] };
        }

        const liveClaude = listClaudeSessions();
        const liveSet = new Set(liveClaude.map((s) => s.sessionId));
        const trackedClaude = store.listClaudeTasks({ limit }).map((t) => ({
          claudeSessionId: t.claudeSessionId,
          title: t.title,
          mode: t.mode,
          status: t.status,
          awaitingReply: Boolean(t.awaitingReply),
          isLive: liveSet.has(t.claudeSessionId),
          originAgyConversationId: t.originAgyConversationId,
          originCodexThreadId: t.originCodexThreadId || null,
          updatedAt: t.updatedAt,
        }));

        const codex = await listCodex({ includeArchived, limit });
        const trackedCodex = store.listCodexTasks({ limit }).map((t) => ({
          taskId: t.taskId,
          codexThreadId: t.codexThreadId,
          title: t.title,
          mode: t.mode,
          requires: t.requires || [],
          status: t.status,
          awaitingReply: Boolean(t.awaitingReply),
          updatedAt: t.updatedAt,
        }));
        const councils = store.listCouncils({ limit }).map((c) => ({
          councilId: c.councilId,
          topic: c.topic,
          status: c.status,
          memberCount: c.members.length,
          reportPath: c.reportPath,
          createdAt: c.createdAt,
        }));

        return {
          antigravity,
          claude: {
            liveSessions: liveClaude.map((s) => ({
              sessionId: s.sessionId,
              name: s.name,
              cwd: s.cwd,
              status: s.status,
              entrypoint: s.entrypoint,
              isDesktop: isDesktopClaudeSession(s),
            })),
            trackedReverseTasks: trackedClaude,
          },
          codex: {
            ...codex,
            relayOnline: isCodexRelayOnline(),
            trackedTasks: trackedCodex,
          },
          councils,
        };
      }

      case "hygiene_cleanup": {
        const agyArchiveIds = Array.isArray(payload.agyArchiveIds) ? payload.agyArchiveIds : [];
        const agyDeleteIds = Array.isArray(payload.agyDeleteIds) ? payload.agyDeleteIds : [];
        const codexArchiveIds = Array.isArray(payload.codexArchiveIds) ? payload.codexArchiveIds : [];
        const codexDeleteIds = Array.isArray(payload.codexDeleteIds) ? payload.codexDeleteIds : [];
        const pruneClaudeTaskIds = Array.isArray(payload.pruneClaudeTaskIds)
          ? [...new Set(payload.pruneClaudeTaskIds.map((x) => String(x || "").trim()).filter(Boolean))]
          : [];
        const pruneCodexTaskIds = Array.isArray(payload.pruneCodexTaskIds)
          ? [...new Set(payload.pruneCodexTaskIds.map((x) => String(x || "").trim()).filter(Boolean))]
          : [];
        const pruneCouncilIds = Array.isArray(payload.pruneCouncilIds)
          ? [...new Set(payload.pruneCouncilIds.map((x) => String(x || "").trim()).filter(Boolean))]
          : [];

        const out = {};
        if (agyArchiveIds.length > 0) {
          out.agyArchived = await handleAction("archive_task", { conversationIds: agyArchiveIds, archived: true });
        }
        if (agyDeleteIds.length > 0) {
          out.agyDeleted = await handleAction("delete_task", { conversationIds: agyDeleteIds });
        }
        if (codexArchiveIds.length > 0) {
          const results = [];
          const archivedOkIds = [];
          for (const id of [...new Set(codexArchiveIds.map((x) => String(x || "").trim()).filter(Boolean))]) {
            try {
              await archiveCodex(id);
              archivedOkIds.push(id);
              results.push({ threadId: id, ok: true, archived: true });
            } catch (err) {
              results.push({ threadId: id, ok: false, error: err?.message || String(err) });
            }
          }
          if (archivedOkIds.length > 0) {
            await store.mutate((draft) => {
              const nowIso = new Date().toISOString();
              for (const id of archivedOkIds) {
                if (draft.codexTasks[id]) {
                  draft.codexTasks[id].archived = true;
                  draft.codexTasks[id].status = "archived";
                  draft.codexTasks[id].updatedAt = nowIso;
                }
              }
            });
          }
          out.codexArchived = {
            succeededCount: results.filter((r) => r.ok).length,
            failedCount: results.filter((r) => !r.ok).length,
            results,
          };
        }
        if (codexDeleteIds.length > 0) {
          const results = [];
          const deletedOkIds = [];
          for (const id of [...new Set(codexDeleteIds.map((x) => String(x || "").trim()).filter(Boolean))]) {
            try {
              await deleteCodex(id);
              deletedOkIds.push(id);
              results.push({ threadId: id, ok: true, deleted: true });
            } catch (err) {
              results.push({ threadId: id, ok: false, error: err?.message || String(err) });
            }
          }
          if (deletedOkIds.length > 0) {
            await store.mutate((draft) => {
              for (const id of deletedOkIds) {
                if (draft.codexTasks[id]) delete draft.codexTasks[id];
              }
            });
          }
          out.codexDeleted = {
            succeededCount: results.filter((r) => r.ok).length,
            failedCount: results.filter((r) => !r.ok).length,
            results,
          };
        }
        if (pruneClaudeTaskIds.length > 0 || pruneCodexTaskIds.length > 0 || pruneCouncilIds.length > 0) {
          const pruned = await store.mutate((draft) => {
            const removedClaude = [];
            const removedCodex = [];
            const removedCouncils = [];
            for (const sid of pruneClaudeTaskIds) {
              if (draft.claudeTasks[sid]) {
                delete draft.claudeTasks[sid];
                removedClaude.push(sid);
              }
            }
            for (const tid of pruneCodexTaskIds) {
              if (draft.codexTasks[tid]) {
                delete draft.codexTasks[tid];
                removedCodex.push(tid);
              } else {
                for (const [k, v] of Object.entries(draft.codexTasks || {})) {
                  if (v?.taskId === tid) {
                    delete draft.codexTasks[k];
                    removedCodex.push(tid);
                    break;
                  }
                }
              }
            }
            for (const cid of pruneCouncilIds) {
              if (draft.councils[cid]) {
                delete draft.councils[cid];
                removedCouncils.push(cid);
              }
            }
            return { removedClaude, removedCodex, removedCouncils };
          });
          if (pruneClaudeTaskIds.length > 0) out.prunedClaudeTasks = pruned.removedClaude;
          if (pruneCodexTaskIds.length > 0) out.prunedCodexTasks = pruned.removedCodex;
          if (pruneCouncilIds.length > 0) out.prunedCouncils = pruned.removedCouncils;
        }
        return out;
      }

      default:
        throw new Error(`Unknown bridge action: ${action}`);
    }
  }

  return {
    handleAction,
    replaySpooledStops,
    closeWaiters: () => {
      closeAllCodexRelayWaiters();
      stopMaintenance();
    },
    store,
    runMaintenanceTick,
    startMaintenance,
    stopMaintenance,
  };
}

export async function startBridgeServer({
  pipePath = getBridgePipePath(),
  controller = createBridgeController(),
  log = (msg) => process.stderr.write(`[agent-baton-broker] ${msg}\n`),
} = {}) {
  if (process.platform !== "win32") {
    fs.mkdirSync(path.dirname(pipePath), { recursive: true });
    try { fs.unlinkSync(pipePath); } catch {}
  }

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    let responded = false;
    const reqAbort = new AbortController();

    const reply = (obj) => {
      if (responded || socket.destroyed) return;
      responded = true;
      try {
        socket.end(JSON.stringify(obj) + "\n");
      } catch {}
    };

    socket.once("close", () => {
      if (!responded) {
        try { reqAbort.abort(); } catch {}
      }
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_IPC_BYTES) {
        reply({ ok: false, error: "Request exceeds size limit" });
        socket.destroy();
        return;
      }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8");
      let req;
      try {
        req = JSON.parse(line);
      } catch (err) {
        reply({ ok: false, error: `Invalid JSON: ${err.message}` });
        return;
      }
      void controller.handleAction(req.action, req.payload, { signal: reqAbort.signal })
        .then((result) => reply({ ok: true, result }))
        .catch((err) => reply({ ok: false, error: err?.message || String(err), code: err?.code || null }));
    });

    socket.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipePath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  log(`Broker listening on ${pipePath}`);
  if (typeof controller.replaySpooledStops === "function") {
    const replayed = await controller.replaySpooledStops().catch((err) => {
      log(`Spool replay error: ${err.message}`);
      return 0;
    });
    if (replayed > 0) log(`Replayed ${replayed} spooled Stop event(s)`);
  }
  if (typeof controller.startMaintenance === "function" && controller.startMaintenance()) {
    log("Maintenance tick enabled (redelivery, relay expiry, exec reconcile)");
  }

  return {
    server,
    pipePath,
    close: () => {
      try { controller.closeWaiters?.(); } catch {}
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
