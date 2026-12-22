## Interactive Remote Terminal (`@ai-pier/plugin-terminal`)

`@ai-pier/plugin-terminal` adds a cross-device interactive PTY terminal powered by `PierPlugin.node()`, `openDeviceStream('terminal-pty')`, WebSocket one-time stream tickets, and `@xterm/xterm` inside the right-hand `workbench.sidePane` (`Terminal` / `终端`, `keepMounted: true`) without requiring native C++ (`node-gyp`) addons.

### Common `pier terminal` Commands

```sh
# List online devices and their terminal plugin capabilities
pier terminal devices [--json]

# Query available shells on the local Hub or a paired remote device
pier terminal shells
pier terminal shells --device "$DEVICE_ID" [--json]

# List interactive terminal sessions visible to the current user
pier terminal list
pier terminal list --device "$DEVICE_ID" --session "$SESSION_ID" --running-only [--json]

# Open (or reuse) a terminal session on the local Hub or a paired remote device
pier terminal open --cwd /path/to/repo [--device "$DEVICE_ID"] [--shell /bin/bash] [--session "$SESSION_ID"] [--cols 100 --rows 28] [--json]

# Inspect latest status and metadata for a terminal session
pier terminal show "$TERM_ID" [--json]

# Send text input (append newline with --newline) or resize a running terminal PTY
pier terminal send "$TERM_ID" "git status" --newline [--json]
pier terminal resize "$TERM_ID" --cols 120 --rows 36 [--json]

# Terminate and reclaim a terminal session and its child process group
pier terminal close "$TERM_ID" [--json]
```

### Security & Lifecycle Rules

- Terminal HTTP routes (`/api/plugins/terminal/*`) and WebSocket tunnel (`/api/plugins/terminal/ws?ticket=...`) enforce strict authentication, Origin verification, 30-second one-time stream tickets (replay rejected with `401`), and `host.authorizeResource(req, 'manage', { type: 'terminal', id, ownerId })`. External password `Share` links and `SessionGrant` tokens are always rejected with `403`.
- Local Hub and paired remote `DeviceNode`s execute identical `node(host)` PTY control RPCs (`listShells`, `createPty`, `resizePty`, `closePty`) and duplex binary `terminal-pty` data streams.
- Switching between `Terminal` and file artifact preview tabs in the right side pane preserves the live shell and `xterm.js` buffer (`keepMounted: true`).
- Closing the terminal tab, dropping the WebSocket, or disconnecting a remote device terminates and reaps the target PTY process group within 1 second (zero orphan processes).
