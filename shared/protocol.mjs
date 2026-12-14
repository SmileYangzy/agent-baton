import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWindowsCommandLine,
  buildWmiLaunchScript,
  chooseBrokerLauncher,
  encodePowerShellCommand,
  sanitizeChildEnv,
} from "./runtime-env.mjs";

export const BRIDGE_VERSION = "1.1.0";
// Build tag reported by ping so a deployment can be verified without bumping the plugin package version.
export const BRIDGE_BUILD = "1.1.0";
export const DEFAULT_MODEL = "gemini-4-neon-xhigh";
export const MAX_IPC_BYTES = 4 * 1024 * 1024;
export const MAX_REPLY_CHARS = 6000;

// Retain original whitespace for long replies that may be saved verbatim. Short messages keep their legacy trim.
export function stopMessage(value, limit = MAX_REPLY_CHARS) {
  if (typeof value !== "string" || !value.trim()) return "";
  return value.length > limit ? value : value.trim();
}

// Models the review council picks when the caller leaves them out. The built-in values are bare model ids; set the
// variables to route through a gateway (for example with a provider prefix such as "provider/gpt-6.2-sol").
export const FALLBACK_CODEX_MODEL = "gpt-6.2-sol";
export const FALLBACK_COUNCIL_CODEX_MODEL = "gpt-6.3-astra";
export const FALLBACK_COUNCIL_CLAUDE_MODEL = "claude-opus-5-5";

function readModelEnv(env, name, fallback) {
  const value = typeof env?.[name] === "string" ? env[name].trim() : "";
  return value || fallback;
}

// Codex council member that names no model.
export function getDefaultCodexModel(env = process.env) {
  return readModelEnv(env, "AGENT_BATON_DEFAULT_CODEX_MODEL", FALLBACK_CODEX_MODEL);
}

// Codex reviewer ("astra") in the default council line-up.
export function getCouncilCodexModel(env = process.env) {
  return readModelEnv(env, "AGENT_BATON_COUNCIL_CODEX_MODEL", FALLBACK_COUNCIL_CODEX_MODEL);
}

// Claude reviewer ("opus") in the default council line-up.
export function getCouncilClaudeModel(env = process.env) {
  return readModelEnv(env, "AGENT_BATON_COUNCIL_CLAUDE_MODEL", FALLBACK_COUNCIL_CLAUDE_MODEL);
}

