<div align="center">

<img src="assets/logo.png" width="120" alt="Agent Baton logo" />

# Agent Baton

**Let Claude, Codex and Antigravity hand work to each other — and bring the answers back on their own.**

[![Tests](https://github.com/SmileYangzy/agent-baton/actions/workflows/test.yml/badge.svg)](https://github.com/SmileYangzy/agent-baton/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Windows 10 | 11](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D6?logo=windows&logoColor=white)
![Node.js 20+](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

**English** · [简体中文](README.zh-CN.md)

</div>

Agent Baton connects three AI desktop apps that normally can't see each other: **Claude Desktop** (Claude Code), **Google Antigravity** and **OpenAI Codex** (desktop app and CLI). From any of them you can start a task in another, send follow-ups, read its conversation, and get the final answer delivered back into the conversation you started from. No copying prompts between windows, no checking every few minutes whether the other side is done.

Everything runs on your machine. A small broker listens on a per-user named pipe, and each app talks to it through its own plugin. No npm dependencies, no telemetry.

The name comes from the relay baton: work is handed to another agent, and handed back when it is done.

> **You, in Claude:** *"Ask Gemini in Antigravity to review `docs/design.md`, and have Codex audit the last commit. Don't let them see each other's notes."*
>
> Both start in their own apps, each in a normal sidebar conversation. When both are done, one combined report lands in your Claude tab.

## Contents

- [Why](#why)
- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Usage](#usage)
- [Opening sidebar conversations](#opening-sidebar-conversations)
- [Configuration](#configuration)
- [Security and privacy](#security-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Development](#development)
- [Contributing](#contributing) · [License](#license)

## Why

If you use more than one AI coding assistant, you have probably done all of these:

- asked a second model for an independent review, because a different model family catches different mistakes;
- moved to another app when one ran out of quota, and re-explained the whole context;
- pasted a prompt into another window, then kept switching back to see whether it was done.

Agent Baton turns each of these into a tool call. The assistant you are talking to dispatches the work, the other app does it in its own native conversation, and the answer comes back to you by itself.

## Features

| | |
|---|---|
| **Six directions** | Claude ⇄ Antigravity ⇄ Codex. Each app can start tasks in the other two, follow up, check status and read their transcripts. |
| **Answers come back by themselves** | Stop hooks in every app deliver the final answer into the exact conversation that asked. Sleeping or closed tabs get their replies when they come back; anything stuck for 48 hours is flagged. |
| **Native conversations** | Antigravity tasks open as normal sidebar conversations. Claude and Codex open sidebar sessions through a [relay tab](#opening-sidebar-conversations), or run as background sessions and `codex exec` threads you can still follow up on. |
| **Blind review councils** | Send one question to two or three model families in parallel. Members never see each other's drafts; you get a single report when all are done. |
| **Main-controller handoff** | Hand the lead role to another app in one call. The new lead gets your handoff file, the recent turns, the previous lead's raw log and a skeleton of the whole conversation, and tasks in progress are re-homed to it. |
| **Built-in browser and Computer Use** | The broker keeps these tasks on the native Codex Desktop dispatch path. This doesn't restrict shell or browser tools inside the spawned thread. |
| **Which model really answered** | Codex and Claude reports compare the requested, self-reported and [Magpie](#configuration) gateway models. Antigravity reports use native metadata and warn when the model differs from the request. See [Model check](#model-check). |
| **Shared project memory** | Any app can read a project's `HANDOFF*.md` files and Claude's `MEMORY.md`. |
| **Notifications** | Windows toasts and Feishu/Lark messages for long jobs, questions and errors. Optional. |
| **One cleanup view** | List and archive finished conversations across all three apps at once. |

## How it works

```mermaid
flowchart LR
    subgraph C["Claude Desktop"]
        CP["claude-plugin<br/>MCP server · hooks"]
    end
    subgraph A["Antigravity Desktop"]
        AP["antigravity-plugin<br/>adapter · MCP server · Stop hook"]
    end
    subgraph X["Codex Desktop / CLI"]
        XP["codex-plugin<br/>MCP server · Stop hook · relay skill"]
    end
    B(["Broker<br/>named pipe · task ledger · reply queue"])
    CP <--> B
    AP <--> B
    XP <--> B
```

- **Broker** (`broker/`). A standalone Node.js process that owns the named pipe `\\.\pipe\LOCAL\agent-baton-v1`, the task ledger (`~/.agent-baton/tasks.json`) and the queue of undelivered replies. The installer starts it, and any plugin starts it again if it isn't running. It is launched through WMI, so it keeps running when you close the app that started it.
- **Plugins**. Each app gets an MCP server (the tools the assistant calls) and a Stop hook (which tells the broker when a turn has ended). The Antigravity plugin also runs a small adapter inside Antigravity, because Antigravity conversations are created through its local agent API.
- **Delivery**. Answers reach Claude through Claude Code's local session socket, Antigravity through its agent API, and Codex through the [Codex relay tab](#opening-sidebar-conversations) (or by the thread checking `bridge_peek_pending`).

A round trip from Claude to Antigravity and back:

```mermaid
sequenceDiagram
    participant You
    participant Claude as Claude tab
    participant Broker
    participant Agy as Antigravity
    You->>Claude: "Ask Gemini to review the plan"
    Claude->>Broker: agy_new_task
    Broker->>Agy: new conversation + brief
    Note over Agy: works in its own sidebar conversation
    Agy-->>Broker: Stop hook: turn finished
    Broker-->>Claude: report with the final answer
    Claude->>You: summary
```

## Requirements

- **Windows 10 or 11.** The installer, the broker launcher and the toasts are Windows-specific.
- **Node.js 20 or newer** on `PATH` (developed on Node 24).
- **PowerShell 7** (`pwsh`) to run the installer.
- **At least two of the three apps:**
  - Claude Desktop with Claude Code (tested with Claude Code 2.1.335);
  - Google Antigravity Desktop, with plugin and sidecar support;
  - OpenAI Codex Desktop or the Codex CLI (tested with 26.1201).

Claude ⇄ Codex keeps working while Antigravity is closed. Tasks for Antigravity need Antigravity Desktop to be open.

## Installation

```powershell
git clone https://github.com/SmileYangzy/agent-baton.git
cd agent-baton
pwsh -File .\install.ps1
```

The installer:

1. copies `shared/` into the three plugin folders;
2. installs the Antigravity plugin into `~/.gemini/config/plugins/agent-baton`, where Antigravity hot-loads it within seconds;
3. starts the broker and checks that it answers;
4. installs the Claude Code plugin with the official `claude plugin` CLI;
5. installs the Codex plugin with `codex plugin` and adds the Agent Baton Stop hook to `~/.codex/hooks.json`, leaving everything else in that file alone.

Skip an app with `-SkipAntigravity`, `-SkipClaude` or `-SkipCodex`. While bridged tasks are still running, the installer won't restart the broker; wait for them or pass `-ForceRestart`.

Then:

- **Claude Desktop:** open a new tab (or run `/reload-plugins`) to load the tools.
- **Codex Desktop:** approve the one-time trust prompt for the `codex-stop.mjs` hook.
- **Antigravity:** nothing to do.

To check the connection, ask any of the assistants to *"check the Agent Baton health"*.

Upgrade with `git pull` followed by `install.ps1`. Keep the cloned folder where it is: Claude Desktop runs its plugin straight from `claude-plugin/`, and the broker and the Codex Stop hook run from this folder too. To uninstall, run `pwsh -File .\uninstall.ps1`; your history in `~/.agent-baton` is kept.

## Usage

You rarely call the tools by name. Ask in plain language; each plugin ships skills that teach the assistant when and how to use them: `/agy-dispatch`, `/codex-dispatch` and `/council-dispatch` in Claude; `/claude-dispatch`, `/codex-dispatch` and `/council-dispatch` in Antigravity; `$baton-dispatch` and `$baton-relay` in Codex.

| From ↓ · To → | Claude | Antigravity | Codex |
|---|---|---|---|
| **Claude** | — | `agy_new_task`, `agy_send_message` | `codex_new_task`, `codex_send_message` |
| **Antigravity** | `claude_new_task`, `claude_send_message` | — | `codex_new_task`, `codex_send_message` |
| **Codex** | `claude_new_task`, `claude_send_message` | `agy_new_task`, `agy_send_message` | — |

Things you can ask for:

```text
Ask Gemini in Antigravity to review docs/design.md and report back.
Have Codex fix the failing test in D:\Work\MyApp, then tell me what it changed.
Start a Claude session in D:\Work\MyApp to write unit tests for parser.ts.
Run a blind council on this plan with Gemini and Codex.
I'm almost out of quota. Hand the main-controller role over to Antigravity.
Which Agent Baton replies are still waiting for me?
```

The answer arrives as a new message in the conversation that asked:

```text
[Codex 任务回报] 本轮结束
✅ 模型核对：一致 — 派单指定 gpt-… / high，自报 gpt-… / high，网关记录 gpt-… / high
- 标题: Fix the failing parser test
- 请求模型: gpt-… (high)
- 实际服务: gpt-… / high (all 12 requests this turn)
### Codex 最终回复
The test failed because …
```

Report headers are currently in Chinese; see [Limitations](#limitations). Every tool is listed in [docs/tools.md](docs/tools.md).

### Model check

A worker that runs a different model than the one you asked for is easy to miss: a gateway may route the request elsewhere, a short model name may map to the wrong model, or a scheduled run may start on a default. So each brief sent with `codex_new_task`, `codex_send_message`, `claude_new_task` or `claude_send_message` ends with one sentence asking the receiver to state, first thing in its reply, the model and reasoning effort it is actually running:

```text
回复第一句请如实写出你实际运行的模型名和推理等级。
```

Nothing is added when the brief already asks for this. Handoffs, council members and one-way messages (`wait_for_reply: false`, `auto_notify: false`) don't get the sentence.

When the reply comes back, the line under the report header compares three sources:

- **派单指定**: the model and effort the dispatch asked for;
- **自报**: what the first sentence of the reply names (a short opener such as "收到。" before it is fine). Only the model name is kept, without a path or route around it. A sentence that only repeats the dispatch doesn't count, and when the sentence repeats it and then says what is actually running ("派单指定 X，但实际运行 Y"), Y counts;
- **网关记录**: with the Magpie gateway, the model and effort it logged for this turn. Requests are matched by the conversation's session id within the turn's time window, and only requests carrying the target app's client label (`codex`, `claude-desktop`, `claude`) or no label count.

```text
[Codex 任务回报] 本轮结束
⚠️ 模型核对：不一致（模型 网关≠派单、自报≠网关） — 派单指定 gpt-6.2-astra / xhigh，自报 gpt-6.2-astra / xhigh，网关记录 gpt-6-astra / xhigh
```

| The line starts with | Meaning |
|---|---|
| `✅ 模型核对：一致` | Everything that could be compared agrees |
| `⚠️ 模型核对：不一致（…）` | Something differs; the parentheses name the pair, such as `网关≠派单` (the gateway served another model than the one you asked for) or `自报≠网关`, or say that the gateway served this turn with more than one model or effort |
| `❔ 模型核对：未核到网关记录` | No gateway record for this turn: there is no Magpie log on this machine, or the app did not go through the gateway. The dispatch and the self-report are still compared |
| `ℹ️ 模型核对：无从比对` | The gateway has a record, but there is nothing to hold it against: no recognizable model was requested and the reply names none |

Names are compared word by word: `GPT-6.2 Sol`, `gpt-6.2-sol` and `provider/gpt-6.2-sol` agree, a short name such as `opus` agrees with `claude-opus-5-5`, and `gpt-6-astra` does not agree with `gpt-6.2-astra`. Models often know their family but not their exact version, so a self-report such as `GPT-6` agrees with `gpt-6.2-sol`; when the two disagree, trust the gateway record. The check never holds up or drops a reply. `codex_task_status`, `claude_task_status` and their transcript readers return the same result as `modelCheck` (the model and effort only, never the reply's wording); `codex_task_status` redoes it if the gateway logged the turn after the report went out.

**Native Antigravity turns** do not ask for a self-report or check the gateway. Their reports use Antigravity metadata for the actual model and warn if it differs from the request.

**Turning it off.** Pass `model_check: false` on a single dispatch, for example when the first line of the reply must be machine-readable. To turn it off everywhere, set `AGENT_BATON_MODEL_CHECK=0` in your user environment and run `install.ps1` again so the broker restarts with it. A per-call `model_check: true` still turns it on for that call.

### Replies to sleeping or closed tabs

Claude Desktop puts idle tabs to sleep. A reply for a sleeping tab waits in the broker's queue and arrives within about a minute of the tab waking up. If a tab was archived or will never come back, ask any Claude tab which replies are waiting (`bridge_pending_replies`) and claim them there. Replies stuck for 48 hours trigger a notification.

### Review councils

`council_start`, available in all three apps, sends the same question to several members at once, each in its own isolated conversation. When every member has answered, a single report comes back to you and is also saved to disk. Without a `members` list it uses a default line-up whose models you can change with environment variables ([docs/configuration.md](docs/configuration.md#review-council-models)).

### Main-controller handoff

`agy_handoff` (Claude → Antigravity) and `handoff_to_claude` (Antigravity or Codex → Claude) start a new lead conversation that talks to you directly instead of reporting back. The brief points to the current handoff document by absolute path. Open it locally and read through the end, in sections if necessary. The recent-turn previews, raw log, conversation skeleton and checklist are supplementary. [Project memory](docs/tools.md#project-memory-and-handoffs) uses bounded previews, not unlimited file transfers.

## Opening sidebar conversations

| Target | With a relay tab | Without one |
|---|---|---|
| **Antigravity** | A native sidebar conversation (no relay tab needed) | — |
| **Codex** | A native Codex Desktop thread | A persistent `codex exec` thread you can follow up on; it lives in Codex's CLI history rather than the desktop sidebar |
| **Claude** | A native sidebar session once confirmed and bound | A background session (`claude --bg`) you can import into the sidebar; replies follow the import |

The table describes ordinary tasks. Choose `visibility` for each new task. For follow-ups, reuse the conversation ID instead.

- `required`: use for important work, handoffs and human takeover. Codex queues the task without a relay. Claude refuses to launch without a dedicated or explicitly selected relay. Neither switches to a background process.
- `preferred`: try the sidebar first. The response includes `fallbackReason` if the task starts in the background.
- `background`: run routine checks without a sidebar tab. This conflicts with Codex desktop-only capabilities.

For a manual alternative, ask to prepare a draft, not send it. `bridge_desktop_draft` returns a link by default. Use `open: true` to ask Windows to open the composer, then check the folder and send it yourself. Drafts have no task binding or automatic reply. The URL contains the text and optional folder: leave out secrets. Never create another draft for a queued or unconfirmed job.

**Codex relay tab.** Open a chat tab in Codex Desktop, type `$baton-relay` in the message box and leave the tab open. It waits for jobs and opens a native thread for each one. Tasks that need the built-in browser, Chrome or Computer Use (`requires: ["iab" | "chrome" | "desktop_control" | "human_takeover"]`) always use native Desktop dispatch; they stay queued if the relay is offline. `requires` declares minimum capabilities, not restrictions on tools inside the thread. For nested working directories the relay uses the nearest registered local Codex project. It also pushes replies into Codex threads that started tasks elsewhere.

**Claude relay tab.** Register a dedicated tab once with `bridge_relay_tab` (`action: "set"`). It needs a live message channel, not a polling loop. Reopen the tab if it sleeps. The broker never borrows an unrelated idle tab. Approve a proposal in the relay tab if prompted. If no new session binds within ten minutes, the next maintenance pass notifies the sender. Check that the first task never started before trying again.

## Configuration

Most setups need no configuration. The settings people change most often:

| Variable | Effect |
|---|---|
| `AGENT_BATON_STATE_DIR` | Folder for the ledger, logs and queues (default `~/.agent-baton`) |
| `AGENT_BATON_CLAUDE_EXE`, `AGENT_BATON_CODEX_EXE` | Use a specific `claude` or `codex` executable |
| `CODEX_HOME` | Codex home folder (default `~/.codex`) |
| `AGENT_BATON_MAGPIE_USAGE_PATH` | Usage log of the Magpie model gateway, read for the "served model" line and the [model check](#model-check) (default `~/.config/magpie/usage.jsonl`); if the file doesn't exist the served-model line is left out and the model check says no gateway record was found |
| `AGENT_BATON_MODEL_CHECK=0` | Turn the [model check](#model-check) off: briefs no longer ask for the running model and reports leave out the check line (a per-call `model_check` still wins) |
| `AGENT_BATON_LARK_CLI` | Path to `lark-cli` for Feishu/Lark notifications |
| `AGENT_BATON_NO_AUTOSTART=1` | Never let a plugin start the broker |
| `AGENT_BATON_COUNCIL_CODEX_MODEL`, `AGENT_BATON_COUNCIL_CLAUDE_MODEL`, `AGENT_BATON_DEFAULT_CODEX_MODEL` | Models of the default review council (defaults `gpt-6.3-astra`, `claude-opus-5-5`, `gpt-6.2-sol`); set them when your gateway expects its own route names |

Every variable, the notification settings and the files in the state folder are described in [docs/configuration.md](docs/configuration.md).

**Codex speed tier.** Codex Desktop, the VS Code extension and the CLI share `~/.codex/config.toml`, and turning on *Fast* in the UI writes `service_tier = "priority"` there. Tasks the bridge runs with `codex exec` explicitly use the standard tier unless you ask for `service_tier: "priority"`. Threads opened through the Codex relay tab follow Codex Desktop's own setting.

## Security and privacy

- **Local only.** The broker listens on a named pipe in your Windows session's local namespace and opens no network ports. The Antigravity adapter authenticates with a random 32-byte token kept in the state folder.
- **No telemetry.** The only outbound traffic is the Feishu/Lark notifications you turn on yourself.
- **Clean child processes.** Programs the broker starts (`claude --bg`, `codex exec`) get your normal user environment, not the session variables and credentials of whichever app happened to start the broker.
- **The apps' own permissions apply.** A dispatched task runs under the target app's permission settings and sandbox. Review what you dispatch as you would review what you type.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Troubleshooting

<details>
<summary><b>A reply never arrived</b></summary>

The target tab is probably asleep or closed. Ask any Claude tab which Agent Baton replies are waiting (`bridge_pending_replies`). Sleeping tabs get their replies when they wake up; claim the replies of tabs that are gone. The broker log is `~/.agent-baton/broker.log`.
</details>

<details>
<summary><b>The installer refuses to restart the broker</b></summary>

Bridged tasks are still running. Wait for them to finish, or run `install.ps1 -ForceRestart`; running tasks will then report an error.
</details>

<details>
<summary><b><code>failed to remove existing plugin cache entry … (os error 32)</code> during install</b></summary>

Codex Desktop has the plugin loaded. The installer updates the loaded copy in place; restart Codex Desktop to make it pick up a new version number.
</details>

<details>
<summary><b>A new Claude session didn't show up in the sidebar</b></summary>

Check `claude_task_status`. `awaiting_confirmation` means the relay received the request but no session has bound yet. `expired` indicates a timeout. Background sessions can be imported from the sidebar.
</details>

<details>
<summary><b>Codex tasks run in Fast mode</b></summary>

Only threads opened through the Codex relay tab follow the Fast setting of Codex Desktop. `codex exec` tasks use the standard tier unless you ask for priority.
</details>

## Limitations

- **Windows only for now.** The pipe protocol is portable; the installer, the WMI launcher and the toasts are not.
- **Report headers and some tool messages are in Chinese.** Translations are welcome.
- **Claude may require confirmation** in the relay tab or when opening a workspace link.
- **The Antigravity side relies on Antigravity's local plugin, sidecar and agent APIs**, which may change between releases.

## Development

```powershell
npm test          # same as: node --test tests/bridge.test.mjs
```

The test suite (48 tests) runs the broker against fake app clients in temporary state folders.

```text
broker/              Broker process and the controller that implements every action
shared/              Code used by everything; install.ps1 copies it into each plugin
claude-plugin/       Claude Code plugin: MCP server, hooks, skills
codex-plugin/        Codex plugin: MCP server, Stop hook, skills (including the relay skill)
antigravity-plugin/  Antigravity plugin: adapter sidecar, MCP server, Stop hook, skills
tests/               node:test suite
install.ps1          Installer and upgrader
uninstall.ps1        Uninstaller (keeps your history)
```

Edit shared code in `shared/`, not in the plugin copies, and run `install.ps1` before trying a change in the apps.

## Contributing

Bug reports, ideas and pull requests are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md). Changes in each version are in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE) © SmileYangzy

Claude, Codex and Antigravity are products and trademarks of Anthropic, OpenAI and Google. Their marks appear in the project icon only to show which apps Agent Baton connects. Agent Baton is an independent project, not affiliated with or endorsed by them.
