---
name: pier-succession
description: Manage automatic coordinator retirement and clean next-generation succession in AI Pier (`pier succession status|policy|run|snooze|history`, MCP tools `succession_status`/`succession_trigger`/`succession_snooze`).
---

# Coordinator Auto-Succession (`@ai-pier/plugin-succession`)

Automatically retires aging coordinator sessions using 4-dimension orthogonal health thresholds (active context, compaction count/floor, native transcript disk size, lifecycle depth), a 30-minute non-blocking grace countdown, a 5-minute KV-Cache quiet-window gate, bounded pre-retirement memory distillation, and zero-leak target redirection.

## Commands

- `pier succession status [--session <id>] [--json]`
- `pier succession policy [--enable|--disable] [--grace-minutes <n>] [--quiet-minutes <n>] [--distill-timeout-ms <5000-300000>]`
- `pier succession run <sessionId> [--note <text>] [--no-distill]`
- `pier succession snooze <proposalId> [--minutes 240]`
- `pier succession history [--limit 20]`

Retirement review defaults to five minutes. Existing saved timeout values remain in effect. The retiring coordinator verifies progress across its active descendants and writes only to the current Matter through the review submission. If the review is incomplete, the successor receives pending checks and can inspect changes with `pier matter progress <matterId>`. Explicit `--no-distill` skips the review.

## MCP Tools

- `succession_status`: Inspect global policy, active retirement proposals, and retired-session redirect target.
- `succession_trigger`: Proactively retire an active coordinator and cut over to a clean next-generation successor.
- `succession_snooze`: Postpone a pending retirement proposal.
