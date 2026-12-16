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
pier serve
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
