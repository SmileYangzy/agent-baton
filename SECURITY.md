# Security policy

## Supported versions

Only the latest release receives fixes.

| Version | Supported |
|---|---|
| 1.0.x | ✅ |

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting instead: **Security → Report a vulnerability** on this repository.

Include the affected version, the steps to reproduce and what an attacker could achieve. You should get a first response within a week.

## Threat model

Agent Baton is a local tool for a single Windows user.

- The broker listens on a named pipe in the user's local session namespace (`\\.\pipe\LOCAL\agent-baton-v1`) and opens no network ports. Another process running as the same user can talk to it, as it can to the apps themselves.
- The Antigravity adapter authenticates to the broker with a random 32-byte token stored in the state folder (`~/.agent-baton/control.key`).
- Dispatched tasks run with the target app's own permission settings and sandbox. Agent Baton doesn't grant any app more rights than it already has.
- The state folder holds task briefs, replies and conversation ids. Treat it like your chat history.

Issues that matter most: a way for another user or a remote party to reach the broker, a way to make an app run something the user did not dispatch, and leaks of credentials or environment variables into child processes or logs.
