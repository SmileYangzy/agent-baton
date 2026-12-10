import {
  BRIDGE_VERSION,
  DEFAULT_MODEL,
  callBridge,
} from "../shared/protocol.mjs";
import {
  findClaudeSessionById,
  findClaudeSessionByPid,
  findClaudeSessionBySocket,
} from "../shared/claude-pipe.mjs";
import { MCP_AFTER_SEND, startMcpStdioServer } from "../shared/mcp-stdio.mjs";

const MODEL_CHECK_PARAM = {
  type: "boolean",
  description: "Model check (default true; AGENT_BATON_MODEL_CHECK=0 turns it off everywhere): the brief asks the receiver to state its running model and reasoning effort in the reply's first sentence, and the report's second line compares that with this dispatch and the gateway log. Pass false when the reply's first line must stay machine-readable.",
};
const modelCheckArg = (args) => (typeof args.model_check === "boolean" ? { modelCheck: args.model_check } : {});

export function resolveCallingClaudeSession(explicitSessionId = null, env = process.env, ppid = process.ppid) {
  if (typeof explicitSessionId === "string" && explicitSessionId.trim()) {
    const id = explicitSessionId.trim();
    const live = findClaudeSessionById(id);
    return {
      sessionId: id,
      name: live?.name || null,
      cwd: live?.cwd || null,
      source: "explicit_arg",
    };
  }

  // Prefer an exact live messaging-socket match over potentially stale env session IDs (e.g. after --continue/--resume).
  if (typeof env.CLAUDE_CODE_MESSAGING_SOCKET === "string" && env.CLAUDE_CODE_MESSAGING_SOCKET.trim()) {
    const live = findClaudeSessionBySocket(env.CLAUDE_CODE_MESSAGING_SOCKET.trim());
    if (live) {
      return {
        sessionId: live.sessionId,
        name: live.name,
        cwd: live.cwd,
        source: "env_socket",
      };
    }
  }

  const envId = typeof env.CLAUDE_CODE_SESSION_ID === "string" ? env.CLAUDE_CODE_SESSION_ID.trim() : "";
  if (envId) {
    const live = findClaudeSessionById(envId);
    if (live) {
      return {
        sessionId: live.sessionId,
        name: live.name,
        cwd: live.cwd,
        source: "env_session_id",
      };
    }
  }

  const byPid = findClaudeSessionByPid(ppid);
  if (byPid) {
    return {
      sessionId: byPid.sessionId,
      name: byPid.name,
      cwd: byPid.cwd,
      source: "ppid",
    };
  }

  if (envId) {
    return {
      sessionId: envId,
      name: null,
      cwd: null,
      source: "env_session_id_unverified",
    };
  }

  return null;
}

const isDirectRun = Boolean(process.argv[1] && process.argv[1].toLowerCase().endsWith("claude-mcp.mjs"));

