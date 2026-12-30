---
name: pier-captain
description: Operate AI Pier Captain Mode (status, start/list captains, send instructions, inspect and reply to upstream decision inbox, inspect routes and read-only projection) via `pier captain` CLI and `captain_candidates` / `captain_route` MCP tools.
---

# AI Pier Captain Mode (`@ai-pier/plugin-captain`)

Captain Mode provides a top-level conversational dispatcher backed by Matters isolation.

## CLI Commands

```bash
pier captain status
pier captain list
pier captain start [--name <name>] [--agent <agent>] [--model <model>] [--prompt <text>]
pier captain send <text> [--captain <id>]
pier captain inbox [--captain <id>] [--state open|replied|snoozed|dismissed]
pier captain reply <itemId> <text>
pier captain routes [--captain <id>]
pier captain projection [--captain <id>]
```

## MCP Tools

- `captain_candidates({ query? })`: Read-only ultra-thin list of eligible active Matters (max 8 items).
- `captain_route({ action, ... })`: Atomic server-side dispatch (`dispatch_existing`, `create_matter`, or `ask_user`).
