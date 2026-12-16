# `@ai-pier/plugin-preview`

Official **PierPlugin v1** browser & local dev server preview plugin for [AI Pier](https://github.com/ai-pier/pier).

Mounts a **Browser (`浏览器`)** tab into Pier's unified right workbench (`workbench.sidePane`) with `keepMounted: true`, allowing you to inspect and interact with local dev servers running on a headless devbox or remote paired machine without exposing Pier's authenticated origin.

## Highlights

- **Headless Remote Viewport Mode (Default)**: Uses Playwright Chromium in an isolated incognito context to stream frames and forward real clicks (normalized coordinates), scrolling, typing, navigation, desktop (`1280×800`) ↔ mobile (`390×844`) viewport switching, console error telemetry, and one-click PNG snapshots. Works seamlessly over public tunnels and headless remote devboxes.
- **Automatic Isolated Sandbox Fallback**: When Playwright Chromium is not installed, gracefully degrades to an isolated read-only `<iframe sandbox="">` preview (no `allow-same-origin`, no `allow-scripts`) without crashing.
- **Strict Anti-SSRF & Anti-XSS Security**:
  - Loopback only (`127.0.0.1`, `localhost`, `[::1]`) with explicit port `1024..65535` (and automatic exclusion of Pier's own listening port to prevent recursion).
  - Hard-blocks external hosts, private/metadata IPs (`10.*`, `172.16.*`, `192.168.*`, `169.254.*`), `file://`, `javascript:`, encoded IP bypasses, and redirect/subresource escapes inside Playwright (`403 preview_target_forbidden`).
  - Authenticated principals only (`host.authorizeResource`); Share guests are rejected with `403`.
  - Guaranteed cleanup of all Playwright contexts and Chromium processes when sessions close or the Pier daemon shuts down.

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

For interactive Headless Mode, ensure `playwright` (or `playwright-core`) and Chromium are available in your environment (or point `PLAYWRIGHT_CHROMIUM_EXECUTABLE` / `PIER_PREVIEW_CHROMIUM_EXECUTABLE` to a local Chrome/Chromium binary). Without Chromium, the plugin automatically uses Sandbox Fallback Mode.

## CLI & MCP Usage

```bash
pier preview targets
pier preview open localhost:5173 --viewport desktop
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
const targets = await preview.targets();
```
