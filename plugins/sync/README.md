# `@ai-pier/plugin-sync`

Official PierPlugin v1 cross-device configuration and memory bidirectional sync plugin.

## Architecture

- **Hub (`server(host)`)**: Active only when `host.workspace().role === 'hub'`. Maintains canonical assets, revisions, dry-run plans, conflict records, snapshot metadata, device sync state, and optional private Git one-way backup config in `<stateDir>/plugins/sync/hub.sqlite` (WAL mode).
- **Device (`device(ctx)`)**: Runs on Hub local host and paired Nodes via WSS `plugin.call`. Persists per-target 3-way baselines, managed keys, and rollback snapshots in `<stateDir>/plugins/sync/device.sqlite` and device-only overrides in `<stateDir>/plugins/sync/local.json` (`0600`, never synced).

## Managed v1 Assets

- `memory`: User-explicit cross-device Markdown memories (never touches Claude auto-memory, session history, or `matters.sqlite`).
- `skill`: Standard `SKILL.md` plus explicitly registered text files tracked via `.pier-sync-manifest.json`.
- `rule`: Global Markdown rules with optional `os`, `deviceTags`, and `runtimeIds` scoping.
- `mcp`: Typed stdio / HTTP MCP declarations with `${ENV_VAR}` secret references only (plaintext keys, literal auth headers, URL-embedded credentials, and high-entropy secrets are rejected).

## Commands & Tools

- CLI: `pier sync list | plan | apply <planId> | conflicts | rollback [snapshotId] | backup`
- MCP (read-only redacted): `sync_status`, `sync_plan_get`
- Web UI: Mounted in `settings.plugin` slot.
