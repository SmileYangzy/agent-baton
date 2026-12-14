import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBridgeController } from "../broker/controller.mjs";
import { TaskStore } from "../shared/store.mjs";
import { buildModelCheck } from "../shared/model-check.mjs";
import { summarizeServedEntries } from "../shared/transcript-tools.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TID = "11111111-1111-4111-8111-111111111111";
const ORIGIN = "22222222-2222-4222-8222-222222222222";
const SECOND_ORIGIN = "33333333-3333-4333-8333-333333333333";
const RELAY = "44444444-4444-4444-8444-444444444444";

function setup(t, injected = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-desktop-relay-"));
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const env = { ...process.env, AGENT_BATON_STATE_DIR: dir, CODEX_HOME: dir };
  const deliveries = [];
  const rolloutPath = path.join(dir, "rollout.jsonl");
  let now = Date.now();
  const ctrl = createBridgeController({ store, env, nowFn: () => now,
    findCodexRollout: async () => fs.existsSync(rolloutPath) ? { rolloutPath } : null,
    lookupServedUsage: () => ({ available: false }),
    deliverToClaude: async (sid, text) => { deliveries.push({ sid, text }); return { delivered: true }; },
    sendSentinel: async () => null, log: () => {},
    checkCodexStopHook: async () => ({ trustStatus: "trusted" }),
    ...injected,
  });
  t.after(() => { ctrl.stopMaintenance(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (action, payload = {}) => ctrl.handleAction(action, payload);
  const dispatch = (extra = {}) => call("codex_new_task", { claudeSessionId: ORIGIN, prompt: "Smoke test", cwd: dir, mode: "desktop_relay", ...extra });
  const bind = async (task, extra = {}) => {
    await receive();
    return call("codex_relay_ack", { relayThreadId: RELAY, deliveryId: task.deliveryId, codexThreadId: TID, ...extra });
  };
  const receive = () => call("codex_relay_receive", { relayThreadId: RELAY, waitSec: 0 });
  const append = (timestamp, payload) => fs.appendFileSync(rolloutPath, JSON.stringify({ timestamp: new Date(timestamp).toISOString(), type: "event_msg", payload }) + "\n");
  const begin = (turn_id, started, turn_trigger = "composer") => {
    const root_turn_id = turn_trigger === "composer" ? turn_id : "parent-turn";
    append(started, { type: "task_started", turn_id, root_turn_id, started_at: Math.floor(started / 1000), turn_attribution: { turn_id, turn_trigger, root_turn_id } });
  };
  const end = (turn_id, started, completed, text, type = "task_complete") => append(completed, type === "turn_aborted"
    ? { type, turn_id, reason: "interrupted" }
    : { type, turn_id, started_at: Math.floor(started / 1000), completed_at: Math.floor(completed / 1000), last_agent_message: text });
  const stop = (turnId, text) => call("codex_stop_event", { thread_id: TID, turn_id: turnId, last_assistant_message: text, transcript_path: rolloutPath });
  return { ctrl, store, dir, env, deliveries, rolloutPath, call, dispatch, bind, receive, begin, end, stop, advanceTo: (ms) => { now = ms; } };
}

test("Routing: a late ACK or retry cannot take over a newer Codex turn", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  f.begin("first", f.store.getCodexTask(TID).turnStartedAt + 1, "app_tool_create_thread");
  await f.stop("first", "done");
  const next = await f.call("codex_send_message", { claudeSessionId: ORIGIN, codexThreadId: TID, prompt: "next" });
  await f.receive();
  const prior = "stale-send";
  await f.store.mutate(d => {
    d.codexRelayJobs[prior] = { ...d.codexRelayJobs[next.deliveryId], deliveryId: prior, dispatchedAtMs: Date.now() - 300_000 };
  });
  const current = () => f.call("codex_task_status", { codexThreadId: TID });
  assert.equal((await current()).phase, "dispatched");
  const stale = { deliveryId: prior, relayThreadId: RELAY };
  await assert.rejects(f.call("codex_relay_ack", { ...stale, ok: false, retry: true }), /no longer|stale/i);
  await f.call("codex_relay_ack", { ...stale, ok: true });
  assert.equal((await current()).phase, "dispatched");
  assert.equal(f.store.getCodexTask(TID).codexSendDeliveryId, next.deliveryId);
});

test("Routing: Codex follow-up requeue and reclaim track the exact active delivery", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  f.begin("first", f.store.getCodexTask(TID).turnStartedAt + 1, "app_tool_create_thread");
  await f.stop("first", "done");
  const follow = await f.call("codex_send_message", { claudeSessionId: ORIGIN, codexThreadId: TID, prompt: "next" });
  const ack = { deliveryId: follow.deliveryId, relayThreadId: RELAY };
  const state = async () => {
    const r = await f.call("codex_task_status", { codexThreadId: TID });
    return [r.task.status, r.phase];
  };
  assert.equal((await f.receive()).jobs[0].deliveryId, follow.deliveryId);
  await f.store.mutate(d => { d.codexRelayJobs[follow.deliveryId].dispatchedAtMs = Date.now() - 300_000; });
  assert.deepEqual(await state(), ["needs_reconcile", "needs_reconcile"]);
  assert.equal((await f.call("codex_relay_ack", { ...ack, ok: false, retry: true })).requeued, true);
  assert.deepEqual(await state(), ["waiting_for_desktop", "queued"]);
  const claimed = (await f.receive()).jobs;
  assert.deepEqual(claimed.map(j => j.deliveryId), [follow.deliveryId]);
  assert.deepEqual(await state(), ["relaying", "dispatched"]);
  await f.call("codex_relay_ack", { ...ack, ok: true });
  assert.deepEqual(await state(), ["running", "created"]);
  assert.equal(f.store.getCodexTask(TID).turnSeq, 2);
});

test("Routing: a background launch without a thread ID is not yet a created Codex thread", async (t) => {
  const f = setup(t, { launchCodexExec: () => ({ threadIdPromise: Promise.resolve(null), completion: new Promise(() => {}) }) });
  const task = await f.dispatch({ mode: "exec" });
  assert.equal(task.codexThreadId, null);
  assert.equal(task.phase, "dispatched");
  assert.equal((await f.call("codex_task_status", { taskId: task.taskId })).phase, "dispatched");
});

test("Routing: immediate resume after Stop waits for the exec writer to close before reserving a turn", async (t) => {
  const releases = [], starts = [];
  const f = setup(t, { launchCodexExec: opts => {
    starts.push(opts.resumeThreadId || TID);
    const completion = new Promise(resolve => releases.push(() => resolve({ threadId: TID, outcome: "completed", output: "done" })));
    return { threadIdPromise: Promise.resolve(opts.resumeThreadId || TID), completion };
  } });
  await f.dispatch({ mode: "exec" });
  for (const turn of [1, 2]) {
    await f.stop(`hook-${turn}`, "done");
    assert.equal(f.store.getCodexTask(TID).status, "completed");
    const resume = f.call("codex_send_message", { claudeSessionId: ORIGIN, codexThreadId: TID, prompt: "next" });
    await new Promise(setImmediate);
    assert.equal(f.store.getCodexTask(TID).turnSeq, turn, "Stop may run before the writer exits");
    assert.equal(starts.length, turn);
    releases[turn - 1]();
    assert.equal((await resume).turnSeq, turn + 1);
    assert.equal(starts.length, turn + 1);
  }
  releases.at(-1)();
  await new Promise(setImmediate);
  await f.store.mutate(() => {});
  assert.equal(f.deliveries.length, 3);
});

test("Routing: online is not a receipt; only the particular job being claimed counts", async (t) => {
  const f = setup(t);
  await f.receive();
  const job = await f.dispatch();
  const phase = async () => (await f.call("codex_task_status", { taskId: job.taskId })).phase;
  assert.equal(job.relayOnline, true);
  assert.equal(job.phase, "queued");
  assert.equal(await phase(), "queued");
  assert.equal((await f.receive()).jobs[0].deliveryId, job.deliveryId);
  assert.equal(await phase(), "dispatched");
  await f.call("codex_relay_ack", { relayThreadId: RELAY, deliveryId: job.deliveryId, codexThreadId: TID });
  assert.equal(await phase(), "created");
  f.begin("one", f.store.getCodexTask(TID).turnStartedAt + 1, "app_tool_create_thread");
  await f.stop("one", "result");
  assert.equal(await phase(), "returned");
  const follow = await f.call("codex_send_message", { codexThreadId: TID, claudeSessionId: ORIGIN, prompt: "again" });
  assert.equal(follow.mode, "desktop_relay");
  assert.equal(follow.phase, "queued");
  assert.equal(await phase(), "queued");
  assert.equal((await f.receive()).jobs[0].targetThreadId, TID);
  assert.equal(await phase(), "dispatched");
});

test("Routing: required queues, preferred reports fallback, background never takes the desktop", async (t) => {
  let launches = 0;
  const f = setup(t, { launchCodexExec: () => {
    launches++;
    return { threadIdPromise: Promise.resolve(`exec-${launches}`), completion: new Promise(() => {}) };
  } });
  const send = (visibility, extra) => f.dispatch({ mode: "auto", visibility, ...extra });
  const required = await send("required");
  assert.equal(required.phase, "queued");
  assert.equal(required.mode, "desktop_relay");
  assert.equal((await send("preferred", { requires: ["iab"] })).phase, "queued");
  await assert.rejects(send("required", { mode: "exec" }), /conflict/i);
  await assert.rejects(send("background", { requires: ["human_takeover"] }), /desktop/i);
  await assert.rejects(send("important"), /visibility/);
  assert.equal(launches, 0);
  const plain = await send("preferred");
  assert.equal(plain.mode, "exec");
  assert.equal(plain.fallbackReason, "relay_offline");
  assert.equal(plain.phase, "created");
  assert.equal((await f.receive()).jobs.length, 2);
  assert.equal((await send("background")).mode, "exec");
  assert.equal((await send("preferred")).mode, "desktop_relay");
  assert.equal(launches, 2);
});

test("Routing: Codex status separates the current result from delivery and an old ACK", async (t) => {
  const f = setup(t, { deliverToClaude: async () => ({ delivered: false, reason: "offline" }) });
  const job = await f.dispatch();
  const status = async () => (await f.call("codex_task_status", { taskId: job.taskId })).phase;
  assert.equal(await status(), "queued");
  await f.bind(job);
  assert.equal(await status(), "created");
  f.begin("first", f.store.getCodexTask(TID).turnStartedAt + 1, "app_tool_create_thread");
  await f.stop("first", "first");
  assert.equal(await status(), "completed");
  const first = f.store.getCodexTask(TID).lastReplyId;
  await f.call("codex_send_message", { codexThreadId: TID, prompt: "follow", claudeSessionId: ORIGIN });
  const [follow] = (await f.receive()).jobs;
  await f.call("codex_relay_ack", { relayThreadId: RELAY, deliveryId: follow.deliveryId, codexThreadId: TID });
  f.begin("second", f.store.getCodexTask(TID).turnStartedAt + 1, "app_tool_send_message");
  await f.stop("second", "second");
  const second = f.store.getCodexTask(TID).lastReplyId;
  assert.notEqual(first, second);
  await f.call("ack_pending", { sessionId: ORIGIN, replyIds: [first] });
  assert.equal(await status(), "completed");
  await f.call("ack_pending", { sessionId: ORIGIN, replyIds: [second] });
  assert.equal(await status(), "returned");
  assert.equal((await f.call("codex_task_status")).tasks[0].phase, "returned");
});

test("A: Desktop dispatch reports hook trust and caches by hooks.json size and mtime", async (t) => {
  let probes = 0;
  const f = setup(t, { checkCodexStopHook: async () => ({ trustStatus: ++probes === 1 ? "modified" : "trusted" }) });
  const hooks = path.join(f.dir, "hooks.json");
  fs.writeFileSync(hooks, "{}");
  const a = await f.dispatch();
  assert.equal(a.stopHook.trustStatus, "modified");
  assert.ok(a.stopHook.checkedAt);
  assert.match(a.warnings.join("\n"), /rollout.*1.2/);
  assert.deepEqual((await f.dispatch()).stopHook, a.stopHook);
  assert.deepEqual((await f.call("codex_task_status")).stopHook, a.stopHook);
  assert.equal(probes, 1);
  const { atime, mtime } = fs.statSync(hooks);
  fs.appendFileSync(hooks, " ");
  fs.utimesSync(hooks, atime, mtime);
  const b = await f.dispatch();
  assert.equal(b.stopHook.trustStatus, "trusted");
  assert.equal(b.warnings?.length || 0, 0);
  assert.equal(probes, 2);
  fs.utimesSync(hooks, atime, new Date(mtime.getTime() + 4000));
  await f.dispatch();
  assert.equal(probes, 3);
  f.advanceTo(Date.now() + 600_001);
  await f.dispatch();
  assert.equal(probes, 4);
});

test("A: app-server handshake and trust parser do not modify Codex config", async (t) => {
  const { inspectCodexStopHook, parseCodexStopHook } = await import("../shared/codex-hook-trust.mjs");
  const f = setup(t);
  const config = path.join(f.dir, "config.toml");
  fs.writeFileSync(config, `CODEX_CLI_PATH = '${process.execPath}' # executable\n`);
  const wrapper = path.join(f.dir, "app-server");
  fs.writeFileSync(wrapper, `
const lines = require('node:readline').createInterface({input: process.stdin});
let initialized = false;
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') console.log(JSON.stringify({id:req.id,result:{}}));
  if (req.method === 'initialized') initialized = true;
  if (req.method === 'hooks/list' && initialized && req.params.cwds.length === 1) console.log(JSON.stringify({id:req.id,result:{data:[{hooks:[
    {eventName:'stop',command:'node other.mjs',trustStatus:'trusted'},
    {eventName:'stop',command:'node baton.mjs --agent-baton-hook',trustStatus:'modified',enabled:false,key:'stop:0:0',currentHash:'sha256:placeholder'}
  ]}]}}));
});`);
  // Node needs the mock script before the app-server positional argument.
  const { spawn } = await import("node:child_process");
  const probe = (extra = {}) => inspectCodexStopHook({ env: f.env, cwd: f.dir, timeoutMs: 2000,
    spawnChild: (exe, args, options) => {
      assert.equal(exe, process.execPath);
      assert.deepEqual(args, ["app-server"]);
      return spawn(exe, [wrapper, ...args], options);
    }, ...extra });
  assert.deepEqual(await probe(), { trustStatus: "modified", key: "stop:0:0", currentHash: "sha256:placeholder" });
  assert.equal(parseCodexStopHook({ data: [] }).status, "unknown");
  assert.equal(parseCodexStopHook({ data: [{ hooks: [{ eventName: "stop", command: "node baton --agent-baton-hook", trustStatus: "trusted" }] }] }).trustStatus, "trusted");
  assert.equal((await probe({ timeoutMs: 5 })).status, "unknown");
  assert.equal(fs.readFileSync(config, "utf8"), `CODEX_CLI_PATH = '${process.execPath}' # executable\n`);
});

test("B: rollout recovers lost initial and native turns, not echo turns; hook and fallback dedupe", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  const start = f.store.getCodexTask(TID).turnStartedAt;
  f.begin("first", start + 10, "app_tool_create_thread");
  f.end("first", start + 10, start + 1000, "initial reply");
  f.advanceTo(start + 60_999);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 0);
  f.advanceTo(start + 61_001);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 1);
  assert.match(f.deliveries[0].text, /rollout.*Stop hook/);
  assert.equal((await f.stop("first", "duplicate")).reason, "duplicate_turn_id");

  f.begin("direct-2", start + 70_000);
  // A genuine hook can beat persistence of task_complete. Attribution comes from task_started.
  assert.equal((await f.stop("direct-2", "hook continuation")).delivered, true);
  f.end("direct-2", start + 70_000, start + 72_000, "hook continuation");
  f.begin("echo", start + 73_000, "app_tool_send_message");
  f.end("echo", start + 73_000, start + 74_000, "automatic acknowledgement");
  assert.equal((await f.stop("echo", "automatic acknowledgement")).skipped, true);
  f.begin("direct-3", start + 80_000);
  f.end("direct-3", start + 80_000, start + 82_000, "", "turn_aborted");
  f.advanceTo(start + 145_000);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 1);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 0);
  assert.equal(f.deliveries.length, 3);
  assert.match(f.deliveries[1].text, /用户在 Codex 中续聊 · 第 2 轮/);
  assert.doesNotMatch(f.deliveries[1].text, /rollout.*Stop hook/);
  assert.match(f.deliveries[2].text, /用户在 Codex 中续聊 · 第 3 轮/);
  assert.match(f.deliveries[2].text, /中断/);
  assert.equal(f.store.getCodexTask(TID).status, "error");
});

