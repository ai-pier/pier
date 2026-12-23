---
name: pier-briefing
description: Operate the AI Pier Needs-You queue and multi-instance Briefing Coordinators (0-model deterministic default, progressive hint, scoped coordinators, inline reply, resolve, snooze, digest, policy memory, schedule config) via `pier briefing` CLI and `briefing_*` MCP tools.
---

# AI Pier Briefing & Multi-Instance Coordinators (`@ai-pier/plugin-briefing`)

Use `@ai-pier/plugin-briefing` to triage multi-device / multi-group sessions with a zero-token deterministic Needs-You queue by default, plus optional `1..N` independent AI Coordinator instances scoped to the entire workspace, selected groups (including sub-groups), or standalone sessions.

## Architecture

- **Zero-Burden Default (0 Auto-Enabled Coordinators)**: Fresh installs start with 0 enabled AI coordinators (0 tokens, 0 background timers). Layer 1 deterministic collection (`approval.requested`, `waiting-input`, plugin `needs-human`/`no_progress`, `turn.failed`, and auto-resolve on `onHumanSend` / `approval.resolved`) works immediately at 0 cost.
- **Progressive Dismissible Onboarding Hint**: When 0 coordinators are enabled and the user has ≥ 3 active groups or ≥ 2 waiting lead/standalone sessions, a subtle dismissible hint suggests creating a Global Coordinator (`pier briefing onboarding dismiss`).
- **1..N Scoped Coordinators**: Each coordinator instance owns its own `name`, `enabled` flag, `scope` (`all` | `groups` with `includeDescendants` | `standalone`), bound session, policy memory, editable default prompt, debounce/morning/evening/cron schedule, 0-model switch, buffer, watermarks, digests, and audits. Every bound coordinator session is globally excluded from all coordinators' event ingestion to prevent recursion.
- **Fail-Visible & 0-Model Mode**: Toggle `deterministicOnly` per coordinator anytime. When AI digest fails or a coordinator session is unavailable, errors are surfaced honestly while the deterministic Needs-You list remains fully interactive.

## CLI Reference

All commands support `--json`:

- `pier briefing status [--coordinator <id>]` — queue counts, coordinator instances, onboarding hint, digest state
- `pier briefing list [--coordinator <id>] [--status open,snoozed] [--priority urgent|review|failed|digest] [--group <id>]`
- `pier briefing reply <id> "<text>" [--request-id <id>]` — send decision directly to target session and auto-resolve
- `pier briefing resolve <id> [--note "..."]` / `snooze <id>` / `dismiss <id>`
- `pier briefing digest [--coordinator <id>]` — trigger manual digest
- `pier briefing chat "<batch instruction>" [--coordinator <id>]` — send batch command to coordinator session
- `pier briefing coordinator list|show <id>|create|update <id>|delete <id>` — manage 1..N coordinator instances (`--name`, `--scope all|groups|standalone`, `--groups <csv>`, `--include-descendants true|false`, `--enabled true|false`, `--session <sessionId>`, `--deterministic-only`, `--debounce`, `--morning`, `--evening`, `--cron`, `--timezone`, `--notify`, `--prompt`)
- `pier briefing coordinator create-session --agent <agent> --cwd <cwd> [--coordinator <id>]`
- `pier briefing onboarding dismiss` — permanently dismiss the progressive onboarding hint
- `pier briefing memory list|upsert|delete [--coordinator <id>]`
- `pier briefing audits [--coordinator <id>]` / `audit-add [--coordinator <id>]`

## MCP Tools

- `briefing_status`, `briefing_coordinator_list`, `briefing_onboarding_dismiss`
- `briefing_list`, `briefing_resolve`, `briefing_dispatch_reply`, `briefing_upsert_item`, `briefing_audit_record`
- `briefing_memory_list`, `briefing_memory_upsert`, `briefing_memory_delete`
