// Transcript tooling for main-controller handoffs:
// - full-conversation "skeleton" export (user inputs verbatim + controller prose, no tool output / thinking)
//   for Antigravity, Claude Code and Codex logs;
// - full-text search over raw Antigravity logs (including tool output);
// - served model / effort lookup from the Magpie gateway usage log;
// - handoff appendix (raw log path, skeleton path, two-item checklist).
import fs from "node:fs";
import path from "node:path";
import {
  findClaudeMemoryDir,
  formatAgyToolCalls,
  getHomeDir,
  getStateDir,
  isMissingLocalEntry,
  resolveProjectHandoffPath,
  splitAgyUserInput,
} from "./protocol.mjs";
import { isCodexSystemBoilerplate } from "./codex-hygiene.mjs";

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export function toMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

const pad2 = (n) => String(n).padStart(2, "0");

// Beijing time (UTC+8, no DST) independent of the host time zone.
export function formatBeijingTime(value, { style = "full" } = {}) {
  const ms = toMs(value);
  if (ms === null) return "时间未知";
  const d = new Date(ms + BEIJING_OFFSET_MS);
  const ymd = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const hms = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  if (style === "time") return hms;
  if (style === "date") return ymd;
  if (style === "short") return `${ymd.slice(5)} ${hms.slice(0, 5)}`;
  return `${ymd} ${hms}`;
}

export function formatCharCount(n) {
  const v = Number(n) || 0;
  return v >= 10000 ? `约 ${(v / 10000).toFixed(1)} 万字` : `${v} 字`;
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(2)} MB`;
}

function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(Math.trunc(n), hi));
}

function readJsonlRecords(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const records = [];
  let lineNo = 0;
  for (const line of raw.split(/\r?\n/)) {
    lineNo += 1;
    if (!line.trim()) continue;
    try {
      records.push({ lineNo, obj: JSON.parse(line) });
    } catch {}
  }
  return records;
}

function writeTextFileAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, text, "utf8");
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

function safeFileId(id) {
  return String(id || "unknown").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120) || "unknown";
}

export function defaultSkeletonPath(kind, id, env = process.env) {
  return path.join(getStateDir(env), "transcripts", `${kind}-${safeFileId(id)}.skeleton.md`);
}

// Caller-supplied output paths must be absolute .md files and never the raw log itself.
export function resolveSkeletonOutputPath(kind, id, outputPath, { env = process.env, rawPath = null } = {}) {
  if (outputPath === undefined || outputPath === null || String(outputPath).trim() === "") {
    return defaultSkeletonPath(kind, id, env);
  }
  const p = String(outputPath).trim();
  if (!path.isAbsolute(p)) throw new Error(`output_path must be an absolute path: ${p}`);
  if (!/\.md$/i.test(p)) throw new Error(`output_path must end with .md: ${p}`);
  const abs = path.resolve(p);
  if (rawPath && path.resolve(rawPath).toLowerCase() === abs.toLowerCase()) {
    throw new Error("output_path must not overwrite the raw transcript.");
  }
  return abs;
}

const BRIDGE_LABEL_RE = /任务回报|交棒|接棒|接管|补同步|补投递|中途提问|阶段同步|反向派发|评审|工作区说明|等待人工接管|→/;

// Messages that arrive as "user" input but were written by the bridge or by the previous controller
// (task reports, handoff briefs, re-homed deliveries, cross-session messages).
export function classifyBridgeMessage(text) {
  const t = String(text || "").trimStart();
  if (!t) return null;
  if (/^Another Claude session sent a message/.test(t) || t.startsWith("<cross-session-message")) return "跨会话消息";
  const m = /^[[【]([^\]】\n]{1,80})[\]】]/.exec(t);
  if (m && BRIDGE_LABEL_RE.test(m[1])) {
    const label = m[1].trim();
    return label.length > 40 ? `${label.slice(0, 40)}…` : label;
  }
  return null;
}

function newRange() {
  return { firstMs: null, lastMs: null, firstRef: null, lastRef: null };
}

function trackRange(range, ms, ref) {
  if (ms !== null) {
    if (range.firstMs === null || ms < range.firstMs) range.firstMs = ms;
    if (range.lastMs === null || ms > range.lastMs) range.lastMs = ms;
  }
  if (ref !== null && ref !== undefined) {
    if (range.firstRef === null) range.firstRef = ref;
    range.lastRef = ref;
  }
}

function renderSkeletonMarkdown({ titleLine, metaLines, entries }) {
  const out = [titleLine, "", ...metaLines, "", "---", ""];
  let lastDate = null;
  let headingSeen = false;
  for (const e of entries) {
    const dateKey = e.ms === null ? null : formatBeijingTime(e.ms, { style: "date" });
    if (e.kind === "assistant") {
      let when = "";
      if (e.ms !== null) {
        when = dateKey !== lastDate
          ? ` · ${formatBeijingTime(e.ms, { style: "date" }).slice(5)} ${formatBeijingTime(e.ms, { style: "time" })}`
          : ` · ${formatBeijingTime(e.ms, { style: "time" })}`;
      }
      out.push(`**主控 ${e.ref}${when}${e.extra ? ` · ${e.extra}` : ""}**`, "", e.text, "");
    } else {
      if (headingSeen) out.push("---", "");
      const head = e.kind === "user" ? "用户" : `非用户原话（${e.label}）`;
      out.push(`## ${head} · ${e.ref} · ${formatBeijingTime(e.ms)}`, "", e.text || "（无正文）", "");
      if (e.metadata) {
        out.push("> 随消息附带（引用、附件、提及）：");
        for (const l of e.metadata.split(/\r?\n/)) out.push(l ? `> ${l}` : ">");
        out.push("");
      }
      headingSeen = true;
    }
    if (dateKey) lastDate = dateKey;
  }
  return out.join("\n");
}

