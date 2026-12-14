---
name: claude-dispatch
description: Dispatch a task or message from Antigravity Desktop to Claude Desktop (existing live session, new desktop tab via relay, or official `claude --bg` background session) and automatically receive Claude's reply back in this Antigravity conversation.
---

# Dispatching Tasks to Claude Desktop (`agent-baton`)

Use the `agent-baton_baton` MCP tools to send work to Claude Desktop and receive its final answer automatically via Claude's `Stop` hook.

## Workflow

1. **Always pass your current `conversation_id`** (from `<user_information>` Conversation ID) so Claude's reply routes back to this exact Antigravity conversation.
2. **Talk to an existing live Claude Desktop session**:
   - Call `claude_list_sessions` to discover live sessions and their titles/directories.
   - Call `claude_send_message({ conversation_id, claude_session_id, prompt })` to wake that Claude session and send your request.
3. **Start a brand-new Claude conversation (subagent vs main-controller handoff)**:
   - **Subagent task** (returns result to this Antigravity conversation): call `claude_new_task({ conversation_id, prompt, cwd, title, mode, model, effort })`:
     - `mode: "auto"` (default): relays through the user's **dedicated relay tab** (set on the Claude side with `bridge_relay_tab`) when it is live, creating a visible sidebar tab via `start_session`; otherwise it runs `background` (`claude --bg`). A relay request lands in someone's tab and costs that tab a turn, so `auto` never picks an arbitrary working tab.
     - Background sessions do not show up in the Claude Desktop sidebar by themselves: the user imports them (sidebar import entry). The import gives the session a new ID; the bridge follows it, so replies still arrive. Tell the user this when you report the dispatch (the result's `visibility` field says it).
     - Reuse the known session ID for follow-ups. For new tasks, choose `visibility: "required"` for important work, `"preferred"` for ordinary Claude work or `"background"` for routine jobs. Do not combine with an incompatible `mode`. Report any `fallbackReason`. Handoffs require a visible session by default.
     - `mode: "desktop_relay"`: only a registered relay or an explicitly selected `relay_session_id` may launch. Do not pick an unrelated idle tab. `exclude_relay_session_ids` accepts UUIDs or host IDs. Check `claude_task_status({ relay_id })`: `awaiting_confirmation` is not a bound session, and `completed` is not a `returned` receipt.
     - Only for an unsent manual draft, use `bridge_desktop_draft({ target: "claude", prompt, cwd })`. Omit secrets. Use `open: true` only on request. The user checks the workspace and sends it; there is no task binding. Do not duplicate a pending dispatch.
     - **Claude Desktop tab hibernation**: `bridge_health` and `claude_list_sessions` report `claudeDesktopRunning` and `claudeDesktopHibernated`. Claude Desktop hibernates idle `claude.exe` workers, leaving `liveClaudeSessionsCount === 0` even while `Claude.exe` is open. Replies to a hibernated tab wait in the queue and are delivered within about a minute after the tab wakes; nothing is lost.
     - **Important — Trusted workspace root & `MEMORY.md`**: `claude --bg` checks exact-directory trust in `~/.claude.json` and Claude loads project `MEMORY.md` strictly by exact `cwd`. Call `read_project_memory({ cwd })` first: if `claudeWorkspaceTrust.trusted` is `false` while `trustedClaudeCwd` (e.g. `E:\Research` for `E:\Research\Project-Alpha`) is trusted and holds `MEMORY.md`, keep the target project as `cwd` and pass `allow_trusted_ancestor_cwd: true` rather than failing on an untrusted subdirectory.
   - **Main-controller handoff back to Claude** (e.g. after Claude quota resets): call **`handoff_to_claude({ conversation_id, cwd, title, handoff_file, summary, model, effort })`** instead of plain `claude_new_task`. It sets `auto_notify: false` (so Claude takes over directly with the user and never wakes this Antigravity conversation on Stop), passes the absolute path of the current handoff document + recent-turn previews + this conversation's raw log path + an exported full-conversation skeleton (every user input verbatim, your replies' prose) + a two-item checklist, and automatically transfers any active in-flight tasks.
     - Read the current handoff (`HANDOFF_NOW.md`, or `HANDOFF.md` only if absent) and the mapped `MEMORY.md` by absolute path through EOF, in sections if needed. A `read_project_memory` preview or conversation history is not a substitute.
     - If you do use `claude_new_task` for a handoff, the same appendix is added automatically when the title/brief says 主控/交棒/handoff (or pass `handoff: true`).
     - Before handing off, write this stage's lessons into the shared memory directory (`%USERPROFILE%\.claude\projects\<project key>\memory\`, where the key is the workspace path with `:` and `\` turned into `-`, e.g. `E--Research` for `E:\Research`) and keep submission hard limits and user decisions in the project `HANDOFF_NOW.md`'s fixed sections; the checklist asks the next controller to verify both.
   - **When the Claude quota is exhausted** (main control handed off to Antigravity): do **not** use a quota-exhausted Opus tab for `desktop_relay`. For new GPT workers, prefer `agy-powertools_external`, or use `claude_new_task(mode: "background", model: "provider/gpt-6.2-sol")` with a GPT model id your gateway serves to Claude Code. Existing online GPT child sessions in Claude Desktop can still be steered directly via `claude_send_message` with zero Claude quota usage.
4. **Multimodal attachments, task re-homing & remote sentinel**:
   - Pass `attachments: ["E:\\path\\to\\fig.png", ...]` on `claude_new_task`, `claude_send_message`, or `council_start` so Claude reads images/PDFs natively via `Read` (and Codex receives images natively via `-i`).
   - When handing main control back to a freshly replenished Claude session, call `rebind_tasks({ from_agy_conversation_id, to_claude_session_id })` to transfer any in-flight workers and queued replies seamlessly.
   - Use `bridge_notify_config` / `bridge_notify_test` to manage Windows Toast and Feishu (`lark-cli`) alerts, and `bridge_hygiene_overview` / `bridge_hygiene_cleanup` (ask user first!) for unified cross-desktop cleanup.
5. **Read prior Claude sessions cleanly**:
   - Use `claude_read_session({ claude_session_id, tail_turns })` to inspect recent turns of any Claude session (online or closed) without loading raw megabytes of tool outputs.
   - Use `bridge_health` to check sidecar status, notification flags, and pending delivery queues.
6. **Do NOT poll in a loop**:
   - Once dispatched, stop and let the user know. When Claude finishes its turn, Claude's `Stop` hook automatically sends `[Claude 任务回报] 本轮结束` back into this Antigravity conversation via `agentapi send-message --as-user`. "本轮结束" means the turn ended, not that the whole job is done: a `- 提示:` line says when Claude was still waiting on other work (a sub-session, a review, a background job).
   - The report's second line is the model check: the bridge asks Claude to state its running model and reasoning effort in its first sentence, and compares that with your dispatch and the gateway log (`✅ 一致`, `⚠️ 不一致（…）`, `❔ 未核到网关记录`, `ℹ️ 无从比对`). On ⚠️, tell the user which model actually answered before relying on the result. Pass `model_check: false` only when the reply's first line must stay machine-readable.
   - Turns the user drives directly in a conversation never report back to the dispatching side; only turns the bridge started do. If a relay request is not confirmed within 10 minutes you receive `[Claude 新会话未确认建立]`: check `claude_task_status({ relay_id })` and the original proposal first. Late binding is possible; never automatically duplicate or downgrade the request.
7. **Multi-turn anti-loop discipline**:
   - If you send an automated follow-up triggered solely by Claude's incoming reply (without new user input), pass `is_auto_followup: true`.
