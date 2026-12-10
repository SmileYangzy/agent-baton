---
name: council-dispatch
description: Launch a blind, isolated back-to-back multi-family review or planning council (e.g. Antigravity Neon + Codex Astra/Sol) in parallel and receive ONE consolidated report once all reviewers finish.
---

# Back-to-Back Multi-Family Council (`agent-baton`)

Use `council_start` when you need independent, blind cross-family review or planning (e.g. architecture, paper/rebuttal review, visual figure audit) without members seeing each other's drafts.

## Current Claude Session Context
- Session ID: `${CLAUDE_SESSION_ID}`

## Workflow

1. **Prepare a self-contained read-only brief**:
   - State the exact question/decision, relevant absolute file paths, and evaluation criteria.
   - Optionally attach screenshots, charts, or PDFs via `attachments: [...]` (passed natively to Codex via `-i` and to Antigravity via `read_file`).
   - Do **not** include another model's draft opinion inside the brief (preserve strict blind isolation).

2. **Launch once with `council_start`**:
   - Pass `claude_session_id: "${CLAUDE_SESSION_ID}"`, `topic`, `prompt`, `cwd`, and optional `members` (default: `neon` on Antigravity `gemini-4-neon-xhigh` + `astra` on Codex `gpt-6.2-astra / medium`; the broker takes the Codex model from `AGENT_BATON_COUNCIL_CODEX_MODEL` when it is set).
   - Stop after launching — do **not** poll in a loop.

3. **Adjudicate on wakeup**:
   - When ALL members finish, the sidecar writes `council-report.md` and wakes this Claude session **once** with the summary and report path.
   - Read the full report, explicitly separate **consensus**, **disagreements**, and your **adopt/reject rationale** before presenting conclusions to the user.
