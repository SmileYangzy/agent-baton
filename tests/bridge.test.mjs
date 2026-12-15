import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import net from "node:net";
import {
  BRIDGE_BUILD,
  BRIDGE_VERSION,
  FALLBACK_CODEX_MODEL,
  FALLBACK_COUNCIL_CLAUDE_MODEL,
  FALLBACK_COUNCIL_CODEX_MODEL,
  callBridge,
  getCouncilClaudeModel,
  getCouncilCodexModel,
  getDefaultCodexModel,
  inspectClaudeWorkspaceTrust,
  matchAntigravityProject,
  readOrCreateControlSecret,
  readTranscriptInfo,
} from "../shared/protocol.mjs";
import { dispatchSentinelNotification, sendFeishuNotification } from "../shared/notify.mjs";
import { codexExecSidecarPaths, launchPersistentCodexExec, readCodexExecOutcomeFromFiles, readCodexTranscriptTurns, runCodexCouncilMember } from "../shared/codex-hygiene.mjs";
import {
  DEFAULT_WINDOWS_BRIDGE_PIPE,
  buildWindowsCommandLine,
  buildWmiLaunchScript,
  chooseBrokerLauncher,
  listSessionScopedEnvKeys,
  materializeLongText,
  sanitizeChildEnv,
  shouldRelaunchBrokerCleanly,
} from "../shared/runtime-env.mjs";
import { TaskStore } from "../shared/store.mjs";
import { peerKeyPath, sendToClaudeSession } from "../shared/claude-pipe.mjs";
import {
  detectHandoffIntent,
  inspectHandoffChecklist,
  labelTurnTitle,
  scanMagpieUsage,
  summarizeServedEntries,
} from "../shared/transcript-tools.mjs";
import {
  MODEL_CHECK_INSTRUCTION,
  appendModelCheckInstruction,
  asksForModelSelfReport,
  buildModelCheck,
  parseSelfReport,
  resolveModelCheck,
  sameModel,
} from "../shared/model-check.mjs";
import {
  createBridgeController,
  startBridgeServer,
} from "../broker/controller.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stagePlugin(t, plugin) {
  const dir = tempDir("baton-staged-mcp-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(REPO_ROOT, plugin), dir, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "shared"), path.join(dir, "shared"), { recursive: true });
  return dir;
}

