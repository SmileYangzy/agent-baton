import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findCodexExecutable, getCodexHomeDir, getDefaultCodexModel, getStateDir, stopMessage } from "./protocol.mjs";
import { materializeLongText, sanitizeChildEnv } from "./runtime-env.mjs";

const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9_-]{6,80}$/;
const SAFE_CODEX_PROVIDER_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODEX_SESSION_META_MAX_BYTES = 256 * 1024;

// The Codex UIs (VS Code extension, Desktop) store their speed choice in the shared ~/.codex/config.toml as
// service_tier = "priority" (Fast). Runs started by the bridge pass their own tier so they never inherit it:
// "default" unless the caller explicitly asks for Fast.
export function normalizeCodexServiceTier(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v || v === "default" || v === "standard" || v === "normal") return "default";
  if (v === "fast" || v === "priority") return "priority";
  if (v === "flex") return "flex";
  throw new Error(`Unsupported Codex service tier '${value}'. Use 'default' (standard) or 'priority' (Fast).`);
}

function runCodexCommand(args, { cwd = undefined, env = process.env, timeoutMs = 30_000, stdinText = null, exe = null, exePrefixArgs = [] } = {}) {
  const codexExe = exe || findCodexExecutable(env);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child;
    try {
      child = spawn(codexExe, [...exePrefixArgs, ...args], {
        cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
        env: sanitizeChildEnv(env),
        shell: false,
        windowsHide: true,
        stdio: [stdinText === null ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, code: -1, timedOut: false, stdout: "", stderr: err?.message || String(err) });
      return;
    }
    if (stdinText !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(stdinText), "utf8");
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (d) => { if (stdout.length < 512 * 1024) stdout += d; });
    child.stderr?.setEncoding("utf8").on("data", (d) => { if (stderr.length < 512 * 1024) stderr += d; });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, timedOut: false, stdout, stderr: err?.message || String(err) });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, code, timedOut, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function normalizeCodexCwd(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.replace(/^\\\\\?\\/, "");
}

function validCodexProvider(value) {
  return typeof value === "string" && SAFE_CODEX_PROVIDER_RE.test(value);
}