function summarizeOmitted(omitted, names) {
  const parts = [];
  for (const [key, count] of Object.entries(omitted)) {
    if (!count) continue;
    parts.push(`${names[key] || key} ${count} 条`);
  }
  return parts.length > 0 ? parts.join("、") : "无";
}

function finishSkeleton({ outPath, markdown, stats, range, rawPath, rawBytes, recordCount, omitted }) {
  writeTextFileAtomic(outPath, markdown);
  return {
    path: outPath,
    chars: markdown.length,
    contentChars: stats.userChars + stats.assistantChars,
    userChars: stats.userChars,
    assistantChars: stats.assistantChars,
    userCount: stats.userCount,
    nonUserCount: stats.nonUserCount,
    assistantCount: stats.assistantCount,
    omitted,
    rawTranscriptPath: rawPath,
    rawBytes,
    recordCount,
    firstRef: range.firstRef,
    lastRef: range.lastRef,
    startedAt: range.firstMs === null ? null : new Date(range.firstMs).toISOString(),
    endedAt: range.lastMs === null ? null : new Date(range.lastMs).toISOString(),
    startedAtBeijing: range.firstMs === null ? null : formatBeijingTime(range.firstMs),
    endedAtBeijing: range.lastMs === null ? null : formatBeijingTime(range.lastMs),
  };
}

const AGY_OMITTED_NAMES = {
  GENERIC: "工具输出",
  SYSTEM_MESSAGE: "系统消息",
  CHECKPOINT: "上下文压缩摘要",
  ERROR_MESSAGE: "报错",
  toolOnlyResponses: "只有工具调用、没有正文的主控步骤",
};

export function exportAgySkeleton(transcriptPath, { conversationId = null, title = null, outputPath = null, env = process.env, nowMs = Date.now() } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    throw new Error(`Antigravity transcript not found: ${transcriptPath || "(none)"}`);
  }
  const outPath = outputPath || defaultSkeletonPath("agy", conversationId || path.basename(path.dirname(path.dirname(path.dirname(transcriptPath)))), env);
  const rawBytes = fs.statSync(transcriptPath).size;
  const records = readJsonlRecords(transcriptPath);
  const stats = { userCount: 0, nonUserCount: 0, assistantCount: 0, userChars: 0, assistantChars: 0 };
  const range = newRange();
  const omitted = {};
  const entries = [];
  for (const { obj } of records) {
    const ms = toMs(obj.created_at);
    const step = Number.isInteger(obj.step_index) ? obj.step_index : null;
    trackRange(range, ms, step);
    if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
      const parts = splitAgyUserInput(obj.content);
      const text = [parts.request, parts.rest].filter(Boolean).join("\n\n");
      const label = classifyBridgeMessage(parts.request || parts.rest);
      entries.push({ kind: label ? "other" : "user", label, ref: `step ${step ?? "?"}`, ms, text, metadata: parts.metadata });
      stats.userCount += 1;
      if (label) stats.nonUserCount += 1;
      stats.userChars += text.length + parts.metadata.length;
    } else if (obj.type === "PLANNER_RESPONSE") {
      const text = typeof obj.content === "string" ? obj.content.trim() : "";
      if (!text) {
        omitted.toolOnlyResponses = (omitted.toolOnlyResponses || 0) + 1;
        continue;
      }
      entries.push({ kind: "assistant", ref: `s${step ?? "?"}`, ms, text });
      stats.assistantCount += 1;
      stats.assistantChars += text.length;
    } else {
      const key = obj.type || "UNKNOWN";
      omitted[key] = (omitted[key] || 0) + 1;
    }
  }
  const metaLines = [
    `- 会话 ID：\`${conversationId || "未知"}\``,
    `- 原始日志：\`${transcriptPath}\`（${formatBytes(rawBytes)}，${records.length} 条记录）`,
    `- 时间范围（北京时间）：${formatBeijingTime(range.firstMs)} 至 ${formatBeijingTime(range.lastMs)}；step ${range.firstRef ?? "?"}–${range.lastRef ?? "?"}`,
    `- 收录：用户输入 ${stats.userCount} 条（全文${stats.nonUserCount ? `；其中 ${stats.nonUserCount} 条是桥接回报或交棒任务书，标为“非用户原话”` : ""}），主控回复 ${stats.assistantCount} 条（只留正文）；合计${formatCharCount(stats.userChars + stats.assistantChars)}`,
    `- 未收录：${summarizeOmitted(omitted, AGY_OMITTED_NAMES)}；以及 thinking 与工具调用参数`,
    "- 查未收录的内容：`agy_search_transcript` 全文检索原始日志（含工具输出）；`agy_read_transcript` 传 from_step / to_step / roles 按 step 翻页",
    `- 导出时间：${formatBeijingTime(nowMs)}（北京时间）`,
  ];
  const markdown = renderSkeletonMarkdown({
    titleLine: `# Antigravity 对话骨架：${title || conversationId || path.basename(transcriptPath)}`,
    metaLines,
    entries,
  });
  return finishSkeleton({ outPath, markdown, stats, range, rawPath: transcriptPath, rawBytes, recordCount: records.length, omitted });
}