function testPipePath() {
  const id = crypto.randomBytes(8).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\LOCAL\\agent-baton-test-${id}`
    : path.join(os.tmpdir(), `agent-baton-test-${id}.sock`);
}

test("Antigravity follow-ups: no implicit cap for new, attached or persisted conversations", async (t) => {
  const dir = tempDir("baton-agy-followups-");
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const tab = crypto.randomUUID();
  const sent = [];
  const ctrl = createBridgeController({
    store, maintenanceIntervalMs: 0, listProjects: () => [], log: () => {},
    resolveTranscript: () => null, callLs: async () => ({}),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") return { code: 0, stdout: JSON.stringify({ response: { newConversation: { conversationId: crypto.randomUUID() } } }) };
      assert.equal(args[0], "send-message");
      if (args.at(-1) === "fail") return { code: 1, stderr: "send failed" };
      sent.push(args.at(-2));
      return { code: 0, stdout: "" };
    },
  });
  t.after(() => { ctrl.stopMaintenance(); fs.rmSync(dir, { recursive: true, force: true }); });
  const create = async (extra = {}) => (await ctrl.handleAction("new_task", { prompt: "start", claudeSessionId: tab, ...extra })).conversationId;
  const follow = (conversationId, extra = {}) => ctrl.handleAction("send_message", { conversationId, claudeSessionId: tab, isAutoFollowup: true, prompt: "next", ...extra });
  const status = conversationId => ctrl.handleAction("task_status", { conversationId });
  await t.test("a completed legacy 5/5 task accepts the sixth turn, rolls back failures and counts manual resets", async () => {
    const id = crypto.randomUUID();
    await store.mutate(draft => { draft.tasks[id] = { conversationId: id, status: "completed", maxAutoFollowups: 5, autoFollowupCount: 5, turnSeq: 6 }; });
    await follow(id);
    assert.equal((await status(id)).maxAutoFollowups, null);
    await assert.rejects(follow(id, { prompt: "fail" }), /send failed/);
    assert.equal(store.getTask(id).autoFollowupCount, 6);
    await follow(id, { isAutoFollowup: false });
    assert.equal(store.getTask(id).autoFollowupCount, 0);
  });
  for (const kind of ["new", "attached"]) await t.test(kind, async () => {
    const id = kind === "new" ? await create() : crypto.randomUUID();
    for (let n = 0; n < 8; n++) await follow(id);
    assert.equal(sent.filter(value => value === id).length, 8);
    assert.equal((await status(id)).maxAutoFollowups, null);
    assert.equal(store.getTask(id).autoFollowupCount, 8);
  });
  await t.test("an explicit broker limit still applies, even when set to five", async () => {
    for (const maxAutoFollowups of [0, 1, 5]) {
      const id = await create({ maxAutoFollowups });
      for (let n = 0; n < maxAutoFollowups; n++) await follow(id);
      await assert.rejects(follow(id), /Auto-followup cap reached/);
      assert.equal((await status(id)).maxAutoFollowups, maxAutoFollowups);
      assert.equal(sent.filter(value => value === id).length, maxAutoFollowups);
    }
  });
});

test("Routing: Claude never borrows an idle tab and never silently downgrades required work", async (t) => {
  const dir = tempDir("baton-route-");
  const sid = crypto.randomUUID(), relay = crypto.randomUUID(), origin = crypto.randomUUID();
  const live = [{ sessionId: relay, hostSessionId: `local_${relay}`, status: "idle", entrypoint: "claude-desktop", messagingSocketPath: "mock" }];
  let sends = 0, starts = 0;
  const ctrl = createBridgeController({ env: { HOME: dir, USERPROFILE: dir, AGENT_BATON_STATE_DIR: dir },
    listClaudeSessions: () => live, findClaudeSession: id => live.find(s => s.sessionId === id),
    checkClaudeDesktopRunning: () => true, inspectClaudeTrust: () => ({ trusted: true }),
    deliverToClaude: async () => { sends++; return { delivered: true }; },
    spawnClaudeBg: async () => { starts++; live.push({ sessionId: sid, entrypoint: "cli" }); return { code: 0, stdout: `backgrounded · ${sid.slice(0,8)}` }; },
    lookupServedUsage: () => ({ available: false }), maintenanceIntervalMs: 0, sendSentinel: async () => {}, log: () => {} });
  t.after(() => { ctrl.stopMaintenance(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (action, args) => ctrl.handleAction(action, args);
  const send = (visibility, extra) => call("claude_new_task", { codexThreadId: origin, prompt: "fixture", cwd: dir, visibility, ...extra });
  await assert.rejects(send("required"), /dedicated/i);
  await assert.rejects(send(undefined, { mode: "desktop_relay" }), /dedicated/i);
  await assert.rejects(send("required", { mode: "background" }), /conflict/i);
  await assert.rejects(send("invalid"), /visibility/);
  await assert.rejects(call("handoff_to_claude", { conversationId: crypto.randomUUID(), cwd: dir, summary: "handoff" }), /dedicated/i);
  assert.deepEqual([starts, sends], [0, 0]);
  const fallback = await send("preferred");
  assert.equal(fallback.fallbackReason, "no_relay_tab");
  assert.equal(fallback.phase, "created");
  await call("relay_config", { action: "set", sessionId: relay });
  const shown = await send("required");
  assert.equal(shown.phase, "awaiting_confirmation");
  const status = async () => (await call("claude_task_status", { relayId: shown.relayId })).phase;
  assert.equal(await status(), "awaiting_confirmation");
  const child = crypto.randomUUID();
  await call("bind_reverse_task", { relayId: shown.relayId, claudeSessionId: child });
  assert.equal(await status(), "created");
  await call("claude_stop_event", { session_id: child, hook_event_name: "Stop", last_assistant_message: "done" });
  assert.equal(await status(), "completed");
  const replies = (await call("codex_peek_pending", { codexThreadId: origin })).replies;
  assert.equal(replies.length, 1);
  await call("codex_ack_pending", { codexThreadId: origin, replyIds: [replies[0].replyId] });
  assert.equal(await status(), "returned");
  assert.equal((await send("background")).mode, "background");
  assert.deepEqual([starts, sends], [2, 1]);
});

test("Routing: draft is opt-in, local, encoded, bounded, and never an automatic dispatch", async (t) => {
  const { desktopDraft } = await import("../shared/desktop-draft.mjs");
  const cwd = tempDir("baton link + 中文");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const prompt = "中文 + % & # ? \nsecond line 🧪";
  const launches = [];
  const draft = args => desktopDraft({ prompt, cwd, target: "claude", ...args }, async url => launches.push(url));
  const preview = await draft({});
  assert.equal(preview.openRequested, false);
  assert.equal(launches.length, 0);
  assert.ok(preview.url.startsWith("claude://code/new?"));
  assert.equal(new URL(preview.url).searchParams.get("folder"), cwd);
  assert.equal(new URL(preview.url).searchParams.get("q"), prompt);
  const opened = await draft({ target: "codex", open: true });
  assert.equal(opened.submitted, false);
  assert.equal(opened.openRequested, true);
  assert.equal(launches.length, 1);
  assert.ok(launches[0].startsWith("codex://threads/new?"));
  assert.equal(new URL(launches[0]).searchParams.get("path"), cwd);
  assert.equal(new URL(launches[0]).searchParams.get("prompt"), prompt);
  for (const bad of [{ target: "file" }, { open: "true" }, { cwd: "relative" }, { cwd: "//server/share" },
    { cwd: path.join(cwd, "missing") }, { prompt: " " }, { prompt: "x\0y" }, { prompt: "中".repeat(3000) }]) {
    await assert.rejects(draft(bad));
  }
  assert.equal(launches.length, 1);
});

test("matchAntigravityProject uses complete Windows path segments and never falls through on explicit miss", () => {
  const projects = [
    { id: "p-res", name: "Research", folders: ["E:\\Research"] },
    { id: "p-papera", name: "PaperA", folders: ["E:\\Research\\PaperA"] },
    { id: "p-wb", name: "Dev-Workbench", folders: ["E:\\Dev-Workbench"] },
  ];

  assert.equal(matchAntigravityProject({ cwd: "E:\\Research" }, projects, "win32")?.id, "p-res");
  assert.equal(matchAntigravityProject({ cwd: "e:\\research\\notes" }, projects, "win32")?.id, "p-res");
  assert.equal(matchAntigravityProject({ cwd: "E:\\Research\\PaperA\\code" }, projects, "win32")?.id, "p-papera");
  assert.equal(matchAntigravityProject({ cwd: "E:\\Research-old\\sub" }, projects, "win32"), null);
  assert.equal(matchAntigravityProject({ projectName: "workbench" }, projects, "win32")?.id, "p-wb");
  // Explicit project miss and ambiguous duplicate display name MUST return null (no fallthrough)!
  assert.equal(matchAntigravityProject({ cwd: "E:\\Research", projectName: "nonexistent" }, projects, "win32"), null);
  assert.equal(matchAntigravityProject({ cwd: "E:\\Research", projectId: "00000000-0000-0000-0000-000000000000" }, projects, "win32"), null);
  const dupProjects = [
    { id: "p-d1", name: "Demo", folders: ["E:\\Demo1"] },
    { id: "p-d2", name: "demo", folders: ["E:\\Demo2"] },
  ];
  // Multi-folder aggregate project (Claude-Workers) MUST NOT hijack single-folder default cwd match,
  // while explicit projectName: "Claude-Workers" still matches cleanly!
  const withWorkers = [
    { id: "p-cw", name: "Claude-Workers", folders: ["E:\\Research", "E:\\Dev-Workbench"] },
    ...projects,
  ];
  assert.equal(matchAntigravityProject({ cwd: "E:\\Research" }, withWorkers, "win32")?.id, "p-res");
  assert.equal(matchAntigravityProject({ cwd: "E:\\Dev-Workbench" }, withWorkers, "win32")?.id, "p-wb");
  assert.equal(matchAntigravityProject({ projectName: "Claude-Workers" }, withWorkers, "win32")?.id, "p-cw");
});

test("TaskStore refuses corrupted tasks.json instead of silently clobbering it", () => {
  const dir = tempDir("agent-baton-corrupt-");
  const file = path.join(dir, "tasks.json");
  try {
    fs.writeFileSync(file, "{not valid json", "utf8");
    assert.throws(() => new TaskStore(file), /Corrupted JSON/);
    assert.equal(fs.readFileSync(file, "utf8"), "{not valid json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stop arriving AFTER runAgentApi returns and WHILE store commit is pending is buffered and delivered", async () => {
  const dir = tempDir("agent-baton-commit-race-");
  const tasksFile = path.join(dir, "tasks.json");
  const transcriptPath = path.join(dir, "transcript_full.jsonl");
  const cid = "22222222-3333-4444-8555-666666666666";
  const tabA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const store = new TaskStore(tasksFile);
  let releaseBlocker;
  const blockerStarted = new Promise((res) => {
    void store.mutate(async () => {
      res();
      await new Promise((r) => { releaseBlocker = r; });
    });
  });
  await blockerStarted;

  const deliveries = [];
  const controller = createBridgeController({
    store,
    runAgentApi: async () => {
      fs.writeFileSync(transcriptPath, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "COMMIT_WINDOW_OK" }) + "\n", "utf8");
      return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: cid } } }), stderr: "" };
    },
    deliverToClaude: async (sessionId, text, opts) => {
      deliveries.push({ sessionId, text, opts });
      return { delivered: true, msgId: opts.msgId, sessionId };
    },
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => transcriptPath,
    readTranscript: (tp, opts) => readTranscriptInfo(tp, opts),
    log: () => {},
  });

  try {
    const createPromise = controller.handleAction("new_task", {
      prompt: "fast task",
      cwd: "E:\\Research",
      claudeSessionId: tabA,
    });
    // Wait a tick so runAgentApi finishes and new_task is now queued behind store blocker
    await new Promise((r) => setTimeout(r, 25));

    const stopRes = await controller.handleAction("stop_event", {
      conversationId: cid,
      transcriptPath,
      modelName: "gemini-4-neon-xhigh",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.equal(stopRes.buffered, true);

    releaseBlocker();
    const created = await createPromise;
    assert.equal(created.status, "completed");
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /COMMIT_WINDOW_OK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lifecycle: follow-up Stop during send-message, duplicate cancel dedupe, cross-tab rebind isolation, concurrent cap, and spool replay", async () => {
  const dir = tempDir("agent-baton-lifecycle-");
  const tasksFile = path.join(dir, "tasks.json");
  const spoolDir = path.join(dir, "spool-stops");
  const transcriptPath = path.join(dir, "transcript_full.jsonl");
  const pipePath = testPipePath();

  const cid = "11111111-2222-4333-8444-555555555555";
  const tabA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const tabB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const deliveries = [];
  let tabAOnline = true;
  let triggerCancelDuringSend = false;

  let controller;
  const runAgentApi = async (subArgs, opts) => {
    if (subArgs[0] === "new-conversation") {
      assert.equal(opts.projectId, "p-res");
      assert.ok(subArgs.includes("--model=gemini-4-neon-xhigh"));
      // Include a trailing non-reply entry (step 2) AFTER PLANNER_RESPONSE (step 1) to test dedupe key stability!
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "TURN1_ANSWER" }) + "\n"
        + JSON.stringify({ step_index: 2, type: "SYSTEM_EVENT", status: "DONE" }) + "\n",
        "utf8",
      );
      return {
        code: 0,
        timedOut: false,
        stdout: JSON.stringify({ response: { newConversation: { conversationId: cid } } }),
        stderr: "",
      };
    }
    if (subArgs[0] === "send-message") {
      assert.ok(subArgs.includes("--as-user"));
      if (triggerCancelDuringSend) {
        triggerCancelDuringSend = false;
        // Fire USER_CANCELED with fullyIdle:false BEFORE send-message even returns!
        await controller.handleAction("stop_event", {
          conversationId: cid,
          transcriptPath,
          modelName: "gemini-4-neon-xhigh",
          terminationReason: "USER_CANCELED",
          fullyIdle: false,
          error: "",
        });
      }
      return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
    }
    throw new Error(`Unexpected subArgs: ${subArgs.join(" ")}`);
  };

  const deliverToClaude = async (sessionId, text, opts) => {
    if (sessionId === tabA && !tabAOnline) {
      return { delivered: false, reason: "offline", sessionId };
    }
    deliveries.push({ sessionId, text, opts });
    return { delivered: true, msgId: opts.msgId, sessionId };
  };

  const store = new TaskStore(tasksFile);
  controller = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store,
    runAgentApi,
    deliverToClaude,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => transcriptPath,
    readTranscript: (tp, opts) => readTranscriptInfo(tp, opts),
    log: () => {},
  });

  const server = await startBridgeServer({ pipePath, controller, log: () => {} });
  try {
    // 1. Dispatch from Tab A with maxAutoFollowups = 1
    const created = await callBridge("new_task", {
      prompt: "Run smoke task",
      cwd: "E:\\Research",
      claudeSessionId: tabA,
      claudeSessionName: "Tab A",
      maxAutoFollowups: 1,
    }, { pipePath });
    assert.equal(created.conversationId, cid);

    // Concurrent Stop events for Turn 1 -> MUST deliver only ONCE!
    const [s1, s2] = await Promise.all([
      callBridge("stop_event", { conversationId: cid, transcriptPath, modelName: "gemini-4-neon-xhigh", terminationReason: "NO_TOOL_CALL", fullyIdle: true }, { pipePath }),
      callBridge("stop_event", { conversationId: cid, transcriptPath, modelName: "gemini-4-neon-xhigh", terminationReason: "NO_TOOL_CALL", fullyIdle: true }, { pipePath }),
    ]);
    assert.equal([s1, s2].filter((r) => r.delivered).length, 1);
    assert.equal([s1, s2].filter((r) => r.skipped).length, 1);
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /TURN1_ANSWER/);

    // 2. Tab A goes offline; send Turn 2 where USER_CANCELED (fullyIdle:false) arrives DURING send-message!
    tabAOnline = false;
    triggerCancelDuringSend = true;
    const sendRes = await callBridge("send_message", {
      conversationId: cid,
      prompt: "Second turn",
      claudeSessionId: tabA,
    }, { pipePath });
    // Post-send MUST preserve 'canceled' status, NOT overwrite it with 'running'!
    assert.equal(sendRes.status, "canceled");

    // Duplicate USER_CANCELED on same turn -> MUST be deduplicated!
    const dupCancel = await callBridge("stop_event", {
      conversationId: cid,
      transcriptPath,
      modelName: "gemini-4-neon-xhigh",
      terminationReason: "USER_CANCELED",
      fullyIdle: true,
    }, { pipePath });
    assert.equal(dupCancel.skipped, true);

    // 3. Tab B sends a follow-up to the SAME conversation (rebind owner -> Tab B) while Tab A's cancel reply is queued!
    await callBridge("send_message", {
      conversationId: cid,
      prompt: "Tab B takeover",
      claudeSessionId: tabB,
    }, { pipePath });

    // Tab B peeking pending replies MUST NOT receive Tab A's queued cancel reply!
    const peekB = await callBridge("peek_pending", { sessionId: tabB }, { pipePath });
    assert.equal(peekB.replies.length, 0);

    // Tab A peeks -> gets its own cancel reply with NO stale TURN1_ANSWER, still retained until ack!
    const peekA1 = await callBridge("peek_pending", { sessionId: tabA }, { pipePath });
    assert.equal(peekA1.replies.length, 1);
    assert.match(peekA1.replies[0].text, /已被用户取消/);
    assert.doesNotMatch(peekA1.replies[0].text, /TURN1_ANSWER/);

    // Peek again before ack -> still there (crash-safe!)
    const peekA2 = await callBridge("peek_pending", { sessionId: tabA }, { pipePath });
    assert.equal(peekA2.replies.length, 1);

    // Ack emitted ID -> now cleared!
    const ackRes = await callBridge("ack_pending", { sessionId: tabA, replyIds: [peekA1.replies[0].replyId] }, { pipePath });
    assert.equal(ackRes.acked, 1);
    const peekA3 = await callBridge("peek_pending", { sessionId: tabA }, { pipePath });
    assert.equal(peekA3.replies.length, 0);

    // 4. Two CONCURRENT automatic sends against cap=1 -> exactly ONE succeeds and ONE rejects!
    const [a1, a2] = await Promise.allSettled([
      callBridge("send_message", { conversationId: cid, prompt: "auto 1", isAutoFollowup: true }, { pipePath }),
      callBridge("send_message", { conversationId: cid, prompt: "auto 2", isAutoFollowup: true }, { pipePath }),
    ]);
    assert.equal([a1, a2].filter((r) => r.status === "fulfilled").length, 1);
    assert.equal([a1, a2].filter((r) => r.status === "rejected").length, 1);

    // 5. Stale spooled Stop from BEFORE current turn MUST be ignored; fresh spooled Stop delivers Turn 3 to Tab B
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "SPOOLED_TURN3_OK" }) + "\n",
      "utf8",
    );
    fs.mkdirSync(spoolDir, { recursive: true });
    fs.writeFileSync(
      path.join(spoolDir, "0000-stale.json"),
      JSON.stringify({ conversationId: cid, transcriptPath, terminationReason: "USER_CANCELED", fullyIdle: true, _spooledAt: 1000 }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(spoolDir, "0001-stop.json"),
      JSON.stringify({ conversationId: cid, transcriptPath, modelName: "gemini-4-neon-xhigh", terminationReason: "NO_TOOL_CALL", fullyIdle: true, _spooledAt: Date.now() + 1000 }),
      "utf8",
    );
    const replayed = await controller.replaySpooledStops(spoolDir);
    assert.equal(replayed, 2);
    assert.equal(fs.readdirSync(spoolDir).length, 0);
    assert.equal(deliveries.at(-1).sessionId, tabB);
    assert.match(deliveries.at(-1).text, /SPOOLED_TURN3_OK/);
    assert.doesNotMatch(deliveries.at(-1).text, /已被用户取消/);

    // 6. Failed send_message rollback MUST preserve mid-task pendingReplies enqueued while send was in flight
    const failDir = tempDir("agent-baton-rollback-");
    try {
      const failStore = new TaskStore(path.join(failDir, "tasks.json"));
      const failCid = "33333333-4444-4555-8666-777777777777";
      let failCtrl;
      failCtrl = createBridgeController({
        store: failStore,
        runAgentApi: async (subArgs) => {
          if (subArgs[0] === "new-conversation") {
            return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: failCid } } }), stderr: "" };
          }
          // While send-message is in flight, a mid-task reply is queued (Tab A offline)
          await failCtrl.handleAction("reply_from_agy", { conversationId: failCid, message: "MID_TASK_NOTE", kind: "update" });
          return { code: 1, timedOut: false, stdout: "", stderr: "boom" };
        },
        deliverToClaude: async () => ({ delivered: false, reason: "offline" }),
        listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
        log: () => {},
      });
      await failCtrl.handleAction("new_task", { prompt: "init", cwd: "E:\\Research", claudeSessionId: tabA });
      await assert.rejects(() => failCtrl.handleAction("send_message", { conversationId: failCid, prompt: "will fail" }), /boom/);
      const peekFail = await failCtrl.handleAction("peek_pending", { sessionId: tabA });
      assert.equal(peekFail.replies.length, 1);
      assert.match(peekFail.replies[0].text, /MID_TASK_NOTE/);
    } finally {
      fs.rmSync(failDir, { recursive: true, force: true });
    }
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L: SessionStart leaves pending replies for the prompt hook or a real maintenance pipe write", async (t) => {
  const plugin = stagePlugin(t, "claude-plugin");
  const dir = tempDir("baton-session-wake-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sid = "11111111-2222-4333-8444-555555555555";
  const hostSessionId = "local_22222222-3333-4444-8555-666666666666";
  const conversationId = "33333333-4444-4555-8666-777777777777";
  const env = { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_PIPE: testPipePath(),
    AGENT_BATON_CLAUDE_SESSIONS_DIR: dir, CLAUDE_CODE_HOST_SESSION_ID: hostSessionId };
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const seed = (replyId) => store.mutate((draft) => {
    draft.tasks[conversationId] = { conversationId, title: "Fixture task", status: "completed",
      originClaude: { sessionId: sid, hostSessionId }, pendingReplies: [{ replyId, targetSessionId: sid,
        createdAt: new Date().toISOString(), text: `Fixture result ${replyId}` }] };
  });
  const hook = (event) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(plugin, "scripts", "session-hook.mjs")], { env, timeout: 8000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr || `hook exited ${code}`)));
    child.stdin.end(JSON.stringify({ session_id: sid, transcript_path: path.join(dir, "transcript.jsonl"),
      cwd: dir, permission_mode: "default", ...event }));
  });
  const startup = (source) => hook({ hook_event_name: "SessionStart", source });
  const prompt = () => hook({ hook_event_name: "UserPromptSubmit", prompt: "Continue" });
  const ctrl = createBridgeController({ env, store, maintenanceIntervalMs: 0,
    findDesktopRecord: () => null, findDesktopSuccessor: () => null,
    deliverToClaude: (id, text, opts) => sendToClaudeSession(id, text, { ...opts, sessionsDir: dir }),
    sendSentinel: async () => null, log: () => {} });
  const actions = [];
  const server = await startBridgeServer({ pipePath: env.AGENT_BATON_PIPE, log: () => {},
    controller: { handleAction: (...args) => { actions.push(args[0]); return ctrl.handleAction(...args); } } });
  try {
    await seed("prompt-reply");
    for (const source of ["resume", "startup"]) assert.equal(await startup(source), "", source);
    assert.deepEqual(actions, [], "a startup must not peek or ack");
    assert.equal(store.getTask(conversationId).pendingReplies.length, 1);
    const ctx = JSON.parse(await prompt()).hookSpecificOutput;
    assert.equal(ctx.hookEventName, "UserPromptSubmit");
    assert.match(ctx.additionalContext, /Fixture result prompt-reply/);
    assert.deepEqual(actions, ["peek_pending", "ack_pending"]);
    assert.equal(store.getTask(conversationId).pendingReplies.length, 0);
    assert.equal(await prompt(), "", "a later prompt does not inject the acknowledged reply");

    // A tab can wake but never submit a prompt. Its first live maintenance tick must write a user frame and ack.
    await seed("maintenance-reply");
    assert.equal(await startup("resume"), "");
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 0);
    const peerPipe = testPipePath();
    const frames = [];
    const peer = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => frames.push(chunk));
    });
    await new Promise((resolve, reject) => { peer.once("error", reject); peer.listen(peerPipe, resolve); });
    try {
      fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid,
        hostSessionId, status: "idle", messagingSocketPath: peerPipe, entrypoint: "claude-desktop-3p" }));
      fs.writeFileSync(peerKeyPath(process.pid, peerPipe, dir), JSON.stringify({ peerToken: "fixture-peer-key" }));
      assert.equal((await ctrl.runMaintenanceTick()).redelivered, 1);
      assert.equal(store.getTask(conversationId).pendingReplies.length, 0);
      assert.equal((await ctrl.runMaintenanceTick()).redelivered, 0);
    } finally {
      await new Promise((resolve) => peer.close(resolve));
    }
    const [auth, frame] = frames.join("").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(auth, { type: "auth", token: "fixture-peer-key" });
    assert.equal(frame.type, "user");
    assert.equal(frame.msg_id, "maintenance-reply");
    assert.match(frame.message.content, /<cross-session-message[\s\S]*Fixture result maintenance-reply/);
  } finally {
    await server.close();
  }

  await seed("offline-reply");
  assert.equal(await startup("startup"), "");
  assert.match(JSON.parse(await prompt()).hookSpecificOutput.additionalContext, /Fixture result offline-reply/);
  assert.equal(store.getTask(conversationId).pendingReplies.length, 1, "offline prompt fallback is read-only");
});

test("MCP stdio server speaks newline-delimited JSON-RPC and negotiates supported protocol versions", async (t) => {
  const mcpScript = path.join(stagePlugin(t, "claude-plugin"), "scripts", "claude-mcp.mjs");
  const child = spawn(process.execPath, [mcpScript], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = [];
  let buf = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "ping" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/list" });

  const start = Date.now();
  while (responses.length < 3 && Date.now() - start < 5000) {
    await new Promise((r) => setTimeout(r, 50));
  }
  child.stdin.end();
  await new Promise((r) => child.once("close", r));

  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.protocolVersion, "2025-03-26");
  assert.equal(responses[1].id, 2);
  assert.deepEqual(responses[1].result, {});
  assert.equal(responses[2].id, 3);
  const toolNames = responses[2].result.tools.map((t) => t.name);
  assert.ok(toolNames.includes("agy_new_task"));
  assert.ok(toolNames.includes("agy_send_message"));
  assert.ok(toolNames.includes("agy_task_status"));
  assert.ok(toolNames.includes("agy_bind_reverse_task"));
  assert.ok(toolNames.includes("agy_list_conversations"));
  assert.ok(toolNames.includes("agy_read_transcript"));
  assert.ok(toolNames.includes("agy_archive_task"));
  assert.ok(toolNames.includes("agy_delete_task"));
  assert.ok(toolNames.includes("agy_handoff"));
  assert.ok(toolNames.includes("bridge_pending_replies"));
  assert.ok(toolNames.includes("bridge_relay_tab"));
  assert.ok(toolNames.includes("rebind_tasks"));
  assert.ok(toolNames.includes("council_start"));
  assert.ok(toolNames.includes("council_status"));
  assert.ok(toolNames.includes("bridge_notify_config"));
  assert.ok(toolNames.includes("bridge_notify_test"));
  assert.ok(toolNames.includes("bridge_hygiene_overview"));
  assert.ok(toolNames.includes("bridge_hygiene_cleanup"));
  assert.ok(toolNames.includes("agy_export_skeleton"));
  assert.ok(toolNames.includes("agy_search_transcript"));
  const readTool = responses[2].result.tools.find((t) => t.name === "agy_read_transcript");
  for (const p of ["from_step", "to_step", "roles", "max_turns"]) {
    assert.ok(readTool.inputSchema.properties[p], `agy_read_transcript missing ${p}`);
  }
  assert.ok(responses[2].result.tools.find((t) => t.name === "agy_new_task").inputSchema.properties.handoff);
});

test("reverse direction: Antigravity -> Claude (existing session, desktop_relay, background fallback, one-shot anti-loop latch, background_tasks deferral)", async () => {
  const dir = tempDir("agent-baton-reverse-");
  const tasksFile = path.join(dir, "tasks.json");
  const pipePath = testPipePath();

  const agyCid = "99999999-8888-4777-8666-555555555555";
  const desktopSid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const childSid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  let liveSessions = [
    {
      pid: 12345,
      sessionId: desktopSid,
      name: "Desktop Hub",
      cwd: "E:\\Research",
      status: "idle",
      entrypoint: "claude-desktop-3p",
      messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-fake",
      updatedAt: Date.now(),
    },
  ];
  const claudeDeliveries = [];
  const agyDeliveries = [];
  const bgSpawns = [];

  const controller = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(tasksFile),
    runAgentApi: async (subArgs) => {
      agyDeliveries.push(subArgs);
      return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
    },
    deliverToClaude: async (sessionId, text, opts) => {
      claudeDeliveries.push({ sessionId, text, opts });
      return { delivered: true, msgId: opts.msgId || "m1", sessionId };
    },
    listClaudeSessions: () => liveSessions,
    findClaudeSession: (sid) => liveSessions.find((s) => s.sessionId === sid) || null,
    spawnClaudeBg: async (opts) => {
      bgSpawns.push(opts);
      return { code: 0, timedOut: false, stdout: "backgrounded · deadbeef · BG Fallback Test", stderr: "" };
    },
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    log: () => {},
  });

  const server = await startBridgeServer({ pipePath, controller, log: () => {} });
  try {
    // 1. List live Claude sessions
    const listed = await callBridge("claude_list_sessions", {}, { pipePath });
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].isDesktop, true);

    // 2. Send to existing Claude Desktop session + verify background_tasks deferral + one-shot Stop latch
    await callBridge("claude_send_message", {
      conversationId: agyCid,
      claudeSessionId: desktopSid,
      prompt: "Check metric table",
      maxAutoFollowups: 1,
    }, { pipePath });
    assert.equal(claudeDeliveries.length, 1);

    // Pause while Claude has in-flight background_tasks -> deferred, awaitingReply stays true
    const deferred = await callBridge("claude_stop_event", {
      session_id: desktopSid,
      hook_event_name: "Stop",
      background_tasks: [{ id: "t1", type: "shell", status: "running" }],
      last_assistant_message: "Waiting for shell...",
    }, { pipePath });
    assert.equal(deferred.deferred, true);
    assert.equal(agyDeliveries.length, 0);

    // Real completion -> delivers back to Antigravity via agentapi send-message --as-user
    const completed = await callBridge("claude_stop_event", {
      session_id: desktopSid,
      hook_event_name: "Stop",
      background_tasks: [],
      last_assistant_message: "CLAUDE_REVERSE_REPLY_OK",
    }, { pipePath });
    assert.equal(completed.delivered, true);
    assert.equal(agyDeliveries.length, 1);
    assert.equal(agyDeliveries[0][0], "send-message");
    assert.equal(agyDeliveries[0][1], "--as-user");
    assert.equal(agyDeliveries[0][3], agyCid);
    assert.match(agyDeliveries[0][4], /CLAUDE_REVERSE_REPLY_OK/);

    // Subsequent manual user chat in that Claude tab -> skipped by one-shot awaitingReply latch (no ping-pong!)
    const extraStop = await callBridge("claude_stop_event", {
      session_id: desktopSid,
      hook_event_name: "Stop",
      last_assistant_message: "User private follow-up",
    }, { pipePath });
    assert.equal(extraStop.skipped, true);
    assert.equal(extraStop.reason, "not_awaiting_reply");
    assert.equal(agyDeliveries.length, 1);

    // Concurrent auto-followup cap on claude_send_message (cap=1): overlapping send rejected while awaitingReply=true;
    // then after reply completes, a second auto-followup hits the cap!
    await callBridge("claude_send_message", { conversationId: agyCid, claudeSessionId: desktopSid, prompt: "auto1", isAutoFollowup: true }, { pipePath });
    await assert.rejects(
      () => callBridge("claude_send_message", { conversationId: "77777777-8888-4777-8666-555555555555", claudeSessionId: desktopSid, prompt: "hijack" }, { pipePath }),
      /busy awaiting a reply/,
    );
    // Stale Stop carrying an old turnSeq MUST be ignored and NOT consume the current turn!
    const staleTurn = await callBridge("claude_stop_event", { session_id: desktopSid, hook_event_name: "Stop", _expectedTurnSeq: 1, last_assistant_message: "OLD_TURN" }, { pipePath });
    assert.equal(staleTurn.skipped, true);
    assert.equal(staleTurn.reason, "stale_turn_seq");
    // Finish auto1 turn cleanly
    await callBridge("claude_stop_event", { session_id: desktopSid, hook_event_name: "Stop", last_assistant_message: "AUTO1_DONE" }, { pipePath });
    // Now auto2 hits cap=1!
    await assert.rejects(
      () => callBridge("claude_send_message", { conversationId: agyCid, claudeSessionId: desktopSid, prompt: "auto2", isAutoFollowup: true }, { pipePath }),
      /Auto-followup cap reached/,
    );

    // Explicit relay_session_id pointing to a non-desktop CLI session MUST be rejected by desktop_relay!
    liveSessions.push({
      pid: 22222,
      sessionId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      name: "CLI Worker",
      cwd: "E:\\Research",
      status: "idle",
      entrypoint: "cli",
      messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-cli",
      updatedAt: Date.now(),
    });
    await assert.rejects(
      () => callBridge("claude_new_task", {
        conversationId: agyCid,
        prompt: "Must reject CLI relay",
        cwd: "E:\\Research",
        mode: "desktop_relay",
        relaySessionId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      }, { pipePath }),
      /not a live Claude Desktop tab/,
    );

    // 3. 'auto' relays only through the dedicated relay tab the user designated (bridge_relay_tab -> relay_config).
    const relayCfg = await callBridge("relay_config", { action: "set", sessionId: desktopSid }, { pipePath });
    assert.equal(relayCfg.relayTab.sessionId, desktopSid);
    const relayRes = await callBridge("claude_new_task", {
      conversationId: agyCid,
      prompt: "Create desktop tab task",
      cwd: "E:\\Research",
      title: "Reverse Relay Test",
    }, { pipePath });
    assert.equal(relayRes.mode, "desktop_relay");
    assert.equal(relayRes.relaySessionId, desktopSid);
    assert.equal(relayRes.relaySelection, "dedicated_relay_tab");

    // Bind new child Claude tab idempotently (and reject hijacking by a third session)
    const b1 = await callBridge("bind_reverse_task", { relayId: relayRes.relayId, claudeSessionId: childSid }, { pipePath });
    assert.equal(b1.bound, true);
    assert.equal(b1.alreadyBound, false);
    const b2 = await callBridge("bind_reverse_task", { relayId: relayRes.relayId, claudeSessionId: childSid }, { pipePath });
    assert.equal(b2.alreadyBound, true);
    await assert.rejects(
      () => callBridge("bind_reverse_task", { relayId: relayRes.relayId, claudeSessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }, { pipePath }),
      /already bound/,
    );

    // Child StopFailure delivers error notice WITHOUT leaking old transcript prose!
    const oldClaudeTranscript = path.join(dir, "old-claude.jsonl");
    fs.writeFileSync(oldClaudeTranscript, JSON.stringify({ type: "assistant", message: { content: "STALE_PREVIOUS_PROSE" } }) + "\n", "utf8");
    const failStop = await callBridge("claude_stop_event", {
      session_id: childSid,
      hook_event_name: "StopFailure",
      error: "rate_limit",
      transcript_path: oldClaudeTranscript,
      background_tasks: [{ id: "bg" }],
    }, { pipePath });
    assert.equal(failStop.outcome, "error");
    assert.equal(failStop.delivered, true);
    assert.match(agyDeliveries.at(-1)[4], /rate_limit/);
    assert.doesNotMatch(agyDeliveries.at(-1)[4], /STALE_PREVIOUS_PROSE/);

    // 4. Failed agentapi return delivery persists in pendingAgyDeliveries and succeeds on replay!
    const retryDir = tempDir("agent-baton-retry-");
    try {
      let failOnce = true;
      const retryDeliveries = [];
      const retryCtrl = createBridgeController({
        env: { ...process.env, AGENT_BATON_STATE_DIR: retryDir },
        store: new TaskStore(path.join(retryDir, "tasks.json")),
        runAgentApi: async (subArgs) => {
          if (failOnce) { failOnce = false; return { code: 1, timedOut: false, stdout: "", stderr: "transient_ls_err" }; }
          retryDeliveries.push(subArgs);
          return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
        },
        deliverToClaude: async () => ({ delivered: true, msgId: "m-retry" }),
        listClaudeSessions: () => [],
        findClaudeSession: () => null,
        spawnClaudeBg: async () => ({ code: 0, timedOut: false, stdout: "backgrounded · a1b2c3d4 · retry test", stderr: "" }),
        log: () => {},
      });
      const launched = await retryCtrl.handleAction("claude_new_task", { conversationId: agyCid, prompt: "retry test", cwd: "E:\\Research", mode: "background" });
      assert.equal(launched.bgJobId, "a1b2c3d4");
      const fullRetrySid = "a1b2c3d4-1111-4222-8333-444444444444";
      const firstStop = await retryCtrl.handleAction("claude_stop_event", { session_id: fullRetrySid, hook_event_name: "Stop", last_assistant_message: "PERSISTED_FOR_RETRY" });
      assert.equal(firstStop.delivered, false);
      assert.equal(retryDeliveries.length, 0);
      const retriedCount = await retryCtrl.replaySpooledStops(path.join(retryDir, "spool-stops"));
      assert.equal(retriedCount, 1);
      assert.equal(retryDeliveries.length, 1);
      assert.match(retryDeliveries[0][4], /PERSISTED_FOR_RETRY/);
    } finally {
      fs.rmSync(retryDir, { recursive: true, force: true });
    }

    // 4. claude_new_task in auto mode falls back to background (`claude --bg`) when no desktop session is open
    liveSessions = [];
    const bgRes = await callBridge("claude_new_task", {
      conversationId: agyCid,
      prompt: "Run headless background Claude task",
      cwd: "E:\\Research",
      title: "BG Fallback Test",
      model: "opus",
    }, { pipePath });
    assert.equal(bgRes.mode, "background");
    assert.equal(bgRes.bgJobId, "deadbeef");
    assert.equal(bgSpawns.length, 1);
    assert.equal(bgSpawns[0].model, "opus");

    const realBgUuid = "deadbeef-0000-4000-8000-111111111111";
    const bgDone = await callBridge("claude_stop_event", {
      session_id: realBgUuid,
      hook_event_name: "Stop",
      last_assistant_message: "BG_CLAUDE_DONE",
    }, { pipePath });
    assert.equal(bgDone.delivered, true);
    assert.match(agyDeliveries.at(-1)[4], /BG_CLAUDE_DONE/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity antigravity-mcp.mjs exposes all 15 bidirectional tools over newline MCP stdio", async (t) => {
  const mcpScript = path.join(stagePlugin(t, "antigravity-plugin"), "scripts", "antigravity-mcp.mjs");
  const child = spawn(process.execPath, [mcpScript], { stdio: ["pipe", "pipe", "pipe"] });
  const responses = [];
  let buf = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  const start = Date.now();
  while (responses.length < 2 && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 50));
  child.stdin.end();
  await new Promise((r) => child.once("close", r));

  assert.equal(responses.length, 2);
  const names = responses[1].result.tools.map((t) => t.name);
  for (const expected of [
    "get_origin_task",
    "reply_to_claude",
    "claude_list_sessions",
    "claude_send_message",
    "claude_new_task",
    "handoff_to_claude",
    "claude_task_status",
    "claude_read_session",
    "bridge_health",
    "rebind_tasks",
    "council_start",
    "council_status",
    "bridge_notify_config",
    "bridge_notify_test",
    "bridge_hygiene_overview",
    "bridge_hygiene_cleanup",
  ]) {
    assert.ok(names.includes(expected), `Missing tool ${expected}`);
  }
  const agyClaudeNew = responses[1].result.tools.find((t) => t.name === "claude_new_task");
  assert.ok(agyClaudeNew.inputSchema.properties.handoff, "Antigravity claude_new_task must expose the handoff flag");
});

test("conversation hygiene: list_conversations, archive_task, unarchive, and delete_task", async () => {
  const dir = tempDir("agent-baton-hygiene-");
  const tasksFile = path.join(dir, "tasks.json");
  const cid = "55555555-6666-4777-8888-999999999999";
  const tabA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const lsCalls = [];
  let archivedState = false;

  const ctrl = createBridgeController({
    store: new TaskStore(tasksFile),
    runAgentApi: async () => ({
      code: 0,
      timedOut: false,
      stdout: JSON.stringify({ response: { newConversation: { conversationId: cid } } }),
      stderr: "",
    }),
    callLs: async (method, body) => {
      lsCalls.push({ method, body });
      if (method === "ListConversations") {
        return {
          conversations: [
            {
              id: cid,
              metadata: { projectId: "p-res", updateTime: "2026-12-06T07:00:00Z" },
              annotations: { title: "Hygiene Test", archived: archivedState },
              state: { runState: "RUN_STATE_IDLE" },
            },
          ],
        };
      }
      if (method === "UpdateConversation") {
        archivedState = Boolean(body?.annotations?.archived);
        return {};
      }
      if (method === "DeleteConversation") {
        return {};
      }
      throw new Error(`Unexpected LS method: ${method}`);
    },
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    log: () => {},
  });

  try {
    await ctrl.handleAction("new_task", { prompt: "test", cwd: "E:\\Research", claudeSessionId: tabA });
    const l1 = await ctrl.handleAction("list_conversations", { projectName: "Research" });
    assert.equal(l1.conversations.length, 1);
    assert.equal(l1.conversations[0].trackedByBridge, true);

    const arch = await ctrl.handleAction("archive_task", { conversationId: cid, archived: true });
    assert.equal(arch.archived, true);
    assert.equal(ctrl.store.getTask(cid).status, "archived");
    assert.equal((await ctrl.handleAction("list_conversations", { includeArchived: false })).conversations.length, 0);
    assert.equal((await ctrl.handleAction("list_conversations", { includeArchived: true })).conversations.length, 1);

    const unarch = await ctrl.handleAction("archive_task", { conversationId: cid, archived: false });
    assert.equal(unarch.archived, false);
    assert.equal(ctrl.store.getTask(cid).status, "completed");

    const del = await ctrl.handleAction("delete_task", { conversationId: cid });
    assert.equal(del.deleted, true);
    assert.equal(del.removedFromLedger, true);
    assert.equal(ctrl.store.getTask(cid), null);
    assert.ok(lsCalls.some((c) => c.method === "DeleteConversation" && c.body.conversationId === cid));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff mode (autoNotify: false), liveRunState, ping health, and send_message rollback", async () => {
  const dir = tempDir("agent-baton-handoff-");
  const tasksFile = path.join(dir, "tasks.json");
  const transcriptPath = path.join(dir, "transcript_full.jsonl");
  const cid = "66666666-7777-4888-8999-000000000001";
  const tabA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const deliveries = [];
  let failNextSend = false;
  let fireStaleStopDuringSend = false;
  let ctrl;

  ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(tasksFile),
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "new-conversation") {
        fs.writeFileSync(
          transcriptPath,
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "HANDOFF_TURN1" }) + "\n",
          "utf8",
        );
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: cid } } }), stderr: "" };
      }
      if (subArgs[0] === "send-message") {
        if (fireStaleStopDuringSend) {
          fireStaleStopDuringSend = false;
          // Duplicate Turn 1 Stop (still at step_index 1 === baseline) arrives while send-message is in flight!
          const staleRes = await ctrl.handleAction("stop_event", {
            conversationId: cid,
            transcriptPath,
            modelName: "gemini-4-neon-xhigh",
            terminationReason: "NO_TOOL_CALL",
            fullyIdle: true,
          });
          assert.equal(staleRes.skipped, true);
          assert.equal(staleRes.reason, "stale_step_index");
        }
        if (failNextSend) {
          failNextSend = false;
          return { code: 1, timedOut: false, stdout: "", stderr: "send_failed" };
        }
        fs.appendFileSync(
          transcriptPath,
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "RESUMED_NOTIFY_TURN2" }) + "\n",
          "utf8",
        );
        return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
      }
      throw new Error(`Unexpected subArgs: ${subArgs.join(" ")}`);
    },
    callLs: async (method) => {
      if (method === "GetConversation") {
        // Real proto3 JSON omits false booleans (annotations.archived absent when unarchived).
        return { conversation: { id: cid, state: { runState: "RUN_STATE_IDLE" }, annotations: { title: "Handoff" } } };
      }
      throw new Error(`Unexpected LS method: ${method}`);
    },
    deliverToClaude: async (sessionId, text, opts) => {
      deliveries.push({ sessionId, text, opts });
      return { delivered: true, msgId: opts.msgId, sessionId };
    },
    listClaudeSessions: () => [{ sessionId: tabA, pid: 1001, name: "Opus Main", cwd: "E:\\Research", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-1" }],
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => transcriptPath,
    readTranscript: (tp, opts) => readTranscriptInfo(tp, opts),
    log: () => {},
  });

  try {
    const created = await ctrl.handleAction("new_task", {
      prompt: "Take over main control per HANDOFF.md",
      cwd: "E:\\Research",
      claudeSessionId: tabA,
      autoNotify: false,
    });
    assert.equal(created.autoNotify, false);

    // Stop hook records completion cleanly without waking or enqueueing anything for origin Claude!
    const stopRes = await ctrl.handleAction("stop_event", {
      conversationId: cid,
      transcriptPath,
      modelName: "gemini-4-neon-xhigh",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.equal(stopRes.skipped, true);
    assert.equal(stopRes.reason, "handoff_auto_notify_disabled");
    assert.equal(stopRes.outcome, "completed");
    assert.equal(deliveries.length, 0);

    const status = await ctrl.handleAction("task_status", { conversationId: cid });
    assert.equal(status.status, "completed");
    assert.equal(status.autoNotify, false);
    assert.equal(status.observedModel, "gemini-4-neon-xhigh");
    assert.equal(status.pendingRepliesCount, 0);
    assert.equal(status.liveRunState, "RUN_STATE_IDLE");
    assert.equal(status.liveArchived, false);

    const healthPing = await ctrl.handleAction("ping", {});
    assert.equal(healthPing.version, BRIDGE_VERSION);
    assert.equal(healthPing.health.trackedForwardTasks, 1);
    assert.equal(healthPing.health.trackedReverseTasks, 0);
    assert.equal(healthPing.health.trackedCouncils, 0);
    assert.equal(healthPing.health.totalPendingClaudeReplies, 0);
    assert.equal(healthPing.health.totalPendingAgyDeliveries, 0);
    assert.equal(healthPing.health.liveClaudeSessionsCount, 1);

    // Failed send_message toggling autoNotify -> true with an interleaved stale Turn-1 Stop
    // MUST ignore the stale Stop (0 deliveries) AND roll back autoNotify back to false!
    fireStaleStopDuringSend = true;
    failNextSend = true;
    await assert.rejects(
      () => ctrl.handleAction("send_message", { conversationId: cid, prompt: "toggle fail", autoNotify: true }),
      /send_failed/,
    );
    assert.equal(deliveries.length, 0);
    assert.equal(ctrl.store.getTask(cid).autoNotify, false);
    assert.equal(ctrl.store.getTask(cid).status, "completed");

    // Successful send_message toggling autoNotify -> true re-enables Stop delivery!
    const sent = await ctrl.handleAction("send_message", { conversationId: cid, prompt: "resume notify", autoNotify: true });
    assert.equal(sent.autoNotify, true);
    const stop2 = await ctrl.handleAction("stop_event", {
      conversationId: cid,
      transcriptPath,
      modelName: "gemini-4-neon-xhigh",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.equal(stop2.delivered, true);
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /RESUMED_NOTIFY_TURN2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("structured transcript readers: read_agy_transcript and read_claude_session", async () => {
  const dir = tempDir("agent-baton-readers-");
  const tasksFile = path.join(dir, "tasks.json");
  const brainDir = path.join(dir, "brain");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  const agyCid = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const claudeSid = "12345678-1234-4123-8123-1234567890ab";

  const agyTp = path.join(brainDir, agyCid, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(agyTp), { recursive: true });
  fs.writeFileSync(agyTp, [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nFirst question\n</USER_REQUEST>" }),
    JSON.stringify({ step_index: 2, type: "TOOL_CALL", content: "HUGE_TOOL_NOISE" }),
    JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "First answer" }),
    JSON.stringify({ step_index: 4, type: "USER_INPUT", content: "<USER_REQUEST>\nSecond question\n</USER_REQUEST>" }),
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "A".repeat(250) }),
  ].join("\n") + "\n", "utf8");

  const claudeTp = path.join(claudeProjectsDir, "E--Research", `${claudeSid}.jsonl`);
  fs.mkdirSync(path.dirname(claudeTp), { recursive: true });
  fs.writeFileSync(claudeTp, [
    JSON.stringify({ type: "user", timestamp: "2026-12-06T01:00:00Z", message: { content: "Base directory for this skill: C:\\foo\nHUGE SKILL PROMPT" } }),
    JSON.stringify({ type: "user", timestamp: "2026-12-06T01:00:01Z", message: { content: "Analyze dataset X" } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-06T01:00:02Z", message: { content: [{ type: "tool_use", name: "Bash" }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-12-06T01:00:03Z", message: { content: [{ type: "tool_result", content: "MEGABYTES_OF_STDOUT" }] } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-06T01:00:04Z", message: { content: [{ type: "tool_use", name: "Read" }, { type: "text", text: "Dataset X looks clean." }] } }),
  ].join("\n") + "\n", "utf8");

  const ctrl = createBridgeController({
    env: {
      ...process.env,
      AGENT_BATON_STATE_DIR: dir,
      AGENT_BATON_BRAIN_DIR: brainDir,
      AGENT_BATON_CLAUDE_PROJECTS_DIR: claudeProjectsDir,
    },
    store: new TaskStore(tasksFile),
    findClaudeSession: () => null,
    log: () => {},
  });

  try {
    const agyRes = await ctrl.handleAction("read_agy_transcript", {
      conversationId: agyCid,
      tailTurns: 2,
      maxCharsPerTurn: 120,
    });
    assert.equal(agyRes.found, true);
    assert.equal(agyRes.totalTurns, 4);
    assert.equal(agyRes.turns.length, 2);
    assert.equal(agyRes.turns[0].role, "user");
    assert.equal(agyRes.turns[0].content, "Second question");
    assert.equal(agyRes.turns[1].role, "assistant");
    assert.match(agyRes.turns[1].content, /^A{120}… \[truncated 130 chars\]$/);

    const claudeRes = await ctrl.handleAction("read_claude_session", {
      claudeSessionId: claudeSid,
      cwd: "E:\\Research\\",
      tailTurns: 3,
    });
    assert.equal(claudeRes.found, true);
    assert.equal(claudeRes.totalTurns, 2);
    assert.equal(claudeRes.turns[0].content, "Analyze dataset X");
    assert.deepEqual(claudeRes.turns[1].toolsUsed, ["Bash", "Read"]);
    assert.equal(claudeRes.turns[1].content, "Dataset X looks clean.");

    // Path traversal IDs and parent-directory cwd ("..") MUST be rejected cleanly without reading outside claudeProjectsDir
    const outsideSid = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    fs.writeFileSync(path.join(dir, `${outsideSid}.jsonl`), JSON.stringify({ type: "user", message: { content: "SECRET_OUTSIDE" } }) + "\n", "utf8");
    const escapeByCwd = await ctrl.handleAction("read_claude_session", { claudeSessionId: outsideSid, cwd: ".." });
    assert.equal(escapeByCwd.found, false);
    const badAgy = await ctrl.handleAction("read_agy_transcript", { conversationId: "..\\..\\evil" });
    assert.equal(badAgy.found, false);
    const badClaude = await ctrl.handleAction("read_claude_session", { claudeSessionId: "..\\..\\evil" });
    assert.equal(badClaude.found, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("batch archive_task and batch delete_task handle partial failures cleanly", async () => {
  const dir = tempDir("agent-baton-batch-");
  const tasksFile = path.join(dir, "tasks.json");
  const cid1 = "88888888-1111-4111-8111-111111111111";
  const cid2 = "88888888-2222-4222-8222-222222222222";
  const cidBad = "88888888-9999-4999-8999-999999999999";
  const tabA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let nextCreate = 0;
  let releaseCid2Archive = null;
  let cid2ArchiveStarted = null;
  let blockCid2ArchiveOnce = false;

  const ctrl = createBridgeController({
    store: new TaskStore(tasksFile),
    runAgentApi: async () => {
      const id = nextCreate++ === 0 ? cid1 : cid2;
      return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: id } } }), stderr: "" };
    },
    callLs: async (method, body) => {
      if (body.conversationId === cidBad) throw new Error("conversation_not_found");
      if (method === "UpdateConversation" && body.conversationId === cid2 && blockCid2ArchiveOnce) {
        blockCid2ArchiveOnce = false;
        if (cid2ArchiveStarted) cid2ArchiveStarted();
        await new Promise((r) => { releaseCid2Archive = r; });
        return {};
      }
      if (method === "UpdateConversation" || method === "DeleteConversation") return {};
      throw new Error(`Unexpected LS method: ${method}`);
    },
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    log: () => {},
  });

  try {
    await ctrl.handleAction("new_task", { prompt: "t1", cwd: "E:\\Research", claudeSessionId: tabA });
    await ctrl.handleAction("new_task", { prompt: "t2", cwd: "E:\\Research", claudeSessionId: tabA });

    // Interleave unarchive(cid1) while batch archive([cid1, cidBad, cid2]) is paused on cid2:
    // cid1 MUST remain unarchived (archived: false) after the batch finishes!
    blockCid2ArchiveOnce = true;
    const waitCid2 = new Promise((r) => { cid2ArchiveStarted = r; });
    const batchArchPromise = ctrl.handleAction("archive_task", {
      conversationIds: [cid1, cidBad, cid2, cid1],
      archived: true,
    });
    await waitCid2;
    await ctrl.handleAction("archive_task", { conversationId: cid1, archived: false });
    releaseCid2Archive();
    const batchArch = await batchArchPromise;
    assert.equal(batchArch.succeededCount, 2);
    assert.equal(batchArch.failedCount, 1);
    assert.equal(ctrl.store.getTask(cid1).archived, false);
    assert.equal(ctrl.store.getTask(cid1).status, "completed");
    assert.equal(ctrl.store.getTask(cid2).status, "archived");

    const batchDel = await ctrl.handleAction("delete_task", {
      conversationIds: [cid1, cidBad, cid2],
    });
    assert.equal(batchDel.deletedCount, 2);
    assert.equal(batchDel.failedCount, 1);
    assert.equal(ctrl.store.getTask(cid1), null);
    assert.equal(ctrl.store.getTask(cid2), null);
    assert.equal(batchDel.results.find((r) => r.conversationId === cidBad).ok, false);
    assert.equal(batchDel.results.find((r) => r.conversationId === cid1).removedFromLedger, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff_to_agy and rebind_tasks seamlessly transfer in-flight workers and queued replies in both directions", async () => {
  const dir = tempDir("agent-baton-handoff-");
  const tasksFile = path.join(dir, "tasks.json");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  const worker1Cid = "10101010-1111-4111-8111-111111111111";
  const worker2Cid = "20202020-2222-4222-8222-222222222222";
  const mainAgyCid = "30303030-3333-4333-8333-333333333333";
  const deadOpusSid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const freshOpusSid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const bgChildSid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  const w1Tp = path.join(dir, "w1.jsonl");
  const w2Tp = path.join(dir, "w2.jsonl");
  fs.writeFileSync(w1Tp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "WORKER1_QUEUED_RESULT" }) + "\n", "utf8");
  fs.writeFileSync(w2Tp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "WORKER2_LATE_RESULT" }) + "\n", "utf8");

  const opusTp = path.join(claudeProjectsDir, "E--Research", `${deadOpusSid}.jsonl`);
  fs.mkdirSync(path.dirname(opusTp), { recursive: true });
  fs.writeFileSync(opusTp, [
    JSON.stringify({ type: "user", timestamp: "2026-12-06T08:00:00Z", message: { content: "Prepare experiment v4" } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-06T08:01:00Z", message: { content: "Dispatched workers 1 and 2; Opus quota almost empty." } }),
  ].join("\n") + "\n", "utf8");

  const createOrder = [worker1Cid, worker2Cid, mainAgyCid];
  let createIdx = 0;
  const agyCreatedPrompts = [];
  const agySentMessages = [];
  const claudeDeliveries = [];
  const sentinels = [];
  let claudeOnline = false;

  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_CLAUDE_PROJECTS_DIR: claudeProjectsDir },
    store: new TaskStore(tasksFile),
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "new-conversation") {
        const id = createOrder[createIdx++];
        agyCreatedPrompts.push({ id, prompt: subArgs.at(-1) });
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: id } } }), stderr: "" };
      }
      if (subArgs[0] === "send-message") {
        agySentMessages.push({ targetCid: subArgs[3], text: subArgs[4] });
        return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
      }
      throw new Error(`Unexpected agentapi: ${subArgs.join(" ")}`);
    },
    deliverToClaude: async (sessionId, text, opts) => {
      if (!claudeOnline) return { delivered: false, reason: "offline", sessionId };
      claudeDeliveries.push({ sessionId, text, opts });
      return { delivered: true, msgId: opts.msgId || "m1", sessionId };
    },
    spawnClaudeBg: async () => ({ code: 0, timedOut: false, stdout: `backgrounded · ${bgChildSid.slice(0, 8)} · reverse child`, stderr: "" }),
    listClaudeSessions: () => [],
    findClaudeSession: () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: (cid) => (cid === worker1Cid ? w1Tp : (cid === worker2Cid ? w2Tp : null)),
    readTranscript: (tp, opts) => readTranscriptInfo(tp, opts),
    sendSentinel: async (opts) => { sentinels.push(opts); return { toast: { sent: true }, feishu: { skipped: true } }; },
    log: () => {},
  });

  try {
    // 1. Dead Opus dispatches worker1 (finishes while Opus is offline -> queued) and worker2 (still running)
    await ctrl.handleAction("new_task", { prompt: "worker 1", cwd: "E:\\Research", claudeSessionId: deadOpusSid, title: "Worker 1" });
    await ctrl.handleAction("new_task", { prompt: "worker 2", cwd: "E:\\Research", claudeSessionId: deadOpusSid, title: "Worker 2" });
    const w1Stop = await ctrl.handleAction("stop_event", { conversationId: worker1Cid, transcriptPath: w1Tp, modelName: "gemini-4-neon-xhigh", terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(w1Stop.queued, true);

    // 2. One-click handoff_to_agy creates mainAgy (autoNotify: false), includes recent Opus turns, and flushes worker1 + rebinds worker2!
    const handed = await ctrl.handleAction("handoff_to_agy", {
      claudeSessionId: deadOpusSid,
      summary: "Opus quota depleted, Neon takes over.",
      cwd: "E:\\Research",
      includeRecentTurns: 2,
    });
    assert.equal(handed.conversationId, mainAgyCid);
    assert.equal(handed.autoNotify, false);
    assert.equal(handed.reboundForward.length, 2);
    assert.equal(handed.flushedCount, 1);
    assert.match(agyCreatedPrompts[2].prompt, /Prepare experiment v4/);
    assert.match(agyCreatedPrompts[2].prompt, /Worker 2/);
    // Queued worker1 reply was flushed directly to mainAgy!
    assert.equal(agySentMessages.length, 1);
    assert.equal(agySentMessages[0].targetCid, mainAgyCid);
    assert.match(agySentMessages[0].text, /WORKER1_QUEUED_RESULT/);

    // 3. Running worker2 later sends a question and finishes -> BOTH deliver directly to mainAgy (0 deliveries to dead Opus)!
    await ctrl.handleAction("reply_from_agy", { conversationId: worker2Cid, message: "Need choice A or B", kind: "question" });
    assert.equal(agySentMessages.at(-1).targetCid, mainAgyCid);
    assert.match(agySentMessages.at(-1).text, /Need choice A or B/);
    assert.ok(sentinels.some((s) => s.event === "question"));

    const w2Stop = await ctrl.handleAction("stop_event", { conversationId: worker2Cid, transcriptPath: w2Tp, modelName: "gemini-4-neon-xhigh", terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(w2Stop.delivered, true);
    assert.equal(w2Stop.targetAgyConversationId, mainAgyCid);
    assert.match(agySentMessages.at(-1).text, /WORKER2_LATE_RESULT/);
    assert.equal(claudeDeliveries.length, 0);

    // 4. Reverse re-home: mainAgy launches bg Claude worker, then hands control back to freshOpusSid (initially offline -> peek/ack)
    await ctrl.handleAction("claude_new_task", { conversationId: mainAgyCid, prompt: "bg task", cwd: "E:\\Research", mode: "background" });
    const revRebind = await ctrl.handleAction("rebind_tasks", {
      fromAgyConversationId: mainAgyCid,
      toClaudeSessionId: freshOpusSid,
    });
    assert.equal(revRebind.reboundReverse.length, 1);
    const bgStop = await ctrl.handleAction("claude_stop_event", {
      session_id: bgChildSid,
      hook_event_name: "Stop",
      last_assistant_message: "REVERSE_REHOMED_TO_FRESH_OPUS",
    });
    assert.equal(bgStop.queued, true);
    assert.equal(bgStop.targetClaudeSessionId, freshOpusSid);
    const peekFresh = await ctrl.handleAction("peek_pending", { sessionId: freshOpusSid });
    assert.equal(peekFresh.replies.length, 1);
    assert.match(peekFresh.replies[0].text, /REVERSE_REHOMED_TO_FRESH_OPUS/);
    const ackFresh = await ctrl.handleAction("ack_pending", { sessionId: freshOpusSid, replyIds: [peekFresh.replies[0].replyId] });
    assert.equal(ackFresh.acked, 1);

    // 5. Reusing bgChildSid from a NEW Antigravity B MUST override stale replyTarget (freshOpusSid) back to Antigravity B!
    const agyB = "90909090-4444-4444-8444-444444444444";
    const ctrl2 = createBridgeController({
      env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
      store: ctrl.store,
      runAgentApi: async (subArgs) => {
        if (subArgs[0] === "send-message") agySentMessages.push({ targetCid: subArgs[3], text: subArgs[4] });
        return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
      },
      deliverToClaude: async (sid, text, opts) => ({ delivered: true, msgId: opts.msgId || "m2", sessionId: sid }),
      findClaudeSession: () => ({ sessionId: bgChildSid, name: "BG", cwd: dir, messagingSocketPath: "\\\\.\\pipe\\LOCAL\\x" }),
      log: () => {},
    });
    // First test invalid attachment does NOT wedge awaitingReply!
    await assert.rejects(
      () => ctrl2.handleAction("claude_send_message", { conversationId: agyB, claudeSessionId: bgChildSid, prompt: "bad", attachments: [path.join(dir, "nope.png")] }),
      /Attachment not found/,
    );
    await ctrl2.handleAction("claude_send_message", { conversationId: agyB, claudeSessionId: bgChildSid, prompt: "good follow-up" });
    const stopB = await ctrl2.handleAction("claude_stop_event", { session_id: bgChildSid, hook_event_name: "Stop", last_assistant_message: "FOR_AGY_B" });
    assert.equal(stopB.originAgyConversationId, agyB);
    assert.equal(agySentMessages.at(-1).targetCid, agyB);
    assert.match(agySentMessages.at(-1).text, /FOR_AGY_B/);

    // 6. Rebinding a forward task that already has failed pendingAgyDeliveries back to Claude MUST migrate that queue!
    await ctrl.store.mutate((draft) => {
      draft.tasks[worker2Cid].pendingAgyDeliveries = [{
        replyId: "stuck-agy-1",
        targetAgyConversationId: mainAgyCid,
        messageText: "STUCK_FOR_OLD_AGY",
        createdAt: new Date().toISOString(),
      }];
    });
    claudeOnline = true;
    const backToClaude = await ctrl.handleAction("rebind_tasks", {
      fromAgyConversationId: mainAgyCid,
      toClaudeSessionId: freshOpusSid,
    });
    assert.equal(backToClaude.flushedCount, 1);
    assert.equal(claudeDeliveries.at(-1).sessionId, freshOpusSid);
    assert.match(claudeDeliveries.at(-1).text, /STUCK_FOR_OLD_AGY/);
    assert.equal(ctrl.store.getTask(worker2Cid).pendingAgyDeliveries.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("multimodal attachments validate files and inject native reader hints", async () => {
  const dir = tempDir("agent-baton-att-");
  const tasksFile = path.join(dir, "tasks.json");
  const imgFile = path.join(dir, "fig1.png");
  const pdfFile = path.join(dir, "paper.pdf");
  fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(pdfFile, "%PDF-1.4\n");

  const seenAgyPrompts = [];
  const seenClaudeMsgs = [];
  const ctrl = createBridgeController({
    store: new TaskStore(tasksFile),
    runAgentApi: async (subArgs) => {
      seenAgyPrompts.push(subArgs.at(-1));
      return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: "40404040-1111-4111-8111-111111111111" } } }), stderr: "" };
    },
    deliverToClaude: async (sid, text) => {
      seenClaudeMsgs.push(text);
      return { delivered: true, msgId: "m-att", sessionId: sid };
    },
    findClaudeSession: () => ({ sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Tab", cwd: dir, messagingSocketPath: "\\\\.\\pipe\\LOCAL\\fake" }),
    listProjects: () => [],
    log: () => {},
  });

  try {
    await assert.rejects(
      () => ctrl.handleAction("new_task", { prompt: "check", cwd: dir, claudeSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", attachments: [path.join(dir, "missing.png")] }),
      /Attachment not found/,
    );
    const created = await ctrl.handleAction("new_task", {
      prompt: "Audit figure typography",
      cwd: dir,
      claudeSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      attachments: ["fig1.png", pdfFile],
    });
    assert.equal(created.attachmentsCount, 2);
    assert.match(seenAgyPrompts[0], /\[image\].*fig1\.png/);
    assert.match(seenAgyPrompts[0], /\[pdf\].*paper\.pdf/);
    assert.match(seenAgyPrompts[0], /read_file/);

    await ctrl.handleAction("claude_send_message", {
      conversationId: "40404040-1111-4111-8111-111111111111",
      claudeSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      prompt: "Review attached PNG",
      attachments: [imgFile],
    });
    assert.match(seenClaudeMsgs[0], /`Read`/);
    assert.match(seenClaudeMsgs[0], /fig1\.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("back-to-back council_start orchestrates parallel agy + codex + claude members with single aggregated wakeup", async () => {
  const dir = tempDir("agent-baton-council-");
  const tasksFile = path.join(dir, "tasks.json");
  const imgFile = path.join(dir, "chart.png");
  fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71]));

  const tabA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const neonCid = "50505050-1111-4111-8111-111111111111";
  const opusSid = "60606060-2222-4222-8222-222222222222";
  const neonTp = path.join(dir, "neon.jsonl");
  fs.writeFileSync(neonTp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "NEON_BLIND_VERDICT" }) + "\n", "utf8");

  let releaseCodex;
  const codexCalls = [];
  const claudeDeliveries = [];
  const sentinels = [];
  let tabAOnline = true;

  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(tasksFile),
    runAgentApi: async () => ({
      code: 0,
      timedOut: false,
      stdout: JSON.stringify({ response: { newConversation: { conversationId: neonCid } } }),
      stderr: "",
    }),
    spawnClaudeBg: async () => ({ code: 0, timedOut: false, stdout: `backgrounded · ${opusSid.slice(0, 8)} · opus blind`, stderr: "" }),
    runCodexMember: async (opts) => {
      codexCalls.push(opts);
      await new Promise((r) => { releaseCodex = r; });
      return { ok: true, outcome: "completed", error: null, output: "ASTRA_BLIND_VERDICT", observedModel: opts.model, durationMs: 1200 };
    },
    deliverToClaude: async (sid, text, opts) => {
      if (!tabAOnline) return { delivered: false, reason: "offline", sessionId: sid };
      claudeDeliveries.push({ sid, text, opts });
      return { delivered: true, msgId: opts.msgId, sessionId: sid };
    },
    listClaudeSessions: () => [],
    findClaudeSession: () => null,
    listProjects: () => [{ id: "p-cw", name: "Claude-Workers", folders: ["E:\\Research"] }],
    resolveTranscript: () => neonTp,
    readTranscript: (tp, opts) => readTranscriptInfo(tp, opts),
    sendSentinel: async (opts) => { sentinels.push(opts); return { toast: { sent: true }, feishu: { skipped: true } }; },
    log: () => {},
  });

  try {
    const started = await ctrl.handleAction("council_start", {
      originKind: "claude",
      claudeSessionId: tabA,
      topic: "Paper Claim Audit",
      prompt: "Audit claim 1 independently.",
      cwd: dir,
      attachments: [imgFile],
      members: [
        { name: "neon", kind: "agy", model: "gemini-4-neon-xhigh" },
        { name: "astra", kind: "codex", model: "provider/gpt-6.2-astra", reasoningEffort: "medium" },
        { name: "opus", kind: "claude", model: "opus" },
      ],
    });
    assert.equal(started.status, "running");
    assert.equal(started.members.length, 3);
    assert.equal(codexCalls.length, 1);
    assert.equal(codexCalls[0].attachments[0].kind, "image");
    assert.equal(codexCalls[0].model, "provider/gpt-6.2-astra");

    // 1st member finishes (neon) -> no wakeup yet!
    const r1 = await ctrl.handleAction("stop_event", { conversationId: neonCid, transcriptPath: neonTp, modelName: "gemini-4-neon-xhigh", terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(r1.councilFinalized, false);
    assert.equal(claudeDeliveries.length, 0);

    // 2nd member finishes (astra codex) -> still no wakeup yet!
    releaseCodex();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(claudeDeliveries.length, 0);

    // 3rd member finishes (opus claude) -> barrier fires ONCE, writes report, wakes tabA ONCE!
    const r3 = await ctrl.handleAction("claude_stop_event", { session_id: opusSid, hook_event_name: "Stop", last_assistant_message: "OPUS_BLIND_VERDICT" });
    assert.equal(r3.councilFinalized, true);
    assert.equal(claudeDeliveries.length, 1);
    assert.equal(claudeDeliveries[0].sid, tabA);
    assert.match(claudeDeliveries[0].text, /NEON_BLIND_VERDICT/);
    assert.match(claudeDeliveries[0].text, /ASTRA_BLIND_VERDICT/);
    assert.match(claudeDeliveries[0].text, /OPUS_BLIND_VERDICT/);
    assert.ok(fs.existsSync(started.reportPath));
    const reportMd = fs.readFileSync(started.reportPath, "utf8");
    assert.match(reportMd, /Paper Claim Audit/);
    assert.match(reportMd, /ASTRA_BLIND_VERDICT/);
    assert.ok(sentinels.some((s) => s.event === "council_done"));

    // Verify offline council delivery queues cleanly in peek_pending / ack_pending
    tabAOnline = false;
    const c2 = await ctrl.handleAction("council_start", {
      originKind: "claude",
      claudeSessionId: tabA,
      topic: "Offline Council",
      prompt: "Quick check",
      cwd: dir,
      members: [{ name: "astra", kind: "codex", model: "provider/gpt-6.2-sol" }],
    });
    releaseCodex();
    await new Promise((r) => setTimeout(r, 40));
    const peek = await ctrl.handleAction("peek_pending", { sessionId: tabA });
    assert.equal(peek.replies.length, 1);
    assert.equal(peek.replies[0].councilId, c2.councilId);
    const ack = await ctrl.handleAction("ack_pending", { sessionId: tabA, replyIds: [peek.replies[0].replyId] });
    assert.equal(ack.acked, 1);

    // Verify duplicate member names ["review", "review-3", "review"] get 3 distinct names and shared reportDir produces distinct filenames!
    const sharedReportDir = path.join(dir, "shared-reports");
    const cDup1 = await ctrl.handleAction("council_start", {
      originKind: "claude",
      claudeSessionId: tabA,
      topic: "Dup Names 1",
      prompt: "Check",
      cwd: dir,
      reportDir: sharedReportDir,
      members: [
        { name: "review", kind: "codex" },
        { name: "Review", kind: "codex" },
        { name: "review-3", kind: "codex" },
        { name: "review", kind: "codex" },
      ],
    });
    const names = cDup1.members.map((m) => m.name.toLowerCase());
    assert.equal(new Set(names).size, 4);
    const cDup2 = await ctrl.handleAction("council_start", {
      originKind: "claude",
      claudeSessionId: tabA,
      topic: "Dup Names 2",
      prompt: "Check",
      cwd: dir,
      reportDir: sharedReportDir,
      members: [{ name: "review", kind: "codex" }],
    });
    assert.notEqual(cDup1.reportPath, cDup2.reportPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("council default models come from AGENT_BATON_* variables and fall back to bare model ids", async () => {
  const MODEL_VARS = ["AGENT_BATON_DEFAULT_CODEX_MODEL", "AGENT_BATON_COUNCIL_CODEX_MODEL", "AGENT_BATON_COUNCIL_CLAUDE_MODEL"];
  // The machine running the tests may set these variables itself; every case below states them explicitly.
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !MODEL_VARS.includes(k)));
  const gatewayEnv = {
    AGENT_BATON_DEFAULT_CODEX_MODEL: " gw/gpt-6.2-sol ",
    AGENT_BATON_COUNCIL_CODEX_MODEL: "gw/gpt-6.2-astra",
    AGENT_BATON_COUNCIL_CLAUDE_MODEL: "gw/claude-opus-5-5",
  };

  assert.equal(getDefaultCodexModel({}), FALLBACK_CODEX_MODEL);
  assert.equal(getCouncilCodexModel({ AGENT_BATON_COUNCIL_CODEX_MODEL: "   " }), FALLBACK_COUNCIL_CODEX_MODEL);
  assert.equal(getCouncilClaudeModel(gatewayEnv), "gw/claude-opus-5-5");
  assert.equal(getDefaultCodexModel(gatewayEnv), "gw/gpt-6.2-sol");
  for (const id of [FALLBACK_CODEX_MODEL, FALLBACK_COUNCIL_CODEX_MODEL, FALLBACK_COUNCIL_CLAUDE_MODEL]) {
    assert.ok(!id.includes("/"), `built-in fallback should be a bare model id: ${id}`);
  }

  const runCouncils = async (modelEnv) => {
    const dir = tempDir("agent-baton-council-models-");
    const agyOrigin = "77777777-1111-4111-8111-111111111111";
    const bgSid = "88888888-2222-4222-8222-222222222222";
    const codexCalls = [];
    const claudeCalls = [];
    const ctrl = createBridgeController({
      env: { ...baseEnv, ...modelEnv, AGENT_BATON_STATE_DIR: dir },
      store: new TaskStore(path.join(dir, "tasks.json")),
      spawnClaudeBg: async (opts) => {
        claudeCalls.push(opts);
        return { code: 0, timedOut: false, stdout: `backgrounded · ${bgSid.slice(0, 8)} · review`, stderr: "" };
      },
      runCodexMember: async (opts) => {
        codexCalls.push(opts);
        return { ok: true, outcome: "completed", error: null, output: "OK", observedModel: null, durationMs: 1 };
      },
      runAgentApi: async () => ({ code: 0, timedOut: false, stdout: "{}", stderr: "" }),
      deliverToClaude: async (sid, text, opts) => ({ delivered: true, msgId: opts?.msgId, sessionId: sid }),
      listClaudeSessions: () => [],
      findClaudeSession: () => null,
      listProjects: () => [],
      resolveTranscript: () => null,
      sendSentinel: async () => ({ toast: { skipped: true }, feishu: { skipped: true } }),
      maintenanceIntervalMs: 0,
      log: () => {},
    });
    try {
      // From Antigravity the default line-up is one Claude reviewer and one Codex reviewer.
      await ctrl.handleAction("council_start", { originKind: "agy", conversationId: agyOrigin, topic: "Defaults", prompt: "Check", cwd: dir });
      // A Codex member that names no model.
      await ctrl.handleAction("council_start", {
        originKind: "agy", conversationId: agyOrigin, topic: "Bare member", prompt: "Check", cwd: dir,
        members: [{ name: "plain", kind: "codex" }],
      });
      await new Promise((r) => setTimeout(r, 30));
      return {
        claude: claudeCalls.map((c) => [c.model, c.effort]),
        codex: codexCalls.map((c) => [c.model, c.reasoningEffort]),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const configured = await runCouncils(gatewayEnv);
  assert.deepEqual(configured.claude, [["gw/claude-opus-5-5", "xhigh"]]);
  assert.deepEqual(configured.codex, [["gw/gpt-6.2-astra", "medium"], ["gw/gpt-6.2-sol", "xhigh"]]);

  const unset = await runCouncils({});
  assert.deepEqual(unset.claude, [[FALLBACK_COUNCIL_CLAUDE_MODEL, "xhigh"]]);
  assert.deepEqual(unset.codex, [["gpt-6.3-astra", "medium"], [FALLBACK_CODEX_MODEL, "xhigh"]]);

  // runCodexCouncilMember called without a model passes the variable (or the fallback) to `codex exec -m`.
  // A stand-in "codex" (node running a script named `exec` in the working folder) records its arguments.
  const fakeDir = tempDir("agent-baton-fake-codex-");
  try {
    fs.writeFileSync(path.join(fakeDir, "exec"), [
      "const a = process.argv.slice(2);",
      "require('fs').writeFileSync(a[a.indexOf('-o') + 1], JSON.stringify(a));",
    ].join("\n"), "utf8");
    const argsFor = async (modelEnv, name) => {
      const outputPath = path.join(fakeDir, `${name}.json`);
      const res = await runCodexCouncilMember({
        prompt: "Check",
        cwd: fakeDir,
        outputPath,
        timeoutMs: 30_000,
        env: { ...baseEnv, ...modelEnv, AGENT_BATON_CODEX_EXE: process.execPath },
      });
      assert.equal(res.ok, true, res.error || "");
      const args = JSON.parse(res.output);
      return args[args.indexOf("-m") + 1];
    };
    assert.equal(await argsFor(gatewayEnv, "configured"), "gw/gpt-6.2-sol");
    assert.equal(await argsFor({}, "unset"), FALLBACK_CODEX_MODEL);
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("remote sentinel notification config, threshold filtering, and unified cross-desktop hygiene", async () => {
  const dir = tempDir("agent-baton-hyg-");
  const tasksFile = path.join(dir, "tasks.json");
  const testEnv = { ...process.env, AGENT_BATON_STATE_DIR: dir };
  const codexActions = [];
  const lsActions = [];

  const ctrl = createBridgeController({
    env: testEnv,
    store: new TaskStore(tasksFile),
    runAgentApi: async () => ({ code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: "70707070-1111-4111-8111-111111111111" } } }), stderr: "" }),
    spawnClaudeBg: async () => ({ code: 0, timedOut: false, stdout: "backgrounded · 80808080 · temp bg", stderr: "" }),
    callLs: async (method, body) => {
      lsActions.push({ method, body });
      if (method === "ListConversations") {
        return { conversations: [{ id: "70707070-1111-4111-8111-111111111111", metadata: { projectId: "p-res", updateTime: "2026-12-06T08:00:00Z" }, annotations: { title: "Agy Sub" }, state: { runState: "RUN_STATE_IDLE" } }] };
      }
      return {};
    },
    listClaudeSessions: () => [{ sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", pid: 1, name: "Opus", cwd: "E:\\Research", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: "\\\\.\\pipe\\LOCAL\\x" }],
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    listCodex: async () => ({ available: true, threads: [{ threadId: "01a24a46-a8dd-7dd3-bb26-460d9f72309c", title: "Sol Review", cwd: "E:\\Research", archived: false, updatedAt: "2026-12-06T08:00:00Z" }] }),
    archiveCodex: async (id) => { codexActions.push(["archive", id]); return { threadId: id, archived: true }; },
    log: () => {},
  });

  try {
    // 1. Notify config persistence & threshold filtering
    const defCfg = await ctrl.handleAction("notify_config", {});
    assert.equal(defCfg.config.toast.enabled, true);
    assert.equal(defCfg.config.feishu.enabled, false);
    const updatedCfg = await ctrl.handleAction("notify_config", { update: { toastMinDurationSec: 30, feishuEnabled: true } });
    assert.equal(updatedCfg.config.toast.minDurationSec, 30);
    assert.equal(updatedCfg.config.feishu.enabled, true);

    const toastCalls = [];
    const feishuCalls = [];
    await dispatchSentinelNotification({
      event: "long_complete",
      title: "Short task",
      body: "done",
      durationSec: 12,
      env: testEnv,
      sendToastImpl: async (x) => { toastCalls.push(x); return { sent: true }; },
      sendFeishuImpl: async (x) => { feishuCalls.push(x); return { sent: true }; },
    });
    assert.equal(toastCalls.length, 0);
    assert.equal(feishuCalls.length, 0);

    await dispatchSentinelNotification({
      event: "long_complete",
      title: "Long task",
      body: "done",
      durationSec: 45,
      env: testEnv,
      sendToastImpl: async (x) => { toastCalls.push(x); return { sent: true }; },
      sendFeishuImpl: async (x) => { feishuCalls.push(x); return { sent: true }; },
    });
    assert.equal(toastCalls.length, 1);
    assert.equal(feishuCalls.length, 0); // feishu default minDurationSec is still 60!

    // Feishu webhook HTTP 200 with non-zero JSON code (e.g. 9499) MUST report sent: false!
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 9499, msg: "sign failed" }) });
    try {
      const whRes = await sendFeishuNotification({
        title: "Test",
        body: "Body",
        config: { channel: "webhook", webhookUrl: "https://example.invalid/hook" },
      });
      assert.equal(whRes.sent, false);
      assert.equal(whRes.code, 9499);
      assert.match(whRes.error, /sign failed/);
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "<html>login</html>" });
      const htmlRes = await sendFeishuNotification({
        title: "Test",
        body: "Body",
        config: { channel: "webhook", webhookUrl: "https://example.invalid/hook" },
      });
      assert.equal(htmlRes.sent, false);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Unsafe .cmd shim without sibling run.js MUST be refused instead of invoking cmd.exe /c!
    if (process.platform === "win32") {
      const fakeCmd = path.join(dir, "fake-lark.cmd");
      fs.writeFileSync(fakeCmd, "@echo pwned\r\n", "utf8");
      const cmdRes = await sendFeishuNotification({
        title: "Test & echo hi",
        body: "Body",
        config: { channel: "lark-cli", userId: "ou_123456" },
        env: { ...testEnv, AGENT_BATON_LARK_CLI: fakeCmd },
      });
      assert.equal(cmdRes.sent, false);
      assert.match(cmdRes.error, /Refusing to run \.cmd shim/);
    }

    // 2. Unified hygiene_overview + batch hygiene_cleanup
    await ctrl.handleAction("claude_new_task", { conversationId: "70707070-1111-4111-8111-111111111111", prompt: "bg", cwd: "E:\\Research", mode: "background" });
    const overview = await ctrl.handleAction("hygiene_overview", {});
    assert.equal(overview.antigravity.conversations.length, 1);
    assert.equal(overview.claude.liveSessions.length, 1);
    assert.equal(overview.claude.trackedReverseTasks.length, 1);
    assert.equal(overview.codex.threads.length, 1);

    const cleaned = await ctrl.handleAction("hygiene_cleanup", {
      agyArchiveIds: ["70707070-1111-4111-8111-111111111111"],
      codexArchiveIds: ["01a24a46-a8dd-7dd3-bb26-460d9f72309c"],
      pruneClaudeTaskIds: ["bg:80808080"],
    });
    assert.equal(cleaned.agyArchived.succeededCount, 1);
    assert.equal(cleaned.codexArchived.succeededCount, 1);
    assert.deepEqual(cleaned.prunedClaudeTasks, ["bg:80808080"]);
    assert.deepEqual(codexActions, [["archive", "01a24a46-a8dd-7dd3-bb26-460d9f72309c"]]);
    assert.ok(lsActions.some((a) => a.method === "UpdateConversation"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("decoupled Broker + authenticated Antigravity Adapter (Claude<->Codex works while AGY offline, flushes on reconnect)", async () => {
  const dir = tempDir("baton-adapter-");
  const tasksFile = path.join(dir, "tasks.json");
  const brokerPipe = testPipePath();
  const adapterPipe = testPipePath();
  const token = crypto.randomBytes(32).toString("hex");
  const testEnv = {
    ...process.env,
    AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_NO_AUTOSTART: "1",
    ANTIGRAVITY_AGENTAPI_EXE: "",
    ANTIGRAVITY_LS_ADDRESS: "",
    ANTIGRAVITY_CSRF_TOKEN: "",
  };

  const adapterCalls = [];
  let delayNextRunAgentApiMs = 0;
  const adapterServer = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const req = JSON.parse(buf.subarray(0, nl).toString("utf8"));
      if (req.token !== token) {
        socket.end(JSON.stringify({ ok: false, error: "Unauthorized", code: "UNAUTHORIZED" }) + "\n");
        return;
      }
      adapterCalls.push(req);
      const replyNow = () => {
        if (req.op === "runAgentApi") {
          socket.end(JSON.stringify({ ok: true, result: { code: 0, timedOut: false, stdout: JSON.stringify({ conversationId: "12341234-1111-4111-8111-111111111111" }), stderr: "" } }) + "\n");
        } else {
          socket.end(JSON.stringify({ ok: true, result: { conversations: [] } }) + "\n");
        }
      };
      if (req.op === "runAgentApi" && delayNextRunAgentApiMs > 0) {
        const d = delayNextRunAgentApiMs;
        delayNextRunAgentApiMs = 0;
        setTimeout(replyNow, d);
      } else {
        replyNow();
      }
    });
  });

  const ctrl = createBridgeController({
    env: testEnv,
    store: new TaskStore(tasksFile),
    listClaudeSessions: () => [{ sessionId: "cc-live-1", pid: 99, name: "Claude Live", cwd: dir, status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-1" }],
    listProjects: () => [{ id: "p-res", name: "Research", folders: [dir] }],
    log: () => {},
  });
  const srv = await startBridgeServer({ pipePath: brokerPipe, controller: ctrl, log: () => {} });
  const controlSecret = readOrCreateControlSecret(testEnv);

  try {
    // 1. Antigravity is offline -> ping reports antigravityOnline: false, AGY actions fail cleanly with AGY_OFFLINE,
    // while Claude actions continue working! Control ops MUST reject missing/wrong controlSecret!
    const p1 = await callBridge("ping", {}, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(p1.version, BRIDGE_VERSION);
    assert.equal(p1.antigravityOnline, false);

    await assert.rejects(
      () => callBridge("shutdown", { controlSecret: "bad-secret" }, { pipePath: brokerPipe, autoStartBroker: false }),
      (err) => err.code === "UNAUTHORIZED",
    );
    await assert.rejects(
      () => callBridge("register_agy_adapter", { pipePath: adapterPipe, token }, { pipePath: brokerPipe, autoStartBroker: false }),
      (err) => err.code === "UNAUTHORIZED",
    );

    await assert.rejects(
      () => callBridge("new_task", { prompt: "hello", cwd: dir, claudeSessionId: "cc-live-1" }, { pipePath: brokerPipe, autoStartBroker: false }),
      (err) => err.code === "AGY_OFFLINE",
    );
    const claudeList = await callBridge("claude_list_sessions", {}, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(claudeList.sessions.length, 1);

    // Seed a queued Antigravity delivery while AGY is offline and verify concurrent replay sends ONCE (never twice)!
    await ctrl.store.mutate((draft) => {
      draft.claudeTasks["cc-live-1"] = {
        claudeSessionId: "cc-live-1",
        title: "Offline Reverse",
        pendingAgyDeliveries: [{
          replyId: "replay-on-connect-1",
          originAgyConversationId: "aaaa1111-2222-4333-8444-555555555555",
          messageText: "QUEUED_WHILE_AGY_CLOSED",
          createdAt: new Date().toISOString(),
        }],
      };
    });

    // 2. Start adapter pipe, verify unauthorized token is rejected directly, then register with Broker!
    await new Promise((res) => adapterServer.listen(adapterPipe, res));
    const unauthReply = await new Promise((resolve) => {
      const s = net.connect({ path: adapterPipe }, () => {
        s.write(JSON.stringify({ token: "wrong-token-1234567890", op: "callLs", payload: {} }) + "\n");
      });
      let d = "";
      s.on("data", (c) => { d += c.toString("utf8"); });
      s.on("end", () => resolve(JSON.parse(d.trim())));
    });
    assert.equal(unauthReply.ok, false);
    assert.equal(unauthReply.code, "UNAUTHORIZED");

    delayNextRunAgentApiMs = 80;
    const reg = await callBridge("register_agy_adapter", {
      pipePath: adapterPipe,
      token,
      controlSecret,
      pid: process.pid,
      lsVersion: "2.38.0-test",
    }, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(reg.registered, true);
    assert.equal(reg.antigravityOnline, true);

    // Trigger an overlapping replaySpooledStops while adapter-connect replay is in flight -> MUST only send ONCE!
    await Promise.all([ctrl.replaySpooledStops(), ctrl.replaySpooledStops()]);
    const replaySends = adapterCalls.filter((c) => c.op === "runAgentApi" && c.payload.subArgs.includes("QUEUED_WHILE_AGY_CLOSED"));
    assert.equal(replaySends.length, 1);
    assert.equal(ctrl.store.getClaudeTask("cc-live-1").pendingAgyDeliveries.length, 0);

    // 3. New task succeeds through authenticated adapter; token-less or wrong-token unregister fails; right-token works.
    const created = await callBridge("new_task", { prompt: "via adapter", cwd: dir, claudeSessionId: "cc-live-1" }, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(created.conversationId, "12341234-1111-4111-8111-111111111111");

    await assert.rejects(
      () => callBridge("unregister_agy_adapter", { controlSecret }, { pipePath: brokerPipe, autoStartBroker: false }),
      (err) => err.code === "UNAUTHORIZED",
    );
    const badUnreg = await callBridge("unregister_agy_adapter", { token: "wrong-token-1234567890", controlSecret }, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(badUnreg.unregistered, false);
    const goodUnreg = await callBridge("unregister_agy_adapter", { token, controlSecret }, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(goodUnreg.unregistered, true);
    const p2 = await callBridge("ping", {}, { pipePath: brokerPipe, autoStartBroker: false });
    assert.equal(p2.antigravityOnline, false);
  } finally {
    await srv.close();
    await new Promise((res) => adapterServer.close(res));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex capability routing, Desktop Relay long-poll, pre-bind takeover, stale-ACK reconcile, and turn_id/busy guards", async () => {
  const dir = tempDir("baton-relay-");
  const tasksFile = path.join(dir, "tasks.json");
  const claudeSid = "cccccccc-1111-4111-8111-111111111111";
  const spawnedDesktopTid = "01a24ac5-9999-7777-8888-aaaaaaaaaaaa";
  const preBindTid = "01a24ac5-preb-7777-8888-bbbbbbbbbbbb";
  const claudeDeliveries = [];
  const sentinels = [];

  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(tasksFile),
    deliverToClaude: async (sid, text, opts) => {
      claudeDeliveries.push({ sid, text, opts });
      return { delivered: true, msgId: opts.msgId || "m1", sessionId: sid };
    },
    sendSentinel: async (opts) => { sentinels.push(opts); return { toast: { sent: true }, feishu: { sent: true } }; },
    findCodexRollout: async () => null,
    checkCodexStopHook: async () => ({ trustStatus: "trusted" }),
    reconcileLeaseMs: 40,
    pollLeaseMs: 40,
    log: () => {},
  });

  try {
    // 1. Explicitly requesting exec with desktop capability MUST fail closed (never silently downgrade!).
    await assert.rejects(
      () => ctrl.handleAction("codex_new_task", {
        originKind: "claude",
        claudeSessionId: claudeSid,
        prompt: "Open built-in browser",
        cwd: dir,
        requires: ["iab"],
        mode: "exec",
      }),
      /require Codex Desktop host access/,
    );

    // 2. Pre-bind race: child thread calls mark_waiting_for_user AND triggers Stop BEFORE Relay calls ack(create_thread)!
    const preQueued = await ctrl.handleAction("codex_new_task", {
      originKind: "claude",
      claudeSessionId: claudeSid,
      prompt: "Pre-bind login task",
      cwd: dir,
      requires: ["iab", "human_takeover"],
      mode: "auto",
    });
    assert.equal(preQueued.status, "waiting_for_desktop");
    const preRec = await ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-tab-0001", waitSec: 0 });
    assert.equal(preRec.jobs.length, 1);

    // Child runs before Relay acks: wait -> pause Stop -> final Stop all arrive in order BEFORE Relay ack!
    const earlyWait = await ctrl.handleAction("codex_mark_waiting_for_user", {
      codexThreadId: preBindTid,
      reason: "login_required",
      message: "Need SSO before continuing",
    });
    assert.equal(earlyWait.buffered, true);
    const earlyPauseStop = await ctrl.handleAction("codex_stop_event", {
      thread_id: preBindTid,
      turn_id: "turn-pre-1",
      hook_event_name: "Stop",
      last_assistant_message: "Waiting for SSO login.",
    });
    assert.equal(earlyPauseStop.buffered, true);

    // Wrong relay thread CANNOT ack another relay's dispatched job; anonymous ack also rejected!
    await assert.rejects(
      () => ctrl.handleAction("codex_relay_ack", {
        deliveryId: preQueued.deliveryId,
        relayThreadId: "rogue-thread-9999",
        ok: true,
        codexThreadId: preBindTid,
      }),
      (err) => err.code === "RELAY_OWNER_MISMATCH",
    );
    await assert.rejects(
      () => ctrl.handleAction("codex_relay_ack", {
        deliveryId: preQueued.deliveryId,
        ok: true,
        codexThreadId: preBindTid,
      }),
      (err) => err.code === "RELAY_OWNER_MISMATCH",
    );

    // Relay B CANNOT steal ownership while Relay A is actively processing (even with no waiter parked)!
    await assert.rejects(
      () => ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-tab-0002", waitSec: 0 }),
      (err) => err.code === "RELAY_BUSY",
    );

    // Real Relay acks create_thread -> buffered wait replays BEFORE buffered pause Stop -> paused cleanly, NOT completed!
    const preAck = await ctrl.handleAction("codex_relay_ack", {
      deliveryId: preQueued.deliveryId,
      relayThreadId: "relay-tab-0001",
      ok: true,
      codexThreadId: preBindTid,
    });
    assert.equal(preAck.ok, true);
    assert.equal(preAck.earlyStop?.paused, true);
    assert.equal(ctrl.store.getCodexTask(preBindTid).status, "waiting_for_user");
    assert.equal(ctrl.store.getCodexTask(preBindTid).awaitingReply, true);
    assert.equal(ctrl.store.getCodexTask(preBindTid).pauseNextStop, false);
    // Only the waiting_for_user notice was sent to Claude, NEVER a premature final completion!
    assert.equal(claudeDeliveries.length, 1);
    assert.match(claudeDeliveries[0].text, /Codex 等待人工接管/);

    // Subsequent final Stop completes cleanly; duplicate turn_id is ignored!
    const preFinal = await ctrl.handleAction("codex_stop_event", {
      thread_id: preBindTid,
      turn_id: "turn-pre-2",
      hook_event_name: "Stop",
      last_assistant_message: "FINAL_IAB_REPORT_OK",
    });
    assert.equal(preFinal.delivered, true);
    assert.equal(claudeDeliveries.length, 2);
    assert.match(claudeDeliveries[1].text, /FINAL_IAB_REPORT_OK/);
    const dupTurn = await ctrl.handleAction("codex_stop_event", {
      thread_id: preBindTid,
      turn_id: "turn-pre-2",
      hook_event_name: "Stop",
      last_assistant_message: "DUPLICATE",
    });
    assert.equal(dupTurn.skipped, true);
    assert.equal(dupTurn.reason, "duplicate_turn_id");

    // 3. Stale Relay ACK transitions to needs_reconcile; Stop arriving DURING needs_reconcile is STILL buffered & replayed on reconcile ACK!
    const staleJobTask = await ctrl.handleAction("codex_new_task", {
      originKind: "claude",
      claudeSessionId: claudeSid,
      prompt: "Stale ack test",
      cwd: dir,
      requires: ["chrome"],
    });
    await ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-tab-0001", waitSec: 0 });
    await new Promise((r) => setTimeout(r, 60));
    const afterLease = await ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-tab-0001", waitSec: 0 });
    assert.equal(afterLease.jobs.length, 0);
    const staleStatus = await ctrl.handleAction("codex_task_status", { taskId: staleJobTask.taskId });
    assert.equal(staleStatus.task.status, "needs_reconcile");
    // Reconcile cleanly by binding the already-created thread ID (matching owner relay-tab-0001)!
    const reconciled = await ctrl.handleAction("codex_relay_ack", {
      deliveryId: staleJobTask.deliveryId,
      relayThreadId: "relay-tab-0001",
      ok: true,
      codexThreadId: spawnedDesktopTid,
    });
    assert.equal(reconciled.ok, true);
    assert.equal(ctrl.store.getCodexTask(spawnedDesktopTid).status, "running");

    // 4. Busy guard: sending another turn while awaitingReply OR while pauseNextStop is STILL true MUST be rejected!
    await ctrl.handleAction("codex_mark_waiting_for_user", {
      codexThreadId: spawnedDesktopTid,
      reason: "captcha",
      message: "Solve captcha",
    });
    await assert.rejects(
      () => ctrl.handleAction("codex_send_message", {
        originKind: "claude",
        claudeSessionId: claudeSid,
        codexThreadId: spawnedDesktopTid,
        prompt: "Interrupting before pause Stop settled",
      }),
      /busy awaiting a reply or pause confirmation/,
    );
    const spPause = await ctrl.handleAction("codex_stop_event", {
      thread_id: spawnedDesktopTid,
      turn_id: "turn-sp-pause",
      hook_event_name: "Stop",
      last_assistant_message: "Paused for captcha",
    });
    assert.equal(spPause.paused, true);
    await ctrl.handleAction("codex_stop_event", {
      thread_id: spawnedDesktopTid,
      turn_id: "turn-sp-1",
      hook_event_name: "Stop",
      last_assistant_message: "TURN1_DONE",
    });

    // 5. Long-poll wake + single-Relay busy guard!
    const t0 = Date.now();
    const waitPromise = ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-tab-0001", waitSec: 15 });
    await new Promise((r) => setTimeout(r, 25));
    await assert.rejects(
      () => ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-tab-0002", waitSec: 1 }),
      (err) => err.code === "RELAY_BUSY",
    );
    const follow = await ctrl.handleAction("codex_send_message", {
      originKind: "claude",
      claudeSessionId: claudeSid,
      codexThreadId: spawnedDesktopTid,
      prompt: "Now click Export PDF",
    });
    assert.equal(follow.mode, "desktop_relay");
    assert.equal(follow.relayWoken, true);
    const woke = await waitPromise;
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(woke.jobs.length, 1);
    assert.equal(woke.jobs[0].type, "send_message");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("persistent Codex exec, mutual-exclusion peek vs Relay, same-desktop Codex rebind, and fast Claude bg Stop", async () => {
  const dir = tempDir("baton-exec-");
  const tasksFile = path.join(dir, "tasks.json");
  const rolloutPath = path.join(dir, "rollout-test.jsonl");
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for E:\\test\nHUGE BOILERPLATE" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check algorithm X" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Algorithm X is O(n log n)." }] } }),
  ].join("\n") + "\n", "utf8");

  const execTid = "01a24ac5-exec-7777-8888-111111111111";
  const originCodexTid = "01a24ac5-orig-7777-8888-222222222222";
  const agyCidA = "55555555-6666-4777-8888-999999999999";
  const agyCidB = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const claudeSid = "dddddddd-1111-4111-8111-111111111111";
  const fastBgSid = "eeeeeeee-2222-4222-8222-222222222222";
  const agySent = [];
  let failAgyA = false;
  let resolveExecCompletion;
  let ctrl;
  let relayClock = Date.now();

  ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    nowFn: () => relayClock,
    store: new TaskStore(tasksFile),
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "new-conversation") {
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: agyCidA } } }), stderr: "" };
      }
      if (subArgs[0] === "send-message") {
        if (failAgyA && subArgs[3] === agyCidA) {
          return { code: 1, timedOut: false, stdout: "", stderr: "agy_A_offline" };
        }
        agySent.push({ cid: subArgs[3], text: subArgs[4] });
        return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
      }
      throw new Error(`Unexpected subArgs: ${subArgs.join(" ")}`);
    },
    deliverToClaude: async (sid, text, opts) => ({ delivered: true, msgId: opts.msgId || "m1", sessionId: sid }),
    findClaudeSession: () => ({ sessionId: claudeSid, name: "Opus", cwd: dir, messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-opus" }),
    spawnClaudeBg: async () => {
      // Simulate fast Claude Stop arriving BEFORE spawnClaudeBg even returns (with _observedAt during spawn)!
      const obsAt = Date.now();
      await new Promise((r) => setTimeout(r, 20));
      const bufRes = await ctrl.handleAction("claude_stop_event", {
        session_id: fastBgSid,
        hook_event_name: "Stop",
        last_assistant_message: "FAST_BG_STOP_OK",
        _observedAt: obsAt,
      });
      assert.equal(bufRes.buffered, true);
      return { code: 0, timedOut: false, stdout: `backgrounded · ${fastBgSid.slice(0, 8)} · fast`, stderr: "" };
    },
    listClaudeSessions: () => [],
    listProjects: () => [{ id: "p-res", name: "Research", folders: [dir] }],
    resolveTranscript: () => null,
    launchCodexExec: () => ({
      pid: 43210,
      threadIdPromise: Promise.resolve(execTid),
      completion: new Promise((res) => { resolveExecCompletion = res; }),
    }),
    findCodexRollout: async (tid) => (tid === execTid ? { rolloutPath, title: "Algo Check", cwd: dir, model: "gpt-6.2-sol", source: "exec" } : null),
    readCodexTranscript: (rp, opts) => readCodexTranscriptTurns(rp, opts),
    log: () => {},
  });

  try {
    // 1. Validate launchPersistentCodexExec rejects nonexistent explicit cwd!
    assert.throws(
      () => launchPersistentCodexExec({ prompt: "hi", cwd: path.join(dir, "missing-cwd"), outputPath: path.join(dir, "o.md") }),
      /Working directory not found/,
    );

    // 2. Fast Claude background Stop arriving during spawnClaudeBg MUST NOT be dropped as stale_claude_stop!
    const fastBg = await ctrl.handleAction("claude_new_task", {
      conversationId: agyCidA,
      prompt: "fast bg",
      cwd: dir,
      mode: "background",
    });
    assert.equal(fastBg.status, "completed");
    assert.ok(agySent.some((m) => m.cid === agyCidA && /FAST_BG_STOP_OK/.test(m.text)));

    // 3. Antigravity A dispatches persistent exec Codex task; A fails delivery -> queued -> rebind A -> B flushes to B!
    failAgyA = true;
    const createdExec = await ctrl.handleAction("codex_new_task", {
      originKind: "agy",
      conversationId: agyCidA,
      prompt: "Check algorithm X",
      cwd: dir,
      mode: "auto",
    });
    assert.equal(createdExec.mode, "exec");
    assert.equal(createdExec.codexThreadId, execTid);

    resolveExecCompletion({ ok: true, outcome: "completed", threadId: execTid, output: "EXEC_FOR_REBIND_B", error: null, durationMs: 500 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ctrl.store.getCodexTask(execTid).pendingAgyDeliveries.length, 1);

    const sameDesktopRebind = await ctrl.handleAction("rebind_tasks", {
      fromAgyConversationId: agyCidA,
      toAgyConversationId: agyCidB,
      flushPending: true,
    });
    assert.equal(sameDesktopRebind.reboundCodex.length, 1);
    assert.equal(sameDesktopRebind.flushedCount, 1);
    assert.ok(agySent.some((m) => m.cid === agyCidB && /EXEC_FOR_REBIND_B/.test(m.text)));
    assert.equal(ctrl.store.getCodexTask(execTid).pendingAgyDeliveries.length, 0);

    // 4. codex_read_thread strips AGENTS.md boilerplate cleanly!
    const readRes = await ctrl.handleAction("codex_read_thread", { codexThreadId: execTid, tailTurns: 4 });
    assert.equal(readRes.found, true);
    assert.equal(readRes.totalTurns, 2);
    assert.equal(readRes.turns[0].content, "Check algorithm X");
    assert.equal(readRes.turns[1].content, "Algorithm X is O(n log n).");

    // 5. Mutual exclusion: peek -> relay_receive (BEFORE ack!) -> Relay MUST get 0 jobs!
    await ctrl.handleAction("claude_send_message", {
      originKind: "codex",
      codexThreadId: originCodexTid,
      claudeSessionId: claudeSid,
      prompt: "Review this from Codex",
    });
    const ccStop = await ctrl.handleAction("claude_stop_event", {
      session_id: claudeSid,
      hook_event_name: "Stop",
      last_assistant_message: "CLAUDE_TO_CODEX_OK",
    });
    assert.equal(ccStop.targetCodexThreadId, originCodexTid);

    const peek = await ctrl.handleAction("codex_peek_pending", { codexThreadId: originCodexTid });
    assert.equal(peek.replies.length, 1);
    const replyId = peek.replies[0].replyId;

    // BEFORE ack_pending, Relay attempts receive -> MUST get 0 jobs (poll holds atomic lease)!
    const relayDuringPeek = await ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-1", waitSec: 0 });
    assert.equal(relayDuringPeek.jobs.length, 0);
    await assert.rejects(
      () => ctrl.handleAction("codex_relay_ack", { deliveryId: replyId, relayThreadId: "relay-1", ok: true }),
      (err) => err.code === "RELAY_CONSUMER_CONFLICT",
    );

    const ack = await ctrl.handleAction("codex_ack_pending", {
      codexThreadId: originCodexTid,
      replyIds: [replyId],
    });
    assert.equal(ack.acked, 1);

    // After poll ack, a later isolated single claim still gets no jobs.
    relayClock += 60_001;
    const relayAfterAck = await ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-1", waitSec: 0 });
    assert.equal(relayAfterAck.jobs.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("read_project_memory and Codex MCP stdio authoritative _meta.threadId enforcement", async () => {
  const dir = tempDir("baton-mem-");
  const workspaceRoot = path.join(dir, "Research");
  const subProj = path.join(workspaceRoot, "PaperA");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  fs.mkdirSync(subProj, { recursive: true });
  fs.writeFileSync(path.join(subProj, "HANDOFF_NOW.md"), "# Now\nRun step 3.\n", "utf8");
  fs.writeFileSync(path.join(subProj, "HANDOFF.md"), "# Handoff\nFull context.\n", "utf8");

  const encodedParent = workspaceRoot.replace(/[\\/]+$/, "").replace(/[:\\/]/g, "-");
  const claudeMemDir = path.join(claudeProjectsDir, encodedParent, "memory");
  fs.mkdirSync(claudeMemDir, { recursive: true });
  fs.writeFileSync(path.join(claudeMemDir, "MEMORY.md"), "# Memory Index\n- topic_a.md\n", "utf8");
  fs.writeFileSync(path.join(claudeMemDir, "topic_a.md"), "Topic A details\n", "utf8");

  const brokerPipe = testPipePath();
  const tasksFile = path.join(dir, "tasks.json");
  const testEnv = {
    ...process.env,
    AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_PIPE: brokerPipe,
    AGENT_BATON_CLAUDE_PROJECTS_DIR: claudeProjectsDir,
    AGENT_BATON_NO_AUTOSTART: "1",
  };
  const ctrl = createBridgeController({ env: testEnv, store: new TaskStore(tasksFile), log: () => {} });
  const srv = await startBridgeServer({ pipePath: brokerPipe, controller: ctrl, log: () => {} });

  // Assemble a clean isolated copy of codex-plugin in temp dir instead of mutating repo tree!
  const stagedPlugin = path.join(dir, "codex-plugin");
  fs.cpSync(path.join(REPO_ROOT, "codex-plugin"), stagedPlugin, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "shared"), path.join(stagedPlugin, "shared"), { recursive: true });

  let mcpChild;
  try {
    // 1. Prefer HANDOFF_NOW.md to stale HANDOFF.md, while still finding the parent Claude MEMORY.md.
    const mem = await ctrl.handleAction("read_project_memory", { cwd: subProj });
    assert.equal(mem.foundCount, 3);
    assert.deepEqual(mem.files.map((f) => f.kind), ["handoff_now", "handoff", "claude_memory"]);
    assert.equal(mem.currentHandoffPath, path.join(subProj, "HANDOFF_NOW.md"));
    assert.equal(mem.files[1].handoffRole, "history");
    assert.equal(mem.files[1].content, "# Handoff\nFull context.\n");
    assert.deepEqual(mem.topicalMemoryFiles, ["topic_a.md"]);
    await assert.rejects(() => ctrl.handleAction("read_project_memory", { cwd: path.join(dir, "does-not-exist") }), /not found/i);

    // 2. Spawn codex-mcp.mjs over stdio and verify initialize, tools/list, and authoritative _meta.threadId!
    mcpChild = spawn(process.execPath, [path.join(stagedPlugin, "scripts", "codex-mcp.mjs")], {
      env: testEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const responses = new Map();
    let outBuf = "";
    mcpChild.stdout.setEncoding("utf8").on("data", (chunk) => {
      outBuf += chunk;
      let idx;
      while ((idx = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && responses.has(msg.id)) {
          responses.get(msg.id)(msg);
          responses.delete(msg.id);
        }
      }
    });
    const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`MCP RPC timeout (${method})`)), 5000);
      responses.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

    const init = await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.result.serverInfo.name, "agent-baton-codex");
    assert.equal(init.result.serverInfo.version, BRIDGE_VERSION);

    const listed = await rpc(2, "tools/list", {});
    const toolNames = listed.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("claude_new_task"));
    assert.ok(toolNames.includes("agy_new_task"));
    assert.ok(toolNames.includes("bridge_receive"));
    assert.ok(toolNames.includes("bridge_mark_waiting_for_user"));
    assert.ok(toolNames.includes("read_project_memory"));
    assert.ok(toolNames.includes("agy_export_skeleton"));
    assert.ok(toolNames.includes("agy_search_transcript"));
    const codexClaudeNew = listed.result.tools.find((t) => t.name === "claude_new_task");
    assert.ok(codexClaudeNew.inputSchema.properties.handoff, "codex claude_new_task must accept handoff (additionalProperties=false)");

    // Authoritative _meta.threadId succeeds when no conflicting arg is passed:
    const peekCall = await rpc(3, "tools/call", {
      name: "bridge_peek_pending",
      arguments: {},
      _meta: { threadId: "01a24ac5-meta-7777-8888-333333333333", sessionId: "01a24ac5-meta-7777-8888-333333333333" },
    });
    assert.ok(!peekCall.result.isError, `Unexpected MCP error: ${peekCall.result.content?.[0]?.text}`);
    assert.deepEqual(JSON.parse(peekCall.result.content[0].text), { replies: [], remaining: 0 });

    // Spoofing another thread's codex_thread_id MUST be rejected when host _meta.threadId is present!
    const spoofCall = await rpc(4, "tools/call", {
      name: "bridge_peek_pending",
      arguments: { codex_thread_id: "01a24ac5-victim-9999-9999-999999999999" },
      _meta: { threadId: "01a24ac5-meta-7777-8888-333333333333" },
    });
    assert.equal(spoofCall.result.isError, true);
    assert.match(spoofCall.result.content[0].text, /conflicts with authoritative host _meta\.threadId/);
  } finally {
    try { mcpChild?.kill(); } catch {}
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("project memory and formal handoff provide full-file paths through all three MCP servers", async (t) => {
  const dir = tempDir("baton-handoff-paths-");
  const parent = path.join(dir, "研究 工作区");
  const project = path.join(parent, "论文 项目");
  const claudeProjects = path.join(dir, "claude-projects");
  const memoryDir = path.join(claudeProjects, parent.replace(/[:\\/]/g, "-"), "memory");
  const brainDir = path.join(dir, "brain");
  const handoff = path.join(project, "HANDOFF_NOW.md");
  const memoryIndex = path.join(memoryDir, "MEMORY.md");
  const longText = (end) => ("中间内容仅用于测试。\n".repeat(3000) + end + "\n");
  const handoffText = longText("## 用户定案：文件末尾证据");
  const memoryText = longText("## 索引末尾条目");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(handoff, handoffText, "utf8");
  fs.writeFileSync(path.join(project, "HANDOFF.md"), "stale child handoff", "utf8");
  fs.writeFileSync(path.join(parent, "HANDOFF_NOW.md"), "different parent project", "utf8");
  fs.writeFileSync(memoryIndex, memoryText, "utf8");
  for (let i = 0; i < 62; i += 1) {
    fs.writeFileSync(path.join(memoryDir, `topic-${String(i).padStart(2, "0")}.md`), "fixture", "utf8");
  }
  const configPath = path.join(dir, ".claude.json");
  fs.writeFileSync(configPath, JSON.stringify({ projects: { [parent]: { hasTrustDialogAccepted: true } } }));
  const brokerPipe = testPipePath();
  const testEnv = {
    ...process.env,
    USERPROFILE: dir,
    HOME: dir,
    AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_PIPE: brokerPipe,
    AGENT_BATON_NO_AUTOSTART: "1",
    AGENT_BATON_CLAUDE_PROJECTS_DIR: claudeProjects,
    AGENT_BATON_CLAUDE_CONFIG_PATH: configPath,
    AGENT_BATON_BRAIN_DIR: brainDir,
    AGENT_BATON_MAGPIE_USAGE_PATH: path.join(dir, "no-usage.jsonl"),
  };
  const codexThreadId = "01a24ac5-4444-7777-8888-333333333333";
  const claudeSessionId = "aaaa1111-2222-4333-8444-555555555555";
  const agyId = "1cf8e616-35f8-463b-90cd-d04e1135412d";
  const bgSid = "cccc1111-2222-4333-8444-555555555555";
  const claudeLog = path.join(path.dirname(memoryDir), `${claudeSessionId}.jsonl`);
  const codexLog = path.join(dir, "rollout-fixture.jsonl");
  fs.writeFileSync(claudeLog, JSON.stringify({ type: "user", message: { content: "Earlier turn" } }) + "\n");
  fs.writeFileSync(codexLog, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Earlier Codex turn" } }) + "\n");
  const agyLog = path.join(brainDir, agyId, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(agyLog), { recursive: true });
  fs.writeFileSync(agyLog, JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Earlier Antigravity turn" }) + "\n");
  const agyPrompts = [];
  const claudeLaunches = [];
  const ctrl = createBridgeController({
    env: testEnv,
    checkCodexStopHook: () => ({ trustStatus: "trusted" }),
    launchCodexExec: () => { throw new Error("this fixture must never send a desktop task to exec"); },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      agyPrompts.push(args.at(-1));
      return { code: 0, timedOut: false, stdout: JSON.stringify({ conversationId: crypto.randomUUID() }), stderr: "" };
    },
    spawnClaudeBg: async (opts) => {
      claudeLaunches.push(opts);
      return { code: 0, timedOut: false, stdout: `backgrounded · ${bgSid.slice(0, 8)} · fixture`, stderr: "" };
    },
    listProjects: () => [{ id: "fixture", name: "Fixture", folders: [parent] }],
    inspectClaudeTrust: (cwd) => inspectClaudeWorkspaceTrust(cwd, testEnv),
    listClaudeSessions: () => (claudeLaunches.length ? [{ pid: 1, sessionId: bgSid, cwd: parent, name: "fixture", entrypoint: "cli" }] : []),
    findClaudeSession: () => null,
    findCodexRollout: async (id) => (id === codexThreadId ? { rolloutPath: codexLog } : null),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  // New clients must use a distinct action. An old broker must not interpret a strict call as legacy auto.
  const actions = [];
  const server = await startBridgeServer({ pipePath: brokerPipe, log: () => {}, controller: {
    handleAction: (action, args, meta) => {
      actions.push({ action, visibility: args.visibility });
      return ctrl.handleAction(action, args, meta);
    },
  } });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", resolve);
      child.kill();
    })));
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const scenarios = [
    ["claude", "agy_handoff", { claude_session_id: claudeSessionId, handoff_file: "HANDOFF_NOW.md", include_recent_turns: 1, rebind_active_tasks: false }, {}, claudeLog],
    ["antigravity", "handoff_to_claude", { conversation_id: agyId, mode: "background", allow_trusted_ancestor_cwd: true, rebind_active_tasks: false }, {}, agyLog],
    ["codex", "handoff_to_claude", { mode: "background", allow_trusted_ancestor_cwd: true, handoff_file: "HANDOFF_NOW.md" }, { threadId: codexThreadId }, codexLog],
  ];
  for (const [app, name, args, meta, rawLog] of scenarios) {
    await t.test(app, async () => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, `${app}-plugin`, "scripts", `${app}-mcp.mjs`)], {
        cwd: dir, env: testEnv, stdio: ["pipe", "pipe", "pipe"],
      });
      clients.push(child);
      const waiting = new Map();
      let id = 0;
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        buffer += chunk;
        for (let end; (end = buffer.indexOf("\n")) !== -1;) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (!line) continue;
          const reply = JSON.parse(line);
          waiting.get(reply.id)?.(reply);
          waiting.delete(reply.id);
        }
      });
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => reject(new Error(`${app} MCP timeout: ${method}`)), 5000);
        waiting.set(requestId, (reply) => { clearTimeout(timer); resolve(reply); });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
      });
      const call = async (tool, params) => {
        const reply = await rpc("tools/call", { name: tool, arguments: params, _meta: meta });
        assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply));
        return JSON.parse(reply.result.content[0].text);
      };
      await rpc("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "fixture", version: "1" }, capabilities: {} });
      const tools = (await rpc("tools/list", {})).result.tools;
      for (const tool of tools.filter(x => ["claude_new_task", "handoff_to_claude", "codex_new_task"].includes(x.name))) {
        assert.deepEqual(tool.inputSchema.properties.visibility.enum, ["required", "preferred", "background"]);
      }
      const draft = await call("bridge_desktop_draft", { target: app === "claude" ? "codex" : "claude", prompt: "中文 & + #?" });
      assert.equal(draft.phase, "draft");
      assert.equal(draft.submitted, false);
      assert.equal(new URL(draft.url).searchParams.get(app === "claude" ? "prompt" : "q"), "中文 & + #?");
      const source = app === "claude" ? { claude_session_id: claudeSessionId } : app === "antigravity" ? { conversation_id: agyId } : {};
      if (app !== "codex") {
        const queued = await call("codex_new_task", { ...source, prompt: "fixture", cwd: project, visibility: "required" });
        assert.equal(queued.phase, "queued");
        assert.deepEqual(actions.at(-1), { action: "routed_codex_new_task", visibility: "required" });
      }
      if (app !== "claude") {
        const refused = await rpc("tools/call", { name: "claude_new_task", arguments: {
          ...source, cwd: project, prompt: "fixture", visibility: "required",
        }, _meta: meta });
        assert.equal(refused.result.isError, true);
        assert.match(refused.result.content[0].text, /dedicated/i);
        assert.deepEqual(actions.at(-1), { action: "routed_claude_new_task", visibility: "required" });
      }
      const cap = app === "claude" ? 6000 : 24000;
      const mem = await call("read_project_memory", { cwd: project, ...(app === "claude" ? {} : { max_chars_per_file: cap }) });
      assert.equal(mem.claudeMemoryRoot, parent);
      assert.equal(mem.trustedClaudeCwd, parent);
      assert.equal(mem.claudeWorkspaceTrust.trusted, false);
      assert.deepEqual(mem.files.map((file) => file.path), [handoff, path.join(project, "HANDOFF.md"), memoryIndex]);
      assert.equal(mem.currentHandoffPath, handoff);
      assert.equal(mem.files[0].handoffRole, "current");
      assert.equal(mem.files[1].handoffRole, "history");
      for (const [i, expected] of [handoffText, memoryText].entries()) {
        const preview = mem.files[i === 0 ? 0 : 2];
        assert.equal(path.isAbsolute(preview.path), true);
        assert.equal(preview.truncated, true);
        assert.equal(preview.contentKind, "preview");
        assert.ok(preview.content.startsWith(expected.slice(0, cap)));
        assert.ok(!preview.content.includes(expected.trimEnd().split("\n").at(-1)));
        assert.equal(fs.readFileSync(preview.path, "utf8"), expected);
      }
      assert.match(mem.readGuidance, /end of (the )?file/i);
      assert.equal(mem.topicalMemoryFiles.length, 60);
      assert.equal(mem.topicalMemoryFileCount, 62);
      assert.equal(mem.topicalMemoryFilesTruncated, true);
      assert.ok(fs.readdirSync(mem.claudeMemoryDir).includes("topic-61.md"));

      const handed = await call(name, { ...args, cwd: project, summary: "Earlier context is not the project state." });
      const brief = app === "claude" ? agyPrompts.at(-1) : claudeLaunches.at(-1).prompt;
      if (app !== "claude") assert.equal(claudeLaunches.at(-1).cwd, parent);
      assert.equal(handed.handoffFile, handoff);
      assert.equal(handed.handoffAppendix.handoffDocument.status, "available");
      assert.ok(brief.includes(`\`${handoff}\``) && !brief.includes(path.join(parent, "HANDOFF_NOW.md")), brief);
      assert.match(brief, /分段读到文件末尾/);
      assert.match(brief, /不能替代/);
      assert.doesNotMatch(brief, /请按下方摘要接手|快速阅读/);
      assert.ok(!brief.includes("文件末尾证据"), "handoff body must stay on disk");
      assert.equal(fs.readFileSync(handed.handoffFile, "utf8"), handoffText);
      assert.equal(handed.handoffAppendix.rawLogPath, rawLog);
      assert.ok(fs.statSync(handed.handoffAppendix.skeletonPath).isFile());
    });
  }
});