export function getHomeDir(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function getStateDir(env = process.env) {
  return env.AGENT_BATON_STATE_DIR || path.join(getHomeDir(env), ".agent-baton");
}

export function getControlSecretPath(env = process.env) {
  return path.join(getStateDir(env), "control.key");
}

export function readOrCreateControlSecret(env = process.env) {
  const keyPath = getControlSecretPath(env);
  const readValid = () => {
    try {
      if (!fs.existsSync(keyPath)) return null;
      const existing = fs.readFileSync(keyPath, "utf8").trim();
      return existing.length >= 32 ? existing : null;
    } catch {
      return null;
    }
  };
  const already = readValid();
  if (already) return already;

  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const secret = crypto.randomBytes(32).toString("hex");
  const tmpPath = path.join(path.dirname(keyPath), `control.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${secret}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      // Atomic publish: target never appears as an empty 0-byte file to concurrent readers!
      fs.linkSync(tmpPath, keyPath);
      return secret;
    } catch (linkErr) {
      if (linkErr?.code === "EEXIST") {
        const winner = readValid();
        if (winner) return winner;
      }
      // Fallback for filesystems that disallow hard links.
      try {
        fs.renameSync(tmpPath, keyPath);
        return readValid() || secret;
      } catch {
        return readValid() || secret;
      }
    }
  } finally {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

export function verifyControlSecret(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string" || !candidate || !expected) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getTasksFilePath(env = process.env) {
  return path.join(getStateDir(env), "tasks.json");
}

export function getStopSpoolDir(env = process.env) {
  return path.join(getStateDir(env), "spool-stops");
}

export function getBridgePipePath(env = process.env) {
  if (env.AGENT_BATON_PIPE) return env.AGENT_BATON_PIPE;
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\LOCAL\\agent-baton-v1";
  }
  return path.join(getStateDir(env), "bridge.sock");
}

export function getAgyAdapterPipePath(env = process.env) {
  if (env.AGENT_BATON_ADAPTER_PIPE) return env.AGENT_BATON_ADAPTER_PIPE;
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\LOCAL\\agent-baton-adapter-v1";
  }
  return path.join(getStateDir(env), "agy-adapter.sock");
}

export function resolveBrokerScriptPath(env = process.env) {
  if (typeof env.AGENT_BATON_BROKER_SCRIPT === "string" && env.AGENT_BATON_BROKER_SCRIPT.trim()) {
    const p = env.AGENT_BATON_BROKER_SCRIPT.trim();
    if (fs.existsSync(p)) return p;
  }
  const pointerFile = path.join(getStateDir(env), "broker-path.txt");
  try {
    if (fs.existsSync(pointerFile)) {
      const p = fs.readFileSync(pointerFile, "utf8").trim();
      if (p && fs.existsSync(p)) return p;
    }
  } catch {}
  const localSibling = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "broker", "broker.mjs");
  if (fs.existsSync(localSibling)) return localSibling;
  return null;
}

function resolveNodeExecutable(env = process.env) {
  const base = path.basename(process.execPath || "").toLowerCase();
  if (base === "node" || base === "node.exe") return process.execPath;
  const pathEnv = String(env.PATH || env.Path || "");
  const sep = process.platform === "win32" ? ";" : ":";
  const binName = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of pathEnv.split(sep)) {
    const clean = dir.trim().replace(/^"|"$/g, "");
    if (!clean) continue;
    const cand = path.join(clean, binName);
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return process.execPath;
}

// Start `node broker.mjs` through WMI so the Broker runs in the user's session with the user's default environment and
// outside the caller's job object (an Antigravity terminal or Electron adapter would otherwise take it down on exit).
export function launchBrokerViaWmi({ nodeBin, script, extraArgs = [], cwd, env = process.env, timeoutMs = 10_000 }) {
  const ps = buildWmiLaunchScript({ commandLine: buildWindowsCommandLine(nodeBin, [script, ...extraArgs]), cwd });
  const sysRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let child;
    try {
      child = spawn(fs.existsSync(psExe) ? psExe : "powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShellCommand(ps),
      ], { env: sanitizeChildEnv(env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
      return;
    }
    let out = "";
    let errText = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: "WMI launch timed out" });
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { errText += d; });
    child.once("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err?.message || String(err) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const pid = Number(String(out).trim());
      finish(code === 0 && Number.isInteger(pid) && pid > 0
        ? { ok: true, pid }
        : { ok: false, error: errText.trim() || `powershell exit ${code}` });
    });
  });
}

export async function ensureBrokerRunning({ pipePath = getBridgePipePath(), env = process.env, waitMs = 3500 } = {}) {
  const script = resolveBrokerScriptPath(env);
  if (!script) return false;
  try {
    fs.mkdirSync(getStateDir(env), { recursive: true });
    const nodeBin = resolveNodeExecutable(env);
    const isRealNode = ["node", "node.exe"].includes(path.basename(nodeBin).toLowerCase());
    let launched = false;
    if (isRealNode && chooseBrokerLauncher(env) === "wmi") {
      const res = await launchBrokerViaWmi({ nodeBin, script, cwd: getStateDir(env), env });
      launched = res.ok;
    }
    if (!launched) {
      // Direct fallback (non-Windows, test/dev overrides, or WMI unavailable): never pass the caller's session identity on.
      const brokerEnv = sanitizeChildEnv(env, {
        AGENT_BATON_PIPE: pipePath,
        ...(isRealNode ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      });
      const child = spawn(nodeBin, [script], {
        env: brokerEnv,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
    }
  } catch {
    return false;
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const alive = await new Promise((resolve) => {
      const s = net.connect({ path: pipePath });
      const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
    });
    if (alive) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

// lstat distinguishes a missing name from an unreadable entry or a dangling link.
export function isMissingLocalEntry(filePath) {
  try {
    fs.lstatSync(filePath);
    return false;
  } catch (err) {
    return err.code === "ENOENT";
  }
}

export function resolveProjectHandoffPath(cwd, explicitPath = null) {
  const requested = typeof explicitPath === "string" ? explicitPath.trim() : "";
  if (requested && path.isAbsolute(requested)) return path.normalize(requested);
  if (!cwd) return null;
  if (requested) return path.resolve(cwd, requested);
  const primary = path.resolve(cwd, "HANDOFF_NOW.md");
  if (!isMissingLocalEntry(primary)) return primary;
  const legacy = path.resolve(cwd, "HANDOFF.md");
  return isMissingLocalEntry(legacy) ? null : legacy;
}

// Map a workspace directory (or its nearest parent, up to 6 levels) to Claude's project memory dir
// (~/.claude/projects/<encoded path>/memory containing MEMORY.md). Returns { dir, root } or null.
export function findClaudeMemoryDir(cwd, env = process.env) {
  if (!cwd || typeof cwd !== "string") return null;
  const claudeProjectsRoot = path.resolve(getClaudeProjectsDir(env));
  if (!fs.existsSync(claudeProjectsRoot)) return null;
  let probe = path.resolve(cwd.trim());
  for (let depth = 0; depth < 6; depth++) {
    const encoded = probe.replace(/[\\/]+$/, "").replace(/[:\\/]/g, "-");
    if (encoded && encoded !== "." && encoded !== "..") {
      const memDir = path.join(claudeProjectsRoot, encoded, "memory");
      try {
        fs.lstatSync(path.join(memDir, "MEMORY.md"));
        return { dir: memDir, root: probe };
      } catch (err) {
        // Do not reveal a different workspace's index when the intended one cannot be inspected.
        if (err.code !== "ENOENT") return null;
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

export const PROJECT_MEMORY_TOOL_DESCRIPTION = "Locate handoff files, the mapped Claude MEMORY.md index, and topic names. Read currentHandoffPath first (HANDOFF_NOW.md, or HANDOFF.md only if absent); history is optional. Returns absolute paths and bounded previews. Use the local file reader on files[].path for the full text, in sections through the end of the file if needed; truncated content is not the full document.";
export const HANDOFF_FILE_INPUT_DESCRIPTION = "Optional handoff document path. Prefer an absolute path; relative paths resolve against the target project cwd, not the receiver's launch directory. If omitted, look for HANDOFF_NOW.md in the target project, then HANDOFF.md only if it is absent.";

export function readProjectMemory({ cwd, maxCharsPerFile = 6000, env = process.env } = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("cwd is required for read_project_memory");
  }
  const resolvedCwd = path.resolve(cwd.trim());
  let stat;
  try {
    stat = fs.statSync(resolvedCwd);
  } catch {
    throw new Error(`Project directory not found: ${resolvedCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`cwd must be a directory: ${resolvedCwd}`);
  }
  const maxChars = Math.max(500, Math.min(Number(maxCharsPerFile) || 6000, 24000));
  const files = [];
  const unavailableFiles = [];
  const currentHandoffPath = resolveProjectHandoffPath(resolvedCwd);
  const readOne = (kind, filePath) => {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) {
        unavailableFiles.push({ kind, path: filePath, status: "unreadable" });
        return;
      }
      const raw = fs.readFileSync(filePath, "utf8");
      const truncated = raw.length > maxChars;
      files.push({
        kind,
        path: filePath,
        ...(kind !== "claude_memory" ? { handoffRole: filePath === currentHandoffPath ? "current" : "history" } : {}),
        bytes: st.size,
        mtime: st.mtime.toISOString(),
        truncated,
        contentKind: truncated ? "preview" : "full",
        content: truncated ? `${raw.slice(0, maxChars)}\n\n... [truncated ${raw.length - maxChars} chars; read the absolute path for the full file]` : raw,
      });
    } catch {
      unavailableFiles.push({ kind, path: filePath, status: isMissingLocalEntry(filePath) ? "missing" : "unreadable" });
    }
  };

  // Preserve the original files[] order and count without confusing the historical file with current state.
  for (const [kind, name] of [["handoff_now", "HANDOFF_NOW.md"], ["handoff", "HANDOFF.md"]]) {
    const file = path.join(resolvedCwd, name);
    if (!isMissingLocalEntry(file)) readOne(kind, file);
  }

  const memMatch = findClaudeMemoryDir(resolvedCwd, env);
  const matchedClaudeMemoryDir = memMatch?.dir || null;
  const matchedClaudeMemoryRoot = memMatch?.root || null;
  const topicLimit = 60;
  let topicalMemoryFiles = [];
  let topicalMemoryFileCount = matchedClaudeMemoryDir ? null : 0;
  if (matchedClaudeMemoryDir) {
    readOne("claude_memory", path.join(matchedClaudeMemoryDir, "MEMORY.md"));
    try {
      const names = fs.readdirSync(matchedClaudeMemoryDir, { withFileTypes: true })
        .filter((f) => !f.isDirectory() && f.name.endsWith(".md") && f.name !== "MEMORY.md")
        .map((f) => f.name)
        .sort();
      topicalMemoryFileCount = names.length;
      topicalMemoryFiles = names.slice(0, topicLimit);
    } catch {}
  }

  const claudeWorkspaceTrust = inspectClaudeWorkspaceTrust(resolvedCwd, env);
  return {
    cwd: resolvedCwd,
    currentHandoffPath,
    readGuidance: "Read currentHandoffPath first; history is for reference only, never a substitute for an unreadable current document. For the full handoff or memory index, open files[].path with your local file reader. Read in sections through the end of the file if needed. A preview (truncated: true) is not the full text. For more topic names, list claudeMemoryDir locally.",
    foundCount: files.length,
    files,
    unavailableFiles,
    claudeMemoryDir: matchedClaudeMemoryDir,
    claudeMemoryRoot: matchedClaudeMemoryRoot,
    trustedClaudeCwd: claudeWorkspaceTrust.trusted
      ? claudeWorkspaceTrust.cwd
      : (claudeWorkspaceTrust.trustedAncestor || null),
    claudeWorkspaceTrust,
    topicalMemoryFiles,
    topicalMemoryFileCount,
    topicalMemoryFilesTruncated: topicalMemoryFileCount === null ? null : topicalMemoryFileCount > topicLimit,
  };
}

