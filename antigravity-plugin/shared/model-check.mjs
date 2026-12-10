// Model check for bridged turns.
//
// A dispatch ends with one sentence that asks the receiving agent to state, first thing in its reply, the model and
// reasoning effort it is actually running. When the reply comes back, that self-report is compared with what the
// dispatch asked for and with what the Magpie gateway logged for the turn, and the result becomes one line at the top
// of the report. A wrong model then shows up in the report itself instead of depending on someone looking it up.

export const MODEL_CHECK_INSTRUCTION = "回复第一句请如实写出你实际运行的模型名和推理等级。";

const OFF_VALUES = new Set(["0", "false", "off", "no", "disable", "disabled"]);

// AGENT_BATON_MODEL_CHECK=0 (or off / false / no) turns the check off for every dispatch.
export function isModelCheckEnabled(env = process.env) {
  return !OFF_VALUES.has(String(env?.AGENT_BATON_MODEL_CHECK ?? "").trim().toLowerCase());
}

// A per-call `model_check` boolean wins over the environment default.
export function resolveModelCheck(explicit, env = process.env) {
  return typeof explicit === "boolean" ? explicit : isModelCheckEnabled(env);
}

// Wording that already asks the receiver to state the model it is running (this module's sentence or an equivalent one).
// Each pattern needs the receiver itself ("你 / 自己 / 实际", "you are running") in it: a brief about training "the
// current model", or one that wants the reply to open with an explanation of a model, must still get the sentence.
const SELF_REPORT_REQUEST_RES = [
  /(?:回复|回答|答复)[^。\n]{0,6}(?:第一句|首句|开头|第一行)[^。\n]{0,30}(?:你|自己|实际)[^。\n]{0,12}(?:模型|model)/i,
  /(?:写出|写明|报出|报告|说明|注明|告诉我|声明|自报|先报)[^。\n]{0,8}(?:你|自己)[^。\n]{0,8}(?:运行|使用|调用|跑)(?:的)?(?:是)?(?:哪个|什么)?(?:模型|model)/i,
  /\b(?:state|report|name|tell\s+me|say|write|confirm|declare)\b[^.\n]{0,40}\bmodel\b[^.\n]{0,30}\byou(?:'re|\s+are)\s+(?:actually\s+|currently\s+|really\s+)?(?:running|using|on)\b/i,
  /\bwhich\s+model\s+you(?:'re|\s+are)\s+(?:actually\s+|currently\s+|really\s+)?(?:running|using)\b/i,
  /\b(?:first|opening)\s+(?:sentence|line)\s+of\s+your\s+(?:reply|response|answer)\b[^\n]{0,80}\b(?:your|you)\b[^\n]{0,40}\bmodel\b/i,
];

export function asksForModelSelfReport(text) {
  const t = String(text ?? "");
  return SELF_REPORT_REQUEST_RES.some((re) => re.test(t));
}

// Append the self-report sentence to a brief unless the brief already asks for it.
export function appendModelCheckInstruction(text) {
  const body = String(text ?? "");
  if (asksForModelSelfReport(body)) return { text: body, appended: false };
  const trimmed = body.replace(/\s+$/, "");
  return { text: trimmed ? `${trimmed}\n\n${MODEL_CHECK_INSTRUCTION}` : MODEL_CHECK_INSTRUCTION, appended: true };
}

const EFFORT_CANON = new Map([
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["x-high", "xhigh"],
  ["extra-high", "xhigh"],
  ["max", "max"],
  ["maximum", "max"],
]);

export function normalizeEffort(value) {
  const v = String(value ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  return EFFORT_CANON.get(v) || null;
}

// First word of a model name once gateway/vendor prefixes are dropped ("claude", "gpt", ...), plus the short names
// people use on their own ("opus", "sol", "neon").
const MODEL_FAMILY_WORDS = new Set([
  "claude", "gpt", "chatgpt", "gemini", "gemma", "deepseek", "qwen", "kimi", "glm", "llama", "mistral", "grok",
  "opus", "sonnet", "haiku", "fable",
  "neon", "argon", "hydrogen",
  "sol", "astra", "terra", "luna",
]);
const MODEL_FAMILY_RE = /^(?:o[1-9]|hy\d+)$/;
// Words that continue a spelled-out name: "Claude Opus 5.5", "GPT-6.2 Sol", "Gemini 4 Neon".
const MODEL_VARIANT_WORDS = new Set([
  "opus", "sonnet", "haiku", "fable", "neon", "argon", "hydrogen", "sol", "astra", "terra", "luna",
  "flash", "pro", "mini", "nano", "lite", "turbo", "ultra",
]);
const VERSION_RE = /^v?\d+(?:\.\d+)*$/i;

const isFamilyToken = (t) => MODEL_FAMILY_WORDS.has(t) || MODEL_FAMILY_RE.test(t);

// Comparable tokens of a model name: lower case, split on anything that is not a letter or digit, without route
// prefixes ("provider/"), vendor prefixes ("...anthropic."), context tags ("[1m]") or a trailing effort ("-xhigh").
// Names without a known model word (opaque picker ids) are not comparable.
export function modelTokens(name) {
  let s = String(name ?? "").toLowerCase().replace(/\[[^\]]*\]/g, " ");
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/\bx-high\b/g, "xhigh").replace(/\bextra[-\s]high\b/g, "xhigh");
  let tokens = s.split(/[^a-z0-9]+/).filter(Boolean);
  const first = tokens.findIndex(isFamilyToken);
  if (first < 0) return { tokens, comparable: false };
  tokens = tokens.slice(first);
  while (tokens.length > 1 && EFFORT_CANON.has(tokens[tokens.length - 1])) tokens.pop();
  return { tokens, comparable: true };
}

function containsRun(hay, needle) {
  if (needle.length === 0 || needle.length > hay.length) return false;
  for (let i = 0; i + needle.length <= hay.length; i += 1) {
    let ok = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (hay[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

// true / false, or null when either name is missing or not comparable. A shorter name agrees with a longer one that
// contains it word for word ("opus" ~ "claude-opus-5-5", "GPT-6.2 Sol" ~ "provider/gpt-6.2-sol"), but
// "gpt-6-astra" and "gpt-6.2-astra" differ.
export function sameModel(a, b) {
  if (!a || !b) return null;
  const x = modelTokens(a);
  const y = modelTokens(b);
  if (!x.comparable || !y.comparable) return null;
  return containsRun(x.tokens, y.tokens) || containsRun(y.tokens, x.tokens);
}

// "gemini-4-neon-xhigh" -> { model: "gemini-4-neon", effort: "xhigh" }.
export function splitModelEffort(name) {
  const raw = String(name ?? "").trim();
  if (!raw) return { model: null, effort: null };
  const m = /^(.*?[a-z0-9])[-_ ](minimal|low|medium|high|xhigh|x-high|max)$/i.exec(raw.replace(/\s*\[[^\]]*\]$/, ""));
  if (m && /[a-z]/i.test(m[1])) return { model: m[1], effort: normalizeEffort(m[2]) };
  return { model: raw, effort: null };
}

const WORD_RE = /[A-Za-z0-9][A-Za-z0-9._\-/]*(?:\[[^\]\s]{1,16}\])?/g;
const MODEL_TEXT_MAX = 64;

function wordsOf(text) {
  const out = [];
  for (const m of String(text).matchAll(WORD_RE)) {
    const w = m[0].replace(/[._\-/]+$/, "");
    if (w) out.push({ text: w, start: m.index, end: m.index + w.length });
  }
  return out;
}

// The model name inside a word, starting at its model word: no route or path before it ("provider/", "C:/…/"),
// no vendor prefix ("…anthropic.") and no context tag ("[1m]"). A dot only continues a name between digits ("6.2");
// after letters it starts a file or host name ("sol.example-user"), which is cut off. Only this part of a reply is kept.
function modelPart(word) {
  let s = String(word).replace(/\[[^\]]*\]$/, "");
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  for (const m of s.matchAll(/[A-Za-z0-9]+/g)) {
    if (isFamilyToken(m[0].toLowerCase())) {
      s = s.slice(m.index);
      break;
    }
  }
  const dot = /(?<!\d)\.|\.(?!\d)/.exec(s);
  return (dot ? s.slice(0, dot.index) : s).replace(/[._-]+$/, "");
}

// Model names in a sentence. A folder in a Windows path ("C:\Users\<name>\…") is not one, whatever it is called.
function findModelMentions(sentence) {
  const words = wordsOf(sentence);
  const mentions = [];
  for (let i = 0; i < words.length; i += 1) {
    if (!modelTokens(words[i].text).comparable) continue;
    if (/^[._-]*\\/.test(sentence.slice(words[i].end))) continue;
    let text = modelPart(words[i].text);
    let end = words[i].end;
    let j = i + 1;
    while (j < words.length && j <= i + 3) {
      if (!/^[ \t]+$/.test(sentence.slice(end, words[j].start))) break;
      const lw = words[j].text.toLowerCase();
      if (!VERSION_RE.test(lw) && !MODEL_VARIANT_WORDS.has(lw)) break;
      text += ` ${words[j].text}`;
      end = words[j].end;
      j += 1;
    }
    mentions.push({ text: text.slice(0, MODEL_TEXT_MAX), start: words[i].start, end, hasDigit: /\d/.test(text) });
    i = j - 1;
  }
  return mentions;
}

// "实际 / actually": the model the speaker is really running, even when the same sentence first repeats the request
// ("派单指定 X，但实际运行 Y"). Not when the request itself says it ("要求我实际使用 X", "asked me to actually use X").
const ACTUAL_CUE = String.raw`(?<!(?:要求|让|叫|请|希望|要)我?)实际|(?<!\b(?:asked|told|wants?|requested)(?:\s+me)?\s+to\s+)actual`;
const ACTUAL_CUE_RE = new RegExp(ACTUAL_CUE, "i");
// Where the speaker starts talking about itself: "实际 / actually", "我运行 / 我是", "I'm / I am / running". Not a "我"
// that the request names ("要求我使用 X", "让我用 X"): that is the dispatch being repeated.
const SELF_CUE_RE = new RegExp(
  String.raw`${ACTUAL_CUE}|(?<!要求|让|叫|请|希望|要)我(?:实际|当前|现在|正在|目前)?(?:运行|使用|跑|用|是|基于)|本模型|\bI\s+am\b|\bI'm\b|\bI\s+run|\brunning\b`,
  "i",
);

// The model being reported, not one being quoted: the first mention after "实际 / actually", else the first mention
// after where the speaker starts talking about itself, else the first mention with a version number ("Codex, based on
// GPT-6.2 Sol" reports GPT-6.2 Sol), else the first mention.
function pickMention(sentence, mentions) {
  if (mentions.length === 0) return null;
  for (const cue of [ACTUAL_CUE_RE, SELF_CUE_RE]) {
    const marker = cue.exec(sentence);
    if (!marker) continue;
    const after = mentions.filter((m) => m.start >= marker.index);
    const pick = after.find((m) => m.hasDigit) || after[0];
    if (pick) return pick;
  }
  return mentions.find((m) => m.hasDigit) || mentions[0];
}

const EFFORT_MARKER_RE = /推理|等级|强度|档位|思考|effort|reasoning/i;
const ZH_EFFORT = { 超高: "xhigh", 极高: "xhigh", 高: "high", 中等: "medium", 中: "medium", 低: "low" };

function findEffort(text, skip = null) {
  const words = wordsOf(text).filter((w) => !(skip && w.start >= skip[0] && w.end <= skip[1]));
  const hits = [];
  for (let i = 0; i < words.length; i += 1) {
    const lw = words[i].text.toLowerCase();
    let canon = EFFORT_CANON.get(lw) || null;
    if (!canon && lw === "extra" && words[i + 1]?.text.toLowerCase() === "high"
      && /^[ \t]+$/.test(text.slice(words[i].end, words[i + 1].start))) canon = "xhigh";
    if (canon) hits.push({ canon, start: words[i].start });
  }
  if (hits.length > 0) {
    const marker = EFFORT_MARKER_RE.exec(text);
    const after = marker ? hits.find((h) => h.start >= marker.index) : null;
    return (after || hits[0]).canon;
  }
  const zh = /(?:推理|思考)(?:等级|强度|力度|档位)?\s*(?:[:：]|为|是)?\s*(超高|极高|高|中等|中|低)/.exec(text);
  return zh ? ZH_EFFORT[zh[1]] : null;
}

const SELF_REPORT_MAX_CHARS = 300;
// A sentence that only repeats what the dispatch asked for ("派单要求 GPT-6.2 Sol。", "用户要求我使用 GPT-6.2 Sol。") is
// not a self-report.
const QUOTES_REQUEST_RE = /派单|要求|指定|任务书|requested|asked|dispatch/i;

// The self-reported model and effort: the first sentence that names a model, within the first two non-empty lines
// of the reply (a short "收到。" before it is fine). null when the reply names no model there.
export function parseSelfReport(text) {
  const head = String(text ?? "").slice(0, SELF_REPORT_MAX_CHARS);
  const lines = head.split(/\r?\n/)
    .map((l) => l.replace(/[*`]/g, "").replace(/^[\s>#\-•·]+/, "").trim())
    .filter(Boolean)
    .slice(0, 2);
  for (const line of lines) {
    let start = 0;
    const sentences = [];
    for (const m of line.matchAll(/[。！？]|[.!?](?=\s|$)/g)) {
      sentences.push({ text: line.slice(start, m.index + 1), offset: start });
      start = m.index + 1;
    }
    if (start < line.length) sentences.push({ text: line.slice(start), offset: start });
    for (const s of sentences) {
      if (QUOTES_REQUEST_RE.test(s.text) && !SELF_CUE_RE.test(s.text)) continue;
      const mentions = findModelMentions(s.text);
      const pick = pickMention(s.text, mentions);
      if (!pick) continue;
      const lineSkip = [s.offset + pick.start, s.offset + pick.end];
      // An effort carried as a name suffix counts too: "Gemini 4 Neon（gemini-4-neon-xhigh）".
      const suffixEffort = [pick, ...mentions.filter((m) => m !== pick && sameModel(m.text, pick.text) !== false)]
        .map((m) => splitModelEffort(m.text).effort)
        .find(Boolean);
      const effort = findEffort(s.text, [pick.start, pick.end])
        || findEffort(line, lineSkip)
        || suffixEffort;
      return { model: pick.text, effort: effort || null };
    }
  }
  return null;
}

// Main-thread models of the turn from a served-model summary (shared/transcript-tools.mjs summarizeServedEntries).
// `served` is undefined when nothing was looked up and null when the usage log could not be read.
function gatewayFromServed(served) {
  if (served === undefined) return { found: false, state: "not_looked_up" };
  if (served === null) return { found: false, state: "no_usage_log" };
  const main = (Array.isArray(served.groups) ? served.groups : []).filter((g) => g && g.scope === "main" && g.served);
  const ok = main.filter((g) => (g.okCount || 0) > 0);
  const use = (ok.length > 0 ? ok : main).slice().sort((a, b) => (b.count || 0) - (a.count || 0));
  if (use.length === 0) return { found: false, state: "no_records", requests: served.requests || 0 };
  const [primary, ...rest] = use;
  // Requests of the same model that logged no effort add nothing worth listing.
  const others = rest.filter((g) => !(g.served === primary.served && !g.effort));
  return {
    found: true,
    state: "found",
    model: primary.served,
    effort: primary.effort || null,
    count: primary.count || 0,
    others: others.map((g) => ({ model: g.served, effort: g.effort || null, count: g.count || 0 })),
    requests: served.requests || 0,
  };
}

const GATEWAY_MISSING_NOTE = {
  not_looked_up: "缺少会话号，没有查网关日志",
  no_usage_log: "读不到 Magpie 网关日志",
  no_records: "网关日志里没有这一轮的请求",
};
const VERDICT_HEAD = {
  match: "✅ 模型核对：一致",
  mismatch: "⚠️ 模型核对：不一致",
  no_gateway_record: "❔ 模型核对：未核到网关记录",
  unverified: "ℹ️ 模型核对：无从比对",
};

const pairText = (model, effort) => `${model}${effort ? ` / ${effort}` : ""}`;

// Compare the dispatch, the reply's self-report and the gateway record for one turn. Returns the verdict, the
// reasons for a mismatch and the one-line summary that goes at the top of the report. A stored result can be redone
// against a newer gateway record by passing its `selfReport` instead of the reply text; the result never carries the
// reply's own wording, only the model and effort taken from it.
export function buildModelCheck({ requestedModel = null, requestedEffort = null, replyContent = null, selfReport: givenSelfReport = undefined, served = undefined } = {}) {
  const reqSplit = splitModelEffort(requestedModel);
  const requested = {
    model: reqSplit.model,
    effort: normalizeEffort(requestedEffort) || reqSplit.effort,
  };
  const parsed = givenSelfReport !== undefined ? givenSelfReport : parseSelfReport(replyContent);
  const selfReport = parsed?.model ? { model: parsed.model, effort: parsed.effort || null } : null;
  const gateway = gatewayFromServed(served);

  // Which sources disagree, by model and by effort ("网关≠派单" = the gateway record differs from the dispatch).
  const modelPairs = [];
  const effortPairs = [];
  let compared = 0;
  const check = (label, a, b, aEffort, bEffort) => {
    const same = sameModel(a, b);
    if (same !== null) compared += 1;
    if (same === false) modelPairs.push(label);
    const x = normalizeEffort(aEffort);
    const y = normalizeEffort(bEffort);
    if (x && y) {
      compared += 1;
      if (x !== y) effortPairs.push(label);
    }
  };
  if (gateway.found) check("网关≠派单", gateway.model, requested.model, gateway.effort, requested.effort);
  if (selfReport) {
    check("自报≠派单", selfReport.model, requested.model, selfReport.effort, requested.effort);
    if (gateway.found) check("自报≠网关", selfReport.model, gateway.model, selfReport.effort, gateway.effort);
  }
  const reasons = [];
  if (modelPairs.length > 0) reasons.push(`模型 ${modelPairs.join("、")}`);
  if (effortPairs.length > 0) reasons.push(`推理等级 ${effortPairs.join("、")}`);
  if (gateway.found) {
    if (gateway.others.some((o) => sameModel(o.model, gateway.model) === false)) reasons.push("网关本轮不止一个模型");
    const efforts = new Set([gateway.effort, ...gateway.others.map((o) => o.effort)].map(normalizeEffort).filter(Boolean));
    if (efforts.size > 1) reasons.push("网关本轮不止一种推理等级");
  }

  let verdict;
  if (reasons.length > 0) verdict = "mismatch";
  else if (!gateway.found) verdict = "no_gateway_record";
  else if (compared === 0) verdict = "unverified";
  else verdict = "match";

  const result = {
    verdict,
    reasons,
    line: null,
    requested: { model: requestedModel || null, effort: requestedEffort || null },
    selfReport,
    gateway: gateway.found
      ? { state: gateway.state, model: gateway.model, effort: gateway.effort, others: gateway.others, requests: gateway.requests }
      : { state: gateway.state },
  };
  result.line = checkLine(result);
  return result;
}

// The one-line summary, written from the comparison fields alone.
function checkLine({ verdict, reasons, requested, selfReport, gateway }) {
  if (!VERDICT_HEAD[verdict]) return null;
  const requestedText = requested?.model
    ? pairText(requested.model, requested.effort)
    : (requested?.effort ? `未指定模型 / ${requested.effort}` : "未指定（用对方默认）");
  const selfText = selfReport?.model ? pairText(selfReport.model, selfReport.effort) : "未写明";
  let gatewayText;
  if (gateway?.state === "found" && gateway.model) {
    gatewayText = pairText(gateway.model, gateway.effort);
    const others = Array.isArray(gateway.others) ? gateway.others : [];
    if (others.length > 0) {
      gatewayText += `（另有 ${others.map((o) => `${pairText(o.model, o.effort)} ×${o.count}`).join("、")}）`;
    }
  } else {
    gatewayText = `未核到（${GATEWAY_MISSING_NOTE[gateway?.state] || GATEWAY_MISSING_NOTE.no_records}）`;
  }
  const head = verdict === "mismatch" ? `${VERDICT_HEAD.mismatch}（${(reasons || []).join("；")}）` : VERDICT_HEAD[verdict];
  return `${head} — 派单指定 ${requestedText}，自报 ${selfText}，网关记录 ${gatewayText}`;
}

// What callers are shown of a stored result: the comparison only, with the line written again from it. The
// self-reported model is read again as a model name and the effort as a known effort, so nothing else a stored result
// may carry (reply wording or a path kept by an earlier build) reaches a caller.
export function publicModelCheck(check) {
  if (!check || typeof check !== "object") return null;
  const pair = (o) => (o && typeof o === "object" ? { model: o.model ?? null, effort: o.effort ?? null } : null);
  const self = check.selfReport && typeof check.selfReport === "object" ? check.selfReport : null;
  const selfModel = self?.model ? findModelMentions(String(self.model))[0]?.text || null : null;
  const g = check.gateway && typeof check.gateway === "object" ? check.gateway : null;
  const out = {
    verdict: check.verdict ?? null,
    reasons: Array.isArray(check.reasons) ? check.reasons.map(String) : [],
    line: null,
    requested: pair(check.requested),
    selfReport: selfModel ? { model: selfModel, effort: normalizeEffort(self.effort) } : null,
    gateway: g
      ? {
          state: g.state ?? null,
          model: g.model ?? null,
          effort: g.effort ?? null,
          others: Array.isArray(g.others)
            ? g.others.filter((o) => o && typeof o === "object").map((o) => ({ ...pair(o), count: Number.isFinite(o.count) ? o.count : null }))
            : [],
          requests: Number.isFinite(g.requests) ? g.requests : null,
        }
      : null,
    turnSeq: Number.isInteger(check.turnSeq) ? check.turnSeq : null,
    checkedAt: typeof check.checkedAt === "string" ? check.checkedAt : null,
  };
  out.line = checkLine(out);
  return out;
}
