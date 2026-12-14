#!/usr/bin/env node
import { desktopDraft, desktopDraftTool, VISIBILITY_PARAM } from "../shared/desktop-draft.mjs";
import {
  BRIDGE_VERSION,
  DEFAULT_MODEL,
  HANDOFF_FILE_INPUT_DESCRIPTION,
  PROJECT_MEMORY_TOOL_DESCRIPTION,
  callBridge,
} from "../shared/protocol.mjs";
import { startMcpStdioServer } from "../shared/mcp-stdio.mjs";

const MODEL_CHECK_PARAM = {
  type: "boolean",
  description: "Model check (default true; AGENT_BATON_MODEL_CHECK=0 turns it off everywhere): the brief asks the receiver to state its running model and reasoning effort in the reply's first sentence, and the report's second line compares that with this dispatch and the gateway log. Pass false when the reply's first line must stay machine-readable.",
};
const modelCheckArg = (args) => (typeof args.model_check === "boolean" ? { modelCheck: args.model_check } : {});

export function resolveCodexOrigin(args, ctx) {
  const explicitTid = typeof args?.codex_thread_id === "string" ? args.codex_thread_id.trim() : "";
  const metaTid = typeof ctx?.meta?.threadId === "string" ? ctx.meta.threadId.trim() : "";
  const metaSid = typeof ctx?.meta?.sessionId === "string" ? ctx.meta.sessionId.trim() : "";
  // Authoritative host _meta.threadId takes precedence over explicit arg; reject mismatched override!
  if (metaTid && explicitTid && explicitTid !== metaTid) {
    throw new Error(`Explicit codex_thread_id (${explicitTid}) conflicts with authoritative host _meta.threadId (${metaTid}).`);
  }
  const threadId = metaTid || explicitTid || metaSid || "";
  return {
    codexThreadId: threadId,
    codexSessionId: metaSid || null,
  };
}

function requireCodexThreadId(args, ctx, toolName) {
  const { codexThreadId, codexSessionId } = resolveCodexOrigin(args, ctx);
  if (!codexThreadId) {
    throw new Error(`${toolName} could not determine codex_thread_id from MCP _meta.threadId; pass codex_thread_id explicitly.`);
  }
  return { codexThreadId, codexSessionId };
}