const CLAUDE_OMITTED_NAMES = {
  toolResults: "工具结果",
  toolOnlyAssistant: "只有工具调用或 thinking 的主控消息",
  sidechain: "子代理（sidechain）消息",
  compactSummary: "上下文压缩摘要",
  skillPrompt: "技能注入正文",
  localCommand: "本地命令回显",
};

function claudeContentText(content) {
  if (typeof content === "string") return { text: content.trim(), hasToolResult: false, images: 0 };
  if (!Array.isArray(content)) return { text: "", hasToolResult: false, images: 0 };
  const texts = [];
  let hasToolResult = false;
  let images = 0;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) texts.push(b.text.trim());
    else if (b.type === "tool_result") hasToolResult = true;
    else if (b.type === "image") images += 1;
  }
  return { text: texts.join("\n\n").trim(), hasToolResult, images };
}

export function exportClaudeSkeleton(transcriptPath, { sessionId = null, title = null, outputPath = null, env = process.env, nowMs = Date.now() } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    throw new Error(`Claude transcript not found: ${transcriptPath || "(none)"}`);
  }
  const outPath = outputPath || defaultSkeletonPath("claude", sessionId || path.basename(transcriptPath, ".jsonl"), env);
  const rawBytes = fs.statSync(transcriptPath).size;
  const records = readJsonlRecords(transcriptPath);
  const stats = { userCount: 0, nonUserCount: 0, assistantCount: 0, userChars: 0, assistantChars: 0 };
  const range = newRange();
  const omitted = {};
  const bump = (k) => { omitted[k] = (omitted[k] || 0) + 1; };
  const entries = [];
  for (const { lineNo, obj } of records) {
    if (obj.type !== "user" && obj.type !== "assistant") continue;
    if (obj.isSidechain === true) { bump("sidechain"); continue; }
    const ms = toMs(obj.timestamp);
    trackRange(range, ms, lineNo);
    const { text, hasToolResult, images } = claudeContentText(obj.message?.content);
    if (obj.type === "user") {
      if (obj.isCompactSummary === true) { bump("compactSummary"); continue; }
      const body = images > 0 ? `${text}${text ? "\n\n" : ""}[附图 ${images} 张]` : text;
      if (!body) { if (hasToolResult) bump("toolResults"); continue; }
      if (/^<local-command-caveat>/.test(body) || /^<local-command-stdout>\s*(\(no content\))?\s*<\/local-command-stdout>$/.test(body)) { bump("localCommand"); continue; }
      if (body.startsWith("Base directory for this skill:")) { bump("skillPrompt"); continue; }
      const label = classifyBridgeMessage(body);
      entries.push({ kind: label ? "other" : "user", label, ref: `第 ${lineNo} 行`, ms, text: body, metadata: "" });
      stats.userCount += 1;
      if (label) stats.nonUserCount += 1;
      stats.userChars += body.length;
    } else {
      if (!text) { bump("toolOnlyAssistant"); continue; }
      const msgId = obj.message?.id || null;
      const prev = entries[entries.length - 1];
      if (prev && prev.kind === "assistant" && msgId && prev.msgId === msgId) {
        prev.text = `${prev.text}\n\n${text}`;
      } else {
        entries.push({ kind: "assistant", ref: `L${lineNo}`, ms, text, msgId });
        stats.assistantCount += 1;
      }
      stats.assistantChars += text.length;
    }
  }
  const metaLines = [
    `- 会话 ID：\`${sessionId || "未知"}\``,
    `- 原始日志：\`${transcriptPath}\`（${formatBytes(rawBytes)}，JSONL，每行一条记录）`,
    `- 时间范围（北京时间）：${formatBeijingTime(range.firstMs)} 至 ${formatBeijingTime(range.lastMs)}`,
    `- 收录：用户消息 ${stats.userCount} 条（全文${stats.nonUserCount ? `；其中 ${stats.nonUserCount} 条是桥接回报、交棒任务书或跨会话消息，标为“非用户原话”` : ""}），主控回复 ${stats.assistantCount} 条（只留正文）；合计${formatCharCount(stats.userChars + stats.assistantChars)}`,
    `- 未收录：${summarizeOmitted(omitted, CLAUDE_OMITTED_NAMES)}；以及 thinking 与工具调用参数`,
    "- 查未收录的内容：直接 grep / 读原始日志（标题里的“第 N 行”即原始日志行号）",
    `- 导出时间：${formatBeijingTime(nowMs)}（北京时间）`,
  ];
  const markdown = renderSkeletonMarkdown({
    titleLine: `# Claude 对话骨架：${title || sessionId || path.basename(transcriptPath)}`,
    metaLines,
    entries,
  });
  return finishSkeleton({ outPath, markdown, stats, range, rawPath: transcriptPath, rawBytes, recordCount: records.length, omitted });
}

const CODEX_OMITTED_NAMES = {
  boilerplate: "环境/AGENTS.md 注入",
  function_call: "工具调用",
  function_call_output: "工具输出",
  custom_tool_call: "工具调用",
  custom_tool_call_output: "工具输出",
  reasoning: "推理摘要",
  web_search_call: "网页搜索",
  local_shell_call: "命令调用",
};