export function getClaudeConfigPath(env = process.env) {
  return env.AGENT_BATON_CLAUDE_CONFIG_PATH || path.join(getHomeDir(env), ".claude.json");
}

export function inspectClaudeWorkspaceTrust(cwd, env = process.env, platform = process.platform) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()).trim());
  const configPath = getClaudeConfigPath(env);
  if (!fs.existsSync(configPath)) {
    return {
      configFound: false,
      cwd: resolvedCwd,
      trusted: false,
      trustedAncestor: null,
      ancestorHasClaudeMemory: false,
    };
  }
  let projects = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (parsed && typeof parsed.projects === "object" && parsed.projects !== null) {
      projects = parsed.projects;
    }
  } catch {
    return {
      configFound: false,
      cwd: resolvedCwd,
      trusted: false,
      trustedAncestor: null,
      ancestorHasClaudeMemory: false,
    };
  }

  const trustedKeyMap = new Map();
  for (const [projPath, meta] of Object.entries(projects)) {
    if (!meta || meta.hasTrustDialogAccepted !== true) continue;
    const segs = normalizePathSegments(projPath, platform);
    if (segs.length === 0) continue;
    const key = segs.join("/");
    if (!trustedKeyMap.has(key)) {
      trustedKeyMap.set(key, platform === "win32" ? path.win32.resolve(projPath) : path.posix.resolve(projPath));
    }
  }

  const targetKey = normalizePathSegments(resolvedCwd, platform).join("/");
  if (trustedKeyMap.has(targetKey)) {
    return {
      configFound: true,
      cwd: resolvedCwd,
      trusted: true,
      trustedAncestor: null,
      ancestorHasClaudeMemory: false,
    };
  }

  const claudeProjectsRoot = getClaudeProjectsDir(env);
  let trustedAncestor = null;
  let ancestorHasClaudeMemory = false;
  let probe = resolvedCwd;
  for (let depth = 0; depth < 8; depth++) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
    const key = normalizePathSegments(probe, platform).join("/");
    if (trustedKeyMap.has(key)) {
      trustedAncestor = trustedKeyMap.get(key);
      const encoded = trustedAncestor.replace(/[\\/]+$/, "").replace(/[:\\/]/g, "-");
      if (encoded && fs.existsSync(path.join(claudeProjectsRoot, encoded, "memory", "MEMORY.md"))) {
        ancestorHasClaudeMemory = true;
      }
      break;
    }
  }

  return {
    configFound: true,
    cwd: resolvedCwd,
    trusted: false,
    trustedAncestor,
    ancestorHasClaudeMemory,
  };
}