// Only the first record describes the original thread. Do not read the whole, possibly very large rollout.
export function readCodexSessionMeta(rolloutPath, threadId) {
  if (!rolloutPath) return null;
  let fd;
  try {
    fd = fs.openSync(rolloutPath, "r");
    const buf = Buffer.allocUnsafe(CODEX_SESSION_META_MAX_BYTES);
    const head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
    const eol = head.indexOf(10);
    const first = JSON.parse(head.subarray(0, eol < 0 ? head.length : eol).toString("utf8"));
    if (first?.type !== "session_meta" || !first.payload || (threadId && first.payload.id !== threadId)) return null;
    const { cwd, model_provider: provider } = first.payload;
    return { cwd: normalizeCodexCwd(cwd) || null, modelProvider: validCodexProvider(provider) ? provider : null };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function cleanTitle(raw) {
  if (!raw || typeof raw !== "string") return "(untitled)";
  return raw.replace(/\s+/g, " ").trim().slice(0, 120) || "(untitled)";
}

export async function listCodexThreads({ includeArchived = false, limit = 25, env = process.env } = {}) {
  const codexHome = getCodexHomeDir(env);
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(dbPath)) {
    return { available: false, reason: "state_db_not_found", threads: [] };
  }
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (err) {
    return { available: false, reason: `node_sqlite_unavailable: ${err?.message || err}`, threads: [] };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const lim = Math.max(1, Math.min(Number(limit) || 25, 100));
    const sql = includeArchived
      ? "SELECT id, title, name, cwd, model, reasoning_effort, archived, updated_at, source FROM threads ORDER BY updated_at DESC LIMIT ?"
      : "SELECT id, title, name, cwd, model, reasoning_effort, archived, updated_at, source FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT ?";
    const rows = db.prepare(sql).all(lim);
    const threads = rows.map((r) => ({
      threadId: String(r.id || ""),
      title: cleanTitle(r.name || r.title),
      cwd: normalizeCodexCwd(r.cwd),
      model: r.model || null,
      reasoningEffort: r.reasoning_effort || null,
      archived: Boolean(r.archived),
      source: r.source || null,
      updatedAt: Number.isFinite(Number(r.updated_at))
        ? new Date(Number(r.updated_at) * 1000).toISOString()
        : null,
    }));
    return { available: true, threads };
  } catch (err) {
    return { available: false, reason: err?.message || String(err), threads: [] };
  } finally {
    try { db?.close(); } catch {}
  }
}

const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function archiveCodexThread(threadId, { env = process.env } = {}) {
  const cleanId = String(threadId || "").trim();
  if (!SAFE_THREAD_ID_RE.test(cleanId)) {
    throw new Error(`Invalid Codex threadId: ${cleanId}`);
  }
  const res = await runCodexCommand(["archive", cleanId], { env, timeoutMs: 20_000 });
  if (!res.ok) {
    throw new Error(`codex archive ${cleanId} failed: ${res.stderr || res.stdout || `exit ${res.code}`}`);
  }
  return { threadId: cleanId, archived: true };
}

export async function deleteCodexThread(threadId, { env = process.env } = {}) {
  const cleanId = String(threadId || "").trim();
  if (!SAFE_UUID_RE.test(cleanId)) {
    throw new Error(`codex delete --force requires a strict UUID threadId, got: ${cleanId}`);
  }
  const res = await runCodexCommand(["delete", "--force", cleanId], { env, timeoutMs: 20_000 });
  if (!res.ok) {
    throw new Error(`codex delete --force ${cleanId} failed: ${res.stderr || res.stdout || `exit ${res.code}`}`);
  }
  return { threadId: cleanId, deleted: true };
}

export async function queueCodexThreadMessage(threadId, text, { resume = true, env = process.env } = {}) {
  const cleanId = String(threadId || "").trim();
  if (!SAFE_THREAD_ID_RE.test(cleanId)) {
    throw new Error(`Invalid Codex threadId: ${cleanId}`);
  }
  // `codex queue` only takes the message as an argument; very long messages go to a file with a short pointer.
  const message = materializeLongText(String(text || ""), { stateDir: getStateDir(env), kind: `codex-queue-${cleanId.slice(0, 8)}`, label: "消息" }).text;
  const args = ["queue", "--thread", cleanId, "--message", message];
  if (resume) args.push("--resume");
  const res = await runCodexCommand(args, { env, timeoutMs: 20_000 });
  return {
    ok: res.ok,
    code: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

export async function findCodexRolloutPath(threadId, { env = process.env } = {}) {
  const cleanId = String(threadId || "").trim();
  if (!SAFE_THREAD_ID_RE.test(cleanId)) return null;
  const codexHome = getCodexHomeDir(env);
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(dbPath)) return null;
  let DatabaseSync;
  try { ({ DatabaseSync } = await import("node:sqlite")); } catch { return null; }
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const row = db.prepare("SELECT rollout_path, title, name, cwd, model, reasoning_effort, source FROM threads WHERE id = ? LIMIT 1").get(cleanId);
    if (!row) return null;
    const rp = row.rollout_path ? String(row.rollout_path).replace(/^\\\\\?\\/, "") : null;
    return {
      rolloutPath: rp && fs.existsSync(rp) ? rp : null,
      title: cleanTitle(row.name || row.title),
      cwd: normalizeCodexCwd(row.cwd),
      model: row.model || null,
      reasoningEffort: row.reasoning_effort || null,
      source: row.source || null,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function isCodexSystemBoilerplate(text) {
  const t = text.trimStart();
  return t.startsWith("# AGENTS.md instructions")
    || t.startsWith("<environment_context>")
    || t.startsWith("<permissions instructions>")
    || t.startsWith("<collaboration_mode>")
    || t.startsWith("<skills_instructions>")
    || t.startsWith("<user_shell_command>");
}

export function readCodexTranscriptTurns(rolloutPath, { tailTurns = 6, maxCharsPerTurn = 3000 } = {}) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    return { exists: false, totalTurns: 0, turns: [] };
  }
  const maxChars = Math.max(100, Math.min(Number(maxCharsPerTurn) || 3000, 12000));
  const clip = (s) => (s.length <= maxChars ? s : `${s.slice(0, maxChars)}… [truncated ${s.length - maxChars} chars]`);
  const turns = [];
  const raw = fs.readFileSync(rolloutPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === "response_item" && obj.payload?.type === "message") {
        const role = obj.payload.role;
        if (role !== "user" && role !== "assistant") continue;
        const content = Array.isArray(obj.payload.content) ? obj.payload.content : [];
        const parts = [];
        for (const c of content) {
          if (!c || typeof c !== "object") continue;
          if ((c.type === "input_text" || c.type === "output_text" || c.type === "text") && typeof c.text === "string" && c.text.trim()) {
            parts.push(c.text.trim());
          }
        }
        const joined = parts.join("\n").trim();
        if (!joined) continue;
        if (role === "user" && isCodexSystemBoilerplate(joined)) continue;
        turns.push({
          role,
          timestamp: obj.timestamp || null,
          ...(obj.payload.phase ? { phase: obj.payload.phase } : {}),
          content: clip(joined),
        });
      }
    } catch {}
  }
  const limit = Math.max(1, Math.min(Number(tailTurns) || 6, 40));
  return {
    exists: true,
    totalTurns: turns.length,
    turns: turns.slice(-limit),
  };
}

