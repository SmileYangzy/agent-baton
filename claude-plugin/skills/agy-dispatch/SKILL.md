---
name: agy-dispatch
description: Dispatch a complete, self-contained task from Claude Desktop to a native Antigravity Desktop conversation (defaulting to gemini-4-neon-xhigh), receive automatic completion replies, and manage archiving/cleanup after user confirmation.
---

# Dispatching Tasks to Antigravity Desktop (`agent-baton`)

Use the `baton` MCP tools to collaborate with Antigravity Desktop as an independent native agent (not a model proxy).

## Current Claude Session Context
- Session ID: `${CLAUDE_SESSION_ID}`

## Workflow

1. **Dispatch a new native Antigravity conversation** (`agy_new_task`):
   - Always pass `claude_session_id: "${CLAUDE_SESSION_ID}"` so completion replies return to this exact tab (even if multiple tabs share the same directory).
   - Project routing:
     - Default: pass `cwd` matching the target workspace (e.g. `D:\Work\MyApp` → Antigravity project `MyApp`; the bridge matches the folder to the project automatically).
     - Foldable pool: if the user prefers delegated Neon workers grouped in one foldable section, pass `project: "Claude-Workers"`.
   - Omit `model` to use the default `gemini-4-neon-xhigh`, or specify another Antigravity model ID / tier (`pro`, `flash`, etc.) if requested.
   - Give a concise, descriptive `title` so the user can recognize it immediately in Antigravity's sidebar.
   - Write a **self-contained `prompt`**: objective, relevant absolute file paths, constraints, and expected output format. Do **not** paste raw Claude conversation history or system prompts.

2. **Do NOT poll in a loop**:
   - Once `agy_new_task` returns a `conversationId`, stop and let the user know the task has been dispatched (citing the `conversationId` and title).
   - When Antigravity finishes, errors, or is canceled, its `Stop` hook automatically delivers the result (`[Antigravity 任务回报] 本轮结束`) back into this Claude session and wakes it up. If this tab is hibernated, the reply waits and is delivered about a minute after the tab wakes; if the tab was imported or switched models (new CLI session ID), the bridge follows it.
   - The report uses Antigravity metadata for the actual model and warns if it differs from the requested model. Native turns do not ask for a self-report or check the gateway.
   - Only turns the bridge started are reported back; when the user chats with the Antigravity conversation directly, nothing is sent here (errors still raise a Toast/Feishu alert).
   - Replies whose tab never comes back (archived, deleted): `bridge_pending_replies` lists them, and `bridge_pending_replies({ claim: true })` hands them to this tab with their full text.

3. **Follow up on an existing Antigravity conversation** (`agy_send_message`):
   - Reuse an existing active Antigravity conversation for follow-up questions in the same workstream instead of spawning redundant conversations.
   - Pass `conversation_id`, `prompt`, and `claude_session_id: "${CLAUDE_SESSION_ID}"`.
   - If you are sending an automated follow-up triggered solely by an incoming Antigravity reply (without new user input), set `is_auto_followup: true` to track consecutive automatic turns. There is no default Antigravity turn limit. Stop when the assigned work is complete.

3b. **Sidebar-visible Claude sessions for Antigravity / Codex** (`bridge_relay_tab`):
   - A live dedicated `bridge_relay_tab` or an explicitly selected relay can request a new sidebar session. Register an otherwise idle tab once with `action: "set"`; no polling is needed. Never use a working or main-controller tab. Handoffs require a visible session by default. Ordinary work may report a background fallback. A proposal is not a created session; wait for binding.

4. **One-click main-controller handoff & in-flight task re-homing**:
   - Update `HANDOFF_NOW.md` (use `HANDOFF.md` only if the former is absent) with current goals, decisions, next steps, and active child session IDs. Before handing off, write this stage's lessons into the shared memory directory and keep submission hard limits and user decisions in `HANDOFF_NOW.md`'s fixed sections — the brief's checklist asks the next controller to verify both.
   - Call `agy_handoff({ claude_session_id: "${CLAUDE_SESSION_ID}", handoff_file: "<abs path>", summary: "...", cwd: "..." })`: it opens a new Antigravity main conversation with `auto_notify: false`, passes the document’s absolute path and recent-turn previews, appends this session's raw log path, an exported full-conversation skeleton and the two-item handoff checklist, and automatically re-homes all in-flight tasks & queued replies so completing workers report directly to the new Antigravity main controller.
   - A plain `agy_new_task` whose title/brief says 主控/交棒/handoff (or `auto_notify: false`) gets the same appendix; pass `handoff: false` to suppress it.
   - To manually transfer tasks between any two sessions later, use `rebind_tasks`.

5. **Multimodal attachments (`attachments`)**:
   - Pass `attachments: ["E:\\path\\to\\fig.png", "E:\\path\\to\\paper.pdf"]` on `agy_new_task`, `agy_send_message`, `agy_handoff`, or `council_start`. Paths are verified on disk and formatted so Antigravity inspects images/PDFs natively via `read_file` (ideal for cross-family figure/UI visual review loops).

6. **Reading long replies, live status & remote sentinel**:
   - Taking over from an Antigravity main controller: read the current handoff document and mapped `MEMORY.md` by absolute path through EOF, in sections if needed. `read_project_memory` previews and recent turns do not replace them. For history, call `agy_export_skeleton({ conversation_id })` and read the returned Markdown file end to end (every user input verbatim with Beijing time and step, plus the controller's prose; no tool output).
   - Find anything else in the raw log, including tool output: `agy_search_transcript({ conversation_id, query })`; then page around a hit with `agy_read_transcript({ conversation_id, from_step, to_step, roles: ["user","assistant","tool_call","tool"] })`.
   - `agy_read_transcript({ conversation_id, tail_turns })` (no from/to/roles) still returns the last clean turns — prefer it over reading raw multi-megabyte `transcript_full.jsonl` files directly.
   - `agy_task_status` reports `liveRunState` (distinguishing running vs waiting for user approval vs idle).
   - Configure Windows Toast / Feishu (`lark-cli`) alerts for long tasks, errors, questions, or completed councils with `bridge_notify_config` / `bridge_notify_test`.

7. **Cross-desktop hygiene & cleanup (ASK FIRST — never silently auto-archive)**:
   - Do **not** immediately call `agy_archive_task` or `bridge_hygiene_cleanup` right on completion; the user often inspects what workers did before archiving.
   - Use `bridge_hygiene_overview` (unified Antigravity + Claude ledger + Codex view) or `agy_list_conversations`, show the clean summary to the user, and **ask** which items to archive or delete.
   - Once confirmed, execute in one batch via `bridge_hygiene_cleanup` or `agy_archive_task` / `agy_delete_task`. Permanent deletion is ONLY allowed on explicit user request.