export function exportCodexSkeleton(rolloutPath, { threadId = null, title = null, outputPath = null, env = process.env, nowMs = Date.now() } = {}) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    throw new Error(`Codex rollout not found: ${rolloutPath || "(none)"}`);
  }
  const outPath = outputPath || defaultSkeletonPath("codex", threadId || path.basename(rolloutPath, ".jsonl"), env);
  const rawBytes = fs.statSync(rolloutPath).size;
  const records = readJsonlRecords(rolloutPath);
  const stats = { userCount: 0, nonUserCount: 0, assistantCount: 0, userChars: 0, assistantChars: 0 };
  const range = newRange();
  const omitted = {};
  const bump = (k) => { omitted[k] = (omitted[k] || 0) + 1; };
  const entries = [];
  for (const { lineNo, obj } of records) {
    if (obj.type !== "response_item" || !obj.payload || typeof obj.payload !== "object") continue;
    const ms = toMs(obj.timestamp);
    if (obj.payload.type !== "message") { bump(obj.payload.type || "other"); continue; }
    const role = obj.payload.role;
    if (role !== "user" && role !== "assistant") continue;
    trackRange(range, ms, lineNo);
    const content = Array.isArray(obj.payload.content) ? obj.payload.content : [];
    const text = content
      .filter((c) => c && typeof c === "object" && ["input_text", "output_text", "text"].includes(c.type) && typeof c.text === "string")
      .map((c) => c.text.trim())
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (!text) continue;
    if (role === "user") {
      if (isCodexSystemBoilerplate(text)) { bump("boilerplate"); continue; }
      const label = classifyBridgeMessage(text);
      entries.push({ kind: label ? "other" : "user", label, ref: `第 ${lineNo} 行`, ms, text, metadata: "" });
      stats.userCount += 1;
      if (label) stats.nonUserCount += 1;
      stats.userChars += text.length;
    } else {
      const phase = obj.payload.phase === "final_answer" ? "最终回复" : (obj.payload.phase === "commentary" ? "过程说明" : null);
      entries.push({ kind: "assistant", ref: `L${lineNo}`, ms, text, extra: phase });
      stats.assistantCount += 1;
      stats.assistantChars += text.length;
    }
  }
  const metaLines = [
    `- 线程 ID：\`${threadId || "未知"}\``,
    `- 原始日志：\`${rolloutPath}\`（${formatBytes(rawBytes)}，Codex rollout JSONL）`,
    `- 时间范围（北京时间）：${formatBeijingTime(range.firstMs)} 至 ${formatBeijingTime(range.lastMs)}`,
    `- 收录：用户消息 ${stats.userCount} 条（全文${stats.nonUserCount ? `；其中 ${stats.nonUserCount} 条标为“非用户原话”` : ""}），主控回复 ${stats.assistantCount} 条（只留正文）；合计${formatCharCount(stats.userChars + stats.assistantChars)}`,
    `- 未收录：${summarizeOmitted(omitted, CODEX_OMITTED_NAMES)}`,
    "- 查未收录的内容：直接 grep / 读原始日志（“第 N 行”即原始日志行号）",
    `- 导出时间：${formatBeijingTime(nowMs)}（北京时间）`,
  ];
  const markdown = renderSkeletonMarkdown({
    titleLine: `# Codex 对话骨架：${title || threadId || path.basename(rolloutPath)}`,
    metaLines,
    entries,
  });
  return finishSkeleton({ outPath, markdown, stats, range, rawPath: rolloutPath, rawBytes, recordCount: records.length, omitted });
}

const SEARCH_TYPE_ALIASES = {
  user: "USER_INPUT",
  assistant: "PLANNER_RESPONSE",
  tool: "GENERIC",
  system: "SYSTEM_MESSAGE",
  checkpoint: "CHECKPOINT",
  error: "ERROR_MESSAGE",
};

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function normalizeSearchTypes(types) {
  if (types === undefined || types === null || types === "") return null;
  const list = Array.isArray(types) ? types : String(types).split(",");
  const out = new Set();
  for (const raw of list) {
    const t = String(raw || "").trim();
    if (!t) continue;
    out.add(SEARCH_TYPE_ALIASES[t.toLowerCase()] || t.toUpperCase());
  }
  return out.size > 0 ? out : null;
}

function makeSnippet(text, idx, len, ctx) {
  const start = Math.max(0, idx - ctx);
  const end = Math.min(text.length, idx + len + ctx);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

// Full-text search across every textual field of the raw Antigravity log (user input, controller prose,
// thinking, tool calls, tool output, system messages, checkpoints, errors). One hit per (record, field).
export function searchAgyTranscript(transcriptPath, { query, contextChars = 160, types = null, maxHits = 50, caseSensitive = false } = {}) {
  const q = typeof query === "string" ? query : String(query ?? "");
  if (!q.trim()) throw new Error("query is required");
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { found: false, query: q, totalHits: 0, totalOccurrences: 0, returned: 0, truncated: false, hits: [] };
  }
  const ctx = clampInt(contextChars, 20, 4000, 160);
  const limit = clampInt(maxHits, 1, 500, 50);
  const typeSet = normalizeSearchTypes(types);
  const re = new RegExp(escapeRegExp(q), caseSensitive ? "gu" : "giu");
  const records = readJsonlRecords(transcriptPath);
  const hits = [];
  let totalHits = 0;
  let totalOccurrences = 0;
  for (const { lineNo, obj } of records) {
    if (typeSet && !typeSet.has(obj.type)) continue;
    const fields = [
      ["content", obj.content],
      ["thinking", obj.thinking],
      ["tool_calls", Array.isArray(obj.tool_calls) ? formatAgyToolCalls(obj.tool_calls) : obj.tool_calls],
      ["error", obj.error],
    ];
    for (const [field, value] of fields) {
      if (value === undefined || value === null) continue;
      const text = typeof value === "string" ? value : JSON.stringify(value);
      if (!text) continue;
      re.lastIndex = 0;
      let m;
      let count = 0;
      let firstIdx = -1;
      let firstLen = 0;
      while ((m = re.exec(text)) !== null) {
        if (count === 0) {
          firstIdx = m.index;
          firstLen = m[0].length;
        }
        count += 1;
        if (m[0].length === 0) re.lastIndex += 1;
      }
      if (count === 0) continue;
      totalHits += 1;
      totalOccurrences += count;
      if (hits.length < limit) {
        hits.push({
          step: Number.isInteger(obj.step_index) ? obj.step_index : null,
          line: lineNo,
          time: formatBeijingTime(obj.created_at),
          createdAt: obj.created_at || null,
          type: obj.type || null,
          field,
          occurrences: count,
          snippet: makeSnippet(text, firstIdx, firstLen, ctx),
        });
      }
    }
  }
  return {
    found: true,
    query: q,
    caseSensitive: Boolean(caseSensitive),
    types: typeSet ? [...typeSet] : "all",
    transcriptPath,
    recordCount: records.length,
    totalHits,
    totalOccurrences,
    returned: hits.length,
    truncated: totalHits > hits.length,
    hits,
  };
}

