---
name: pier-briefing
description: Operate the AI Pier Needs-You queue and Global Coordinator briefing workflow (status, list, inline reply, resolve, snooze, digest, policy memory, schedule config) via `pier briefing` CLI and `briefing_*` MCP tools.
---

# AI Pier Briefing & Global Coordinator (`@ai-pier/plugin-briefing`)

Use `@ai-pier/plugin-briefing` to triage multi-device / multi-coordinator sessions with zero-token deterministic collection plus an optional Global Coordinator session.

## Architecture

- **Layer 1 (0 Token, Deterministic)**: Captures `approval.requested`, `waiting-input`, plugin escalations (`needs-human` / `no_progress`), and `turn.failed` in real time; auto-resolves on human reply (`onHumanSend`), `approval.resolved`, or escalation closure; buffers `turn.completed` conclusions (≤ 2 KB per turn) with `(sessionId, lastProcessedTurnId)` watermarks while skipping archived sessions, managed child sessions, and the coordinator session itself.
- **Layer 2 (Global Coordinator)**: Standard Pier session with persistent policy memory (`briefing_memory_*`), editable default prompt, silent debounce batching, morning/evening/custom 5-field Cron digests, and manual `digest`.
- **Fail-Visible & 0-Model Mode**: Toggle `deterministicOnly` anytime. When AI digest fails or coordinator is unavailable, errors are surfaced honestly while the deterministic Needs-You list remains fully interactive.

## CLI Reference

All commands support `--json`:

- `pier briefing status` — queue counts, coordinator status, last digest state, next scheduled run
- `pier briefing list [--status open,snoozed] [--priority urgent|review|failed|digest] [--group <id>]`
- `pier briefing reply <id> "<text>" [--request-id <id>]` — send decision directly to target session and auto-resolve
- `pier briefing resolve <id> [--note "..."]`
- `pier briefing snooze <id> [--minutes 30 | --until <iso>]`
- `pier briefing dismiss <id>`
- `pier briefing digest` — trigger manual digest immediately
- `pier briefing chat "<batch instruction>"` — send natural-language batch command to Global Coordinator
- `pier briefing coordinator create --agent <agent> --cwd <cwd>`
- `pier briefing config get`
- `pier briefing config set [--coordinator <id>] [--deterministic-only true|false] [--debounce 300] [--morning true --morning-time 09:30] [--evening true --evening-time 21:30] [--cron "0 14 * * 1-5"] [--timezone Asia/Shanghai] [--notify true|false] [--prompt "..."] [--reset-prompt]`
- `pier briefing memory list|upsert|delete`
- `pier briefing audits` / `pier briefing audit-add`

## MCP Tools

- `briefing_status`, `briefing_list`, `briefing_resolve`, `briefing_dispatch_reply`, `briefing_upsert_item`, `briefing_audit_record`
- `briefing_memory_list`, `briefing_memory_upsert`, `briefing_memory_delete`
