import { desktopDraft, desktopDraftTool, VISIBILITY_PARAM } from "../shared/desktop-draft.mjs";
import { BRIDGE_VERSION, HANDOFF_FILE_INPUT_DESCRIPTION, PROJECT_MEMORY_TOOL_DESCRIPTION, callBridge } from "../shared/protocol.mjs";
import { startMcpStdioServer } from "../shared/mcp-stdio.mjs";

const MODEL_CHECK_PARAM = {
  type: "boolean",
  description: "Model check (default true; AGENT_BATON_MODEL_CHECK=0 turns it off everywhere): the brief asks the receiver to state its running model and reasoning effort in the reply's first sentence, and the report's second line compares that with this dispatch and the gateway log. Pass false when the reply's first line must stay machine-readable.",
};
const modelCheckArg = (args) => (typeof args.model_check === "boolean" ? { modelCheck: args.model_check } : {});

startMcpStdioServer({
  name: "agent-baton-antigravity",
  version: BRIDGE_VERSION,
  instructions: [
    "Bidirectional bridge between Antigravity Desktop and Claude Desktop.",
    "For tasks originated by Claude: final completion is reported automatically by Antigravity's Stop hook; use reply_to_claude only for mid-task questions or progress updates.",
    "For Antigravity-originated collaboration with Claude: use claude_list_sessions, claude_send_message, or claude_new_task (passing your current Antigravity Conversation ID from <user_information>); when Claude finishes its turn, Claude's Stop hook automatically delivers the answer back into this Antigravity conversation.",
  ].join(" "),
  tools: [
    desktopDraftTool,
    {
      name: "get_origin_task",
      description: "Check whether the current Antigravity conversation was dispatched by Claude Desktop and inspect its origin metadata.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: {
            type: "string",
            description: "Current Antigravity Conversation ID (from <user_information> Conversation ID).",
          },
        },
        required: ["conversation_id"],
      },
    },
    {
      name: "reply_to_claude",
      description: "Send a mid-task question, blocker, or progress update back to the originating Claude Desktop session for a Claude-dispatched task. Do not call this merely to echo a final answer — the Stop hook automatically delivers your final response.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: {
            type: "string",
            description: "Current Antigravity Conversation ID.",
          },
          message: {
            type: "string",
            description: "Concise update or question for the originating Claude Desktop session.",
          },
          kind: {
            type: "string",
            enum: ["question", "update"],
            description: "Whether this requires a Claude decision/answer ('question') or is a progress sync ('update').",
          },
        },
        required: ["conversation_id", "message"],
      },
    },
    {
      name: "claude_list_sessions",
      description: "List live local Claude Desktop and background Claude Code sessions reachable via Named Pipe, plus tracked reverse tasks.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: {
            type: "string",
            description: "Optional Antigravity Conversation ID to filter trackedTasks.",
          },
        },
      },
    },
    {
      name: "claude_send_message",
      description: "Send a message to an existing live Claude Desktop or background session, waking it if idle. By default, Claude's Stop hook automatically delivers Claude's answer back to your Antigravity conversation.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: {
            type: "string",
            description: "Current Antigravity Conversation ID (where Claude's reply should be delivered back).",
          },
          claude_session_id: {
            type: "string",
            description: "Target Claude session UUID (from claude_list_sessions).",
          },
          prompt: {
            type: "string",
            description: "Message or self-contained task to send to the Claude session.",
          },
          wait_for_reply: {
            type: "boolean",
            description: "When true (default), Claude's Stop hook automatically sends its final reply back to this Antigravity conversation once.",
          },
          is_auto_followup: {
            type: "boolean",
            description: "Set true only for automated follow-ups without new human input (enforces anti-loop cap).",
          },
          attachments: {
            type: "array",
            items: { type: "string" },
            description: "Optional local file paths (PNG/JPG/PDF/logs/etc.) verified on disk and attached for Claude's Read tool.",
          },
          model_check: MODEL_CHECK_PARAM,
        },
        required: ["conversation_id", "claude_session_id", "prompt"],
      },
    },
    {
      name: "claude_new_task",
      description: "Start a new Claude Code conversation from Antigravity and automatically receive Claude's final reply back in this Antigravity conversation. Mode 'auto' (default) uses 'desktop_relay' only through the user's dedicated relay tab (set in Claude with bridge_relay_tab) or an explicit relay_session_id, because a relay request otherwise lands in someone's working tab; otherwise it runs 'background' (official `claude --bg`), which the user can import into the Claude Desktop sidebar — the bridge follows the imported session's new ID, so replies still arrive.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: {
            type: "string",
            description: "Current Antigravity Conversation ID (where Claude's reply should return).",
          },
          prompt: {
            type: "string",
            description: "Self-contained task brief for the new Claude session.",
          },
          cwd: {
            type: "string",
            description: "Absolute working directory for the new Claude session (e.g. 'E:\\\\Research' or 'D:\\\\Work\\\\MyApp').",
          },
          title: {
            type: "string",
            description: "Short display title for the new Claude session.",
          },
          model: {
            type: "string",
            description: "Optional Claude model override (e.g. 'opus', 'sonnet', or configured model ID).",
          },
          effort: {
            type: "string",
            description: "Optional reasoning effort ('low', 'medium', 'high', 'xhigh', 'max').",
          },
          visibility: VISIBILITY_PARAM,
          mode: {
            type: "string",
            enum: ["auto", "desktop_relay", "background"],
            description: "Launch mode: 'auto' (default: dedicated relay tab if live, else background), 'desktop_relay' (new visible Claude Desktop tab via the dedicated relay tab or an explicit relay_session_id), or 'background' (official `claude --bg`).",
          },
          relay_session_id: {
            type: "string",
            description: "Optional specific live Claude Desktop session UUID (or hostSessionId like local_...) to use as the desktop_relay launcher.",
          },
          exclude_relay_session_ids: {
            type: "array",
            items: { type: "string" },
            description: "Optional Claude session UUIDs or hostSessionIds (e.g. local_...) to never pick for desktop_relay.",
          },
          auto_notify: {
            type: "boolean",
            description: "When true (default), Claude's Stop hook delivers the reply back to this Antigravity conversation. Set false for main-controller handoff so Claude takes over directly with the user without waking this conversation.",
          },
          handoff: {
            type: "boolean",
            description: "Mark this new Claude session as the next main controller: the bridge appends full-read guidance for the current project document, this Antigravity conversation's raw log path, an exported full-conversation skeleton (every user input verbatim + your replies' prose) and the two-item handoff checklist to the brief. Auto-detected when auto_notify is false or the title/brief says 主控/交棒/handoff; pass false to suppress.",
          },
          allow_trusted_ancestor_cwd: {
            type: "boolean",
            description: "When false (default), background mode refuses untrusted sub-directories and reports any trusted parent workspace (e.g. E:\\\\Research). Set true to launch in the nearest trusted parent workspace (preserving its Claude MEMORY.md) while noting the target sub-project path in the prompt.",
          },
          attachments: {
            type: "array",
            items: { type: "string" },
            description: "Optional local file paths (PNG/JPG/PDF/logs/etc.) verified on disk and attached for Claude's Read tool.",
          },
          model_check: MODEL_CHECK_PARAM,
        },
        required: ["conversation_id", "prompt"],
      },
    },
    {
      name: "handoff_to_claude",
      description: "Hand main control from Antigravity to a fresh Claude session (auto_notify=false) and transfer in-flight tasks. The brief tells Claude to read the current handoff document in full by absolute path. Recent-turn previews, the raw log, an exported conversation skeleton, and the handoff checklist provide context; they do not replace the document.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: {
            type: "string",
            description: "Current Antigravity Conversation ID handing off control.",
          },
          cwd: {
            type: "string",
            description: "Absolute target project directory. To let background Claude launch in a trusted ancestor without changing the handoff document's project, set allow_trusted_ancestor_cwd=true.",
          },
          title: {
            type: "string",
            description: "Display title for the new Claude main-controller session.",
          },
          handoff_file: {
            type: "string",
            description: HANDOFF_FILE_INPUT_DESCRIPTION,
          },
          summary: {
            type: "string",
            description: "Concise takeover brief (decisions, git baseline, next steps, guardrails).",
          },
          model: {
            type: "string",
            description: "Optional Claude model override (e.g. 'claude-opus-5-5' or 'opus').",
          },
          effort: {
            type: "string",
            description: "Optional reasoning effort ('low', 'medium', 'high', 'xhigh', 'max').",
          },
          visibility: VISIBILITY_PARAM,
          mode: {
            type: "string",
            enum: ["auto", "desktop_relay", "background"],
            description: "Handoff auto requires a dedicated or explicit relay. Choose background explicitly to opt out.",
          },
          relay_session_id: {
            type: "string",
            description: "Optional specific awake Claude Desktop session UUID or hostSessionId to run start_session.",
          },
          exclude_relay_session_ids: {
            type: "array",
            items: { type: "string" },
            description: "Optional Claude session UUIDs or hostSessionIds to exclude from desktop_relay.",
          },
          allow_trusted_ancestor_cwd: {
            type: "boolean",
            description: "When background mode is used on an untrusted sub-directory, set true to launch in its nearest trusted parent workspace (preserving Claude MEMORY.md) while noting the target sub-project path.",
          },
          include_recent_turns: {
            type: "integer",
            description: "Number of recent turns from this Antigravity conversation to include (default 4, max 12).",
          },
          rebind_active_tasks: {
            type: "boolean",
            description: "When true (default), transfer active in-flight tasks and queued replies to the new Claude session.",
          },
          attachments: {
            type: "array",
            items: { type: "string" },
            description: "Optional local file paths to attach for Claude's Read tool.",
          },
        },
        required: ["conversation_id", "cwd"],
      },
    },
    {
      name: "claude_task_status",
      description: "Check the status of a reverse-dispatched Claude task or desktop_relay launch.",
      inputSchema: {
        type: "object",
        properties: {
          claude_session_id: {
            type: "string",
            description: "Target Claude session UUID.",
          },
          relay_id: {
            type: "string",
            description: "Relay ID returned by claude_new_task in desktop_relay mode.",
          },
        },
      },
    },
    {
      name: "claude_read_session",
      description: "Read the last N clean user/assistant turns of any local Claude Code session transcript (filtering out megabytes of raw tool results to save context tokens).",
      inputSchema: {
        type: "object",
        properties: {
          claude_session_id: {
            type: "string",
            description: "Target Claude session UUID.",
          },
          cwd: {
            type: "string",
            description: "Optional project directory hint to locate the transcript faster.",
          },
          tail_turns: {
            type: "integer",
            description: "Number of recent turns to return (default 6, max 40).",
          },
          max_chars_per_turn: {
            type: "integer",
            description: "Max characters per turn before clipping (default 3000).",
          },
        },
        required: ["claude_session_id"],
      },
    },
    {
      name: "bridge_health",
      description: "Check bridge sidecar version, discovered Antigravity projects, live Claude session count, notification status, and any queued pending deliveries.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "rebind_tasks",
      description: "Re-home in-flight tasks and queued replies from one controller session to another Antigravity conversation or Claude session (e.g. when handing control back from Neon to a fresh Opus tab).",
      inputSchema: {
        type: "object",
        properties: {
          from_agy_conversation_id: { type: "string" },
          from_claude_session_id: { type: "string" },
          to_claude_session_id: { type: "string" },
          to_agy_conversation_id: { type: "string" },
          conversation_ids: { type: "array", items: { type: "string" } },
          claude_session_ids: { type: "array", items: { type: "string" } },
          only_active: { type: "boolean" },
          flush_pending: { type: "boolean" },
        },
      },
    },
    {
      name: "council_start",
      description: "Launch an isolated back-to-back multi-family council (e.g. Claude Opus + Codex Astra/Sol) in parallel from this Antigravity conversation. When ALL members finish, the sidecar writes a consolidated report and wakes this Antigravity conversation ONCE.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: { type: "string", description: "Current Antigravity Conversation ID." },
          topic: { type: "string", description: "Short topic title." },
          prompt: { type: "string", description: "Self-contained read-only review/planning brief." },
          cwd: { type: "string", description: "Absolute working directory." },
          attachments: { type: "array", items: { type: "string" }, description: "Optional local images/PDFs/files." },
          members: {
            type: "array",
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
          timeout_sec: { type: "integer" },
          report_dir: { type: "string" },
        },
        required: ["conversation_id", "prompt"],
      },
    },
    {
      name: "council_status",
      description: "Inspect status and report path of a running or completed back-to-back council (or list recent councils).",
      inputSchema: {
        type: "object",
        properties: {
          council_id: { type: "string" },
          limit: { type: "integer" },
        },
      },
    },
    {
      name: "bridge_notify_config",
      description: "Read or update Windows Toast and Feishu (lark-cli/webhook) remote sentinel notification settings.",
      inputSchema: {
        type: "object",
        properties: {
          toast_enabled: { type: "boolean" },
          toast_min_duration_sec: { type: "integer" },
          feishu_enabled: { type: "boolean" },
          feishu_channel: { type: "string", enum: ["lark-cli", "webhook"] },
          feishu_user_id: { type: "string" },
          feishu_chat_id: { type: "string" },
          feishu_webhook_url: { type: "string" },
          feishu_min_duration_sec: { type: "integer" },
        },
      },
    },
    {
      name: "bridge_notify_test",
      description: "Test Windows Toast / Feishu notification connectivity (set dry_run: true to preview without sending).",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          body: { type: "string" },
          dry_run: { type: "boolean" },
        },
      },
    },
    {
      name: "bridge_hygiene_overview",
      description: "Unified cross-desktop cleanup view across Antigravity conversations, Claude live/tracked sessions, Codex threads, and councils. Present to the user before asking what to archive/delete.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          include_archived: { type: "boolean" },
          limit_per_source: { type: "integer" },
        },
      },
    },
    {
      name: "bridge_hygiene_cleanup",
      description: "Execute user-confirmed batch cleanup across Antigravity (archive/delete), Codex (archive or permanent delete via `codex delete --force <UUID>`), and Bridge ledgers. ONLY call after explicit user confirmation.",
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
      description: "Dispatch a task from Antigravity Desktop to Codex. Auto mode prefers the Codex Desktop Relay, otherwise dispatches plain tasks with persistent `codex exec --json`. Desktop mode or requires=['iab'|'chrome'|'desktop_control'|'human_takeover'] keeps dispatch on the native Desktop path and queues jobs while Relay is offline. This dispatch choice does not restrict the spawned thread's shell/exec tools.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: { type: "string", description: "Current Antigravity Conversation ID so Codex replies return automatically." },
          prompt: { type: "string", description: "Self-contained task prompt." },
          cwd: { type: "string" },
          title: { type: "string" },
          model: { type: "string", description: "Optional model (e.g. 'gpt-6.2-sol' or 'gpt-6.2-astra'; add a provider prefix such as 'provider/gpt-6.2-sol' if your gateway needs one)." },
          reasoning_effort: { type: "string" },
          service_tier: { type: "string", enum: ["default", "priority"], description: "Codex speed tier. 'default' (standard; used when omitted, even if the Codex UI is set to Fast) or 'priority' (Codex Fast mode) — only when the user asks for Fast. Applies to exec runs; desktop_relay and queue runs follow the Codex Desktop's own speed setting." },
          sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
          requires: {
            type: "array",
            items: { type: "string", enum: ["iab", "chrome", "desktop_control", "human_takeover"] },
            description: "Declare desktop host capabilities needed (e.g. ['iab'] for Codex built-in browser or ['desktop_control'] for Computer Use).",
          },
          visibility: VISIBILITY_PARAM,
          mode: { type: "string", enum: ["auto", "desktop_relay", "exec"] },
          attachments: { type: "array", items: { type: "string" } },
          timeout_sec: { type: "integer" },
          model_check: MODEL_CHECK_PARAM,
        },
        required: ["conversation_id", "prompt"],
      },
    },
    {
      name: "codex_send_message",
      description: "Send a follow-up message to an existing Codex thread from Antigravity Desktop.",
      inputSchema: {
        type: "object",
        properties: {
          conversation_id: { type: "string", description: "Current Antigravity Conversation ID." },
          codex_thread_id: { type: "string", description: "Target Codex thread UUID." },
          prompt: { type: "string" },
          mode: { type: "string", enum: ["auto", "desktop_relay", "exec", "queue"] },
          model: { type: "string" },
          reasoning_effort: { type: "string" },
          service_tier: { type: "string", enum: ["default", "priority"], description: "Codex speed tier. 'default' (standard; used when omitted, even if the Codex UI is set to Fast) or 'priority' (Codex Fast mode) — only when the user asks for Fast. Applies to exec runs; desktop_relay and queue runs follow the Codex Desktop's own speed setting." },
          attachments: { type: "array", items: { type: "string" } },
          cwd: { type: "string" },
          wait_for_reply: { type: "boolean" },
          model_check: MODEL_CHECK_PARAM,
        },
        required: ["conversation_id", "codex_thread_id", "prompt"],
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
      description: "Read clean recent user/assistant turns of any local Codex thread from its rollout JSONL.",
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
      name: "read_project_memory",
      description: PROJECT_MEMORY_TOOL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: "Absolute project directory path." },
          max_chars_per_file: { type: "integer", minimum: 500, maximum: 24000 },
        },
        required: ["cwd"],
      },
    },
  ],
  handlers: {
    bridge_desktop_draft: args => desktopDraft(args),
    async get_origin_task(args) {
      return await callBridge("task_status", { conversationId: args.conversation_id });
    },
    async reply_to_claude(args) {
      return await callBridge("reply_from_agy", {
        conversationId: args.conversation_id,
        message: args.message,
        kind: args.kind || "update",
      });
    },
    async claude_list_sessions(args) {
      return await callBridge("claude_list_sessions", {
        conversationId: args.conversation_id || null,
      });
    },
    async claude_send_message(args) {
      return await callBridge("claude_send_message", {
        conversationId: args.conversation_id,
        claudeSessionId: args.claude_session_id,
        prompt: args.prompt,
        waitForReply: args.wait_for_reply !== false,
        isAutoFollowup: Boolean(args.is_auto_followup),
        attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
        ...modelCheckArg(args),
      }, { timeoutMs: 30_000 });
    },
    async claude_new_task(args) {
      return await callBridge("routed_claude_new_task", {
        conversationId: args.conversation_id,
        prompt: args.prompt,
        cwd: args.cwd || process.cwd(),
        title: args.title,
        model: args.model,
        effort: args.effort,
        visibility: args.visibility,
        mode: args.mode || "auto",
        relaySessionId: args.relay_session_id,
        excludeRelaySessionIds: Array.isArray(args.exclude_relay_session_ids) ? args.exclude_relay_session_ids : undefined,
        autoNotify: args.auto_notify !== false,
        ...(typeof args.handoff === "boolean" ? { handoff: args.handoff } : {}),
        allowTrustedAncestorCwd: Boolean(args.allow_trusted_ancestor_cwd),
        attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
        ...modelCheckArg(args),
      }, { timeoutMs: 60_000 });
    },
    async handoff_to_claude(args) {
      return await callBridge("routed_handoff_to_claude", {
        originKind: "agy",
        conversationId: args.conversation_id,
        cwd: args.cwd || process.cwd(),
        title: args.title,
        handoffFile: args.handoff_file,
        summary: args.summary,
        model: args.model,
        effort: args.effort,
        visibility: args.visibility,
        mode: args.mode || "auto",
        relaySessionId: args.relay_session_id,
        excludeRelaySessionIds: Array.isArray(args.exclude_relay_session_ids) ? args.exclude_relay_session_ids : undefined,
        allowTrustedAncestorCwd: Boolean(args.allow_trusted_ancestor_cwd),
        includeRecentTurns: args.include_recent_turns,
        rebindActiveTasks: args.rebind_active_tasks !== false,
        attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
      }, { timeoutMs: 60_000 });
    },
    async claude_task_status(args) {
      return await callBridge("claude_task_status", {
        claudeSessionId: args.claude_session_id,
        relayId: args.relay_id,
      });
    },
    async claude_read_session(args) {
      return await callBridge("read_claude_session", {
        claudeSessionId: args.claude_session_id,
        cwd: args.cwd,
        tailTurns: args.tail_turns,
        maxCharsPerTurn: args.max_chars_per_turn,
      });
    },
    async bridge_health() {
      return await callBridge("ping", {});
    },
    async rebind_tasks(args) {
      return await callBridge("rebind_tasks", {
        fromAgyConversationId: args.from_agy_conversation_id,
        fromClaudeSessionId: args.from_claude_session_id,
        toClaudeSessionId: args.to_claude_session_id,
        toAgyConversationId: args.to_agy_conversation_id,
        conversationIds: Array.isArray(args.conversation_ids) ? args.conversation_ids : undefined,
        claudeSessionIds: Array.isArray(args.claude_session_ids) ? args.claude_session_ids : undefined,
        onlyActive: args.only_active !== false,
        flushPending: args.flush_pending !== false,
      }, { timeoutMs: 60_000 });
    },
    async council_start(args) {
      return await callBridge("council_start", {
        originKind: "agy",
        originAgyConversationId: args.conversation_id,
        topic: args.topic,
        prompt: args.prompt,
        cwd: args.cwd || process.cwd(),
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
      return await callBridge("routed_codex_new_task", {
        originKind: "agy",
        conversationId: args.conversation_id,
        prompt: args.prompt,
        cwd: args.cwd || process.cwd(),
        title: args.title,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        serviceTier: args.service_tier,
        sandbox: args.sandbox,
        requires: Array.isArray(args.requires) ? args.requires : undefined,
        visibility: args.visibility,
        mode: args.mode || "auto",
        attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
        timeoutSec: args.timeout_sec,
        ...modelCheckArg(args),
      }, { timeoutMs: 45_000 });
    },
    async codex_send_message(args) {
      return await callBridge("codex_send_message", {
        originKind: "agy",
        conversationId: args.conversation_id,
        codexThreadId: args.codex_thread_id,
        prompt: args.prompt,
        mode: args.mode || "auto",
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        serviceTier: args.service_tier,
        attachments: Array.isArray(args.attachments) ? args.attachments : undefined,
        cwd: args.cwd || process.cwd(),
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
    async read_project_memory(args) {
      return await callBridge("read_project_memory", {
        cwd: args.cwd,
        maxCharsPerFile: args.max_chars_per_file,
      });
    },
  },
});
