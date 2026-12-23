# `@ai-pier/plugin-briefing`

Official **PierPlugin v1** Needs-You inbox and multi-instance coordinator plugin for [AI Pier](https://github.com/ai-pier/pier).

## Highlights

- **Deterministic 0-model Needs-You inbox (always on, 0 tokens)**:
  - Subscribes directly to Pier's durable event stream (`watchEvents` / `onEvent` / `onPluginEvent` / `onHumanSend`) to capture approvals, pending questions, failures, and plugin attention escalations in real time.
  - Auto-resolves items the moment a human replies directly in the origin session or an approval/escalation settles.
  - Works out of the box with zero AI coordinators enabled and zero background timers.
- **1..N multi-instance coordinators (opt-in)**:
  - Create one global coordinator or multiple scoped coordinators (all workspace sessions, selected groups with optional descendant subtrees, or standalone sessions).
  - Each coordinator owns its own session binding, strategy memories, editable default prompt, debounce & morning/evening/custom 5-field Cron schedule (shared IANA DST-aware engine), and explicit 0-model deterministic mode toggle.
  - All bound coordinator sessions are excluded across all instances to prevent recursive self-trigger loops.
  - Fail-visible degradation: if AI digest fails, the header surfaces the error with retry/switch controls while the deterministic Needs-You queue remains fully interactive.
- **In-place resolution across Desktop & Mobile**:
  - Primary WorkspaceView with desktop left-rail and mobile bottom-tab badge counts (collapsed digest summaries never inflate unread counts).
  - Quick reply, suggested-option clicks, snooze, dismiss, and coordinator batch instructions right from the panel, plus optional `briefing.digest_ready` metadata notifications.
- **Zero-coupling architecture**:
  - Zero hard dependency on any other plugin; automatically adapts when a session topology provider (such as `@ai-pier/plugin-matters`) is installed to group sessions and skip managed child sessions.
  - Symmetric SQLite (`node:sqlite`) and PostgreSQL (`host.database`) persistence with fail-closed multi-tenant ACL enforcement.

## CLI Commands

```bash
pier briefing status [--coordinator <id>] [--json]
pier briefing list [--coordinator <id>] [--priority urgent|review|failed|digest] [--json]
pier briefing digest [--coordinator <id>] [--json]
pier briefing coordinator list|show|create|update|delete|create-session [--json]
pier briefing memory list|set|delete [--coordinator <id>] [--json]
pier briefing onboarding dismiss [--json]
```