function resolveValidatedCwd(cwd) {
  if (cwd === undefined || cwd === null || String(cwd).trim() === "") {
    return process.cwd();
  }
  const resolved = path.resolve(String(cwd).trim());
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`Working directory not found for Codex exec: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Working directory for Codex exec is not a directory: ${resolved}`);
  }
  return resolved;
}

// Parse the `codex exec --json` event stream (JSONL text). Used live while tailing and after a Broker restart.
export function parseCodexExecEvents(text) {
  const out = { threadId: null, lastAgentMessage: "", sawTurnCompleted: false, sawAgentMessage: false, turnFailed: null };
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const tid = ev?.thread_id || ev?.threadId || ev?.thread?.id || null;
    if (!out.threadId && typeof tid === "string" && tid.trim()) out.threadId = tid.trim();
    if (ev?.type === "item.completed" && ev?.item?.type === "agent_message" && typeof ev?.item?.text === "string") {
      out.sawAgentMessage = true;
      out.lastAgentMessage = stopMessage(ev.item.text);
    }
    if (ev?.type === "turn.completed") {
      out.sawTurnCompleted = true;
      if (typeof ev?.last_agent_message === "string" && ev.last_agent_message.trim()) {
        out.sawAgentMessage = true;
        out.lastAgentMessage = stopMessage(ev.last_agent_message);
      }
    }
    if (ev?.type === "turn.failed" || ev?.type === "error") {
      out.turnFailed = String(ev?.error?.message || ev?.message || ev?.error || "turn failed").slice(0, 600);
    }
  }
  return out;
}

export function codexExecSidecarPaths(outputPath) {
  const base = String(outputPath).replace(/\.md$/i, "");
  return { eventsPath: `${base}.events.jsonl`, stderrPath: `${base}.stderr.log` };
}

// Outcome of a finished exec turn rebuilt only from its files (event stream, -o output, stderr). Used when the Broker
// that launched the turn restarted before the process exited.
export function readCodexExecOutcomeFromFiles({ outputPath, eventsPath = null, stderrPath = null }) {
  const paths = eventsPath ? { eventsPath, stderrPath } : codexExecSidecarPaths(outputPath);
  let eventsText = "";
  let stderrText = "";
  let outputFromFile = "";
  try { eventsText = fs.readFileSync(paths.eventsPath, "utf8"); } catch {}
  try { if (paths.stderrPath) stderrText = fs.readFileSync(paths.stderrPath, "utf8"); } catch {}
  try { if (outputPath && fs.existsSync(outputPath)) outputFromFile = stopMessage(fs.readFileSync(outputPath, "utf8")); } catch {}
  const parsed = parseCodexExecEvents(eventsText);
  const output = outputFromFile || parsed.lastAgentMessage;
  if (parsed.turnFailed && !parsed.sawTurnCompleted) {
    return { ok: false, outcome: "error", threadId: parsed.threadId, output, error: parsed.turnFailed };
  }
  // Progress messages are not a result: without turn.completed or the final -o file the turn did not finish.
  if (!parsed.sawTurnCompleted && !outputFromFile) {
    const tail = stderrText.trim().slice(-600);
    return { ok: false, outcome: "error", threadId: parsed.threadId, output: "", error: tail || "Codex exec 没有跑完这一轮（事件流里没有 turn.completed，也没有输出文件）：进程可能在 Broker 重启时被一起结束，或异常退出。请用 codex_read_thread 查看线程，需要时用 codex_send_message 续跑。" };
  }
  return { ok: true, outcome: "completed", threadId: parsed.threadId, output, error: null };
}

