# `@ai-pier/plugin-captain`

Official optional Captain Mode plugin for AI Pier.

## Features

- **Single-entry Captain conversation** with a static first-turn `<pier-captain>` role pointer and zero-byte injection on subsequent human turns.
- **Ultra-thin MCP routing tools** (`captain_candidates`, `captain_route`) that dispatch to existing Matter leads, bootstrap new isolated Matters with Git worktrees, or pause for user disambiguation without ever binding the Captain session to a Matter.
- **Externalized upstream decision inbox** with lead-only capture, priority rules, two-tier exclusions (`excludeGroupIds` upstream mute vs `isolatedGroupIds` full isolation), and direct inline replies to the originating Matter lead (zero Captain context overhead).
- **Dual SQLite / PostgreSQL persistence** with optimistic versioned claiming and crash-safe reconciliation.
- **Read-only open projection & SSE contract** (`GET /api/plugins/captain/projection` and `plugin.captain.*` SSE events) for zero-coupling WorkspaceView consumers.

## Sending messages

The Web conversation follows the workspace Markdown preference. On desktop, press Enter to send or Shift+Enter for a new line. On touch screens, Enter adds a line. Cmd/Ctrl+Enter sends on either device.

For sessions that support images, paste, drop or select PNG, JPEG, WebP or GIF files. Preview or remove individual images before sending. A message can include up to four images, 4 MiB each and 8 MiB total, with or without text.

`CaptainClient.sendMessage` and `POST /api/plugins/captain/captains/:id/messages` accept `{ text?, images?, requestId? }`. Supply nonblank text or at least one image. Each image uses the session format `{ mediaType, data }` with a MIME type and raw base64 data. A queued receipt has a request ID and no turn ID until the native session starts the turn. Replaying a delivered queue request returns `receipt.replayedFromQueue` and leaves the current turn unchanged.

## Installation

```bash
pier plugin add captain
```