test("handoff document priority: explicit path, target project, then brief within an empty container", (t) => {
  const root = tempDir("baton-handoff-selection-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { AGENT_BATON_CLAUDE_PROJECTS_DIR: path.join(root, "no-memory") };
  const container = path.join(root, "容器 工作区");
  const project = path.join(container, "项目 A");
  const other = path.join(root, "容器 工作区-旧", "项目 B");
  const now = path.join(project, "HANDOFF_NOW.md");
  const archive = path.join(other, "HANDOFF_NOW.md");
  for (const file of [now, archive]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# fixture");
  }
  const select = (cwd, texts, handoffFile) => inspectHandoffChecklist({ cwd, texts, handoffFile, env }).handoffDocument.path;
  const note = `归档格式参考：\`${archive}\``;
  assert.equal(select(project, [note]), now);
  assert.equal(select(project, [note], archive), archive);
  assert.equal(select(container, [note]), null);
  assert.equal(select(container, [note, `目标项目：\`${now}\``]), now);
});

test("handoff default fallback distinguishes an absent file from an unreadable entry", async (t) => {
  const dir = tempDir("baton-handoff-missing-");
  const cwd = path.join(dir, "项目 空格");
  fs.mkdirSync(cwd);
  const legacy = path.join(cwd, "HANDOFF.md");
  const primary = path.join(cwd, "HANDOFF_NOW.md");
  const custom = path.join(cwd, "材料", "接棒 说明.md");
  fs.writeFileSync(legacy, "legacy full text");
  fs.mkdirSync(path.dirname(custom));
  fs.writeFileSync(custom, "explicit full text");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prompts = [];
  const ctrl = createBridgeController({
    env: { ...process.env, USERPROFILE: dir, HOME: dir, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_CLAUDE_PROJECTS_DIR: path.join(dir, "no-projects"), AGENT_BATON_CLAUDE_CONFIG_PATH: path.join(dir, "no-config.json") },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      prompts.push(args.at(-1));
      return { code: 0, timedOut: false, stdout: JSON.stringify({ conversationId: crypto.randomUUID() }), stderr: "" };
    },
    listProjects: () => [],
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const memory = (target) => ctrl.handleAction("read_project_memory", { cwd: target });
  const dispatch = (target, handoffFile) => ctrl.handleAction("handoff_to_agy", {
    claudeSessionId: "aaaa1111-2222-4333-8444-555555555555", cwd: target, handoffFile, summary: "fixture", rebindActiveTasks: false,
  });
  const fallback = await dispatch(cwd);
  assert.equal(fallback.handoffFile, legacy);
  assert.equal(fallback.handoffAppendix.handoffDocument.status, "available");
  assert.match(prompts.at(-1), /HANDOFF\.md/);
  const legacyOnly = await memory(cwd);
  assert.equal(legacyOnly.files[0].contentKind, "full");
  assert.equal(legacyOnly.currentHandoffPath, legacy);
  assert.equal(legacyOnly.files[0].handoffRole, "current");

  // A non-file entry is deterministic on Windows as well as POSIX, unlike chmod in privileged tests.
  fs.mkdirSync(primary);
  const unavailable = await dispatch(cwd);
  assert.equal(unavailable.handoffAppendix.handoffDocument.status, "unreadable");
  assert.ok(prompts.at(-1).includes(primary) && !prompts.at(-1).includes(legacy));
  const mem = await memory(cwd);
  assert.equal(mem.currentHandoffPath, primary);
  assert.equal(mem.foundCount, 1);
  assert.equal(mem.files[0].path, legacy);
  assert.equal(mem.files[0].handoffRole, "history");
  assert.deepEqual(mem.unavailableFiles, [{ kind: "handoff_now", path: primary, status: "unreadable" }]);

  const supplied = await dispatch(cwd, path.relative(cwd, custom));
  assert.equal(supplied.handoffFile, custom);
  assert.ok(prompts.at(-1).includes(`\`${custom}\``));
  assert.doesNotMatch(prompts.at(-1), /快速阅读/);

  const missing = await dispatch(cwd, "missing.md");
  assert.equal(missing.handoffFile, path.join(cwd, "missing.md"));
  assert.equal(missing.handoffAppendix.handoffDocument.status, "missing");
  assert.match(prompts.at(-1), /不能替代/);
  assert.doesNotMatch(prompts.at(-1), /请按下方摘要接手/);

  const noDoc = await dispatch(dir);
  assert.equal(noDoc.handoffFile, null);
  assert.deepEqual(noDoc.handoffAppendix.handoffDocument, { path: null, status: "not_found" });
  assert.equal((await memory(dir)).foundCount, 0);
  await assert.rejects(() => memory(undefined), /cwd is required/);
});

test("sidebar-first auto routing, Relay disconnect cleanup, and permanent Codex deletion (codexDeleteIds)", async () => {
  const dir = tempDir("baton-sidebar-del-");
  const tasksFile = path.join(dir, "tasks.json");
  const claudeSid = "dddddddd-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const execTid = "01a24b99-1111-7111-8111-111111111111";
  const deletedIds = [];

  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(tasksFile),
    deleteCodex: async (tid) => {
      deletedIds.push(tid);
      return { threadId: tid, deleted: true };
    },
    launchCodexExec: () => ({
      pid: 55555,
      threadIdPromise: Promise.resolve(execTid),
      completion: Promise.resolve({ ok: true, outcome: "completed", threadId: execTid, output: "EXEC_FALLBACK_OK", error: null, durationMs: 50 }),
    }),
    findCodexRollout: async () => null,
    checkCodexStopHook: async () => ({ trustStatus: "trusted" }),
    log: () => {},
  });

  try {
    // 1. When Codex Relay is actively waiting, mode='auto' (even without requires) routes to desktop_relay (sidebar-first)!
    const ac = new AbortController();
    const waitPromise = ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-sidebar-1", waitSec: 30 }, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 20));

    const autoSidebar = await ctrl.handleAction("codex_new_task", {
      originKind: "claude",
      claudeSessionId: claudeSid,
      prompt: "Appear in Codex Desktop sidebar",
      cwd: dir,
      mode: "auto",
    });
    assert.equal(autoSidebar.mode, "desktop_relay");
    assert.equal(autoSidebar.relayWoken, true);
    const woke = await waitPromise;
    assert.equal(woke.jobs.length, 1);

    // 2. When Relay parks again and then disconnects (user clicks Stop), Broker immediately marks Relay offline
    //    so subsequent mode='auto' (no requires) falls back cleanly to persistent exec!
    const ac2 = new AbortController();
    const wait2 = ctrl.handleAction("codex_relay_receive", { relayThreadId: "relay-sidebar-1", waitSec: 30 }, { signal: ac2.signal });
    await new Promise((r) => setTimeout(r, 20));
    ac2.abort();
    const abortedRes = await wait2;
    assert.equal(abortedRes.disconnected, true);

    const pingAfterStop = await ctrl.handleAction("ping", {});
    assert.equal(pingAfterStop.codexRelayOnline, false);

    const autoFallback = await ctrl.handleAction("codex_new_task", {
      originKind: "claude",
      claudeSessionId: claudeSid,
      prompt: "Fallback to exec when Relay offline",
      cwd: dir,
      mode: "auto",
    });
    assert.equal(autoFallback.mode, "exec");
    assert.equal(autoFallback.codexThreadId, execTid);

    // 3. hygiene_cleanup({ codexDeleteIds }) permanently deletes thread via deleteCodex and removes ledger entry!
    const delRes = await ctrl.handleAction("hygiene_cleanup", { codexDeleteIds: [execTid] });
    assert.equal(delRes.codexDeleted.succeededCount, 1);
    assert.equal(delRes.codexDeleted.failedCount, 0);
    assert.deepEqual(deletedIds, [execTid]);
    assert.equal(ctrl.store.getCodexTask(execTid), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff_to_claude (autoNotify=false), Desktop hibernation diagnostics, excludeRelaySessionIds, and trusted-ancestor preflight", async () => {
  const dir = tempDir("baton-handoff-cc-");
  const tasksFile = path.join(dir, "tasks.json");
  const workspaceRoot = path.join(dir, "Research");
  const subProj = path.join(workspaceRoot, "Project-Alpha");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  const claudeConfigPath = path.join(dir, ".claude.json");
  fs.mkdirSync(subProj, { recursive: true });
  fs.writeFileSync(path.join(subProj, "HANDOFF_NOW.md"), "# P1 Handoff\nBaseline 82634aa.\n", "utf8");

  const encodedParent = workspaceRoot.replace(/[\\/]+$/, "").replace(/[:\\/]/g, "-");
  const memDir = path.join(claudeProjectsDir, encodedParent, "memory");
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, "MEMORY.md"), "# P1 Memory Index\n", "utf8");
  fs.writeFileSync(claudeConfigPath, JSON.stringify({
    projects: {
      [workspaceRoot.replace(/\\/g, "/")]: { hasTrustDialogAccepted: true },
    },
  }), "utf8");

  const agyMainCid = "1cf8e616-35f8-463b-90cd-d04e1135412d";
  const workerCid = "22222222-3333-4444-8555-666666666666";
  const bgOpusSid = "bbbb1111-2222-4333-8444-555555555555";
  const relayTabProtected = "fe0f7b0e-aa11-46ef-b4a5-5f0996fd670d";
  const relayTabHealthy = "a91fc40b-0215-4d76-8c50-8442d9ddc53f";
  const spawnedCwdLog = [];
  const relayDeliveries = [];
  const agySent = [];
  let liveClaude = [];
  let desktopProcRunning = true;

  const testEnv = {
    ...process.env,
    AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_CLAUDE_PROJECTS_DIR: claudeProjectsDir,
    AGENT_BATON_CLAUDE_CONFIG_PATH: claudeConfigPath,
  };

  const ctrl = createBridgeController({
    env: testEnv,
    store: new TaskStore(tasksFile),
    listClaudeSessions: () => liveClaude,
    checkClaudeDesktopRunning: () => desktopProcRunning,
    inspectClaudeTrust: (c) => inspectClaudeWorkspaceTrust(c, testEnv),
    deliverToClaude: async (sid, text, opts) => {
      relayDeliveries.push({ sid, text, opts });
      return { delivered: true, msgId: opts.msgId || "m1", sessionId: sid };
    },
    spawnClaudeBg: async (opts) => {
      spawnedCwdLog.push(opts.cwd);
      liveClaude = [{
        pid: 9999,
        sessionId: bgOpusSid,
        jobId: bgOpusSid.slice(0, 8),
        cwd: opts.cwd,
        name: opts.title,
        status: "idle",
        entrypoint: "cli",
        messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-bg-test",
        updatedAt: Date.now(),
      }];
      return { code: 0, timedOut: false, stdout: `backgrounded · ${bgOpusSid.slice(0, 8)} · ${opts.title}`, stderr: "" };
    },
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "send-message") agySent.push({ cid: subArgs[3], text: subArgs[4] });
      return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
    },
    listProjects: () => [{ id: "p-res", name: "Research", folders: [workspaceRoot] }],
    resolveTranscript: () => null,
    log: () => {},
  });

  try {
    // 1. read_project_memory surfaces trustedClaudeCwd pointing to trusted parent Research (holding MEMORY.md)!
    const mem = await ctrl.handleAction("read_project_memory", { cwd: subProj });
    assert.equal(mem.claudeWorkspaceTrust.trusted, false);
    assert.equal(mem.claudeWorkspaceTrust.trustedAncestor.toLowerCase(), workspaceRoot.toLowerCase());
    assert.equal(mem.claudeWorkspaceTrust.ancestorHasClaudeMemory, true);
    assert.equal(mem.trustedClaudeCwd.toLowerCase(), workspaceRoot.toLowerCase());

    // 2. Hibernated Claude Desktop detection: Claude.exe running + 0 awake tabs -> ping & list_sessions & desktop_relay explain hibernation!
    const pingHib = await ctrl.handleAction("ping", {});
    assert.equal(pingHib.claudeDesktopRunning, true);
    assert.equal(pingHib.claudeDesktopHibernated, true);
    const listHib = await ctrl.handleAction("claude_list_sessions", {});
    assert.equal(listHib.claudeDesktopHibernated, true);
    assert.match(listHib.hibernatedHint, /hibernated/i);
    await assert.rejects(
      () => ctrl.handleAction("claude_new_task", { conversationId: agyMainCid, prompt: "hi", cwd: workspaceRoot, mode: "desktop_relay" }),
      /hibernated/i,
    );

    // 3. Untrusted sub-directory in background mode refuses cleanly and names trusted parent + MEMORY.md!
    await assert.rejects(
      () => ctrl.handleAction("handoff_to_claude", {
        conversationId: agyMainCid,
        cwd: subProj,
        handoffFile: path.join(subProj, "HANDOFF_NOW.md"),
        mode: "background",
        summary: "Hand back to Opus",
      }),
      /Trusted parent workspace found.*MEMORY\.md/i,
    );

    // 4. With allowTrustedAncestorCwd=true, handoff_to_claude launches in trusted parent, sets autoNotify=false, rebinds active worker,
    //    and Stop on the new Opus session updates status WITHOUT waking old Antigravity!
    await ctrl.store.mutate((draft) => {
      draft.tasks[workerCid] = {
        conversationId: workerCid,
        title: "Active AGY Worker",
        status: "running",
        replyTarget: { kind: "agy", conversationId: agyMainCid },
        pendingReplies: [],
        pendingAgyDeliveries: [],
        pendingCodexDeliveries: [],
      };
    });
    const handedBg = await ctrl.handleAction("handoff_to_claude", {
      conversationId: agyMainCid,
      cwd: subProj,
      title: "P1 主控交接（Opus 5.5）",
      handoffFile: path.join(subProj, "HANDOFF_NOW.md"),
      mode: "background",
      summary: "Execute A/B/C/D.",
      model: "provider/claude-opus-5-5",
      effort: "max",
      allowTrustedAncestorCwd: true,
    });
    assert.equal(handedBg.mode, "background");
    assert.equal(handedBg.autoNotify, false);
    assert.equal(handedBg.usedTrustedAncestor, true);
    assert.equal(spawnedCwdLog[0].toLowerCase(), workspaceRoot.toLowerCase());
    assert.equal(handedBg.reboundForward.length, 1);
    assert.equal(ctrl.store.getTask(workerCid).replyTarget.kind, "claude");
    assert.equal(ctrl.store.getTask(workerCid).replyTarget.sessionId, bgOpusSid);

    const opusStop = await ctrl.handleAction("claude_stop_event", {
      session_id: bgOpusSid,
      hook_event_name: "Stop",
      last_assistant_message: "Opus took over cleanly.",
    });
    assert.equal(opusStop.skipped, true);
    assert.equal(opusStop.reason, "handoff_auto_notify_disabled");
    assert.equal(ctrl.store.getClaudeTask(bgOpusSid).status, "completed");
    assert.equal(agySent.length, 0);

    // 5. desktop_relay honors excludeRelaySessionIds (by hostSessionId!) and sends handoff prompt (autoNotify=false) to the healthy tab!
    liveClaude = [
      {
        pid: 1001,
        sessionId: relayTabProtected,
        hostSessionId: "local_de96b756-dd67-4f9f-9887-3e4439d5ffa5",
        cwd: workspaceRoot,
        name: "Protected Tab",
        status: "idle",
        entrypoint: "claude-desktop-3p",
        messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-protected",
        updatedAt: Date.now() + 1000,
      },
      {
        pid: 1002,
        sessionId: relayTabHealthy,
        hostSessionId: "local_216c9daa-0644-48f3-b2a0-ccbc0043449d",
        cwd: workspaceRoot,
        name: "Healthy Opus Tab",
        status: "idle",
        entrypoint: "claude-desktop-3p",
        messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-healthy",
        updatedAt: Date.now(),
      },
    ];
    const handedRelay = await ctrl.handleAction("handoff_to_claude", {
      conversationId: agyMainCid,
      cwd: workspaceRoot,
      mode: "desktop_relay",
      relaySessionId: relayTabHealthy,
      title: "P1 新主控（Opus 5.5 max）",
      model: "provider/claude-opus-5-5",
      effort: "max",
      excludeRelaySessionIds: ["local_de96b756-dd67-4f9f-9887-3e4439d5ffa5"],
      summary: "Relay handoff test",
    });
    assert.equal(handedRelay.mode, "desktop_relay");
    assert.equal(handedRelay.autoNotify, false);
    assert.equal(handedRelay.relaySessionId, relayTabHealthy);
    assert.equal(relayDeliveries.length, 1);
    assert.equal(relayDeliveries[0].sid, relayTabHealthy);
    assert.match(relayDeliveries[0].text, /主控交棒/);
    assert.match(relayDeliveries[0].text, /auto_notify=false/);
    // A proposal-only relay does not know the child UUID. Only the text inside the markers reaches it.
    const childText = relayDeliveries[0].text.split("--- 新会话提示词开始 ---")[1].split("--- 新会话提示词结束 ---")[0];
    assert.ok(childText.includes(`agy_bind_reverse_task({ relay_id: "${handedRelay.relayId}" })`));
    assert.doesNotMatch(relayDeliveries[0].text, /直接简短回复“已新建并派发”/);
    const child = crypto.randomUUID();
    const worker = crypto.randomUUID();
    await ctrl.store.mutate(draft => {
      draft.tasks[worker] = { conversationId: worker, status: "running", replyTarget: { kind: "agy", conversationId: agyMainCid } };
    });
    const bind = () => ctrl.handleAction("bind_reverse_task", { relayId: handedRelay.relayId, claudeSessionId: child });
    const bound = await bind();
    assert.equal(bound.autoNotify, false);
    assert.equal(bound.rebindResult.reboundForward.length, 1);
    assert.equal(ctrl.store.getTask(worker).replyTarget.sessionId, child);
    assert.equal((await bind()).alreadyBound, true);
    assert.equal((await ctrl.handleAction("claude_task_status", { relayId: handedRelay.relayId })).phase, "created");
    const finished = await ctrl.handleAction("claude_stop_event", { session_id: child, hook_event_name: "Stop", last_assistant_message: "ready" });
    assert.equal(finished.reason, "handoff_auto_notify_disabled");
    assert.equal(agySent.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeAgyFixtureTranscript(brainDir, cid) {
  const tp = path.join(brainDir, cid, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  const handoffPacket = "<USER_REQUEST>\n[主控交棒包 · Claude → Antigravity]\n- 原 Claude 主控会话ID: a91fc40b\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-06T21:10:42+08:00.\n</ADDITIONAL_METADATA>";
  const quoteInput = [
    "<USER_REQUEST>",
    "@[Quote] 先保留原题吧。你选 matches or beats，你写的跟自己都不自信一样",
    "</USER_REQUEST>",
    "<ADDITIONAL_METADATA>",
    "The current local time is: 2026-12-06T21:58:12+08:00.",
    "",
    "The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:",
    "",
    "@[Quote] is a [Text Block]:",
    "保留原题（Outperforms）？",
    "</ADDITIONAL_METADATA>",
  ].join("\n");
  const records = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-06T13:10:42Z", content: handoffPacket },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-06T13:10:50Z", model: "gemini-4-neon-xhigh", content: "已接手 P1 主控。", thinking: "SECRET_THINKING_NOT_IN_SKELETON", tool_calls: [{ name: "run_command", args: { CommandLine: "python E:\\P1\\check.py --arm 2" } }] },
    { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-06T13:58:12Z", content: quoteInput },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-06T13:58:14Z", model: "gemini-4-neon-xhigh", tool_calls: [{ name: "read_file", args: { Path: "E:\\P1\\HANDOFF_NOW.md" } }] },
    { step_index: 4, source: "MODEL", type: "GENERIC", status: "ERROR", created_at: "2026-12-07T14:33:58Z", content: "Traceback (most recent call last):\nValueError: Erasure masks differ across arms or backbones for condition (0, 2, 0, 3)\n" },
    { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T16:01:00Z", model: "gemini-4-neon-xhigh", content: "B".repeat(5000) },
    { step_index: 6, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-07T16:02:00Z", content: "subtask said: erasure MASKS differ again" },
    { step_index: 7, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: "2026-12-07T16:03:00Z", content: "# Resuming from a compaction" },
    { step_index: 8, source: "SYSTEM", type: "ERROR_MESSAGE", status: "DONE", created_at: "2026-12-07T16:04:00Z", error: "API error (attempt 1)" },
  ];
  fs.writeFileSync(tp, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return tp;
}

test("handoff reading: full-conversation skeleton export, raw-log full-text search, paged read_agy_transcript (incl. MCP stdio round trip)", async () => {
  const dir = tempDir("baton-skeleton-");
  const tasksFile = path.join(dir, "tasks.json");
  const brainDir = path.join(dir, "brain");
  const cid = "1cf8e616-aaaa-4bbb-8ccc-dddddddddddd";
  const tp = writeAgyFixtureTranscript(brainDir, cid);
  const brokerPipe = testPipePath();
  const testEnv = {
    ...process.env,
    AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_BRAIN_DIR: brainDir,
    AGENT_BATON_PIPE: brokerPipe,
    AGENT_BATON_NO_AUTOSTART: "1",
  };
  const ctrl = createBridgeController({ env: testEnv, store: new TaskStore(tasksFile), log: () => {} });
  const srv = await startBridgeServer({ pipePath: brokerPipe, controller: ctrl, log: () => {} });
  let mcpChild;
  try {
    // 1. Skeleton: every user input verbatim (with metadata quotes, Beijing time, step), controller prose only.
    const exported = await ctrl.handleAction("export_agy_skeleton", { conversationId: cid });
    assert.equal(exported.found, true);
    assert.equal(exported.skeletonPath, path.join(dir, "transcripts", `agy-${cid}.skeleton.md`));
    assert.equal(exported.rawTranscriptPath, tp);
    assert.equal(exported.userCount, 2);
    assert.equal(exported.nonUserCount, 1);
    assert.equal(exported.assistantCount, 2);
    assert.equal(exported.assistantChars, "已接手 P1 主控。".length + 5000);
    assert.equal(exported.contentChars, exported.userChars + exported.assistantChars);
    assert.deepEqual(exported.omitted, { toolOnlyResponses: 1, GENERIC: 1, SYSTEM_MESSAGE: 1, CHECKPOINT: 1, ERROR_MESSAGE: 1 });
    assert.deepEqual(exported.stepRange, [0, 8]);
    const md = fs.readFileSync(exported.skeletonPath, "utf8");
    assert.equal(exported.chars, md.length);
    assert.ok(md.includes("## 非用户原话（主控交棒包 · Claude → Antigravity） · step 0 · 2026-12-06 21:10:42"));
    assert.ok(md.includes("## 用户 · step 2 · 2026-12-06 21:58:12\n\n@[Quote] 先保留原题吧。你选 matches or beats，你写的跟自己都不自信一样"));
    assert.ok(md.includes("> @[Quote] is a [Text Block]:\n> 保留原题（Outperforms）？"));
    assert.ok(md.includes("**主控 s1 · 21:10:50**\n\n已接手 P1 主控。"));
    assert.ok(md.includes(`**主控 s5 · 12-08 00:01:00**\n\n${"B".repeat(5000)}`), "date shown when the Beijing day changes; prose kept in full");
    for (const absent of ["SECRET_THINKING_NOT_IN_SKELETON", "Traceback", "check.py", "The current local time is", "The user has mentioned some items", "Resuming from a compaction"]) {
      assert.ok(!md.includes(absent), `skeleton must not contain ${absent}`);
    }
    await assert.rejects(() => ctrl.handleAction("export_agy_skeleton", { conversationId: cid, outputPath: "relative.md" }), /absolute/);
    await assert.rejects(() => ctrl.handleAction("export_agy_skeleton", { conversationId: cid, outputPath: path.join(dir, "x.txt") }), /\.md/);
    const custom = path.join(dir, "out", "skel.md");
    assert.equal((await ctrl.handleAction("export_agy_skeleton", { conversationId: cid, outputPath: custom })).skeletonPath, custom);
    assert.ok(fs.existsSync(custom));
    assert.deepEqual(await ctrl.handleAction("export_agy_skeleton", { conversationId: "99999999-0000-4000-8000-000000000000" }), { found: false, conversationId: "99999999-0000-4000-8000-000000000000" });

    // 2. Full-text search over the raw log, including tool output, tool calls, thinking and system messages.
    const s1 = await ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "Erasure masks differ" });
    assert.equal(s1.totalHits, 2);
    assert.equal(s1.hits[0].step, 4);
    assert.equal(s1.hits[0].line, 5);
    assert.equal(s1.hits[0].time, "2026-12-07 22:33:58");
    assert.equal(s1.hits[0].type, "GENERIC");
    assert.equal(s1.hits[0].field, "content");
    assert.match(s1.hits[0].snippet, /ValueError: Erasure masks differ/);
    assert.equal(s1.hits[1].type, "SYSTEM_MESSAGE");
    assert.equal((await ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "Erasure masks differ", caseSensitive: true })).totalHits, 1);
    const sysOnly = await ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "erasure masks", types: ["system"] });
    assert.deepEqual(sysOnly.hits.map((h) => h.type), ["SYSTEM_MESSAGE"]);
    const toolCallHit = await ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "E:\\P1\\check.py" });
    assert.equal(toolCallHit.hits[0].field, "tool_calls");
    assert.equal(toolCallHit.hits[0].step, 1);
    assert.equal((await ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "SECRET_THINKING" })).hits[0].field, "thinking");
    const capped = await ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "e", maxHits: 1 });
    assert.equal(capped.returned, 1);
    assert.equal(capped.truncated, true);
    assert.ok(capped.totalHits > 1);
    await assert.rejects(() => ctrl.handleAction("search_agy_transcript", { conversationId: cid, query: "   " }), /query is required/);

    // 3. read_agy_transcript: default output unchanged; from_step/to_step paging never splits a step; roles filter.
    const def = await ctrl.handleAction("read_agy_transcript", { conversationId: cid });
    assert.deepEqual(Object.keys(def).sort(), ["conversationId", "found", "title", "totalTurns", "transcriptPath", "turns"]);
    assert.equal(def.totalTurns, 4);
    assert.deepEqual(def.turns.map((t) => t.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(def.turns[2].content, "@[Quote] 先保留原题吧。你选 matches or beats，你写的跟自己都不自信一样");
    assert.equal("metadata" in def.turns[2], false);
    assert.match(def.turns[3].content, /… \[truncated 2000 chars\]$/);
    const roles = ["user", "assistant", "thinking", "tool_call", "tool"];
    const p1 = await ctrl.handleAction("read_agy_transcript", { conversationId: cid, fromStep: 1, toStep: 4, roles, maxTurns: 2 });
    assert.equal(p1.mode, "range");
    assert.deepEqual(p1.turns.map((t) => `${t.stepIndex}:${t.role}`), ["1:thinking", "1:assistant", "1:tool_call"], "a page must hold whole steps");
    assert.equal(p1.hasMore, true);
    assert.equal(p1.nextFromStep, 2);
    const p2 = await ctrl.handleAction("read_agy_transcript", { conversationId: cid, fromStep: p1.nextFromStep, toStep: 4, roles, maxTurns: 10 });
    assert.deepEqual(p2.turns.map((t) => `${t.stepIndex}:${t.role}`), ["2:user", "3:tool_call", "4:tool"]);
    assert.match(p2.turns[0].metadata, /保留原题（Outperforms）？/);
    assert.equal(p2.turns[2].status, "ERROR");
    assert.equal(p2.hasMore, false);
    assert.equal(p2.nextFromStep, null);
    const usersOnly = await ctrl.handleAction("read_agy_transcript", { conversationId: cid, roles: ["user"], tailTurns: 100 });
    assert.equal(usersOnly.mode, "tail");
    assert.deepEqual(usersOnly.turns.map((t) => t.stepIndex), [0, 2]);
    await assert.rejects(() => ctrl.handleAction("read_agy_transcript", { conversationId: cid, roles: ["bogus"] }), /Unknown roles/);

    // 4. Same tools through the Claude plugin's MCP server over stdio -> named pipe -> broker.
    const stagedPlugin = path.join(dir, "claude-plugin");
    fs.cpSync(path.join(REPO_ROOT, "claude-plugin"), stagedPlugin, { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "shared"), path.join(stagedPlugin, "shared"), { recursive: true });
    mcpChild = spawn(process.execPath, [path.join(stagedPlugin, "scripts", "claude-mcp.mjs")], { env: testEnv, stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map();
    let outBuf = "";
    mcpChild.stdout.setEncoding("utf8").on("data", (chunk) => {
      outBuf += chunk;
      let idx;
      while ((idx = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      }
    });
    const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`MCP RPC timeout (${method})`)), 10_000);
      pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const viaMcpSearch = await rpc(2, "tools/call", { name: "agy_search_transcript", arguments: { conversation_id: cid, query: "Erasure masks differ", context_chars: 40 } });
    assert.ok(!viaMcpSearch.result.isError, viaMcpSearch.result.content?.[0]?.text);
    assert.equal(JSON.parse(viaMcpSearch.result.content[0].text).hits[0].time, "2026-12-07 22:33:58");
    const viaMcpExport = await rpc(3, "tools/call", { name: "agy_export_skeleton", arguments: { conversation_id: cid } });
    assert.ok(!viaMcpExport.result.isError, viaMcpExport.result.content?.[0]?.text);
    assert.equal(JSON.parse(viaMcpExport.result.content[0].text).skeletonPath, exported.skeletonPath);
    const viaMcpRead = await rpc(4, "tools/call", { name: "agy_read_transcript", arguments: { conversation_id: cid, from_step: 2, to_step: 2, roles: ["user"] } });
    assert.equal(JSON.parse(viaMcpRead.result.content[0].text).turns[0].stepIndex, 2);
  } finally {
    try { mcpChild?.kill(); } catch {}
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completion reports state the served model/effort from the Magpie usage log and the turn number; codex_task_status backfills", async () => {
  // Helpers first: round labels and the chunked backward scan across 4 KB chunk boundaries.
  assert.equal(labelTurnTitle("P1 A–D 事前合同草案复核（第 1 轮，只读）", 1), "P1 A–D 事前合同草案复核（第 1 轮，只读）");
  assert.equal(labelTurnTitle("P1 A–D 事前合同草案复核（第 1 轮，只读）", 2), "P1 A–D 事前合同草案复核（第 2 轮，只读）");
  assert.equal(labelTurnTitle("复核第2轮", 3), "复核第4轮");
  assert.equal(labelTurnTitle("Review round 1", 2), "Review round 2");
  assert.equal(labelTurnTitle("Algo Check", 3), "Algo Check（第 3 轮）");

  const dir = tempDir("baton-served-");
  const tasksFile = path.join(dir, "tasks.json");
  const usagePath = path.join(dir, "usage.jsonl");
  const tid = "01a25586-c8a2-7791-9b4b-33827013b5e6";
  const legacyTid = "01a20000-0000-7000-8000-000000000001";
  const claudeOrigin = "2efccf6d-37dd-4052-a31d-daeff0ed36ab";
  const agyOrigin = "1cf8e616-35f8-463b-90cd-d04e1135412d";
  const bgSid = "b0b0b0b0-1111-4222-8333-444444444444";
  const now = Date.now();
  const min = 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  const usage = (o) => JSON.stringify({ route_id: 1, agent: "codex", provider: "provider", status: 200, ...o });
  const append = (lines) => fs.appendFileSync(usagePath, lines.map(usage).join("\n") + "\n", "utf8");
  // Older padding traffic from other sessions so the scan has to cross several chunks and then stop early.
  append(Array.from({ length: 160 }, (_, i) => ({ t: iso(now - 180 * min + i * 30_000), session: `0000${String(i).padStart(4, "0")}-pad0-4000-8000-000000000000`, req: "provider/gpt-6.2-sol", served: "gpt-6.2-sol", effort: "xhigh", padding: "x".repeat(120) })));
  append([
    { t: iso(now - 55 * min), session: legacyTid, native_session: legacyTid, req: "provider/gpt-6.2-sol", served: "gpt-6.2-sol", effort: "xhigh" },
    { t: iso(now - 19 * min), session: tid, native_session: tid, req: "provider/gpt-6.2-sol", served: "gpt-6.2-sol", effort: "xhigh" },
    { t: iso(now - 18 * min), session: tid, native_session: tid, req: "provider/gpt-6.2-sol", served: "gpt-6.2-sol", effort: "xhigh" },
    { t: iso(now - 17 * min), session: tid, native_session: tid, req: "provider/gpt-6.2-astra", served: "gpt-6.2-astra", effort: "medium", kind: "compact" },
    { t: iso(now - 17 * min), session: "ffffffff-0000-4000-8000-000000000000", req: "provider/gpt-6.2-sol", served: "gpt-6.2-sol", effort: "xhigh" },
  ]);

  const fullParse = fs.readFileSync(usagePath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.session === tid);
  const chunked = scanMagpieUsage([{ id: tid, sinceMs: null }], { usagePath, chunkBytes: 4096 });
  assert.equal(chunked.entries.get(tid).length, fullParse.length, "chunked backward scan must find every line across chunk boundaries");
  const early = scanMagpieUsage([{ id: tid, sinceMs: now - 20 * min }], { usagePath, chunkBytes: 4096, scanSlackMs: 10 * min });
  assert.equal(early.entries.get(tid).length, 3);
  assert.ok(early.scannedBytes < fs.statSync(usagePath).size, "scan stops once chunks predate the window");
  assert.equal(summarizeServedEntries(early.entries.get(tid), { sinceMs: now - 18.5 * min }).requests, 2);

  const deliveries = [];
  const agySent = [];
  let resolveCompletion;
  let bgSpawned = false;
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_MAGPIE_USAGE_PATH: usagePath },
    store: new TaskStore(tasksFile),
    deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts.msgId || "m", sessionId: sid }; },
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "send-message") agySent.push({ cid: subArgs[3], text: subArgs[4] });
      return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
    },
    launchCodexExec: () => ({ pid: 1, threadIdPromise: Promise.resolve(tid), completion: new Promise((res) => { resolveCompletion = res; }) }),
    findCodexRollout: async () => null,
    spawnClaudeBg: async () => { bgSpawned = true; return { code: 0, timedOut: false, stdout: `backgrounded · ${bgSid.slice(0, 8)} · x`, stderr: "" }; },
    inspectClaudeTrust: () => ({ configFound: false, trusted: true }),
    listClaudeSessions: () => (bgSpawned ? [{ pid: 1, sessionId: bgSid, jobId: bgSid.slice(0, 8), cwd: dir, name: "bg", status: "idle", entrypoint: "cli", updatedAt: Date.now() }] : []),
    findClaudeSession: () => null,
    resolveTranscript: () => null,
    log: () => {},
  });

  try {
    // Round 1 of a Codex exec thread: served model/effort from the gateway log, no round tag yet.
    await ctrl.handleAction("codex_new_task", {
      originKind: "claude",
      claudeSessionId: claudeOrigin,
      prompt: "复核合同草案",
      cwd: dir,
      title: "P1 A–D 事前合同草案复核（第 1 轮，只读）",
      model: "provider/gpt-6.2-sol",
      reasoningEffort: "xhigh",
      mode: "exec",
    });
    await ctrl.store.mutate((draft) => { draft.codexTasks[tid].turnStartedAt = now - 20 * min; draft.codexTasks[tid].createdAt = iso(now - 20 * min); });
    resolveCompletion({ ok: true, outcome: "completed", threadId: tid, output: "ROUND1_OK", error: null });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(deliveries.length, 1);
    const r1 = deliveries[0].text;
    assert.match(r1, /^\[Codex 任务回报\] 本轮结束/);
    assert.ok(r1.includes("- 标题: P1 A–D 事前合同草案复核（第 1 轮，只读）"));
    assert.ok(r1.includes("- 请求模型: provider/gpt-6.2-sol (xhigh)"));
    assert.ok(r1.includes("- 实际服务: gpt-6.2-sol / xhigh（本轮 3 次请求中 2 次，来源 Magpie 网关日志）；另有 compact gpt-6.2-astra / medium ×1"), r1);
    assert.ok(!r1.includes("- 注意:"));
    assert.equal(ctrl.store.getCodexTask(tid).observedModel, "gpt-6.2-sol");
    assert.equal(ctrl.store.getCodexTask(tid).observedEffort, "xhigh");

    // Round 2 on the same thread (served by a different model): title advances to 第 2 轮, header says so,
    // round-1 requests stay out of the window, and the mismatch against the request is flagged.
    await ctrl.handleAction("codex_send_message", { originKind: "claude", claudeSessionId: claudeOrigin, codexThreadId: tid, prompt: "看 r2", mode: "exec" });
    assert.match(ctrl.store.getCodexTask(tid).outputPath, /-turn2\.md$/);
    await ctrl.store.mutate((draft) => { draft.codexTasks[tid].turnStartedAt = now - 5 * min; });
    append([{ t: iso(now - 4 * min), session: tid, native_session: tid, req: "provider/gpt-6.2-sol", served: "gpt-6.2-astra", effort: "high" }]);
    resolveCompletion({ ok: true, outcome: "completed", threadId: tid, output: "ROUND2_OK", error: null });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(deliveries.length, 2);
    const r2 = deliveries[1].text;
    assert.match(r2, /^\[Codex 任务回报 · 本线程第 2 轮\] 本轮结束/);
    assert.ok(r2.includes("- 标题: P1 A–D 事前合同草案复核（第 2 轮，只读）"));
    assert.ok(r2.includes("- 实际服务: gpt-6.2-astra / high（本轮 1 次请求全部如此，来源 Magpie 网关日志）"), r2);
    assert.ok(r2.includes("- 注意: 实际服务（gpt-6.2-astra / high）与请求（provider/gpt-6.2-sol / xhigh）不一致"), r2);

    // codex_task_status: latest turn vs whole thread, plus list view with requested vs observed.
    const st = await ctrl.handleAction("codex_task_status", { codexThreadId: tid });
    assert.equal(st.servedModel.latestTurn.turnSeq, 2);
    assert.equal(st.servedModel.latestTurn.primary.served, "gpt-6.2-astra");
    assert.equal(st.servedModel.allTurns.requests, 4);
    assert.equal(st.task.observedEffort, "high");
    const listed = await ctrl.handleAction("codex_task_status", {});
    const row = listed.tasks.find((t) => t.codexThreadId === tid);
    assert.deepEqual([row.turnSeq, row.requestedModel, row.requestedEffort, row.observedModel, row.observedEffort], [2, "provider/gpt-6.2-sol", "xhigh", "gpt-6.2-astra", "high"]);

    // A task recorded before this change (observedModel null, like cdx-c5f3c78a on 12-08) is filled from the log.
    await ctrl.store.mutate((draft) => {
      draft.codexTasks[legacyTid] = {
        taskId: "cdx-legacy01", codexThreadId: legacyTid, title: "旧任务", mode: "exec", requires: [], requestedModel: "provider/gpt-6.2-sol", reasoningEffort: "xhigh",
        observedModel: null, status: "completed", awaitingReply: false, turnSeq: 1, turnStartedAt: now - 60 * min,
        createdAt: iso(now - 60 * min), updatedAt: iso(now - 50 * min), pendingReplies: [], pendingAgyDeliveries: [], pendingCodexDeliveries: [],
      };
    });
    const legacyRow = (await ctrl.handleAction("codex_task_status", {})).tasks.find((t) => t.codexThreadId === legacyTid);
    assert.deepEqual([legacyRow.observedModel, legacyRow.observedEffort], ["gpt-6.2-sol", "xhigh"]);
    const legacySt = await ctrl.handleAction("codex_task_status", { taskId: "cdx-legacy01" });
    assert.equal(legacySt.servedModel.latestTurn.primary.served, "gpt-6.2-sol");
    assert.equal(ctrl.store.getCodexTask(legacyTid).observedModel, "gpt-6.2-sol", "status backfills the ledger");
    assert.equal(ctrl.store.getCodexTask(legacyTid).observedEffort, "xhigh");

    // Claude reverse task report: requested vs served, Claude subagent traffic listed separately.
    const created = await ctrl.handleAction("claude_new_task", { conversationId: agyOrigin, prompt: "复核一下", cwd: dir, title: "Opus 复核", model: "provider/claude-opus-5-5", effort: "max", mode: "background" });
    assert.equal(created.handoffAppendix, undefined, "plain worker dispatch is not a handoff");
    await ctrl.store.mutate((draft) => { draft.claudeTasks[bgSid].turnStartedAt = now - 10 * min; });
    append([
      { t: iso(now - 9 * min), agent: "claude", session: bgSid, native_session: bgSid, req: "provider/claude-opus-5-5", served: "claude-opus-5-5", effort: "max" },
      { t: iso(now - 8 * min), agent: "claude", session: bgSid, native_session: bgSid, req: "provider/claude-opus-5-5", served: "claude-opus-5-5", effort: "max" },
      { t: iso(now - 8 * min), agent: "claude", session: bgSid, native_session: bgSid, req: "claude-haiku-5-5", served: "claude-haiku-5-5", effort: "medium", subagent: "a1b2c3" },
    ]);
    await ctrl.handleAction("claude_stop_event", { session_id: bgSid, hook_event_name: "Stop", last_assistant_message: "OPUS_DONE" });
    const cc = agySent.at(-1).text;
    assert.match(cc, /^\[Claude 任务回报\] 本轮结束/);
    assert.ok(cc.includes("- 请求模型: provider/claude-opus-5-5 (max)"));
    assert.ok(cc.includes("- 实际服务: claude-opus-5-5 / max（本轮 3 次请求中 2 次，来源 Magpie 网关日志）；另有 子代理 claude-haiku-5-5 / medium ×1"), cc);
    assert.equal(ctrl.store.getClaudeTask(bgSid).observedEffort, "max");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff briefs carry the outgoing controller's raw log, a full skeleton and the two-item checklist", async () => {
  assert.deepEqual(detectHandoffIntent({ title: "P1 主控接管（Opus 5.5 max）" }), { handoff: true, reason: "title" });
  assert.deepEqual(detectHandoffIntent({ prompt: "【P1 主控正式交棒：Neon → Opus】请接手" }), { handoff: true, reason: "prompt" });
  assert.equal(detectHandoffIntent({ title: "Worker A", prompt: "跑一下实验" }).handoff, false);
  assert.equal(detectHandoffIntent({ title: "主控交棒", explicit: false }).handoff, false);
  assert.equal(detectHandoffIntent({ title: "主控交棒", isCouncilMember: true }).handoff, false);

  const dir = tempDir("baton-handoff-");
  const tasksFile = path.join(dir, "tasks.json");
  const brainDir = path.join(dir, "brain");
  const workspaceRoot = path.join(dir, "Research");
  const subProj = path.join(workspaceRoot, "Project-Alpha");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  fs.mkdirSync(subProj, { recursive: true });
  const handoffNow = path.join(subProj, "HANDOFF_NOW.md");
  fs.writeFileSync(handoffNow, "# P1 当前交接\n\n## 投稿硬限（常驻本节）\n- 正文 ≤10 页\n\n## 用户定案（原话与日期）\n- 12-05「A，补跑实验」\n", "utf8");
  const encodedRoot = workspaceRoot.replace(/[\\/]+$/, "").replace(/[:\\/]/g, "-");
  const memDir = path.join(claudeProjectsDir, encodedRoot, "memory");
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, "MEMORY.md"), "# index\n", "utf8");
  fs.writeFileSync(path.join(memDir, "lesson.md"), "lesson\n", "utf8");
  fs.utimesSync(path.join(memDir, "MEMORY.md"), new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
  fs.utimesSync(path.join(memDir, "lesson.md"), new Date("2026-12-07T10:00:00Z"), new Date("2026-12-07T10:00:00Z"));

  const agyCid = "1cf8e616-35f8-463b-90cd-d04e1135412d";
  writeAgyFixtureTranscript(brainDir, agyCid);
  const opusSid = "aaaa1111-2222-4333-8444-555555555555";
  const opusTp = path.join(claudeProjectsDir, encodedRoot, `${opusSid}.jsonl`);
  fs.writeFileSync(opusTp, [
    JSON.stringify({ type: "user", timestamp: "2026-12-08T11:34:05Z", message: { content: "【P1 主控正式交棒：Neon → Opus】请接手" } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-08T11:35:00Z", message: { id: "msg1", content: [{ type: "thinking", thinking: "OPUS_THINKING" }] } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-08T11:35:01Z", message: { id: "msg1", content: [{ type: "text", text: "先读 HANDOFF_NOW。" }] } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-08T11:35:02Z", message: { id: "msg1", content: [{ type: "tool_use", name: "Read", input: { file_path: "x" } }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-12-08T11:35:03Z", message: { content: [{ type: "tool_result", content: "HUGE_TOOL_RESULT" }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-12-08T11:40:00Z", message: { content: "图表字号必须 ≥8 pt" } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-08T11:41:00Z", message: { id: "msg2", content: [{ type: "text", text: "收到，已核对字号。" }] } }),
    JSON.stringify({ type: "user", isSidechain: true, timestamp: "2026-12-08T11:42:00Z", message: { content: "SUBAGENT_PROMPT" } }),
  ].join("\n") + "\n", "utf8");

  const spawned = [];
  const agyPrompts = [];
  const bgSid = "cccc1111-2222-4333-8444-555555555555";
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_BRAIN_DIR: brainDir, AGENT_BATON_CLAUDE_PROJECTS_DIR: claudeProjectsDir, AGENT_BATON_MAGPIE_USAGE_PATH: path.join(dir, "no-usage.jsonl") },
    store: new TaskStore(tasksFile),
    spawnClaudeBg: async (opts) => { spawned.push(opts); return { code: 0, timedOut: false, stdout: `backgrounded · ${bgSid.slice(0, 8)} · x`, stderr: "" }; },
    inspectClaudeTrust: () => ({ configFound: false, trusted: true }),
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "new-conversation") {
        agyPrompts.push(subArgs.at(-1));
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: "dddd1111-2222-4333-8444-555555555555" } } }), stderr: "" };
      }
      return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
    },
    listProjects: () => [{ id: "p-res", name: "Research", folders: [workspaceRoot] }],
    listClaudeSessions: () => (spawned.length > 0 ? [{ pid: 1, sessionId: bgSid, jobId: bgSid.slice(0, 8), cwd: workspaceRoot, name: "bg", status: "idle", entrypoint: "cli", updatedAt: Date.now() }] : []),
    findClaudeSession: () => null,
    deliverToClaude: async (sid, text, opts) => ({ delivered: true, msgId: opts.msgId || "m", sessionId: sid }),
    log: () => {},
  });

  try {
    // 1. Neon -> Claude via plain claude_new_task with a handoff title (what happened on 12-08).
    const created = await ctrl.handleAction("claude_new_task", {
      conversationId: agyCid,
      prompt: `【P1 主控正式交棒】先读 ${handoffNow}（存在），再继续 A/B/C/D。`,
      cwd: workspaceRoot,
      title: "P1 主控接管（Opus 5.5 max · A/B/C/D 增强实验与终审）",
      model: "provider/claude-opus-5-5",
      effort: "max",
      mode: "background",
    });
    const brief = spawned.at(-1).prompt;
    const skeletonPath = path.join(dir, "transcripts", `agy-${agyCid}.skeleton.md`);
    assert.ok(brief.includes("### 交棒附录（Agent Baton 自动附加）"));
    assert.ok(brief.includes(`- 上一任主控：Antigravity 会话 \`${agyCid}\``));
    assert.ok(brief.includes(path.join(brainDir, agyCid, ".system_generated", "logs", "transcript_full.jsonl")));
    assert.ok(brief.includes(skeletonPath) && fs.existsSync(skeletonPath));
    assert.ok(brief.includes("agy_search_transcript"));
    assert.ok(brief.includes("#### 交棒清单"));
    assert.ok(brief.includes(`1. 本阶段教训是否已写入共享记忆目录 \`${memDir}${path.sep}\`？`), brief);
    assert.ok(brief.includes("本阶段（12-06 21:10 起）该目录有 1 个文件更新：lesson.md（12-07 18:00）"), brief);
    assert.ok(brief.includes("2. 投稿硬限与用户定案是否在项目 `HANDOFF_NOW.md` 的固定段里？"));
    assert.ok(brief.includes(`\`${handoffNow}\``) && brief.includes("已有「投稿硬限」（第 3 行）与「用户定案」（第 6 行）两段"), brief);
    assert.equal(created.handoffAppendix.skeletonPath, skeletonPath);
    assert.equal(created.handoffAppendix.checklist.handoffNowPath, handoffNow);
    assert.deepEqual(created.handoffAppendix.checklist.memoryUpdatedSinceStage, ["lesson.md"]);

    // 2. Ordinary worker dispatches, explicit handoff:false and council members get no appendix.
    await ctrl.handleAction("claude_new_task", { conversationId: agyCid, prompt: "跑一下实验 X", cwd: workspaceRoot, title: "Worker A", mode: "background" });
    assert.ok(!spawned.at(-1).prompt.includes("交棒附录"));
    await ctrl.handleAction("claude_new_task", { conversationId: agyCid, prompt: "x", cwd: workspaceRoot, title: "主控相关的小核查", handoff: false, mode: "background" });
    assert.ok(!spawned.at(-1).prompt.includes("交棒附录"));
    await ctrl.handleAction("claude_new_task", { conversationId: agyCid, prompt: "blind review", cwd: workspaceRoot, title: "主控交棒评审", mode: "background", _councilId: "council-1", _councilMemberName: "opus" });
    assert.ok(!spawned.at(-1).prompt.includes("交棒附录"));

    // 3. handoff_to_claude always attaches it.
    await ctrl.handleAction("handoff_to_claude", { conversationId: agyCid, cwd: workspaceRoot, handoffFile: handoffNow, summary: "接手", mode: "background", rebindActiveTasks: false });
    assert.ok(spawned.at(-1).prompt.includes("### 交棒附录（Agent Baton 自动附加）"));

    // 4. Claude -> Neon (agy_handoff): the brief points at the Claude raw log and a Claude skeleton.
    const handed = await ctrl.handleAction("handoff_to_agy", { claudeSessionId: opusSid, cwd: workspaceRoot, summary: "Opus 额度用完", handoffFile: handoffNow, includeRecentTurns: 0 });
    const agyBrief = agyPrompts.at(-1);
    const claudeSkeleton = path.join(dir, "transcripts", `claude-${opusSid}.skeleton.md`);
    assert.ok(agyBrief.includes(`- 上一任主控：Claude 会话 \`${opusSid}\``));
    assert.ok(agyBrief.includes(opusTp));
    assert.ok(agyBrief.includes(claudeSkeleton));
    assert.equal(handed.handoffAppendix.skeletonPath, claudeSkeleton);
    const cmd = fs.readFileSync(claudeSkeleton, "utf8");
    assert.ok(cmd.includes("## 非用户原话（P1 主控正式交棒：Neon → Opus） · 第 1 行 · 2026-12-08 19:34:05"), cmd);
    assert.ok(cmd.includes("## 用户 · 第 6 行 · 2026-12-08 19:40:00\n\n图表字号必须 ≥8 pt"));
    assert.ok(cmd.includes("**主控 L3 · 19:35:01**\n\n先读 HANDOFF_NOW。"));
    for (const absent of ["OPUS_THINKING", "HUGE_TOOL_RESULT", "SUBAGENT_PROMPT"]) assert.ok(!cmd.includes(absent), absent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launch hygiene: session env scrubbing, Broker launcher choice, WMI launch script and long-text briefs", () => {
  const dirty = {
    PATH: "C:\\Windows",
    USERPROFILE: "C:\\Users\\u",
    CODEX_HOME: "C:\\Users\\u\\.codex",
    AGENT_BATON_STATE_DIR: "D:\\state",
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: "6bcc70f8-168e-4f32-9127-10ad0e8e5441",
    CLAUDE_CODE_CHILD_NOTES_DIR: "C:\\tmp\\6bcc70f8\\started",
    CLAUDE_CODE_MESSAGING_TOKEN: "tok",
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    CLAUDE_EFFORT: "max",
    CLAUDE_AGENT_SDK_VERSION: "0.3.335",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "magpie-x",
    ANTIGRAVITY_SIDECAR_UI_TOKEN: "ui-secret",
    ANTIGRAVITY_CSRF_TOKEN: "csrf",
    ELECTRON_RUN_AS_NODE: "1",
    CODEX_SANDBOX_NETWORK_DISABLED: "1",
  };
  const clean = sanitizeChildEnv(dirty, { AGENT_BATON_PIPE: "\\\\.\\pipe\\LOCAL\\x" });
  assert.deepEqual(
    Object.keys(clean).sort(),
    ["AGENT_BATON_PIPE", "AGENT_BATON_STATE_DIR", "CODEX_HOME", "PATH", "USERPROFILE"].sort(),
  );
  const flagged = listSessionScopedEnvKeys(dirty);
  assert.ok(flagged.includes("CLAUDECODE") && flagged.includes("CLAUDE_CODE_SESSION_ID") && flagged.includes("ANTIGRAVITY_SIDECAR_UI_TOKEN"));
  assert.ok(!flagged.includes("PATH") && !flagged.includes("AGENT_BATON_STATE_DIR"));

  assert.equal(chooseBrokerLauncher({}, "win32"), "wmi");
  assert.equal(chooseBrokerLauncher({ AGENT_BATON_STATE_DIR: "x" }, "win32"), "direct");
  assert.equal(chooseBrokerLauncher({ AGENT_BATON_BROKER_LAUNCH: "direct" }, "win32"), "direct");
  assert.equal(chooseBrokerLauncher({}, "linux"), "direct");

  // A Broker some client started directly (default pipe in env, or inherited session variables) hands over to a
  // clean WMI-started copy once; the copy (--relaunched), test pipes and explicit opt-outs never relaunch.
  assert.equal(shouldRelaunchBrokerCleanly({ AGENT_BATON_PIPE: DEFAULT_WINDOWS_BRIDGE_PIPE }, ["node", "broker.mjs"], "win32"), true);
  assert.equal(shouldRelaunchBrokerCleanly({ ANTIGRAVITY_SIDECAR_UI_TOKEN: "x" }, ["node", "broker.mjs"], "win32"), true);
  assert.equal(shouldRelaunchBrokerCleanly({}, ["node", "broker.mjs"], "win32"), false);
  assert.equal(shouldRelaunchBrokerCleanly({ CLAUDECODE: "1" }, ["node", "broker.mjs", "--relaunched"], "win32"), false);
  assert.equal(shouldRelaunchBrokerCleanly({ AGENT_BATON_PIPE: "\\\\.\\pipe\\LOCAL\\agent-baton-test-1" }, ["node", "broker.mjs"], "win32"), false);
  assert.equal(shouldRelaunchBrokerCleanly({ CLAUDECODE: "1", AGENT_BATON_BROKER_LAUNCH: "direct" }, ["node", "broker.mjs"], "win32"), false);
  assert.equal(shouldRelaunchBrokerCleanly({ CLAUDECODE: "1" }, ["node", "broker.mjs"], "linux"), false);
  assert.equal(DEFAULT_WINDOWS_BRIDGE_PIPE, "\\\\.\\pipe\\LOCAL\\agent-baton-v1");

  const cmd = buildWindowsCommandLine("C:\\Program Files\\nodejs\\node.exe", ["E:\\a b\\broker.mjs"]);
  assert.equal(cmd, "\"C:\\Program Files\\nodejs\\node.exe\" \"E:\\a b\\broker.mjs\"");
  const ps = buildWmiLaunchScript({ commandLine: cmd, cwd: "C:\\Users\\o'neil" });
  assert.match(ps, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.match(ps, /CurrentDirectory = 'C:\\Users\\o''neil'/);
  assert.match(ps, /ShowWindow = \[uint16\]0/);

  const dir = tempDir("v32-brief-");
  try {
    const short = materializeLongText("short brief", { stateDir: dir });
    assert.equal(short.inline, true);
    assert.equal(short.text, "short brief");
    const big = "长".repeat(30_000);
    const m = materializeLongText(big, { stateDir: dir, kind: "claude-bg" });
    assert.equal(m.inline, false);
    assert.equal(fs.readFileSync(m.filePath, "utf8"), big);
    assert.ok(m.text.length < 2000);
    assert.ok(m.text.includes(m.filePath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity turns the user drives directly never wake the Claude origin; failures still notify with per-step keys", async () => {
  const dir = tempDir("v32-agy-gating-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const cid = "31313131-3131-4131-8131-313131313131";
  const cidHandoff = "32323232-3232-4232-8232-323232323232";
  const tab = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
  const deliveries = [];
  const sentinels = [];
  let created = 0;
  let nextStep = 1;
  fs.writeFileSync(tp, "", "utf8");
  const appendStep = (content) => fs.appendFileSync(tp, JSON.stringify({ step_index: nextStep++, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content }) + "\n", "utf8");
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") {
        created += 1;
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: created === 1 ? cid : cidHandoff } } }), stderr: "" };
      }
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    deliverToClaude: async (sessionId, text, opts) => {
      deliveries.push({ sessionId, text });
      return { delivered: true, msgId: opts.msgId, sessionId };
    },
    listClaudeSessions: () => [],
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async (o) => { sentinels.push(o); return {}; },
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const stop = (extra = {}) => ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true, ...extra });
  try {
    await ctrl.handleAction("new_task", { prompt: "review it", cwd: "E:\\Research", claudeSessionId: tab });
    appendStep("第一轮结论已给出。复核结果会自动回到本会话，收到后再出终稿。");
    const r1 = await stop();
    assert.equal(r1.delivered, true);
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /^\[Antigravity 任务回报\] 本轮结束/);
    assert.match(deliveries[0].text, /- 提示: 对方本轮结束时说明仍在等待/);
    const bridgeTurnKey = sentinels.find((x) => x.event === "long_complete")?.idempotencyKey;
    assert.match(bridgeTurnKey, /^bridge-agy-31313131-1-1$/);

    // The user keeps chatting in the Antigravity conversation: nothing goes back to Claude.
    appendStep("用户自己追问后的回答");
    const r2 = await stop();
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, "user_driven_turn");
    assert.equal(deliveries.length, 1);
    const afterUserTurn = ctrl.store.getTask(cid);
    assert.equal(afterUserTurn.status, "completed");
    assert.ok(afterUserTurn.lastUserDrivenTurnAt);

    // A user-driven turn that fails (e.g. account disabled) still reaches the user, once per step.
    const s0 = sentinels.length;
    appendStep("partial");
    const r3 = await stop({ terminationReason: "ERROR", error: "PERMISSION_DENIED (code 403): service disabled" });
    assert.equal(r3.reason, "user_driven_turn");
    assert.equal(deliveries.length, 1);
    const errSentinel = sentinels.slice(s0).find((x) => x.event === "error");
    assert.ok(errSentinel, "error notification fired");
    assert.match(errSentinel.idempotencyKey, /^bridge-agy-31313131-e3$/);
    assert.match(errSentinel.body, /PERMISSION_DENIED/);

    const s1 = sentinels.length;
    appendStep("ordinary answer");
    await stop();
    assert.equal(sentinels.length, s1, "completed user-driven turns stay silent");

    // A turn the bridge starts again reports back as round 2.
    await ctrl.handleAction("send_message", { conversationId: cid, prompt: "继续", claudeSessionId: tab });
    appendStep("follow-up done");
    const r5 = await stop();
    assert.equal(r5.delivered, true);
    assert.equal(deliveries.length, 2);
    assert.match(deliveries[1].text, /^\[Antigravity 任务回报 · 本会话第 2 轮\] 本轮结束/);
    assert.doesNotMatch(deliveries[1].text, /- 提示:/);

    // Handoff conversations (autoNotify=false) notify on errors only.
    await ctrl.handleAction("new_task", { prompt: "接棒主控", title: "P1 主控接管（Neon）", cwd: "E:\\Research", claudeSessionId: tab, autoNotify: false, handoff: false });
    const s2 = sentinels.length;
    appendStep("neon main controller turn");
    const h1 = await ctrl.handleAction("stop_event", { conversationId: cidHandoff, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(h1.reason, "handoff_auto_notify_disabled");
    assert.equal(sentinels.length, s2);
    appendStep("neon crashed");
    await ctrl.handleAction("stop_event", { conversationId: cidHandoff, transcriptPath: tp, terminationReason: "ERROR", error: "quota", fullyIdle: true });
    assert.equal(sentinels.slice(s2).filter((x) => x.event === "error").length, 1);
    assert.equal(deliveries.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("replies follow a Claude tab whose CLI session id changed and wait for hibernated tabs", async () => {
  const dir = tempDir("v32-follow-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const OLD = "0a0a0a0a-0000-4000-8000-000000000001";
  const NEW = "0b0b0b0b-0000-4000-8000-000000000002";
  const HOST = "local_0c0c0c0c-0000-4000-8000-000000000003";
  const OLD2 = "1a1a1a1a-0000-4000-8000-000000000001";
  const NEW2 = "1b1b1b1b-0000-4000-8000-000000000002";
  const HOST2 = "local_1c1c1c1c-0000-4000-8000-000000000003";
  const OLD3 = "0d0d0d0d-0000-4000-8000-000000000001";
  const NEW3 = "0e0e0e0e-0000-4000-8000-000000000002";
  const HOST3 = "local_0f0f0f0f-0000-4000-8000-000000000003";
  const cid = "41414141-4141-4141-8141-414141414141";
  const cid2 = "42424242-4242-4242-8242-424242424242";
  const agyOrigin = "43434343-4343-4343-8343-434343434343";
  const codexTid = "44444444-4444-4444-8444-444444444444";
  const desk = (sessionId, hostSessionId, extra = {}) => ({ pid: 4242, sessionId, hostSessionId, cwd: "E:\\Research", name: extra.name || "tab", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-${sessionId.slice(0, 4)}`, updatedAt: Date.now(), ...extra });
  let live = [];
  const records = {};
  const deliveries = [];
  const agySent = [];
  let newConv = 0;
  let resolveCodex;
  fs.writeFileSync(tp, "", "utf8");
  let step = 1;
  const appendStep = (content) => fs.appendFileSync(tp, JSON.stringify({ step_index: step++, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content }) + "\n", "utf8");
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") {
        newConv += 1;
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: newConv === 1 ? cid : cid2 } } }), stderr: "" };
      }
      if (args[0] === "send-message") agySent.push({ cid: args[3], text: args[4] });
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    deliverToClaude: async (sid, text, opts) => {
      const ok = live.some((x) => x.sessionId === sid);
      deliveries.push({ sid, text, ok });
      return ok ? { delivered: true, msgId: opts.msgId, sessionId: sid } : { delivered: false, reason: "offline", sessionId: sid };
    },
    listClaudeSessions: () => live,
    findDesktopSuccessor: (id) => Object.values(records).find((r) => r.cliSessionId === id || r.priorCliSessionIds.includes(id)) || null,
    findDesktopRecord: (host) => records[host] || null,
    spawnClaudeBg: async () => ({ code: 0, stdout: "backgrounded · 0d0d0d0d", stderr: "", timedOut: false }),
    inspectClaudeTrust: () => ({ configFound: true, trusted: true, cwd: "E:\\Research" }),
    launchCodexExec: () => ({ pid: process.pid, threadIdPromise: Promise.resolve(codexTid), completion: new Promise((res) => { resolveCodex = res; }) }),
    findCodexRollout: async () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async () => ({}),
    lookupServedUsage: () => ({ available: false, entries: new Map() }),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  try {
    // 1. A background-born tab (no host id yet) dispatches; it is imported into the sidebar and continues as NEW.
    live = [{ pid: 1, sessionId: OLD, hostSessionId: null, cwd: "E:\\Research", name: "bg", status: "idle", entrypoint: "cli", messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-old", updatedAt: Date.now() }];
    await ctrl.handleAction("new_task", { prompt: "work", cwd: "E:\\Research", claudeSessionId: OLD });
    live = [desk(NEW, HOST)];
    records[HOST] = { hostSessionId: HOST, cliSessionId: NEW, priorCliSessionIds: [OLD], title: "Main", cwd: "E:\\Research", isArchived: false };
    appendStep("ANTIGRAVITY_DONE");
    const r1 = await ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(r1.delivered, true);
    assert.equal(deliveries.at(-1).sid, NEW);
    const moved = ctrl.store.getTask(cid);
    assert.equal(moved.originClaude.sessionId, NEW);
    assert.equal(moved.originClaude.hostSessionId, HOST);
    assert.equal(moved.replyTarget.sessionId, NEW);
    assert.equal(moved.pendingReplies.length, 0);

    // 2. NEW dispatches a Codex task, then hibernates: the reply waits, and the maintenance tick delivers on wake.
    await ctrl.handleAction("codex_new_task", { claudeSessionId: NEW, prompt: "codex job", cwd: dir, mode: "exec" });
    live = [];
    resolveCodex({ ok: true, outcome: "completed", output: "CODEX_DONE", threadId: codexTid, error: null });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ctrl.store.getCodexTask(codexTid).pendingReplies.length, 1);
    assert.equal(ctrl.store.getCodexTask(codexTid).pendingReplies[0].targetHostSessionId, HOST);
    const quiet = await ctrl.runMaintenanceTick();
    assert.equal(quiet.redelivered, 0);
    live = [desk(NEW, HOST)];
    const woke = await ctrl.runMaintenanceTick();
    assert.equal(woke.redelivered, 1);
    assert.equal(ctrl.store.getCodexTask(codexTid).pendingReplies.length, 0);
    assert.match(deliveries.at(-1).text, /CODEX_DONE/);

    // 3. A tab whose record shows up only later: its prompt hook (peek_pending + host id) adopts replies sent to OLD2.
    live = [desk(OLD2, HOST2)];
    await ctrl.handleAction("new_task", { prompt: "second", cwd: "E:\\Research", claudeSessionId: OLD2 });
    live = [];
    appendStep("SECOND_DONE");
    const r3 = await ctrl.handleAction("stop_event", { conversationId: cid2, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(r3.queued, true);
    records[HOST2] = { hostSessionId: HOST2, cliSessionId: NEW2, priorCliSessionIds: [OLD2], title: "Second", cwd: "E:\\Research", isArchived: false };
    const peek = await ctrl.handleAction("peek_pending", { sessionId: NEW2, hostSessionId: HOST2 });
    assert.equal(peek.replies.length, 1);
    assert.match(peek.replies[0].text, /SECOND_DONE/);
    const ack = await ctrl.handleAction("ack_pending", { sessionId: NEW2, replyIds: peek.replies.map((r) => r.replyId) });
    assert.equal(ack.acked, 1);

    // 4. A bridge-started background Claude worker is imported (OLD3 -> NEW3): its Stop is adopted and reported.
    live = [{ pid: 7, sessionId: OLD3, jobId: "0d0d0d0d", hostSessionId: null, cwd: "E:\\Research", name: "bg worker", status: "busy", entrypoint: "cli", messagingSocketPath: null, updatedAt: Date.now() }];
    const bg = await ctrl.handleAction("claude_new_task", { conversationId: agyOrigin, prompt: "bg work", cwd: "E:\\Research" });
    assert.equal(bg.mode, "background");
    assert.equal(bg.relaySelection, "no_relay_tab");
    assert.match(bg.visibility, /导入/);
    assert.equal(bg.claudeSessionId, OLD3);
    records[HOST3] = { hostSessionId: HOST3, cliSessionId: NEW3, priorCliSessionIds: [OLD3], title: "bg worker", cwd: "E:\\Research", isArchived: false };
    live = [desk(NEW3, HOST3)];
    const stop3 = await ctrl.handleAction("claude_stop_event", { session_id: NEW3, host_session_id: HOST3, hook_event_name: "Stop", last_assistant_message: "WORKER_DONE" });
    assert.equal(stop3.delivered, true);
    assert.ok(ctrl.store.getClaudeTask(NEW3));
    assert.equal(ctrl.store.getClaudeTask(OLD3), null);
    assert.deepEqual(ctrl.store.getClaudeTask(NEW3).previousClaudeSessionIds, [OLD3]);
    assert.match(agySent.at(-1).text, /^\[Claude 任务回报\] 本轮结束/);
    assert.match(agySent.at(-1).text, /WORKER_DONE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("maintenance: undeliverable after 48h, claim into this tab, relay expiry with late bind, relay tab policy and brief files", async () => {
  const dir = tempDir("v32-maint-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const DEAD = "5a5a5a5a-0000-4000-8000-000000000001";
  const ME = "5b5b5b5b-0000-4000-8000-000000000002";
  const RELAY = "5c5c5c5c-0000-4000-8000-000000000003";
  const CTRL_TAB = "5d5d5d5d-0000-4000-8000-000000000004";
  const SCRATCH = "5e5e5e5e-0000-4000-8000-000000000005";
  const BUSY = "5f5f5f5f-0000-4000-8000-000000000006";
  const CHILD = "60606060-0000-4000-8000-000000000007";
  const cid = "51515151-5151-4151-8151-515151515151";
  const agyOrigin = "52525252-5252-4252-8252-525252525252";
  const desk = (sessionId, extra = {}) => ({ pid: 4343, sessionId, hostSessionId: `local_${sessionId}`, cwd: "E:\\Research", name: "tab", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-${sessionId.slice(0, 4)}`, updatedAt: Date.now(), ...extra });
  let clock = Date.now();
  let live = [];
  const deliveries = [];
  const agySent = [];
  const sentinels = [];
  const bgPrompts = [];
  fs.writeFileSync(tp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "ORPHAN_REPLY" }) + "\n", "utf8");
  const ctrl = createBridgeController({
    env: { ...sanitizeChildEnv(process.env), AGENT_BATON_STATE_DIR: dir, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "leaked" },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: cid } } }), stderr: "" };
      if (args[0] === "send-message") agySent.push({ cid: args[args.length - 2], text: args[args.length - 1] });
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    deliverToClaude: async (sid, text, opts) => {
      const ok = live.some((x) => x.sessionId === sid);
      deliveries.push({ sid, text, ok });
      return ok ? { delivered: true, msgId: opts.msgId, sessionId: sid } : { delivered: false, reason: "offline", sessionId: sid };
    },
    listClaudeSessions: () => live,
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    spawnClaudeBg: async (opts) => { bgPrompts.push(opts.prompt); return { code: 0, stdout: "backgrounded · 60606060", stderr: "", timedOut: false }; },
    inspectClaudeTrust: () => ({ configFound: true, trusted: true, cwd: "E:\\Research" }),
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async (o) => { sentinels.push(o); return {}; },
    lookupServedUsage: () => ({ available: false, entries: new Map() }),
    maintenanceIntervalMs: 0,
    nowFn: () => clock,
    log: () => {},
  });
  try {
    // 1. A reply to a tab that never comes back: flagged after 48h, then claimed into this tab.
    live = [desk(DEAD)];
    await ctrl.handleAction("new_task", { prompt: "orphan", cwd: "E:\\Research", claudeSessionId: DEAD });
    live = [];
    const orphan = await ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(orphan.queued, true);
    clock += 49 * 3600_000;
    const tick1 = await ctrl.runMaintenanceTick();
    assert.equal(tick1.markedUndeliverable, 1);
    assert.ok(sentinels.some((x) => /^bridge-undeliv-/.test(x.idempotencyKey)));
    const overview = await ctrl.handleAction("pending_overview", {});
    assert.equal(overview.claude.length, 1);
    assert.equal(overview.claude[0].targetLive, false);
    assert.ok(overview.claude[0].undeliverableAt);
    const ping1 = await ctrl.handleAction("ping", {});
    assert.equal(ping1.build, BRIDGE_BUILD);
    assert.equal(ping1.health.stuckClaudeReplies.count, 1);
    assert.deepEqual(ping1.health.brokerEnvSessionKeys, ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID"]);
    const claim = await ctrl.handleAction("claim_pending", { sessionId: ME });
    assert.equal(claim.count, 1);
    assert.equal(claim.ackRequired, true);
    assert.match(claim.claimed[0].text, /ORPHAN_REPLY/);
    // Claimed replies are re-addressed to this tab and stay queued until acked (a lost response loses nothing).
    const afterClaim = await ctrl.handleAction("pending_overview", {});
    assert.equal(afterClaim.claude.length, 1);
    assert.equal(afterClaim.claude[0].targetSessionId, ME);
    assert.equal(afterClaim.claude[0].targetHostSessionId, null);
    assert.equal((await ctrl.handleAction("ack_pending", { sessionId: ME, replyIds: [claim.claimed[0].replyId] })).acked, 1);
    assert.equal((await ctrl.handleAction("pending_overview", {})).claude.length, 0);

    // 2. 'auto' never relays into an arbitrary tab; a dedicated relay tab is used while it is live.
    live = [desk(RELAY, { name: "Relay" }), desk(CTRL_TAB, { name: "P1 主控接管（Opus）" }), desk(SCRATCH, { name: "Scratch" }), desk(BUSY, { name: "Busy", status: "busy" })];
    const noRelay = await ctrl.handleAction("claude_new_task", { conversationId: agyOrigin, prompt: "bg please", cwd: "E:\\Research" });
    assert.equal(noRelay.mode, "background");
    assert.equal(noRelay.relaySelection, "no_relay_tab");
    const newTab = { conversationId: agyOrigin, prompt: "relay please", cwd: dir, mode: "desktop_relay" };
    await assert.rejects(ctrl.handleAction("claude_new_task", newTab), /dedicated/i);
    const explicitRelay = await ctrl.handleAction("claude_new_task", { ...newTab, relaySessionId: RELAY });
    assert.equal(explicitRelay.relaySelection, "explicit_relay_session");
    assert.equal(explicitRelay.relaySessionId, RELAY);
    await ctrl.handleAction("relay_config", { action: "set", sessionId: RELAY });
    const viaRelay = await ctrl.handleAction("claude_new_task", { conversationId: agyOrigin, prompt: "visible please", cwd: "E:\\Research" });
    assert.equal(viaRelay.mode, "desktop_relay");
    assert.equal(viaRelay.relaySessionId, RELAY);
    assert.equal(viaRelay.relaySelection, "dedicated_relay_tab");
    assert.equal((await ctrl.handleAction("ping", {})).health.relayTab.live, true);

    // 3. Nobody binds within 10 minutes: the origin is told; a late bind is still accepted.
    clock += 11 * 60_000;
    const tick2 = await ctrl.runMaintenanceTick();
    assert.equal(tick2.relaysExpired, 2);
    assert.equal(tick2.relayNoticesSent, 2);
    assert.equal((await ctrl.handleAction("claude_task_status", { relayId: viaRelay.relayId })).phase, "expired");
    assert.ok(agySent.some((m) => m.cid === agyOrigin && /中转超时/.test(m.text)));
    const expiryNotices = agySent.filter(m => m.text.includes("中转超时"));
    const expiryAlerts = sentinels.filter(m => m.idempotencyKey?.startsWith("bridge-relay-"));
    assert.equal(expiryAlerts.length, 2);
    for (const text of [...expiryNotices.map(m => m.text), ...expiryAlerts.map(m => m.body)]) {
      assert.doesNotMatch(text, /background/);
      assert.match(text, /核实|核对/);
    }
    assert.ok(expiryNotices.every(m => m.text.includes("claude_task_status") && m.text.includes("relay_id")));
    assert.equal(bgPrompts.length, 1, "a timed-out relay never starts a second task");
    const late = await ctrl.handleAction("bind_reverse_task", { relayId: viaRelay.relayId, claudeSessionId: CHILD });
    assert.equal(late.bound, true);
    assert.equal(late.lateBind, true);
    assert.equal((await ctrl.handleAction("claude_task_status", { relayId: viaRelay.relayId })).phase, "created");
    assert.equal((await ctrl.runMaintenanceTick()).relayNoticesSent, 0);

    // 4. Over-long briefs go to a file and the command line carries a short pointer.
    await ctrl.handleAction("relay_config", { action: "clear" });
    const longBrief = `开头标记\n${"很长的任务书内容".repeat(4000)}\n结尾标记`;
    const big = await ctrl.handleAction("claude_new_task", { conversationId: agyOrigin, prompt: longBrief, cwd: "E:\\Research", mode: "background" });
    assert.ok(big.briefPath && fs.existsSync(big.briefPath));
    assert.ok(fs.readFileSync(big.briefPath, "utf8").includes("结尾标记"));
    assert.ok(bgPrompts.at(-1).length < 2000);
    assert.ok(bgPrompts.at(-1).includes(big.briefPath));
    const sendBig = `追问开头\n${"x".repeat(30_000)}\n追问结尾`;
    await ctrl.handleAction("send_message", { conversationId: cid, prompt: sendBig, claudeSessionId: ME });
    const sent = agySent.at(-1).text;
    assert.ok(sent.length < 2000 && /已完整写入文件/.test(sent));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex exec takes the brief on stdin and mirrors its event stream to files; a restarted Broker finalizes the turn", async () => {
  const dir = tempDir("v32-codex-exec-");
  try {
    const fake = path.join(dir, "fake-codex.cjs");
    fs.writeFileSync(fake, [
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (d) => { input += d; });",
      "process.stdin.on('end', () => {",
      "  const out = args[args.indexOf('-o') + 1];",
      "  const tier = args.find((a) => a.startsWith('service_tier=')) || 'none';",
      "  const msg = `FAKE_OK len=${input.length} last=${args[args.length - 1]} leak=${process.env.CLAUDECODE || 'none'} ${tier}`;",
      "  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '77777777-7777-4777-8777-777777777777' }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: msg } }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');",
      "  fs.writeFileSync(out, msg);",
      "});",
    ].join("\n"), "utf8");
    const outputPath = path.join(dir, "runs", "cdx-test-turn1.md");
    const run = launchPersistentCodexExec({
      prompt: "长".repeat(40_000),
      cwd: dir,
      outputPath,
      env: { ...process.env, CLAUDECODE: "1" },
      codexExe: process.execPath,
      codexExePrefixArgs: [fake],
      pollMs: 50,
    });
    assert.equal(await run.threadIdPromise, "77777777-7777-4777-8777-777777777777");
    const res = await run.completion;
    assert.equal(res.ok, true);
    assert.equal(res.output, "FAKE_OK len=40000 last=- leak=none service_tier=default");
    assert.ok(fs.readFileSync(run.eventsPath, "utf8").includes("turn.completed"));

    // A task launched by an earlier Broker instance whose process already exited is finalized from its files.
    const deadPid = await new Promise((resolve) => {
      const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      p.once("exit", () => resolve(p.pid));
    });
    const out2 = path.join(dir, "runs", "cdx-old-turn1.md");
    const events2 = path.join(dir, "runs", "cdx-old-turn1.events.jsonl");
    fs.writeFileSync(events2, [
      JSON.stringify({ type: "thread.started", thread_id: "88888888-8888-4888-8888-888888888888" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "RECONCILED_OK" } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n") + "\n", "utf8");
    const ME = "5b5b5b5b-0000-4000-8000-0000000000aa";
    const store = new TaskStore(path.join(dir, "tasks.json"));
    await store.mutate((draft) => {
      draft.codexTasks["88888888-8888-4888-8888-888888888888"] = {
        taskId: "cdx-old",
        codexThreadId: "88888888-8888-4888-8888-888888888888",
        title: "Old exec",
        cwd: dir,
        mode: "exec",
        requires: [],
        requestedModel: "provider/gpt-6.2-sol",
        reasoningEffort: "xhigh",
        replyTarget: { kind: "claude", sessionId: ME },
        outputPath: out2,
        eventsPath: events2,
        stderrPath: path.join(dir, "runs", "cdx-old-turn1.stderr.log"),
        pid: deadPid,
        status: "running",
        awaitingReply: true,
        turnSeq: 1,
        lastDeliveredTurnSeq: 0,
        seenTurnIds: [],
        turnStartedAt: Date.now() - 60_000,
        pendingReplies: [],
        pendingAgyDeliveries: [],
        pendingCodexDeliveries: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });
    const deliveries = [];
    const ctrl = createBridgeController({
      env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
      store,
      deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts.msgId, sessionId: sid }; },
      listClaudeSessions: () => [{ pid: 1, sessionId: ME, hostSessionId: null, entrypoint: "claude-desktop-3p", messagingSocketPath: "x", status: "idle", updatedAt: Date.now() }],
      findDesktopSuccessor: () => null,
      findDesktopRecord: () => null,
      findCodexRollout: async () => null,
      lookupServedUsage: () => ({ available: false, entries: new Map() }),
      sendSentinel: async () => ({}),
      maintenanceIntervalMs: 0,
      log: () => {},
    });
    const tick = await ctrl.runMaintenanceTick();
    assert.equal(tick.execReconciled, 1);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].sid, ME);
    assert.match(deliveries[0].text, /RECONCILED_OK/);
    assert.equal(ctrl.store.getCodexTask("88888888-8888-4888-8888-888888888888").awaitingReply, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H: no-reply exec resumes record completion and errors without dispatching notices", async (t) => {
  const dir = tempDir("baton-no-reply-exec-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tid = "14141414-1414-4414-8414-141414141414";
  const origin = "15151515-1515-4515-8515-151515151515";
  const rolloutPath = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: "session_meta", payload: { id: tid, cwd: dir, model_provider: "original-provider" } }) + "\n");
  const deliveries = [];
  const launches = [];
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const ctrl = createBridgeController({
    store,
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    launchCodexExec: (opts) => {
      let finish;
      const completion = new Promise((resolve) => { finish = resolve; });
      launches.push({ opts, finish });
      return { threadIdPromise: Promise.resolve(tid), completion, ...codexExecSidecarPaths(opts.outputPath) };
    },
    findCodexRollout: async () => ({ rolloutPath }),
    lookupServedUsage: ([{ sinceMs }]) => ({ available: true, entries: new Map([[tid, [{ ms: sinceMs, served: "fixture-model", effort: "medium", status: 200 }]]]) }),
    deliverToClaude: async (sid, text) => { deliveries.push({ sid, text }); return { delivered: true }; },
    sendSentinel: async (notice) => deliveries.push(notice),
    listClaudeSessions: () => [],
    findDesktopSuccessor: () => null,
    log: () => {},
  });
  const send = (extra = {}) => ctrl.handleAction("codex_send_message", {
    codexThreadId: tid, claudeSessionId: origin, prompt: "Resume test", cwd: dir, mode: "exec", waitForReply: false, ...extra,
  });
  const flushCompletion = async () => {
    // Drain the promise callbacks and the serialized writes they enqueue.
    await new Promise(setImmediate);
    await store.mutate(() => {});
  };
  await send();
  launches.at(-1).finish({ outcome: "completed", output: "finished" });
  await flushCompletion();
  assert.equal(store.getCodexTask(tid).status, "completed");
  assert.equal(store.getCodexTask(tid).lastReplySummary, "finished");
  assert.equal(store.getCodexTask(tid).lastTranscriptPath, rolloutPath);
  assert.equal(store.getCodexTask(tid).lastServed.primary.served, "fixture-model");
  assert.deepEqual(deliveries, []);

  await send();
  const older = launches.at(-1);
  await send();
  older.finish({ outcome: "completed", output: "stale" });
  await flushCompletion();
  assert.equal((await ctrl.runMaintenanceTick()).execReconciled, 0, "the newer live exec still owns its turn");
  launches.at(-1).finish({ outcome: "error", error: "resume failed" });
  await flushCompletion();
  const row = store.getCodexTask(tid);
  assert.equal(row.status, "error");
  assert.equal(row.lastError, "resume failed");
  assert.equal(row.lastReplySummary, "resume failed");
  assert.equal(row.lastDeliveredTurnSeq, 0);
  assert.equal(launches.at(-1).opts.modelProvider, "original-provider");
  assert.equal((await ctrl.runMaintenanceTick()).execReconciled, 0);
  assert.deepEqual(deliveries, []);

  await send({ waitForReply: true });
  launches.at(-1).finish({ outcome: "completed", output: "send to origin" });
  await flushCompletion();
  assert.equal((await ctrl.runMaintenanceTick()).execReconciled, 0);
  assert.equal(deliveries.filter((entry) => entry.sid === origin).length, 1);
  assert.equal(store.getCodexTask(tid).lastDeliveredTurnSeq, 4);
});

