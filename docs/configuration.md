# Configuration

Agent Baton works without configuration. This page lists what you can change.

## Environment variables

Set them in your user environment (System Properties → Environment Variables) so that every app and the broker see them. Restart the apps afterwards.

| Variable | Default | Effect |
|---|---|---|
| `AGENT_BATON_STATE_DIR` | `~/.agent-baton` | Folder for the ledger, logs, queues, briefs and run files |
| `AGENT_BATON_PIPE` | `\\.\pipe\LOCAL\agent-baton-v1` | Broker pipe name (mainly for tests; a non-default value makes clients start the broker directly instead of through WMI) |
| `AGENT_BATON_ADAPTER_PIPE` | `\\.\pipe\LOCAL\agent-baton-adapter-v1` | Pipe of the Antigravity adapter |
| `AGENT_BATON_BROKER_SCRIPT` | `broker/broker.mjs` of the installed copy | Broker entry point to start |
| `AGENT_BATON_BROKER_LAUNCH` | `wmi` on Windows | Set to `direct` to start the broker as a plain child process |
| `AGENT_BATON_NO_AUTOSTART` | unset | `1` stops plugins from starting the broker |
| `AGENT_BATON_CLAUDE_EXE` | found automatically | `claude` executable used for background sessions |
| `AGENT_BATON_CLAUDE_CONFIG_PATH` | `~/.claude.json` | Claude Code config, read for folder trust |
| `AGENT_BATON_CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Claude Code transcripts and project memory |
| `AGENT_BATON_CLAUDE_SESSIONS_DIR` | `~/.claude/sessions` | Claude Code's registry of live sessions |
| `AGENT_BATON_DESKTOP_SESSIONS_DIR` | Claude Desktop's `claude-code-sessions` folders | Claude Desktop session records, used to follow tabs whose session id changed |
| `AGENT_BATON_NO_DESKTOP_PROCESS_PROBE` | unset | `1` skips checking whether Claude Desktop is running |
| `AGENT_BATON_CODEX_EXE` | found automatically | `codex` executable |
| `CODEX_HOME` (or `AGENT_BATON_CODEX_HOME`) | `~/.codex` | Codex home folder |
| `AGENT_BATON_PROJECTS_DIR` | `~/.gemini/config/projects` | Antigravity project definitions |
| `AGENT_BATON_BRAIN_DIR` | `~/.gemini/antigravity/brain` | Antigravity conversation logs |
| `AGENT_BATON_MAGPIE_USAGE_PATH` | `~/.config/magpie/usage.jsonl` | Usage log of the Magpie model gateway, read for the "served model" line and the model check in reports |
| `AGENT_BATON_MODEL_CHECK` | on | `0` (or `off`, `false`, `no`) turns the model check off: briefs no longer ask the receiver for its running model and reports leave out the check line. A per-call `model_check` wins. Read by the broker when it starts |
| `AGENT_BATON_LARK_CLI` | `lark-cli` on `PATH` | `lark-cli` executable for Feishu notifications |
| `AGENT_BATON_COUNCIL_CLAUDE_MODEL` | `claude-opus-5-5` | Model of the Claude reviewer (`opus`) in the default review council |
| `AGENT_BATON_COUNCIL_CODEX_MODEL` | `gpt-6.3-astra` | Model of the Codex reviewer (`astra`) in the default review council |
| `AGENT_BATON_DEFAULT_CODEX_MODEL` | `gpt-6.2-sol` | Model of a Codex council member that names no model |

## Review council models

When `council_start` gets no `members`, it uses a default line-up:

| Started from | Members |
|---|---|
| Claude | `neon` (Antigravity, `gemini-4-neon-xhigh`) and `astra` (Codex, `AGENT_BATON_COUNCIL_CODEX_MODEL`, reasoning effort `medium`) |
| Codex | `opus` (background Claude, `AGENT_BATON_COUNCIL_CLAUDE_MODEL`, effort `xhigh`) and `neon` |
| Antigravity | `opus` and `astra` |

A Codex member you list without a `model` runs on `AGENT_BATON_DEFAULT_CODEX_MODEL` with reasoning effort `xhigh`.

The built-in values are bare model ids. If Codex or Claude Code reaches its models through a gateway that expects its own route names, set the variables to those names, for example `AGENT_BATON_COUNCIL_CODEX_MODEL=provider/gpt-6.3-astra`. The variables apply to councils only: `codex_new_task` and `claude_new_task` without a `model` use the default configured in Codex or Claude Code. The broker reads them when it starts, so restart it after a change (`install.ps1` does this).

## Notifications

Settings live in `notify.json` in the state folder. Change them by asking the assistant (`bridge_notify_config`, the same in all three apps), or edit the file:

```json
{
  "version": 1,
  "toast": {
    "enabled": true,
    "minDurationSec": 60,
    "events": ["error", "question", "council_done", "long_complete"]
  },
  "feishu": {
    "enabled": false,
    "channel": "lark-cli",
    "userId": "",
    "chatId": "",
    "webhookUrl": "",
    "minDurationSec": 60,
    "events": ["error", "question", "council_done", "long_complete"]
  }
}
```

- `minDurationSec`: only tasks that ran at least this long trigger `long_complete`.
- `feishu.channel`: `lark-cli` sends as your Feishu bot through `lark-cli`, to `chatId` if set, otherwise to `userId` (looked up automatically when empty); `webhook` posts to `webhookUrl`.
- Test with `bridge_notify_test`; `dry_run: true` previews without sending.

## Model check

Briefs sent with `codex_new_task`, `codex_send_message`, `claude_new_task` and `claude_send_message` end with a sentence asking the receiver to state the model and reasoning effort it is actually running in the first sentence of its reply, unless the brief already asks for that. Each report then carries one line under its header that compares the dispatch, that self-report and the gateway's record of the turn; the README's [Model check](../README.md#model-check) section explains the line.

- `model_check: false` on a single call leaves the sentence and the line out for that turn; `true` turns them on even when `AGENT_BATON_MODEL_CHECK=0`.
- Handoffs (`agy_handoff`, `handoff_to_claude`, or a dispatch the bridge treats as a handoff), council members and messages that expect no reply (`wait_for_reply: false`, `auto_notify: false`) never get the sentence.
- The gateway record comes from `AGENT_BATON_MAGPIE_USAGE_PATH`: requests with the conversation's session id inside the turn's time window, counting only those labeled as the target app (`codex`, `claude-desktop`, `claude`) or unlabeled. Without the log, or when the turn has no requests in it, the line says so and the reply is delivered as usual.
- The latest result is kept on the task (`lastModelCheck`) and returned by the status tools and the transcript readers as `modelCheck`, reduced to the verdict, the reasons, the line and the requested, self-reported and gateway model and effort; the reply's wording is never kept or returned. Sending the next turn clears it, and `codex_task_status` redoes it when the gateway logged the turn after the report went out.

Native Antigravity turns skip this check. Their reports use Antigravity metadata and warn if the actual model differs from the request.

## Codex speed tier

`codex_new_task` and `codex_send_message` accept `service_tier`:

- `default` (used when omitted): standard speed, even when *Fast* is on in the Codex UI, which writes `service_tier = "priority"` into the shared `~/.codex/config.toml`.
- `priority`: Codex Fast mode.

A follow-up keeps the tier of the thread's previous turn. The setting applies to `codex exec` runs; threads opened through the Codex relay tab follow Codex Desktop's own setting.

## State folder

| Path | Contents |
|---|---|
| `tasks.json` | The ledger: tasks, queued replies, councils and relay jobs |
| `config.json` | Bridge settings such as the Claude relay tab |
| `notify.json` | Notification settings |
| `control.key` | Token the Antigravity adapter uses to authenticate |
| `broker.log` | Broker log |
| `broker.pid`, `broker-path.txt` | The running broker |
| `codex-runs/` | Output, event stream and stderr of each `codex exec` turn |
| `briefs/` | Briefs too long for a command line |
| `replies/` | Original long replies when no matching per-turn output file is available. These private local files can contain sensitive text; retain them while queued deliveries or recipients need them. |
| `transcripts/` | Exported conversation skeletons |
| `spool-stops/`, `spool-claude-stops/`, `spool-codex-stops/` | Stop events from Antigravity, Claude and Codex saved while the broker was unreachable; replayed when it starts |

Uninstalling keeps this folder. Delete it yourself to remove all history.