export function getAgyProjectsDir(env = process.env) {
  return env.AGENT_BATON_PROJECTS_DIR || path.join(getHomeDir(env), ".gemini", "config", "projects");
}

export function getAgyBrainDir(env = process.env) {
  return env.AGENT_BATON_BRAIN_DIR || path.join(getHomeDir(env), ".gemini", "antigravity", "brain");
}

export function getClaudeProjectsDir(env = process.env) {
  return env.AGENT_BATON_CLAUDE_PROJECTS_DIR || path.join(getHomeDir(env), ".claude", "projects");
}

export function getCodexHomeDir(env = process.env) {
  return env.CODEX_HOME || env.AGENT_BATON_CODEX_HOME || path.join(getHomeDir(env), ".codex");
}

export function findCodexExecutable(env = process.env) {
  if (typeof env.AGENT_BATON_CODEX_EXE === "string" && env.AGENT_BATON_CODEX_EXE.trim()) {
    return env.AGENT_BATON_CODEX_EXE.trim();
  }
  if (process.platform === "win32") {
    const winApps = path.join(env.ProgramFiles || "C:\\Program Files", "WindowsApps");
    try {
      const dirs = fs.readdirSync(winApps)
        .filter((n) => n.startsWith("OpenAI.Codex_"))
        .map((n) => path.join(winApps, n, "app", "resources", "codex.exe"))
        .filter((p) => fs.existsSync(p));
      if (dirs.length > 0) {
        dirs.sort((a, b) => {
          try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
        });
        return dirs[0];
      }
    } catch {}
    const localCodex = path.join(env.LOCALAPPDATA || path.join(getHomeDir(env), "AppData", "Local"), "Programs", "Codex", "resources", "codex.exe");
    if (fs.existsSync(localCodex)) return localCodex;
  }
  return "codex";
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const PDF_EXTS = new Set([".pdf"]);
const MEDIA_EXTS = new Set([".mp4", ".mov", ".webm", ".mp3", ".wav"]);

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 1024) return `${n || 0} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function prepareAttachments(rawAttachments, { cwd = process.cwd(), maxCount = 12 } = {}) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  if (rawAttachments.length > maxCount) {
    throw new Error(`Too many attachments (${rawAttachments.length}); maximum is ${maxCount}.`);
  }
  const seen = new Set();
  const resolved = [];
  const baseDir = cwd && typeof cwd === "string" && fs.existsSync(cwd) ? cwd : process.cwd();
  for (const item of rawAttachments) {
    const raw = typeof item === "string" ? item.trim() : "";
    if (!raw) continue;
    const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(baseDir, raw);
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      throw new Error(`Attachment not found: ${abs}`);
    }
    if (!st.isFile()) {
      throw new Error(`Attachment must be a file (not directory): ${abs}`);
    }
    const ext = path.extname(abs).toLowerCase();
    const kind = IMAGE_EXTS.has(ext)
      ? "image"
      : (PDF_EXTS.has(ext) ? "pdf" : (MEDIA_EXTS.has(ext) ? "media" : "file"));
    seen.add(key);
    resolved.push({
      path: abs,
      name: path.basename(abs),
      kind,
      ext,
      bytes: st.size,
      sizeLabel: formatBytes(st.size),
    });
  }
  return resolved;
}

export function formatAttachmentsBlock(attachments, { target = "agy" } = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  const readerHint = target === "claude"
    ? "请先使用 `Read` 工具读取上述本地附件（原生支持图片/PDF 视觉与全文读取）再作答。"
    : (target === "codex"
      ? "其中图片附件已通过 `-i` 原生传入视觉上下文；非图片附件请直接读取上述绝对路径。"
      : "请先使用 `read_file` 工具读取上述本地附件（原生支持图片/PDF/音视频视觉与全文读取）再作答。");
  const lines = [
    "[附件 / Attachments]",
    ...attachments.map((a, i) => `${i + 1}. [${a.kind}] \`${a.path}\` (${a.sizeLabel})`),
    readerHint,
  ];
  return lines.join("\n");
}

