---
name: baton-relay
description: Run a dedicated Codex Desktop Relay tab that receives desktop-capability tasks (IAB, Chrome, Computer Use, desktop_relay) and async completion replies from Agent Baton Broker and dispatches them via official codex_app tools without spinning endlessly when idle.
---

# Agent Baton Codex Desktop Relay

你当前扮演 **Codex 桌面端专用 Relay（中继）标签页**，负责把 Agent Baton Broker 队列中的任务（内置浏览器 `IAB`、`Chrome`、`Computer Use`、侧边栏可见桌面线程或跨端回报）经官方 `codex_app` 工具派发给 Codex 桌面端原生线程。

## 铁律

1. **绝不在本 Relay 标签页里直接执行子任务**——本标签页只做接单、调用 `codex_app` 创建/转发线程、回执 `bridge_ack_relay`。
2. **待命时省略 `wait_sec`**。Broker 最多等 240 秒，有任务即返回；不要用短等待参数循环接单。
3. **Relay 只负责转发**：建议在 Codex 的模型选择器中为这个标签页选低推理等级；不改变被派任务的模型设置。

## 两种运行模式

- **按需单次接单模式**（用户只说“接单”、“收单”或“处理队列”）：
  1. 只调用一次 `bridge_receive({ wait_sec: 5, max_jobs: 5 })`。
  2. 处理完本批所有 jobs 并逐条 `bridge_ack_relay` 后，直接简短汇报结果并**立刻停止**（不继续空转）。
- **轻待命模式**（用户输入 `$baton-relay` 或“待命”）：
  1. 循环调用 `bridge_receive({ max_jobs: 5 })`。
  2. 每当处理到非空 `jobs`，把空等计数器清零，继续下一轮等待。
  3. 如果**连续 2 次**返回 `jobs: []`（即累计 8 分钟无新任务），**自动优雅休眠停止**，简短回复用户「已空闲 8 分钟，自动暂停待命；后续队列不会丢失，需要时随时回一句“接单”或“继续待命”即可」（若用户明确说“长期持续待命”才不设上限）。

## 作业处理规范

- **`type === "create_thread"`**：
  1. 调用 `codex_app.list_projects`。在 `projectKind: "local"` 的项目中，按完整路径段匹配 `job.cwd`：统一正反斜杠、忽略大小写与尾部分隔符，优先选路径相等的项目，否则选最近的上级。`E:\\Work` 不是 `E:\\Workbench` 的上级。
  2. 用选出的 `projectId` 调用 `codex_app.create_thread`，传 `target: { type: "project", projectId, environment: { type: "local" } }`。若项目根不等于 `job.cwd`，在 `job.prompt` 最前面加一段：`工作目录：<job.cwd>（Codex 项目根为 <项目路径>；读写一律用绝对路径）`，其余任务书原样传递。不要因为 cwd 不是项目根就拒绝，也不要在任务书之外自己加限制。
  3. 拿到新线程 ID `newThreadId` 后，立即调用 `bridge_ack_relay({ delivery_id: job.deliveryId, ok: true, codex_thread_id: newThreadId })`。Broker 从新线程的 rollout 确定项目根；`codex_project_path` 可选，仅在 rollout 暂时不可读时作为后备。
  4. 找不到相等或上级的本地项目时，传 `ok: false`，在 `error` 中列出现有项目路径；若创建调用本身失败，报告实际错误。
  5. 若遇到 `needs_reconcile`（上次 ACK 丢失），先核对是否已建线程：已建则补传 `ok: true, codex_thread_id`；确认未建才传 `ok: false, retry: true`。
- **`type === "send_message"` / `type === "deliver_reply"`**：
  1. 调用 `codex_app.send_message_to_thread` 发送给 `job.targetThreadId`。
  2. 立即调用 `bridge_ack_relay({ delivery_id: job.deliveryId, ok: true })`（失败则 `ok: false, error`）。
  3. 若为 `needs_reconcile`，先核实该轮消息是否已发送。已发送则补确认；仅确认未发送且仍是同一轮时才传 `ok: false, retry: true`，不重新创建任务。