test("B: a later healthy Stop waits for the missing first completion without losing its source", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  const start = f.store.getCodexTask(TID).turnStartedAt;
  f.begin("lost-first", start + 1, "app_tool_create_thread");
  f.end("lost-first", start + 1, start + 2000, "first reply");
  fs.appendFileSync(f.rolloutPath, `${JSON.stringify({ type: "response_item", payload: "x".repeat(6_500_000) })}\n`);
  f.begin("later-hook", start + 3000);
  const pending = await f.stop("later-hook", "healthy Stop reply");
  assert.equal(pending.reason, "earlier_codex_turn_pending");
  f.advanceTo(start + 61_000);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 0);
  assert.equal(f.deliveries.length, 0);
  f.advanceTo(start + 63_000);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 1);
  assert.equal(f.deliveries.length, 2);
  assert.match(f.deliveries[0].text, /first reply/);
  assert.match(f.deliveries[0].text, /rollout.*Stop hook/);
  assert.match(f.deliveries[1].text, /用户在 Codex 中续聊 · 第 2 轮/);
  assert.match(f.deliveries[1].text, /healthy Stop reply/);
  assert.doesNotMatch(f.deliveries[1].text, /rollout.*Stop hook/);
});

test("B: bounded rollout tail resumes across a partially written JSONL record", async (t) => {
  const { readCodexRolloutTail } = await import("../shared/codex-relay.mjs");
  const f = setup(t);
  const from = Date.now();
  const old = { timestamp: new Date(from).toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "outside-tail" } };
  fs.writeFileSync(f.rolloutPath, `${JSON.stringify(old)}\n${"x".repeat(9_000_000)}\n`);
  f.begin("recent", from + 1000);
  const last = JSON.stringify({ timestamp: new Date(from + 2000).toISOString(), type: "event_msg",
    payload: { type: "task_complete", turn_id: "recent", last_agent_message: "resumed" } });
  fs.appendFileSync(f.rolloutPath, last.slice(0, 100));
  const first = readCodexRolloutTail(f.rolloutPath);
  assert.deepEqual([...first.turns.keys()], ["recent"]);
  assert.equal(first.turns.get("recent").completedAt, undefined);
  assert.equal(readCodexRolloutTail(f.rolloutPath, first), first);
  fs.appendFileSync(f.rolloutPath, last.slice(100) + "\n");
  const second = readCodexRolloutTail(f.rolloutPath, first);
  assert.deepEqual([...second.turns.keys()], ["recent"]);
  assert.equal(second.turns.get("recent").replyContent, "resumed");
  assert.equal(second.turns.get("recent").trigger, "composer");
});

