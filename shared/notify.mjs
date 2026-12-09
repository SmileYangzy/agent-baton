import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson, getHomeDir, getStateDir } from "./protocol.mjs";
import { sanitizeChildEnv } from "./runtime-env.mjs";

const ALL_EVENTS = ["error", "question", "council_done", "long_complete"];

export function defaultNotifyConfig() {
  return {
    version: 1,
    toast: {
      enabled: true,
      minDurationSec: 60,
      events: [...ALL_EVENTS],
    },
    feishu: {
      enabled: false,
      channel: "lark-cli",
      userId: "",
      chatId: "",
      webhookUrl: "",
      minDurationSec: 60,
      events: [...ALL_EVENTS],
    },
  };
}

export function getNotifyConfigPath(env = process.env) {
  return path.join(getStateDir(env), "notify.json");
}

function normalizeEvents(list, fallback) {
  if (!Array.isArray(list)) return [...fallback];
  const valid = [...new Set(list.map((x) => String(x || "").trim()).filter((x) => ALL_EVENTS.includes(x)))];
  return valid;
}

export function loadNotifyConfig(env = process.env) {
  const defaults = defaultNotifyConfig();
  const file = getNotifyConfigPath(env);
  if (!fs.existsSync(file)) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      version: 1,
      toast: {
        enabled: typeof raw?.toast?.enabled === "boolean" ? raw.toast.enabled : defaults.toast.enabled,
        minDurationSec: Number.isFinite(Number(raw?.toast?.minDurationSec))
          ? Math.max(0, Math.min(Number(raw.toast.minDurationSec), 86400))
          : defaults.toast.minDurationSec,
        events: normalizeEvents(raw?.toast?.events, defaults.toast.events),
      },
      feishu: {
        enabled: typeof raw?.feishu?.enabled === "boolean" ? raw.feishu.enabled : defaults.feishu.enabled,
        channel: raw?.feishu?.channel === "webhook" ? "webhook" : "lark-cli",
        userId: typeof raw?.feishu?.userId === "string" ? raw.feishu.userId.trim() : "",
        chatId: typeof raw?.feishu?.chatId === "string" ? raw.feishu.chatId.trim() : "",
        webhookUrl: typeof raw?.feishu?.webhookUrl === "string" ? raw.feishu.webhookUrl.trim() : "",
        minDurationSec: Number.isFinite(Number(raw?.feishu?.minDurationSec))
          ? Math.max(0, Math.min(Number(raw.feishu.minDurationSec), 86400))
          : defaults.feishu.minDurationSec,
        events: normalizeEvents(raw?.feishu?.events, defaults.feishu.events),
      },
    };
  } catch {
    return defaults;
  }
}

