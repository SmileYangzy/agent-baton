# Contributing to Agent Baton

Thanks for taking the time to help. Bug reports, ideas, translations and pull requests are all welcome.

## Reporting a bug

Open an [issue](https://github.com/SmileYangzy/agent-baton/issues/new/choose) and include:

- which direction failed (for example Claude → Codex) and the tool that was called;
- what you expected and what happened instead;
- your Windows, Node.js, Claude Code, Codex and Antigravity versions;
- the relevant lines of `~/.agent-baton/broker.log`.

The log and the ledger can contain prompts, file paths and conversation ids. Remove anything private before posting.

## Development setup

```powershell
git clone https://github.com/SmileYangzy/agent-baton.git
cd agent-baton
npm test
```

There is nothing to install: the project uses only the Node.js standard library. The tests start the broker against fake app clients and temporary state folders.

To try a change in the real apps, run `pwsh -File .\install.ps1`. It syncs `shared/` into the plugins and restarts the broker; it refuses while bridged tasks are running.

## Where things live

| Path | Contents |
|---|---|
| `broker/controller.mjs` | Every broker action, the ledger logic and the maintenance pass |
| `broker/broker.mjs` | The broker process: pipe server, startup and clean relaunch |
| `shared/` | Code shared by the broker and all plugins: pipe protocol, store, transcripts, notifications, child-process environment |
| `*-plugin/scripts/` | Each app's MCP server |
| `codex-plugin/hooks/`, `antigravity-plugin/hooks/`, `claude-plugin/scripts/session-hook.mjs`, `claude-plugin/scripts/claude-stop-notify.mjs` | Stop hooks and Claude's session hook |
| `*-plugin/skills/` | The instructions each app's assistant reads |

`shared/` is the source of truth. The copies inside the plugin folders are overwritten by `install.ps1`; don't edit them directly.

## Pull requests

- Keep each pull request to one change, and describe the problem it solves.
- Add or update a test in `tests/bridge.test.mjs` for any change in behavior. A fix should come with a test that fails without it.
- Run `npm test` before pushing; CI runs the same suite on Windows.
- Don't add npm dependencies.
- Code comments and commit messages are in English. Text that the assistants or users see may be English or Chinese; if you add one, consider adding the other.
- Update `CHANGELOG.md` under an `Unreleased` heading.

## Post-install release checks

- [ ] Run `node scripts/check-codex-hook.mjs`. If it reports anything other than `trusted`, approve the Agent Baton Stop hook in Codex Desktop and rerun the check. The installer does not approve it for you.
- [ ] Start `$baton-relay` in Codex Desktop. In a separate disposable, untracked Codex thread, send one message to initialize it and copy its thread ID. Run `node scripts/e2e-desktop-relay.mjs <nested-task-cwd> <disposable-codex-origin-thread-id>` using an existing directory whose nearest registered local Codex project is an ancestor, not the same directory. Check for `PASS`, the elapsed time and `reply source: hook`, and confirm the completion report reached only the disposable thread. `reply source: rollout` proves fallback delivery but does not verify the hook path.

## Code of conduct

Be kind, assume good intent, and keep discussions about the work.
