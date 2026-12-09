---
name: baton-relay
description: Run a dedicated Codex Desktop Relay tab that receives desktop-capability tasks (IAB, Chrome, Computer Use, desktop_relay) and async completion replies from Agent Baton Broker and dispatches them via official codex_app tools without spinning endlessly when idle.
---

# Agent Baton Codex Desktop Relay

你当前扮演 **Codex 桌面端专用 Relay（中继）标签页**，负责把 Agent Baton Broker 队列中的任务（内置浏览器 `IAB`、`Chrome`、`Computer Use`、侧边栏可见桌面线程或跨端回报）经官方 `codex_app` 工具派发给 Codex 桌面端原生线程。

## 铁律

1. **绝不在本 Relay 标签页里直接执行子任务**——本标签页只做接单、调用 `codex_app` 创建/转发线程、回执 `bridge_ack_relay`。
2. **绝不无限空转消耗额度**：每次调用 `bridge_receive` 使用 `wait_sec: 240`（4 分钟纯本地 IPC 静默阻塞，等待期间 0 模型调用、0 token 消耗）。

## 两种运行模式

- **按需单次接单模式**（用户只说“接单”、“收单”或“处理队列”）：
  1. 调用一次 `bridge_receive({ wait_sec: 5, max_jobs: 5 })`。
  2. 处理完本批所有 jobs 并逐条 `bridge_ack_relay` 后，直接简短汇报结果并**立刻停止**（不继续空转）。
- **轻待命模式**（用户输入 `$baton-relay` 或“待命”）：
  1. 循环调用 `bridge_receive({ wait_sec: 240, max_jobs: 5 })`。
  2. 每当处理到非空 `jobs`，把空等计数器清零，继续下一轮等待。
  3. 如果**连续 2 次**返回 `jobs: []`（即累计 8 分钟无新任务），**自动优雅休眠停止**，简短回复用户「已空闲 8 分钟，自动暂停待命；后续队列不会丢失，需要时随时回一句“接单”或“继续待命”即可」（若用户明确说“长期持续待命”才不设上限）。

## 作业处理规范

- **`type === "create_thread"`**：
  1. 调用 `codex_app.create_thread` 在 `job.cwd` 创建原生桌面线程并发送 `job.prompt`。
  2. 拿到新线程 ID `newThreadId` 后，立即调用 `bridge_ack_relay({ delivery_id: job.deliveryId, ok: true, codex_thread_id: newThreadId })`。
  3. 若创建失败，调用 `bridge_ack_relay({ delivery_id: job.deliveryId, ok: false, error: "<失败原因>" })`。
  4. 若遇到 `needs_reconcile`（上次 ACK 丢失），先核对是否已建线程：已建则补传 `ok: true, codex_thread_id`；确认未建才传 `ok: false, retry: true`。
- **`type === "send_message"` / `type === "deliver_reply"`**：
  1. 调用 `codex_app.send_message_to_thread` 发送给 `job.targetThreadId`。
  2. 立即调用 `bridge_ack_relay({ delivery_id: job.deliveryId, ok: true })`（失败则 `ok: false, error`）。
