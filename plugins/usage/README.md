# `@ai-pier/plugin-usage`

Official `PierPlugin v1` cross-device, multi-channel token usage analytics plugin for **AI Pier**.

## Read the dashboard

Open **Usage & Quota** to compare channels by device. Read each window’s remaining
percentage on its progress bar and check the reset countdown or date. Quotas
from different devices stay separate. When the timer expires, wait for a fresh
reading before assuming the quota has reset.

Expand **Other channels** to see why a channel has no reading. For example,
`unsupported` means the runtime offers no supported quota read. It says nothing
about the remaining balance. Channels that need attention stay visible.

Use **Refresh** in the header for a regular update. Open **⋯** for **Incremental
rescan**, **Export CSV** or **Export JSON**.

## Highlights

- **Zero Core Coupling & Zero Credential Access**: Stores Hub telemetry in `<stateDir>/usage.sqlite` and DeviceNode telemetry in `<stateDir>/plugins/usage/usage.sqlite` (Node 24 `node:sqlite`, `WAL`, `0600`) by incrementally scanning read-only local runtime logs. Never reads OAuth tokens, API keys, or conversation text.
- **Cross-Device Federated Aggregation (`PierPlugin.node()`)**:
  - Runs an isomorphic incremental scanner + private SQLite store on every DeviceNode and exposes strictly sanitized, cursor-paginated, byte-bounded RPCs (`usage.status`, `usage.delta`, `usage.summary`, `usage.rescan`).
  - Hub concurrently pulls incremental deltas from online paired devices via `host.listDevices()` + `host.callDevicePlugin()` with per-device timeouts, single-device fault isolation, and idempotent `(device_id, call_key)` upserts (zero double-counting).
  - Offline devices gracefully retain their last synced history in Hub SQLite and expose online/sync timestamps in response metadata.
- **4+2 Orthogonal Zero-Overlap Metrics**: `input + output + cacheRead + cacheWrite = total`; `cacheWrite1h` and `reasoning` are reported separately without double-counting; `exact` vs `estimated` accuracy is tracked explicitly.
- **3 Empirical Incremental Parsers**:
  - **Claude Code**: Field-wise max reconciliation by `message.id` (handles split streaming lines), filters `<synthetic>` and 0-token `isApiErrorMessage`, includes `subagents/*.jsonl`.
  - **Codex**: Prefers unique `token_usage_record.response_id` (avoids fork cumulative inheritance), subtracts cached/cache-write from raw input with non-negative clamping, falls back to deduplicated `token_count`.
  - **Agy CLI & Agy App**: Incremental `transcript.jsonl` (fallback `transcript_full.jsonl`), skips non-terminal lines, includes `CHECKPOINT` steps with inherited model, and resolves subagent parentage via read-only `conversation_summaries.db`.
- **5-Dimensional Channel Attribution**: `runtime × channelId/channelKind × model (raw + canonical) × deviceId × sessionId/parentSessionId/projectKey`.
- **Multi-Tenant Isolation**: Share/SessionGrant tokens receive `403`; `role: 'user'` callers are strictly scoped to their own authorized devices and sessions in SQL `WHERE` clauses via `listDevices({ request })`, `listSessionsForRequest`, and `authorizeResource`.
- **Multi-Framework UI**:
  - Pier Web full-screen workspace view (clean single-device layout; adaptive device selector, sync status strip, and by-device breakdown when multiple devices are paired), side-pane tab, and session header badge.
  - Embeddable React 19 components via `@ai-pier/plugin-usage/ui` and Vue 3 components via `@ai-pier/plugin-usage/vue` (`@ai-pier/plugin-usage/ui.css`).

## Install

```bash
pier plugin add usage
```
