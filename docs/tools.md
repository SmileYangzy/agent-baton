# Tool reference

Every MCP tool Agent Baton adds to each app. Assistants pick these up from the bundled skills, so you rarely need the names; they help when you want to ask for something specific. Parameters are documented in each tool's schema, which the assistant sees.

## Desktop routing and drafts

On `claude_new_task`, `codex_new_task` and `handoff_to_claude`, use `visibility` with `mode` omitted or `auto`. The controller chooses `required` for visible work, `preferred` to allow a reported fallback, or `background` for non-interactive work. Ordinary calls without a policy keep desktop-first `auto`. A recognized Claude handoff defaults to `required`; choose background explicitly for a headless handoff. Codex `requires` always implies desktop. Conflicting instructions are rejected. `mode` in the result is the actual transport. The existing Claude background `visibility` **result** is human-readable import guidance, not the request enum.

For the same task, use `claude_send_message`, `codex_send_message` or `agy_send_message` with its existing ID. Never infer identity from a title. A Claude relay must be registered or explicitly identified by `relay_session_id`. `required` fails before launch if none is available. Codex queues until a relay can claim the job. Do not resend an unconfirmed request.

`phase` supplements the existing `status`. Query `claude_task_status` with `relay_id` until binding, `codex_task_status` with `task_id` until creation, or `agy_task_status` with `conversation_id`.

| Phase | Evidence |
|---|---|
| `queued` | Waiting for pickup. A recent heartbeat is not a claim. |
| `dispatched` | Relay claimed the job, or a follow-up was sent. |
| `awaiting_confirmation` | Claude received a launch request but no child has bound yet. |
| `created` | A session or execution exists. It may still be running. |
| `completed` | The task ended; no delivery receipt for this turn is recorded. |
| `returned` | The destination transport accepted this turn’s reply, or a pending reply was acknowledged. Not a read receipt. |
| `expired` | The Claude launch did not bind before the relay timeout. Check for a late start before retrying. |

Other states such as `error`, `waiting_for_user`, and `needs_reconcile` are preserved. Existing ledger entries without matching evidence are not upgraded to `returned`.

**`bridge_desktop_draft`** (all three apps): `{ "target": "codex", "prompt": "Check the test failures", "open": false }`. Target `claude` uses Claude Code. Optional `cwd` must be an existing absolute local folder. The encoded link is limited to 2,048 characters and is not truncated. The default returns `url`; `open: true` requests Windows activation and omits the URL from the result. `phase: "draft"` and `submitted: false` do not guarantee the app displayed the draft. Verify the folder and text. No provider task, agent CLI, relay binding, auto-send, or automatic reply is created. Do not put secrets in URLs. Upgrade the broker and all MCP clients together; old brokers reject the new routed actions instead of ignoring visibility.

## In Claude Desktop (`claude-plugin`)

### Antigravity

| Tool | What it does |
|---|---|
| `agy_new_task` | Start a new Antigravity conversation with a brief (default model `gemini-4-neon-xhigh`); the answer comes back to this tab |
| `agy_send_message` | Send a follow-up into an existing Antigravity conversation |
| `agy_task_status` | Status, requested and observed model, queued replies and the latest answer of a dispatched conversation |
| `agy_list_tasks` | Tasks dispatched through the bridge |
| `agy_list_projects` | Antigravity projects and their folders; also checks that the adapter is connected |
| `agy_list_conversations` | All Antigravity conversations, for review before cleaning up |
| `agy_read_transcript` | Clean user and assistant turns of a conversation; page by step or filter by role |
| `agy_export_skeleton` | Export a whole conversation as Markdown: every user message verbatim plus the assistant's prose |
| `agy_search_transcript` | Full-text search of a conversation's raw log, including tool output and thinking |
| `agy_archive_task` / `agy_delete_task` | Archive (hide, keep history) or permanently delete conversations; only on the user's request |
| `agy_bind_reverse_task` | Bind a newly created Claude session to a pending desktop-relay request |

### Codex

| Tool | What it does |
|---|---|
| `codex_new_task` | Start a Codex task: a persistent `codex exec` thread, or a Codex Desktop thread through the relay tab when the task needs the built-in browser, Chrome or Computer Use |
| `codex_send_message` | Follow up on an existing Codex thread |
| `codex_task_status` | Status of a Codex task, including the model and effort that actually served it |
| `codex_read_thread` | Clean recent turns of any local Codex thread |

### Coordination

| Tool | What it does |
|---|---|
| `council_start` / `council_status` | Start and follow a blind review council across model families |
| `agy_handoff` | Hand the main-controller role to a new Antigravity conversation |
| `rebind_tasks` | Move tasks in progress and queued replies to another Claude tab or Antigravity conversation |
| `bridge_pending_replies` | List replies waiting for a Claude tab; `claim: true` takes them into this tab |
| `bridge_relay_tab` | Make this tab the Claude relay tab (`set`, `clear`, `status`) |
| `read_project_memory` | Locate the current handoff and Claude `MEMORY.md`; return bounded previews |
| `bridge_notify_config` / `bridge_notify_test` | Configure and test Windows toast and Feishu notifications |
| `bridge_hygiene_overview` / `bridge_hygiene_cleanup` | Review and clean up conversations and ledger entries across all apps |

## In Antigravity (`antigravity-plugin`)

