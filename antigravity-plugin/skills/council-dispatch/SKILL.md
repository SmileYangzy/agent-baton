---
name: council-dispatch
description: Launch a blind, isolated back-to-back multi-family review or planning council (e.g. Claude Opus + Codex Astra/Sol) in parallel from Antigravity and receive ONE consolidated report once all reviewers finish.
---

# Back-to-Back Multi-Family Council (`agent-baton`)

Use `council_start` from `agent-baton_baton` when you need independent, blind cross-family review or planning without members seeing each other's drafts.

## Workflow

1. **Prepare a self-contained read-only brief**:
   - State the exact question/decision, relevant absolute file paths, and evaluation criteria.
   - Optionally pass `attachments: [...]` for screenshots, charts, or PDFs.
   - Never leak another model's draft opinion into the brief.

2. **Launch once with `council_start`**:
   - Pass your current `conversation_id` (from `<user_information>`), `topic`, `prompt`, `cwd`, and optional `members` (default: `opus` via background Claude + `astra` via read-only Codex `gpt-6.2-astra / medium`; the broker takes these two models from `AGENT_BATON_COUNCIL_CLAUDE_MODEL` and `AGENT_BATON_COUNCIL_CODEX_MODEL` when they are set).
   - Stop after launching — do **not** poll in a loop.

3. **Adjudicate on wakeup**:
   - When ALL members reach terminal state, the sidecar writes `council-report.md` and wakes this Antigravity conversation **once** via `agentapi send-message --as-user`.
   - Synthesize consensus, disagreements, and your adopt/reject decisions for the user.
