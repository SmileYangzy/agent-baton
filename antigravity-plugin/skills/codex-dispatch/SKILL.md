---
name: codex-dispatch
description: Dispatch tasks from Antigravity Desktop to Codex Desktop (built-in browser IAB, Chrome, Computer Use, human takeover) or persistent Codex threads, read Codex history, and read Claude's shared project memory.
---

# Dispatching to Codex & Reading Shared Memory from Antigravity

在 Antigravity 桌面端（传入 `<user_information>` 中的 `Conversation ID` 作为 `conversation_id`）可直接调用 Codex 与读取跨端共享记忆：

## 1. 按能力派发到 Codex（`codex_new_task`）

有对应的任务线程时，先用 `codex_send_message` 追问原 ID，不按标题猜测。新任务由主控选 `visibility`，不同时指定非 `auto` 的 `mode`：

- `required`：重要开发、长期任务或需要人工接管。没有中转时排队，不能改发后台。
- `preferred`：希望出现在侧边栏，但也可以后台执行。返回 `fallbackReason` 时向用户说明实际路径。
- `background`：查日志、一次性核对、批量整理等无需交互的任务，即使中转在线也不占侧边栏。

`queued` 只是入队，`dispatched` 不等于已建线程。用 `codex_task_status({ task_id })` 查 `phase`。`completed` 表示执行结束，`returned` 表示回报已送达目标通道。只需要手动起草时才用 `bridge_desktop_draft({ target: "codex", prompt, cwd })`。不要在链接中放入密钥；用户明确要求打开时才传 `open: true`。需用户发送，无回传绑定；不要为已排队或已发出的任务再开草稿。

- **内置浏览器 / Computer Use / 人工接管**：传 `requires: ["iab"]` / `["chrome"]` / `["desktop_control"]` / `["human_takeover"]` 或 `mode: "desktop_relay"`，Broker 通过 Codex 桌面端 Relay 派单；Relay 离线时留在队列。这里说的是 Broker 的派发模式，不限制线程内的 `exec` 或 shell 工具。
- **持久化代码/研究线程**：用 `codex_new_task({ conversation_id, prompt, cwd, visibility })`。后台 `codex exec` 线程也支持追问。
- **任务书**：`requires` 只声明最低所需能力，不是工具白名单。不要另加 shell、脚本、Edge 或其他浏览器禁令；如果需要用户已有的登录态，可让 Codex 使用用户的 Edge。批量任务记录失败项并继续处理其他项，不写“首个失败就停”。`cwd` 填实际工作目录，Relay 会匹配最近的上级 Codex 项目。收到 `briefWarnings` 时按原句检查是否误限工具；收到 Stop hook 信任提醒时，请用户在 Codex 中信任该 hook。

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
按目标子项目的 `cwd` 定位 `HANDOFF_NOW.md`（仅在不存在时用 `HANDOFF.md`）和映射的 `MEMORY.md`。`truncated: true` 表示只有预览；用本地工具按 `files[].path` 绝对路径完整读取，必要时分段读到末尾。主题名未列完时，继续列取 `claudeMemoryDir`。
