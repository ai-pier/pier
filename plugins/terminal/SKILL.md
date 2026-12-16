## Interactive Remote Terminal (`@ai-pier/plugin-terminal`)

`@ai-pier/plugin-terminal` adds an interactive shell console docked inside the right-hand `workbench.sidePane` (`Terminal` / `终端`, `keepMounted: true`) without requiring native C++ (`node-gyp`) addons.

### Common `pier terminal` Commands

```sh
# List interactive terminal sessions visible to the current user
pier terminal list
pier terminal list --session "$SESSION_ID" --running-only

# Terminate and reclaim a terminal session and its child process group
pier terminal close "$TERM_ID"
```

### Security & Lifecycle Rules

- Terminal routes (`/api/plugins/terminal/*`) are strictly restricted to `admin` or callers explicitly authorized via `host.authorizeResource(req, 'manage', { type: 'terminal', id, ownerId })`. External password `Share` links and `SessionGrant` tokens are always rejected with `403`.
- Switching between `Terminal` and file artifact preview tabs in the right side pane preserves the live shell and scrollback buffer (`keepMounted: true`).
- Idle terminals are automatically reaped after timeout, and daemon shutdown terminates all child process groups cleanly with `SIGTERM` -> `SIGKILL`.
