# `@ai-pier/plugin-usage`

Official `PierPlugin v1` multi-channel token usage analytics plugin for **AI Pier**.

## Highlights

- **Zero Core Coupling & Zero Credential Access**: Stores all telemetry strictly in `<stateDir>/usage.sqlite` (Node 24 `node:sqlite`, `WAL`, `0600`) by incrementally scanning read-only local runtime logs. Never reads OAuth tokens or API keys to probe external quota APIs.
- **4+2 Orthogonal Zero-Overlap Metrics**: `input + output + cacheRead + cacheWrite = total`; `cacheWrite1h` and `reasoning` are reported separately without double-counting; `exact` vs `estimated` accuracy is tracked explicitly.
- **3 Empirical Incremental Parsers**:
  - **Claude Code**: Field-wise max reconciliation by `message.id` (handles split streaming lines), filters `<synthetic>` and 0-token `isApiErrorMessage`, includes `subagents/*.jsonl`.
  - **Codex**: Prefers unique `token_usage_record.response_id` (avoids fork cumulative inheritance), subtracts cached/cache-write from raw input with non-negative clamping, falls back to deduplicated `token_count`.
  - **Agy CLI & Agy App**: Incremental `transcript.jsonl` (fallback `transcript_full.jsonl`), skips non-terminal lines, includes `CHECKPOINT` steps with inherited model, and resolves subagent parentage via read-only `conversation_summaries.db`.
- **5-Dimensional Channel Attribution**: `runtime × channelId/channelKind × model (raw + canonical) × deviceId × sessionId/parentSessionId/projectKey`.
- **Multi-Tenant Isolation**: Share/SessionGrant tokens receive `403`; `role: 'user'` callers are strictly scoped in SQL `WHERE` clauses via `listSessionsForRequest` + `authorizeResource`, and single-session reads enforce `authorizeSession`.
- **Multi-Framework UI**:
  - Pier Web full-screen workspace view, side-pane tab, and session header badge.
  - Embeddable React 19 components via `@ai-pier/plugin-usage/ui` and Vue 3 components via `@ai-pier/plugin-usage/vue` (`@ai-pier/plugin-usage/ui.css`).

## Install

```bash
pier plugin add usage
```