export function findClaudeTranscriptPath(sessionId, { cwd = null, env = process.env } = {}) {
  if (!sessionId || typeof sessionId !== "string") return null;
  const cleanId = sessionId.trim();
  if (!cleanId || !/^[a-zA-Z0-9_-]+$/.test(cleanId)) return null;
  const root = getClaudeProjectsDir(env);
  if (!fs.existsSync(root)) return null;
  if (cwd) {
    const encoded = String(cwd).replace(/[\\/]+$/, "").replace(/[:\\/]/g, "-");
    if (encoded && encoded !== "." && encoded !== "..") {
      const direct = path.join(root, encoded, `${cleanId}.jsonl`);
      if (fs.existsSync(direct)) return direct;
    }
  }
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cand = path.join(root, e.name, `${cleanId}.jsonl`);
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

function clipText(text, maxChars) {
  if (!text || text.length <= maxChars) return text || "";
  return `${text.slice(0, maxChars)}… [truncated ${text.length - maxChars} chars]`;
}

const AGY_METADATA_BOILERPLATE_RES = [
  /^The current local time is: .*$/,
  /^The user has mentioned some items in the form @\[ITEM\]\..*$/,
];

// Split an Antigravity USER_INPUT payload into the user's request text, the attached
// <ADDITIONAL_METADATA> (quoted blocks, mentioned files/images; two fixed boilerplate lines removed),
// and any text outside both wrappers.
export function splitAgyUserInput(content) {
  const text = String(content || "");
  const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  const meta = /<ADDITIONAL_METADATA>\s*([\s\S]*?)\s*<\/ADDITIONAL_METADATA>/i.exec(text);
  if (!req && !meta) return { request: text.trim(), metadata: "", rest: "" };
  let rest = text;
  if (req) rest = rest.replace(req[0], "");
  if (meta) rest = rest.replace(meta[0], "");
  const metadata = meta
    ? meta[1]
      .split(/\r?\n/)
      .filter((l) => !AGY_METADATA_BOILERPLATE_RES.some((re) => re.test(l.trim())))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
    : "";
  return { request: req ? req[1].trim() : "", metadata, rest: rest.trim() };
}

// Roles readable through read_agy_transcript (default: user + assistant).
export const AGY_TRANSCRIPT_ROLES = Object.freeze(["user", "assistant", "thinking", "tool_call", "tool", "system", "checkpoint", "error"]);

export function formatAgyToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return typeof toolCalls === "string" ? toolCalls : "";
  return toolCalls
    .map((c) => {
      if (!c || typeof c !== "object") return String(c ?? "");
      const name = String(c.name || c.tool || "tool");
      const args = c.args && typeof c.args === "object" ? c.args : (c.arguments && typeof c.arguments === "object" ? c.arguments : null);
      if (!args) return `${name}()`;
      const parts = Object.entries(args).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
      return `${name}(${parts.join(", ")})`;
    })
    .join("\n");
}

function agyRecordToTurns(obj, wanted, clip) {
  const stepIndex = typeof obj.step_index === "number" ? obj.step_index : null;
  const createdAt = obj.created_at || null;
  const out = [];
  if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
    if (!wanted.has("user")) return out;
    const parts = splitAgyUserInput(obj.content);
    const text = [parts.request, parts.rest].filter(Boolean).join("\n\n");
    if (text || parts.metadata) {
      out.push({
        stepIndex,
        role: "user",
        createdAt,
        content: clip(text),
        ...(parts.metadata ? { metadata: clip(parts.metadata) } : {}),
      });
    }
  } else if (obj.type === "PLANNER_RESPONSE") {
    if (wanted.has("thinking") && typeof obj.thinking === "string" && obj.thinking.trim()) {
      out.push({ stepIndex, role: "thinking", model: obj.model || null, createdAt, content: clip(obj.thinking.trim()) });
    }
    if (wanted.has("assistant") && typeof obj.content === "string" && obj.content.trim()) {
      out.push({ stepIndex, role: "assistant", model: obj.model || null, createdAt, content: clip(obj.content.trim()) });
    }
    if (wanted.has("tool_call") && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      out.push({ stepIndex, role: "tool_call", createdAt, content: clip(formatAgyToolCalls(obj.tool_calls)) });
    }
  } else if (obj.type === "GENERIC") {
    if (!wanted.has("tool")) return out;
    const text = typeof obj.content === "string" ? obj.content : (obj.content == null ? "" : JSON.stringify(obj.content));
    out.push({
      stepIndex,
      role: "tool",
      createdAt,
      ...(obj.status ? { status: obj.status } : {}),
      ...(obj.error ? { error: clip(String(obj.error)) } : {}),
      content: clip(text),
    });
  } else if (obj.type === "SYSTEM_MESSAGE") {
    if (wanted.has("system") && typeof obj.content === "string") out.push({ stepIndex, role: "system", createdAt, content: clip(obj.content) });
  } else if (obj.type === "CHECKPOINT") {
    if (wanted.has("checkpoint") && typeof obj.content === "string") out.push({ stepIndex, role: "checkpoint", createdAt, content: clip(obj.content) });
  } else if (obj.type === "ERROR_MESSAGE") {
    if (wanted.has("error")) out.push({ stepIndex, role: "error", createdAt, content: clip(String(obj.error || obj.content || "")) });
  }
  return out;
}