export function launchPersistentCodexExec({
  prompt,
  cwd = undefined,
  model = null,
  reasoningEffort = null,
  sandbox = null,
  attachments = [],
  outputPath,
  resumeThreadId = null,
  modelProvider = null,
  timeoutMs = 1_800_000,
  env = process.env,
  codexExe = null,
  codexExePrefixArgs = [],
  serviceTier = "default",
} = {}) {
  if (!outputPath) throw new Error("outputPath is required for persistent Codex exec");
  const tier = normalizeCodexServiceTier(serviceTier);
  const validatedCwd = resolveValidatedCwd(cwd);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const exe = codexExe || findCodexExecutable(env);
  const { eventsPath, stderrPath } = codexExecSidecarPaths(outputPath);

  const args = resumeThreadId
    ? ["exec", "resume", "--json", "--skip-git-repo-check", "-o", outputPath]
    : ["exec", "--json", "--skip-git-repo-check", "-C", validatedCwd, "-o", outputPath];

  // Quote the validated identifier so TOML does not coerce providers such as `true` to a non-string.
  if (resumeThreadId && validCodexProvider(modelProvider)) args.push("-c", `model_provider=${JSON.stringify(modelProvider)}`);
  if (sandbox && ["read-only", "workspace-write", "danger-full-access"].includes(sandbox) && !resumeThreadId) {
    args.push("--sandbox", sandbox);
  }
  if (model && typeof model === "string" && model.trim()) {
    args.push("-m", model.trim());
  }
  if (reasoningEffort && /^[a-zA-Z0-9_-]{1,24}$/.test(String(reasoningEffort).trim())) {
    args.push("-c", `model_reasoning_effort=${String(reasoningEffort).trim()}`);
  }
  args.push("-c", `service_tier=${tier}`);
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (att?.kind === "image" && att?.path && fs.existsSync(att.path)) {
      args.push("-i", att.path);
    }
  }
  // The task text goes through stdin ("-"): no Windows command-line length limit, and it still shows in the thread.
  if (resumeThreadId) {
    args.push(String(resumeThreadId).trim(), "-");
  } else {
    args.push("-");
  }

  // All three stdio streams stay pipes and the child stays attached (not detached): Node then starts it with
  // CREATE_NO_WINDOW, so neither codex.exe nor the shells it runs ever open a visible console window.
  // The Broker mirrors the event stream and stderr into files next to the -o output, which lets a later Broker
  // finalize this turn if this Broker exits before the run does.
  const startedAt = Date.now();
  const child = spawn(exe, [...codexExePrefixArgs, ...args], {
    cwd: validatedCwd,
    env: sanitizeChildEnv(env),
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  child.stdin.end(String(prompt || ""), "utf8");

  const eventsOut = fs.createWriteStream(eventsPath, { flags: "w" });
  const stderrOut = fs.createWriteStream(stderrPath, { flags: "w" });
  eventsOut.on("error", () => {});
  stderrOut.on("error", () => {});

  let stderr = "";
  let stdoutBuf = "";
  let discoveredThreadId = resumeThreadId ? String(resumeThreadId).trim() : null;
  const live = { lastAgentMessage: "", sawTurnCompleted: false, sawAgentMessage: false, turnFailed: null };
  let timedOut = false;
  let resolveThreadId;
  const threadIdPromise = new Promise((resolve) => {
    resolveThreadId = resolve;
    if (discoveredThreadId) resolve(discoveredThreadId);
  });

  const absorb = (text) => {
    const parsed = parseCodexExecEvents(text);
    if (!discoveredThreadId && parsed.threadId) {
      discoveredThreadId = parsed.threadId;
      clearTimeout(threadTimer);
      resolveThreadId(discoveredThreadId);
    }
    if (parsed.sawAgentMessage) {
      live.sawAgentMessage = true;
      live.lastAgentMessage = parsed.lastAgentMessage || live.lastAgentMessage;
    }
    if (parsed.sawTurnCompleted) live.sawTurnCompleted = true;
    if (parsed.turnFailed) live.turnFailed = parsed.turnFailed;
  };

  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill("SIGTERM"); } catch {}
  }, timeoutMs);

  const threadTimer = setTimeout(() => {
    if (!discoveredThreadId) resolveThreadId(null);
  }, 12_000);

  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    eventsOut.write(chunk);
    stdoutBuf += chunk;
    const lastNl = stdoutBuf.lastIndexOf("\n");
    if (lastNl < 0) return;
    const complete = stdoutBuf.slice(0, lastNl + 1);
    stdoutBuf = stdoutBuf.slice(lastNl + 1);
    absorb(complete);
  });

  child.stderr?.setEncoding("utf8").on("data", (d) => {
    stderrOut.write(d);
    if (stderr.length < 256 * 1024) stderr += d;
  });

  const closeStream = (stream) => new Promise((resolve) => {
    try { stream.end(() => resolve()); } catch { resolve(); }
  });

  const completion = new Promise((resolve) => {
    let settled = false;
    const finish = async (code, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(threadTimer);
      if (stdoutBuf.trim()) {
        absorb(stdoutBuf);
        stdoutBuf = "";
      }
      await Promise.all([closeStream(eventsOut), closeStream(stderrOut)]);
      if (!discoveredThreadId) resolveThreadId(null);
      let outputFromFile = "";
      try {
        if (fs.existsSync(outputPath)) outputFromFile = stopMessage(fs.readFileSync(outputPath, "utf8"));
      } catch {}
      const output = outputFromFile || live.lastAgentMessage;
      const durationMs = Date.now() - startedAt;
      if (err) {
        resolve({ ok: false, outcome: "error", threadId: discoveredThreadId, output, error: err.message || String(err), durationMs });
      } else if (timedOut) {
        resolve({ ok: false, outcome: "error", threadId: discoveredThreadId, output, error: `Codex exec timed out after ${Math.round(timeoutMs / 1000)}s`, durationMs });
      } else if (code !== 0) {
        resolve({ ok: false, outcome: "error", threadId: discoveredThreadId, output, error: (stderr.trim().slice(-600) || live.turnFailed || `exit ${code}`), durationMs });
      } else if (!live.sawTurnCompleted && !live.sawAgentMessage && !outputFromFile) {
        resolve({ ok: false, outcome: "error", threadId: discoveredThreadId, output: "", error: "Codex exec exited 0 without completing a turn (no turn.completed event or output file).", durationMs });
      } else {
        resolve({ ok: true, outcome: "completed", threadId: discoveredThreadId, output, error: null, durationMs });
      }
    };
    child.once("error", (err) => { void finish(-1, err); });
    child.once("close", (code) => { void finish(code, null); });
  });

  return { threadIdPromise, completion, pid: child.pid, eventsPath, stderrPath };
}

