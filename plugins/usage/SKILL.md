## Multi-Channel & Cross-Device Token Usage (`@ai-pier/plugin-usage`)

Read-only exact token usage analytics across paired devices, runtimes (`claude`, `codex`, `agy`, `agy-app`), and channels (`native`, `provider:<id>`, `runtime_provider:<id>`, `external:inferred`). DeviceNodes run an isomorphic local incremental scanner under `<stateDir>/plugins/usage/usage.sqlite` and serve sanitized cursor-paginated deltas (`usage.delta`, `usage.summary`, `usage.status`) to the Hub without ever transferring conversation text or credentials. Offline devices retain cached history with online/sync metadata.

### CLI Commands

- `pier usage [--by channel|device|runtime|model|project|session] [--days <n> | --since today|7d|30d|90d|365d|all] [--device <id|local>] [--channel <id>] [--runtime <id>] [--model <name>] [--refresh] [--json]`
- `pier usage summary [--by channel|device|runtime|model|project|session] [--days <n> | --since <window>] [--device <id|local>] [--refresh] [--json]`
- `pier usage breakdown [--by model|agent|provider|device|runtime|channel|project|session] [--days <n> | --since <window>] [--device <id>] [--refresh] [--json]`
- `pier usage channels [--device <id>] [--scope <scope>] [--refresh] [--json]`
- `pier usage timeseries [--days <n> | --since <window>] [--bucket day|hour|auto] [--split-by none|channel|runtime|model|device] [--no-heatmap] [--device <id>] [--refresh] [--json]`
- `pier usage devices [--refresh] [--json]`
- `pier usage sessions [--days <n> | --since 30d] [--device <id>] [--limit 50] [--refresh] [--json]`
- `pier usage session <sessionId> [--device <id>] [--no-subagents] [--refresh] [--json]`
- `pier usage export [--format csv|json] [--view summary|calls] [--by channel|device] [--days <n> | --since 30d] [--device <id>]`
- `pier usage rescan [--full] [--device <id>]` (admin only; scans local Hub and syncs online remote devices)
- `pier usage quota [sessionId] [--device <id>] [--refresh] [--source <sourceBindingId> --agent <agent>|--provider <providerId>] [--json]` (also available as top-level `pier quota [sessionId]`; default read-only cached/passive view, pass `--refresh` to trigger active upstream refresh)

### Read-Only MCP Tools

- `usage_summary`: Aggregated token totals (4+2 orthogonal model: `input + output + cacheRead + cacheWrite = total`, plus separate `cacheWrite1h` and `reasoning`), cache hit rate, Today's Pace, ranked groups (including `groupBy: 'device'`), and per-device sync metadata.
- `usage_timeseries`: Hourly or daily stacked series (`splitBy=channel|device|runtime|model`) plus a 53-week daily heatmap, filterable by `device`.
- `usage_session`: Single-session channel, model, subagent, and recent-call breakdown (authorized via session ACL).
- `quota_read`: Authorized read-only account quota overview (optional `deviceId`) or single-session quota view (`sessionId`); never triggers upstream active refresh.
