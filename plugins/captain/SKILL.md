---
name: pier-captain
description: Operate AI Pier Captain Mode (inbox full-lifecycle governance with untruncated detail/snooze/batch/atomic handoff, global Matters & cross-device runtime situational overview, on-demand read-only memory/delegation/session-tail inspection, route progress tracking, anomaly diagnosis, matter ops, and triage policy/mute management) via `pier captain` CLI and `captain_*` MCP tools.
---

# AI Pier Captain Mode (`@ai-pier/plugin-captain`)

Captain Mode provides a top-level conversational dispatcher and global governance operator backed by Matters isolation and strict Owner/Scope ACLs.

## CLI Commands

```bash
# Lifecycle & messaging
pier captain status
pier captain list
pier captain start [--name <name>] [--agent <agent>] [--model <model>] [--prompt <text>]
pier captain handover [--captain <id>] [--summary <text>] [--note <text>] [--reason <text>] [--agent <agent>] [--provider <id>] [--model <id>] [--effort <level>] [--permission-mode <mode>] [--cwd <path>] [--force] [--request-id <uuid>] [--json]
pier captain send <text> [--captain <id>]

# Inbox full-lifecycle governance (0-echo silent operations unless replying)
pier captain inbox [--captain <id>] [--state open|delegated|replied|snoozed|dismissed|archived|resolved_externally|superseded] [--json]
pier captain inbox create --question <text> [--why <text>] [--evidence <text>...] [--severity urgent|decision|attention] [--option <spec>...] [--matter <matterId>] [--session <sessionId>] [--source-message <id>] [--source-turn <id>] [--dedupe-key <key>] [--captain <id>] [--json]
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

# On-demand read-only shared memory, delegation & session conclusion tools (Scope ACL enforced)
pier captain memories <matterId> [--include-inherited | --no-include-inherited] [--captain <id>] [--json]
pier captain memory <matterId> <key> [--include-inherited | --no-include-inherited] [--captain <id>] [--json]
pier captain delegation <delegationId> [--captain <id>] [--json]
pier captain session-tail <sessionId> [--turns <n>] [--captain <id>] [--json]

# Anomaly diagnostics, matter ops & triage policy governance
pier captain diagnose <sessionId> [--turns <n>] [--json]
pier captain ops pause_retries <matterId> [--reason <text>] [--minutes <n>] [--json]
pier captain ops notify_parent <matterId> --summary <text> [--child-session <sessionId>] [--json]
pier captain ops handover_lead <matterId> --auth-basis <basis> (--to-session <sessionId> | --create-replacement [--device local|<id>] [--agent <agent>]) [--summary <text>] [--note <text>] [--pre-distill skip|auto|request] [--distill-timeout-ms <ms>] [--no-wait-for-distill] [--force] [--json]
pier captain policy list [--matter <matterId>] [--json]
pier captain policy add --kind matter|category|keyword|source_kind --value <val> --action digest|ignore|decision [--matter <matterId>] [--note <text>] [--json]
pier captain policy remove <policyId> [--json]
pier captain mute <matterId> [--json]
pier captain unmute <matterId> [--json]
pier captain standalone-watch <on|off> [--captain <id>] [--json]
pier captain mute-session <sessionId> [--captain <id>] [--json]
pier captain unmute-session <sessionId> [--captain <id>] [--json]
```

## MCP Tools (19 Official Tools)

### 1. Routing, Lifecycle & Candidate Discovery