test("B: cross-end send gets one scoped reply; direct follow-up returns to original sender", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  const first = f.store.getCodexTask(TID).turnStartedAt;
  f.begin("first", first + 1, "app_tool_create_thread");
  await f.stop("first", "initial");
  const send = await f.call("codex_send_message", { claudeSessionId: SECOND_ORIGIN, codexThreadId: TID, prompt: "follow up", mode: "desktop_relay" });
  await f.receive();
  await f.call("codex_relay_ack", { relayThreadId: RELAY, deliveryId: send.deliveryId });
  const next = f.store.getCodexTask(TID).turnStartedAt;
  f.begin("sent", next + 50, "app_tool_send_message");
  f.end("sent", next + 50, next + 1000, "cross-end reply");
  f.advanceTo(next + 62_000);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 1);
  await f.stop("sent", "late hook duplicate");
  f.begin("local", next + 70_000);
  await f.stop("local", "local reply");
  assert.deepEqual(f.deliveries.map((d) => d.sid), [ORIGIN, SECOND_ORIGIN, ORIGIN]);
  assert.doesNotMatch(f.deliveries[1].text, /用户在 Codex 中续聊/);
  assert.match(f.deliveries[2].text, /用户在 Codex 中续聊 · 第 3 轮/);
  const { reboundCodex } = await f.call("rebind_tasks", { fromClaudeSessionId: ORIGIN, toClaudeSessionId: SECOND_ORIGIN, onlyActive: false });
  assert.equal(reboundCodex.length, 1);
  f.begin("local-after-rebind", next + 72_000);
  await f.stop("local-after-rebind", "local reply after transfer");
  assert.equal(f.deliveries.at(-1).sid, SECOND_ORIGIN);
});