export async function runCodexCouncilMember({
  prompt,
  cwd = undefined,
  model = undefined,
  reasoningEffort = "xhigh",
  attachments = [],
  outputPath,
  timeoutMs = 600_000,
  env = process.env,
  serviceTier = "default",
} = {}) {
  if (!outputPath) throw new Error("outputPath is required for Codex council member");
  // Resolved here because a default parameter cannot read `env`, which is destructured after `model`.
  if (model === undefined) model = getDefaultCodexModel(env);
  const tier = normalizeCodexServiceTier(serviceTier);
  const validatedCwd = resolveValidatedCwd(cwd);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const args = [
    "exec",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "-C",
    validatedCwd,
    "-o",
    outputPath,
  ];
  if (model && typeof model === "string" && model.trim()) {
    args.push("-m", model.trim());
  }
  if (reasoningEffort && /^[a-zA-Z0-9_-]{1,24}$/.test(String(reasoningEffort).trim())) {
    args.push("-c", `model_reasoning_effort=${String(reasoningEffort).trim()}`);
  }
  args.push("-c", `service_tier=${tier}`);
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (att?.kind === "image" && att?.path && fs.existsSync(att.path)) {
      args.push("-i", att.path);
    }
  }
  // Prompt via stdin ("-") so long review briefs never hit the Windows command-line length limit.
  args.push("-");

  const startedAt = Date.now();
  const res = await runCodexCommand(args, { cwd: validatedCwd, env, timeoutMs, stdinText: String(prompt || "") });
  const durationMs = Date.now() - startedAt;

  let output = "";
  try {
    if (fs.existsSync(outputPath)) {
      output = fs.readFileSync(outputPath, "utf8").trim();
    }
  } catch {}
  if (!output && res.stdout) output = res.stdout;

  if (res.timedOut) {
    return {
      ok: false,
      outcome: "error",
      error: `Codex council member timed out after ${Math.round(timeoutMs / 1000)}s`,
      output,
      observedModel: null,
      durationMs,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      outcome: "error",
      error: (res.stderr || res.stdout || `exit ${res.code}`).slice(0, 600),
      output,
      observedModel: null,
      durationMs,
    };
  }
  return {
    ok: true,
    outcome: "completed",
    error: null,
    output,
    observedModel: null,
    durationMs,
  };
}
