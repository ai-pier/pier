## Multi-Channel Token Usage (`@ai-pier/plugin-usage`)

Read-only exact token usage analytics across runtimes (`claude`, `codex`, `agy`, `agy-app`) and channels (`native`, `provider:<id>`, `runtime_provider:<id>`, `external:inferred`). Stored in a private `<stateDir>/usage.sqlite` without reading credentials or probing private external quota APIs.

### CLI Commands

- `pier usage [--by channel|runtime|model|device|project|session] [--since today|7d|30d|90d|365d|all] [--channel <id>] [--runtime <id>] [--model <name>] [--json]`
- `pier usage session <sessionId> [--no-subagents] [--json]`
- `pier usage export [--format csv|json] [--view summary|calls] [--by channel] [--since 30d]`
- `pier usage rescan [--full]` (admin only)

### Read-Only MCP Tools

- `usage_summary`: Aggregated token totals (4+2 orthogonal model: `input + output + cacheRead + cacheWrite = total`, plus separate `cacheWrite1h` and `reasoning`), cache hit rate, Today's Pace, and ranked groups.
- `usage_timeseries`: Hourly or daily stacked series (`splitBy=channel|runtime|model|device`) plus a 53-week daily heatmap.
- `usage_session`: Single-session channel, model, subagent, and recent-call breakdown (authorized via session ACL).