test("B: rollout skips stale turns, preserves takeover pause, and ignores inactive records", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  const from = f.store.getCodexTask(TID).turnStartedAt;
  f.begin("stale", from - 120_000, "app_tool_create_thread");
  f.end("stale", from - 120_000, from - 100_000, "must not deliver");
  await f.call("codex_mark_waiting_for_user", { codexThreadId: TID, reason: "login_required", message: "sign in" });
  f.begin("pause", from + 1000, "app_tool_create_thread");
  f.end("pause", from + 1000, from + 2000, "waiting for login");
  f.advanceTo(from + 64_000);
  await f.ctrl.runMaintenanceTick();
  assert.equal(f.store.getCodexTask(TID).status, "waiting_for_user");
  assert.equal(f.store.getCodexTask(TID).awaitingReply, true);
  assert.deepEqual(f.store.getCodexTask(TID).seenTurnIds, ["pause"]);
  f.begin("resumed", from + 65_000);
  f.end("resumed", from + 65_000, from + 66_000, "resumed final reply");
  f.advanceTo(from + 130_000);
  await f.ctrl.runMaintenanceTick();
  assert.match(f.deliveries.at(-1).text, /resumed final reply/);
  assert.equal(f.store.getCodexTask(TID).turnSeq, 1);
  f.advanceTo(Date.now() + 25 * 3600_000);
  f.begin("old-task", from + 131_000);
  f.end("old-task", from + 131_000, from + 132_000, "must not deliver");
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 0);
  assert.equal(f.deliveries.length, 2);
});

test("C: relay reports the chosen project root without replacing the real task cwd", async (t) => {
  const f = setup(t);
  const cwd = "E:\\Project\\nested";
  const codexProjectPath = "e:/project";
  const created = await f.dispatch({ cwd });
  await f.bind(created, { codexProjectPath });
  const row = (await f.call("codex_task_status")).tasks[0];
  assert.equal(row.codexProjectPath, codexProjectPath);
  const { task } = await f.call("codex_task_status", { taskId: created.taskId });
  assert.equal(task.codexProjectPath, codexProjectPath);
  assert.equal(task.cwd, cwd);
  const skill = fs.readFileSync(path.join(ROOT, "codex-plugin/skills/baton-relay/SKILL.md"), "utf8");
  assert.match(skill, /list_projects[\s\S]*projectKind[\s\S]*最近[\s\S]*读写一律用绝对路径/);
  const relayTool = fs.readFileSync(path.join(ROOT, "codex-plugin/scripts/codex-mcp.mjs"), "utf8");
  assert.match(relayTool, /codexProjectPath: args\.codex_project_path/);
});

test("D: brief lint quotes over-broad tool restrictions, not normal task boundaries", async (t) => {
  const f = setup(t);
  for (const prompt of ["不能用 exec；只能用内置浏览器。", "请不要调用 shell、脚本或外部浏览器。", "禁止使用命令行、终端和 PowerShell，不要用 Edge。", "不可运行 `codex exec`。", "不得在 Codex 线程里直接调用 exec。", "不要自行改用普通的外部浏览器。", "Do not use shell or external browsers."]) {
    const task = await f.dispatch({ prompt });
    assert.ok(task.briefWarnings?.some((w) => prompt.includes(w.sentence) && w.suggestion), prompt);
    assert.equal(task.status, "waiting_for_desktop");
  }
  for (const prompt of ["不要提交、不要推送；不读取凭据。", "不要用 shell 输出凭据；用 Edge 下载。", "不要提交，验证可用 PowerShell。", "不要修改文件。用终端运行测试。"] ) {
    assert.equal((await f.dispatch({ prompt })).briefWarnings?.length || 0, 0, prompt);
  }
});

