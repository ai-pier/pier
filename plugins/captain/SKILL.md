---
name: pier-captain
description: Operate AI Pier Captain Mode (status, start/list captains, send instructions, inspect/dismiss/snooze/learn-progress/reply on upstream decision inbox, inspect routes and read-only projection) via `pier captain` CLI and `captain_candidates` / `captain_route` / `captain_inbox_list` / `captain_inbox_resolve` MCP tools.
---

# AI Pier Captain Mode (`@ai-pier/plugin-captain`)

Captain Mode provides a top-level conversational dispatcher backed by Matters isolation.

## CLI Commands

```bash
pier captain status
pier captain list
pier captain start [--name <name>] [--agent <agent>] [--model <model>] [--prompt <text>]
pier captain send <text> [--captain <id>]
pier captain inbox [--captain <id>] [--state open|delegated|replied|snoozed|dismissed|archived|resolved_externally|superseded] [--json]
pier captain inbox dismiss <itemId> [--reason <text>] [--version <n>] [--json]
pier captain inbox snooze <itemId> [--minutes <n>] [--until <iso>] [--version <n>] [--json]
pier captain inbox learn-progress <itemId> [--scope matter|global] [--note <text>] [--version <n>] [--json]
pier captain reply <itemId> <text> [--version <n>] [--json]
pier captain routes [--captain <id>]
pier captain projection [--captain <id>]
```

## MCP Tools

- `captain_candidates({ query? })`: Read-only ultra-thin list of eligible active Matters (max 8 items).
- `captain_route({ action, ... })`: Atomic server-side dispatch (`dispatch_existing`, `create_matter`, or `ask_user`).
- `captain_inbox_list({ itemId?, state?, states?, limit? })`: Read-only ACL-scoped list of this Captain's inbox items (defaults to `open`, `delegated`, `snoozed`), returning `itemId`, `version`, `state`, `matterId`, `sessionId`, `sourceTurnId`, `triageReason`, `question`, `options`, `summary`, and `context`.
- `captain_inbox_resolve({ action, itemId, expectedVersion?, ... })`: Deterministic inbox settlement with optimistic locking and live Matter/Session ACL verification:
  - `dismiss` (`reason?`): Silently close false positives, receipts, or already-resolved items (`0` messages sent to the origin Matter lead).
  - `archive_progress` (`reason?`, `learnScope?: 'none' | 'matter' | 'category'`, `note?`): Archive routine progress into Daily Log and optionally persist a triage policy (`0` messages sent to the origin Matter lead).
  - `reopen` (`note?`, `question?`): Return a `delegated` or `snoozed` item back to `open` with a brief verification note when user confirmation is genuinely needed (`0` messages sent to the origin Matter lead).
  - `reply` (`replyText`, `authorizationBasis`, `requestId?`): Deliver an explicitly authorized reply to the origin Matter lead via controlled delivery and mark `replied` with `replyRequestId`.

## Inbox Triage SOP (Check First, Never Overstep)

When the user delegates a card for Captain triage (item transitions to `delegated`):

1. **Read first**: Inspect the origin session (`session_read`) and current inbox metadata (`captain_inbox_list`) before acting.
2. **Branch A — False positive / already executed / confirmation receipt / routine status / superseded by parent**:
   - Call `captain_inbox_resolve` with `action: "dismiss"` or `action: "archive_progress"` to close silently.
   - **Never send any message to the origin Matter lead** (prevents confirmation-echo loops).
   - Briefly report the verification result to the user in the Captain thread.
3. **Branch B — Genuine pending user decision or high-risk trade-off**:
   - **Never decide on the user's behalf or send final instructions to the origin lead without explicit authorization.**
   - Present a concise trade-off analysis and recommended option to the user (optionally call `captain_inbox_resolve` with `action: "reopen"` so the card returns to Needs Me).
   - Only call `captain_inbox_resolve` with `action: "reply"` and explicit `authorizationBasis` after the user authorizes it (or within an explicit low-risk policy boundary).
