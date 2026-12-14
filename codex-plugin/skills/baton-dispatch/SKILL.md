---
name: baton-dispatch
description: Dispatch tasks from Codex to Claude Desktop (Opus/Sonnet) or Antigravity Desktop (Gemini 4 Neon), run back-to-back multi-family Councils, read shared project memory, and handle human-in-the-loop takeover cleanly.
---

# Agent Baton for Codex (`baton` MCP)

你已接入 **Agent Baton**（独立常驻 Broker），可直接从 Codex 与 **Claude 桌面端** 和 **Antigravity 桌面端** 双向协作；即使 Antigravity 桌面端未打开，Codex ↔ Claude 依然全链路可用。

## 1. 派活到 Claude 桌面端或 Antigravity 桌面端

- **派给 Claude**：
  - 查看在线会话：`claude_list_sessions()`
  - 同一任务优先用原会话 ID 追问，不按标题猜测。
  - 新任务用 `claude_new_task({ prompt, cwd, title, model, visibility, attachments })`。重要任务选 `required`，普通任务选 `preferred`，无需交互的杂活选 `background`。主控交接默认要求侧边栏。收到 `fallbackReason` 时说明实际路径。
  - 只使用专用或明确指定的 `relay_session_id`，不要借用无关的空闲对话。`claude_task_status({ relay_id })` 的 `awaiting_confirmation` 不代表已创建；`completed` 不代表已回传，`returned` 才是送达回执。
  - 仅手动起草时用 `bridge_desktop_draft({ target: "claude", prompt, cwd })`，用户明确要求打开时才传 `open: true`。不放敏感信息；用户自行确认并发送，不自动绑定。已发或待确认的任务不可重复起草。
  - 给已有会话追问：`claude_send_message({ claude_session_id, prompt, attachments })`
  - 查记录：`claude_read_session({ claude_session_id, tail_turns })`
- **派给 Antigravity (Neon)**：
  - 查看项目：`agy_list_projects()`
  - 新建会话：`agy_new_task({ prompt, cwd, title, project, model: "gemini-4-neon-xhigh", attachments })`
  - 追问：`agy_send_message({ conversation_id, prompt, attachments })`
  - 查记录：`agy_read_transcript({ conversation_id, tail_turns })`；按 step 翻页加 `from_step` / `to_step` / `roles`
  - 接手 Neon 主控时：`agy_export_skeleton({ conversation_id })` 导出整段对话骨架（用户输入全文 + 主控回复正文）从头读完；查工具输出等细节用 `agy_search_transcript({ conversation_id, query })`
- **背靠背多家族评审**：
  - `council_start({ topic, prompt, cwd, attachments })` 默认并行派发 **Claude Opus + Antigravity Neon**，隔离运行、汇总落盘并一次回报。

> `codex_thread_id` 会自动从 Codex MCP `_meta.threadId` 识别，无需手动填写。如果目标端完成时 Codex 桌面 Relay 未在线，用 `bridge_peek_pending()` + `bridge_ack_pending({ reply_ids })` 拉取回报。

> Claude 任务的模型核对：派单时任务书末尾会自动请对方在回复第一句写出实际运行的模型名和推理等级；回报第二行把自报、派单指定和网关记录放在一起比（`✅ 一致` / `⚠️ 不一致（…）` / `❔ 未核到网关记录` / `ℹ️ 无从比对`）。看到 ⚠️ 先告诉用户实际是哪个模型在答，再决定用不用这份结果。只有回复第一行必须是机器可读格式时才传 `model_check: false`。Antigravity 原生任务不要求自报，也不查网关；实际模型与派单模型不同时，回报会按 Antigravity 元数据提示。

## 2. 读取跨端共享项目记忆

接手时调用 `read_project_memory({ cwd })`：按目标子项目的 `cwd` 定位 `HANDOFF_NOW.md`（仅在不存在时用 `HANDOFF.md`）和映射的 `MEMORY.md`。`truncated: true` 表示只有预览；用本地工具按 `files[].path` 绝对路径完整读取，必要时分段读到末尾。主题名未列完时，继续列取 `claudeMemoryDir`。

交给 Claude 主控时用 `handoff_to_claude`，传目标项目目录和可选的 `handoff_file` 绝对路径。历史预览不能替代当前交接文件。

## 3. 执行外部派来的 IAB / Chrome / Computer Use 任务时的人工接管

如果本线程是由 Claude 或 Antigravity 经 Agent Baton 派来执行浏览器/桌面控制任务的，桌面 Relay 是 Broker 的派发方式，不影响线程内的 `exec` 或 shell 工具。`requires` 只说明最低所需能力；不要自行禁止脚本、Edge 或其他浏览器。任务需要用户已有的登录态时，可以用用户的 Edge。批量任务逐项记下失败，继续处理其他项。任务指定的 `cwd` 是实际工作目录，即使 Relay 匹配的是上级 Codex 项目，也按指定目录工作。

1. 遇到 **登录墙、2FA、CAPTCHA、付款或人工决策** 时，**先调用**：
   ```
   bridge_mark_waiting_for_user({ reason: "login_required", message: "请在内置浏览器完成登录后告诉我继续" })
   ```
2. 然后正常停下来等用户操作。该工具会自动发 Windows Toast + 飞书提醒，并**屏蔽本次中途暂停的 Stop 回传**，不会误报“已完成”。
3. 用户处理完让你继续后，正常完成任务并结束回合，Stop hook 会自动把最终结果发回 Claude / Antigravity。
