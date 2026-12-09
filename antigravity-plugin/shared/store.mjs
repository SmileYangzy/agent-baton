import fs from "node:fs";
import { atomicWriteJson, getTasksFilePath } from "./protocol.mjs";

const EMPTY_STATE = () => ({ version: 1, tasks: {}, claudeTasks: {}, reverseRelays: {}, councils: {}, codexTasks: {}, codexRelayJobs: {} });

export function loadTasksStrict(filePath = getTasksFilePath()) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return EMPTY_STATE();
    throw new Error(`Failed to read task store at ${filePath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupted JSON in task store at ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.tasks !== "object" || parsed.tasks === null || Array.isArray(parsed.tasks)) {
    throw new Error(`Invalid task store shape in ${filePath}: expected object with 'tasks' map`);
  }
  if (parsed.claudeTasks !== undefined && (typeof parsed.claudeTasks !== "object" || parsed.claudeTasks === null || Array.isArray(parsed.claudeTasks))) {
    throw new Error(`Invalid task store shape in ${filePath}: expected 'claudeTasks' map`);
  }
  if (parsed.reverseRelays !== undefined && (typeof parsed.reverseRelays !== "object" || parsed.reverseRelays === null || Array.isArray(parsed.reverseRelays))) {
    throw new Error(`Invalid task store shape in ${filePath}: expected 'reverseRelays' map`);
  }
  if (parsed.councils !== undefined && (typeof parsed.councils !== "object" || parsed.councils === null || Array.isArray(parsed.councils))) {
    throw new Error(`Invalid task store shape in ${filePath}: expected 'councils' map`);
  }
  if (parsed.codexTasks !== undefined && (typeof parsed.codexTasks !== "object" || parsed.codexTasks === null || Array.isArray(parsed.codexTasks))) {
    throw new Error(`Invalid task store shape in ${filePath}: expected 'codexTasks' map`);
  }
  if (parsed.codexRelayJobs !== undefined && (typeof parsed.codexRelayJobs !== "object" || parsed.codexRelayJobs === null || Array.isArray(parsed.codexRelayJobs))) {
    throw new Error(`Invalid task store shape in ${filePath}: expected 'codexRelayJobs' map`);
  }
  return {
    ...parsed,
    claudeTasks: parsed.claudeTasks || {},
    reverseRelays: parsed.reverseRelays || {},
    councils: parsed.councils || {},
    codexTasks: parsed.codexTasks || {},
    codexRelayJobs: parsed.codexRelayJobs || {},
  };
}

export function readTasksSnapshot(filePath = getTasksFilePath()) {
  try {
    return loadTasksStrict(filePath);
  } catch {
    return EMPTY_STATE();
  }
}

export class TaskStore {
  constructor(filePath = getTasksFilePath()) {
    this.filePath = filePath;
    this._queue = Promise.resolve();
    this._state = loadTasksStrict(filePath);
  }

  getSnapshot() {
    return structuredClone(this._state);
  }

  getTask(conversationId) {
    const t = this._state.tasks[conversationId];
    return t ? structuredClone(t) : null;
  }

  getClaudeTask(sessionId) {
    const t = this._state.claudeTasks?.[sessionId];
    return t ? structuredClone(t) : null;
  }

  getReverseRelay(relayId) {
    const r = this._state.reverseRelays?.[relayId];
    return r ? structuredClone(r) : null;
  }

  getCouncil(councilId) {
    const c = this._state.councils?.[councilId];
    return c ? structuredClone(c) : null;
  }

  listCouncils({ limit = 20 } = {}) {
    const items = Object.values(this._state.councils || {});
    items.sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
    return items.slice(0, Math.max(1, Math.min(limit, 100))).map((c) => structuredClone(c));
  }

  getCodexTask(key) {
    const t = this._state.codexTasks?.[key];
    return t ? structuredClone(t) : null;
  }

  listCodexTasks({ limit = 30 } = {}) {
    const items = Object.values(this._state.codexTasks || {});
    items.sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
    return items.slice(0, Math.max(1, Math.min(limit, 100))).map((t) => structuredClone(t));
  }

  getCodexRelayJob(deliveryId) {
    const j = this._state.codexRelayJobs?.[deliveryId];
    return j ? structuredClone(j) : null;
  }

  listTasks({ claudeSessionId = null, limit = 20 } = {}) {
    let items = Object.values(this._state.tasks);
    if (claudeSessionId) {
      items = items.filter((t) => t.originClaude?.sessionId === claudeSessionId);
    }
    items.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return items.slice(0, Math.max(1, Math.min(limit, 100))).map((t) => structuredClone(t));
  }

  listClaudeTasks({ agyConversationId = null, limit = 20 } = {}) {
    let items = Object.values(this._state.claudeTasks || {});
    if (agyConversationId) {
      items = items.filter((t) => t.originAgyConversationId === agyConversationId);
    }
    items.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return items.slice(0, Math.max(1, Math.min(limit, 100))).map((t) => structuredClone(t));
  }

  mutate(fn) {
    const next = this._queue.then(async () => {
      const beforeJson = JSON.stringify(this._state);
      const draft = structuredClone(this._state);
      draft.claudeTasks ||= {};
      draft.reverseRelays ||= {};
      draft.councils ||= {};
      draft.codexTasks ||= {};
      draft.codexRelayJobs ||= {};
      const outcome = await fn(draft);
      if (JSON.stringify(draft) !== beforeJson) {
        await atomicWriteJson(this.filePath, draft);
        this._state = draft;
      }
      return outcome;
    });
    this._queue = next.catch(() => {});
    return next;
  }
}