export function getMagpieUsagePath(env = process.env) {
  if (typeof env.AGENT_BATON_MAGPIE_USAGE_PATH === "string" && env.AGENT_BATON_MAGPIE_USAGE_PATH.trim()) {
    return env.AGENT_BATON_MAGPIE_USAGE_PATH.trim();
  }
  return path.join(getHomeDir(env), ".config", "magpie", "usage.jsonl");
}

function compactUsage(o) {
  return {
    t: o.t || null,
    ms: toMs(o.t),
    agent: o.agent || null,
    req: o.req || null,
    served: o.served || null,
    effort: o.effort || null,
    status: typeof o.status === "number" ? o.status : null,
    kind: o.kind || null,
    subagent: o.subagent || null,
  };
}

// Scan the Magpie gateway usage log backwards (it is append-only and roughly time-ordered) and collect
// request records whose session/native_session equals one of the looked-up session IDs. Stops once a
// chunk starts before the earliest window (minus scanSlackMs) or after maxScanBytes.
export function scanMagpieUsage(lookups, { usagePath, chunkBytes = 1 << 20, maxScanBytes = 1 << 30, scanSlackMs = 30 * 60_000 } = {}) {
  const ids = [...new Set((Array.isArray(lookups) ? lookups : [])
    .map((l) => String(l?.id || "").trim())
    .filter((id) => /^[A-Za-z0-9_-]{6,80}$/.test(id)))];
  const entries = new Map(ids.map((id) => [id, []]));
  const available = Boolean(usagePath && fs.existsSync(usagePath));
  if (ids.length === 0 || !available) return { entries, scannedBytes: 0, usagePath: usagePath || null, available };

  let stopBeforeMs = Infinity;
  for (const l of lookups) {
    if (!ids.includes(String(l?.id || "").trim())) continue;
    const s = toMs(l?.sinceMs);
    if (s === null) { stopBeforeMs = null; break; }
    stopBeforeMs = Math.min(stopBeforeMs, s);
  }
  if (stopBeforeMs !== null && Number.isFinite(stopBeforeMs)) stopBeforeMs -= scanSlackMs;
  else if (stopBeforeMs === Infinity) stopBeforeMs = null;

  const needles = ids.map((id) => ({ id, buf: Buffer.from(id, "utf8") }));
  const step = Math.max(4096, Number(chunkBytes) || (1 << 20));
  const fd = fs.openSync(usagePath, "r");
  let scanned = 0;
  try {
    const size = fs.fstatSync(fd).size;
    let pos = size;
    let carry = Buffer.alloc(0);
    while (pos > 0 && scanned < maxScanBytes) {
      const start = Math.max(0, pos - step);
      const len = pos - start;
      const buf = Buffer.allocUnsafe(len);
      const got = fs.readSync(fd, buf, 0, len, start);
      scanned += got;
      const combined = carry.length ? Buffer.concat([buf.subarray(0, got), carry]) : buf.subarray(0, got);
      pos = start;
      let work;
      if (start > 0) {
        const nl = combined.indexOf(0x0a);
        if (nl < 0) { carry = combined; continue; }
        carry = combined.subarray(0, nl);
        work = combined.subarray(nl + 1);
      } else {
        carry = Buffer.alloc(0);
        work = combined;
      }
      for (const { id, buf: needle } of needles) {
        let idx = work.indexOf(needle);
        while (idx >= 0) {
          const ls = work.lastIndexOf(0x0a, idx) + 1;
          let le = work.indexOf(0x0a, idx);
          if (le < 0) le = work.length;
          try {
            const o = JSON.parse(work.subarray(ls, le).toString("utf8"));
            if (o && (o.session === id || o.native_session === id)) entries.get(id).push(compactUsage(o));
          } catch {}
          idx = work.indexOf(needle, le);
        }
      }
      if (stopBeforeMs !== null) {
        const firstNl = work.indexOf(0x0a);
        const head = work.subarray(0, Math.min(firstNl < 0 ? work.length : firstNl, 4096)).toString("utf8");
        const m = /"t":"([^"]+)"/.exec(head);
        const headMs = m ? toMs(m[1]) : null;
        if (headMs !== null && headMs < stopBeforeMs) break;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  for (const list of entries.values()) list.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
  return { entries, scannedBytes: scanned, usagePath, available };
}

// Requests whose start time falls inside [sinceMs, untilMs]. The gateway and the broker share one clock, so one second of
// slack is enough; a wider slack would leak the previous turn's last requests into a quick follow-up turn.
export function entriesInWindow(entries, { sinceMs = null, untilMs = null, slackMs = 1_000 } = {}) {
  const lo = toMs(sinceMs);
  const hi = toMs(untilMs);
  return (Array.isArray(entries) ? entries : []).filter((e) => {
    if (lo === null && hi === null) return true;
    if (e.ms === null) return false;
    return (lo === null || e.ms >= lo - slackMs) && (hi === null || e.ms <= hi + slackMs);
  });
}

// Group requests inside [sinceMs, untilMs] by (scope, served model, effort). scope is "main",
// "subagent" (Claude subagents) or "kind:<x>" (auxiliary gateway kinds such as compact / collab_spawn).
export function summarizeServedEntries(entries, { sinceMs = null, untilMs = null, slackMs = 1_000 } = {}) {
  const inWin = entriesInWindow(entries, { sinceMs, untilMs, slackMs });
  const groups = new Map();
  let ok = 0;
  let mainRequests = 0;
  let subagentRequests = 0;
  let auxiliaryRequests = 0;
  let firstMs = null;
  let lastMs = null;
  for (const e of inWin) {
    const isMain = !e.kind || e.kind === "agent_created_thread";
    const scope = e.subagent ? "subagent" : (isMain ? "main" : `kind:${e.kind}`);
    if (scope === "main") mainRequests += 1;
    else if (scope === "subagent") subagentRequests += 1;
    else auxiliaryRequests += 1;
    if (e.status === 200) ok += 1;
    if (e.ms !== null) {
      if (firstMs === null || e.ms < firstMs) firstMs = e.ms;
      if (lastMs === null || e.ms > lastMs) lastMs = e.ms;
    }
    const key = `${scope}|${e.served || ""}|${e.effort || ""}`;
    const g = groups.get(key) || { scope, served: e.served || null, effort: e.effort || null, requested: e.req || null, count: 0, okCount: 0 };
    g.count += 1;
    if (e.status === 200) g.okCount += 1;
    groups.set(key, g);
  }
  const sorted = [...groups.values()].sort((a, b) => (a.scope === "main" ? 0 : 1) - (b.scope === "main" ? 0 : 1) || b.count - a.count);
  // Auxiliary calls may be listed as context, but aren't evidence of the thread's model.
  const primary = sorted.find((g) => g.scope === "main" && g.served && g.okCount > 0)
    || sorted.find((g) => g.scope === "main" && g.served) || null;
  return {
    requests: inWin.length,
    ok,
    failed: inWin.length - ok,
    mainRequests,
    subagentRequests,
    auxiliaryRequests,
    primary: primary ? { served: primary.served, effort: primary.effort, requested: primary.requested, count: primary.count, scope: primary.scope } : null,
    groups: sorted.slice(0, 8),
    firstAt: firstMs === null ? null : formatBeijingTime(firstMs),
    lastAt: lastMs === null ? null : formatBeijingTime(lastMs),
  };
}

function servedPairText(g) {
  return `${g.served || "未记录"}${g.effort ? ` / ${g.effort}` : ""}`;
}

// One-line "actually served" description for completion reports, plus a mismatch warning versus the request.
export function describeServedModels(summary, { requestedModel = null, requestedEffort = null, scopeLabel = "本轮" } = {}) {
  if (!summary || !summary.requests) return { text: null, mismatch: null };
  const primary = summary.primary;
  const head = primary ? servedPairText(primary) : "网关未记录服务模型";
  const share = primary
    ? (primary.count === summary.requests
      ? `${scopeLabel} ${summary.requests} 次请求全部如此`
      : `${scopeLabel} ${summary.requests} 次请求中 ${primary.count} 次`)
    : `${scopeLabel} ${summary.requests} 次请求`;
  let text = `${head}（${share}，来源 Magpie 网关日志）`;
  const extras = [];
  let failedWithoutModel = 0;
  for (const g of summary.groups) {
    if (!g.served) { failedWithoutModel += g.count; continue; }
    if (primary && g.scope === primary.scope && g.served === primary.served && g.effort === primary.effort) continue;
    const scopeName = g.scope === "main" ? "" : (g.scope === "subagent" ? "子代理 " : `${g.scope.slice(5)} `);
    extras.push(`${scopeName}${servedPairText(g)} ×${g.count}`);
  }
  if (extras.length > 0) text += `；另有 ${extras.join("、")}`;
  if (failedWithoutModel > 0) text += `；另有 ${failedWithoutModel} 次请求失败、未返回模型`;
  let mismatch = null;
  if (primary) {
    const norm = (m) => String(m || "").trim().toLowerCase().split("/").pop();
    const reqM = norm(requestedModel);
    const srvM = norm(primary.served);
    const reqE = requestedEffort ? String(requestedEffort).trim().toLowerCase() : "";
    const srvE = primary.effort ? String(primary.effort).trim().toLowerCase() : "";
    const modelDiff = Boolean(reqM && srvM && !srvM.includes(reqM) && !reqM.includes(srvM));
    const effortDiff = Boolean(reqE && srvE && reqE !== srvE);
    if (modelDiff || effortDiff) {
      mismatch = `实际服务（${servedPairText(primary)}）与请求（${requestedModel || "默认模型"}${requestedEffort ? ` / ${requestedEffort}` : ""}）不一致，请核查是否降级或切模。`;
    }
  }
  return { text, mismatch };
}

// Title shown in a completion report for turn N of the same thread/conversation:
// "…（第 1 轮…）" advances to "第 N 轮"; titles without a round number get "（第 N 轮）" appended.
export function labelTurnTitle(title, turnSeq) {
  const n = Number(turnSeq) || 1;
  const base = String(title || "");
  if (n <= 1) return base;
  const zh = /第\s*(\d+)\s*轮/;
  if (zh.test(base)) return base.replace(zh, (all, d) => all.replace(d, String(Number(d) + n - 1)));
  const en = /\b(round\s*)(\d+)\b/i;
  if (en.test(base)) return base.replace(en, (all, pre, d) => `${pre}${Number(d) + n - 1}`);
  return `${base}（第 ${n} 轮）`;
}

export function turnRoundTag(turnSeq, unit = "本线程") {
  const n = Number(turnSeq) || 1;
  return n >= 2 ? ` · ${unit}第 ${n} 轮` : "";
}

// Wording that means "you are taking over as main controller", not merely mentioning handoffs (a review of the
// handoff logic must not receive the controller's raw log).
const HANDOFF_TITLE_RE = /主控(?:接管|移交|轮换)|新主控|交棒|接棒|\bhand-?(?:off|over)\s+to\b|\btake-?over\b/i;
const HANDOFF_PROMPT_RE = /交棒|接棒|主控.{0,8}(?:接管|移交|接手)|新主控|接任/i;

// Decide whether a dispatch is a main-controller handoff (explicit flag wins; council members never are).
export function detectHandoffIntent({ explicit = undefined, autoNotify = true, title = "", prompt = "", isCouncilMember = false } = {}) {
  if (isCouncilMember) return { handoff: false, reason: "council_member" };
  if (explicit === true) return { handoff: true, reason: "explicit" };
  if (explicit === false) return { handoff: false, reason: "explicit_false" };
  if (autoNotify === false) return { handoff: true, reason: "auto_notify_false" };
  if (title && HANDOFF_TITLE_RE.test(String(title))) return { handoff: true, reason: "title" };
  if (prompt && HANDOFF_PROMPT_RE.test(String(prompt).slice(0, 400))) return { handoff: true, reason: "prompt" };
  return { handoff: false, reason: null };
}

// Keep existing bare Windows references and accept delimited paths containing spaces. Only conventional
// handoff names are inferred from a brief: custom documents must come through the explicit handoff_file field.
const HANDOFF_PATH_RE = /`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z]:[\\/][^\s"'`<>|?*，。；：（）()【】]*?HANDOFF(?:_NOW)?\.md\b)/gi;
const HANDOFF_NAME_RE = /^HANDOFF(?:_NOW)?\.md$/i;
const HANDOFF_NOW_NAME_RE = /^HANDOFF_NOW\.md$/i;