export function readAgyTranscriptTurns(transcriptPath, { tailTurns = 6, maxCharsPerTurn = 3000, fromStep = null, toStep = null, roles = null, maxTurns = null, maxTotalChars = null } = {}) {
  const hasFrom = fromStep !== null && fromStep !== undefined && fromStep !== "";
  const hasTo = toStep !== null && toStep !== undefined && toStep !== "";
  const rolesGiven = Array.isArray(roles) && roles.length > 0;
  if (hasFrom || hasTo || rolesGiven) {
    return readAgyTranscriptRange(transcriptPath, { tailTurns, maxCharsPerTurn, fromStep: hasFrom ? Number(fromStep) : null, toStep: hasTo ? Number(toStep) : null, roles: rolesGiven ? roles : null, maxTurns, maxTotalChars });
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { exists: false, totalTurns: 0, turns: [] };
  }
  const maxChars = Math.max(100, Math.min(Number(maxCharsPerTurn) || 3000, 12000));
  const turns = [];
  const raw = fs.readFileSync(transcriptPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
        let text = obj.content.trim();
        const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
        if (m) text = m[1].trim();
        if (text) {
          turns.push({
            stepIndex: typeof obj.step_index === "number" ? obj.step_index : null,
            role: "user",
            createdAt: obj.created_at || null,
            content: clipText(text, maxChars),
          });
        }
      } else if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
        turns.push({
          stepIndex: typeof obj.step_index === "number" ? obj.step_index : null,
          role: "assistant",
          model: obj.model || null,
          createdAt: obj.created_at || null,
          content: clipText(obj.content.trim(), maxChars),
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

// Paged / role-filtered reader used when from_step, to_step or roles are given.
// Range mode returns turns in ascending step order starting at fromStep (with nextFromStep for paging);
// roles-only mode returns the most recent turns. Both stop at maxTurns / maxTotalChars.
function readAgyTranscriptRange(transcriptPath, { tailTurns, maxCharsPerTurn, fromStep, toStep, roles, maxTurns, maxTotalChars }) {
  const wantedList = roles ? [...new Set(roles.map((r) => String(r || "").trim().toLowerCase()).filter(Boolean))] : ["user", "assistant"];
  const unknown = wantedList.filter((r) => !AGY_TRANSCRIPT_ROLES.includes(r));
  if (unknown.length > 0) {
    throw new Error(`Unknown roles: ${unknown.join(", ")}. Allowed: ${AGY_TRANSCRIPT_ROLES.join(", ")}`);
  }
  if ((fromStep !== null && !Number.isFinite(fromStep)) || (toStep !== null && !Number.isFinite(toStep))) {
    throw new Error("from_step and to_step must be integers.");
  }
  const rangeMode = fromStep !== null || toStep !== null;
  const base = {
    mode: rangeMode ? "range" : "tail",
    roles: wantedList,
    fromStep,
    toStep,
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { exists: false, totalTurns: 0, turns: [], ...base, returned: 0, hasMore: false };
  }
  const wanted = new Set(wantedList);
  const maxChars = Math.max(100, Math.min(Number(maxCharsPerTurn) || 3000, 50000));
  const clip = (s) => clipText(s, maxChars);
  const all = [];
  const raw = fs.readFileSync(transcriptPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (rangeMode) {
      const step = typeof obj.step_index === "number" ? obj.step_index : null;
      if (step === null) continue;
      if (fromStep !== null && step < fromStep) continue;
      if (toStep !== null && step > toStep) continue;
    }
    for (const t of agyRecordToTurns(obj, wanted, clip)) all.push(t);
  }
  const turnLimit = Math.max(1, Math.min(Number(maxTurns) || (rangeMode ? 40 : (Number(tailTurns) || 6)), 200));
  const charBudget = Math.max(5000, Math.min(Number(maxTotalChars) || 60000, 400000));
  const sizeOf = (t) => (t.content || "").length + (t.metadata || "").length;
  const picked = [];
  let used = 0;
  if (rangeMode) {
    for (const t of all) {
      if (picked.length >= turnLimit) break;
      if (picked.length > 0 && used + sizeOf(t) > charBudget) break;
      picked.push(t);
      used += sizeOf(t);
    }
    // Never split one step across pages (a step can yield thinking + prose + tool calls): drop the partial
    // step, or, if the page holds nothing else, extend it to the whole step.
    if (picked.length > 0 && picked.length < all.length) {
      const nextStep = all[picked.length].stepIndex;
      if (picked[picked.length - 1].stepIndex === nextStep) {
        let keep = picked.length;
        while (keep > 0 && picked[keep - 1].stepIndex === nextStep) keep -= 1;
        if (keep > 0) {
          picked.length = keep;
        } else {
          while (picked.length < all.length && all[picked.length].stepIndex === nextStep) picked.push(all[picked.length]);
        }
      }
    }
    const next = all[picked.length];
    return {
      exists: true,
      totalTurns: all.length,
      turns: picked,
      ...base,
      returned: picked.length,
      hasMore: Boolean(next),
      nextFromStep: next ? next.stepIndex : null,
    };
  }
  for (let i = all.length - 1; i >= 0; i--) {
    const t = all[i];
    if (picked.length >= turnLimit) break;
    if (picked.length > 0 && used + sizeOf(t) > charBudget) break;
    picked.unshift(t);
    used += sizeOf(t);
  }
  return {
    exists: true,
    totalTurns: all.length,
    turns: picked,
    ...base,
    returned: picked.length,
    hasMore: picked.length < all.length,
    earlierTurnsNotReturned: all.length - picked.length,
  };
}

export function readClaudeTranscriptTurns(transcriptPath, { tailTurns = 6, maxCharsPerTurn = 3000 } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { exists: false, totalTurns: 0, turns: [] };
  }
  const maxChars = Math.max(100, Math.min(Number(maxCharsPerTurn) || 3000, 12000));
  const turns = [];
  let pendingTools = [];
  const raw = fs.readFileSync(transcriptPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type !== "user" && obj.type !== "assistant") continue;
      const content = obj.message?.content;
      const texts = [];
      const toolNames = [];
      if (typeof content === "string") {
        if (content.trim()) texts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const c of content) {
          if (!c || typeof c !== "object") continue;
          if (c.type === "text" && typeof c.text === "string" && c.text.trim()) {
            texts.push(c.text.trim());
          } else if (c.type === "tool_use" && typeof c.name === "string") {
            toolNames.push(c.name);
          }
        }
      }
      const joined = texts.join("\n").trim();
      if (obj.type === "assistant" && !joined) {
        // Fold pure tool_use frames into the next assistant prose turn instead of consuming tail_turns slots.
        if (toolNames.length > 0) pendingTools.push(...toolNames);
        continue;
      }
      if (!joined) continue;
      // Skip giant injected skill blocks that start with "Base directory for this skill:"
      if (obj.type === "user" && joined.startsWith("Base directory for this skill:")) continue;
      if (obj.type === "user") {
        pendingTools = [];
        turns.push({
          role: "user",
          timestamp: obj.timestamp || null,
          content: clipText(joined, maxChars),
        });
      } else {
        const mergedTools = [...new Set([...pendingTools, ...toolNames])];
        pendingTools = [];
        turns.push({
          role: "assistant",
          timestamp: obj.timestamp || null,
          ...(mergedTools.length > 0 ? { toolsUsed: mergedTools } : {}),
          content: clipText(joined, maxChars),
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

export function getClaudeSessionsDir(env = process.env) {
  return env.AGENT_BATON_CLAUDE_SESSIONS_DIR || path.join(getHomeDir(env), ".claude", "sessions");
}

export function findClaudeExecutable(env = process.env) {
  if (typeof env.AGENT_BATON_CLAUDE_EXE === "string" && env.AGENT_BATON_CLAUDE_EXE.trim()) {
    return env.AGENT_BATON_CLAUDE_EXE.trim();
  }
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(getHomeDir(env), "AppData", "Local");
    const root3p = path.join(localAppData, "Claude-3p", "claude-code");
    if (fs.existsSync(root3p)) {
      const found = [];
      const walk = (dir, depth) => {
        if (depth > 3) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isFile() && e.name.toLowerCase() === "claude.exe") {
            try { found.push({ full, mtimeMs: fs.statSync(full).mtimeMs }); } catch {}
          } else if (e.isDirectory()) {
            walk(full, depth + 1);
          }
        }
      };
      walk(root3p, 0);
      if (found.length > 0) {
        found.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return found[0].full;
      }
    }
    const localBin = path.join(getHomeDir(env), ".local", "bin", "claude.exe");
    if (fs.existsSync(localBin)) return localBin;
  }
  return "claude";
}

export function countFileLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return raw ? raw.split(/\r?\n/).filter((l) => l.trim()).length : 0;
  } catch {
    return 0;
  }
}

