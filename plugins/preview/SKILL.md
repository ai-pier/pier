## Local Browser & Dev Server Preview (`@ai-pier/plugin-preview`)

Preview local loopback dev servers (`127.0.0.1`, `localhost`, `[::1]`) directly inside Pier's right workbench (`workbench.sidePane`) or via CLI/MCP using a remote headless Chromium viewport (with automatic isolated read-only sandbox fallback when Chromium is unavailable).

### Security Boundary (Loopback Only)

- Only explicit loopback ports (`1024..65535`, excluding Pier's own listening port) on `127.0.0.1`, `localhost`, or `[::1]` are permitted.
- Non-loopback hosts, private/metadata subnets (`10.*`, `172.16.*`, `192.168.*`, `169.254.*`), `file://`, `javascript:`, and recursive calls to Pier's own port are blocked with `403 preview_target_forbidden`.
- Authenticated callers only; external Share guests are denied (`403`).

### Common `pier preview` Commands

```sh
# 1. Discover listening local dev servers and active preview sessions
pier preview targets

# 2. Open a local dev server in desktop (1280x800) or mobile (390x844) viewport
pier preview open 5173
pier preview open http://localhost:3000/dashboard --viewport mobile
pier preview open 5173 --snapshot /tmp/preview.png

# 3. Capture a fresh PNG snapshot + page telemetry (URL, title, console error count)
pier preview snapshot "$PREVIEW_SESSION_ID" --out /tmp/preview.png

# 4. List or close preview sessions (releases Chromium contexts cleanly)
pier preview sessions
pier preview close "$PREVIEW_SESSION_ID"
pier preview close --all
```

### MCP Tools

When `@ai-pier/plugin-preview` is installed, `pier mcp` dynamically exposes:

- `preview_targets` (`read`) — discover listening loopback dev servers and active preview sessions
- `preview_open` (`read-write`) — launch a loopback preview session (`url` / `port`, `viewport`)
- `preview_snapshot` (`read-write`) — capture current URL, title, console error telemetry, and screenshot metadata
- `preview_close` (`read-write`) — close and clean up a preview session
