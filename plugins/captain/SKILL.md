---
name: pier-captain
description: Operate AI Pier Captain Mode (inbox full-lifecycle governance with untruncated detail/snooze/batch/atomic handoff, global Matters & cross-device runtime situational overview, route progress tracking, anomaly diagnosis, matter ops, and triage policy/mute management) via `pier captain` CLI and `captain_*` MCP tools.
---

# AI Pier Captain Mode (`@ai-pier/plugin-captain`)

Captain Mode provides a top-level conversational dispatcher and global governance operator backed by Matters isolation and strict Owner/Scope ACLs.

## CLI Commands

```bash
# Lifecycle & messaging
pier captain status
pier captain list
pier captain start [--name <name>] [--agent <agent>] [--model <model>] [--prompt <text>]
pier captain send <text> [--captain <id>]

# Inbox full-lifecycle governance (0-echo silent operations unless replying)
pier captain inbox [--captain <id>] [--state open|delegated|replied|snoozed|dismissed|archived|resolved_externally|superseded] [--json]
pier captain inbox get <itemId> [--json]
pier captain inbox dismiss <itemId> [--reason <text>] [--version <n>] [--json]
pier captain inbox snooze <itemId> [--minutes <n>] [--until <iso>] [--version <n>] [--json]
pier captain inbox learn-progress <itemId> [--scope matter|global] [--note <text>] [--version <n>] [--json]
pier captain inbox reopen <itemId> [--note <text>] [--question <text>] [--version <n>] [--json]
pier captain inbox batch --action dismiss|archive_progress (--ids <csv> | --matter <matterId>) [--reason <text>] [--json]
pier captain inbox handoff <itemId> (--to-parent | --to-matter <matterId>) [--note <text>] [--version <n>] [--json]
pier captain reply <itemId> <text> [--version <n>] [--json]

# Global situational awareness (unbounded paginated overview, no transcript bloat)
pier captain matters [--parent <matterId|root>] [--status active|archived|all] [--query <text>] [--include-muted] [--limit <n>] [--offset <n>] [--json]
pier captain overview [--states running,failed,waiting-approval,waiting-input,idle] [--device <deviceId>] [--matter <matterId>] [--limit <n>] [--json]
pier captain overview-routes [--state <state>] [--matter <matterId>] [--limit <n>] [--offset <n>] [--json]
pier captain routes [--captain <id>] [--limit <n>] [--json]
pier captain projection [--captain <id>] [--limit <n>] [--json]

# Anomaly diagnostics, matter ops & triage policy governance
pier captain diagnose <sessionId> [--turns <n>] [--json]
pier captain ops pause_retries <matterId> [--reason <text>] [--minutes <n>] [--json]
pier captain ops notify_parent <matterId> --summary <text> [--session <sessionId>] [--json]
pier captain ops handover_lead <matterId> --authorization <basis> (--to-session <sessionId> | --create-replacement) [--json]
pier captain policy list [--matter <matterId>] [--json]
pier captain policy add --pattern-kind matter|category|keyword|source_kind --pattern-value <val> --action digest|ignore|decision [--matter <matterId>] [--note <text>] [--json]
pier captain policy remove <policyId> [--json]
pier captain mute <matterId> [--json]
pier captain unmute <matterId> [--json]
```

## MCP Tools (13 Official Tools)

### 1. Routing & Candidate Discovery

- `captain_candidates({ query? })`: Fast ultra-thin active Matters lookup (max 8 items).
- `captain_route({ action, ... })`: Atomic server-side dispatch (`dispatch_existing`, `create_matter`, or `ask_user`).

### 2. Inbox Full-Lifecycle Governance

- `captain_inbox_list({ itemId?, matterId?, state?, states?, limit? })`: ACL-scoped inbox listing (defaults to `open`, `delegated`, `snoozed`).
- `captain_inbox_get({ itemId })`: Read-only **untruncated** full card detail (`fullBody` from origin turn with reasoning/thinking stripped, full `summary`, `evidence`, `options`, `triageReason`, `closeReason`, and parent/ancestor Matter lineage).
- `captain_inbox_resolve({ action, itemId, expectedVersion?, ... })`: Optimistic-locked settlement:
  - `dismiss` / `archive_progress` / `snooze` / `reopen`: **0 messages sent to the origin Matter lead**.
  - `reply` (`replyText`, `authorizationBasis`, `requestId?`): Controlled authorized delivery to the origin lead.
- `captain_inbox_batch({ action, itemIds?, matterId?, reason?, learnScope?, note? })`: Batch silent `dismiss` or `archive_progress` (up to 50 items or all active items in a Matter; `0` messages sent to leads).
- `captain_inbox_handoff({ itemId, target: 'parent' | 'matter', targetMatterId?, note?, expectedVersion?, requestId? })`: Atomically forward full context via structured non-replying `<pier-peer-message>` to the active parent or target Matter lead, and silently close the card upon delivery (`0` messages sent to origin lead; Fail-Closed on delivery failure).

### 3. Global Situational Awareness

- `captain_matters_overview({ parentMatterId?, status?, query?, includeMuted?, limit?, offset? })`: Paginated full active Matters hierarchy (up to 100/page) with parent/ancestor topology, lead activity, open inbox counts, and active delegation counts (zero transcript/memory bloat).
- `captain_runtime_overview({ states?, deviceId?, matterId?, limit? })`: Cross-device summary of `running`, `failed`, `waiting-approval`, `waiting-input`, and active delegations in scope.
- `captain_routes_list({ state?, matterId?, limit?, offset? })`: Historical `captain_route` deliveries enriched with live target Matter status and lead activity.

### 4. Anomaly Diagnostics, Matter Ops & Policy Governance

- `captain_session_diagnose({ sessionId, turns? })`: Read-only failure & bloat diagnostics (`lastFailure`, `consecutiveFailureCount`, failed turns, `bloatHint`, and sanitized visible summary with thinking/reasoning strictly stripped).
- `captain_matter_ops({ action, matterId, ... })`:
  - `pause_retries`: Snooze open `l0_turn_failed` cards and record pause audit (`0` messages sent to origin lead).
  - `notify_parent`: Send an idempotent `replyMode="none"` escalation notice to the active direct parent lead (returns `409 no_active_parent_lead` when absent).
  - `handover_lead`: Requires explicit `authorizationBasis`; atomically hands over a Matter lead to a verified healthy session (or fresh replacement) via Matters handover.
- `captain_policy_manage({ action: 'list' | 'add' | 'remove' | 'mute' | 'unmute', ... })`: Manage automatic triage rules and temporary Matter muting (never modifies `isolatedGroupIds`).

## Authority & Safety Boundaries

- **Broad Captain governance authority**: Full read-only global visibility, session diagnosis, silent inbox cleanup (`dismiss` / `archive_progress` / `snooze` / `batch` / `handoff`), cross-Matter coordination, and triage rule/mute management within `captain.scope`.
- **Explicit human confirmation required (Fail-Closed)**:
  1. Irreversible production releases, online config/data mutations, external broadcasts, or high-risk business trade-offs MUST NOT be decided on the user's behalf without explicit `authorizationBasis`.
  2. Never bypass `isolatedGroupIds` or cross-tenant ACL boundaries.
  3. Always read `captain_inbox_get` (untruncated detail) before acting on delegated cards; close false positives/receipts silently without messaging the origin lead.