- `captain_candidates({ query? })`: Fast ultra-thin active Matters lookup (max 8 items).
- `captain_route({ action, ... })`: Atomic server-side dispatch (`dispatch_existing`, `create_matter`, or `ask_user`).
- **Unified First-Level Session Watch (`<pier-captain-watch-events>`) & L0-Only Direct Escalation**: Captain acts as the user's general proxy across all unmuted/non-isolated Matter leads (`scopeKind: 'matter_lead'`) and unassigned standalone first-level sessions (`scopeKind: 'standalone'`, enabled by default when `scope.kind === 'all'`; Matter worker/child sessions are never escalated directly):
  - **Zero Regex Text Guessing**: Only deterministic L0 physical blockers (`approval`, `input`, `escalation`, `failed`) or explicit user whitelist policies directly create a `Needs Me` card (suppressing duplicate watch wakeups). All other non-L0 replies NEVER directly pop `Needs Me` via prose heuristics — Matter leads archive into the daily digest, and all non-L0 completions arrive at Captain first via `<pier-captain-watch-events>`.
  - **Coalesced Pull-First Wakeup**: Completions and failures within the debounce window (3–5s) coalesce into one batched `<pier-captain-watch-events>` envelope (`<= 220` chars/line, first-line `preview <= 100` chars; consecutive `captain_route` calls to the same Matter coalesce with `routeId` and `merged=N`). Live in-place chats already read by the user (`readCursors`) are skipped with 0 tokens (routed tasks and failures always wake Captain).
  - **On wakeup**: Inspect the full deliverable on demand via `captain_session_tail({ sessionId })`. If it is a genuine deliverable, sign-off/decision request, or failure blocker needing user action, call `captain_inbox_create` (with a stable `dedupeKey`; pass target `sessionId` for standalone sessions so the card supports 1-click **View original session**). Otherwise silently absorb with 0 disturbance — **never** send reply-back messages to the target session.
- `captain_handover({ summary?, note?, reason?, agent?, provider?, model?, effort?, permissionMode?, cwd?, force?, requestId? })`: Losslessly hand over and slim the current Captain instance to generation `N+1` with a compact bounded brief (pending inbox, recent routes, policies, scope), 1-hop redirect from the retired generation, and self-initiated quiet-window awareness (still blocks on active `dispatching` routes or waiting gates unless `force: true`).

### 2. Inbox Full-Lifecycle Governance

- `captain_inbox_create({ question, whyNeedsUser?, evidence?, severity?, options?, matterId?, sessionId?, sourceMessageId?, sourceTurnId?, dedupeKey? })`: Proactively surface a Captain self-created card (`sourceKind: 'captain'`) into **Needs Me** when the user genuinely needs to make a decision, handle an action item, or inspect an important deliverable (e.g. morning brief action items, shared doc links, QR/scan reminders):
  - **ALWAYS pass a stable `dedupeKey`** for recurring or updatable cards so active `open`/`snoozed` items update in place without duplicates (closed `dismissed`/`replied` history stays closed and allows a fresh card next cycle).
  - Markdown links (`[title](https://...)`) and bare `https://` URLs in `question` / `whyNeedsUser` / `evidence` are preserved and rendered clickable.
  - Options support explicit action semantics (`action: 'dismiss'` silently closes with `0` messages to Captain vs `action: 'reply'` sends the choice back to Captain; plain string options also supported).
  - Pass `sourceMessageId` / `sourceTurnId` when anchoring to a specific Captain message (e.g. 06:20 morning brief) to enable 1-click **Locate message** scrolling.
  - **Anti-spam rule**: Keep routine progress in Daily Log — never spam the inbox; once the user finishes handling an item directly in chat, call `captain_inbox_resolve({ action: 'dismiss', itemId })` to silently close the card.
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

### 4. On-Demand Read-Only Memory, Delegation & Session Conclusions

- `captain_matter_memories_list({ matterId, includeInherited? })`: Read-only ACL-scoped catalog of shared memory keys for a Matter (`includeInherited` defaults to `true`), returning `key`, `title`, `tags`, `scope`/`sourceMatterId`/`inherited`, `updatedAt`, `bytes`/`chars`, and a short first-line preview (never dumps full long bodies).
- `captain_matter_memory_get({ matterId, key, includeInherited? })`: Read-only ACL-scoped fetch of the **complete, untruncated** `content` of a single shared memory entry (with `matterId`, `sourceMatterId`, `inherited`, `updatedAt`, `tags`, `bytes`, `chars`).
- `captain_delegation_get({ delegationId })`: Read-only ACL-scoped full detail for a delegation within Captain scope (`goal`, `status`, `rounds`, `doneWhen`, `childSessionId`, `supervisorSessionId`, `worktree`, and untruncated visible `receipt` / `digest` / `latestChildConclusion` / `escalation` with all thinking/reasoning strictly stripped).
- `captain_session_tail({ sessionId, turns? })`: Read-only ACL-scoped tail of the last `N` turns (default `3`, max `10`) for any session in Captain scope, returning complete untruncated visible user/assistant replies, turn status, and timestamps while strictly stripping thinking/reasoning drafts and tool output noise.

