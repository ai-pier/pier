## Local & Cross-Device Browser Preview (`@ai-pier/plugin-preview`)

Preview loopback dev servers (`127.0.0.1`, `localhost`, `[::1]`) on the local Hub or any paired remote DeviceNode directly inside Pier's right workbench (`workbench.sidePane`) or via CLI/MCP — without opening public ports or manual SSH tunnels.

### Capabilities

- **Cross-Device `PierPlugin.node()` + `openDeviceStream`**: Discovers remote loopback ports, runs controlled loopback HTTP proxy RPC (`proxy.http`), streams headless Chromium frames over dedicated outbound binary device streams (`frames`), and cleans up remote sessions and Chromium processes immediately on close or disconnect (`lease`).
- **Composer Context Attachment (`appendComposerContext`)**:
  - **Send Screenshot / 附到对话**: Captures the active viewport PNG with URL, device, and viewport metadata into the session composer draft (never auto-sends).
  - **Pick Element / 选元素**: Highlights elements on hover and extracts CSS selector, tag, text snippet, and position into the composer draft (never auto-sends).

### Security Boundary (Loopback Only)

- Only explicit loopback ports (`1024..65535`, excluding Pier's own listening port) on `127.0.0.1`, `localhost`, or `[::1]` are permitted on the target device.
- Non-loopback hosts, private/metadata subnets (`10.*`, `172.16.*`, `192.168.*`, `169.254.*`), `file://`, `javascript:`, redirect escapes, oversized proxy bodies (> 2 MiB), and recursive calls to Pier's own port are blocked.
- Authenticated principals only (`host.authorizeResource` + device ACL); external Share guests are denied (`403`).

### Common `pier preview` Commands

```sh
# 1. List local & paired remote devices with preview support
pier preview devices

# 2. Discover listening dev servers on local Hub or a remote device
pier preview targets
pier preview targets --device "$DEVICE_ID"

# 3. Open a local or remote dev server in desktop (1280x800) or mobile (390x844) viewport
pier preview open 5173
pier preview open 5173 --device "$DEVICE_ID" --viewport mobile
pier preview open 5173 --snapshot /tmp/preview.png

# 4. Inspect session status, pick elements by normalized coords (0..1), or send UI interactions
pier preview show "$PREVIEW_SESSION_ID" [--json]
pier preview inspect "$PREVIEW_SESSION_ID" --x 0.5 --y 0.25 [--json]
pier preview interact "$PREVIEW_SESSION_ID" --type click --x 120 --y 80 [--json]
pier preview interact "$PREVIEW_SESSION_ID" --type type --text "hello" [--json]
pier preview interact "$PREVIEW_SESSION_ID" --type navigate --url http://127.0.0.1:5173/settings [--json]
pier preview interact "$PREVIEW_SESSION_ID" --type reload [--json]

# 5. Capture a fresh PNG snapshot + page telemetry (URL, title, console error count)
pier preview snapshot "$PREVIEW_SESSION_ID" --out /tmp/preview.png [--json]

# 6. List or close preview sessions (releases remote/local Chromium contexts cleanly)
pier preview sessions [--json]
pier preview close "$PREVIEW_SESSION_ID" [--json]
pier preview close --all [--json]
```

### MCP Tools

When `@ai-pier/plugin-preview` is installed, `pier mcp` dynamically exposes:

- `preview_devices` (`read`) — list local Hub and paired remote devices with preview capability
- `preview_targets` (`read`) — discover listening loopback dev servers on local or specified `deviceId`
- `preview_open` (`read-write`) — launch a local or remote loopback preview session (`deviceId`, `url` / `port`, `viewport`)
- `preview_snapshot` (`read-write`) — capture current URL, title, console error telemetry, and screenshot metadata
- `preview_close` (`read-write`) — close and clean up a preview session
