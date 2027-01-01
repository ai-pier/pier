---
name: pier-standby
description: Operate AI Pier Auto Standby & Backup Channels (configure failover priority pool, inspect active standby duties and candidate availability, manually switch channels, or return to the original channel once recovered) via `pier standby` CLI and `standby_*` MCP tools.
---

# AI Pier Auto Standby (`@ai-pier/plugin-standby`)

Auto Standby automatically hands over active sessions to the next available backup channel when a channel hits quota exhaustion, enforces trust-domain boundaries fail-closed, and notifies you once the original channel recovers so you can return cleanly when idle.

## CLI Commands

```bash
# Inspect current policy, active duties, and recent events
pier standby status [--session <sessionId>] [--matter <matterId>] [--json]

# Inspect or update global standby policy
pier standby policy [--enable | --disable] [--scope all_coordinators|selected] \
  [--hysteresis-minutes <n>] [--recovery-min-remain-pct <n>] \
  [--return-mode confirm|auto_idle] [--strict-trust-domain | --no-strict-trust-domain] [--json]

# List discovered runtime/provider channels with live availability and cooldown state
pier standby candidates [--json]

# Manually switch a session or matter lead to a backup channel
pier standby switch --session <sessionId> [--candidate <candidateId>] \
  [--agent <agent>] [--provider <provider>] [--model <model>] [--effort <effort>] [--json]

# Return an active standby duty back to its original channel
pier standby return (--duty <dutyId> | --session <sessionId>) [--json]
```

## MCP Tools

- `standby_status({ sessionId?, matterId?, limit? })`: Read-only view of the active standby policy summary, active standby duties, and recent audit events.
- `standby_switch({ sessionId?, matterId?, candidateId?, agent?, provider?, model?, effort?, reason? })`: Manually switch a session or matter coordinator to a chosen backup candidate or explicit channel tuple.
- `standby_return({ dutyId?, sessionId? })`: Atomically hand an active standby duty back to its original channel once recovered or when requested.

## Safety & Operating Boundaries

- **Passive-only detection**: Standby never runs background health probes or reverse proxies; it reacts strictly to real quota exhaustion and recovery events.
- **Fail-closed trust domain**: With `strictTrustDomain` enabled (default), sessions in an `internal` trust domain will only fail over to candidates that explicitly declare `trustDomain: "internal"`.
- **No mid-turn interruption**: Recovery notifications and automatic returns wait for both the hysteresis cooldown window and an idle standby session before acting.
