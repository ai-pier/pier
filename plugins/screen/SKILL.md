# Cross-Device Remote Screen (`@ai-pier/plugin-screen`)

`@ai-pier/plugin-screen` lets you observe and interact with local or remote loopback VNC (RFB 3.3 / 3.7 / 3.8) desktops across paired AI Pier devices without opening any inbound VNC firewall ports.

## CLI Commands (JSON stdout)

```sh
# Check loopback VNC availability across all visible online devices
pier screen status

# Check loopback VNC endpoints on the device hosting a session
pier screen status "$SESSION_ID"

# Check loopback VNC endpoints on a specific device
pier screen status --device "$DEVICE_ID"
```

## Starting a Loopback-Only VNC Server on a Device

Bind VNC strictly to `127.0.0.1` so it is reachable only through Pier's authenticated outbound WSS tunnel:

```sh
# X11 (x11vnc)
x11vnc -localhost -display :0 -rfbport 5900 -shared

# TigerVNC headless desktop
tigervncserver -localhost yes :1

# Wayland (wayvnc)
wayvnc 127.0.0.1 5900
```

## Security & Interaction Model

- **Zero SSRF**: DeviceNode accepts only `127.0.0.1` or `::1` and allowed ports (`5900–5999` by default).
- **One-Time Tickets**: Browser WebSockets require a 30-second single-use ticket (`POST /api/plugins/screen/ticket`) and same-origin `Origin`; external Share Tokens are always rejected with `403`.
- **Server-Enforced Read-Only**: View-Only tickets (`readOnly: true`, default) strip RFB `KeyEvent` (4), `PointerEvent` (5), and `ClientCutText` (6) on the Hub before forwarding. Interactive mode requires workspace admin or session `reply` permission.
- **Composer Capture**: Clicking **Capture to Chat** appends a PNG screenshot draft into the session Composer and **never auto-sends**.
