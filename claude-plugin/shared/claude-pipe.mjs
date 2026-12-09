import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { getClaudeSessionsDir } from "./protocol.mjs";

let desktopProcessCache = { checkedAt: 0, running: false };

export function isClaudeDesktopRunning({ env = process.env, platform = process.platform, maxCacheMs = 5000 } = {}) {
  if (env.AGENT_BATON_NO_DESKTOP_PROCESS_PROBE === "1") return false;
  const now = Date.now();
  if (maxCacheMs > 0 && now - desktopProcessCache.checkedAt < maxCacheMs) {
    return desktopProcessCache.running;
  }
  let running = false;
  try {
    if (platform === "win32") {
      const res = spawnSync("tasklist", ["/FI", "IMAGENAME eq Claude.exe", "/NH"], {
        encoding: "utf8",
        timeout: 2500,
        windowsHide: true,
      });
      running = res.status === 0 && /\bclaude\.exe\b/i.test(res.stdout || "");
    } else if (platform === "darwin") {
      const res = spawnSync("pgrep", ["-x", "Claude"], { encoding: "utf8", timeout: 1500 });
      running = res.status === 0;
    }
  } catch {
    running = false;
  }
  desktopProcessCache = { checkedAt: now, running };
  return running;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function canonicalPipeForKey(socketPath, platform = process.platform) {
  if (platform === "win32") {
    const m = /^[\\/]{2}[.?][\\/]pipe[\\/](?:(LOCAL)[\\/])?([^\\/]+)$/i.exec(socketPath);
    if (!m) throw new Error(`Unsupported Windows named pipe path: ${socketPath}`);
    return `\\\\.\\pipe\\${m[1] ? "local\\" : ""}${m[2].toLowerCase()}`;
  }
  return path.resolve(socketPath);
}

export function peerKeyPath(pid, socketPath, sessionsDir = getClaudeSessionsDir(), platform = process.platform) {
  const canonical = canonicalPipeForKey(socketPath, platform);
  const hash = crypto.createHash("sha256").update(canonical).digest("hex");
  return path.join(sessionsDir, `${pid}.${hash}.key`);
}

export function listLiveClaudeSessions(sessionsDir = getClaudeSessionsDir()) {
  if (!fs.existsSync(sessionsDir)) return [];
  const results = [];
  for (const name of fs.readdirSync(sessionsDir)) {
    if (!/^\d+\.json$/.test(name)) continue;
    const full = path.join(sessionsDir, name);
    try {
      const entry = JSON.parse(fs.readFileSync(full, "utf8"));
      const pid = Number(entry?.pid);
      if (!isProcessAlive(pid)) continue;
      if (typeof entry?.sessionId !== "string" || !entry.sessionId) continue;
      results.push({
        pid,
        sessionId: entry.sessionId,
        hostSessionId: entry.hostSessionId || null,
        jobId: entry.jobId || null,
        cwd: entry.cwd || null,
        name: entry.name || null,
        status: entry.status || null,
        entrypoint: entry.entrypoint || null,
        messagingSocketPath: entry.messagingSocketPath || null,
        updatedAt: Number(entry.updatedAt || entry.startedAt || 0),
      });
    } catch {}
  }
  return results.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function findClaudeSessionById(sessionId, sessionsDir = getClaudeSessionsDir()) {
  if (!sessionId) return null;
  const live = listLiveClaudeSessions(sessionsDir);
  return live.find((s) => s.sessionId === sessionId) || null;
}

export function findClaudeSessionBySocket(socketPath, sessionsDir = getClaudeSessionsDir(), platform = process.platform) {
  if (!socketPath) return null;
  const target = platform === "win32" ? socketPath.toLowerCase() : path.resolve(socketPath);
  const live = listLiveClaudeSessions(sessionsDir);
  return live.find((s) => {
    if (!s.messagingSocketPath) return false;
    const cur = platform === "win32" ? s.messagingSocketPath.toLowerCase() : path.resolve(s.messagingSocketPath);
    return cur === target;
  }) || null;
}

export function findClaudeSessionByPid(pid, sessionsDir = getClaudeSessionsDir()) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const file = path.join(sessionsDir, `${pid}.json`);
  if (!fs.existsSync(file) || !isProcessAlive(pid)) return null;
  try {
    const entry = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof entry?.sessionId !== "string" || !entry.sessionId) return null;
    return {
      pid,
      sessionId: entry.sessionId,
      hostSessionId: entry.hostSessionId || null,
      cwd: entry.cwd || null,
      name: entry.name || null,
      status: entry.status || null,
      entrypoint: entry.entrypoint || null,
      messagingSocketPath: entry.messagingSocketPath || null,
      updatedAt: Number(entry.updatedAt || entry.startedAt || 0),
    };
  } catch {
    return null;
  }
}

export function buildCrossSessionFrame({ text, fromName = "antigravity-bridge", fromId = "antigravity-bridge", permissionMode = "prompting", msgId = crypto.randomUUID() }) {
  const safeName = String(fromName).replace(/["<>]/g, "").trim() || "antigravity-bridge";
  const from = `uds:${encodeURIComponent(fromId)}`;
  return {
    msgV: 1,
    msg_id: msgId,
    uuid: msgId,
    type: "user",
    message: {
      role: "user",
      content: `<cross-session-message from="${from}" from-name="${safeName}" from-mode="${permissionMode}">\n${text}\n</cross-session-message>`,
    },
    priority: "next",
    from,
  };
}

export async function sendToClaudeSession(sessionId, text, {
  fromName = "antigravity-bridge",
  fromId = "antigravity-bridge",
  msgId = crypto.randomUUID(),
  sessionsDir = getClaudeSessionsDir(),
  timeoutMs = 5000,
  platform = process.platform,
} = {}) {
  const session = findClaudeSessionById(sessionId, sessionsDir);
  if (!session || !session.messagingSocketPath) {
    return { delivered: false, reason: "offline", sessionId };
  }

  let token = null;
  const keyFile = peerKeyPath(session.pid, session.messagingSocketPath, sessionsDir, platform);
  if (fs.existsSync(keyFile)) {
    try {
      const keyData = JSON.parse(fs.readFileSync(keyFile, "utf8"));
      if (typeof keyData?.peerToken === "string" && keyData.peerToken) {
        token = keyData.peerToken;
      }
    } catch {}
  }
  if (platform === "win32" && !token) {
    return { delivered: false, reason: "missing_peer_key", sessionId, pid: session.pid };
  }

  const frame = buildCrossSessionFrame({ text, fromName, fromId, msgId });
  const payload = (token ? JSON.stringify({ type: "auth", token }) + "\n" : "") + JSON.stringify(frame) + "\n";

  try {
    await new Promise((resolve, reject) => {
      const client = net.connect({ path: session.messagingSocketPath });
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          client.destroy();
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => done(new Error("Claude pipe write timeout")), timeoutMs);
      client.once("error", done);
      client.once("connect", () => {
        client.write(payload, (err) => {
          if (err) return done(err);
          client.end();
          done();
        });
      });
    });
    return {
      delivered: true,
      msgId,
      sessionId,
      pid: session.pid,
      sessionName: session.name,
    };
  } catch (err) {
    return {
      delivered: false,
      reason: err?.code || "pipe_error",
      error: err?.message || String(err),
      sessionId,
      pid: session.pid,
    };
  }
}
