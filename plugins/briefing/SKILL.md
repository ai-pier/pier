---
name: pier-briefing
description: Operate and configure the AI Pier Session Inbox & rule-based AI triage router (general session rule routing by role/agent/device/cwd/optional-group/keywords, persistent FIFO debounced/batched triage queue, target session binding, inline reply, policy memory) via `pier briefing` CLI and `briefing_*` MCP tools.
---

# Session Inbox & Rule-Based AI Triage (`@ai-pier/plugin-briefing`)

## Agent-Assisted Configuration Workflow

Any ordinary session can inspect and configure the user's Session Inbox end-to-end via `pier briefing` CLI (run `pier briefing <subcommand> --help` for full flags):

1. **Inspect current state first** (`--json`):
   - `pier briefing status --json`
   - `pier briefing rules list --json`
   - `pier briefing config get --json`
   - `pier briefing memory list --json`
2. **Configure routing rules** (first-match-wins by ascending `priority`):
   - Supports `sourceRoles` (`lead` / `member` / `standalone` / `any_non_child`), `agents`, `deviceIds`, `cwdPrefixes`, `includeSessionIds`, `excludeSessionIds`, optional `groupIds` / `excludeGroupIds`, `matchKeywords`, zero-token `ignoreKeywords`, `action` (`triage` / `inbox_direct` / `filter_out`), and direct per-rule `targetSessionId`.
   - Create / update / test / delete:
     - `pier briefing rules add --name "<name>" --priority 50 --agents codex --cwd-prefixes /workspace/app --target-session <sid> --json`
     - `pier briefing rules update <id> --priority 30 --ignore-keywords "heartbeat,ping" --json` (pass `""` to clear optional lists or `--target-session ""`)
     - `pier briefing rules explain --session <sid> --agent codex --cwd /workspace/app --text "<sample>" --json`
     - `pier briefing rules delete <id> --json`
3. **Bind triage session & tune batching / auto-reply**:
   - `pier briefing config set --session <sid> --debounce 10 --max-wait 30 --max-batch 10 --allow-auto-reply false --json`
   - Or manage named instances via `pier briefing coordinator list|create|update|create-session|delete`.
4. **Save user habits as policy memory** (pick a clean kebab-case slug key like `quiet-hours` or `filter-progress` automatically — never ask users to invent keys):
   - `pier briefing memory set <key> --title "<title>" --content "<policy>" --json`
   - `pier briefing memory delete <key> --json`

## Core Safety Invariants

- **Topology-Optional**: Works with or without a topology plugin (defaults to `lead` when topology is active, normal `standalone` sessions otherwise).
- **Zero Ping-Pong Loops**: Every bound coordinator session and every enabled rule's `targetSessionId` is globally excluded from inbox capture.
- **Conservative Default**: `allowAutoReply` defaults to `false`; only classify into `action_needed` / `review` / `filtered` unless explicitly enabled and authorized by policy memory.

## CLI & MCP Quick Reference

```bash
pier briefing status|list|reply|resolve|flush|visibility --help
pier briefing rules list|add|create|update|delete|explain --help
pier briefing config get|set --help
pier briefing coordinator list|show|create|update|delete|create-session --help
pier briefing memory list|set|upsert|delete --help
```

- **MCP tools**: `briefing_status`, `briefing_list`, `briefing_triage_apply`, `briefing_triage_flush`, `briefing_rules_list`, `briefing_rules_explain`, `briefing_dispatch_reply`, `briefing_resolve`, `briefing_memory_list`, `briefing_memory_upsert`, `briefing_memory_delete`, `briefing_audit_record`.
