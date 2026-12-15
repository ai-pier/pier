# Cross-Device Context Handoff (`@session` across Mac & Linux Devbox)

**English** · [简体中文](./README.zh-CN.md) · [All Examples](../README.md)

A classic everyday workflow with **AI Pier**: you investigate a bug or inspect logs in **Agy App / Claude Code on a Linux devbox**, then switch to **Codex on your Mac** (or vice versa) and pass the live session context directly with `@` — zero copy-paste, zero manual summarizing.

## Option 1: One-Line CLI (`pier send --mention`)

```sh
# 1. Find session IDs across all paired devices
pier find --limit 10

# 2. Pass context from a Linux devbox Agy session into a Mac Codex session
pier send "$MAC_CODEX_SESSION" \
  --mention "$DEVBOX_AGY_SESSION" \
  --text "Apply the root-cause fix we found on the devbox and add a regression test."
```

In the Web Console, simply type `@` (or click the `@` toolbar button) inside any Mac Codex session and pick the Linux devbox Agy / Claude session from the popover.

## Option 2: Runnable `@ai-pier/sdk` Script

```sh
# 1. List online devices and recent sessions
node examples/cross-device-context/handoff-context.ts --list

# 2. Hand off context from source session -> target session and watch live SSE progress
node examples/cross-device-context/handoff-context.ts \
  --from "<devbox-agy-session-id>" \
  --to "<mac-codex-session-id>" \
  --prompt "Apply the root-cause fix found on the devbox and add a regression test."
```

## How Pier Optimizes Tokens Automatically

With default `mode: 'auto'`:

- **Same device or MCP-enabled target**: Pier passes a lightweight structured session reference so the target Agent can read only what it needs via `session_read` without bloating context.
- **Cross-device non-MCP target**: Pier automatically reads the latest conclusions from the source device and attaches a concise digest inside `<pier-mentions>`, so the target Agent acts immediately without losing key details.