export async function saveNotifyConfig(patch = {}, env = process.env) {
  const cur = loadNotifyConfig(env);
  const next = {
    version: 1,
    toast: {
      enabled: typeof patch.toastEnabled === "boolean"
        ? patch.toastEnabled
        : (typeof patch.toast?.enabled === "boolean" ? patch.toast.enabled : cur.toast.enabled),
      minDurationSec: Number.isFinite(Number(patch.toastMinDurationSec ?? patch.toast?.minDurationSec))
        ? Math.max(0, Math.min(Number(patch.toastMinDurationSec ?? patch.toast?.minDurationSec), 86400))
        : cur.toast.minDurationSec,
      events: normalizeEvents(patch.toastEvents ?? patch.toast?.events, cur.toast.events),
    },
    feishu: {
      enabled: typeof patch.feishuEnabled === "boolean"
        ? patch.feishuEnabled
        : (typeof patch.feishu?.enabled === "boolean" ? patch.feishu.enabled : cur.feishu.enabled),
      channel: (patch.feishuChannel ?? patch.feishu?.channel) === "webhook"
        ? "webhook"
        : ((patch.feishuChannel ?? patch.feishu?.channel) === "lark-cli" ? "lark-cli" : cur.feishu.channel),
      userId: typeof (patch.feishuUserId ?? patch.feishu?.userId) === "string"
        ? String(patch.feishuUserId ?? patch.feishu?.userId).trim()
        : cur.feishu.userId,
      chatId: typeof (patch.feishuChatId ?? patch.feishu?.chatId) === "string"
        ? String(patch.feishuChatId ?? patch.feishu?.chatId).trim()
        : cur.feishu.chatId,
      webhookUrl: typeof (patch.feishuWebhookUrl ?? patch.feishu?.webhookUrl) === "string"
        ? String(patch.feishuWebhookUrl ?? patch.feishu?.webhookUrl).trim()
        : cur.feishu.webhookUrl,
      minDurationSec: Number.isFinite(Number(patch.feishuMinDurationSec ?? patch.feishu?.minDurationSec))
        ? Math.max(0, Math.min(Number(patch.feishuMinDurationSec ?? patch.feishu?.minDurationSec), 86400))
        : cur.feishu.minDurationSec,
      events: normalizeEvents(patch.feishuEvents ?? patch.feishu?.events, cur.feishu.events),
    },
  };
  await atomicWriteJson(getNotifyConfigPath(env), next);
  return next;
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function spawnCapture(exe, args, { env = process.env, timeoutMs = 12_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child;
    try {
      child = spawn(exe, args, {
        env: sanitizeChildEnv(env),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: "", stderr: err?.message || String(err) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      if (!settled) {
        settled = true;
        resolve({ ok: false, code: -1, timedOut: true, stdout, stderr: stderr || "timeout" });
      }
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (d) => { if (stdout.length < 64 * 1024) stdout += d; });
    child.stderr?.setEncoding("utf8").on("data", (d) => { if (stderr.length < 64 * 1024) stderr += d; });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err?.message || String(err) });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

export async function sendWindowsToast({ title, body, dryRun = false, env = process.env } = {}) {
  if (process.platform !== "win32") {
    return { sent: false, skipped: true, reason: "non_windows" };
  }
  const cleanTitle = String(title || "Claude–Antigravity Bridge").replace(/\r?\n/g, " ").slice(0, 140);
  const cleanBody = String(body || "").replace(/\r?\n+/g, " | ").slice(0, 260);
  if (dryRun) {
    return { sent: false, dryRun: true, title: cleanTitle, body: cleanBody };
  }
  const xml = `<toast><visual><binding template="ToastGeneric"><text>${escapeXml(cleanTitle)}</text><text>${escapeXml(cleanBody)}</text></binding></visual></toast>`;
  const xmlB64 = Buffer.from(xml, "utf8").toString("base64");
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
    `$xmlText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${xmlB64}'))`,
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$doc.LoadXml($xmlText)",
    "$toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
    "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
  ].join("; ");
  const encodedCmd = Buffer.from(psScript, "utf16le").toString("base64");
  const res = await spawnCapture(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCmd],
    { env, timeoutMs: 10_000 },
  );
  return { sent: res.ok, error: res.ok ? null : (res.stderr || `exit ${res.code}`) };
}

let cachedLarkOpenId = null;

function resolveLarkCliCommand(env = process.env) {
  if (typeof env.AGENT_BATON_LARK_CLI === "string" && env.AGENT_BATON_LARK_CLI.trim()) {
    return env.AGENT_BATON_LARK_CLI.trim();
  }
  if (process.platform === "win32") {
    const pathEntries = String(env.PATH || env.Path || "").split(";").filter(Boolean);
    for (const dir of pathEntries) {
      for (const name of ["lark-cli.cmd", "lark-cli.exe"]) {
        const full = path.join(dir.trim(), name);
        if (fs.existsSync(full)) return full;
      }
    }
    return "lark-cli.cmd";
  }
  return "lark-cli";
}

function runLarkCli(args, { env = process.env, timeoutMs = 15_000 } = {}) {
  const cmd = resolveLarkCliCommand(env);
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cmd)) {
    const jsEntry = path.join(path.dirname(cmd), "node_modules", "@larksuite", "cli", "scripts", "run.js");
    if (fs.existsSync(jsEntry)) {
      return spawnCapture(process.execPath, [jsEntry, ...args], { env, timeoutMs });
    }
    return Promise.resolve({
      ok: false,
      code: -1,
      stdout: "",
      stderr: `Refusing to run .cmd shim via cmd.exe without verified JS entrypoint (${cmd}). Set AGENT_BATON_LARK_CLI to a direct executable.`,
    });
  }
  return spawnCapture(cmd, args, { env, timeoutMs });
}

export async function discoverLarkUserId(env = process.env) {
  if (cachedLarkOpenId) return cachedLarkOpenId;
  const res = await runLarkCli(["auth", "status"], { env, timeoutMs: 8_000 });
  if (!res.stdout) return "";
  try {
    const parsed = JSON.parse(res.stdout);
    const openId = parsed?.identities?.user?.openId || parsed?.user?.openId || "";
    if (typeof openId === "string" && /^ou_[a-zA-Z0-9]+$/.test(openId.trim())) {
      cachedLarkOpenId = openId.trim();
      return cachedLarkOpenId;
    }
  } catch {}
  return "";
}

function readFallbackFeishuWebhook(env = process.env) {
  try {
    const p = path.join(getHomeDir(env), ".claude", "feishu.json");
    if (!fs.existsSync(p)) return "";
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    if (parsed?.mode && parsed.mode !== "off" && typeof parsed.webhook_url === "string") {
      return parsed.webhook_url.trim();
    }
  } catch {}
  return "";
}

