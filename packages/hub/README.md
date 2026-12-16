# `@ai-pier/hub`

Embeddable multi-user Hub server for **AI Pier**.

Use `@ai-pier/cli` when you want a ready-to-run standalone self-hosted Hub (`pier serve`), or embed `@ai-pier/hub` inside your own platform backend / BFF to share your existing SSO auth, per-user device isolation, fine-grained session authorization, short-lived passwordless capability grants, and real-time in-process event callbacks.

## Quick Start

```ts
import { createPierHub } from '@ai-pier/hub';

const hub = createPierHub({
  stateDir: '/var/lib/my-platform/pier-hub',
  policy: {
    allowedOrigins: ['https://app.example.com'],
    serviceTokens: [process.env.PIER_SERVICE_TOKEN!],
    async resolvePrincipal(req) {
      const user = await verifyHostSession(req);
      return user ? { id: user.id, role: user.isAdmin ? 'admin' : 'user' } : undefined;
    },
    async authenticateEnroll({ bearerToken }) {
      const user = await verifyDeviceLoginToken(bearerToken);
      return user ? { ownerId: user.id } : undefined;
    },
    async authorizeSession(principal, action, { ownerId, sessionId }) {
      if (ownerId === principal.id) return true;
      return checkTeamAccess(principal.id, sessionId, action);
    },
  },
  onEvent(event, { ownerId, deviceId }) {
    if (event.type === 'turn.completed') {
      console.log('Turn completed', { ownerId, deviceId, sessionId: event.sessionId });
    }
  },
});

const url = await hub.listen({ host: '127.0.0.1', port: 4318 });
console.log('Pier Hub listening at', url);

// Mint a passwordless single-session capability token for a web viewer or sub-agent:
const grant = hub.issueSessionGrant(sessionId, {
  mode: 'read-only',
  ttlSeconds: 3600,
  subject: 'reviewer@example.com',
});
```

## Connecting Devices (One-Command Daemon, Pair Code, or Direct Enroll)

On a developer's laptop or headless SSH devbox running `@ai-pier/cli`:

```bash
# Headless one-time pair code (zero browser cookies needed; starts background daemon automatically):
pier connect --hub https://hub.example.com --pair <PAIR_CODE>

# Or direct SSO/token enrollment:
pier connect --hub https://hub.example.com --auth-command "my-cli auth print-token"

# Inspect status or cleanly disconnect + stop background daemon:
pier status
pier disconnect --stop
```

Devices report `platform` and `nodeVersion` metadata, stay bound to the authenticated `ownerId`, and remote MCP calls (`agent.call`) from that device are automatically scoped to the same `ownerId`. Stale offline devices can be cleaned via `DELETE /api/devices/offline?maxAgeDays=7` or `hub.pruneOfflineDevices(maxAgeMs)`.

## Zero-Code Webhook Managed Hub (For Stateless / Non-Node BFFs)

When your host platform runs Serverless, Go, Python, Java, or Node 18, deploy `@ai-pier/cli` directly with `Dockerfile.hub` and delegate auth/ACL/events via HMAC-SHA256 signed webhooks:

```bash
PIER_HOST=0.0.0.0 \
PIER_PORT=4477 \
PIER_ALLOWED_ORIGINS=https://app.example.com \
PIER_SERVICE_TOKENS=$SERVICE_SECRET \
PIER_AUTH_RESOLVE_URL=https://bff.example.com/internal/pier/auth \
PIER_ENROLL_AUTH_URL=https://bff.example.com/internal/pier/enroll \
PIER_SESSION_ACL_URL=https://bff.example.com/internal/pier/acl \
PIER_EVENT_WEBHOOK_URL=https://bff.example.com/internal/pier/events \
PIER_WEBHOOK_SECRET=$WEBHOOK_SECRET \
PIER_WEBHOOK_FORWARD_HEADERS=x-lane,x-trace-id \
PIER_PLUGINS=@ai-pier/plugin-matters \
pier serve
```

### Health Probes & Safe Webhook Header Forwarding

