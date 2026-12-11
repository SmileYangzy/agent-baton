import fs from "node:fs";

export const CODEX_RELAY_MAX_WAIT_SEC = 240;

export function codexRelayWaitSeconds(requested, emptyReturns) {
  const wait = requested === undefined ? CODEX_RELAY_MAX_WAIT_SEC : Math.max(0, Math.min(Number(requested) || 0, CODEX_RELAY_MAX_WAIT_SEC));
  // Short, explicit single-claim calls should not inherit continuous-mode backoff.
  return wait > 10 && emptyReturns >= 2 ? Math.max(180, wait) : wait;
}

const TOOL = "(?:\\b(?:codex\\s+)?exec\\b|\\b(?:shell|powershell|edge|terminal|CLI|command[- ]line|scripts?|external browsers?)\\b|命令行|终端|脚本|外部浏览器)";
const TOOL_BAN = new RegExp(
  "(?:禁止|不能|不可|不得|不要|不准|严禁|禁用|别(?=用|执行|运行|调用)|do not|don't|must not|never|cannot|can't)"
  + "\\s*(?:(?:直接|自行|临时|尝试|再|在\\s*Codex\\s*(?:线程)?[中里内]|通过|改用|转用|回退到|降级到|切换到|退回到|"
  + "使用|用|调用|执行|运行|打开|启动|借助|走|任何|任意|外部的|本机的?|普通的?|"
  + "via|use|run|call|open|launch|switch to|fall back to|directly|any|the)\\s*){0,4}[`\"'“‘]*" + TOOL, "i");
const BROWSER_ONLY = /(?:只能|仅可|只允许|仅允许|只准)(?:使用|用)?\s*(?:Codex\s*)?(?:桌面端)?(?:的)?内置浏览器|\b(?:only use|use only) (?:the )?built[- ]in browser/i;
const TARGETED_RESTRICTION = /^.{0,55}(?:读[取出]?|打印|输出|泄露|发送|提交|推送|删除|访问|传输|粘贴|变更|修改|upload|read|print|delete|send|access|push|commit)\s*.{0,28}(?:凭据|密码|密钥|令牌|文件|用户数据|生产环境|secrets?|credentials?|tokens?|passwords?|files?|production)/i;

export function codexBriefWarnings(prompt) {
  const suggestion = "用 requires 声明最低桌面能力；不要把 Broker 的派发模式写成对 Codex 线程内 shell、脚本或浏览器的禁令。具体的文件、权限和数据边界可以保留。";
  const warnings = [];
  for (const part of String(prompt || "").match(/[^。！？；;\n]+[。！？；;]?/g) || []) {
    const sentence = part.trim();
    // Split clauses to avoid pairing “don't commit” with a separate mention of a tool.
    const clauses = sentence.split(/[，,]/);
    if (!clauses.some((clause) => {
      if (BROWSER_ONLY.test(clause)) return true;
      const match = TOOL_BAN.exec(clause);
      return match && !TARGETED_RESTRICTION.test(clause.slice(match.index + match[0].length));
    })) continue;
    warnings.push({ sentence, suggestion });
    if (warnings.length >= 5) break;
  }
  return warnings;
}

// The incident's first missing completion was 5.6 MB from EOF. Catch up from a bounded tail on startup;
// unchanged files cost only a stat, and normal appends resume at the saved cursor.
const ROLLOUT_READ_LIMIT = 8 * 1024 * 1024;
const ROLLOUT_TURNS_LIMIT = 100;
const ROLLOUT_REPLY_LIMIT = 12_000;
const terminalTypes = new Set(["task_complete", "turn_aborted"]);

function epochSeconds(value) {
  return typeof value === "number" && Number.isFinite(value) ? value * 1000 : null;
}

// Append-only JSONL: start with a bounded tail, then resume at the last complete line. On a gap or rewrite
// discard the partial leading line and use only complete records that still identify the Codex turn.
export function readCodexRolloutTail(rolloutPath, previous = null) {
  const fd = fs.openSync(rolloutPath, "r");
  try {
    const { dev, ino, size, mtimeMs } = fs.fstatSync(fd);
    const sameFile = previous?.rolloutPath === rolloutPath && previous.dev === dev && previous.ino === ino
      && size >= previous.size && (size > previous.size || mtimeMs === previous.mtimeMs);
    if (sameFile && size === previous.size) return previous;
    const cursor = sameFile ? previous.cursor : 0;
    const start = Math.max(cursor, size - ROLLOUT_READ_LIMIT);
    const buf = Buffer.allocUnsafe(size - start);
    const data = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start));
    let lineStart = 0;
    if (start > cursor) {
      const preceding = Buffer.alloc(1);
      fs.readSync(fd, preceding, 0, 1, start - 1);
      if (preceding[0] !== 10) {
        const delimiter = data.indexOf(10);
        lineStart = delimiter < 0 ? data.length : delimiter + 1;
      }
    }
    const turns = new Map(sameFile ? previous.turns : []);
    for (let eol; (eol = data.indexOf(10, lineStart)) >= 0; lineStart = eol + 1) {
      const line = data.subarray(lineStart, eol);
      if (!line.includes('"event_msg"') || !(line.includes('"task_started"') || line.includes('"task_complete"') || line.includes('"turn_aborted"'))) continue;
      let record;
      try { record = JSON.parse(line.toString("utf8")); } catch { continue; }
      const event = record?.payload;
      const turnId = event?.turn_id;
      if (record.type !== "event_msg" || typeof turnId !== "string" || !turnId) continue;
      const timestamp = Date.parse(record.timestamp);
      const at = Number.isFinite(timestamp) ? timestamp : null;
      const prior = turns.get(turnId);
      if (event.type === "task_started") {
        turns.set(turnId, { ...prior, turnId, startedAt: at ?? epochSeconds(event.started_at), trigger: event.turn_attribution?.turn_trigger ?? null });
      } else if (terminalTypes.has(event.type)) {
        // Keep the first terminal record (some versions also close an aborted turn).
        if (prior?.completedAt != null) continue;
        turns.set(turnId, { ...prior, turnId,
          startedAt: prior?.startedAt ?? epochSeconds(event.started_at),
          approximateStart: prior?.startedAt == null,
          completedAt: at ?? epochSeconds(event.completed_at),
          outcome: event.type === "turn_aborted" ? "error" : "completed",
          replyContent: typeof event.last_agent_message === "string" ? event.last_agent_message.trim().slice(0, ROLLOUT_REPLY_LIMIT) : null,
          errorText: event.type === "turn_aborted" ? `Codex 本轮已中断${event.reason ? `（${event.reason}）` : ""}。` : "",
        });
      }
    }
    return { rolloutPath, dev, ino, size, mtimeMs, cursor: start + lineStart, turns: new Map([...turns].slice(-ROLLOUT_TURNS_LIMIT)) };
  } finally {
    fs.closeSync(fd);
  }
}