export async function sendFeishuNotification({
  title,
  body,
  level = "info",
  idempotencyKey = "",
  config = null,
  dryRun = false,
  env = process.env,
} = {}) {
  const cfg = config || loadNotifyConfig(env).feishu;
  const markdown = `**${String(title || "Claude–Antigravity Bridge").slice(0, 120)}**\n${String(body || "").slice(0, 1200)}`;

  if (cfg.channel === "webhook" || (!cfg.userId && !cfg.chatId && cfg.webhookUrl)) {
    const url = cfg.webhookUrl || readFallbackFeishuWebhook(env);
    if (!url) return { sent: false, skipped: true, reason: "missing_webhook_url" };
    const template = level === "error" ? "red" : (level === "question" ? "yellow" : "blue");
    const cardPayload = {
      msg_type: "interactive",
      card: {
        header: { title: { tag: "plain_text", content: String(title || "Bridge Notice").slice(0, 100) }, template },
        elements: [{ tag: "markdown", content: String(body || "").slice(0, 1500) }],
      },
    };
    if (dryRun) return { sent: false, dryRun: true, channel: "webhook", payload: cardPayload };
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(cardPayload),
        signal: AbortSignal.timeout(10_000),
      });
      const rawText = await r.text().catch(() => "");
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}
      const hasZeroCode = Boolean(parsed && (parsed.code === 0 || parsed.StatusCode === 0));
      const apiCode = typeof parsed?.code === "number"
        ? parsed.code
        : (typeof parsed?.StatusCode === "number" ? parsed.StatusCode : null);
      const ok = r.ok && hasZeroCode;
      const errMsg = ok
        ? null
        : (parsed?.msg || parsed?.StatusMessage || (!r.ok ? `HTTP ${r.status}` : (apiCode !== null ? `Feishu error code ${apiCode}` : "Unexpected non-Feishu webhook response")));
      return { sent: ok, channel: "webhook", status: r.status, code: apiCode, error: errMsg };
    } catch (err) {
      return { sent: false, channel: "webhook", error: err?.message || String(err) };
    }
  }

  // Default: official lark-cli Bot channel
  const chatId = cfg.chatId || "";
  const userId = chatId ? "" : (cfg.userId || await discoverLarkUserId(env));
  if (!chatId && !userId) {
    return { sent: false, skipped: true, reason: "missing_lark_recipient", channel: "lark-cli" };
  }
  const args = [
    "im",
    "+messages-send",
    "--as",
    "bot",
    ...(chatId ? ["--chat-id", chatId] : ["--user-id", userId]),
    "--markdown",
    markdown,
  ];
  if (idempotencyKey && /^[a-zA-Z0-9_.:-]{4,50}$/.test(idempotencyKey)) {
    args.push("--idempotency-key", idempotencyKey);
  }
  if (dryRun) args.push("--dry-run");
  const res = await runLarkCli(args, { env, timeoutMs: 15_000 });
  return {
    sent: !dryRun && res.ok,
    dryRun,
    channel: "lark-cli",
    recipient: chatId || userId,
    error: res.ok ? null : (res.stderr || res.stdout || `exit ${res.code}`),
  };
}

export async function dispatchSentinelNotification({
  event,
  title,
  body,
  durationSec = 0,
  idempotencyKey = "",
  dryRun = false,
  force = false,
  env = process.env,
  sendToastImpl = sendWindowsToast,
  sendFeishuImpl = sendFeishuNotification,
} = {}) {
  const cfg = loadNotifyConfig(env);
  const out = { event, toast: { skipped: true }, feishu: { skipped: true } };

  const matchesRule = (rule) => {
    if (!rule?.enabled && !force) return false;
    if (force) return true;
    if (!Array.isArray(rule.events) || !rule.events.includes(event)) return false;
    if (event === "long_complete" && durationSec < (rule.minDurationSec ?? 60)) return false;
    return true;
  };

  if (matchesRule(cfg.toast)) {
    try {
      out.toast = await sendToastImpl({ title, body, dryRun, env });
    } catch (err) {
      out.toast = { sent: false, error: err?.message || String(err) };
    }
  }

  if (matchesRule(cfg.feishu)) {
    try {
      const level = event === "error" ? "error" : (event === "question" ? "question" : "info");
      out.feishu = await sendFeishuImpl({
        title,
        body,
        level,
        idempotencyKey,
        config: cfg.feishu,
        dryRun,
        env,
      });
    } catch (err) {
      out.feishu = { sent: false, error: err?.message || String(err) };
    }
  }

  return out;
}
