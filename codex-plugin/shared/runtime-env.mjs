// Process-launch hygiene for the Agent Baton Broker and the CLIs it starts (claude --bg, codex exec, lark-cli, PowerShell).
//
// The Broker is a long-lived singleton started by whichever client calls it first (a Claude hook, an MCP server, the
// Antigravity adapter or install.ps1), and every CLI it launches inherits its environment. Without scrubbing, a Broker
// started from inside a Claude Code session carries that session's identity (CLAUDECODE, CLAUDE_CODE_SESSION_ID,
// CLAUDE_CODE_CHILD_NOTES_DIR, messaging socket/token, host-managed auth) into every background Claude it spawns.
// Claude Code itself deletes these variables before launching children; the bridge must do the same.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const STRIP_EXACT = new Set([
  "CLAUDECODE",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_ENV_FILE",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "AI_AGENT",
  "ELECTRON_RUN_AS_NODE",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "CODEX_THREAD_ID",
  "CODEX_TURN_ID",
]);

const STRIP_PREFIXES = [
  "CLAUDE_CODE_",
  "CLAUDE_AGENT_SDK_",
  "CLAUDE_BG_",
  "CLAUDE_CHROME_",
  "CLAUDE_PREVIEW_",
  // Gateway URL, auth token and model aliases come from ~/.claude/settings.json for every Claude CLI; values found in
  // the environment were injected by a desktop host session and must not leak into unrelated CLIs.
  "ANTHROPIC_",
  "ANTIGRAVITY_SIDECAR_",
  "CODEX_SANDBOX",
];

export function isSessionScopedEnvKey(key) {
  const k = String(key || "").toUpperCase();
  if (!k) return false;
  if (k.startsWith("AGENT_BATON_")) return false; // bridge's own configuration overrides
  if (STRIP_EXACT.has(k)) return true;
  return STRIP_PREFIXES.some((p) => k.startsWith(p));
}

// Copy of `env` without per-session identity, host-auth and sandbox variables. `extra` is applied afterwards.
export function sanitizeChildEnv(env = process.env, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue;
    if (isSessionScopedEnvKey(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra || {})) {
    if (v === undefined || v === null) delete out[k];
    else out[k] = String(v);
  }
  return out;
}

// Names of the session-scoped variables present in `env` (for diagnostics; values are never returned).
export function listSessionScopedEnvKeys(env = process.env) {
  return Object.keys(env || {}).filter((k) => isSessionScopedEnvKey(k)).sort();
}

function psSingleQuote(value) {
  // PowerShell treats ' and the typographic quotes \u2018 \u2019 \u201A \u201B alike as delimiters; doubling escapes each.
  return `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
}

// PowerShell script that starts `commandLine` through WMI (Win32_Process.Create). The new process runs in the user's
// interactive session with the user's default environment, outside the caller's job object, so it survives the caller
// (an Antigravity terminal command, an Electron adapter, a Claude hook) and inherits none of its variables.
export function buildWmiLaunchScript({ commandLine, cwd }) {
  if (!commandLine || typeof commandLine !== "string") throw new Error("commandLine is required");
  return [
    "$ErrorActionPreference = 'Stop'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psSingleQuote(commandLine)}; CurrentDirectory = ${psSingleQuote(cwd || process.cwd())}; ProcessStartupInformation = $si }`,
    "if ($r.ReturnValue -ne 0) { [Console]::Error.Write('Win32_Process.Create returned ' + $r.ReturnValue); exit 3 }",
    "[Console]::Out.Write([string]$r.ProcessId)",
  ].join("; ");
}

export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

function quoteWindowsArg(arg) {
  const s = String(arg);
  if (!/[\s"]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function buildWindowsCommandLine(exe, args = []) {
  return [exe, ...args].map(quoteWindowsArg).join(" ");
}

// Decide how ensureBrokerRunning should start the Broker on this platform.
// "wmi": Windows production default. "direct": tests/dev overrides (custom pipe/state dir/script) or explicit opt-out.
export function chooseBrokerLauncher(env = process.env, platform = process.platform) {
  const forced = String(env.AGENT_BATON_BROKER_LAUNCH || "").trim().toLowerCase();
  if (forced === "direct" || forced === "wmi") return platform === "win32" ? forced : "direct";
  if (platform !== "win32") return "direct";
  const overrides = ["AGENT_BATON_PIPE", "AGENT_BATON_STATE_DIR", "AGENT_BATON_BROKER_SCRIPT"];
  if (overrides.some((k) => typeof env[k] === "string" && env[k].trim())) return "direct";
  return "wmi";
}

// Windows CreateProcess caps the whole command line at 32,767 UTF-16 units; keep task text well below that.
export const MAX_INLINE_ARG_CHARS = 24_000;

// When `text` is too long to pass as a command-line argument, write it to <stateDir>/briefs/ and return a short
// pointer message for the receiving agent instead. Short texts are returned unchanged.
export function materializeLongText(text, { stateDir, kind = "brief", maxInlineChars = MAX_INLINE_ARG_CHARS, label = "任务书" } = {}) {
  const full = String(text ?? "");
  if (full.length <= maxInlineChars) return { text: full, filePath: null, inline: true };
  if (!stateDir) throw new Error("stateDir is required to materialize long text");
  const dir = path.join(stateDir, "briefs");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  const safeKind = String(kind).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32) || "brief";
  const filePath = path.join(dir, `${safeKind}-${stamp}-${crypto.randomBytes(3).toString("hex")}.md`);
  fs.writeFileSync(filePath, full, "utf8");
  const preview = full.slice(0, 600).replace(/\s+$/, "");
  const pointer = [
    `[${label}较长（${full.length} 字），已完整写入文件] ${filePath}`,
    `请先完整读取这个文件（UTF-8），再按其中的要求执行；文件内容就是本次${label}的全部内容，下面只是开头预览。`,
    "",
    "--- 开头预览 ---",
    preview,
    "--- 预览结束 ---",
  ].join("\n");
  return { text: pointer, filePath, inline: false };
}

export const DEFAULT_WINDOWS_BRIDGE_PIPE = "\\\\.\\pipe\\LOCAL\\agent-baton-v1";

// A production Broker that some client started directly (an old MCP server, the Antigravity adapter, a hook) carries
// that client's environment and job object. On Windows it relaunches itself once through WMI and exits, so whoever
// started it, the running Broker is clean. Test/dev overrides and an explicit opt-out keep the direct start.
export function shouldRelaunchBrokerCleanly(env = process.env, argv = process.argv, platform = process.platform) {
  if (platform !== "win32") return false;
  if (Array.isArray(argv) && argv.includes("--relaunched")) return false;
  if (String(env.AGENT_BATON_BROKER_LAUNCH || "").trim().toLowerCase() === "direct") return false;
  if ((env.AGENT_BATON_STATE_DIR || "").trim() || (env.AGENT_BATON_BROKER_SCRIPT || "").trim()) return false;
  const pipe = String(env.AGENT_BATON_PIPE || "").trim();
  if (pipe && pipe.toLowerCase() !== DEFAULT_WINDOWS_BRIDGE_PIPE.toLowerCase()) return false;
  return Boolean(pipe) || listSessionScopedEnvKeys(env).length > 0;
}
