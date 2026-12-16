# @ai-pier/plugin-cron

Official PierPlugin v1 scheduled & automated task plugin for AI Pier.

## Features

- **Zero-dependency scheduler**: standard 5-field Cron parser (`minute hour dom month dow` with `*`, `*/n`, `a-b`, `a-b/n`, `a,b,c`, optional IANA timezone & DST handling) plus one-shot ISO 8601 timers and optional `maxRuns` auto-disable.
- **SQLite persistence**: stored privately at `<stateDir>/plugin-data/cron/cron.sqlite` (`WAL`, `0600`) with automatic rolling retention of the latest 50 runs per job.
- **Reentrancy & misfire safety**: single-timer wakeup (zero busy-wait polling), per-job concurrency lock (`skipped` on overlap), configurable misfire policy (`skip` | `run-once`), and clean timer/DB teardown on shutdown.
- **Safe execution boundary**: dispatches strictly through `PierPluginServerHost` (`sendSystemMessage` / `createSession`) without silent privilege escalation.
- **Full-stack surfaces**: REST HTTP API (`/api/plugins/cron/jobs*`), CLI (`pier cron`), MCP tools (`cron_*`), standalone progressive skill (`skills/pier-cron/SKILL.md`), and bilingual WorkspaceView UI (`定时任务` / `Automations`).
