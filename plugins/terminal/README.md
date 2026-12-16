# `@ai-pier/plugin-terminal`

Official **PierPlugin v1** cross-device interactive remote terminal plugin for [AI Pier](https://github.com/ai-pier/pier).

- **Isomorphic cross-device `PierPlugin.node()` + `openDeviceStream`**: the exact same `node(host)` runtime runs on both the local Hub and paired remote `DeviceNode`s, exposing control RPCs (`listShells`, `createPty`, `resizePty`, `closePty`) and an on-demand duplex binary stream (`terminal-pty`) bridged to the browser via `host.registerWebSocket('/ws')`.
- **Zero native C++ compilation**: uses a portable `python3` stdlib `pty` bridge on macOS/Linux (real TTY, ANSI 16/256/truecolor, live `TIOCSWINSZ` resize, `Ctrl+C` / `SIGINT` process-group interruption, and automatic parent-EOF orphan protection), falling back gracefully to `script` or a standard interactive subprocess pipe.
- **Full `@xterm/xterm` + `@xterm/addon-fit` side pane (`keepMounted: true`)**: bundled completely with zero external CDN dependencies. Includes a device selector (defaults to the active session's `deviceId`), `ResizeObserver` live rows/cols sync, real-time light/dark theme alignment, Copy, Clear, **Send output to composer (`appendComposerContext`)** (fills draft without auto-sending), and a 390px mobile quick control keybar (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `↵`).
- **Strict security & 0-orphan teardown**: enforces Origin verification, 30s one-time WS stream tickets (replay returns `401`), multi-tenant device & terminal ACL, and rejects external password `Share` and `SessionGrant` callers with `403`. Device disconnect, WS close, or tab close reaps local and remote PTY process groups within 1 second.

## Install into Pier CLI / Daemon

```bash
# Shorthand alias (installs @ai-pier/plugin-terminal into <stateDir>/plugin-packages)
pier plugin add terminal

# Restart background daemon without unpairing devices
pier connect --restart
```

CLI commands added when installed:

```bash
pier terminal devices
pier terminal shells [--device <deviceId>]
pier terminal list [--device <deviceId>] [--session <sessionId>] [--running-only]
pier terminal close <termId>
```

## Embed in `@ai-pier/hub`

```ts
import { createPierHub } from '@ai-pier/hub';
import { createTerminalPlugin, TerminalClient } from '@ai-pier/plugin-terminal';
import { PierClient } from '@ai-pier/sdk';

const hub = createPierHub({
  stateDir: './pier-state',
  plugins: [
    createTerminalPlugin({
      maxSessionsPerUser: 4,
      idleTimeoutMs: 30 * 60 * 1000,
    }),
  ],
});

const baseUrl = await hub.listen({ host: '127.0.0.1', port: 4477 });
const api = new PierClient({ baseUrl, token: hub.masterToken });
const terminals = new TerminalClient(api);
const { terminal, wsTicket } = await terminals.createSession({ cwd: process.cwd() });
```

## HTTP & WebSocket Endpoints

| Method   | Path                                               | Description                                                                    |
| -------- | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET`    | `/api/plugins/terminal/devices`                    | List online/offline Hub & paired remote devices with terminal plugin status    |
| `GET`    | `/api/plugins/terminal/shells`                     | Query available shells & default cwd on local Hub or `?deviceId=...`           |
| `POST`   | `/api/plugins/terminal/sessions`                   | Create or reuse a local/remote PTY and mint a 30s one-time WS stream ticket    |
| `GET`    | `/api/plugins/terminal/sessions`                   | List visible terminals (filter by `?deviceId=`, `?sessionId=`)                 |
| `POST`   | `/api/plugins/terminal/sessions/:termId/ws-ticket` | Mint a fresh 30s one-time WebSocket stream ticket bound to `termId` & device   |
| `WS`     | `/api/plugins/terminal/ws?ticket=...`              | Duplex binary PTY I/O + JSON control frames (`ready`/`resize`/`signal`/`exit`) |
| `GET`    | `/api/plugins/terminal/sessions/:termId/stream`    | Legacy SSE stream with scrollback replay (`Last-Event-ID` / `?after=`)         |
| `POST`   | `/api/plugins/terminal/sessions/:termId/input`     | Write UTF-8 input or control chars (`\x03`) to local or remote PTY             |
| `POST`   | `/api/plugins/terminal/sessions/:termId/resize`    | Resize local or remote PTY window (`cols`, `rows`)                             |
| `DELETE` | `/api/plugins/terminal/sessions/:termId`           | Terminate terminal, revoke active WS, and reap its child process group         |
