# `@ai-pier/plugin-terminal`

Official **PierPlugin v1** interactive remote terminal plugin for [AI Pier](https://github.com/ai-pier/pier).

- **Zero native C++ compilation**: uses a portable `python3` stdlib `pty` bridge on macOS/Linux (supporting real TTY, ANSI 16/256/truecolor, live `TIOCSWINSZ` resize, and `Ctrl+C` / `SIGINT` foreground process-group interruption), falling back gracefully to `script` or a standard interactive subprocess pipe.
- **Unified `workbench.sidePane` tab (`keepMounted: true`)**: automatically binds to the active session `cwd`, survives tab switches to file previews without dropping the shell or scrollback buffer, and adapts to light/dark themes on desktop and mobile.
- **Strict multi-tenant & Share isolation**: requires `admin` or `host.authorizeResource(req, 'manage', { type: 'terminal', id, ownerId })`; external password `Share` and `SessionGrant` callers always receive `403`. Enforces directory validation, per-user concurrency caps, idle timeout reaping, and full process-group teardown on `close()`.

## Install into Pier CLI / Daemon

```bash
# Shorthand alias (installs @ai-pier/plugin-terminal into <stateDir>/plugin-packages)
pier plugin add terminal

# Restart background daemon without unpairing devices
pier connect --restart
```

CLI commands added when installed:

```bash
pier terminal list [--session <sessionId>] [--running-only]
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
const { terminal } = await terminals.createSession({ cwd: process.cwd() });
```

## HTTP & SSE Endpoints

| Method   | Path                                            | Description                                                              |
| -------- | ----------------------------------------------- | ------------------------------------------------------------------------ |
| `POST`   | `/api/plugins/terminal/sessions`                | Start or reuse an interactive terminal bound to `sessionId` and/or `cwd` |
| `GET`    | `/api/plugins/terminal/sessions`                | List terminals visible to the authenticated caller                       |
| `GET`    | `/api/plugins/terminal/sessions/:termId/stream` | SSE output stream with scrollback replay (`Last-Event-ID` / `?after=`)   |
| `POST`   | `/api/plugins/terminal/sessions/:termId/input`  | Write input text or control characters (e.g. `\x03` for `Ctrl+C`)        |
| `POST`   | `/api/plugins/terminal/sessions/:termId/resize` | Resize PTY window (`cols`, `rows`)                                       |
| `DELETE` | `/api/plugins/terminal/sessions/:termId`        | Terminate terminal and reclaim its child process group                   |