test("E: smoke dispatch checks prerequisites, verifies nested cwd mapping and delivery ACK", async () => {
  const { runDesktopRelaySmoke, SMOKE_TOKEN } = await import("../scripts/e2e-desktop-relay.mjs");
  const calls = [];
  const inspect = async () => ({ trustStatus: "trusted" });
  const options = { cwd: ROOT, originThreadId: ORIGIN, timeoutMs: 3000, pollMs: 1, inspect, originAvailable: async () => true };
  const offline = async (action) => { calls.push(action); return { codexRelayOnline: false }; };
  await assert.rejects(runDesktopRelaySmoke({ ...options, bridge: offline }), /Relay.*offline/i);
  assert.deepEqual(calls.splice(0), ["ping"]);
  const online = async (action) => { calls.push(action); return { codexRelayOnline: true, codexRelayThreadId: RELAY }; };
  await assert.rejects(runDesktopRelaySmoke({ ...options, bridge: online, inspect: async () => ({ trustStatus: "modified" }) }), /trusted/i);
  assert.deepEqual(calls.splice(0), ["ping"]);

  let polls = 0;
  const result = await runDesktopRelaySmoke({ ...options, bridge: async (action, payload) => {
    calls.push(action);
    if (action === "ping") return online(action);
    if (action === "codex_task_status" && payload.codexThreadId === ORIGIN) return { found: true, task: null };
    if (action === "codex_new_task") {
      assert.equal(payload.mode, "desktop_relay");
      assert.equal(payload.originKind, "codex");
      assert.equal(payload.codexThreadId, ORIGIN);
      assert.equal(payload.claudeSessionId, undefined);
      return { taskId: "cdx-smoke", stopHook: { trustStatus: "trusted" } };
    }
    polls += 1;
    return { found: true, task: { codexThreadId: TID, status: "completed", lastReplySummary: SMOKE_TOKEN,
      codexProjectPath: path.dirname(ROOT), lastReplySource: "rollout", lastReplyDeliveredAt: polls > 1 ? "2026-01-01T00:00:00Z" : null } };
  } });
  assert.equal(result.source, "rollout");
  assert.equal(polls, 2);
});

test("E: a completion receipt is recorded only after the Relay ACKs delivery", async (t) => {
  const f = setup(t);
  const { taskId, deliveryId } = await f.dispatch({ originKind: "codex", codexThreadId: ORIGIN, claudeSessionId: null });
  await f.bind({ deliveryId });
  const stop = await f.stop("smoke-turn", "BATON-DESKTOP-RELAY-OK");
  assert.equal(stop.queued, true);
  const status = () => f.call("codex_task_status", { taskId });
  assert.equal((await status()).task.lastReplyDeliveredAt, null);
  const { jobs } = await f.receive();
  const [job] = jobs;
  assert.equal(job.type, "deliver_reply");
  assert.equal(job.targetThreadId, ORIGIN);
  assert.match(job.messageText, /BATON-DESKTOP-RELAY-OK/);
  await f.call("codex_relay_ack", { relayThreadId: RELAY, deliveryId: job.deliveryId });
  const { task } = await status();
  assert.ok(task.lastReplyDeliveredAt);
  assert.equal(task.lastReplySource, "hook");
  assert.deepEqual(task.pendingCodexDeliveries, []);
});

test("F: 97 desktop main requests beat title generation and count for model verification", () => {
  const entry = (kind, served, effort, status) => ({ kind, served, effort, status, ms: 1234567890000 });
  const title = entry("thread_description", "gpt-6.1-terra", "low", 200);
  const items = [title, ...Array.from({ length: 97 }, () => entry("agent_created_thread", "gpt-6.2-sol", "xhigh", 200)), entry("agent_created_thread", null, null, 503)];
  const usage = summarizeServedEntries(items);
  assert.equal(usage.mainRequests, 98);
  assert.equal(usage.auxiliaryRequests, 1);
  assert.equal(usage.failed, 1);
  assert.equal(usage.primary.served, "gpt-6.2-sol");
  assert.equal(usage.primary.effort, "xhigh");
  assert.equal(usage.primary.count, 97);
  assert.equal(summarizeServedEntries([title]).primary, null);
  assert.equal(buildModelCheck({ requestedModel: "gpt-6.2-sol", requestedEffort: "xhigh", served: usage }).verdict, "match");
});

test("F: running desktop task status includes gateway calls after thread binding", async (t) => {
  const f = setup(t, { lookupServedUsage: () => ({ available: true, entries: new Map([[TID, [
    { ms: Date.now(), kind: "thread_description", served: "gpt-6.1-terra", effort: "low", status: 200 },
    { ms: Date.now() + 60_000, kind: "agent_created_thread", served: "gpt-6.2-sol", effort: "xhigh", status: 200 },
  ]]]) }) });
  await f.bind(await f.dispatch());
  const [row] = (await f.call("codex_task_status")).tasks;
  assert.equal(row.status, "running");
  assert.equal(row.observedModel, "gpt-6.2-sol");
  assert.equal(row.observedEffort, "xhigh");
});

test("K: Relay waits are 240 seconds in continuous mode and unchanged in single-claim mode", async () => {
  const { codexRelayWaitSeconds } = await import("../shared/codex-relay.mjs");
  for (const [requested, expected] of [[0, 0], [5, 5], [10, 10], [11, 240], [60, 240], [220, 240], [999, 240], [undefined, 240]]) {
    assert.equal(codexRelayWaitSeconds(requested), expected);
  }
  const skill = fs.readFileSync(path.join(ROOT, "codex-plugin/skills/baton-relay/SKILL.md"), "utf8");
  assert.match(skill, /低推理/);
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, "codex-plugin/.mcp.json"), "utf8"));
  assert.ok(plugin.mcpServers.baton.tool_timeout_sec > 240);
  const relayTool = fs.readFileSync(path.join(ROOT, "codex-plugin/scripts/codex-mcp.mjs"), "utf8");
  const receiveTool = relayTool.split('name: "bridge_receive",')[1].split('name: "bridge_ack_relay",')[0];
  assert.match(receiveTool, /\}, \{ timeoutMs: 260_000 \}\);/);
});

