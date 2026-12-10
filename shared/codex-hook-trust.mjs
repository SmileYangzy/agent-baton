import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { getCodexHomeDir } from "./protocol.mjs";
import { sanitizeChildEnv } from "./runtime-env.mjs";

const UNKNOWN = (reason) => ({ status: "unknown", reason });
const OWNED = /(?:^|[\s"'])--agent-baton-hook(?=$|[\s"'])/i;
const TRUST_STATES = new Set(["trusted", "untrusted", "modified", "managed"]);

export function parseCodexStopHook(result) {
  const entries = result?.data ?? result?.entries;
  if (!Array.isArray(entries)) return UNKNOWN("unexpected hooks/list response");
  const found = entries.flatMap((entry) => Array.isArray(entry?.hooks) ? entry.hooks : [])
    .filter((hook) => /^stop$/i.test(hook?.eventName) && OWNED.test(hook.command ?? ""));
  if (!found.length) return UNKNOWN("Agent Baton Stop hook was not listed");
  // When multiple scopes report the same hook, prefer a non-trusted result over hiding it.
  const hook = found.find((item) => item.trustStatus !== "trusted" || item.enabled === false) || found[0];
  if (!TRUST_STATES.has(hook.trustStatus)) return UNKNOWN("unrecognized Stop hook trust state");
  if (hook.trustStatus === "trusted" && hook.enabled === false) return UNKNOWN("Agent Baton Stop hook is disabled");
  return { trustStatus: hook.trustStatus, currentHash: hook.currentHash ?? null, key: hook.key ?? null };
}

function configuredExecutable(codexHome) {
  try {
    const config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    // CODEX_CLI_PATH may be passed through a TOML table; accept literal and basic quoted paths.
    const match = /^\s*CODEX_CLI_PATH\s*=\s*('([^'\r\n]*)'|"(?:\\.|[^"\\\r\n])*")\s*(?:#.*)?$/m.exec(config);
    if (match) return (match[2] ?? JSON.parse(match[1])).trim();
  } catch {}
  return "";
}

function queryHooks(exe, { env, cwd, timeoutMs, spawnChild }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnChild(exe, ["app-server"], {
        env: sanitizeChildEnv({ ...env, CODEX_HOME: getCodexHomeDir(env) }),
        shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      });
    } catch (err) {
      resolve({ error: err?.code || "spawn failed", unavailable: true });
      return;
    }
    const lines = readline.createInterface({ input: child.stdout });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      try { child.kill(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: "app-server timed out" }), timeoutMs);
    const send = (message) => { if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`); };
    child.stdin.on("error", () => {});
    child.once("error", (err) => finish({ error: err.code || "spawn failed", unavailable: true }));
    child.once("close", (code) => finish({ error: `app-server exited (${code ?? "signal"})` }));
    lines.on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.id !== 1 && msg?.id !== 2) return;
      if (msg.error) { finish({ error: `${msg.id === 1 ? "initialize" : "hooks/list"} failed (${msg.error.code ?? "RPC error"})` }); return; }
      if (msg.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
      } else {
        finish({ result: msg.result });
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-baton-hook-check", version: "1" } } });
  });
}

// This is a diagnostic only. Trust is changed by the user in Codex, never by Baton.
export async function inspectCodexStopHook({ env = process.env, cwd = process.cwd(), timeoutMs = 30_000, spawnChild = spawn } = {}) {
  const deadline = Date.now() + Math.min(timeoutMs, 30_000);
  try {
    const candidates = new Set([env.CODEX_CLI_PATH?.trim(), configuredExecutable(getCodexHomeDir(env)), process.platform === "win32" ? "codex.exe" : "codex"].filter(Boolean));
    for (const exe of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return UNKNOWN("app-server timed out");
      const response = await queryHooks(exe, { env, cwd, timeoutMs: remaining, spawnChild });
      if (response.unavailable) continue;
      return response.error ? UNKNOWN(response.error) : parseCodexStopHook(response.result);
    }
    return UNKNOWN("Codex executable not found or could not be started (CODEX_CLI_PATH or PATH)");
  } catch {
    return UNKNOWN("could not query Codex app-server");
  }
}

export const CODEX_HOOK_TRUST_HELP = "Open Codex Desktop and trust the Agent Baton Stop hook in the hook review prompt (or in Codex settings under Hooks). Then rerun node scripts/check-codex-hook.mjs.";