export function readClaudeTranscriptLastAssistant(transcriptPath, { minLineIndex = 0 } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  let lastText = null;
  try {
    const raw = fs.readFileSync(transcriptPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    for (let i = Math.max(0, minLineIndex); i < lines.length; i++) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj.type !== "assistant") continue;
        const content = obj.message?.content;
        if (typeof content === "string" && content.trim()) {
          lastText = stopMessage(content);
        } else if (Array.isArray(content)) {
          const parts = content
            .filter((c) => c && typeof c === "object" && c.type === "text" && typeof c.text === "string")
            .map((c) => c.text)
            .filter((text) => text.trim());
          if (parts.length > 0) {
            const joined = parts.join("\n");
            lastText = joined.length > MAX_REPLY_CHARS ? joined : parts.map((text) => text.trim()).join("\n");
          }
        }
      } catch {}
    }
  } catch {}
  return lastText;
}

export function normalizePathSegments(p, platform = process.platform) {
  if (!p || typeof p !== "string") return [];
  const resolved = platform === "win32" ? path.win32.resolve(p) : path.posix.resolve(p);
  const sep = platform === "win32" ? "\\" : "/";
  const lower = platform === "win32" ? resolved.toLowerCase() : resolved;
  return lower.split(sep).filter(Boolean);
}

