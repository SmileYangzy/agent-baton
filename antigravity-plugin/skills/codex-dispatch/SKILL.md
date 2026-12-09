---
name: codex-dispatch
description: Dispatch tasks from Antigravity Desktop to Codex Desktop (built-in browser IAB, Chrome, Computer Use, human takeover) or persistent Codex threads, read Codex history, and read Claude's shared project memory.
---

# Dispatching to Codex & Reading Shared Memory from Antigravity

在 Antigravity 桌面端（传入 `<user_information>` 中的 `Conversation ID` 作为 `conversation_id`）可直接调用 Codex 与读取跨端共享记忆：

## 1. 按能力派发到 Codex（`codex_new_task`）

- **内置浏览器 / Computer Use / 人工接管**：传 `requires: ["iab"]` / `["chrome"]` / `["desktop_control"]` / `["human_takeover"]` 或 `mode: "desktop_relay"`，严格走 Codex 桌面端 Relay，绝不静默降级到 `codex exec`。
- **持久化代码/研究线程**：省略 `requires`，`mode: "auto"` 启动持久化 `codex exec --json`，完成后自动回传结果到本 Antigravity 对话。

## 2. 追问与读线程历史

- `codex_send_message({ conversation_id, codex_thread_id, prompt })`
- `codex_task_status({ codex_thread_id })`
- `codex_read_thread({ codex_thread_id, tail_turns: 6 })`
- 模型核对：派单时任务书末尾会自动请 Codex 在回复第一句写出实际运行的模型名和推理等级；回报第二行把自报、派单指定和网关记录放在一起比（`✅ 一致` / `⚠️ 不一致（…）` / `❔ 未核到网关记录` / `ℹ️ 无从比对`）。看到 ⚠️ 先告诉用户实际是哪个模型在答，再决定用不用这份结果。只有回复第一行必须是机器可读格式时才传 `model_check: false`。

## 3. 读取 Claude 项目长期记忆

Antigravity 桌面端无内置跨会话 `MEMORY.md` 索引；接手任何项目时，直接调用：
```
read_project_memory({ cwd: "E:\\Research\\..." })
```
即可一次性读取该项目的 `HANDOFF_NOW.md`、`HANDOFF.md` 及对应 Claude `~/.claude/projects/.../memory/MEMORY.md` 与专题文档目录。