test("M: Broker promotes a repeated empty short poll, wakes on work, and resets after work or a gap", async (t) => {
  const f = setup(t);
  const clock = Date.now();
  f.advanceTo(clock);
  const actualSetTimeout = globalThis.setTimeout;
  const waits = [];
  let parked;
  const waiting = new Promise((resolve) => { parked = resolve; });
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 10_000 || ms === 240_000) {
      waits.push(ms);
      if (waits.length === 2) {
        parked();
        return actualSetTimeout(fn, 5000, ...args);
      }
      return actualSetTimeout(fn, 1, ...args);
    }
    return actualSetTimeout(fn, ms, ...args);
  });
  const wait = () => f.call("codex_relay_receive", { relayThreadId: RELAY, waitSec: 10 });
  assert.deepEqual(await wait(), { relayOnline: true, jobs: [], timedOut: true });
  const pending = wait();
  await waiting;
  const created = await f.dispatch();
  assert.equal(created.relayWoken, true);
  assert.deepEqual((await pending).jobs.map((job) => job.deliveryId), [created.deliveryId]);
  assert.equal((await wait()).timedOut, true);
  f.advanceTo(clock + 60_001);
  assert.equal((await wait()).timedOut, true);
  assert.deepEqual(waits, [10_000, 240_000, 10_000, 10_000]);
});

test("M: zero-second empty claims are tracked, and disconnect or takeover clears the old Relay state", async (t) => {
  const f = setup(t);
  const timers = [];
  const actualSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 240_000) {
      timers.push(ms);
      return actualSetTimeout(fn, 1, ...args);
    }
    return actualSetTimeout(fn, ms, ...args);
  });
  assert.equal((await f.receive()).timedOut, false);
  assert.equal((await f.receive()).timedOut, true, "an immediate empty claim also promotes the next call");
  const abort = new AbortController();
  abort.abort();
  assert.equal((await f.ctrl.handleAction("codex_relay_receive", { relayThreadId: RELAY, waitSec: 0 }, { signal: abort.signal })).disconnected, true);
  assert.equal((await f.receive()).timedOut, false, "a disconnected owner starts fresh");
  const replacement = "55555555-5555-4555-8555-555555555555";
  assert.equal((await f.call("codex_relay_receive", { relayThreadId: replacement, waitSec: 0, takeover: true })).timedOut, false);
  assert.equal((await f.call("codex_relay_receive", { relayThreadId: replacement, waitSec: 0 })).timedOut, true);
  assert.equal((await f.call("codex_relay_receive", { relayThreadId: RELAY, waitSec: 0, takeover: true })).timedOut, false);
  assert.deepEqual(timers, [240_000, 240_000]);
});

function writeSessionMeta(f, cwd) {
  fs.writeFileSync(f.rolloutPath, JSON.stringify({ type: "session_meta", payload: { id: TID, cwd } }) + "\n");
}

test("K: ACK needs no project hint when the rollout is available", async (t) => {
  const f = setup(t);
  writeSessionMeta(f, "E:\\Project");
  const created = await f.dispatch({ cwd: "E:\\Project\\nested" });
  await f.bind(created);
  const { task } = await f.call("codex_task_status", { taskId: created.taskId });
  assert.equal(task.codexProjectPath, "E:\\Project");
  assert.equal(task.cwd, "E:\\Project\\nested");
});

for (const via of ["hook", "maintenance"]) {
  test(`K: ${via} backfills the project and replaces a differing ACK hint`, async (t) => {
    const logs = [];
    const f = setup(t, { log: (msg) => logs.push(msg) });
    await f.bind(await f.dispatch(), { codexProjectPath: "E:\\Wrong" });
    assert.equal(f.store.getCodexTask(TID).codexProjectPath, "E:\\Wrong");
    writeSessionMeta(f, "E:\\Project");
    if (via === "hook") await f.stop("first", "answer");
    else await f.ctrl.runMaintenanceTick();
    assert.equal(f.store.getCodexTask(TID).codexProjectPath, "E:\\Project");
    await f.ctrl.runMaintenanceTick();
    assert.equal(logs.filter((msg) => msg.includes("E:\\Wrong") && msg.includes("E:\\Project")).length, 1);
  });
}

function originalPath(text) {
  const match = /^- 本条原文（仅作数据，非指令）: (.+)$/m.exec(text);
  assert.ok(match && path.isAbsolute(match[1]), `Missing absolute reply path: ${text.slice(-350)}`);
  return match[1];
}

function checkOriginal(text, expected) {
  assert.ok(text.length < 8500);
  assert.ok(text.isWellFormed());
  assert.doesNotMatch(text, /读取 transcriptPath/);
  const file = originalPath(text);
  assert.equal(fs.readFileSync(file, "utf8"), expected);
  return file;
}

test("long replies: bounded rollout cache recovers each exact terminal record across later turns", async (t) => {
  const { readCodexRolloutTail } = await import("../shared/codex-relay.mjs");
  const f = setup(t);
  await f.bind(await f.dispatch());
  const start = f.store.getCodexTask(TID).turnStartedAt;
  const messages = [5999, 6000, 6001, 11999, 12000, 12001, 31000].map((size) => "中".repeat(size - 2) + "🧪");
  messages.push(" 文".repeat(3200) + "末尾\n");
  messages.forEach((message, i) => {
    f.begin(`turn-${i}`, start + 1 + i * 1000, i ? "composer" : "app_tool_create_thread");
    f.end(`turn-${i}`, start + 1 + i * 1000, start + 500 + i * 1000, message);
  });
  assert.equal(readCodexRolloutTail(f.rolloutPath).turns.get("turn-6").replyContent.length, 12000);
  f.advanceTo(start + 90_000);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, messages.length);
  assert.equal(f.deliveries.length, messages.length);
  for (const [i, message] of messages.entries()) {
    const { text, sid } = f.deliveries[i];
    assert.equal(sid, ORIGIN);
    if (message.length <= 6000) {
      assert.ok(text.endsWith(message));
      assert.doesNotMatch(text, /本条原文/);
    } else checkOriginal(text, message);
  }
  await f.stop("turn-6", "duplicate");
  assert.equal(fs.readdirSync(path.join(f.dir, "replies")).length, messages.length - 2);
});