export function discoverAntigravityProjects(projectsDir = getAgyProjectsDir()) {
  if (!fs.existsSync(projectsDir)) return [];
  const projects = [];
  for (const name of fs.readdirSync(projectsDir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(projectsDir, name);
    try {
      const data = JSON.parse(fs.readFileSync(full, "utf8"));
      if (!data?.id || data.sidecar?.sidecarId) continue;
      const resources = data.projectResources?.resources;
      const folders = [];
      if (Array.isArray(resources)) {
        for (const r of resources) {
          if (typeof r?.folderUri !== "string" || !r.folderUri.startsWith("file:")) continue;
          try {
            folders.push(fileURLToPath(r.folderUri));
          } catch {}
        }
      }
      projects.push({
        id: String(data.id),
        name: String(data.name || data.id),
        folders,
      });
    } catch {}
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

export function matchAntigravityProject({ cwd, projectId, projectName } = {}, projects = discoverAntigravityProjects(), platform = process.platform) {
  if (projectId) {
    return projects.find((p) => p.id.toLowerCase() === String(projectId).trim().toLowerCase()) || null;
  }
  if (projectName) {
    const q = String(projectName).trim().toLowerCase();
    const exactMatches = projects.filter((p) => p.name.toLowerCase() === q);
    if (exactMatches.length === 1) return exactMatches[0];
    if (exactMatches.length > 1) return null;
    const partial = projects.filter((p) => p.name.toLowerCase().includes(q));
    return partial.length === 1 ? partial[0] : null;
  }
  if (cwd) {
    const cwdSegs = normalizePathSegments(cwd, platform);
    let best = null;
    let bestLen = -1;
    let bestFolderCount = Infinity;
    for (const p of projects) {
      const folderCount = Array.isArray(p.folders) ? p.folders.length : Infinity;
      for (const folder of p.folders) {
        const folderSegs = normalizePathSegments(folder, platform);
        if (folderSegs.length === 0 || folderSegs.length > cwdSegs.length) continue;
        let matches = true;
        for (let i = 0; i < folderSegs.length; i++) {
          if (cwdSegs[i] !== folderSegs[i]) {
            matches = false;
            break;
          }
        }
        // Prefer longest matching prefix; on equal prefix length, prefer single-folder dedicated projects over multi-folder aggregate projects (e.g. Claude-Workers).
        if (matches && (folderSegs.length > bestLen || (folderSegs.length === bestLen && folderCount < bestFolderCount))) {
          best = p;
          bestLen = folderSegs.length;
          bestFolderCount = folderCount;
        }
      }
    }
    if (best) return best;
  }
  return null;
}

export function resolveTranscriptPath(conversationId, transcriptPath, env = process.env) {
  if (transcriptPath && fs.existsSync(transcriptPath)) return transcriptPath;
  const cleanId = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!cleanId || !/^[a-zA-Z0-9_-]+$/.test(cleanId)) return null;
  const fallback = path.join(getAgyBrainDir(env), cleanId, ".system_generated", "logs", "transcript_full.jsonl");
  return fs.existsSync(fallback) ? fallback : null;
}

export function readTranscriptInfo(transcriptPath, { minStepIndex = -1 } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { exists: false, maxStepIndex: -1, lastModel: null, latestReply: null };
  }
  const raw = fs.readFileSync(transcriptPath, "utf8");
  let maxStepIndex = -1;
  let lastModel = null;
  let latestReply = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const step = typeof obj.step_index === "number" ? obj.step_index : -1;
      if (step > maxStepIndex) maxStepIndex = step;
      if (typeof obj.model === "string" && obj.model) lastModel = obj.model;
      if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
        if (step > minStepIndex) {
          latestReply = {
            stepIndex: step,
            model: obj.model || lastModel || null,
            content: stopMessage(obj.content),
            createdAt: obj.created_at || null,
          };
        }
      }
    } catch {}
  }
  return { exists: true, maxStepIndex, lastModel, latestReply };
}

export async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`);
  const content = JSON.stringify(data, null, 2) + "\n";
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, content, "utf8");
    try { fs.fsyncSync(fd); } catch {}
  } finally {
    fs.closeSync(fd);
  }

  const delays = [25, 50, 100, 150, 250, 400];
  let lastErr = null;
  for (let i = 0; i <= delays.length; i++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code) || i === delays.length) {
        break;
      }
      await new Promise((r) => setTimeout(r, delays[i]));
    }
  }
  try { fs.unlinkSync(tmpPath); } catch {}
  throw lastErr;
}

function callBridgeOnce(action, payload = {}, { pipePath = getBridgePipePath(), timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: pipePath });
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
      finish(new Error(`Bridge IPC timed out after ${timeoutMs}ms (${action})`));
    }, timeoutMs);

    socket.once("error", (err) => {
      const hint = err?.code === "ENOENT" || err?.code === "ECONNREFUSED"
        ? `Agent Baton broker is not reachable at ${pipePath}.`
        : `Bridge IPC error (${action}): ${err.message}`;
      const wrapped = new Error(hint);
      wrapped.code = err?.code || "BRIDGE_IPC_ERROR";
      finish(wrapped);
    });

    socket.once("connect", () => {
      const frame = JSON.stringify({ action, payload }) + "\n";
      if (Buffer.byteLength(frame, "utf8") > MAX_IPC_BYTES) {
        finish(new Error("Bridge IPC request exceeds size limit"));
        return;
      }
      socket.write(frame);
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_IPC_BYTES) {
        finish(new Error("Bridge IPC response exceeds size limit"));
        return;
      }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        if (msg.ok === false) {
          const e = new Error(msg.error || `Bridge action ${action} failed`);
          if (msg.code) e.code = msg.code;
          finish(e);
        } else {
          finish(null, msg.result);
        }
      } catch (err) {
        finish(new Error(`Invalid JSON response from bridge broker: ${err.message}`));
      }
    });

    socket.once("end", () => {
      if (!done) finish(new Error(`Bridge broker closed connection before replying (${action})`));
    });
  });
}

export async function callBridge(action, payload = {}, { pipePath = getBridgePipePath(), timeoutMs = 30000, autoStartBroker = true, env = process.env } = {}) {
  try {
    return await callBridgeOnce(action, payload, { pipePath, timeoutMs });
  } catch (err) {
    const canAutoStart = autoStartBroker
      && env.AGENT_BATON_NO_AUTOSTART !== "1"
      && pipePath === getBridgePipePath(env)
      && (err?.code === "ENOENT" || err?.code === "ECONNREFUSED");
    if (!canAutoStart) throw err;
    const started = await ensureBrokerRunning({ pipePath, env });
    if (!started) throw err;
    return await callBridgeOnce(action, payload, { pipePath, timeoutMs });
  }
}