if (isDirectRun) {
  startMcpStdioServer({
    name: "agent-baton-claude",
    version: BRIDGE_VERSION,
    instructions: [
      "Dispatch complete tasks from Claude Desktop to native Antigravity Desktop conversations.",
      `Default Antigravity model is ${DEFAULT_MODEL} unless overridden.`,
      "Always pass claude_session_id when available (e.g. from the agy-dispatch skill's ${CLAUDE_SESSION_ID}) so completion replies return to this exact Claude tab.",
      "Do NOT poll agy_task_status in a loop: when Antigravity finishes, cancels, or errors, its Stop hook automatically sends a completion message back into this Claude session.",
    ].join(" "),
    tools: [
      {
        name: "agy_list_projects",
        description: "List available Antigravity Desktop projects and their workspace folders, and verify bridge sidecar connectivity.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "agy_new_task",
        description: `Create a new visible native conversation in Antigravity Desktop and dispatch a task. Defaults to model '${DEFAULT_MODEL}'. When Antigravity finishes, its Stop hook automatically notifies this Claude session.`,
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "Self-contained task brief for Antigravity (goal, file paths, constraints, acceptance criteria). Do not paste raw chat history.",
            },
            title: {
              type: "string",
              description: "Optional custom conversation title shown in Antigravity Desktop sidebar.",
            },
            cwd: {
              type: "string",
              description: "Absolute working directory used to auto-match the target Antigravity project (e.g. 'E:\\\\Research' or 'D:\\\\Work\\\\MyApp').",
            },
            project: {
              type: "string",
              description: "Optional Antigravity project name or projectId to target explicitly.",
            },
            model: {
              type: "string",
              description: `Optional Antigravity model ID or tier (default: '${DEFAULT_MODEL}').`,
            },
            auto_notify: {
              type: "boolean",
              description: "When true (default), Antigravity's Stop hook automatically sends results back to this Claude session. Set false for main-controller handoffs (e.g. Opus quota exhausted) so Antigravity will not try to wake this Claude session on subsequent turns.",
            },
            handoff: {
              type: "boolean",
              description: "Mark this dispatch as a main-controller handoff: the bridge appends this Claude session's raw log path, an exported full-conversation skeleton and the handoff checklist to the brief. Auto-detected when auto_notify is false or the title/brief says 主控/交棒/handoff; pass false to suppress. Prefer agy_handoff for full handoffs.",
            },
            attachments: {
              type: "array",
              items: { type: "string" },
              description: "Optional local file paths (PNG/JPG/PDF/logs/etc.) verified on disk and attached so Antigravity reads them directly with read_file.",
            },
            model_check: MODEL_CHECK_PARAM,
            claude_session_id: {
              type: "string",
              description: "Originating Claude session UUID so replies return to this exact tab (recommended when invoking via agy-dispatch skill).",
            },
          },
          required: ["prompt"],
        },
      },
      {
        name: "agy_send_message",
        description: "Send a follow-up message into an existing Antigravity Desktop conversation as user, waking it if idle.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Existing Antigravity conversation UUID.",
            },
            prompt: {
              type: "string",
              description: "Follow-up prompt to send.",
            },
            model: {
              type: "string",
              description: "Optional model ID or tier override for this follow-up turn.",
            },
            claude_session_id: {
              type: "string",
              description: "Optional originating Claude session UUID to bind or update reply routing.",
            },
            is_auto_followup: {
              type: "boolean",
              description: "Set true only when replying automatically without new human input (enforces anti-loop cap).",
            },
            auto_notify: {
              type: "boolean",
              description: "Optional override to enable (true) or disable (false) Stop-hook reply notifications for this conversation.",
            },
            attachments: {
              type: "array",
              items: { type: "string" },
              description: "Optional local file paths (PNG/JPG/PDF/logs/etc.) verified on disk and attached for Antigravity's read_file.",
            },
            model_check: MODEL_CHECK_PARAM,
          },
          required: ["conversation_id", "prompt"],
        },
      },
      {
        name: "agy_task_status",
        description: "Inspect status, requested vs observed model, pending replies, and latest response of a dispatched Antigravity conversation.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Antigravity conversation UUID.",
            },
          },
          required: ["conversation_id"],
        },
      },
      {
        name: "agy_list_tasks",
        description: "List tasks dispatched through agent-baton.",
        inputSchema: {
          type: "object",
          properties: {
            claude_session_id: {
              type: "string",
              description: "Optional filter to tasks owned by a specific Claude session UUID.",
            },
            limit: {
              type: "integer",
              description: "Maximum number of tasks to return (default 20).",
            },
          },
        },
      },
      {
        name: "agy_bind_reverse_task",
        description: "Bind a newly created Claude Desktop session to a pending Antigravity desktop_relay request so Claude's Stop hook automatically sends the final reply back to the originating Antigravity conversation.",
        inputSchema: {
          type: "object",
          properties: {
            relay_id: {
              type: "string",
              description: "Relay UUID provided in the Antigravity reverse-dispatch prompt.",
            },
            claude_session_id: {
              type: "string",
              description: "Optional Claude session UUID to bind; defaults to the calling Claude session.",
            },
          },
          required: ["relay_id"],
        },
      },
      {
        name: "agy_list_conversations",
        description: "List Antigravity Desktop conversations (including idle/completed sub-conversations) so you can review them and ask the user before archiving or deleting.",
        inputSchema: {
          type: "object",
          properties: {
            project: {
              type: "string",
              description: "Optional Antigravity project name or projectId filter (e.g. 'Research', 'MyApp', 'Claude-Workers').",
            },
            include_archived: {
              type: "boolean",
              description: "Include already archived conversations (default false).",
            },
            limit: {
              type: "integer",
              description: "Maximum conversations to return (default 30).",
            },
          },
        },
      },
      {
        name: "agy_read_transcript",
        description: "Read clean user/assistant turns of an Antigravity conversation. Default (no from_step/to_step/roles): the last N turns, unchanged behavior. With from_step/to_step: page through the raw log in step order (returns nextFromStep). With roles: also read tool output, tool calls, thinking, system messages, checkpoints or errors. For a full read of a whole conversation use agy_export_skeleton; to locate something use agy_search_transcript.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Antigravity conversation UUID.",
            },
            tail_turns: {
              type: "integer",
              description: "Number of recent turns to return (default 6, max 40; up to 200 when roles is given).",
            },
            max_chars_per_turn: {
              type: "integer",
              description: "Max characters per turn before clipping (default 3000; max 12000 in default mode, 50000 with from_step/to_step/roles).",
            },
            from_step: {
              type: "integer",
              description: "Optional first step_index to read (inclusive). Enables ascending paging; follow nextFromStep for the next page.",
            },
            to_step: {
              type: "integer",
              description: "Optional last step_index to read (inclusive).",
            },
            roles: {
              type: "array",
              items: { type: "string", enum: ["user", "assistant", "thinking", "tool_call", "tool", "system", "checkpoint", "error"] },
              description: "Optional role filter (default ['user','assistant']). 'tool' = tool output, 'tool_call' = tool invocations with arguments.",
            },
            max_turns: {
              type: "integer",
              description: "Page size when from_step/to_step is given (default 40, max 200). Pages also stop at about 60k characters.",
            },
          },
          required: ["conversation_id"],
        },
      },
      {
        name: "agy_export_skeleton",
        description: "Export the WHOLE Antigravity conversation as a Markdown 'skeleton' file: every user input verbatim (with Beijing time and step number, including quoted/attached items) plus every controller reply's prose, without tool output or thinking. Returns the file path, character counts and the raw log path. Use this when taking over as main controller, then read the file end to end.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Antigravity conversation UUID.",
            },
            output_path: {
              type: "string",
              description: "Optional absolute .md output path (default: ~/.agent-baton/transcripts/agy-<id>.skeleton.md).",
            },
          },
          required: ["conversation_id"],
        },
      },
      {
        name: "agy_search_transcript",
        description: "Full-text search of an Antigravity conversation's raw log, including tool output, tool calls, thinking, system messages and checkpoints. Returns each hit's step, Beijing time, record type, field and a snippet.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Antigravity conversation UUID.",
            },
            query: {
              type: "string",
              description: "Literal text to find (case-insensitive unless case_sensitive is true).",
            },
            context_chars: {
              type: "integer",
              description: "Characters of context on each side of the first match in a field (default 160, max 4000).",
            },
            types: {
              type: "array",
              items: { type: "string" },
              description: "Optional record-type filter: user, assistant, tool, system, checkpoint, error (or raw types such as USER_INPUT, PLANNER_RESPONSE, GENERIC).",
            },
            max_hits: {
              type: "integer",
              description: "Maximum hits to return (default 50, max 500); totalHits always reports the full count.",
            },
            case_sensitive: {
              type: "boolean",
              description: "Match case exactly (default false).",
            },
          },
          required: ["conversation_id", "query"],
        },
      },
      {
        name: "agy_archive_task",
        description: "Archive (hide from sidebar while keeping history) or unarchive one or multiple Antigravity Desktop conversations. Ask the user for confirmation before archiving finished sub-conversations; do not auto-archive silently right on completion.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Single Antigravity conversation UUID.",
            },
            conversation_ids: {
              type: "array",
              items: { type: "string" },
              description: "Batch array of Antigravity conversation UUIDs to archive/unarchive in one call.",
            },
            archived: {
              type: "boolean",
              description: "true to archive (default), false to restore to sidebar.",
            },
          },
        },
      },
      {
        name: "agy_delete_task",
        description: "Permanently delete one or multiple Antigravity Desktop conversations. ONLY call when the user explicitly requests deletion.",
        inputSchema: {
          type: "object",
          properties: {
            conversation_id: {
              type: "string",
              description: "Single Antigravity conversation UUID to permanently delete.",
            },
            conversation_ids: {
              type: "array",
              items: { type: "string" },
              description: "Batch array of Antigravity conversation UUIDs to permanently delete in one call.",
            },
          },
        },
      },
      {
        name: "agy_handoff",
        description: "One-click main-controller handoff from this Claude session to a new Antigravity Neon conversation (with auto_notify: false). Packages HANDOFF.md, recent clean turns, this session's raw log path, an exported full-conversation skeleton (every user message verbatim + controller prose) and a two-item handoff checklist (lessons written to the shared memory dir; submission hard limits and user decisions in HANDOFF_NOW.md's fixed sections), and automatically re-homes all in-flight tasks and queued replies so completing workers report directly to the new Antigravity main controller.",
        inputSchema: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description: "Concise handoff summary (current goal, decisions, blockers, next step).",
            },
            handoff_file: {
              type: "string",
              description: "Optional absolute path to HANDOFF.md.",
            },
            cwd: {
              type: "string",
              description: "Working directory (defaults to current Claude session cwd).",
            },
            project: {
              type: "string",
              description: "Optional Antigravity project name or ID.",
            },
            title: {
              type: "string",
              description: "Optional title for the new Antigravity main-controller conversation.",
            },
            model: {
              type: "string",
              description: `Optional model override (default '${DEFAULT_MODEL}').`,
            },
            include_recent_turns: {
              type: "integer",
              description: "Number of recent clean Claude turns to include in the handoff packet (default 4, 0 to omit).",
            },
            rebind_active_tasks: {
              type: "boolean",
              description: "Automatically re-home active workers & queued replies to the new Antigravity conversation (default true).",
            },
            attachments: {
              type: "array",
              items: { type: "string" },
              description: "Optional local file/image/PDF paths to attach to the handoff brief.",
            },
            claude_session_id: {
              type: "string",
              description: "Originating Claude session UUID.",
            },
          },
        },
      },
      {
        name: "rebind_tasks",
        description: "Re-home in-flight bridge tasks and queued replies from one main-controller session to another Claude session or Antigravity conversation.",
        inputSchema: {
          type: "object",
          properties: {
            from_claude_session_id: { type: "string", description: "Source Claude session UUID whose tasks should be re-homed." },
            from_agy_conversation_id: { type: "string", description: "Source Antigravity conversation UUID whose tasks should be re-homed." },
            to_agy_conversation_id: { type: "string", description: "New target Antigravity conversation UUID to receive replies." },
            to_claude_session_id: { type: "string", description: "New target Claude session UUID to receive replies." },
            conversation_ids: { type: "array", items: { type: "string" }, description: "Optional explicit forward Antigravity conversation IDs to re-home." },
            claude_session_ids: { type: "array", items: { type: "string" }, description: "Optional explicit reverse Claude session IDs to re-home." },
            only_active: { type: "boolean", description: "Only re-home active/queued tasks (default true)." },
            flush_pending: { type: "boolean", description: "Immediately flush queued replies to the new target (default true)." },
          },
        },
      },
      {
        name: "council_start",
        description: "Launch a blind, isolated back-to-back multi-family council (e.g. Antigravity Neon + Codex Astra/Sol) in parallel. Members never see each other's drafts; when ALL finish, the sidecar writes one consolidated markdown report and wakes this Claude session ONCE.",
        inputSchema: {
          type: "object",
          properties: {
            topic: { type: "string", description: "Short topic title for the review/planning council." },
            prompt: { type: "string", description: "Self-contained read-only brief (problem, file paths, constraints)." },
            cwd: { type: "string", description: "Absolute working directory for reviewers." },
            attachments: { type: "array", items: { type: "string" }, description: "Optional local images/PDFs/files passed to all members (images passed natively via -i to Codex)." },
            members: {
              type: "array",
              description: "Optional list of 1-5 isolated members (defaults to [neon (agy), astra (codex)]).",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  kind: { type: "string", enum: ["agy", "codex", "claude"] },
                  model: { type: "string" },
                  reasoningEffort: { type: "string" },
                  effort: { type: "string" },
                  project: { type: "string" },
                },
                required: ["kind"],
              },
            },
            timeout_sec: { type: "integer", description: "Per-member timeout in seconds for Codex runners (default 600, max 3600)." },
            report_dir: { type: "string", description: "Optional output directory for council-report.md." },
            claude_session_id: { type: "string", description: "Originating Claude session UUID to wake once all members finish." },
          },
          required: ["prompt"],
        },
      },
      {
        name: "council_status",
        description: "Inspect status, member progress, and report path of a running or completed back-to-back council (or list recent councils when council_id is omitted).",
        inputSchema: {
          type: "object",
          properties: {
            council_id: { type: "string", description: "Optional Council UUID." },
            limit: { type: "integer", description: "Max councils to list when council_id is omitted (default 20)." },
          },
        },
      },
      {
        name: "bridge_notify_config",
        description: "Read or update cross-desktop remote sentinel notification settings (Windows Toast and Feishu lark-cli/webhook).",
        inputSchema: {
          type: "object",
          properties: {
            toast_enabled: { type: "boolean", description: "Enable/disable Windows Toast notifications." },
            toast_min_duration_sec: { type: "integer", description: "Minimum task duration in seconds before long_complete Toast fires (default 60)." },
            feishu_enabled: { type: "boolean", description: "Enable/disable Feishu notifications (default false)." },
            feishu_channel: { type: "string", enum: ["lark-cli", "webhook"], description: "Feishu delivery backend (default 'lark-cli')." },
            feishu_user_id: { type: "string", description: "Optional Feishu open_id (auto-detected from lark-cli if omitted)." },
            feishu_chat_id: { type: "string", description: "Optional Feishu group chat_id (oc_xxx)." },
            feishu_webhook_url: { type: "string", description: "Optional Feishu webhook URL when channel='webhook'." },
            feishu_min_duration_sec: { type: "integer", description: "Minimum task duration in seconds for Feishu long_complete (default 60)." },
          },
        },
      },
      {
        name: "bridge_notify_test",
        description: "Test Windows Toast / Feishu sentinel connectivity (pass dry_run: true to preview without popping up or messaging).",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            body: { type: "string" },
            dry_run: { type: "boolean", description: "Preview without sending real Toast/Feishu message (default false)." },
          },
        },
      },
      {
        name: "bridge_hygiene_overview",
        description: "Unified cross-desktop cleanup view across Antigravity conversations, Claude live/tracked sessions, Codex threads, and councils. Present this list to the user before asking which items to archive or delete.",
        inputSchema: {
          type: "object",
          properties: {
            project: { type: "string", description: "Optional Antigravity project filter." },
            include_archived: { type: "boolean", description: "Include already archived items (default false)." },
            limit_per_source: { type: "integer", description: "Max items per desktop (default 20)." },
          },
        },
      },
      {
        name: "bridge_hygiene_cleanup",
        description: "Execute user-confirmed batch cleanup across Antigravity (archive/delete), Codex (archive via `codex archive` or permanent delete via `codex delete --force <UUID>`), and Bridge ledger pruning (reverse/codex tasks/councils). ONLY call after explicit user confirmation.",
        inputSchema: {
          type: "object",
          properties: {
            agy_archive_ids: { type: "array", items: { type: "string" } },
            agy_delete_ids: { type: "array", items: { type: "string" } },
            codex_archive_ids: { type: "array", items: { type: "string" } },
            codex_delete_ids: { type: "array", items: { type: "string" } },
            prune_claude_task_ids: { type: "array", items: { type: "string" } },
            prune_codex_task_ids: { type: "array", items: { type: "string" } },
            prune_council_ids: { type: "array", items: { type: "string" } },
          },
        },
      },
      {
        name: "codex_new_task",
        description: "Dispatch a task from Claude Desktop to Codex. Capability-based routing (mode='auto'): plain code/text tasks launch persistent `codex exec --json` (creates a real resumable thread); tasks declaring requires=['iab'|'chrome'|'desktop_control'|'human_takeover'] or mode='desktop_relay' route strictly to the Codex Desktop Relay tab so the spawned Codex Desktop thread inherits Electron's native built-in browser / Computer Use access (never downgraded to exec).",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "Self-contained task prompt with absolute paths and clear acceptance criteria." },
            cwd: { type: "string", description: "Working directory for Codex." },
            title: { type: "string", description: "Short human-readable task title." },
            model: { type: "string", description: "Optional model (e.g. 'gpt-6.2-sol' or 'gpt-6.2-astra'; add a provider prefix such as 'provider/gpt-6.2-sol' if your gateway needs one)." },
            reasoning_effort: { type: "string", description: "Optional reasoning effort (e.g. 'medium', 'high', 'xhigh')." },
            service_tier: { type: "string", enum: ["default", "priority"], description: "Codex speed tier. 'default' (standard; used when omitted, even if the Codex UI is set to Fast) or 'priority' (Codex Fast mode) — only when the user asks for Fast. Applies to exec runs; desktop_relay and queue runs follow the Codex Desktop's own speed setting." },
            sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"], description: "Sandbox mode for persistent exec tasks." },
            requires: {
              type: "array",
              items: { type: "string", enum: ["iab", "chrome", "desktop_control", "human_takeover"] },
              description: "Declare desktop host capabilities needed (e.g. ['iab'] for Codex built-in browser or ['desktop_control'] for Computer Use). Any entry routes strictly to Codex Desktop Relay.",
            },
            mode: { type: "string", enum: ["auto", "desktop_relay", "exec"], description: "auto (default) | desktop_relay | exec." },
            attachments: { type: "array", items: { type: "string" }, description: "Optional local file/image paths (images passed via -i to exec)." },
            timeout_sec: { type: "integer", description: "Timeout in seconds (default 1800, max 3600)." },
            model_check: MODEL_CHECK_PARAM,
            claude_session_id: { type: "string", description: "Originating Claude session UUID so replies return automatically." },
          },
          required: ["prompt"],
        },
      },
      {
        name: "codex_send_message",
        description: "Send a follow-up message to an existing Codex thread (auto-routes desktop threads via Codex Desktop Relay, exec threads via `codex exec resume`, or optional `queue` mode).",
        inputSchema: {
          type: "object",
          properties: {
            codex_thread_id: { type: "string", description: "Target Codex thread UUID." },
            prompt: { type: "string", description: "Follow-up prompt." },
            mode: { type: "string", enum: ["auto", "desktop_relay", "exec", "queue"] },
            model: { type: "string" },
            reasoning_effort: { type: "string" },
            service_tier: { type: "string", enum: ["default", "priority"], description: "Codex speed tier. 'default' (standard; used when omitted, even if the Codex UI is set to Fast) or 'priority' (Codex Fast mode) — only when the user asks for Fast. Applies to exec runs; desktop_relay and queue runs follow the Codex Desktop's own speed setting." },
            attachments: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
            wait_for_reply: { type: "boolean" },
            model_check: MODEL_CHECK_PARAM,
            claude_session_id: { type: "string" },
          },
          required: ["codex_thread_id", "prompt"],
        },
      },
      {
        name: "codex_task_status",
        description: "Inspect status of a Codex task, including the model and reasoning effort actually served (read per session from the Magpie gateway usage log) for the latest turn and the whole thread; or list recent tracked Codex tasks and Codex Desktop Relay online state.",
        inputSchema: {
          type: "object",
          properties: {
            codex_thread_id: { type: "string" },
            task_id: { type: "string" },
            limit: { type: "integer" },
          },
        },
      },
      {
        name: "codex_read_thread",
        description: "Read clean recent user/assistant turns of any local Codex thread from its rollout JSONL (stripping AGENTS.md / environment boilerplate).",
        inputSchema: {
          type: "object",
          properties: {
            codex_thread_id: { type: "string" },
            tail_turns: { type: "integer" },
            max_chars_per_turn: { type: "integer" },
          },
          required: ["codex_thread_id"],
        },
      },
      {
        name: "bridge_pending_replies",
        description: "List cross-desktop replies (Antigravity / Codex / council reports) that are still queued because their target Claude session is offline, hibernated, archived or gone; with claim=true, hand the stuck ones (or the given reply_ids) to THIS session and return their full text. Replies reach a hibernated tab automatically once it wakes; claim is for tabs that will not come back.",
        inputSchema: {
          type: "object",
          properties: {
            claim: { type: "boolean", description: "Claim the replies into this session and return their text (up to 10 per call; they leave the queue once this result has been written back, and arrive in this tab later if that fails)." },
            reply_ids: { type: "array", items: { type: "string" }, description: "Optional: claim only these reply IDs (default: every reply whose target is not live)." },
            claude_session_id: { type: "string", description: "Optional explicit Claude session ID of this tab." },
          },
        },
      },
      {
        name: "bridge_relay_tab",
        description: "Designate THIS Claude Desktop tab as the dedicated relay tab that creates sidebar-visible sessions for Antigravity / Codex (claude_new_task in desktop_relay). Without a live relay tab, new Claude tasks run as background sessions (importable into the sidebar; the bridge follows the import). action: set | clear | status.",
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["set", "clear", "status"] },
            claude_session_id: { type: "string", description: "Optional explicit Claude session ID of this tab." },
          },
          required: ["action"],
        },
      },
      {
        name: "read_project_memory",
        description: "Read shared cross-desktop project memory for a workspace (HANDOFF_NOW.md, HANDOFF.md, and mapped Claude MEMORY.md + topical doc index).",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", description: "Absolute project directory path." },
            max_chars_per_file: { type: "integer" },
          },
          required: ["cwd"],
        },
      },
    ],
    handlers: {
      async agy_list_projects() {
        return await callBridge("ping", {});
      },

      async agy_new_task(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) {
          throw new Error("Could not determine the exact calling Claude session ID. Pass claude_session_id explicitly (for example via the /agy-dispatch skill).");
        }
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectArg);
        return await callBridge("new_task", {
          prompt: args.prompt,
          title: args.title,
          cwd: args.cwd || caller.cwd || process.cwd(),
          projectId: isUuid ? projectArg : undefined,
          projectName: projectArg && !isUuid ? projectArg : undefined,
          model: args.model || DEFAULT_MODEL,
          autoNotify: args.auto_notify !== false,
          ...(typeof args.handoff === "boolean" ? { handoff: args.handoff } : {}),
          ...modelCheckArg(args),
          attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
          claudeSessionId: caller.sessionId,
          claudeSessionName: caller.name,
        }, { timeoutMs: 50_000 });
      },

      async agy_send_message(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        return await callBridge("send_message", {
          conversationId: args.conversation_id,
          prompt: args.prompt,
          model: args.model,
          claudeSessionId: caller?.sessionId || undefined,
          claudeSessionName: caller?.name || undefined,
          cwd: caller?.cwd || process.cwd(),
          isAutoFollowup: Boolean(args.is_auto_followup),
          attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
          ...(typeof args.auto_notify === "boolean" ? { autoNotify: args.auto_notify } : {}),
          ...modelCheckArg(args),
        }, { timeoutMs: 50_000 });
      },

      async agy_task_status(args) {
        return await callBridge("task_status", {
          conversationId: args.conversation_id,
        });
      },

      async agy_list_tasks(args) {
        const caller = args.claude_session_id ? { sessionId: args.claude_session_id } : resolveCallingClaudeSession(null);
        return await callBridge("list_tasks", {
          claudeSessionId: caller?.sessionId || null,
          limit: args.limit || 20,
        });
      },

      async agy_bind_reverse_task(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) {
          throw new Error("Could not determine the Claude session ID to bind. Pass claude_session_id explicitly.");
        }
        return await callBridge("bind_reverse_task", {
          relayId: args.relay_id,
          claudeSessionId: caller.sessionId,
          claudeSessionName: caller.name,
          cwd: caller.cwd || process.cwd(),
        });
      },

      async agy_list_conversations(args) {
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectArg);
        return await callBridge("list_conversations", {
          projectId: isUuid ? projectArg : undefined,
          projectName: projectArg && !isUuid ? projectArg : undefined,
          includeArchived: Boolean(args.include_archived),
          limit: args.limit || 30,
        });
      },

      async agy_read_transcript(args) {
        return await callBridge("read_agy_transcript", {
          conversationId: args.conversation_id,
          tailTurns: args.tail_turns,
          maxCharsPerTurn: args.max_chars_per_turn,
          fromStep: args.from_step,
          toStep: args.to_step,
          roles: Array.isArray(args.roles) ? args.roles : undefined,
          maxTurns: args.max_turns,
        }, { timeoutMs: 60_000 });
      },

      async agy_export_skeleton(args) {
        return await callBridge("export_agy_skeleton", {
          conversationId: args.conversation_id,
          outputPath: args.output_path,
        }, { timeoutMs: 120_000 });
      },

      async agy_search_transcript(args) {
        return await callBridge("search_agy_transcript", {
          conversationId: args.conversation_id,
          query: args.query,
          contextChars: args.context_chars,
          types: Array.isArray(args.types) ? args.types : undefined,
          maxHits: args.max_hits,
          caseSensitive: Boolean(args.case_sensitive),
        }, { timeoutMs: 120_000 });
      },

      async agy_archive_task(args) {
        const isBatch = Array.isArray(args.conversation_ids);
        return await callBridge("archive_task", {
          conversationId: args.conversation_id,
          conversationIds: isBatch ? args.conversation_ids : undefined,
          archived: args.archived !== false,
        }, { timeoutMs: isBatch ? 120_000 : 30_000 });
      },

      async agy_delete_task(args) {
        const isBatch = Array.isArray(args.conversation_ids);
        return await callBridge("delete_task", {
          conversationId: args.conversation_id,
          conversationIds: isBatch ? args.conversation_ids : undefined,
        }, { timeoutMs: isBatch ? 120_000 : 30_000 });
      },

      async agy_handoff(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) {
          throw new Error("Could not determine the calling Claude session ID. Pass claude_session_id explicitly.");
        }
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectArg);
        return await callBridge("handoff_to_agy", {
          claudeSessionId: caller.sessionId,
          claudeSessionName: caller.name,
          summary: args.summary,
          handoffFile: args.handoff_file,
          cwd: args.cwd || caller.cwd || process.cwd(),
          projectId: isUuid ? projectArg : undefined,
          projectName: projectArg && !isUuid ? projectArg : undefined,
          title: args.title,
          model: args.model || DEFAULT_MODEL,
          includeRecentTurns: args.include_recent_turns,
          rebindActiveTasks: args.rebind_active_tasks !== false,
          attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
        }, { timeoutMs: 60_000 });
      },

      async rebind_tasks(args) {
        return await callBridge("rebind_tasks", {
          fromClaudeSessionId: args.from_claude_session_id,
          fromAgyConversationId: args.from_agy_conversation_id,
          toAgyConversationId: args.to_agy_conversation_id,
          toClaudeSessionId: args.to_claude_session_id,
          conversationIds: Array.isArray(args.conversation_ids) ? args.conversation_ids : undefined,
          claudeSessionIds: Array.isArray(args.claude_session_ids) ? args.claude_session_ids : undefined,
          onlyActive: args.only_active !== false,
          flushPending: args.flush_pending !== false,
        }, { timeoutMs: 60_000 });
      },

      async council_start(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) {
          throw new Error("Could not determine the calling Claude session ID. Pass claude_session_id explicitly.");
        }
        return await callBridge("council_start", {
          originKind: "claude",
          claudeSessionId: caller.sessionId,
          topic: args.topic,
          prompt: args.prompt,
          cwd: args.cwd || caller.cwd || process.cwd(),
          attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
          members: Array.isArray(args.members) ? args.members : undefined,
          timeoutSec: args.timeout_sec,
          reportDir: args.report_dir,
        }, { timeoutMs: 60_000 });
      },

      async council_status(args) {
        return await callBridge("council_status", {
          councilId: args.council_id,
          limit: args.limit,
        });
      },

      async bridge_notify_config(args) {
        const hasUpdate = Object.keys(args || {}).length > 0;
        return await callBridge("notify_config", hasUpdate ? {
          update: {
            toastEnabled: args.toast_enabled,
            toastMinDurationSec: args.toast_min_duration_sec,
            feishuEnabled: args.feishu_enabled,
            feishuChannel: args.feishu_channel,
            feishuUserId: args.feishu_user_id,
            feishuChatId: args.feishu_chat_id,
            feishuWebhookUrl: args.feishu_webhook_url,
            feishuMinDurationSec: args.feishu_min_duration_sec,
          },
        } : {});
      },

      async bridge_notify_test(args) {
        return await callBridge("notify_test", {
          title: args.title,
          body: args.body,
          dryRun: Boolean(args.dry_run),
        });
      },

      async bridge_hygiene_overview(args) {
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectArg);
        return await callBridge("hygiene_overview", {
          projectId: isUuid ? projectArg : undefined,
          projectName: projectArg && !isUuid ? projectArg : undefined,
          includeArchived: Boolean(args.include_archived),
          limitPerSource: args.limit_per_source,
        }, { timeoutMs: 45_000 });
      },

      async bridge_hygiene_cleanup(args) {
        return await callBridge("hygiene_cleanup", {
          agyArchiveIds: args.agy_archive_ids,
          agyDeleteIds: args.agy_delete_ids,
          codexArchiveIds: args.codex_archive_ids,
          codexDeleteIds: args.codex_delete_ids,
          pruneClaudeTaskIds: args.prune_claude_task_ids,
          pruneCodexTaskIds: args.prune_codex_task_ids,
          pruneCouncilIds: args.prune_council_ids,
        }, { timeoutMs: 120_000 });
      },

      async codex_new_task(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) {
          throw new Error("Could not determine calling Claude session ID. Pass claude_session_id explicitly.");
        }
        return await callBridge("codex_new_task", {
          originKind: "claude",
          claudeSessionId: caller.sessionId,
          prompt: args.prompt,
          cwd: args.cwd || caller.cwd || process.cwd(),
          title: args.title,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          serviceTier: args.service_tier,
          sandbox: args.sandbox,
          requires: Array.isArray(args.requires) ? args.requires : undefined,
          mode: args.mode || "auto",
          attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
          timeoutSec: args.timeout_sec,
          ...modelCheckArg(args),
        }, { timeoutMs: 45_000 });
      },

      async codex_send_message(args) {
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        return await callBridge("codex_send_message", {
          originKind: "claude",
          claudeSessionId: caller?.sessionId || undefined,
          codexThreadId: args.codex_thread_id,
          prompt: args.prompt,
          mode: args.mode || "auto",
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          serviceTier: args.service_tier,
          attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
          cwd: args.cwd || caller?.cwd || process.cwd(),
          waitForReply: args.wait_for_reply !== false,
          ...modelCheckArg(args),
        }, { timeoutMs: 45_000 });
      },

      async codex_task_status(args) {
        return await callBridge("codex_task_status", {
          codexThreadId: args.codex_thread_id,
          taskId: args.task_id,
          limit: args.limit,
        });
      },

      async codex_read_thread(args) {
        return await callBridge("codex_read_thread", {
          codexThreadId: args.codex_thread_id,
          tailTurns: args.tail_turns,
          maxCharsPerTurn: args.max_chars_per_turn,
        });
      },

      async bridge_pending_replies(args) {
        if (!args.claim) return await callBridge("pending_overview", {});
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) throw new Error("Could not determine the calling Claude session ID. Pass claude_session_id explicitly.");
        const claimed = await callBridge("claim_pending", {
          sessionId: caller.sessionId,
          ...(Array.isArray(args.reply_ids) && args.reply_ids.length > 0 ? { replyIds: args.reply_ids } : {}),
        });
        // Remove them from the queue only once this result (with their text) has been written back to Claude; if that
        // write or the ack fails they stay addressed to this tab and arrive here again instead of being lost.
        const ids = (claimed?.claimed || []).map((r) => r.replyId).filter(Boolean);
        if (ids.length > 0) {
          claimed[MCP_AFTER_SEND] = () => callBridge("ack_pending", { sessionId: caller.sessionId, replyIds: ids }).catch(() => null);
        }
        return claimed;
      },

      async bridge_relay_tab(args) {
        const action = String(args.action || "status").toLowerCase();
        if (action !== "set") return await callBridge("relay_config", { action });
        const caller = resolveCallingClaudeSession(args.claude_session_id);
        if (!caller?.sessionId) throw new Error("Could not determine the calling Claude session ID. Pass claude_session_id explicitly.");
        return await callBridge("relay_config", { action: "set", sessionId: caller.sessionId });
      },

      async read_project_memory(args) {
        return await callBridge("read_project_memory", {
          cwd: args.cwd,
          maxCharsPerFile: args.max_chars_per_file,
        });
      },
    },
  });
}
