# `@ai-pier/plugin-briefing`

General Session Inbox & Rule-Based AI Triage plugin for AI Pier.

## Features

- **Topology-Optional Session Rule Routing**: Route session replies (`turn.completed` / `turn.failed`) by composable rules: `sourceRoles` (`lead` / `member` / `standalone` / `any_non_child`), `agents`, `deviceIds`, `cwdPrefixes`, `includeSessionIds` / `excludeSessionIds`, optional topology `groupIds` / `excludeGroupIds`, `matchKeywords`, and zero-token `ignoreKeywords`.
- **Flexible Target Routing & Global Loop Guard**: Route matched messages to a configured coordinator instance or directly to any target Pier session (`targetSessionId`). All target sessions are globally excluded from capture to guarantee zero self-trigger or ping-pong loops.
- **Instant Inbox + Persistent FIFO Batching Queue**: Replies land in the inbox immediately with full original text; triage jobs batch via configurable `debounceSeconds`, `maxWaitSeconds`, and `maxBatchSize` with single-flight execution per target route and crash-safe startup recovery.
- **4-Bucket AI Triage**: `action_needed` (drives the sidebar badge), `review`, `filtered`, and `auto_handled` (opt-in only via `allowAutoReply` + policy memory).
- **One-Stop Session Inbox Web UI**: 4 clean tabs, expandable original text, inline reply to source session (auto-resolves & clears badge), quick "Teach Rule" helper, and general routing rules drawer.
- **SQLite & PostgreSQL Symmetry**: Full schema parity and smooth migration from earlier versions.
