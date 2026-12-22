---
name: pier-cron
description: Schedule recurring 5-field Cron jobs and one-shot timers in AI Pier to wake existing sessions or spawn new sessions safely.
---

# AI Pier Cron (`@ai-pier/plugin-cron`)

Schedule recurring 5-field Cron expressions (`minute hour dom month dow`) or one-shot ISO 8601 timers that deliver prompts to existing sessions or create new sessions via `PierPluginServerHost`.

## Quick Reference — CLI

- List jobs: `pier cron list [--enabled|--disabled] [--session <id>] [--kind cron|once] [--json]`
- Inspect job: `pier cron show <id> [--json]`
- Add recurring job: `pier cron add --name "Daily Check" --cron "0 9 * * *" --tz Asia/Shanghai --session <sessionId> --prompt "Summarize overnight CI status" --json`
- Add one-shot job: `pier cron add --name "Release Ping" --at "2026-12-31T09:00:00Z" --session <sessionId> --prompt "Verify rollout" --json`
- Add new-session job: `pier cron add --name "Weekly Audit" --cron "0 9 * * 1" --agent claude --cwd /path/to/repo --prompt "Run audit" --max-runs 10`
- Update job in place: `pier cron update <id> [--name <name>] [--schedule "<expr>" | --at "<iso>"] [--timezone <iana>] [--prompt <text>] [--enabled true|false] [--target-mode existing-session|new-session] [--session <id> | --agent <agent> --cwd <path>] [--device <id>|--clear-device] [--permission-mode <mode>|--clear-permission-mode] [--max-runs <n>|--clear-max-runs] [--misfire skip|run-once] [--json]`
- Pause / resume: `pier cron pause <id>` / `pier cron resume <id>`
- Run immediately: `pier cron run <id> [--json]`
- View history: `pier cron history <id> [--limit 20] [--json]`
- Remove job: `pier cron remove <id> [--json]`

Exit codes: `0` success, `1` runtime/execution failure, `2` invalid arguments/cron syntax, `3` job not found, `4` forbidden, `5` conflict.

## MCP Tools

- Read (`--access read`):
  - `cron_list`: list jobs with optional `enabled`, `sessionId`, `kind` filters.
  - `cron_history`: inspect up to 50 recent runs (`status`, `durationMs`, `sessionId`, `error`).
- Write (`--access read-write`):
  - `cron_upsert`: create (omit `id`) or update (provide `id`) a scheduled job.
  - `cron_toggle`: pause (`enabled: false`) or resume (`enabled: true`).
  - `cron_run`: trigger an immediate manual run.
  - `cron_remove`: delete a job and its rolling run history.

## Scheduling & Safety Rules

- Cron fields: `minute(0-59) hour(0-23) dom(1-31) month(1-12) dow(0-7, 0/7=Sun)`. Supports `*`, `*/n`, `a-b`, `a-b/n`, `a,b,c`, optional IANA `timezone`.
- Reentrancy lock: if a previous run of the same job is still `running`, overlapping triggers are recorded as `skipped`.
- Misfires: delayed triggers past the grace window follow `misfirePolicy` (`skip` by default, or `run-once` to catch up once).
- Privilege safety: existing-session jobs inherit the session's native permission mode without escalation; unattended confirmation-gated full-access modes are blocked by default.