test("H: maintenance recovers a dead no-reply exec from its stderr exactly once", async (t) => {
  const dir = tempDir("baton-no-reply-recovery-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pid = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", () => resolve(child.pid));
  });
  const tid = "16161616-1616-4616-8616-161616161616";
  const outputPath = path.join(dir, "cdx-fixture-turn2.md");
  const { eventsPath, stderrPath } = codexExecSidecarPaths(outputPath);
  const error = "thread/resume failed: Cannot change this thread's model provider from 'original' to 'different' on resume";
  fs.writeFileSync(eventsPath, "");
  fs.writeFileSync(stderrPath, `${error}\n`);
  const store = new TaskStore(path.join(dir, "tasks.json"));
  await store.mutate((draft) => {
    draft.codexTasks[tid] = { taskId: "cdx-fixture", codexThreadId: tid, mode: "exec", pid, outputPath, eventsPath, stderrPath,
      status: "running", awaitingReply: false, turnSeq: 2, lastDeliveredTurnSeq: 1, lastError: null,
      replyTarget: { kind: "claude", sessionId: "17171717-1717-4717-8717-171717171717" } };
  });
  const rolloutPath = path.join(dir, "rollout.jsonl");
  const notices = [];
  const ctrl = createBridgeController({ store, env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    findCodexRollout: async () => ({ rolloutPath }), lookupServedUsage: () => ({ available: false }),
    sendSentinel: async (...args) => notices.push(args), deliverToClaude: async (...args) => notices.push(args), log: () => {} });
  assert.equal((await ctrl.runMaintenanceTick()).execReconciled, 1);
  const row = store.getCodexTask(tid);
  assert.equal(row.status, "error");
  assert.equal(row.lastError, error);
  assert.equal(row.lastReplySummary, error);
  assert.equal(row.lastTranscriptPath, rolloutPath);
  assert.equal(row.lastDeliveredTurnSeq, 1);
  assert.equal((await ctrl.runMaintenanceTick()).execReconciled, 0);
  assert.deepEqual(store.getCodexTask(tid), row);
  assert.deepEqual(notices, []);
});

