# `@ai-pier/plugin-preview`

Official **PierPlugin v1** local & cross-device browser preview plugin for [AI Pier](https://github.com/ai-pier/pier).

Mounts a **Browser (`浏览器`)** tab into Pier's unified right workbench (`workbench.sidePane`) with `keepMounted: true`, allowing you to inspect and interact with loopback dev servers running on the local Hub or any paired remote DeviceNode without exposing public ports or setting up manual SSH tunnels.

## Highlights

- **Cross-Device `PierPlugin.node()` + `openDeviceStream`**:
  - Automatically follows the active session's `deviceId` (with a built-in device switcher for any online paired machine running `@ai-pier/plugin-preview`).
  - Exposes a controlled loopback HTTP proxy RPC (`proxy.http`) and binary-chunked headless frame stream tunnel (`frames`) over Pier's outbound device streams.
  - Lifecycle `lease` stream tears down remote preview sessions and headless Chromium processes immediately upon close or device disconnect (0 leaks).
- **Composer Context Attachment (`appendComposerContext`)**:
  - **Attach Screenshot (`附到对话`)**: Captures the active preview viewport PNG along with URL, device, and viewport metadata directly into the session composer draft (never auto-sends).
  - **Pick Element (`选元素`)**: Highlights hovered elements over the live preview canvas and clicks to extract CSS selector, tag, text snippet, and bounding rect into the composer draft (never auto-sends).
- **Headless Remote Viewport & Isolated Sandbox Fallback**:
  - Uses Playwright Chromium in an isolated incognito context with real clicks, scrolling, typing, desktop (`1280×800`) ↔ mobile (`390×844`) switching, console error telemetry, and PNG snapshots.
  - Automatically falls back to a strict read-only `<iframe sandbox="">` when Chromium is unavailable.
- **Strict Anti-SSRF & Anti-XSS Security**:
  - Loopback only (`127.0.0.1`, `localhost`, `[::1]`) with explicit port `1024..65535` (excluding Pier's own listening ports).
  - Hard-blocks external hosts, private/metadata IPs (`10.*`, `172.16.*`, `192.168.*`, `169.254.*`), `file://`, `javascript:`, encoded IP bypasses, redirect escapes, and > 2 MiB proxy responses.
  - Authenticated principals only (`host.authorizeResource` + device ownership ACL); Share guests are rejected (`403`).

## Install into Pier CLI / Daemon

```bash
# Shorthand alias (installs @ai-pier/plugin-preview into <stateDir>/plugin-packages)
pier plugin add preview

# Restart background daemon without unpairing devices
pier connect --restart

# Refresh combined Agent Skill (core + installed plugins)
pier skill install --target all
```

### Optional Headless Browser Engine

For interactive Headless Mode and Pick Element, ensure `playwright` (or `playwright-core`) and Chromium are available on the target device (or point `PLAYWRIGHT_CHROMIUM_EXECUTABLE` / `PIER_PREVIEW_CHROMIUM_EXECUTABLE` to a local Chrome/Chromium binary). Without Chromium, the plugin automatically uses Sandbox Fallback Mode.

## CLI & MCP Usage

```bash
pier preview devices
pier preview targets --device <deviceId>
pier preview open localhost:5173 --device <deviceId> --viewport desktop
pier preview snapshot <sessionId> --out ./shot.png
pier preview close <sessionId>
```

## Embed in `@ai-pier/hub`

```ts
import { createPierHub } from '@ai-pier/hub';
import { createPreviewPlugin, PreviewClient } from '@ai-pier/plugin-preview';
import { PierClient } from '@ai-pier/sdk';

const hub = createPierHub({
  stateDir: './pier-state',
  plugins: [createPreviewPlugin()],
});

const baseUrl = await hub.listen({ host: '127.0.0.1', port: 4477 });
const client = new PierClient({ baseUrl, token: hub.masterToken });
const preview = new PreviewClient(client);
const devices = await preview.devices();
const targets = await preview.targets({ deviceId: devices.localDeviceId });
```