function handoffPathFromBrief(cwd, texts) {
  if (!cwd) return null;
  for (const text of texts) {
    for (const match of String(text || "").matchAll(HANDOFF_PATH_RE)) {
      const candidate = match.slice(1).find(Boolean);
      if (!path.isAbsolute(candidate) || !HANDOFF_NAME_RE.test(path.basename(candidate))) continue;
      const relative = path.relative(cwd, path.dirname(candidate));
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      const selected = resolveProjectHandoffPath(path.dirname(candidate));
      if (selected) return selected;
    }
  }
  return null;
}

function inspectLocalDocument(filePath, { readText = false } = {}) {
  if (!filePath) return { path: null, status: "not_found" };
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { path: filePath, status: "unreadable" };
    let text;
    if (readText) text = fs.readFileSync(filePath, "utf8");
    else fs.closeSync(fs.openSync(filePath, "r"));
    return { path: filePath, status: "available", mtimeMs: st.mtimeMs, text };
  } catch {
    return { path: filePath, status: isMissingLocalEntry(filePath) ? "missing" : "unreadable" };
  }
}

export function inspectHandoffChecklist({ cwd = null, handoffFile = null, texts = [], stageStartMs = null, env = process.env } = {}) {
  const explicit = typeof handoffFile === "string" && handoffFile.trim();
  const selected = explicit
    ? resolveProjectHandoffPath(cwd, explicit)
    : resolveProjectHandoffPath(cwd) || handoffPathFromBrief(cwd, texts);
  const isNow = selected && HANDOFF_NOW_NAME_RE.test(path.basename(selected));
  const doc = inspectLocalDocument(selected, { readText: isNow });
  const handoffDocument = { path: doc.path, status: doc.status };
  const mem = findClaudeMemoryDir(cwd, env) || (explicit && selected ? findClaudeMemoryDir(path.dirname(selected), env) : null);
  const memory = { dir: mem?.dir || null, root: mem?.root || null, index: { path: null, status: "not_found" }, files: 0, latest: null, updatedSinceStage: [] };
  if (memory.dir) {
    const index = inspectLocalDocument(path.join(memory.dir, "MEMORY.md"));
    memory.index = { path: index.path, status: index.status };
  }
  if (memory.dir) {
    let names = [];
    try { names = fs.readdirSync(memory.dir).filter((n) => n.toLowerCase().endsWith(".md")); } catch {}
    const st = names
      .map((n) => { try { return { name: n, mtimeMs: fs.statSync(path.join(memory.dir, n)).mtimeMs }; } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    memory.files = st.length;
    memory.latest = st[0] || null;
    const since = toMs(stageStartMs);
    if (since !== null) memory.updatedSinceStage = st.filter((s) => s.mtimeMs >= since);
  }

  const handoffNow = { path: null, mtimeMs: null, hardLimitsLine: null, userDecisionsLine: null };
  if (isNow && doc.status === "available") {
    handoffNow.path = doc.path;
    handoffNow.mtimeMs = doc.mtimeMs;
    doc.text.split(/\r?\n/).forEach((line, i) => {
      if (!/^\s{0,3}#{1,6}\s/.test(line)) return;
      if (handoffNow.hardLimitsLine === null && /投稿硬限/.test(line)) handoffNow.hardLimitsLine = i + 1;
      if (handoffNow.userDecisionsLine === null && /用户定案/.test(line)) handoffNow.userDecisionsLine = i + 1;
    });
  }
  return { memory, handoffNow, handoffDocument };
}

export function formatHandoffChecklist(check, { stageStartMs = null } = {}) {
  const lines = ["#### 交棒清单（新主控接手后先核对这两项；缺的先补上，拿不准的问用户）"];
  const memDir = check?.memory?.dir;
  lines.push(`1. 本阶段教训是否已写入共享记忆目录 ${memDir ? `\`${memDir}${path.sep}\`` : "（没找到工作目录对应的 Claude 项目记忆目录 ~/.claude/projects/<编码路径>/memory/）"}？`);
  if (memDir) {
    const index = check.memory.index;
    if (index.status === "available") {
      lines.push(`   - 共享记忆索引：用本地文件读取工具打开绝对路径 \`${index.path}\`，需要时分段读到文件末尾。`);
    } else {
      lines.push(`   - 共享记忆索引：\`${index.path}\` ${index.status === "missing" ? "未找到" : "不可读"}。`);
    }
    const since = toMs(stageStartMs);
    if (since !== null) {
      const updated = check.memory.updatedSinceStage || [];
      const sinceText = formatBeijingTime(since, { style: "short" });
      if (updated.length > 0) {
        const names = updated.slice(0, 6).map((s) => `${s.name}（${formatBeijingTime(s.mtimeMs, { style: "short" })}）`).join("、");
        lines.push(`   - 自动检查：本阶段（${sinceText} 起）该目录有 ${updated.length} 个文件更新：${names}${updated.length > 6 ? "等" : ""}。对照骨架核对教训是否写全。`);
      } else {
        lines.push(`   - 自动检查：本阶段（${sinceText} 起）该目录没有文件更新，教训多半还没写进去。`);
      }
    } else if (check.memory.latest) {
      lines.push(`   - 自动检查：该目录最近一次更新是 ${check.memory.latest.name}（${formatBeijingTime(check.memory.latest.mtimeMs, { style: "short" })}）。`);
    }
  }
  lines.push("2. 投稿硬限与用户定案是否在项目 `HANDOFF_NOW.md` 的固定段里？");
  const h = check.handoffNow;
  if (h.path) {
    const found = [];
    const missing = [];
    if (h.hardLimitsLine) found.push(`「投稿硬限」（第 ${h.hardLimitsLine} 行）`); else missing.push("「投稿硬限」");
    if (h.userDecisionsLine) found.push(`「用户定案」（第 ${h.userDecisionsLine} 行）`); else missing.push("「用户定案」");
    const parts = [];
    if (found.length) parts.push(`已有${found.join("与")}${found.length === 2 ? "两段" : "段"}`);
    if (missing.length) parts.push(`缺少${missing.join("与")}段标题`);
    lines.push(`   - 自动检查：\`${h.path}\`（${formatBeijingTime(h.mtimeMs, { style: "short" })} 更新）${parts.join("，")}。`);
  } else {
    lines.push("   - 自动检查：未核对 HANDOFF_NOW.md 的固定段。若是投稿课题，请核实当前交接文档；其他任务可忽略此项。");
  }
  return lines.join("\n");
}