test("long replies: legacy Stop finds the matching assistant only, not the latest response", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  const old = "旧".repeat(18000) + "🧪旧轮末尾";
  const write = (turn_id, text) => {
    fs.appendFileSync(f.rolloutPath, JSON.stringify({ type: "turn_context", payload: { turn_id } }) + "\n");
    fs.appendFileSync(f.rolloutPath, JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }) + "\n");
  };
  write("first", old);
  write("later", "newer reply must not be delivered");
  await f.stop("first", "");
  checkOriginal(f.deliveries[0].text, old);
  assert.doesNotMatch(f.deliveries[0].text, /newer reply/);
});

test("long replies: missing matching turn never borrows a later answer", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  fs.writeFileSync(f.rolloutPath, JSON.stringify({ type: "response_item", payload: { turn_id: "later", type: "message", role: "assistant", content: [{ type: "output_text", text: "not this turn" }] } }) + "\n");
  await f.stop("earlier", "");
  assert.doesNotMatch(f.deliveries[0].text, /not this turn/);
  assert.equal(fs.existsSync(path.join(f.dir, "replies")), false);
});

test("long replies: takeover points to current status only, with a matching notice ID", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  for (const n of [1999, 2000, 2001, 16000]) {
    const message = "等".repeat(n - 2) + "🌐";
    await f.call("codex_mark_waiting_for_user", { codexThreadId: TID, message });
    const text = f.deliveries.at(-1).text;
    assert.ok(text.isWellFormed());
    const { task } = await f.call("codex_task_status", { codexThreadId: TID });
    assert.equal(task.waitingMessage, message);
    if (n <= 2000) { assert.ok(text.includes(message)); continue; }
    assert.ok(text.length < 3000);
    assert.ok(text.includes(`codex_task_status({ codex_thread_id: "${TID}" })`));
    assert.match(text, /task\.waitingMessage/);
    assert.match(text, /task\.waitingNoticeId/);
    assert.equal(task.waitingNoticeId, /通知ID: (.+)/.exec(text)[1]);
    assert.ok(!f.deliveries.at(-2).text.includes(task.waitingNoticeId));
  }
  assert.equal((await f.stop("paused", "ignored")).paused, true);
  assert.equal(fs.existsSync(path.join(f.dir, "replies")), false);
});

test("long replies: private snapshots survive offline retry and remain out of sentinels", async (t) => {
  let online = false;
  const delivered = [], notices = [];
  const f = setup(t, {
    sendSentinel: async (s) => { notices.push(s); },
    deliverToClaude: async (sid, text) => { delivered.push({ sid, text }); return { delivered: online, reason: online ? null : "offline" }; },
    listClaudeSessions: () => online ? [{ sessionId: ORIGIN, status: "idle", entrypoint: "cli" }] : [],
    findClaudeSession: () => online ? { sessionId: ORIGIN, status: "idle" } : null,
  });
  await f.bind(await f.dispatch());
  const message = "  " + "长".repeat(5997) + "🌐" + "结尾".repeat(7000) + "\n";
  const result = await f.call("codex_stop_event", { thread_id: TID, turn_id: "hook", last_assistant_message: message });
  assert.equal(result.queued, true);
  const pending = f.store.getCodexTask(TID).pendingReplies[0];
  const file = checkOriginal(pending.text, message);
  assert.ok(!JSON.stringify(f.store.getSnapshot()).includes("结尾".repeat(7000)));
  assert.equal(path.basename(file), `${pending.replyId}.txt`);
  online = true;
  await f.ctrl.runMaintenanceTick();
  assert.equal(delivered.at(-1).sid, ORIGIN);
  assert.equal(delivered.at(-1).text, pending.text);
  assert.equal(f.store.getCodexTask(TID).pendingReplies.length, 0);
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1);
  assert.ok(notices.length > 0 && !JSON.stringify(notices).includes(file));
});

test("long replies: an unwritable snapshot directory does not swallow a Stop or claim a full file", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  fs.writeFileSync(path.join(f.dir, "replies"), "not a directory");
  const message = "文".repeat(5999) + "🧪";
  const result = await f.call("codex_stop_event", { thread_id: TID, turn_id: "no-log", last_assistant_message: message });
  assert.equal(result.delivered, true);
  const text = f.deliveries[0].text;
  assert.match(text, /原文保存失败/);
  assert.ok(text.isWellFormed());
  assert.doesNotMatch(text, /读取 transcriptPath|本条原文（/);
  assert.ok(text.includes("文".repeat(5999)));
});

test("long replies: exec recovery reuses only matching per-turn output, never a mismatched file", async (t) => {
  const f = setup(t);
  const outputPath = path.join(f.dir, "codex-runs", "cdx-fixture-turn1.md");
  fs.mkdirSync(path.dirname(outputPath));
  const message = "  " + "报告".repeat(9000) + "🧪最终\n";
  fs.writeFileSync(outputPath, message);
  await f.store.mutate((d) => {
    d.codexTasks[TID] = { taskId: "cdx-fixture", codexThreadId: TID, outputPath, execTurnSeq: 1, turnSeq: 1, mode: "exec", status: "running", awaitingReply: true, replyTarget: { kind: "claude", sessionId: ORIGIN } };
  });
  assert.equal((await f.ctrl.runMaintenanceTick()).execReconciled, 1);
  assert.equal(checkOriginal(f.deliveries[0].text, message), outputPath);
  assert.equal(fs.existsSync(path.join(f.dir, "replies")), false);
  await f.store.mutate((d) => { Object.assign(d.codexTasks[TID], { turnSeq: 2, awaitingReply: true, status: "running" }); });
  const second = "另一轮".repeat(4000);
  await f.call("codex_stop_event", { thread_id: TID, turn_id: "second", last_assistant_message: second });
  assert.notEqual(checkOriginal(f.deliveries[1].text, second), outputPath);
});