test("I: metadata reads the rollout header and resume pins only a valid provider", async (t) => {
  const { readCodexSessionMeta } = await import("../shared/codex-hygiene.mjs");
  const dir = tempDir("baton-resume-provider-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tid = "18181818-1818-4818-8818-181818181818";
  const rolloutPath = path.join(dir, "rollout.jsonl");
  const header = (attrs) => JSON.stringify({ type: "session_meta", payload: { id: tid, cwd: dir, ...attrs } }) + "\r\n";
  fs.writeFileSync(rolloutPath, header({ model_provider: "fixture-provider_01" }) + "not a valid later record");
  assert.deepEqual(readCodexSessionMeta(rolloutPath, tid), { modelProvider: "fixture-provider_01", cwd: dir });
  assert.equal(readCodexSessionMeta(rolloutPath, "19191919-1919-4919-8919-191919191919"), null);
  fs.writeFileSync(rolloutPath, header({ model_provider: "unsafe\nvalue" }));
  assert.equal(readCodexSessionMeta(rolloutPath, tid).modelProvider, null);
  fs.writeFileSync(rolloutPath, "{\"type\":\"session_meta\"");
  assert.equal(readCodexSessionMeta(rolloutPath, tid), null);

  const fake = path.join(dir, "codex.cjs");
  fs.writeFileSync(fake, `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}}));`);
  for (const [resumeThreadId, modelProvider, expected] of [
    [tid, "fixture-provider_01", 'model_provider="fixture-provider_01"'],
    [tid, "true", 'model_provider="true"'],
    [tid, "wrong=value", null],
    [tid, "bad\n", null],
    [tid, "a".repeat(65), null],
    [tid, null, null],
    [null, "fixture-provider_01", null],
  ]) {
    const run = launchPersistentCodexExec({ resumeThreadId, modelProvider, cwd: dir, prompt: "OK",
      outputPath: path.join(dir, "result.md"), codexExe: process.execPath, codexExePrefixArgs: [fake] });
    const res = await run.completion;
    assert.equal(res.outcome, "completed");
    const args = JSON.parse(res.output);
    assert.deepEqual(args.filter((arg) => arg.startsWith("model_provider=")), expected ? [expected] : []);
    if (expected) assert.equal(args[args.indexOf(expected) - 1], "-c");
  }
});

test("J: install.ps1, uninstall.ps1, and scripts/*.ps1 parse in Windows PowerShell", { skip: process.platform !== "win32" }, (t) => {
  const parseScript = `
    $ErrorActionPreference = 'Stop'
    $files = @(Get-Item -LiteralPath install.ps1,uninstall.ps1) + @(Get-ChildItem -LiteralPath scripts -Filter '*.ps1' -File -Recurse)
    foreach ($file in $files) {
      $tokens = $null
      $parseErrors = $null
      [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$parseErrors)
      if ($parseErrors) { $parseErrors | ForEach-Object { Write-Output ($file.Name + ': ' + $_.Message) }; exit 1 }
    }
    Write-Output ('Parsed ' + $files.Count + ' file(s) on ' + $PSVersionTable.PSVersion)
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", parseScript], { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true });
  if (result.error?.code === "ENOENT") return t.skip("Windows PowerShell is not installed");
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Parsed \d+ file\(s\) on 5\.1\./);
});

test("J: Windows PowerShell captures CLI stderr without aborting before the exit check", { skip: process.platform !== "win32" }, (t) => {
  const dir = tempDir("baton-ps51-native-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, "probe.cjs");
  fs.writeFileSync(fake, `process.stderr.write("probe stderr\\n"); process.exitCode = 42;`);
  // Load just the capture helpers, never the install or uninstall body.
  const script = `
    $ErrorActionPreference = 'Stop'
    foreach ($file in @('install.ps1', 'uninstall.ps1')) {
      $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PWD $file), [ref]$null, [ref]$null)
      $helper = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-NativeCapture'}, $false)
      if (-not $helper) { Write-Output ('Missing native capture helper in ' + $file); exit 1 }
      . ([scriptblock]::Create($helper.Extent.Text))
      $captured = Invoke-NativeCapture $env:BATON_TEST_NODE @($env:BATON_TEST_CLI)
      if ($LASTEXITCODE -ne 42 -or [string]$captured -notmatch 'probe stderr') { exit 1 }
      Write-Output ($file + ': stderr captured; CLI exit 42')
    }
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: REPO_ROOT, env: { ...process.env, BATON_TEST_NODE: process.execPath, BATON_TEST_CLI: fake }, encoding: "utf8", windowsHide: true,
  });
  if (result.error?.code === "ENOENT") return t.skip("Windows PowerShell is not installed");
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /stderr captured; CLI exit 42/);
});

