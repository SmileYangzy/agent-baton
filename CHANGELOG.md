# Changelog

All notable changes to Agent Baton. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

### Fixed
- Automatic follow-ups to Antigravity no longer stop after five turns by default. Older records cannot distinguish a deliberately configured `5` from the old default, so the broker treats both as unlimited without rewriting the records. New explicit limits still apply, including `5`. Follow-ups to Claude are unchanged.

## [1.1.0] - 2026-12-14

### Added
- Per-task `visibility`, explicit fallback reasons and receipt-aware `phase` on status queries. `bridge_desktop_draft` prepares a manual Claude Code or Codex draft without dispatching a task.
- **Model check.** Briefs sent to Codex and Claude end with a sentence asking the receiver to state the model and reasoning effort it is actually running in the first sentence of its reply (not added when the brief already asks; never added to handoffs, council members or messages that expect no reply). Each report's second line compares the dispatch, that self-report and the Magpie gateway's record of the turn, matched by session id, time window and client label, and flags any difference. A missing gateway record is reported as such and never blocks the reply. The result is also kept on the task and returned by the status and transcript tools.
- `model_check` argument on dispatch tools targeting Codex or Claude, and the `AGENT_BATON_MODEL_CHECK=0` environment variable to turn the check off.

### Changed
- Claude uses only registered or explicitly selected relay tabs. Handoffs default to a visible session. Upgrade the broker and MCP servers together.
- Claude startup leaves pending reports queued for an actual prompt or live delivery. Repeated empty Codex claims use the long wait. Immediate follow-ups after Stop wait for the previous exec writer to close.
- Long task reports and Antigravity updates now point to the original reply for that delivery. Codex recovery checks the matching turn, and long takeover notices identify the current status entry.
- Project memory identifies bounded previews and omitted topic names. Handoffs resolve the current document against the target project and distinguish missing or unreadable documents from available ones.
- Codex Desktop Relay now reports Stop hook trust, recovers missing completions from the local rollout, and forwards user-initiated follow-ups to the original sender. It routes nested working directories through the nearest registered local project and backs off repeated idle polls.
- Codex status and model verification now count desktop-created main requests without treating generated thread titles as evidence of the served model.
- Native Antigravity replies use Antigravity metadata to warn when the actual model differs from the request, without asking for a self-report or looking up the gateway.
- **Review council models are configurable.** The default council line-up and Codex members without a model now read `AGENT_BATON_COUNCIL_CLAUDE_MODEL`, `AGENT_BATON_COUNCIL_CODEX_MODEL` and `AGENT_BATON_DEFAULT_CODEX_MODEL`. Without them they use the bare model ids `claude-opus-5-5`, `gpt-6.3-astra` and `gpt-6.2-sol` instead of gateway-specific route names. Set the variables if your gateway needs its own names; see [docs/configuration.md](docs/configuration.md#review-council-models).
- Tool descriptions, skills and tests use neutral model examples.

### Fixed
- Hook scripts preserve UTF-8 characters split across input chunks.
- A late Codex Relay acknowledgment or retry can no longer change the state of a newer turn. Claude handoff proposals include the binding instructions for the new session.
- The installer preserves the process execution policy when relaunching, and the uninstaller works with Windows PowerShell 5.1.

## [1.0.0] - 2026-12-09

First public release.

### Added
- **Six directions.** Claude Desktop, Antigravity and Codex can each start tasks in the other two, send follow-ups, check status and read the other side's conversation.
- **Answers delivered back automatically.** Stop hooks in all three apps return the final answer to the conversation that asked.
  - Replies for sleeping or closed Claude tabs wait in a queue and are delivered when the tab wakes up.
  - Replies follow a tab whose CLI session id changes.
  - Replies stuck for 48 hours are flagged.
  - `bridge_pending_replies` lists replies that are still waiting and claims them into the current tab.
- **Native conversations.**
  - Antigravity tasks open as normal sidebar conversations.
  - Codex tasks run as resumable `codex exec` threads, or as native Codex Desktop threads through the Codex relay tab (`$baton-relay`).
  - Claude tasks run as background sessions, or as sidebar sessions through a Claude relay tab (`bridge_relay_tab`).
- **Built-in browser and Computer Use.** The broker dispatches tasks that need them through Codex Desktop, without restricting tools inside the spawned thread. `bridge_mark_waiting_for_user` pauses at login walls and CAPTCHAs.
- **Blind review councils** across model families, with one combined report.
- **Main-controller handoff** between apps (`agy_handoff`, `handoff_to_claude`, `rebind_tasks`). Handoff briefs carry the previous lead's raw log, an exported conversation skeleton and a checklist.
- **Transcript tools.** Read, page, search and export Antigravity conversations; read Claude sessions and Codex threads.
- **Served-model reporting.** Each report states the model and reasoning effort that actually answered the turn, taken from the Magpie gateway's usage log.
- **Codex speed tier.** `codex exec` runs use the standard tier unless `service_tier: "priority"` is requested.
- **Shared project memory, notifications and cleanup.** `read_project_memory`; Windows toast and Feishu notifications; one cleanup view across all apps.
- **A standalone broker.** It runs on a per-user named pipe, starts through WMI and gives every child process a clean environment. A maintenance pass runs every minute.
- **Installer, uninstaller and tests.** 42 tests, run in CI on Windows with Node 20, 22 and 24.

[Unreleased]: https://github.com/SmileYangzy/agent-baton/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/SmileYangzy/agent-baton/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/SmileYangzy/agent-baton/releases/tag/v1.0.0
