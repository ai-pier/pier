---
name: pier-briefing
description: Operate the AI Pier Overview queue and multi-instance Coordinators (0-model deterministic default, progressive backlog hint, visibility toggle, scoped coordinators, inline reply, resolve, snooze, digest, policy memory, schedule config) via `pier briefing` CLI and `briefing_*` MCP tools.
---

# AI Pier Overview & Multi-Instance Coordinators (`@ai-pier/plugin-briefing`)

Use `@ai-pier/plugin-briefing` (**Overview / 总览**) to triage multi-device / multi-group sessions with a zero-token deterministic Overview queue by default, plus optional `1..N` independent AI Coordinator instances scoped to the entire workspace, selected groups (including sub-groups), or standalone sessions.

## Architecture

- **Zero-Burden Default (Hidden Until Activated, 0 Auto-Enabled Coordinators)**: Fresh installs start with `overviewEnabled = false` (hidden in primary nav / mobile tab bar / command palette) and 0 enabled AI coordinators (0 tokens, 0 background timers). Users can toggle primary navigation visibility anytime with zero restart via `pier briefing visibility --show|--hide` or **Plugins → Overview → Settings**.
- **Deterministic Overdue-Backlog Hint**: Directly evaluates `host.listAttention()` timestamps (`at`). Only when `!overviewEnabled && !dismissed && waitingCount >= 2 && oldestWaitingMs >= 30m` does a subtle sidebar banner offer one-click Overview activation (`pier briefing onboarding activate` / `dismiss` / `reset-hint`). Activating Overview enables the 0-token deterministic view without forcing an AI coordinator session.
- **1..N Scoped Coordinators**: Each coordinator instance owns its own `name`, `enabled` flag, `scope` (`all` | `groups` with `includeDescendants` | `standalone`), bound session, policy memory, editable default prompt, debounce/morning/evening/cron schedule, 0-model switch, buffer, watermarks, digests, and audits. Every bound coordinator session is globally excluded from all coordinators' event ingestion to prevent recursion.
- **Fail-Visible & 0-Model Mode**: Toggle `deterministicOnly` per coordinator anytime. When AI digest fails or a coordinator session is unavailable, errors are surfaced honestly while the deterministic Overview list remains fully interactive.

## CLI Reference

All commands support `--json`:

- `pier briefing status [--coordinator <id>]` — Overview visibility, queue counts, coordinator instances, backlog hint, digest state
- `pier briefing visibility --show|--hide` — zero-restart toggle for the primary navigation Overview entry
- `pier briefing onboarding activate|dismiss|reset-hint` — activate Overview (0-token), dismiss backlog reminder, or restore reminder
- `pier briefing list [--coordinator <id>] [--status open,snoozed] [--priority urgent|review|failed|digest] [--group <id>]`
- `pier briefing reply <id> "<text>" [--request-id <id>]` — send decision directly to target session and auto-resolve
- `pier briefing resolve <id> [--note "..."]` / `snooze <id>` / `dismiss <id>`
- `pier briefing digest [--coordinator <id>]` — trigger manual digest
- `pier briefing chat "<batch instruction>" [--coordinator <id>]` — send batch command to coordinator session
- `pier briefing coordinator list|show <id>|create|update <id>|delete <id>` — manage 1..N coordinator instances (`--name`, `--scope all|groups|standalone`, `--groups <csv>`, `--include-descendants true|false`, `--enabled true|false`, `--session <sessionId>`, `--deterministic-only`, `--debounce`, `--morning`, `--evening`, `--cron`, `--timezone`, `--notify`, `--prompt`)
- `pier briefing coordinator create-session --agent <agent> --cwd <cwd> [--coordinator <id>]`
- `pier briefing memory list|upsert|delete [--coordinator <id>]`
- `pier briefing audits [--coordinator <id>]` / `audit-add [--coordinator <id>]`

## MCP Tools

- `briefing_status`, `briefing_coordinator_list`, `briefing_onboarding_dismiss`
- `briefing_list`, `briefing_resolve`, `briefing_dispatch_reply`, `briefing_upsert_item`, `briefing_audit_record`
- `briefing_memory_list`, `briefing_memory_upsert`, `briefing_memory_delete`
