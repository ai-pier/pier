---
name: pier-succession
description: Manage automatic coordinator retirement and clean next-generation succession in AI Pier (`pier succession status|policy|run|snooze|history`, MCP tools `succession_status`/`succession_trigger`/`succession_snooze`).
---

# Coordinator Auto-Succession (`@ai-pier/plugin-succession`)

Automatically retires aging coordinator sessions using 4-dimension orthogonal health thresholds (active context, compaction count/floor, native transcript disk size, lifecycle depth), a 30-minute non-blocking grace countdown, a 5-minute KV-Cache quiet-window gate, bounded pre-retirement memory distillation, and zero-leak target redirection.

## Commands

- `pier succession status [--session <id>] [--json]`
- `pier succession policy [--enable|--disable] [--grace-minutes <n>] [--quiet-minutes <n>]`
- `pier succession run <sessionId> [--note <text>] [--no-distill]`
- `pier succession snooze <proposalId> [--minutes 240]`
- `pier succession history [--limit 20]`

## MCP Tools

- `succession_status`: Inspect global policy, active retirement proposals, and retired-session redirect target.
- `succession_trigger`: Proactively retire an active coordinator and cut over to a clean next-generation successor.
- `succession_snooze`: Postpone a pending retirement proposal.
