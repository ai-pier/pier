# Pier Cross-Device Sync Plugin (`@ai-pier/plugin-sync`)

Use this plugin to inspect cross-device configuration sync status, manage participating devices and automatic Git backup policy, and preview/apply dry-run sync plans.

## Safety Boundaries

- MCP tools are strictly read-only and redacted (`sync_status`, `sync_plan_get`).
- Applying plans, resolving conflicts, rolling back snapshots, and modifying native configs must be performed explicitly by the user via Pier Web Settings or `pier sync` CLI.
- Never place plaintext API keys, Bearer tokens, or URL-embedded credentials into synced assets or Git remotes; always use `${ENV_VAR}` references or local SSH Agent / credential helpers.

## Read-Only Agent Tools

- `sync_status`: Inspect Hub role, managed asset counts, open conflict counts, device matrix, and backup status.
- `sync_plan_get`: Inspect a dry-run sync plan summary and affected target paths by `planId`.

## Conversational Configuration Guide (For Coordinators)

When a user asks you to set up or adjust cross-device sync in natural language:

1. **Inspect current state first**: Run `pier sync status` (or call `sync_status`) to see Hub role, managed asset counts, participating devices (`enabled` / `online` / `deviceTags`), open conflicts, and Git backup status.
2. **Clarify only what is missing (1–2 plain questions)**:
   - Which devices should join or pause sync, and whether any device needs tags (e.g. `work`, `macbook`) for scoped assets?
   - Whether they want private Git one-way backup enabled (`--remote`, `--branch`, `--auto-backup`)?
3. **Apply cleanly & safely**:
   - Onboard local rules, memories, skills, or sanitized MCP definitions into the Hub canonical vault via `pier sync asset create` (always verify zero plaintext secrets — use `${ENV_VAR}` references for MCP credentials).
   - Device participation & tags (`pier sync device <deviceId> --enable|--disable [--tags ...]`) and backup policy (`pier sync backup-config ...`) can be updated directly once intent is clear.
   - Always preview file writes with `pier sync plan` and ask for one-sentence confirmation before running `pier sync apply <planId>` or resolving conflicts. Note that pausing or resuming a device invalidates any previously generated plan (`409 plan_stale`) — regenerate with `pier sync plan` first.
4. **Report outcome + revert path**: Give a concise plain-language summary of what changed and how to undo it (e.g. `pier sync device <id> --disable`, `pier sync backup-config --disable`, or `pier sync rollback <snapshotId>`).

## CLI Reference (User-Facing)

```bash
pier sync status [--json]
pier sync list [--kind memory|skill|rule|mcp] [--devices] [--json]
pier sync asset list [--kind memory|skill|rule|mcp] [--all] [--json]
pier sync asset show <kind> <key> [--json]
pier sync asset create --kind rule|memory|skill|mcp --key <key> [--title <title>] [--content <text> | --file <path> | --payload-json <json>] [--os darwin,linux] [--tags work] [--runtimes codex,claude] [--expected-revision <n>] [--json]
pier sync asset update <kind> <key> [--title <title>] [--content <text> | --file <path> | --payload-json <json>] [--os darwin,linux] [--tags work] [--runtimes codex,claude] [--expected-revision <n>] [--json]
pier sync asset delete <kind> <key> [--json]
pier sync device <deviceId> [--enable|--disable] [--enabled true|false] [--tags <csv>] [--json]
pier sync device update <deviceId> [--enable|--disable] [--enabled true|false] [--tags <csv>] [--json]
pier sync backup-config [--remote <url>] [--branch main] [--enable|--disable] [--auto|--no-auto] [--auto-backup true|false] [--json]
pier sync plan [--device <id>...] [--json]
pier sync plan list [--json]
pier sync plan show <planId> [--json]
pier sync apply <planId> [--json]
pier sync conflicts [--all] [--resolve <id> --resolution keep_hub|keep_device|adopt_device|dismiss] [--json]
pier sync conflicts resolve <id> --strategy keep_hub|keep_device|adopt_device|dismiss [--json]
pier sync snapshots [--device <deviceId>] [--limit <n>] [--json]
pier sync rollback [snapshotId] [--device <deviceId>] [--json]
pier sync backup [--remote <url>] [--branch main] [--enable|--disable] [--run] [--json]
```
