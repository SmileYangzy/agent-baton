---
name: codex-dispatch
description: Dispatch tasks from Claude Desktop to Codex Desktop (for built-in browser IAB, Chrome, Computer Use, or human takeover) or persistent Codex threads, read Codex thread history, and access shared project memory.
---

# Dispatching to Codex via Agent Baton

在 Claude 桌面端（当前会话 `${CLAUDE_SESSION_ID}`）下，可通过 `baton` MCP 直接调用 Codex（即便 Antigravity 桌面端关闭也完全可用）：

在 Claude Desktop 中，GPT 子代理默认用原生会话：先调用 `start_session`，再切换模型；若新目录需要手动确认信任、当前轮由其他会话触发而无法启动原生会话，或任务需要只读沙箱隔离，则使用 `codex_new_task`。

## 1. 按能力自动路由（`codex_new_task`）

有对应的任务线程时，先用 `codex_send_message` 追问原 ID，不按标题猜测。新任务由主控选 `visibility`，不同时指定非 `auto` 的 `mode`：

- `required`：重要开发、长期任务或需要人工接管。没有中转时排队，不能改发后台。
- `preferred`：希望出现在侧边栏，但也可以后台执行。返回 `fallbackReason` 时向用户说明实际路径。
- `background`：查日志、一次性核对、批量整理等无需交互的任务，即使中转在线也不占侧边栏。

`queued` 只是入队，`dispatched` 不等于已建线程。用 `codex_task_status({ task_id })` 查 `phase`。`completed` 表示执行结束，`returned` 表示回报已送达目标通道。只需要手动起草时才用 `bridge_desktop_draft({ target: "codex", prompt, cwd })`。不要在链接中放入密钥；用户明确要求打开时才传 `open: true`。需用户发送，无回传绑定；不要为已排队或已发出的任务再开草稿。

- **需要 Codex 桌面端独有能力**（内置浏览器 `IAB`、本机 `Chrome`、桌面 `Computer Use` 或中途需要人工接管登录/验证码）：
  - 必须显式传 `requires`，例如：
    ```json
    {
      "prompt": "用内置浏览器打开 xxx 检查渲染状态并截图到 E:\\...\\out.png",
      "cwd": "E:\\Research\\...",
      "requires": ["iab"],
      "claude_session_id": "${CLAUDE_SESSION_ID}"
    }
    ```
  - 含 `requires`（`"iab" | "chrome" | "desktop_control" | "human_takeover"`）或 `mode: "desktop_relay"` 时，Broker 通过 Codex 桌面端 Relay 派单；Relay 离线时留在队列。这里说的是 Broker 的派发模式，不限制线程内的 `exec` 或 shell 工具。
  - 若返回 `status: "waiting_for_desktop"`，提示用户在 Codex 桌面端开一个聊天标签页、在底部聊天框输入 `$baton-relay` 即可自动接单并在完成后通过 Stop hook 回报本会话。
  - 若 Codex 执行中调用了 `bridge_mark_waiting_for_user`（需要人工登录/2FA/验证码），本会话会收到暂停提示，等用户处理完后 Codex 会继续执行并在最终结束时自动回传结果。

- **纯代码 / 文本 / 持久化线程任务**（无需内置浏览器）：
  - 调用 `codex_new_task({ prompt, cwd, visibility, model: "gpt-6.2-sol", reasoning_effort: "xhigh", claude_session_id: "${CLAUDE_SESSION_ID}" })`。后台 `codex exec` 线程也支持追问。
  - `model` 写你的 Codex 能用的模型名；经网关转发、需要供应商前缀时写成 `<provider>/gpt-6.2-sol` 的形式。不传 `model` 时用 `~/.codex/config.toml` 里的默认模型。
  - 速度档默认是标准档（`service_tier: "default"`），即使用户在 VS Code / 桌面端 Codex 里开了 Fast 也不会跟着走；只有用户明确要 Fast 时才传 `service_tier: "priority"`。档位只对 exec 生效，desktop_relay 与 queue 由 Codex 桌面端自己的设置决定。

**任务书**：`requires` 只声明最低所需能力，不是工具白名单。不要另加 shell、脚本、Edge 或其他浏览器禁令；如果需要用户已有的登录态，可让 Codex 使用用户的 Edge。批量任务记录失败项并继续处理其他项，不写“首个失败就停”。`cwd` 填实际工作目录，Relay 会匹配最近的上级 Codex 项目。收到 `briefWarnings` 时按原句检查是否误限工具；收到 Stop hook 信任提醒时，请用户在 Codex 中信任该 hook。

## 2. 追问、查状态与读历史

- 追问已有线程：`codex_send_message({ codex_thread_id, prompt, claude_session_id: "${CLAUDE_SESSION_ID}" })`
- 查状态 / 查 Relay 在线：`codex_task_status({ codex_thread_id })`（含最近一轮与全线程的实际服务模型和推理等级，按会话读自 Magpie 网关 `usage.jsonl`；完成回报里也有“实际服务”一行，同一线程第 N 轮的回报标题带轮次）
- 模型核对：派单时任务书末尾会自动请对方在回复第一句写出实际运行的模型名和推理等级；回报第二行把自报、派单指定和网关记录放在一起比（`✅ 一致` / `⚠️ 不一致（…）` / `❔ 未核到网关记录` / `ℹ️ 无从比对`）。看到 ⚠️ 先告诉用户实际是哪个模型在答，再决定用不用这份结果。只有回复第一行必须是机器可读格式时才传 `model_check: false`。
- 读干净对话记录（自动剔除 AGENTS.md 模板噪声）：`codex_read_thread({ codex_thread_id, tail_turns: 6 })`
- `read_project_memory({ cwd })`：按目标子项目的 `cwd` 定位 `HANDOFF_NOW.md`（仅在不存在时用 `HANDOFF.md`）和映射的 `MEMORY.md`。`truncated: true` 表示只有预览；用本地工具按 `files[].path` 绝对路径完整读取，必要时分段读到末尾。主题名未列完时，继续列取 `claudeMemoryDir`。
