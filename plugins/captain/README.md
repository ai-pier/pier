# `@ai-pier/plugin-captain`

Official optional Captain Mode plugin for AI Pier.

## Features

- **Single-entry Captain conversation** with a static first-turn `<pier-captain>` role pointer and zero-byte injection on subsequent human turns.
- **Ultra-thin MCP routing tools** (`captain_candidates`, `captain_route`) that dispatch to existing Matter leads, bootstrap new isolated Matters with Git worktrees, or pause for user disambiguation without ever binding the Captain session to a Matter.
- **Externalized upstream decision inbox** with lead-only capture, priority rules, two-tier exclusions (`excludeGroupIds` upstream mute vs `isolatedGroupIds` full isolation), and direct inline replies to the originating Matter lead (zero Captain context overhead).
- **Dual SQLite / PostgreSQL persistence** with optimistic versioned claiming and crash-safe reconciliation.
- **Read-only open projection & SSE contract** (`GET /api/plugins/captain/projection` and `plugin.captain.*` SSE events) for zero-coupling WorkspaceView consumers.

## Installation

```bash
pier plugin add captain
```
