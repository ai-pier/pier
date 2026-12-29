---
name: pier-briefing
description: Operate the AI Pier Session Inbox & rule-based AI triage router (general session rule routing by role/agent/device/cwd/optional-group/keywords, persistent FIFO debounced/batched triage queue, target session sorting, inline reply, policy memory) via `pier briefing` CLI and `briefing_*` MCP tools.
---

# Session Inbox & Rule-Based AI Triage (`@ai-pier/plugin-briefing`)

## Core Architecture

- **General Session Rule Routing (Topology-Optional)**:
  - Works out of the box with or without any topology plugin: when a topology provider is present, the default rule matches `lead` sessions and ignores managed children; when no topology provider is active, it gracefully falls back to matching normal (`standalone`) sessions.
  - Supports composable first-match-wins conditions: `sourceRoles` (`lead` / `member` / `standalone` / `any_non_child`), `agents`, `deviceIds`, `cwdPrefixes`, `includeSessionIds`, `excludeSessionIds`, optional `groupIds` / `excludeGroupIds`, `matchKeywords`, and zero-token `ignoreKeywords`.
  - Flexible routing target per rule: route to a configured triage coordinator (`coordinatorId`) OR override directly to any Pier session via `targetSessionId`. Every target session (`coordinator.coordinatorSessionId` and any enabled rule's `targetSessionId`) is globally excluded from inbox capture to guarantee zero self-trigger or A↔B ping-pong loops.
- **Instant Inbox + Persistent FIFO Triage Queue**: Matched replies are stored immediately with full original text (up to 8KB) and replyable right away. `triage` items enter a persistent single-flight FIFO queue per target route with `debounceSeconds` (default 10s), `maxWaitSeconds` (default 30s), and `maxBatchSize` (default 10).
- **Conservative AI Triage**: By default (`allowAutoReply: false`), the target triage session strictly classifies each `messageId` into `action_needed`, `review`, or `filtered` without auto-replying to source sessions.

## CLI Quick Reference

```bash
pier briefing status [--coordinator <id>] [--json]
pier briefing list [--bucket action_needed|review|filtered|auto_handled|all] [--status open|all]
pier briefing reply <id> "<text>"
pier briefing resolve <id> [--note "<note>"]
pier briefing flush [--coordinator <id>]
pier briefing rules list
pier briefing rules create --name "<name>" --priority 50 --agents codex --cwd-prefixes /workspace/app --target-session <sid>
pier briefing rules explain --session <sessionId> --agent codex --cwd /workspace/app --text "<sample>"
pier briefing rules delete <id>
pier briefing coordinator list|create|update|delete
pier briefing memory list|upsert|delete
pier briefing visibility --show|--hide
```

## MCP Tools

- `briefing_triage_apply`: Submit structured triage classifications for a batch of `messageId`s (`action_needed` / `review` / `filtered` / `auto_handled`).
- `briefing_triage_flush`: Flush queued messages immediately.
- `briefing_rules_list` / `briefing_rules_explain`: Inspect and test session routing rules.
- `briefing_status` / `briefing_list` / `briefing_dispatch_reply` / `briefing_resolve`.
- `briefing_memory_list` / `briefing_memory_upsert` / `briefing_memory_delete`.
- `briefing_audit_record`: Record explicit auto-handled actions.
