# `@ai-pier/plugin-briefing`

Official **PierPlugin v1** **Overview（总览）** and multi-instance coordinator plugin for [AI Pier](https://github.com/ai-pier/pier).

> Technical identifiers (`id: 'briefing'`, `/api/plugins/briefing/*`, `pier briefing`, `briefing_*` MCP tools) remain 100% backward-compatible.

## Highlights

- **Zero-burden default (pre-installed, hidden in primary nav until needed)**:
  - Fresh installs keep **Overview** hidden from the primary navigation rail, mobile tab bar, and command palette with 0 auto-enabled AI coordinators and 0 background timers.
  - Users can toggle the primary navigation entry anytime with zero restart via **Plugins → Overview → Settings** or `pier briefing visibility --show|--hide`.
  - When ≥ 2 independent sessions/matters have pending decisions waiting in `/api/attention` for ≥ 30 minutes, a single deterministic, dismissible sidebar banner offers one-click activation (0-token deterministic Overview, no forced AI coordinator).
- **Deterministic 0-model Overview queue (0 tokens)**:
  - Subscribes directly to Pier's durable event stream (`watchEvents` / `onEvent` / `onPluginEvent` / `onHumanSend`) to capture approvals, pending questions, failures, and plugin attention escalations in real time.
  - Auto-resolves items the moment a human replies directly in the origin session or an approval/escalation settles.
- **1..N multi-instance coordinators (opt-in)**:
  - Create one global coordinator or multiple scoped coordinators (all workspace sessions, selected groups with optional descendant subtrees, or standalone sessions).
  - Each coordinator owns its own session binding, strategy memories, editable default prompt, debounce & morning/evening/custom 5-field Cron schedule (shared IANA DST-aware engine), and explicit 0-model deterministic mode toggle.
  - All bound coordinator sessions are excluded across all instances to prevent recursive self-trigger loops.
  - Fail-visible degradation: if AI digest fails, the header surfaces the error with retry/switch controls while the deterministic Overview queue remains fully interactive.
- **Zero-coupling architecture**:
  - Zero hard dependency on any other plugin; automatically adapts when a session topology provider (such as `@ai-pier/plugin-matters`) is installed to group sessions and skip managed child sessions.
  - Symmetric SQLite (`node:sqlite`) and PostgreSQL (`host.database`) persistence with fail-closed multi-tenant ACL enforcement.

## CLI Commands

```bash
pier briefing status [--coordinator <id>] [--json]
pier briefing visibility --show|--hide [--json]
pier briefing onboarding activate|dismiss|reset-hint [--json]
pier briefing list [--coordinator <id>] [--priority urgent|review|failed|digest] [--json]
pier briefing digest [--coordinator <id>] [--json]
pier briefing coordinator list|show|create|update|delete|create-session [--json]
pier briefing memory list|upsert|delete [--coordinator <id>] [--json]
```