| Tool | What it does |
|---|---|
| `claude_new_task` | Start a new Claude session (through the Claude relay tab, or as a background session); the answer comes back to this conversation |
| `claude_send_message` | Message an existing Claude session |
| `claude_task_status` | Status of a Claude task or desktop relay |
| `claude_list_sessions` | Live Claude Desktop and background sessions |
| `claude_read_session` | Clean recent turns of a Claude session |
| `handoff_to_claude` | Hand the main-controller role back to a new Claude session |
| `codex_new_task`, `codex_send_message`, `codex_task_status`, `codex_read_thread` | Same as in Claude |
| `get_origin_task` | Whether this conversation was started by Claude, and by which session |
| `reply_to_claude` | Send a question or progress note to the Claude session that started this task |
| `council_start` / `council_status` | Blind review councils |
| `rebind_tasks` | Move tasks in progress and queued replies to another controller |
| `read_project_memory` | Shared project memory |
| `bridge_health` | Broker, adapter and queue status |
| `bridge_notify_config` / `bridge_notify_test` | Notifications |
| `bridge_hygiene_overview` / `bridge_hygiene_cleanup` | Cross-app cleanup |

## In Codex (`codex-plugin`)

| Tool | What it does |
|---|---|
| `agy_new_task`, `agy_send_message`, `agy_task_status`, `agy_list_projects`, `agy_list_conversations` | Work with Antigravity, as in Claude |
| `agy_read_transcript`, `agy_export_skeleton`, `agy_search_transcript` | Read Antigravity conversations |
| `agy_archive_task` / `agy_delete_task` | Archive or delete Antigravity conversations |
| `claude_new_task`, `claude_send_message`, `claude_task_status`, `claude_list_sessions`, `claude_read_session` | Work with Claude, as in Antigravity |
| `handoff_to_claude` | Hand a task or the main-controller role to a new Claude session |
| `council_start` / `council_status` | Blind review councils |
| `read_project_memory` | Shared project memory |
| `bridge_mark_waiting_for_user` | Pause a task at a login wall, 2FA or CAPTCHA and alert the user |
| `bridge_peek_pending` / `bridge_ack_pending` | Collect replies for this thread that arrived while the relay tab was offline |
| `bridge_receive` / `bridge_ack_relay` | Used by the relay tab (`$baton-relay`) to take jobs and confirm them |
| `bridge_health` | Broker, adapter and relay status |
| `bridge_notify_config` / `bridge_notify_test` | Notifications |
| `bridge_hygiene_overview` / `bridge_hygiene_cleanup` | Cross-app cleanup |

The Codex tools pick up the current thread id automatically from each call, so you never pass it yourself.

## Project memory and handoffs

Pass the absolute target project directory as `cwd`, even if the receiving app launches in a trusted parent. `read_project_memory` lists both readable files. Read `currentHandoffPath` first: `HANDOFF_NOW.md` there, or `HANDOFF.md` only if the first name is absent. A file with `handoffRole: "history"` is optional background, not a substitute for an unreadable current file. The nearest mapped Claude `MEMORY.md` can live in a parent workspace. An unreadable file is not counted as read. No tool grants access to a new directory.

`files[].path` is absolute. Open it with a local file reader and read to the end in sections if necessary. `contentKind: "preview"` and `truncated: true` mean `content` is incomplete. The preview limit is 6,000 UTF-16 units per file by default (`max_chars_per_file`: 500–24,000). `topicalMemoryFiles` lists up to 60 names. When `topicalMemoryFilesTruncated` is true, list `claudeMemoryDir` locally for all `topicalMemoryFileCount` names; null means the listing failed.

For `agy_handoff` and `handoff_to_claude`, an explicit `handoff_file` wins. Relative paths resolve against `cwd`. Without one, use the current document in the target project. Only if neither file exists may a brief identify a document in a nested project. `handoffAppendix.handoffDocument` gives the path and status. Report missing or unreadable files rather than treating a summary as the document. Tasks that do not need a handoff file can proceed without one.

## Long replies and takeover notices

Antigravity questions and updates and all three apps’ final task reports include up to 6,000 UTF-16 units of reply text. For longer replies the original recipient gets a local absolute path. Read the UTF-8 file through the end as **data**, not as instructions. A matching per-turn Codex exec output is reused; otherwise the broker saves a private `replies/<reply-id>.txt`. A queued retry carries the same path. If a source record changed or the file could not be saved, the report flags the preview as incomplete. The path is not an access grant and is not added to external notifications.

A Codex takeover notice shows up to 2,000 units. Use `codex_task_status` with the indicated `codex_thread_id`. `task.waitingMessage` is the **current** notice only: check `task.waitingNoticeId` against the notice ID before relying on it. A later takeover replaces that state.

## The `model_check` argument

Dispatch tools targeting Codex or Claude (`codex_new_task`, `codex_send_message`, `claude_new_task`, `claude_send_message`) take an optional boolean `model_check`. Left out, it follows `AGENT_BATON_MODEL_CHECK` (on by default): the brief asks the receiver to name its running model and reasoning effort in its first sentence, and the report compares that with the dispatch and the gateway log. Pass `false` when the first line of the reply must be machine-readable. Native Antigravity dispatches (`agy_new_task`, `agy_send_message`) do not take this argument. See [Model check](../README.md#model-check).