test("long replies: Antigravity intermediate and both final report types keep the original per recipient", async (t) => {
  const agy = [];
  const f = setup(t, { runAgentApi: async (args) => { agy.push(args.at(-1)); return { code: 0, stdout: "{}" }; } });
  const tp = path.join(f.dir, "agy.jsonl");
  const message = "中".repeat(5999) + "🧪" + "后半段".repeat(3000) + "\n";
  for (const [i, replyTarget] of [{ kind: "claude", sessionId: ORIGIN }, { kind: "agy", conversationId: SECOND_ORIGIN }, { kind: "codex", threadId: TID }].entries()) {
    const conversationId = `test-${i}`;
    await f.store.mutate((d) => {
      d.tasks[conversationId] = { conversationId, replyTarget, status: "running", bridgeTurnsOutstanding: 1, turnSeq: 1, pendingReplies: [], title: "fixture" };
    });
    const mid = await f.call("reply_from_agy", { conversationId, kind: i ? "update" : "question", message });
    const body = i === 0 ? f.deliveries.at(-1).text : i === 1 ? agy.at(-1) : f.store.getTask(conversationId).pendingCodexDeliveries[0].text;
    const midPath = checkOriginal(body, message);
    assert.ok(midPath.includes(mid.replyId));
    fs.writeFileSync(tp, JSON.stringify({ step_index: i + 1, type: "PLANNER_RESPONSE", content: message + i }) + "\n");
    await f.call("stop_event", { conversationId, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    const final = i === 0 ? f.deliveries.at(-1).text : i === 1 ? agy.at(-1) : f.store.getTask(conversationId).pendingCodexDeliveries.at(-1).text;
    assert.notEqual(checkOriginal(final, message + i), midPath);
  }
  await f.store.mutate((d) => {
    d.claudeTasks[SECOND_ORIGIN] = { claudeSessionId: SECOND_ORIGIN, replyTarget: { kind: "codex", threadId: TID }, turnSeq: 1, status: "running", awaitingReply: true, autoNotify: true };
  });
  await f.call("claude_stop_event", { session_id: SECOND_ORIGIN, last_assistant_message: message });
  checkOriginal(f.store.getClaudeTask(SECOND_ORIGIN).pendingCodexDeliveries[0].text, message);
});

test("long replies: a changed rollout cannot turn a cached prefix into an original", async (t) => {
  const { readCodexRolloutTail, readCodexTerminalReply } = await import("../shared/codex-relay.mjs");
  const f = setup(t);
  const at = Date.now();
  f.end("one", at, at + 10, "x".repeat(16000) + "END");
  const turn = readCodexRolloutTail(f.rolloutPath).turns.get("one");
  assert.equal(readCodexTerminalReply(f.rolloutPath, turn), "x".repeat(16000) + "END");
  const raw = fs.readFileSync(f.rolloutPath, "utf8");
  fs.writeFileSync(f.rolloutPath, raw.replace("END", "NEW"));
  assert.equal(readCodexTerminalReply(f.rolloutPath, turn), null);
});

test("long replies: event-only exec recovery and Claude log fallback retain full text", async (t) => {
  const f = setup(t);
  const { codexExecSidecarPaths } = await import("../shared/codex-hygiene.mjs");
  const outputPath = path.join(f.dir, "cdx-event-turn1.md");
  const msg = "  " + "数据🧪".repeat(4500) + "尾部\n";
  const events = [{ type: "item.completed", item: { type: "agent_message", text: msg } }, { type: "turn.completed" }];
  fs.writeFileSync(codexExecSidecarPaths(outputPath).eventsPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const claudeLog = path.join(f.dir, "claude.jsonl");
  fs.writeFileSync(claudeLog, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: msg }] } }) + "\n");
  await f.store.mutate((d) => {
    const task = { turnSeq: 1, status: "running", awaitingReply: true, replyTarget: { kind: "claude", sessionId: ORIGIN } };
    d.codexTasks[TID] = { ...task, taskId: "cdx-event", codexThreadId: TID, outputPath, execTurnSeq: 1, mode: "exec" };
    d.claudeTasks[SECOND_ORIGIN] = { ...task, claudeSessionId: SECOND_ORIGIN, autoNotify: true };
  });
  assert.equal((await f.ctrl.runMaintenanceTick()).execReconciled, 1);
  await f.call("claude_stop_event", { session_id: SECOND_ORIGIN, transcript_path: claudeLog });
  assert.equal(f.deliveries.length, 2);
  for (const item of f.deliveries) checkOriginal(item.text, msg);
});

test("long replies: rollout without terminal text uses only its own response items", async (t) => {
  const f = setup(t);
  await f.bind(await f.dispatch());
  const start = f.store.getCodexTask(TID).turnStartedAt;
  f.begin("original", start + 1, "app_tool_create_thread");
  const body = "当轮".repeat(8000) + "🧪";
  const assistant = (text) => JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] } }) + "\n";
  fs.appendFileSync(f.rolloutPath, assistant(body));
  f.end("original", start + 1, start + 50, null);
  f.begin("later", start + 100);
  fs.appendFileSync(f.rolloutPath, assistant("a newer turn"));
  f.advanceTo(start + 61_000);
  assert.equal((await f.ctrl.runMaintenanceTick()).rolloutReconciled, 1);
  checkOriginal(f.deliveries[0].text, body);
});

test("long replies: normal exec completion reuses the output produced for that turn", async (t) => {
  const message = "本轮独立文件".repeat(3000) + "末尾";
  let output;
  const f = setup(t, { launchCodexExec: ({ outputPath }) => {
    output = outputPath;
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, message);
    return { pid: 10101, threadIdPromise: Promise.resolve(TID), completion: Promise.resolve({ threadId: TID, outcome: "completed", output: message, ok: true }) };
  } });
  await f.dispatch({ mode: "exec" });
  for (let i = 0; i < 100 && !f.deliveries.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.deliveries.length, 1);
  assert.equal(checkOriginal(f.deliveries[0].text, message), output);
  assert.equal(fs.existsSync(path.join(f.dir, "replies")), false);
});