test("bridge-started Codex runs use the standard service tier unless Fast is explicitly requested", async () => {
  const dir = tempDir("v32-tier-");
  const launches = [];
  let n = 0;
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(path.join(dir, "tasks.json")),
    launchCodexExec: (opts) => {
      launches.push(opts);
      n += 1;
      const tid = `9${n}9${n}9${n}9${n}-0000-4000-8000-00000000000${n}`;
      return { pid: process.pid, threadIdPromise: Promise.resolve(opts.resumeThreadId || tid), completion: new Promise(() => {}) };
    },
    findCodexRollout: async () => null,
    listClaudeSessions: () => [],
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    sendSentinel: async () => ({}),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  try {
    const me = "7a7a7a7a-0000-4000-8000-000000000001";
    const plain = await ctrl.handleAction("codex_new_task", { claudeSessionId: me, prompt: "plain", cwd: dir, mode: "exec" });
    assert.equal(launches.at(-1).serviceTier, "default");
    assert.equal(plain.serviceTier, "default");
    const fast = await ctrl.handleAction("codex_new_task", { claudeSessionId: me, prompt: "fast", cwd: dir, mode: "exec", serviceTier: "priority" });
    assert.equal(launches.at(-1).serviceTier, "priority");
    assert.equal(ctrl.store.getCodexTask(fast.codexThreadId).serviceTier, "priority");
    await assert.rejects(
      () => ctrl.handleAction("codex_new_task", { claudeSessionId: me, prompt: "bad", cwd: dir, mode: "exec", serviceTier: "turbo" }),
      /Unsupported Codex service tier/,
    );
    // A follow-up keeps the thread's tier unless the caller changes it.
    await ctrl.store.mutate((draft) => { draft.codexTasks[fast.codexThreadId].awaitingReply = false; });
    await ctrl.handleAction("codex_send_message", { codexThreadId: fast.codexThreadId, claudeSessionId: me, prompt: "again", mode: "exec" });
    assert.equal(launches.at(-1).serviceTier, "priority");
    await ctrl.store.mutate((draft) => { draft.codexTasks[fast.codexThreadId].awaitingReply = false; });
    await ctrl.handleAction("codex_send_message", { codexThreadId: fast.codexThreadId, claudeSessionId: me, prompt: "slower", mode: "exec", serviceTier: "default" });
    assert.equal(launches.at(-1).serviceTier, "default");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Regression tests from the cross-family code review, round 1.
// ---------------------------------------------------------------------------------------------------------------

test("review fixes: Antigravity bridge turns are counted apart from status (late cancel, queued follow-up, archive mid-turn, late Stop)", async () => {
  const dir = tempDir("v32-agy-count-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const ids = [
    "41414141-4141-4141-8141-414141414141",
    "42424242-4242-4242-8242-424242424242",
    "43434343-4343-4343-8343-434343434343",
    "44444444-4444-4444-8444-444444444444",
  ];
  const tab = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";
  const deliveries = [];
  let created = 0;
  let nextStep = 1;
  let clock = Date.now();
  let failNextSend = false;
  fs.writeFileSync(tp, "", "utf8");
  const appendStep = (content) => fs.appendFileSync(tp, JSON.stringify({ step_index: nextStep++, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content }) + "\n", "utf8");
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") {
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: ids[created++] } } }), stderr: "" };
      }
      if (args[0] === "send-message" && failNextSend) {
        failNextSend = false;
        return { code: 1, timedOut: false, stdout: "", stderr: "send refused" };
      }
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    callLs: async () => ({}),
    deliverToClaude: async (sessionId, text, opts) => {
      deliveries.push({ sessionId, text });
      return { delivered: true, msgId: opts.msgId, sessionId };
    },
    listClaudeSessions: () => [],
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async () => ({}),
    nowFn: () => clock,
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const stop = (cid, extra = {}) => ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true, ...extra });
  const task = (cid) => ctrl.store.getTask(cid);
  try {
    // 1. The running turn is cancelled just as the bridge sends a follow-up: the cancel is reported AND the
    //    follow-up's real result is reported; afterwards the user's own turns are silent again.
    const a = ids[0];
    await ctrl.handleAction("new_task", { prompt: "start", cwd: "E:\\Research", claudeSessionId: tab });
    appendStep("turn one working");
    await ctrl.handleAction("send_message", { conversationId: a, prompt: "补充要求", claudeSessionId: tab });
    assert.equal(task(a).bridgeTurnsOutstanding, 2);
    const cancel = await stop(a, { terminationReason: "USER_CANCELED", fullyIdle: false });
    assert.equal(cancel.delivered, true);
    assert.equal(task(a).bridgeTurnsOutstanding, 1);
    assert.equal(task(a).status, "running");
    clock += 120_000;
    appendStep("FOLLOWUP_RESULT");
    assert.equal((await stop(a)).delivered, true);
    assert.match(deliveries.at(-1).text, /FOLLOWUP_RESULT/);
    assert.equal(task(a).bridgeTurnsOutstanding, 0);
    assert.equal(task(a).status, "completed");
    appendStep("user chat");
    assert.equal((await stop(a)).reason, "user_driven_turn");
    assert.equal(deliveries.length, 2);
    // A send that fails starts no turn: the count and status are as before.
    failNextSend = true;
    await assert.rejects(ctrl.handleAction("send_message", { conversationId: a, prompt: "will fail", claudeSessionId: tab }), /send refused/);
    assert.equal(task(a).bridgeTurnsOutstanding, 0);
    assert.equal(task(a).status, "completed");

    // 2. A follow-up sent while the turn runs is queued by Antigravity: the first turn ends non-idle (deferred), the
    //    final idle Stop reports once and nothing stays outstanding.
    const b = ids[1];
    await ctrl.handleAction("new_task", { prompt: "start b", cwd: "E:\\Research", claudeSessionId: tab });
    appendStep("b turn one");
    await ctrl.handleAction("send_message", { conversationId: b, prompt: "queued follow-up", claudeSessionId: tab });
    assert.equal((await stop(b, { fullyIdle: false })).deferred, true);
    clock += 120_000;
    appendStep("B_FINAL");
    assert.equal((await stop(b)).delivered, true);
    assert.match(deliveries.at(-1).text, /B_FINAL/);
    assert.equal(task(b).bridgeTurnsOutstanding, 0);
    assert.equal(task(b).status, "completed");
    appendStep("b user chat");
    assert.equal((await stop(b)).reason, "user_driven_turn");
    assert.equal(deliveries.length, 3);

    // 3. Archiving the conversation mid-turn neither drops the report nor un-archives the task.
    const c = ids[2];
    await ctrl.handleAction("new_task", { prompt: "start c", cwd: "E:\\Research", claudeSessionId: tab });
    await ctrl.handleAction("archive_task", { conversationId: c });
    assert.equal(task(c).status, "archived");
    appendStep("C_RESULT");
    assert.equal((await stop(c)).delivered, true);
    assert.match(deliveries.at(-1).text, /C_RESULT/);
    assert.equal(task(c).status, "archived");
    assert.equal(task(c).bridgeTurnsOutstanding, 0);

    // 4. The first turn's Stop is handled right after the bridge sent the next message: it settles that turn only,
    //    so the next turn is still reported.
    const d = ids[3];
    await ctrl.handleAction("new_task", { prompt: "start d", cwd: "E:\\Research", claudeSessionId: tab });
    appendStep("D_PARTIAL");
    await ctrl.handleAction("send_message", { conversationId: d, prompt: "next", claudeSessionId: tab });
    appendStep("D_TURN1_FINAL");
    assert.equal((await stop(d)).delivered, true);
    assert.match(deliveries.at(-1).text, /D_TURN1_FINAL/);
    assert.equal(task(d).bridgeTurnsOutstanding, 1);
    clock += 120_000;
    appendStep("D_TURN2");
    assert.equal((await stop(d)).delivered, true);
    assert.match(deliveries.at(-1).text, /D_TURN2/);
    assert.equal(task(d).bridgeTurnsOutstanding, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes: peeks and claims hold replies against the maintenance tick; re-addressing keeps session and tab id together", async () => {
  const dir = tempDir("v32-holds-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const T = "61616161-0000-4000-8000-000000000001";
  const DEAD = "62626262-0000-4000-8000-000000000002";
  const ME = "63636363-0000-4000-8000-000000000003";
  const A = "64646464-0000-4000-8000-000000000004";
  const B = "65656565-0000-4000-8000-000000000005";
  const cids = [
    "66666666-6666-4666-8666-666666666661",
    "66666666-6666-4666-8666-666666666662",
    "66666666-6666-4666-8666-666666666663",
  ];
  const desk = (sessionId) => ({ pid: 4545, sessionId, hostSessionId: `local_${sessionId}`, cwd: "E:\\Research", name: "tab", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-${sessionId.slice(0, 4)}`, updatedAt: Date.now() });
  let clock = Date.now();
  let live = [];
  let created = 0;
  const deliveries = [];
  fs.writeFileSync(tp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "QUEUED_REPLY" }) + "\n", "utf8");
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") {
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: cids[created++] } } }), stderr: "" };
      }
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    deliverToClaude: async (sid, text, opts) => {
      const ok = live.some((x) => x.sessionId === sid);
      deliveries.push({ sid, ok });
      return ok ? { delivered: true, msgId: opts.msgId, sessionId: sid } : { delivered: false, reason: "offline", sessionId: sid };
    },
    listClaudeSessions: () => live,
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async () => ({}),
    nowFn: () => clock,
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const queueReplyFor = async (sid, cid) => {
    live = [desk(sid)];
    await ctrl.handleAction("new_task", { prompt: "work", cwd: "E:\\Research", claudeSessionId: sid });
    live = [];
    const res = await ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(res.queued, true);
  };
  const delivered = () => deliveries.filter((x) => x.ok);
  try {
    // 1. A hook peek holds the reply: the tick does not send it a second time before the ack, a repeat peek still
    //    sees it, and if the hook died before acking, the tick delivers it once the hold expires.
    await queueReplyFor(T, cids[0]);
    live = [desk(T)];
    assert.equal((await ctrl.handleAction("peek_pending", { sessionId: T })).replies.length, 1);
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 0);
    assert.equal(delivered().length, 0);
    assert.equal((await ctrl.handleAction("peek_pending", { sessionId: T })).replies.length, 1);
    clock += 91_000;
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 1);
    assert.equal(delivered().at(-1).sid, T);
    assert.equal((await ctrl.handleAction("pending_overview", {})).claude.length, 0);

    // 2. A claim re-addresses the reply to the caller (with the caller's tab id) and keeps it queued until acked; the
    //    tick and a second claim leave it alone meanwhile; a claim whose response was lost still reaches the caller.
    await queueReplyFor(DEAD, cids[1]);
    live = [desk(ME)];
    const claim = await ctrl.handleAction("claim_pending", { sessionId: ME });
    assert.equal(claim.count, 1);
    assert.equal(claim.ackRequired, true);
    assert.match(claim.claimed[0].text, /QUEUED_REPLY/);
    const pend = (await ctrl.handleAction("pending_overview", {})).claude;
    assert.equal(pend.length, 1);
    assert.equal(pend[0].targetSessionId, ME);
    assert.equal(pend[0].targetHostSessionId, `local_${ME}`);
    const n1 = delivered().length;
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 0);
    assert.equal((await ctrl.handleAction("claim_pending", { sessionId: ME })).count, 0);
    clock += 91_000;
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 1);
    assert.equal(delivered().length, n1 + 1);
    assert.equal(delivered().at(-1).sid, ME);

    // 3. Re-addressing from tab A to a hibernated tab B: the reply carries B's identity only, so it is not delivered
    //    to A when A comes back and the task keeps pointing at B; it reaches B once B is live.
    await queueReplyFor(A, cids[2]);
    live = [];
    await ctrl.handleAction("rebind_tasks", { fromClaudeSessionId: A, toClaudeSessionId: B });
    live = [desk(A)];
    const n2 = delivered().length;
    await ctrl.runMaintenanceTick();
    assert.equal(delivered().length, n2, "nothing goes back to the old tab");
    assert.equal(ctrl.store.getTask(cids[2]).originClaude.sessionId, B);
    assert.equal(ctrl.store.getTask(cids[2]).pendingReplies[0].targetSessionId, B);
    live = [desk(A), desk(B)];
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 1);
    assert.equal(delivered().at(-1).sid, B);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes: Codex exec files only settle their own turn; progress messages alone are not a result", async () => {
  const dir = tempDir("v32-exec-turns-");
  const runs = path.join(dir, "runs");
  fs.mkdirSync(runs, { recursive: true });
  const ME = "73737373-0000-4000-8000-000000000003";
  const ev = (...lines) => lines.map((x) => JSON.stringify(x)).join("\n") + "\n";
  try {
    // Progress messages followed by a tool call, then the process died: an interrupted turn, not a completed one.
    const outP = path.join(runs, "cdx-p-turn1.md");
    fs.writeFileSync(path.join(runs, "cdx-p-turn1.events.jsonl"), ev(
      { type: "thread.started", thread_id: "71717171-7171-4171-8171-717171717171" },
      { type: "item.completed", item: { type: "agent_message", text: "先读代码，再跑测试。" } },
      { type: "item.started", item: { type: "command_execution", command: "node --test" } },
    ), "utf8");
    const partial = readCodexExecOutcomeFromFiles({ outputPath: outP });
    assert.equal(partial.outcome, "error");
    assert.equal(partial.output, "");
    assert.match(partial.error, /turn\.completed/);
    fs.writeFileSync(outP, "FINAL_FROM_FILE", "utf8");
    const finished = readCodexExecOutcomeFromFiles({ outputPath: outP });
    assert.equal(finished.outcome, "completed");
    assert.equal(finished.output, "FINAL_FROM_FILE");

    // Exec records whose files belong to an earlier turn than the one now awaited (a queue / desktop-relay follow-up).
    const deadPid = await new Promise((resolve) => {
      const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      p.once("exit", () => resolve(p.pid));
    });
    const execEvents = ev(
      { type: "thread.started", thread_id: "x" },
      { type: "item.completed", item: { type: "agent_message", text: "EXEC_FILE_RESULT" } },
      { type: "turn.completed" },
    );
    const filesFor = (name) => {
      const events = path.join(runs, `${name}.events.jsonl`);
      fs.writeFileSync(events, execEvents, "utf8");
      return { outputPath: path.join(runs, `${name}.md`), eventsPath: events, stderrPath: path.join(runs, `${name}.stderr.log`) };
    };
    const rec = (tid, extra) => ({
      taskId: `cdx-${tid.slice(0, 4)}`, codexThreadId: tid, title: `exec ${tid.slice(0, 4)}`, cwd: dir, mode: "exec", requires: [],
      requestedModel: "provider/gpt-6.2-sol", reasoningEffort: "xhigh", replyTarget: { kind: "claude", sessionId: ME },
      pid: deadPid, status: "running", awaitingReply: true, seenTurnIds: [], turnStartedAt: Date.now() - 60_000,
      pendingReplies: [], pendingAgyDeliveries: [], pendingCodexDeliveries: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra,
    });
    const NEWSTYLE = "74747474-7474-4474-8474-747474747474";
    const LEGACY = "75757575-7575-4575-8575-757575757575";
    const CONTROL = "76767676-7676-4676-8676-767676767676";
    const QUEUED = "77777777-7777-4777-8777-777777777777";
    const store = new TaskStore(path.join(dir, "tasks.json"));
    await store.mutate((draft) => {
      draft.codexTasks[NEWSTYLE] = rec(NEWSTYLE, { ...filesFor("cdx-7474-turn1"), execTurnSeq: 1, turnSeq: 2, lastDeliveredTurnSeq: 1 });
      draft.codexTasks[LEGACY] = rec(LEGACY, { ...filesFor("cdx-7575-turn1"), turnSeq: 2, lastDeliveredTurnSeq: 1 });
      draft.codexTasks[CONTROL] = rec(CONTROL, { ...filesFor("cdx-7676-turn2"), turnSeq: 2, lastDeliveredTurnSeq: 1 });
      draft.codexTasks[QUEUED] = rec(QUEUED, { ...filesFor("cdx-7777-turn1"), turnSeq: 1, lastDeliveredTurnSeq: 1, awaitingReply: false, status: "completed" });
    });
    const deliveries = [];
    const queued = [];
    const ctrl = createBridgeController({
      env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
      store,
      deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts.msgId, sessionId: sid }; },
      listClaudeSessions: () => [{ pid: 1, sessionId: ME, hostSessionId: null, entrypoint: "claude-desktop-3p", messagingSocketPath: "x", status: "idle", updatedAt: Date.now() }],
      findDesktopSuccessor: () => null,
      findDesktopRecord: () => null,
      findCodexRollout: async () => null,
      queueCodexMessage: async (tid, text) => { queued.push({ tid, text }); return { ok: true, code: 0, stdout: "", stderr: "" }; },
      lookupServedUsage: () => ({ available: false, entries: new Map() }),
      sendSentinel: async () => ({}),
      maintenanceIntervalMs: 0,
      log: () => {},
    });
    // An exec thread continued through the queue: the turn its files belong to is pinned before the turn moves on.
    await ctrl.handleAction("codex_send_message", { codexThreadId: QUEUED, claudeSessionId: ME, prompt: "继续", mode: "queue" });
    assert.equal(queued.length, 1);
    assert.equal(ctrl.store.getCodexTask(QUEUED).turnSeq, 2);
    assert.equal(ctrl.store.getCodexTask(QUEUED).execTurnSeq, 1);

    const tick = await ctrl.runMaintenanceTick();
    assert.equal(tick.execReconciled, 1, "only the record whose files are for the awaited turn");
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /EXEC_FILE_RESULT/);
    assert.equal(ctrl.store.getCodexTask(CONTROL).awaitingReply, false);
    for (const tid of [NEWSTYLE, LEGACY, QUEUED]) assert.equal(ctrl.store.getCodexTask(tid).awaitingReply, true, tid);

    // The queued turn is settled by its own Stop.
    await ctrl.handleAction("codex_stop_event", { thread_id: QUEUED, hook_event_name: "Stop", last_assistant_message: "QUEUE_TURN_RESULT" });
    assert.equal(deliveries.length, 2);
    assert.match(deliveries.at(-1).text, /QUEUE_TURN_RESULT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes: a council member's first verdict stays final when the user keeps chatting in its conversation", async () => {
  const dir = tempDir("v32-council-final-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const cid = "91919191-9191-4191-8191-919191919191";
  const ME = "92929292-0000-4000-8000-000000000002";
  const councilId = "council-final-test";
  fs.writeFileSync(tp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "FIRST_VERDICT" }) + "\n", "utf8");
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const nowIso = new Date().toISOString();
  await store.mutate((draft) => {
    draft.councils[councilId] = {
      councilId, topic: "review", cwd: dir, origin: { kind: "claude", sessionId: ME }, reportPath: path.join(dir, "council.md"),
      status: "running", finalized: false, attachments: [],
      members: [
        { name: "neon", kind: "agy", requestedModel: "gemini-4-neon-xhigh", status: "running", startedAtMs: Date.now(), output: "", error: null, targetId: cid },
        { name: "astra", kind: "codex", requestedModel: "provider/gpt-6.2-astra", status: "running", startedAtMs: Date.now(), output: "", error: null },
      ],
      createdAt: nowIso, updatedAt: nowIso,
    };
    draft.tasks[cid] = {
      conversationId: cid, title: "[Council] neon", projectId: null, projectName: null, cwd: dir,
      requestedModel: "gemini-4-neon-xhigh", observedModel: null, autoNotify: true,
      councilId, councilMemberName: "neon",
      originClaude: { sessionId: ME }, replyTarget: { kind: "claude", sessionId: ME },
      status: "running", bridgeTurnsOutstanding: 1, turnSeq: 1, turnStartedAt: Date.now(),
      terminationReason: null, lastError: null, transcriptPath: tp, turnBaselineStepIndex: -1, lastNotifiedStepIndex: -1,
      lastTerminalKey: null, pendingReplies: [], pendingAgyDeliveries: [], pendingCodexDeliveries: [], createdAt: nowIso, updatedAt: nowIso,
    };
  });
  const deliveries = [];
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store,
    deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts.msgId, sessionId: sid }; },
    listClaudeSessions: () => [],
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async () => ({}),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const stop = () => ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  const neon = () => ctrl.store.getSnapshot().councils[councilId].members.find((m) => m.name === "neon");
  try {
    await stop();
    assert.equal(neon().status, "completed");
    assert.match(neon().output, /FIRST_VERDICT/);
    // The user keeps chatting in the member's conversation before the other member finishes.
    fs.appendFileSync(tp, JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "LATER_CHAT" }) + "\n", "utf8");
    const later = await stop();
    assert.equal(later.reason, "user_driven_turn");
    assert.match(neon().output, /FIRST_VERDICT/);
    assert.doesNotMatch(neon().output, /LATER_CHAT/);
    assert.equal(deliveries.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes: the Claude Stop hook keeps a tracked turn that continues under a new CLI id while the Broker is offline", async () => {
  const dir = tempDir("v32-stop-hook-");
  const OLD = "81818181-0000-4000-8000-000000000001";
  const NEW = "82828282-0000-4000-8000-000000000002";
  const HOST = "local_83838383-0000-4000-8000-000000000003";
  const deskDir = path.join(dir, "desk", "account", "org");
  fs.mkdirSync(deskDir, { recursive: true });
  fs.writeFileSync(path.join(deskDir, `${HOST}.json`), JSON.stringify({ sessionId: HOST, cliSessionId: NEW, priorCliSessionIds: [OLD], title: "worker" }), "utf8");
  const nowIso = new Date().toISOString();
  await new TaskStore(path.join(dir, "tasks.json")).mutate((draft) => {
    draft.claudeTasks[OLD] = {
      claudeSessionId: OLD, title: "worker", mode: "background", status: "running", awaitingReply: true, autoNotify: true,
      turnSeq: 3, turnStartedAt: Date.now(), replyTarget: { kind: "agy", conversationId: "84848484-8484-4484-8484-848484848484" },
      pendingAgyDeliveries: [], createdAt: nowIso, updatedAt: nowIso,
    };
  });
  const spoolDir = path.join(dir, "spool-claude-stops");
  const spooled = () => (fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir).filter((n) => n.endsWith(".json")) : []);
  const runHook = (host) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "claude-plugin", "scripts", "claude-stop-notify.mjs")], {
      env: {
        ...sanitizeChildEnv(process.env),
        AGENT_BATON_STATE_DIR: dir,
        AGENT_BATON_PIPE: testPipePath(),
        AGENT_BATON_NO_AUTOSTART: "1",
        AGENT_BATON_DESKTOP_SESSIONS_DIR: path.join(dir, "desk"),
        CLAUDE_CODE_HOST_SESSION_ID: host,
      },
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stderr }));
    child.stdin.end(JSON.stringify({ session_id: NEW, hook_event_name: "Stop", last_assistant_message: "WORKER_DONE" }));
  });
  try {
    // A tab whose history does not include the awaited worker: nothing is kept.
    await runHook("local_85858585-0000-4000-8000-000000000005");
    assert.equal(spooled().length, 0);
    // The tab that earlier ran the awaited worker under its old CLI id: the Stop is kept for replay, tied to that turn.
    const res = await runHook(HOST);
    assert.equal(res.code, 0);
    const files = spooled();
    assert.equal(files.length, 1, res.stderr);
    const event = JSON.parse(fs.readFileSync(path.join(spoolDir, files[0]), "utf8"));
    assert.equal(event.session_id, NEW);
    assert.equal(event.host_session_id, HOST);
    assert.equal(event._expectedTurnSeq, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes: handoff wording, PowerShell typographic quotes and the served-model time window", () => {
  // Only wording that hands over the controller role counts; mentioning handoffs does not.
  assert.equal(detectHandoffIntent({ title: "主控交接逻辑的只读审查" }).handoff, false);
  assert.equal(detectHandoffIntent({ title: "Review the handoff appendix" }).handoff, false);
  assert.equal(detectHandoffIntent({ prompt: "只读审查主控交接相关代码，找出缺陷" }).handoff, false);
  assert.equal(detectHandoffIntent({ title: "P1 主控接管（Neon）" }).handoff, true);
  assert.equal(detectHandoffIntent({ title: "Handoff to Neon" }).handoff, true);
  assert.equal(detectHandoffIntent({ prompt: "请你接棒，担任新主控" }).handoff, true);

  // PowerShell reads the typographic quotes as single quotes too: each is doubled inside the WMI launch script.
  const script = buildWmiLaunchScript({ commandLine: "\"C:\\node.exe\" \"C:\\Users\\O\u2019Neil\\broker.mjs\"", cwd: "C:\\Users\\O\u2019Neil" });
  assert.ok(script.includes("O\u2019\u2019Neil\\broker.mjs"));
  assert.ok(script.includes("'C:\\Users\\O\u2019\u2019Neil'"));
  assert.doesNotMatch(script, /[^\u2019]\u2019[^\u2019]/);

  // The served-model window takes one second of slack: the previous turn's last request (3 s earlier) is not counted.
  const t0 = 1_900_000_000_000;
  const served = summarizeServedEntries([
    { ms: t0 - 3_000, served: "previous-turn-model", effort: "high", status: 200 },
    { ms: t0 + 500, served: "this-turn-model", effort: "xhigh", status: 200 },
  ], { sinceMs: t0, untilMs: t0 + 10_000 });
  assert.equal(served.requests, 1);
  assert.equal(served.primary.served, "this-turn-model");
});

// ---------------------------------------------------------------------------------------------------------------
// Regression tests from the cross-family code review, round 2.
// ---------------------------------------------------------------------------------------------------------------

test("review fixes (round 2): with two bridge turns outstanding, the language server and the transcript decide what a fully idle Stop settles", async () => {
  const dir = tempDir("v32-agy-settle-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const ids = [
    "45454545-4545-4545-8545-454545454545",
    "46464646-4646-4646-8646-464646464646",
    "47474747-4747-4747-8747-474747474747",
    "48484848-4848-4848-8848-484848484848",
  ];
  const tab = "cccccccc-3333-4ccc-8ccc-cccccccccccc";
  const deliveries = [];
  let created = 0;
  let nextStep = 1;
  let clock = Date.now();
  let runState = "RUN_STATE_IDLE";
  let duringLsCall = null;
  fs.writeFileSync(tp, "", "utf8");
  const appendStep = (content) => fs.appendFileSync(tp, JSON.stringify({ step_index: nextStep++, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content }) + "\n", "utf8");
  const appendInput = (content) => fs.appendFileSync(tp, JSON.stringify({ step_index: nextStep++, type: "USER_INPUT", content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>` }) + "\n", "utf8");
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") {
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: ids[created++] } } }), stderr: "" };
      }
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    callLs: async (method) => {
      if (method !== "GetConversation") return {};
      if (duringLsCall) {
        const fn = duringLsCall;
        duringLsCall = null;
        await fn();
      }
      return { conversation: { state: { runState } } };
    },
    deliverToClaude: async (sessionId, text, opts) => {
      deliveries.push({ sessionId, text });
      return { delivered: true, msgId: opts.msgId, sessionId };
    },
    listClaudeSessions: () => [],
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async () => ({}),
    nowFn: () => clock,
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const stop = (cid, extra = {}) => ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true, ...extra });
  const task = (cid) => ctrl.store.getTask(cid);
  const start = async (cid, label) => {
    await ctrl.handleAction("new_task", { prompt: `start ${label}`, cwd: "E:\\Research", claudeSessionId: tab });
    appendStep(`${label} turn one working`);
    await ctrl.handleAction("send_message", { conversationId: cid, prompt: `${label} follow-up`, claudeSessionId: tab });
    assert.equal(task(cid).bridgeTurnsOutstanding, 2);
  };
  try {
    // 1. The queued follow-up's turn finishes within seconds of the send: the conversation is idle and that input is
    //    already answered in the transcript, so both bridge turns are settled and the user's next turn stays silent.
    const a = ids[0];
    await start(a, "a");
    assert.equal((await stop(a, { fullyIdle: false })).deferred, true);
    appendInput("a follow-up");
    appendStep("A_QUICK_RESULT");
    assert.equal((await stop(a)).delivered, true);
    assert.match(deliveries.at(-1).text, /A_QUICK_RESULT/);
    assert.equal(task(a).bridgeTurnsOutstanding, 0);
    appendStep("a user chat");
    assert.equal((await stop(a)).reason, "user_driven_turn");

    // 2. The previous turn's cancel is handled a minute after the send while the follow-up runs: it settles one turn,
    //    so the follow-up's real result is still reported.
    const b = ids[1];
    await start(b, "b");
    clock += 60_000;
    runState = "RUN_STATE_RUNNING";
    assert.equal((await stop(b, { terminationReason: "USER_CANCELED" })).delivered, true);
    assert.equal(task(b).bridgeTurnsOutstanding, 1);
    runState = "RUN_STATE_IDLE";
    appendInput("b follow-up");
    appendStep("B_REAL_RESULT");
    clock += 60_000;
    assert.equal((await stop(b)).delivered, true);
    assert.match(deliveries.at(-1).text, /B_REAL_RESULT/);
    assert.equal(task(b).bridgeTurnsOutstanding, 0);

    // 3. The previous turn's Stop is handled right after the send, before the follow-up's input is answered: one turn.
    const c = ids[2];
    await start(c, "c");
    appendStep("C_TURN1_FINAL");
    assert.equal((await stop(c)).delivered, true);
    assert.equal(task(c).bridgeTurnsOutstanding, 1);
    appendInput("c follow-up");
    appendStep("C_TURN2");
    clock += 60_000;
    assert.equal((await stop(c)).delivered, true);
    assert.match(deliveries.at(-1).text, /C_TURN2/);
    assert.equal(task(c).bridgeTurnsOutstanding, 0);

    // 4. Another bridge message is sent while this Stop is being decided: that turn is never counted as consumed.
    const d = ids[3];
    await start(d, "d");
    appendInput("d follow-up");
    appendStep("D_DONE");
    clock += 60_000;
    duringLsCall = () => ctrl.handleAction("send_message", { conversationId: d, prompt: "d third", claudeSessionId: tab });
    assert.equal((await stop(d, { terminationReason: "USER_CANCELED" })).delivered, true);
    assert.equal(task(d).bridgeTurnsOutstanding, 1);
    assert.equal(task(d).status, "running");
    appendInput("d third");
    appendStep("D_THIRD");
    clock += 60_000;
    assert.equal((await stop(d)).delivered, true);
    assert.match(deliveries.at(-1).text, /D_THIRD/);
    assert.equal(task(d).bridgeTurnsOutstanding, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes (round 2): a claim's hold keeps the original tab's peek away, and a tab's own peek hold keeps claims away", async () => {
  const dir = tempDir("v32-holds2-");
  const tp = path.join(dir, "transcript_full.jsonl");
  const T = "67676767-0000-4000-8000-000000000001";
  const DEAD = "68686868-0000-4000-8000-000000000002";
  const ME = "69696969-0000-4000-8000-000000000003";
  const cids = ["6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a61", "6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a62"];
  const desk = (sessionId) => ({ pid: 4747, sessionId, hostSessionId: `local_${sessionId}`, cwd: "E:\\Research", name: "tab", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-${sessionId.slice(0, 4)}`, updatedAt: Date.now() });
  let live = [];
  let created = 0;
  fs.writeFileSync(tp, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "HELD_REPLY" }) + "\n", "utf8");
  // The next store write takes a moment, as a real disk write can: the claim's re-addressing is not on record yet.
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const baseMutate = store.mutate.bind(store);
  let slowNextMutate = false;
  store.mutate = (fn) => {
    if (!slowNextMutate) return baseMutate(fn);
    slowNextMutate = false;
    return new Promise((resolve) => setTimeout(resolve, 60)).then(() => baseMutate(fn));
  };
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store,
    runAgentApi: async (args) => {
      if (args[0] === "new-conversation") {
        return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: cids[created++] } } }), stderr: "" };
      }
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
    deliverToClaude: async (sid, text, opts) => (live.some((x) => x.sessionId === sid) ? { delivered: true, msgId: opts.msgId, sessionId: sid } : { delivered: false, reason: "offline", sessionId: sid }),
    listClaudeSessions: () => live,
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    listProjects: () => [{ id: "p-res", name: "Research", folders: ["E:\\Research"] }],
    resolveTranscript: () => tp,
    readTranscript: (p, o) => readTranscriptInfo(p, o),
    sendSentinel: async () => ({}),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const queueReplyFor = async (sid, cid) => {
    live = [desk(sid)];
    await ctrl.handleAction("new_task", { prompt: "work", cwd: "E:\\Research", claudeSessionId: sid });
    live = [];
    assert.equal((await ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath: tp, terminationReason: "NO_TOOL_CALL", fullyIdle: true })).queued, true);
  };
  try {
    // 1. A claim races the original tab's peek (the tab is waking up): the reply is handed out once.
    await queueReplyFor(DEAD, cids[0]);
    live = [desk(ME)];
    const [id] = (await ctrl.handleAction("pending_overview", {})).claude.map((x) => x.replyId);
    slowNextMutate = true;
    const [claim, deadPeek] = await Promise.all([
      ctrl.handleAction("claim_pending", { sessionId: ME, replyIds: [id] }),
      ctrl.handleAction("peek_pending", { sessionId: DEAD }),
    ]);
    assert.equal(claim.count, 1);
    assert.equal(deadPeek.replies.length, 0);
    assert.equal((await ctrl.handleAction("ack_pending", { sessionId: ME, replyIds: [id] })).acked, 1);

    // 2. A tab's hook holds what it peeked: a claim does not take it, and the tab can still peek it again.
    await queueReplyFor(T, cids[1]);
    live = [desk(T), desk(ME)];
    const peekT = await ctrl.handleAction("peek_pending", { sessionId: T });
    assert.equal(peekT.replies.length, 1);
    assert.equal((await ctrl.handleAction("claim_pending", { sessionId: ME, replyIds: [peekT.replies[0].replyId] })).count, 0);
    assert.equal((await ctrl.handleAction("peek_pending", { sessionId: T })).replies.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes (round 2): an MCP tool result's after-send step runs once the result has been written", async () => {
  const dir = tempDir("v32-mcp-after-");
  const marker = path.join(dir, "acked.txt");
  const script = path.join(dir, "server.mjs");
  fs.writeFileSync(script, [
    `import fs from "node:fs";`,
    `import { MCP_AFTER_SEND, startMcpStdioServer } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "shared", "mcp-stdio.mjs")).href)};`,
    `startMcpStdioServer({`,
    `  name: "after-send-test", version: "1.0.0",`,
    `  tools: [{ name: "claim", description: "claim", inputSchema: { type: "object", properties: {} } }],`,
    `  handlers: { async claim() { return { claimed: ["R1"], [MCP_AFTER_SEND]: () => fs.writeFileSync(${JSON.stringify(marker)}, "acked") }; } },`,
    `});`,
  ].join("\n"), "utf8");
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  try {
    let buf = "";
    let errBuf = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errBuf += chunk; });
    const response = new Promise((resolve, reject) => {
      child.once("exit", (code) => reject(new Error(`test MCP server exited (${code}) before answering: ${errBuf.slice(0, 400)}`)));
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        buf += chunk;
        const line = buf.split("\n").find((l) => l.includes("\"id\":7"));
        if (line) resolve(JSON.parse(line));
      });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "claim", arguments: {} } }) + "\n");
    const res = await response;
    assert.deepEqual(JSON.parse(res.result.content[0].text), { claimed: ["R1"] });
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readFileSync(marker, "utf8"), "acked");
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes (round 2): an exec follow-up records its turn with all of its files before launch, so a restart neither waits forever nor reads the previous turn", async () => {
  const dir = tempDir("v32-exec-group-");
  const runs = path.join(dir, "runs");
  fs.mkdirSync(runs, { recursive: true });
  const ME = "7a7a7a7a-0000-4000-8000-000000000001";
  const TID = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";
  const LEGACY = "7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c";
  const ev = (...lines) => lines.map((x) => JSON.stringify(x)).join("\n") + "\n";
  const deadPid = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    p.once("exit", () => resolve(p.pid));
  });
  const turn1Events = ev(
    { type: "thread.started", thread_id: TID },
    { type: "item.completed", item: { type: "agent_message", text: "TURN1_RESULT" } },
    { type: "turn.completed" },
  );
  fs.writeFileSync(path.join(runs, "cdx-7b7b-turn1.events.jsonl"), turn1Events, "utf8");
  fs.writeFileSync(path.join(runs, "cdx-7c7c-turn1.events.jsonl"), turn1Events, "utf8");
  const nowIso = new Date().toISOString();
  const base = (tid, extra) => ({
    taskId: `cdx-${tid.slice(0, 4)}`, codexThreadId: tid, title: `exec ${tid.slice(0, 4)}`, cwd: dir, mode: "exec", requires: [],
    requestedModel: "provider/gpt-6.2-sol", reasoningEffort: "xhigh", replyTarget: { kind: "claude", sessionId: ME },
    pid: deadPid, seenTurnIds: [], turnStartedAt: Date.now() - 60_000,
    pendingReplies: [], pendingAgyDeliveries: [], pendingCodexDeliveries: [], createdAt: nowIso, updatedAt: nowIso, ...extra,
  });
  const storePath = path.join(dir, "tasks.json");
  await new TaskStore(storePath).mutate((draft) => {
    // A finished first exec turn, ready for a follow-up.
    draft.codexTasks[TID] = base(TID, {
      outputPath: path.join(runs, "cdx-7b7b-turn1.md"), eventsPath: path.join(runs, "cdx-7b7b-turn1.events.jsonl"),
      stderrPath: path.join(runs, "cdx-7b7b-turn1.stderr.log"), execTurnSeq: 1, turnSeq: 1, lastDeliveredTurnSeq: 1, status: "completed", awaitingReply: false,
    });
    // Left by an older Broker that stopped between recording turn 2's -o file and turn 2's event file.
    draft.codexTasks[LEGACY] = base(LEGACY, {
      outputPath: path.join(runs, "cdx-7c7c-turn2.md"), eventsPath: path.join(runs, "cdx-7c7c-turn1.events.jsonl"),
      stderrPath: path.join(runs, "cdx-7c7c-turn1.stderr.log"), turnSeq: 2, lastDeliveredTurnSeq: 1, status: "running", awaitingReply: true,
    });
  });
  const makeCtrl = (storeFile, deliveries, extra = {}) => createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store: new TaskStore(storeFile),
    deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts.msgId, sessionId: sid }; },
    listClaudeSessions: () => [{ pid: 1, sessionId: ME, hostSessionId: null, entrypoint: "claude-desktop-3p", messagingSocketPath: "x", status: "idle", updatedAt: Date.now() }],
    findDesktopSuccessor: () => null,
    findDesktopRecord: () => null,
    findCodexRollout: async () => null,
    lookupServedUsage: () => ({ available: false, entries: new Map() }),
    sendSentinel: async () => ({}),
    maintenanceIntervalMs: 0,
    log: () => {},
    ...extra,
  });
  const crashDir = tempDir("v32-exec-crash-");
  try {
    // The older Broker's half-written record is settled from turn 2's own (missing) files, never from turn 1's.
    const d0 = [];
    assert.equal((await makeCtrl(storePath, d0).runMaintenanceTick()).execReconciled, 1);
    assert.equal(d0.length, 1);
    assert.doesNotMatch(d0[0].text, /TURN1_RESULT/);
    assert.match(d0[0].text, /没有跑完这一轮/);

    // A follow-up: what is on disk at launch already names turn 2 with turn 2's files.
    const d1 = [];
    let onDiskAtLaunch = null;
    const ctrl1 = makeCtrl(storePath, d1, {
      launchCodexExec: (opts) => {
        onDiskAtLaunch = fs.readFileSync(storePath, "utf8");
        const side = codexExecSidecarPaths(opts.outputPath);
        return { pid: deadPid, threadIdPromise: Promise.resolve(TID), completion: new Promise(() => {}), eventsPath: side.eventsPath, stderrPath: side.stderrPath };
      },
    });
    await ctrl1.handleAction("codex_send_message", { codexThreadId: TID, claudeSessionId: ME, prompt: "继续", mode: "exec" });
    const rec = JSON.parse(onDiskAtLaunch).codexTasks[TID];
    assert.equal(rec.turnSeq, 2);
    assert.equal(rec.execTurnSeq, 2);
    assert.match(rec.outputPath, /-turn2\.md$/);
    assert.match(rec.eventsPath, /-turn2\.events\.jsonl$/);
    assert.equal(rec.pid, null);
    // The Broker running that turn leaves it alone.
    assert.equal((await ctrl1.runMaintenanceTick()).execReconciled, 0);
    // A Broker restarted from that moment settles turn 2 as unfinished instead of waiting for it forever.
    const crashStore = path.join(crashDir, "tasks.json");
    fs.writeFileSync(crashStore, onDiskAtLaunch, "utf8");
    const d2 = [];
    assert.equal((await makeCtrl(crashStore, d2).runMaintenanceTick()).execReconciled, 1);
    assert.equal(d2.length, 1);
    assert.match(d2[0].text, /没有跑完这一轮/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(crashDir, { recursive: true, force: true });
  }
});

test("review fixes (round 2): a tab id that does not belong to its session is ignored, and a claimed council report never borrows the origin's tab id", async () => {
  const dir = tempDir("v32-host-pairs-");
  const A = "7d7d7d7d-0000-4000-8000-00000000000a";
  const A2 = "7d7d7d7d-0000-4000-8000-0000000000a2";
  const B = "7e7e7e7e-0000-4000-8000-00000000000b";
  const X = "7f7f7f7f-0000-4000-8000-00000000000c";
  const HOST_A = `local_${A}`;
  const cid = "80808080-8080-4080-8080-808080808080";
  const desk = (sessionId, host) => ({ pid: 4848, sessionId, hostSessionId: host, cwd: "E:\\Research", name: "tab", status: "idle", entrypoint: "claude-desktop-3p", messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-${sessionId.slice(0, 4)}`, updatedAt: Date.now() });
  let live = [];
  const deliveries = [];
  const nowIso = new Date().toISOString();
  const store = new TaskStore(path.join(dir, "tasks.json"));
  await store.mutate((draft) => {
    // Queued by an older Broker that re-addressed the reply to B but kept A's tab id.
    draft.tasks[cid] = {
      conversationId: cid, title: "legacy pair", projectId: null, projectName: null, cwd: dir, autoNotify: true,
      originClaude: { sessionId: B }, replyTarget: { kind: "claude", sessionId: B }, status: "completed", bridgeTurnsOutstanding: 0, turnSeq: 1,
      pendingReplies: [{ replyId: "r-legacy-0001", kind: "stop", targetSessionId: B, targetHostSessionId: HOST_A, createdAt: nowIso, text: "LEGACY_PAIR_REPLY" }],
      pendingAgyDeliveries: [], pendingCodexDeliveries: [], createdAt: nowIso, updatedAt: nowIso,
    };
    // A council report claimed by X, a session without a tab id; the council's origin is tab A.
    draft.councils["council-pairs"] = {
      councilId: "council-pairs", topic: "pairs", cwd: dir, origin: { kind: "claude", sessionId: A, hostSessionId: HOST_A }, reportPath: path.join(dir, "c.md"),
      status: "completed", finalized: true, attachments: [], members: [],
      pendingClaudeDelivery: { replyId: "r-council-0001", targetSessionId: X, createdAt: nowIso, text: "COUNCIL_REPORT" },
      createdAt: nowIso, updatedAt: nowIso,
    };
  });
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
    store,
    deliverToClaude: async (sid, text, opts) => {
      const ok = live.some((x) => x.sessionId === sid);
      deliveries.push({ sid, text, ok });
      return ok ? { delivered: true, msgId: opts.msgId, sessionId: sid } : { delivered: false, reason: "offline", sessionId: sid };
    },
    listClaudeSessions: () => live,
    findDesktopSuccessor: () => null,
    // Tab A now runs A2 (its earlier id was A); it never ran B or X.
    findDesktopRecord: (host) => (host === HOST_A ? { hostSessionId: HOST_A, cliSessionId: A2, priorCliSessionIds: [A], title: "tab A", cwd: null, isArchived: false } : null),
    sendSentinel: async () => ({}),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  try {
    live = [desk(A2, HOST_A)];
    await ctrl.runMaintenanceTick();
    assert.equal(deliveries.filter((x) => x.ok).length, 0, "neither reply is pulled over to tab A");
    const snap = ctrl.store.getSnapshot();
    assert.equal(snap.tasks[cid].pendingReplies[0].targetSessionId, B);
    assert.equal(snap.councils["council-pairs"].pendingClaudeDelivery.targetSessionId, X);
    live = [desk(A2, HOST_A), desk(B, `local_${B}`), desk(X, null)];
    assert.equal((await ctrl.runMaintenanceTick()).redelivered, 2);
    assert.deepEqual(deliveries.filter((x) => x.ok).map((x) => x.sid).sort(), [B, X].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes (round 2): among a tab's earlier CLI ids, the worker still waiting for its turn is the one recognised and adopted", async () => {
  const dir = tempDir("v32-adopt-awaiting-");
  const DONE = "86868686-0000-4000-8000-000000000001";
  const OLD = "87878787-0000-4000-8000-000000000002";
  const NEW = "88888888-0000-4000-8000-0000000000a3";
  const HOST = "local_89898989-0000-4000-8000-000000000004";
  const AGY = "8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a";
  const record = { sessionId: HOST, cliSessionId: NEW, priorCliSessionIds: [DONE, OLD], title: "worker tab" };
  const deskDir = path.join(dir, "desk", "account", "org");
  fs.mkdirSync(deskDir, { recursive: true });
  fs.writeFileSync(path.join(deskDir, `${HOST}.json`), JSON.stringify(record), "utf8");
  const nowIso = new Date().toISOString();
  const worker = (id, title, extra) => ({
    claudeSessionId: id, title, mode: "background", replyTarget: { kind: "agy", conversationId: AGY }, autoNotify: true,
    turnStartedAt: Date.now() - 60_000, pendingAgyDeliveries: [], createdAt: nowIso, updatedAt: nowIso, ...extra,
  });
  const storePath = path.join(dir, "tasks.json");
  await new TaskStore(storePath).mutate((draft) => {
    draft.claudeTasks[DONE] = worker(DONE, "finished worker", { status: "completed", awaitingReply: false, turnSeq: 1 });
    draft.claudeTasks[OLD] = worker(OLD, "awaited worker", { status: "running", awaitingReply: true, turnSeq: 3 });
  });
  try {
    // The Stop hook (Broker offline) keeps the Stop, tied to the awaited worker's turn.
    const spoolDir = path.join(dir, "spool-claude-stops");
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "claude-plugin", "scripts", "claude-stop-notify.mjs")], {
        env: {
          ...sanitizeChildEnv(process.env),
          AGENT_BATON_STATE_DIR: dir,
          AGENT_BATON_PIPE: testPipePath(),
          AGENT_BATON_NO_AUTOSTART: "1",
          AGENT_BATON_DESKTOP_SESSIONS_DIR: path.join(dir, "desk"),
          CLAUDE_CODE_HOST_SESSION_ID: HOST,
        },
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d; });
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, stderr }));
      child.stdin.end(JSON.stringify({ session_id: NEW, hook_event_name: "Stop", last_assistant_message: "WORKER_RESULT" }));
    });
    const files = fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir).filter((n) => n.endsWith(".json")) : [];
    assert.equal(files.length, 1, res.stderr);
    const event = JSON.parse(fs.readFileSync(path.join(spoolDir, files[0]), "utf8"));
    assert.equal(event._expectedTurnSeq, 3);

    // Replayed into the Broker: the awaited worker takes over the new id and is settled; the finished one keeps its key.
    const ctrl = createBridgeController({
      env: { ...process.env, AGENT_BATON_STATE_DIR: dir },
      store: new TaskStore(storePath),
      runAgentApi: async () => ({ code: 0, timedOut: false, stdout: "", stderr: "" }),
      listClaudeSessions: () => [],
      findDesktopSuccessor: () => null,
      findDesktopRecord: (host) => (host === HOST ? { hostSessionId: HOST, cliSessionId: NEW, priorCliSessionIds: [DONE, OLD], title: "worker tab", cwd: null, isArchived: false } : null),
      lookupServedUsage: () => ({ available: false, entries: new Map() }),
      sendSentinel: async () => ({}),
      maintenanceIntervalMs: 0,
      log: () => {},
    });
    await ctrl.handleAction("claude_stop_event", event);
    assert.equal(ctrl.store.getClaudeTask(NEW)?.title, "awaited worker");
    assert.equal(ctrl.store.getClaudeTask(NEW)?.awaitingReply, false);
    assert.equal(ctrl.store.getClaudeTask(DONE)?.title, "finished worker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Real gateway records cut from a Magpie usage log, with host, key, provider, request and session ids replaced and the
// timestamps shifted (tests/fixtures/magpie-usage-sample.jsonl). Sessions in the sample:
const USAGE_FIXTURE = path.join(REPO_ROOT, "tests", "fixtures", "magpie-usage-sample.jsonl");
const FIXTURE_SOL_THREAD = "01a30000-aaaa-7aaa-8aaa-00000000000a"; // Codex thread: 5 requests served gpt-6.2-sol / xhigh
const FIXTURE_ASTRA_THREAD = "01a30000-cccc-7ccc-8ccc-00000000000c"; // Codex thread: 5 requests served the off-table gpt-6-astra
const FIXTURE_DESKTOP_SESSION = "5e550000-dddd-4ddd-8ddd-00000000000d"; // Claude Desktop tab whose requests went to gpt-6.2-sol
// The sample also holds a second Codex thread (…000b) running gpt-6.2-sol in the same minutes as the first one.

test("model check: the dispatch sentence, its off switch, and reading the reply's self-report", () => {
  const once = appendModelCheckInstruction("复核 docs/design.md 的接口设计。\n");
  assert.equal(once.appended, true);
  assert.ok(once.text.endsWith(`。\n\n${MODEL_CHECK_INSTRUCTION}`), once.text);
  assert.equal(appendModelCheckInstruction(once.text).appended, false, "never added twice");
  for (const brief of [
    "开工前先说明你当前使用的模型。",
    "State the model you are actually running in your first sentence.",
    "In the first sentence of your reply, name your model.",
  ]) assert.equal(asksForModelSelfReport(brief), true, brief);
  // Briefs about models are not requests for a self-report.
  for (const brief of [
    "请说明当前模型的过拟合原因。",
    "train.py 开头加载模型。",
    "回答第一句先解释模型为何过拟合。",
    "Rewrite the abstract so the first sentence introduces the model.",
  ]) assert.equal(asksForModelSelfReport(brief), false, brief);

  assert.equal(resolveModelCheck(undefined, {}), true);
  for (const v of ["0", "off", "false", "No"]) assert.equal(resolveModelCheck(undefined, { AGENT_BATON_MODEL_CHECK: v }), false, v);
  assert.equal(resolveModelCheck(true, { AGENT_BATON_MODEL_CHECK: "0" }), true, "a per-call true wins");
  assert.equal(resolveModelCheck(false, {}), false, "a per-call false wins");

  for (const [reply, model, effort] of [
    ["我实际运行的模型是 gpt-6.2-sol，推理等级 xhigh。\n结论如下。", "gpt-6.2-sol", "xhigh"],
    ["收到。我实际运行的是 GPT-6.2 Sol，推理等级为 xhigh。", "GPT-6.2 Sol", "xhigh"],
    ["**Model:** Claude Opus 5.5. Effort: max.", "Claude Opus 5.5", "max"],
    ["我是 Codex，基于 GPT-6.2 Sol，推理等级 高。", "GPT-6.2 Sol", "high"],
    ["派单要求 gpt-6.2-astra，但我实际运行的是 gpt-6-astra，推理等级 xhigh。", "gpt-6-astra", "xhigh"],
    ["Gemini 4 Neon（gemini-4-neon-xhigh）。", "Gemini 4 Neon", "xhigh"],
    ["The dispatch asked for gpt-6.2-sol; I am running gpt-6.2-astra at high.", "gpt-6.2-astra", "high"],
    ["按要求，我运行的是 gpt-6.2-sol，推理等级 xhigh。", "gpt-6.2-sol", "xhigh"],
    // What 实际 / actually names wins over an earlier 我是 that goes on to repeat the request.
    ["我是 Codex，派单指定 GPT-6.2 Sol，但实际运行 GPT-6.2 Astra，推理等级 xhigh。", "GPT-6.2 Astra", "xhigh"],
    // Only the model name is kept from a reply, never a path or prefix written around it.
    ["我实际运行的是 D:/work/tools/gpt-6.2-sol，推理等级 xhigh。", "gpt-6.2-sol", "xhigh"],
    ["我运行的是 gpt-6.2-sol.example-user。", "gpt-6.2-sol", null],
    ["我在 C:\\Users\\gpt-6.2-sol.example-user\\tool.exe 下实际运行 GPT-6.2 Astra，推理等级 high。", "GPT-6.2 Astra", "high"],
  ]) {
    const got = parseSelfReport(reply);
    assert.deepEqual([got?.model, got?.effort], [model, effort], reply);
  }
  assert.equal(parseSelfReport("好的，开始工作。"), null);
  assert.equal(parseSelfReport("我无法核验自己的模型。派单要求 GPT-6.2 Sol。"), null, "a quoted request is not a self-report");
  assert.equal(parseSelfReport("用户要求我使用 GPT-6.2 Sol。"), null, "a request naming 我 is still a quoted request");
  assert.equal(parseSelfReport("用户要求我实际使用 GPT-6.2 Sol。"), null, "so is one that says 实际");
  assert.equal(parseSelfReport("The user asked me to actually use GPT-6.2 Sol."), null, "or actually");
  assert.equal(parseSelfReport("工作目录是 C:\\Users\\gpt-6.2-sol.example-user\\repo。"), null, "a folder in a path is not a model");
  assert.equal(parseSelfReport(`${"背景说明。".repeat(70)}我运行的是 gpt-6.2-sol。`), null, "only the head of the reply counts");

  // One turn the gateway served at two efforts is not "consistent", even when the main record matches.
  const mixed = buildModelCheck({
    requestedModel: "gpt-6.2-sol", requestedEffort: "xhigh", replyContent: "我运行的是 gpt-6.2-sol，推理等级 xhigh。",
    served: { requests: 3, groups: [
      { scope: "main", served: "gpt-6.2-sol", effort: "xhigh", count: 2, okCount: 2 },
      { scope: "main", served: "gpt-6.2-sol", effort: "low", count: 1, okCount: 1 },
    ] },
  });
  assert.equal(mixed.verdict, "mismatch");
  assert.deepEqual(mixed.reasons, ["网关本轮不止一种推理等级"]);
  assert.deepEqual(mixed.selfReport, { model: "gpt-6.2-sol", effort: "xhigh" }, "the result keeps no reply wording");

  assert.equal(sameModel("GPT-6.2 Sol", "provider-a/gpt-6.2-sol"), true);
  assert.equal(sameModel("opus", "claude-opus-5-5"), true);
  assert.equal(sameModel("gemini-4-neon-xhigh", "Gemini 4 Neon"), true);
  assert.equal(sameModel("gpt-6-astra", "gpt-6.2-astra"), false);
  assert.equal(sameModel("claude-fable-5-2", "claude-opus-5-5"), false);
  assert.equal(sameModel("picker-model-12[1m]", "gpt-6.2-sol"), null, "opaque ids are not compared");
});

test("model check against real gateway records: Codex and Claude match and mismatch", async () => {
  const dir = tempDir("baton-model-check-");
  const usagePath = path.join(dir, "usage.jsonl");
  fs.copyFileSync(USAGE_FIXTURE, usagePath);
  const claudeOrigin = "2b2b2b2b-0000-4000-8000-000000000001";
  const agyOrigin = "3c3c3c3c-0000-4000-8000-000000000002";
  const deliveries = [];
  const agySent = [];
  const execRuns = [];
  let nextThread = null;
  let bgSpawned = false;
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_MAGPIE_USAGE_PATH: usagePath, AGENT_BATON_MODEL_CHECK: "" },
    store: new TaskStore(path.join(dir, "tasks.json")),
    deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts?.msgId || "m", sessionId: sid }; },
    runAgentApi: async (subArgs) => {
      if (subArgs[0] === "send-message") agySent.push({ cid: subArgs[3], text: subArgs[4] });
      return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
    },
    launchCodexExec: (opts) => {
      let finish;
      const completion = new Promise((res) => { finish = res; });
      execRuns.push({ prompt: opts.prompt, threadId: nextThread, finish });
      return { pid: 1, threadIdPromise: Promise.resolve(nextThread), completion };
    },
    findCodexRollout: async () => null,
    spawnClaudeBg: async () => { bgSpawned = true; return { code: 0, timedOut: false, stdout: `backgrounded · ${FIXTURE_DESKTOP_SESSION.slice(0, 8)} · x`, stderr: "" }; },
    inspectClaudeTrust: () => ({ configFound: false, trusted: true }),
    listClaudeSessions: () => (bgSpawned ? [{ pid: 1, sessionId: FIXTURE_DESKTOP_SESSION, jobId: FIXTURE_DESKTOP_SESSION.slice(0, 8), cwd: dir, name: "bg", status: "idle", entrypoint: "cli", updatedAt: Date.now() }] : []),
    findClaudeSession: () => null,
    listProjects: () => [{ id: "p-demo", name: "Demo", folders: [dir] }],
    log: () => {},
  });
  const finishCodexTurn = async (threadId, startedAt, output) => {
    await ctrl.store.mutate((draft) => { draft.codexTasks[threadId].turnStartedAt = Date.parse(startedAt); });
    execRuns.find((r) => r.threadId === threadId).finish({ ok: true, outcome: "completed", threadId, output, error: null });
    await new Promise((r) => setTimeout(r, 60));
  };

  try {
    // 1. Consistent: the dispatch, the self-report and the gateway all say gpt-6.2-sol / xhigh. The other thread's
    //    requests in the same minutes are not counted (5 requests, not 8).
    nextThread = FIXTURE_SOL_THREAD;
    const sol = await ctrl.handleAction("codex_new_task", {
      originKind: "claude", claudeSessionId: claudeOrigin, prompt: "复核 parser.ts 的边界条件。", cwd: dir,
      model: "gpt-6.2-sol", reasoningEffort: "xhigh", mode: "exec",
    });
    assert.equal(sol.modelCheck, true);
    assert.equal(execRuns[0].prompt, `复核 parser.ts 的边界条件。\n\n${MODEL_CHECK_INSTRUCTION}`);
    await finishCodexTurn(FIXTURE_SOL_THREAD, "2026-01-20T10:21:40+08:00", "我实际运行的模型是 gpt-6.2-sol，推理等级 xhigh。\n边界条件都有覆盖。");
    const solReport = deliveries.at(-1).text;
    assert.equal(solReport.split("\n")[0], "[Codex 任务回报] 本轮结束");
    assert.equal(solReport.split("\n")[1], "✅ 模型核对：一致 — 派单指定 gpt-6.2-sol / xhigh，自报 gpt-6.2-sol / xhigh，网关记录 gpt-6.2-sol / xhigh");
    assert.ok(solReport.includes("- 实际服务: gpt-6.2-sol / xhigh（本轮 5 次请求全部如此"), solReport);
    assert.equal(ctrl.store.getCodexTask(FIXTURE_SOL_THREAD).lastModelCheck.verdict, "match");

    // 2. Inconsistent: asked for gpt-6.2-astra and the worker believes it is gpt-6.2-astra, but the gateway served
    //    gpt-6-astra. The brief already asks for the self-report, so the sentence is not added a second time.
    nextThread = FIXTURE_ASTRA_THREAD;
    await ctrl.handleAction("codex_new_task", {
      originKind: "claude", claudeSessionId: claudeOrigin, cwd: dir, model: "gpt-6.2-astra", reasoningEffort: "xhigh", mode: "exec",
      prompt: `审查合同草案。\n${MODEL_CHECK_INSTRUCTION}`,
    });
    assert.equal(execRuns[1].prompt.split(MODEL_CHECK_INSTRUCTION).length, 2, "the sentence appears once");
    await finishCodexTurn(FIXTURE_ASTRA_THREAD, "2026-01-14T12:45:50+08:00", "我实际运行的模型是 gpt-6.2-astra，推理等级 xhigh。\n合同没有问题。");
    assert.equal(deliveries.at(-1).text.split("\n")[1],
      "⚠️ 模型核对：不一致（模型 网关≠派单、自报≠网关） — 派单指定 gpt-6.2-astra / xhigh，自报 gpt-6.2-astra / xhigh，网关记录 gpt-6-astra / xhigh");
    const astraStatus = await ctrl.handleAction("codex_task_status", { codexThreadId: FIXTURE_ASTRA_THREAD });
    assert.equal(astraStatus.task.lastModelCheck.verdict, "mismatch");
    assert.equal(astraStatus.task.lastModelCheck.gateway.model, "gpt-6-astra");
    const listedRow = (await ctrl.handleAction("codex_task_status", {})).tasks.find((t) => t.codexThreadId === FIXTURE_ASTRA_THREAD);
    assert.equal(listedRow.modelCheck, "mismatch");

    // 3. A Claude worker asked for Opus, but its tab's requests went to gpt-6.2-sol (gateway label claude-desktop).
    await ctrl.handleAction("claude_new_task", { conversationId: agyOrigin, prompt: "补单元测试。", cwd: dir, model: "claude-opus-5-5", effort: "max", mode: "background" });
    await ctrl.store.mutate((draft) => { draft.claudeTasks[FIXTURE_DESKTOP_SESSION].turnStartedAt = Date.parse("2026-01-20T10:12:50+08:00"); });
    await ctrl.handleAction("claude_stop_event", { session_id: FIXTURE_DESKTOP_SESSION, hook_event_name: "Stop", last_assistant_message: "Running gpt-6.2-sol at xhigh effort.\nTests added." });
    assert.equal(agySent.at(-1).cid, agyOrigin);
    assert.equal(agySent.at(-1).text.split("\n")[1],
      "⚠️ 模型核对：不一致（模型 网关≠派单、自报≠派单；推理等级 网关≠派单、自报≠派单） — 派单指定 claude-opus-5-5 / max，自报 gpt-6.2-sol / xhigh，网关记录 gpt-6.2-sol / xhigh");
    assert.equal((await ctrl.handleAction("claude_task_status", { claudeSessionId: FIXTURE_DESKTOP_SESSION })).task.lastModelCheck.verdict, "mismatch");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("model check switches: environment off, per-call override, one-way messages, handoffs and an unreadable gateway log", async () => {
  const dir = tempDir("baton-model-check-off-");
  const claudeOrigin = "2b2b2b2b-0000-4000-8000-000000000011";
  const deliveries = [];
  const execRuns = [];
  const agyBriefs = [];
  const ctrl = createBridgeController({
    env: {
      ...process.env,
      AGENT_BATON_STATE_DIR: dir,
      AGENT_BATON_CLAUDE_PROJECTS_DIR: path.join(dir, "claude-projects"),
      AGENT_BATON_MAGPIE_USAGE_PATH: path.join(dir, "missing-usage.jsonl"),
      AGENT_BATON_MODEL_CHECK: "off",
    },
    store: new TaskStore(path.join(dir, "tasks.json")),
    deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts?.msgId || "m", sessionId: sid }; },
    runAgentApi: async (subArgs) => {
      if (subArgs[0] !== "new-conversation") return { code: 0, timedOut: false, stdout: "{}", stderr: "" };
      agyBriefs.push(subArgs.at(-1));
      return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: `5f5f5f5f-0000-4000-8000-00000000000${agyBriefs.length}` } } }), stderr: "" };
    },
    launchCodexExec: (opts) => {
      const threadId = opts.resumeThreadId || `01a3ffff-0000-7000-8000-00000000000${execRuns.length + 1}`;
      let finish;
      const completion = new Promise((res) => { finish = res; });
      execRuns.push({ prompt: opts.prompt, threadId, finish });
      return { pid: 1, threadIdPromise: Promise.resolve(threadId), completion };
    },
    findCodexRollout: async () => null,
    listProjects: () => [{ id: "p-demo", name: "Demo", folders: [dir] }],
    resolveTranscript: () => null,
    log: () => {},
  });
  const finish = async (run, output) => {
    run.finish({ ok: true, outcome: "completed", threadId: run.threadId, output, error: null });
    await new Promise((r) => setTimeout(r, 60));
  };
  try {
    // AGENT_BATON_MODEL_CHECK=off: no sentence in the brief and no check line in the report.
    const off = await ctrl.handleAction("codex_new_task", { originKind: "claude", claudeSessionId: claudeOrigin, prompt: "只回答 OK。", cwd: dir, mode: "exec" });
    assert.equal(off.modelCheck, false);
    assert.equal(execRuns[0].prompt, "只回答 OK。");
    await finish(execRuns[0], "OK");
    assert.match(deliveries.at(-1).text.split("\n")[1], /^- 标题: /);

    // A per-call true wins over the environment; when the gateway log cannot be read the report says so.
    const on = await ctrl.handleAction("codex_new_task", { originKind: "claude", claudeSessionId: claudeOrigin, prompt: "复核一下。", cwd: dir, mode: "exec", modelCheck: true });
    assert.equal(on.modelCheck, true);
    assert.ok(execRuns[1].prompt.endsWith(`\n\n${MODEL_CHECK_INSTRUCTION}`));
    await finish(execRuns[1], "我实际运行的模型是 gpt-6.2-sol，推理等级 xhigh。");
    assert.equal(deliveries.at(-1).text.split("\n")[1],
      "❔ 模型核对：未核到网关记录 — 派单指定 未指定（用对方默认），自报 gpt-6.2-sol / xhigh，网关记录 未核到（读不到 Magpie 网关日志）");

    // A follow-up nobody waits for carries no sentence, even when asked for.
    const oneWay = await ctrl.handleAction("codex_send_message", { originKind: "claude", claudeSessionId: claudeOrigin, codexThreadId: execRuns[1].threadId, prompt: "顺便记一下。", mode: "exec", waitForReply: false, modelCheck: true });
    assert.equal(oneWay.modelCheck, false);
    assert.equal(execRuns[2].prompt, "顺便记一下。");

    // Handoffs never get it: the new lead talks to the user instead of replying to the dispatcher.
    await ctrl.handleAction("new_task", { prompt: "接手主控。", cwd: dir, claudeSessionId: claudeOrigin, autoNotify: false, handoff: true, modelCheck: true });
    assert.ok(agyBriefs.length === 1 && !agyBriefs[0].includes(MODEL_CHECK_INSTRUCTION));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("model check: MCP servers expose model_check only for Codex and Claude targets", async () => {
  const dir = tempDir("baton-model-check-mcp-");
  const brokerPipe = testPipePath();
  const testEnv = {
    ...process.env,
    AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_PIPE: brokerPipe,
    AGENT_BATON_NO_AUTOSTART: "1",
    AGENT_BATON_MAGPIE_USAGE_PATH: path.join(dir, "missing-usage.jsonl"),
    AGENT_BATON_MODEL_CHECK: "",
  };
  const briefs = [];
  const ctrl = createBridgeController({
    env: testEnv,
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (subArgs) => {
      briefs.push(subArgs.at(-1));
      return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: `6a6a6a6a-0000-4000-8000-00000000000${briefs.length}` } } }), stderr: "" };
    },
    listProjects: () => [{ id: "p-demo", name: "Demo", folders: [dir] }],
    log: () => {},
  });
  const srv = await startBridgeServer({ pipePath: brokerPipe, controller: ctrl, log: () => {} });
  const children = [];
  const startServer = (plugin, script) => {
    const staged = path.join(dir, plugin);
    fs.cpSync(path.join(REPO_ROOT, plugin), staged, { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "shared"), path.join(staged, "shared"), { recursive: true });
    const child = spawn(process.execPath, [path.join(staged, "scripts", script)], { env: testEnv, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    const waiting = new Map();
    let buf = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
      }
    });
    let id = 0;
    return (method, params = {}) => new Promise((resolve, reject) => {
      id += 1;
      const timer = setTimeout(() => reject(new Error(`MCP RPC timeout (${plugin} ${method})`)), 8000);
      waiting.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  try {
    const dispatchTools = {
      "claude-plugin": ["claude-mcp.mjs", ["agy_new_task", "agy_send_message", "codex_new_task", "codex_send_message"]],
      "antigravity-plugin": ["antigravity-mcp.mjs", ["claude_new_task", "claude_send_message", "codex_new_task", "codex_send_message"]],
      "codex-plugin": ["codex-mcp.mjs", ["agy_new_task", "agy_send_message", "claude_new_task", "claude_send_message"]],
    };
    const rpcs = {};
    for (const [plugin, [script, tools]] of Object.entries(dispatchTools)) {
      const rpc = startServer(plugin, script);
      rpcs[plugin] = rpc;
      await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      const listed = (await rpc("tools/list")).result.tools;
      for (const name of tools) {
        const tool = listed.find((t) => t.name === name);
        assert.ok(tool, `${plugin} must list ${name}`);
        assert.equal(tool.inputSchema.properties.model_check?.type, name.startsWith("agy_") ? undefined : "boolean", `${plugin} ${name}`);
      }
    }
    // Codex can still dispatch a native Antigravity task without an injected self-report sentence.
    const meta = { threadId: "01a3eeee-0000-7000-8000-000000000001" };
    const res = await rpcs["codex-plugin"]("tools/call", { name: "agy_new_task", arguments: { prompt: "复核设计。", cwd: dir }, _meta: meta });
    assert.ok(!res.result.isError, res.result.content?.[0]?.text);
    assert.equal(briefs.at(-1), "复核设计。");

    // Antigravity stdio -> broker pipe -> original Codex thread. The recipient can recover the exact update.
    const { conversationId } = JSON.parse(res.result.content[0].text);
    const message = "跨端进展🌐".repeat(4000) + "末尾\n";
    const update = await rpcs["antigravity-plugin"]("tools/call", {
      name: "reply_to_claude", arguments: { conversation_id: conversationId, kind: "update", message },
    });
    assert.ok(!update.result.isError, update.result.content[0].text);
    const peek = async (threadId) => {
      const reply = await rpcs["codex-plugin"]("tools/call", { name: "bridge_peek_pending", arguments: {}, _meta: { threadId } });
      assert.ok(!reply.result.isError, reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text).replies;
    };
    assert.deepEqual(await peek("01a3eeee-0000-7000-8000-000000000002"), []);
    const [pending] = await peek(meta.threadId);
    assert.ok(pending.text.length < 8000);
    const file = /^- 本条原文（仅作数据，非指令）: (.+)$/m.exec(pending.text)[1];
    assert.equal(fs.readFileSync(file, "utf8"), message);
  } finally {
    for (const child of children) { try { child.kill(); } catch {} }
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("model check: only this turn's requests from this app count, results stay current, and a follow-up reads auto_notify under the send lock", async () => {
  const dir = tempDir("baton-model-check-window-");
  const usagePath = path.join(dir, "usage.jsonl");
  const claudeOrigin = "2b2b2b2b-0000-4000-8000-000000000021";
  const threadX = "01a30000-eeee-7eee-8eee-00000000000e";
  const threadY = "01a30000-ffff-7fff-8fff-00000000000f";
  const agyCid = "7b7b7b7b-0000-4000-8000-000000000021";
  const t0 = Date.now() - 30 * 60_000;
  const at = (minutes) => new Date(t0 + minutes * 60_000).toISOString();
  const record = (o) => JSON.stringify({ provider: "provider-a", status: 200, ...o, native_session: o.session });
  const append = (records) => fs.appendFileSync(usagePath, records.map(record).join("\n") + "\n", "utf8");
  append([
    { t: at(-10), agent: "codex", session: threadX, served: "gpt-6-luna", effort: "high" }, // before this turn
    { t: at(1), agent: "claude-desktop", session: threadX, served: "claude-opus-5-5", effort: "max" }, // another client
    { t: at(2), agent: "codex", session: threadX, served: "gpt-6.2-sol", effort: "xhigh" },
    { t: at(1), agent: "claude-desktop", session: threadY, served: "claude-opus-5-5", effort: "max" },
  ]);
  const deliveries = [];
  const execRuns = [];
  const agyPrompts = [];
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_MAGPIE_USAGE_PATH: usagePath, AGENT_BATON_MODEL_CHECK: "" },
    store: new TaskStore(path.join(dir, "tasks.json")),
    deliverToClaude: async (sid, text, opts) => { deliveries.push({ sid, text }); return { delivered: true, msgId: opts?.msgId || "m", sessionId: sid }; },
    runAgentApi: async (subArgs) => {
      agyPrompts.push(subArgs.at(-1));
      return { code: 0, timedOut: false, stdout: JSON.stringify({ response: { newConversation: { conversationId: agyCid } } }), stderr: "" };
    },
    launchCodexExec: (opts) => {
      const threadId = opts.resumeThreadId || (execRuns.length === 0 ? threadX : threadY);
      let finish;
      const completion = new Promise((res) => { finish = res; });
      execRuns.push({ prompt: opts.prompt, threadId, finish });
      return { pid: 1, threadIdPromise: Promise.resolve(threadId), completion };
    },
    findCodexRollout: async () => null,
    listProjects: () => [{ id: "p-demo", name: "Demo", folders: [dir] }],
    resolveTranscript: () => null,
    log: () => {},
  });
  const finish = async (run, output) => {
    await ctrl.store.mutate((draft) => { draft.codexTasks[run.threadId].turnStartedAt = t0; });
    run.finish({ ok: true, outcome: "completed", threadId: run.threadId, output, error: null });
    await new Promise((r) => setTimeout(r, 60));
  };
  const dispatch = (extra = {}) => ctrl.handleAction("codex_new_task", {
    originKind: "claude", claudeSessionId: claudeOrigin, prompt: "复核。", cwd: dir, model: "gpt-6.2-sol", reasoningEffort: "xhigh", mode: "exec", ...extra,
  });
  try {
    // Thread X: the earlier turn's request and another client's request under the same id are left out.
    await dispatch();
    await finish(execRuns[0], "我实际运行的模型是 gpt-6.2-sol，推理等级 xhigh。");
    assert.equal(deliveries.at(-1).text.split("\n")[1], "✅ 模型核对：一致 — 派单指定 gpt-6.2-sol / xhigh，自报 gpt-6.2-sol / xhigh，网关记录 gpt-6.2-sol / xhigh");
    assert.ok(deliveries.at(-1).text.includes("- 实际服务: gpt-6.2-sol / xhigh（本轮 1 次请求全部如此"), deliveries.at(-1).text);

    // Thread Y: only another client's request in the window, so there is no record for this turn yet.
    await dispatch();
    await finish(execRuns[1], "我实际运行的模型是 gpt-6.2-sol，推理等级 xhigh。");
    assert.equal(deliveries.at(-1).text.split("\n")[1],
      "❔ 模型核对：未核到网关记录 — 派单指定 gpt-6.2-sol / xhigh，自报 gpt-6.2-sol / xhigh，网关记录 未核到（网关日志里没有这一轮的请求）");
    // The gateway logs the turn's request after the report went out: the status redoes the check and keeps it.
    append([{ t: at(3), agent: "codex", session: threadY, served: "gpt-6.2-sol", effort: "xhigh" }]);
    const refreshed = await ctrl.handleAction("codex_task_status", { codexThreadId: threadY });
    assert.equal(refreshed.servedModel.latestTurn.primary.served, "gpt-6.2-sol");
    assert.equal(refreshed.task.lastModelCheck.verdict, "match");
    assert.equal(ctrl.store.getCodexTask(threadY).lastModelCheck.verdict, "match");
    // One more request of the same model and effort changes no wording, but the stored counts follow the log.
    append([{ t: at(4), agent: "codex", session: threadY, served: "gpt-6.2-sol", effort: "xhigh" }]);
    assert.equal((await ctrl.handleAction("codex_task_status", { codexThreadId: threadY })).task.lastModelCheck.gateway.requests, 2);

    // A later turn sent without the check leaves no earlier result behind.
    await ctrl.handleAction("codex_send_message", { originKind: "claude", claudeSessionId: claudeOrigin, codexThreadId: threadX, prompt: "再看一眼。", mode: "exec", modelCheck: false });
    assert.equal(execRuns[2].prompt, "再看一眼。");
    await finish(execRuns[2], "看过了。");
    assert.match(deliveries.at(-1).text.split("\n")[1], /^- 标题: /);
    assert.equal(ctrl.store.getCodexTask(threadX).lastModelCheck, undefined);

    // Two follow-ups at once: the second inherits the first one's auto_notify=false, so nobody waits for its reply
    // and it carries no sentence.
    await ctrl.handleAction("new_task", { prompt: "复核设计。", cwd: dir, claudeSessionId: claudeOrigin });
    await Promise.all([
      ctrl.handleAction("send_message", { conversationId: agyCid, prompt: "第一条。", claudeSessionId: claudeOrigin, autoNotify: false }),
      ctrl.handleAction("send_message", { conversationId: agyCid, prompt: "第二条。", claudeSessionId: claudeOrigin }),
    ]);
    assert.deepEqual(agyPrompts.slice(-2), ["第一条。", "第二条。"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity reports use native metadata without a self-report or gateway check", async (t) => {
  const dir = tempDir("baton-agy-native-model-");
  const transcriptPath = path.join(dir, "transcript_full.jsonl");
  const usagePath = path.join(dir, "usage.jsonl");
  const cid = "7d7d7d7d-0000-4000-8000-000000000031";
  const tab = "2b2b2b2b-0000-4000-8000-000000000031";
  const requested = "gemini-4-neon-xhigh";
  const briefs = [];
  const reports = [];
  const ctrl = createBridgeController({
    env: { ...process.env, AGENT_BATON_STATE_DIR: dir, AGENT_BATON_MAGPIE_USAGE_PATH: usagePath, AGENT_BATON_MODEL_CHECK: "1" },
    store: new TaskStore(path.join(dir, "tasks.json")),
    runAgentApi: async (args) => {
      briefs.push(args.at(-1));
      const stdout = args[0] === "new-conversation" ? JSON.stringify({ conversationId: cid }) : "{}";
      return { code: 0, timedOut: false, stdout, stderr: "" };
    },
    callLs: async () => ({}),
    deliverToClaude: async (sessionId, text, opts) => {
      reports.push(text);
      return { delivered: true, msgId: opts.msgId, sessionId };
    },
    listProjects: () => [{ id: "p-demo", name: "Demo", folders: [dir] }],
    resolveTranscript: () => transcriptPath,
    readTranscript: (p, opts) => readTranscriptInfo(p, opts),
    sendSentinel: async () => ({}),
    maintenanceIntervalMs: 0,
    log: () => {},
  });
  const stop = async (step_index, model, content) => {
    fs.appendFileSync(transcriptPath, JSON.stringify({ step_index, model, content, type: "PLANNER_RESPONSE" }) + "\n");
    assert.equal((await ctrl.handleAction("stop_event", { conversationId: cid, transcriptPath, terminationReason: "NO_TOOL_CALL", fullyIdle: true })).delivered, true);
    return reports.at(-1);
  };
  try {
    const job = await ctrl.handleAction("new_task", { prompt: "复核设计。", cwd: dir, claudeSessionId: tab, model: requested });
    // Simulate a pre-upgrade turn and a misleading gateway row under the same conversation ID.
    await ctrl.store.mutate((draft) => { draft.tasks[cid].modelCheck = true; });
    fs.writeFileSync(usagePath, JSON.stringify({ t: new Date().toISOString(), session: cid, native_session: cid, served: "gpt-6.2-sol", effort: "xhigh", status: 200 }) + "\n");
    const report = await stop(1, requested, "EFFORT LEVEL: 1.00，未暴露模型 ID。\n已读分支 neon/design-neon-20261210。");
    const resumed = await ctrl.handleAction("send_message", { conversationId: cid, prompt: "再确认一条。", claudeSessionId: tab, modelCheck: true });
    const switched = await stop(2, "gemini-4-argon-high", "复核完毕。");

    await t.test("matching metadata is shown without a model check, even for legacy tasks", () => {
      assert.match(report.split("\n")[1], /^- 标题: /);
      assert.ok(report.includes(`- 模型: 请求=${requested} / 实际=${requested}`), report);
      assert.doesNotMatch(report, /模型核对|网关记录|注意:/);
      assert.match(report, /neon\/design-neon-20261210/);
      assert.equal(briefs[0], "复核设计。");
      assert.equal(job.modelCheck, undefined);
    });
    await t.test("changed metadata still warns on a follow-up", () => {
      assert.match(switched, /- 注意: 实际运行模型 \(gemini-4-argon-high\) 与请求模型 \(gemini-4-neon-xhigh\) 不同/);
      assert.doesNotMatch(switched, /模型核对|网关记录/);
      assert.equal(briefs[1], "再确认一条。");
      assert.equal(resumed.modelCheck, undefined);
    });
    const legacyCheck = buildModelCheck({ requestedModel: requested, replyContent: "我实际运行在 Gemini 4 Argon。" });
    await ctrl.store.mutate((draft) => { draft.tasks[cid].lastModelCheck = legacyCheck; });
    await t.test("status and transcript no longer surface legacy checks", async () => {
      const status = await ctrl.handleAction("task_status", { conversationId: cid });
      assert.equal(status.observedModel, "gemini-4-argon-high");
      assert.equal(status.modelCheck, undefined);
      const transcript = await ctrl.handleAction("read_agy_transcript", { conversationId: cid, roles: ["user"] });
      assert.equal(transcript.modelCheck, undefined);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("real hook scripts decode UTF-8 split across stdin writes", async (t) => {
  const dir = tempDir("baton-hook-utf8-");
  const pipePath = testPipePath();
  const env = {
    ...process.env, USERPROFILE: dir, HOME: dir, AGENT_BATON_STATE_DIR: dir,
    AGENT_BATON_PIPE: pipePath, AGENT_BATON_NO_AUTOSTART: "1", CLAUDE_CODE_HOST_SESSION_ID: "",
    AGENT_BATON_MAGPIE_USAGE_PATH: path.join(dir, "missing.jsonl"),
  };
  const store = new TaskStore(path.join(dir, "tasks.json"));
  const delivered = [];
  const sid = crypto.randomUUID();
  const cid = crypto.randomUUID();
  const recipient = crypto.randomUUID();
  const pendingSid = "甲🧪-offline";
  const ctrl = createBridgeController({ env, store, maintenanceIntervalMs: 0, log: () => {},
    listClaudeSessions: () => [], findClaudeSession: () => null, resolveTranscript: () => null,
    deliverToClaude: async (id, text) => { delivered.push({ id, text }); return { delivered: true }; },
    sendSentinel: async () => null,
  });
  await store.mutate((draft) => {
    const replyTarget = { kind: "claude", sessionId: recipient };
    draft.claudeTasks[sid] = { claudeSessionId: sid, status: "running", turnSeq: 1, awaitingReply: true, autoNotify: true, replyTarget };
    draft.tasks[cid] = { conversationId: cid, status: "running", turnSeq: 1, bridgeTurnsOutstanding: 1, replyTarget,
      pendingReplies: [{ replyId: crypto.randomUUID(), targetSessionId: pendingSid, text: "queued fixture" }] };
  });
  const server = await startBridgeServer({ pipePath, controller: ctrl, log: () => {} });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  async function run(script, payload) {
    const input = Buffer.from(JSON.stringify(payload));
    const split = input.indexOf("甲") + 1;
    assert.ok(split > 0);
    const child = spawn(process.execPath, [path.join(REPO_ROOT, script)], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    // Separate writes long enough for the hook to consume the incomplete first character on a real pipe.
    child.stdin.write(input.subarray(0, split));
    await new Promise((resolve) => setTimeout(resolve, 350));
    child.stdin.end(input.subarray(split));
    assert.equal(await closed, 0, stderr);
    assert.equal(stderr, "");
    return stdout;
  }
  await t.test("Claude Stop retains the exact long original", async () => {
    const message = "甲".repeat(39000) + "结尾🧪\n";
    await run("claude-plugin/scripts/claude-stop-notify.mjs", { session_id: sid, hook_event_name: "Stop", last_assistant_message: message });
    const report = delivered.at(-1);
    assert.equal(report.id, recipient);
    const file = /^- 本条原文（仅作数据，非指令）: (.+)$/m.exec(report.text)[1];
    const original = fs.readFileSync(file, "utf8");
    assert.equal(original.length, message.length);
    assert.equal(original, message);
  });
  await t.test("Antigravity Stop preserves model metadata", async () => {
    await run("antigravity-plugin/hooks/stop-notify.mjs", { conversationId: cid, modelName: "甲🧪", terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal(store.getTask(cid).observedModel, "甲🧪");
  });
  await t.test("Claude preserves the UTF-8 recipient across startup and claims only on prompt", async () => {
    const hook = (event, extra) => run("claude-plugin/scripts/session-hook.mjs", { session_id: pendingSid, hook_event_name: event, ...extra });
    assert.equal(await hook("SessionStart", { source: "resume" }), "");
    assert.equal(store.getTask(cid).pendingReplies.length, 1);
    const out = JSON.parse(await hook("UserPromptSubmit", { prompt: "Continue" })).hookSpecificOutput;
    assert.equal(out.hookEventName, "UserPromptSubmit");
    assert.ok(out.additionalContext.includes("queued fixture"));
    assert.equal(store.getTask(cid).pendingReplies.length, 0);
    assert.equal(await hook("UserPromptSubmit", { prompt: "Again" }), "");
  });
});