export function formatHandoffAppendix({ outgoingLabel, handoffDocument, rawLogPath = null, rawBytes = null, skeleton = null, skeletonError = null, readHint = "", checklistText = "" } = {}) {
  const lines = ["### 交棒附录（Agent Baton 自动附加）"];
  if (handoffDocument?.status === "available") {
    lines.push(`- 当前交接文档：\`${handoffDocument.path}\`。先用本地文件读取工具按此绝对路径完整读取（UTF-8），需要时分段读到文件末尾；不要按当前启动目录重解相对路径。`);
    lines.push("- 交棒说明、最近轮次预览、骨架和原始日志只提供历史背景，不能替代当前交接文档。");
  } else if (handoffDocument?.path) {
    lines.push(`- 当前交接文档：\`${handoffDocument.path}\` ${handoffDocument.status === "missing" ? "未找到" : "不可读"}。请核实目标项目的文件路径或读取权限；历史摘要不能替代该文件。`);
  } else {
    lines.push("- 未提供且未找到当前交接文档。若此任务应有交接文档，请先核实目标项目路径；无需交接文档的任务可继续核对工作区。");
  }
  lines.push(`- 上一任主控：${outgoingLabel}`);
  lines.push(rawLogPath
    ? `- 原始日志（含全部工具输出）：\`${rawLogPath}\`${rawBytes ? `（${formatBytes(rawBytes)}）` : ""}`
    : "- 原始日志：未找到（交棒时没定位到上一任的日志文件）");
  if (skeleton?.path) {
    lines.push(`- 完整对话骨架（用户输入全文 + 主控回复正文，${formatCharCount(skeleton.contentChars)}）：\`${skeleton.path}\``);
    lines.push(`- 核对当前交接文档后，再把骨架从头到尾读一遍；要查工具输出等细节时，${readHint || "直接检索原始日志"}。`);
  } else {
    lines.push(`- 完整对话骨架：未生成${skeletonError ? `（${skeletonError}）` : ""}，请直接读原始日志。`);
  }
  if (checklistText) lines.push("", checklistText);
  return lines.join("\n");
}