### 5. Anomaly Diagnostics, Matter Ops & Policy Governance

- `captain_session_diagnose({ sessionId, turns? })`: Read-only failure & bloat diagnostics (`lastFailure`, `consecutiveFailureCount`, failed turns, `bloatHint`, and sanitized visible summary with thinking/reasoning strictly stripped).
- `captain_matter_ops({ action, matterId, ... })`:
  - `pause_retries`: Snooze open `l0_turn_failed` cards and record pause audit (`0` messages sent to origin lead).
  - `notify_parent`: Send an idempotent `replyMode="none"` escalation notice to the active direct parent lead (returns `409 no_active_parent_lead` when absent).
  - `handover_lead`: Requires explicit `authorizationBasis`; enforces a **fail-closed quiet-window guard** before cutover (allows `idle` and terminal fault-recovery states such as `failed`/`archived`/`context_overflow`/abnormal read-only; rejects active `running`/`waiting-approval`/`waiting-input`/`activeTool`/queued turns or active `reviewing`/`pendingCallback` delegations with `409 handover_quiet_window_blocked` unless `force: true` is explicitly passed for audited emergency override). Supports **pre-handover distillation** (`preDistill: 'auto'` is recommended for routine healthy hot-handovers so the outgoing lead flushes latest state to shared memory via `matter_memory_upsert` before atomic cutover; `'request'` or `waitForDistill: false` returns `status: 'distill_requested'` for async 2-step cutover; incomplete distillation fails closed with `409 pre_distill_incomplete` unless `force: true`; unhealthy/dead leads automatically skip distillation with `skipped_unhealthy`). Accepts both `summary` and `note` (merged cleanly), resolves omitted/`"local"` `createReplacement.deviceId` to the local hub device, automatically maps `agy-app` or non-MCP runtimes to `agy` (or the first available MCP creation runtime on the target device) while returning clear `409 pier_mcp_unavailable` guidance if `agy-app` is explicitly requested, and merges compact handover metadata directly into `createReplacement` turn 1 (passing `notifyIncoming: false` to Matters handover) so a newly started replacement session never hits `send_in_progress` while the outgoing lead still receives its stop-work notice.
- `captain_policy_manage({ action: 'list' | 'add' | 'remove' | 'mute' | 'unmute', ... })`: Manage automatic triage rules and temporary Matter muting (never modifies `isolatedGroupIds`).

## Authority & Safety Boundaries

- **Broad Captain governance authority**: Default to lightweight situational tools (`captain_candidates`, `captain_matters_overview`, `captain_runtime_overview`) to keep context slim; lazily invoke on-demand read-only memory/delegation/session-tail tools (`captain_matter_memories_list`, `captain_matter_memory_get`, `captain_delegation_get`, `captain_session_tail`) whenever answering detailed Matter status, gaps, plans, or progress evidence; plus session diagnosis, silent inbox cleanup (`dismiss` / `archive_progress` / `snooze` / `batch` / `handoff`), cross-Matter coordination, and triage rule/mute management within `captain.scope`.
- **Explicit human confirmation required (Fail-Closed)**:
  1. Irreversible production releases, online config/data mutations, external broadcasts, or high-risk business trade-offs MUST NOT be decided on the user's behalf without explicit `authorizationBasis`.
  2. Never bypass `isolatedGroupIds`, `scope.kind === 'groups'`, or cross-tenant ACL boundaries.
  3. Never directly implement business development tasks or alter Matter bindings on your own initiative.
  4. Always read `captain_inbox_get` (untruncated detail) before acting on delegated cards; close false positives/receipts silently without messaging the origin lead.