- **Liveness (`GET /healthz`)**: Unauthenticated read-only probe returning `200 { ok: true, status: "alive", version }`. Used by `Dockerfile.hub`'s built-in `HEALTHCHECK`.
- **Readiness (`GET /readyz`)**: Unauthenticated read-only probe verifying SQLite stores and Hub readiness. Returns `200 { ok: true, status: "ready" }`, or `503` while shutting down (`shutting_down`) or when storage is unavailable (`not_ready`).
- **Safe Header Forwarding (`PIER_WEBHOOK_FORWARD_HEADERS` / `webhookForwardHeaders`)**: Comma-separated allowlist (case-insensitive, empty by default) forwarded on outbound `authResolveUrl`, `enrollAuthUrl`, and `sessionAclUrl` HTTP calls for canary lane / distributed trace propagation. Sensitive headers (`authorization`, `proxy-authorization`, `cookie`, `host`, `content-length`, `content-type`, `transfer-encoding`, `connection`, `x-forwarded-*`, and `x-pier-*`) are unconditionally blocked even if misconfigured.
- **Configurable Plugin Loading (`PIER_PLUGINS`)**: Default loads zero plugins. Pass `ARG PIER_PLUGINS=@ai-pier/plugin-matters` during `docker build -f Dockerfile.hub` to pre-install official/custom `PierPlugin v1` packages, and control runtime loading with `-e PIER_PLUGINS=...`.

### SQLite WAL Graceful Shutdown & Online Hot Backups

Managed Hub persists devices, send journal, and event cursors in SQLite WAL mode inside `PIER_STATE_DIR` (`/data/state`):

1. **Single-writer persistent volume**: Mount `PIER_STATE_DIR` on a single-writer local/block volume (avoid NFS/SMB for SQLite WAL files) and run one Hub writer per state directory.
2. **Graceful shutdown (`SIGTERM` / `SIGINT`)**: `Dockerfile.hub` executes `pier serve` directly as PID 1. Upon `SIGTERM`, `/readyz` flips to `503` immediately, active streams close, and each SQLite store runs `PRAGMA wal_checkpoint(TRUNCATE)` before closing so the volume stops in a clean, self-contained state. Give Kubernetes `terminationGracePeriodSeconds: 30` (or higher).
3. **Online hot backups**: Never `cp` raw `.sqlite` files while the Hub is running (an uncheckpointed `.sqlite-wal` can produce a corrupt copy). Instead, take consistent online snapshots with SQLite's backup API:

```bash
# Safe online hot backup while pier serve is running:
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```

## Embedding an In-Process Collector Node (`createPierNode`)

Desktop apps (Electron / Tauri) and IDE plugins can publish local sessions to a Hub in-process without spawning external CLI binaries:

```ts
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPierNode } from '@ai-pier/hub';

const node = createPierNode({
  stateDir: join(homedir(), '.local/state/my-desktop-app/pier-node'),
  name: 'My MacBook',
  bindings: localRuntimeBindings,
});

node.onStatusChange((state) => console.log('Hub connection:', state));
await node.enroll({ origin: 'https://hub.example.com', authToken: ssoToken });
// Later: node.disconnect(); await node.close();
```

## 全栈插件

Pier 默认加载 0 个能力插件，核心 MCP 只读 7 个工具、读写 16 个。运行 `pier plugin add matters` 安装独立包 `@ai-pier/plugin-matters`。服务已运行时执行 `pier connect --restart`，再启动新的 MCP 连接。此时只读 9 个、读写 25 个。嵌入时显式传入 `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`。详见 [PierPlugin v1](../../docs/plugins.md)。

## Full-stack plugins

Pier loads zero plugins by default and exposes 7 read or 16 read-write MCP tools. Run `pier plugin add matters` to install `@ai-pier/plugin-matters`. Restart a running background daemon with `pier connect --restart` and start a new MCP connection for 9 read or 25 read-write tools. Embed with `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`. See [PierPlugin v1](../../docs/plugins.en.md).
