// Read-only lookups in Claude Desktop's own session records (claude-code-sessions/<account>/<org>/local_*.json).
//
// A desktop tab keeps a stable host id (local_…), but its CLI session id changes when a CLI/background transcript is
// imported into the sidebar ("adoptedFromOtherSurface") and in other cases (model switches, rewinds). The record lists
// the current `cliSessionId` and every earlier one in `priorCliSessionIds`, which lets the Broker follow a reply target
// to the session that is actually running now.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CACHE_TTL_MS = 60_000;
let fileListCache = { at: 0, key: "", files: [] };
const lookupCache = new Map();

export function getDesktopSessionRoots(env = process.env) {
  if (typeof env.AGENT_BATON_DESKTOP_SESSIONS_DIR === "string" && env.AGENT_BATON_DESKTOP_SESSIONS_DIR.trim()) {
    return [env.AGENT_BATON_DESKTOP_SESSIONS_DIR.trim()];
  }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
  return [
    path.join(local, "Claude-3p", "claude-code-sessions"),
    path.join(local, "Claude", "claude-code-sessions"),
    path.join(roaming, "Claude-3p", "claude-code-sessions"),
    path.join(roaming, "Claude", "claude-code-sessions"),
  ];
}

function listRecordFiles(env, nowMs) {
  const roots = getDesktopSessionRoots(env);
  const key = roots.join("|");
  if (fileListCache.key === key && nowMs - fileListCache.at < CACHE_TTL_MS) return fileListCache.files;
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && /^local_[^\\/]+\.json$/i.test(e.name)) files.push(full);
    }
  };
  for (const root of roots) walk(root, 0);
  fileListCache = { at: nowMs, key, files };
  return files;
}

function summarize(rec) {
  return {
    hostSessionId: typeof rec?.sessionId === "string" ? rec.sessionId : null,
    cliSessionId: typeof rec?.cliSessionId === "string" ? rec.cliSessionId : null,
    priorCliSessionIds: Array.isArray(rec?.priorCliSessionIds) ? rec.priorCliSessionIds.filter((x) => typeof x === "string") : [],
    title: typeof rec?.title === "string" ? rec.title : null,
    cwd: typeof rec?.cwd === "string" ? rec.cwd : null,
    isArchived: rec?.isArchived === true,
  };
}

function cached(key, nowMs, compute) {
  const hit = lookupCache.get(key);
  if (hit && nowMs - hit.at < CACHE_TTL_MS) return hit.value;
  const value = compute();
  lookupCache.set(key, { at: nowMs, value });
  if (lookupCache.size > 500) {
    for (const k of [...lookupCache.keys()].slice(0, 100)) lookupCache.delete(k);
  }
  return value;
}

// Desktop record that currently or previously ran `cliSessionId`, or null. `cliSessionId` must be a full UUID.
export function findClaudeDesktopSuccessor(cliSessionId, { env = process.env, nowMs = Date.now() } = {}) {
  const id = String(cliSessionId || "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  return cached(`cli:${id}`, nowMs, () => {
    for (const file of listRecordFiles(env, nowMs)) {
      let raw;
      try { raw = fs.readFileSync(file, "utf8"); } catch { continue; }
      if (!raw.includes(id)) continue;
      let rec;
      try { rec = JSON.parse(raw); } catch { continue; }
      const s = summarize(rec);
      if (s.cliSessionId === id || s.priorCliSessionIds.includes(id)) return s;
    }
    return null;
  });
}

export function findDesktopRecordByHostId(hostSessionId, { env = process.env, nowMs = Date.now() } = {}) {
  const host = String(hostSessionId || "").trim();
  if (!/^local_[0-9a-f-]{8,}$/i.test(host)) return null;
  return cached(`host:${host}`, nowMs, () => {
    for (const file of listRecordFiles(env, nowMs)) {
      if (path.basename(file).toLowerCase() !== `${host.toLowerCase()}.json`) continue;
      try { return summarize(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return null; }
    }
    return null;
  });
}

export function clearDesktopSessionCache() {
  fileListCache = { at: 0, key: "", files: [] };
  lookupCache.clear();
}