const toolDefs = [
  { ...desktopDraftTool, handler: args => desktopDraft(args) },
  {
    name: "agy_list_projects",
    description: "List Antigravity Desktop projects and their workspace folders so Codex can pick the right project for agy_new_task.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => await callBridge("list_projects", {}),
  },
  {
    name: "agy_new_task",
    description: "Create a new conversation in Antigravity Desktop (default gemini-4-neon-xhigh) from Codex. Completion replies route back to this Codex thread automatically.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Self-contained task prompt with absolute file paths and acceptance criteria." },
        title: { type: "string", description: "Short human-readable conversation title in Antigravity Desktop." },
        cwd: { type: "string", description: "Project working directory (auto-matched to an Antigravity project if project is omitted)." },
        project: { type: "string", description: "Optional Antigravity project name or project UUID." },
        model: { type: "string", description: `Model alias in Antigravity (default: ${DEFAULT_MODEL}).` },
        attachments: { type: "array", items: { type: "string" }, description: "Optional local absolute paths to images/PDFs/files." },
        handoff: { type: "boolean", description: "Mark as a main-controller handoff: the bridge appends full-read guidance for the current project document, this Codex thread's raw log path, an exported full-conversation skeleton and the handoff checklist. Auto-detected from 主控/交棒/handoff wording; pass false to suppress." },
        codex_thread_id: { type: "string", description: "Optional override for originating Codex thread ID (auto-detected from _meta.threadId)." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId, codexSessionId } = requireCodexThreadId(args, ctx, "agy_new_task");
      const project = typeof args.project === "string" ? args.project.trim() : "";
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project);
      return await callBridge("new_task", {
        originKind: "codex",
        codexThreadId,
        codexSessionId,
        prompt: args.prompt,
        title: args.title,
        cwd: args.cwd || process.cwd(),
        projectId: isUuid ? project : undefined,
        projectName: project && !isUuid ? project : undefined,
        model: args.model || DEFAULT_MODEL,
        attachments: args.attachments,
        ...(typeof args.handoff === "boolean" ? { handoff: args.handoff } : {}),
      }, { timeoutMs: 60_000 });
    },
  },
  {
    name: "agy_send_message",
    description: "Send a follow-up message to an existing Antigravity Desktop conversation from Codex.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Target Antigravity conversation UUID." },
        prompt: { type: "string", description: "Follow-up prompt text." },
        model: { type: "string", description: "Optional model override for this turn." },
        attachments: { type: "array", items: { type: "string" }, description: "Optional local file paths." },
        cwd: { type: "string", description: "Optional working directory for resolving relative attachment paths." },
        codex_thread_id: { type: "string", description: "Optional override for originating Codex thread ID." },
      },
      required: ["conversation_id", "prompt"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId, codexSessionId } = resolveCodexOrigin(args, ctx);
      return await callBridge("send_message", {
        originKind: "codex",
        codexThreadId: codexThreadId || undefined,
        codexSessionId,
        conversationId: args.conversation_id,
        prompt: args.prompt,
        model: args.model,
        attachments: args.attachments,
        cwd: args.cwd || process.cwd(),
      }, { timeoutMs: 60_000 });
    },
  },
  {
    name: "agy_task_status",
    description: "Check status, observed model, and latest reply preview of an Antigravity conversation.",
    inputSchema: {
      type: "object",
      properties: { conversation_id: { type: "string", description: "Antigravity conversation UUID." } },
      required: ["conversation_id"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("task_status", { conversationId: args.conversation_id }),
  },
  {
    name: "agy_read_transcript",
    description: "Read clean user/assistant turns from an Antigravity conversation transcript. Default: the last N turns. With from_step/to_step: page in step order (follow nextFromStep). With roles: also tool output, tool calls, thinking, system messages, checkpoints or errors.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Antigravity conversation UUID." },
        tail_turns: { type: "integer", minimum: 1, maximum: 200 },
        max_chars_per_turn: { type: "integer", minimum: 200, maximum: 50000 },
        from_step: { type: "integer", description: "First step_index to read (inclusive)." },
        to_step: { type: "integer", description: "Last step_index to read (inclusive)." },
        roles: {
          type: "array",
          items: { type: "string", enum: ["user", "assistant", "thinking", "tool_call", "tool", "system", "checkpoint", "error"] },
          description: "Role filter (default ['user','assistant']).",
        },
        max_turns: { type: "integer", minimum: 1, maximum: 200, description: "Page size for from_step/to_step reads (default 40)." },
      },
      required: ["conversation_id"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("read_agy_transcript", {
      conversationId: args.conversation_id,
      tailTurns: args.tail_turns,
      maxCharsPerTurn: args.max_chars_per_turn,
      fromStep: args.from_step,
      toStep: args.to_step,
      roles: Array.isArray(args.roles) ? args.roles : undefined,
      maxTurns: args.max_turns,
    }, { timeoutMs: 60_000 }),
  },
  {
    name: "agy_export_skeleton",
    description: "Export a whole Antigravity conversation as a Markdown skeleton file (every user input verbatim with Beijing time and step, plus every controller reply's prose; no tool output or thinking). Returns the file path, character counts and the raw log path.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Antigravity conversation UUID." },
        output_path: { type: "string", description: "Optional absolute .md output path." },
      },
      required: ["conversation_id"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("export_agy_skeleton", {
      conversationId: args.conversation_id,
      outputPath: args.output_path,
    }, { timeoutMs: 120_000 }),
  },
  {
    name: "agy_search_transcript",
    description: "Full-text search of an Antigravity conversation's raw log, including tool output, tool calls, thinking, system messages and checkpoints. Returns step, Beijing time, record type, field and snippet for each hit.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Antigravity conversation UUID." },
        query: { type: "string", description: "Literal text to find (case-insensitive by default)." },
        context_chars: { type: "integer", minimum: 20, maximum: 4000 },
        types: { type: "array", items: { type: "string" }, description: "Optional filter: user, assistant, tool, system, checkpoint, error." },
        max_hits: { type: "integer", minimum: 1, maximum: 500 },
        case_sensitive: { type: "boolean" },
      },
      required: ["conversation_id", "query"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("search_agy_transcript", {
      conversationId: args.conversation_id,
      query: args.query,
      contextChars: args.context_chars,
      types: Array.isArray(args.types) ? args.types : undefined,
      maxHits: args.max_hits,
      caseSensitive: Boolean(args.case_sensitive),
    }, { timeoutMs: 120_000 }),
  },
  {
    name: "agy_list_conversations",
    description: "List live Antigravity Desktop conversations (requires Antigravity Desktop to be running).",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        include_archived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const project = typeof args.project === "string" ? args.project.trim() : "";
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project);
      return await callBridge("list_conversations", {
        projectId: isUuid ? project : undefined,
        projectName: project && !isUuid ? project : undefined,
        includeArchived: Boolean(args.include_archived),
        limit: args.limit,
      });
    },
  },
  {
    name: "agy_archive_task",
    description: "Archive or unarchive Antigravity conversations (only after user confirmation).",
    inputSchema: {
      type: "object",
      properties: {
        conversation_ids: { type: "array", items: { type: "string" } },
        archived: { type: "boolean" },
      },
      required: ["conversation_ids"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("archive_task", {
      conversationIds: args.conversation_ids,
      archived: args.archived !== false,
    }),
  },
  {
    name: "agy_delete_task",
    description: "Permanently delete Antigravity conversations (only after explicit user confirmation).",
    inputSchema: {
      type: "object",
      properties: { conversation_ids: { type: "array", items: { type: "string" } } },
      required: ["conversation_ids"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("delete_task", { conversationIds: args.conversation_ids }),
  },
  {
    name: "claude_list_sessions",
    description: "List live Claude Desktop and background Claude Code sessions reachable from Codex (works even when Antigravity Desktop is closed).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => await callBridge("claude_list_sessions", {}),
  },
  {
    name: "claude_new_task",
    description: "Create a new Claude session from Codex (auto: through the user's dedicated Claude relay tab if it is live, else `claude --bg`, which the user can import into the Claude Desktop sidebar; the bridge follows the import). Completion replies route back to this Codex thread automatically.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        cwd: { type: "string" },
        title: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        visibility: VISIBILITY_PARAM,
        mode: { type: "string", enum: ["auto", "desktop_relay", "background"] },
        relay_session_id: { type: "string" },
        exclude_relay_session_ids: { type: "array", items: { type: "string" } },
        auto_notify: { type: "boolean" },
        handoff: { type: "boolean", description: "Mark the new Claude session as the next main controller: the bridge appends full-read guidance for the current project document, this Codex thread's raw log path, an exported full-conversation skeleton and the handoff checklist. Auto-detected when auto_notify is false or the title/brief says 主控/交棒/handoff; pass false to suppress." },
        allow_trusted_ancestor_cwd: { type: "boolean" },
        attachments: { type: "array", items: { type: "string" } },
        model_check: MODEL_CHECK_PARAM,
        codex_thread_id: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId, codexSessionId } = requireCodexThreadId(args, ctx, "claude_new_task");
      return await callBridge("routed_claude_new_task", {
        originKind: "codex",
        codexThreadId,
        codexSessionId,
        prompt: args.prompt,
        cwd: args.cwd || process.cwd(),
        title: args.title,
        model: args.model,
        effort: args.effort,
        visibility: args.visibility,
        mode: args.mode || "auto",
        relaySessionId: args.relay_session_id,
        excludeRelaySessionIds: args.exclude_relay_session_ids,
        autoNotify: args.auto_notify !== false,
        ...(typeof args.handoff === "boolean" ? { handoff: args.handoff } : {}),
        allowTrustedAncestorCwd: Boolean(args.allow_trusted_ancestor_cwd),
        attachments: args.attachments,
        ...modelCheckArg(args),
      }, { timeoutMs: 60_000 });
    },
  },
  {
    name: "handoff_to_claude",
    description: "Hand off a task or main control from Codex to a fresh Claude session (auto_notify=false). The brief tells Claude to read the current handoff document in full by absolute path. The raw log, an exported conversation skeleton, and the handoff checklist provide context; they do not replace the document.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute target project directory, even if Claude will launch in a trusted ancestor." },
        title: { type: "string" },
        handoff_file: { type: "string", description: HANDOFF_FILE_INPUT_DESCRIPTION },
        summary: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        visibility: VISIBILITY_PARAM,
        mode: { type: "string", enum: ["auto", "desktop_relay", "background"] },
        relay_session_id: { type: "string" },
        exclude_relay_session_ids: { type: "array", items: { type: "string" } },
        allow_trusted_ancestor_cwd: { type: "boolean" },
        attachments: { type: "array", items: { type: "string" } },
        codex_thread_id: { type: "string" },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = requireCodexThreadId(args, ctx, "handoff_to_claude");
      return await callBridge("routed_handoff_to_claude", {
        originKind: "codex",
        codexThreadId,
        cwd: args.cwd || process.cwd(),
        title: args.title,
        handoffFile: args.handoff_file,
        summary: args.summary,
        model: args.model,
        effort: args.effort,
        visibility: args.visibility,
        mode: args.mode || "auto",
        relaySessionId: args.relay_session_id,
        excludeRelaySessionIds: args.exclude_relay_session_ids,
        allowTrustedAncestorCwd: Boolean(args.allow_trusted_ancestor_cwd),
        attachments: args.attachments,
      }, { timeoutMs: 60_000 });
    },
  },
  {
    name: "claude_send_message",
    description: "Send a message to an existing live Claude Desktop or background Claude session from Codex.",
    inputSchema: {
      type: "object",
      properties: {
        claude_session_id: { type: "string" },
        prompt: { type: "string" },
        wait_for_reply: { type: "boolean" },
        attachments: { type: "array", items: { type: "string" } },
        model_check: MODEL_CHECK_PARAM,
        codex_thread_id: { type: "string" },
      },
      required: ["claude_session_id", "prompt"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId, codexSessionId } = requireCodexThreadId(args, ctx, "claude_send_message");
      return await callBridge("claude_send_message", {
        originKind: "codex",
        codexThreadId,
        codexSessionId,
        claudeSessionId: args.claude_session_id,
        prompt: args.prompt,
        waitForReply: args.wait_for_reply !== false,
        attachments: args.attachments,
        ...modelCheckArg(args),
      });
    },
  },
  {
    name: "claude_task_status",
    description: "Check status of a Claude session or reverse relay dispatched from Codex.",
    inputSchema: {
      type: "object",
      properties: {
        claude_session_id: { type: "string" },
        relay_id: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("claude_task_status", {
      claudeSessionId: args.claude_session_id,
      relayId: args.relay_id,
    }),
  },
  {
    name: "claude_read_session",
    description: "Read clean recent turns from a Claude session transcript JSONL.",
    inputSchema: {
      type: "object",
      properties: {
        claude_session_id: { type: "string" },
        cwd: { type: "string" },
        tail_turns: { type: "integer", minimum: 1, maximum: 40 },
        max_chars_per_turn: { type: "integer", minimum: 200, maximum: 12000 },
      },
      required: ["claude_session_id"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("read_claude_session", {
      claudeSessionId: args.claude_session_id,
      cwd: args.cwd,
      tailTurns: args.tail_turns,
      maxCharsPerTurn: args.max_chars_per_turn,
    }),
  },
  {
    name: "council_start",
    description: "Launch a blind, isolated back-to-back multi-family review council (default from Codex: Claude Opus + Antigravity Neon) in parallel. Delivers ONE consolidated report when all finish.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        prompt: { type: "string" },
        cwd: { type: "string" },
        members: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              kind: { type: "string", enum: ["agy", "codex", "claude"] },
              model: { type: "string" },
              reasoning_effort: { type: "string" },
              effort: { type: "string" },
              project: { type: "string" },
            },
            required: ["kind"],
            additionalProperties: false,
          },
        },
        attachments: { type: "array", items: { type: "string" } },
        report_dir: { type: "string" },
        timeout_sec: { type: "integer", minimum: 30, maximum: 3600 },
        codex_thread_id: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = requireCodexThreadId(args, ctx, "council_start");
      const members = Array.isArray(args.members)
        ? args.members.map((m) => ({
            name: m.name,
            kind: m.kind,
            model: m.model,
            reasoningEffort: m.reasoning_effort,
            effort: m.effort,
            project: m.project,
          }))
        : undefined;
      return await callBridge("council_start", {
        originKind: "codex",
        codexThreadId,
        topic: args.topic,
        prompt: args.prompt,
        cwd: args.cwd || process.cwd(),
        members,
        attachments: args.attachments,
        reportDir: args.report_dir,
        timeoutSec: args.timeout_sec,
      }, { timeoutMs: 60_000 });
    },
  },
  {
    name: "council_status",
    description: "Inspect status, member outputs, and report path of a back-to-back multi-family council.",
    inputSchema: {
      type: "object",
      properties: {
        council_id: { type: "string" },
        include_full_output: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("council_status", {
      councilId: args.council_id,
      includeFullOutput: Boolean(args.include_full_output),
      limit: args.limit,
    }),
  },
  {
    name: "read_project_memory",
    description: PROJECT_MEMORY_TOOL_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute project directory path." },
        max_chars_per_file: { type: "integer", minimum: 500, maximum: 24000 },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("read_project_memory", {
      cwd: args.cwd,
      maxCharsPerFile: args.max_chars_per_file,
    }),
  },
  {
    name: "bridge_mark_waiting_for_user",
    description: "Call this BEFORE pausing when a bridged Codex task hits a login wall, 2FA, CAPTCHA, payment, or human decision during IAB/Chrome/Computer Use. Alerts the user (Toast + Feishu) and suppresses premature completion on the immediate Stop so your final Stop still delivers the complete result after the user resumes you.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short reason tag (e.g. login_required, captcha, payment, human_decision)." },
        message: { type: "string", description: "Clear instruction explaining what the user should do in Codex Desktop before telling you to continue." },
        codex_thread_id: { type: "string" },
      },
      required: ["message"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = requireCodexThreadId(args, ctx, "bridge_mark_waiting_for_user");
      return await callBridge("codex_mark_waiting_for_user", {
        codexThreadId,
        reason: args.reason || "human_takeover",
        message: args.message,
      });
    },
  },
  {
    name: "bridge_peek_pending",
    description: "Check undelivered cross-desktop replies waiting for this Codex thread (used when Relay was offline).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50 },
        codex_thread_id: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = requireCodexThreadId(args, ctx, "bridge_peek_pending");
      return await callBridge("codex_peek_pending", {
        codexThreadId,
        limit: args.limit,
      });
    },
  },
  {
    name: "bridge_ack_pending",
    description: "Acknowledge replies returned by bridge_peek_pending so neither poll nor Relay delivers them again.",
    inputSchema: {
      type: "object",
      properties: {
        reply_ids: { type: "array", items: { type: "string" } },
        codex_thread_id: { type: "string" },
      },
      required: ["reply_ids"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = requireCodexThreadId(args, ctx, "bridge_ack_pending");
      return await callBridge("codex_ack_pending", {
        codexThreadId,
        replyIds: args.reply_ids,
      });
    },
  },
  {
    name: "bridge_receive",
    description: "For the dedicated Codex Desktop Relay tab ($baton-relay): long-poll Agent Baton Broker for queued create_thread (IAB/Chrome/Computer Use), send_message, or deliver_reply jobs.",
    inputSchema: {
      type: "object",
      properties: {
        wait_sec: { type: "integer", minimum: 0, maximum: 240, description: "Omit for standby (240 seconds, returning as soon as work arrives). For a one-time claim, use 5 and call only once. A repeat within 60 seconds of an empty result waits up to 240 seconds." },
        max_jobs: { type: "integer", minimum: 1, maximum: 20, description: "Max jobs to claim per poll (default 5)." },
        takeover: { type: "boolean", description: "Set true ONLY to explicitly replace a dead previous Relay tab." },
        relay_thread_id: { type: "string", description: "Optional override when _meta.threadId is absent." },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = resolveCodexOrigin({ codex_thread_id: args.relay_thread_id }, ctx);
      // The Broker may promote a short request to 240 seconds, so the IPC budget is the same for all requests.
      return await callBridge("codex_relay_receive", {
        relayThreadId: codexThreadId || null,
        waitSec: args.wait_sec,
        maxJobs: args.max_jobs,
        takeover: Boolean(args.takeover),
      }, { timeoutMs: 260_000 });
    },
  },
  {
    name: "bridge_ack_relay",
    description: "Acknowledge a Relay job claimed via bridge_receive after calling codex_app.create_thread or send_message_to_thread.",
    inputSchema: {
      type: "object",
      properties: {
        delivery_id: { type: "string", description: "Job deliveryId from bridge_receive." },
        ok: { type: "boolean", description: "true if succeeded (default), false if failed." },
        codex_thread_id: { type: "string", description: "Required for create_thread when ok=true: the newly created Codex Desktop thread ID." },
        codex_project_path: { type: "string", description: "Optional project root hint for create_thread. Broker uses it only when the new thread's rollout is not yet available." },
        error: { type: "string", description: "Error message when ok=false." },
        retry: { type: "boolean", description: "Optional: when ok=false on a needs_reconcile job confirmed not executed, re-queue for dispatch." },
        force_reconcile: { type: "boolean", description: "Optional: allow reconciling a needs_reconcile job from a replacement Relay tab." },
        relay_thread_id: { type: "string", description: "Optional override when _meta.threadId is absent." },
      },
      required: ["delivery_id"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { codexThreadId } = resolveCodexOrigin({ codex_thread_id: args.relay_thread_id }, ctx);
      return await callBridge("codex_relay_ack", {
        deliveryId: args.delivery_id,
        relayThreadId: codexThreadId || null,
        ok: args.ok !== false,
        codexThreadId: args.codex_thread_id,
        codexProjectPath: args.codex_project_path,
        error: args.error,
        retry: Boolean(args.retry),
        forceReconcile: Boolean(args.force_reconcile),
      });
    },
  },
  {
    name: "bridge_hygiene_overview",
    description: "Inspect conversations and tracked tasks across all 3 desktops (Antigravity, Claude, Codex) plus Councils (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        include_archived: { type: "boolean" },
        limit_per_source: { type: "integer", minimum: 1, maximum: 60 },
      },
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("hygiene_overview", {
      includeArchived: Boolean(args.include_archived),
      limitPerSource: args.limit_per_source,
    }),
  },
  {
    name: "bridge_hygiene_cleanup",
    description: "Execute user-approved cleanup across Antigravity, Codex, and Bridge ledgers.",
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
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("hygiene_cleanup", {
      agyArchiveIds: args.agy_archive_ids,
      agyDeleteIds: args.agy_delete_ids,
      codexArchiveIds: args.codex_archive_ids,
      codexDeleteIds: args.codex_delete_ids,
      pruneClaudeTaskIds: args.prune_claude_task_ids,
      pruneCodexTaskIds: args.prune_codex_task_ids,
      pruneCouncilIds: args.prune_council_ids,
    }),
  },
  {
    name: "bridge_health",
    description: "Check Agent Baton Broker health, Antigravity adapter status, Codex Desktop Relay status, and pending queues.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => await callBridge("ping", {}),
  },
  {
    name: "bridge_notify_config",
    description: "View or update Windows Toast and Feishu remote Sentinel notification settings.",
    inputSchema: {
      type: "object",
      properties: { update: { type: "object" } },
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("notify_config", { update: args.update }),
  },
  {
    name: "bridge_notify_test",
    description: "Send a test Windows Toast / Feishu Sentinel notification.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        dry_run: { type: "boolean" },
      },
      additionalProperties: false,
    },
    handler: async (args) => await callBridge("notify_test", {
      title: args.title,
      body: args.body,
      dryRun: Boolean(args.dry_run),
    }),
  },
];

const isDirectRun = Boolean(process.argv[1] && process.argv[1].toLowerCase().endsWith("codex-mcp.mjs"));

if (isDirectRun) {
  const tools = toolDefs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const handlers = Object.fromEntries(toolDefs.map((t) => [t.name, t.handler]));
  startMcpStdioServer({
    name: "agent-baton-codex",
    version: BRIDGE_VERSION,
    instructions: [
      "Agent Baton connecting Codex Desktop / CLI with Claude Desktop and Antigravity Desktop.",
      "Your codex_thread_id is automatically read from MCP _meta.threadId on every tool call.",
      "Use claude_* or agy_* to dispatch tasks, council_start for blind multi-family reviews, read_project_memory for HANDOFF/MEMORY.md, and bridge_mark_waiting_for_user before pausing for human login/CAPTCHA/payment in IAB/Chrome/Computer Use.",
    ].join(" "),
    tools,
    handlers,
  });
}
