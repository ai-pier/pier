# Pier Cross-Device Sync Plugin (`@ai-pier/plugin-sync`)

Use this plugin to inspect cross-device configuration sync status and dry-run sync plans.

## Safety Boundaries

- MCP tools are strictly read-only and redacted (`sync_status`, `sync_plan_get`).
- Applying plans, resolving conflicts, rolling back snapshots, and modifying native configs must be performed explicitly by the user via Pier Web Settings or `pier sync` CLI.
- Never place plaintext API keys, Bearer tokens, or URL-embedded credentials into synced assets; always use `${ENV_VAR}` references.

## Read-Only Agent Tools

- `sync_status`: Inspect Hub role, managed asset counts, open conflict counts, device matrix, and backup status.
- `sync_plan_get`: Inspect a dry-run sync plan summary and affected target paths by `planId`.

## CLI Reference (User-Facing)

```bash
pier sync list [--kind memory|skill|rule|mcp] [--devices]
pier sync plan [--device <id>...]
pier sync apply <planId>
pier sync conflicts [--resolve <id> --resolution keep_hub|keep_device|adopt_device|dismiss]
pier sync rollback [snapshotId]
pier sync backup [--remote <url>] [--branch main] [--enable|--disable] [--run]
```
