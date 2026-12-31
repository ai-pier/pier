# `@ai-pier/hub`

**Embeddable multi-user Hub server for AI Pier** — share your platform's SSO auth, per-user device isolation, fine-grained session ACLs (`fork-readonly` permission ceilings & hidden sessions), PostgreSQL + `PG LISTEN/NOTIFY` horizontal scaling, subpath reverse-proxy support, and real-time event callbacks.

| Deployment Mode               | Best For                                                                    | Entry Point                                                                                                               |
| ----------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Embedded Node 24 Hub**      | Node/TypeScript BFF sharing in-process SSO, ACLs & `onEvent` hooks          | `await createPierHub({ stateDir, policy, database })` ([Quick Start](#quick-start))                                       |
| **Zero-Code Webhook Hub**     | Go / Python / Java / Serverless BFFs delegating auth & ACLs via HMAC-SHA256 | `Dockerfile.hub` + `PIER_AUTH_RESOLVE_URL` ([Webhook Hub](#zero-code-webhook-managed-hub-stateless-or-non-node-bffs))     |
| **In-Process Collector Node** | Desktop apps (Electron/Tauri) or IDE plugins publishing local sessions      | `createPierNode({ stateDir, name, bindings })` ([Collector Node](#embedding-an-in-process-collector-node-createpiernode)) |

> For standalone personal or team self-hosting without a custom BFF, run `@ai-pier/cli` (`pier serve`). See [Architecture](../../docs/architecture.md) · [Plugins](../../docs/plugins.en.md) · [API Reference](../../docs/api.en.md).

### Team-Scale Centralized Deployment & Automated Weekly Reports

Deploying `@ai-pier/hub` centrally for a team or department gives every member unified SSO login, strict per-user device isolation, and server-enforced permission boundaries (`fork-readonly`, `maxPermissionMode`, and tenant ACLs). Paired with official plugins — **`matters`** (long-lived shared memory & milestone notes), **`cron`** (scheduled jobs), and **`usage`** (federated multi-channel token analytics) — teams can automatically aggregate and archive weekly productivity reports and engineering progress with zero manual status chasing.

Example scoped coordinator prompt (strictly bounded to the caller's authorized workspace/Matters — never crosses tenant ACLs):

> `Create a Friday 17:30 cron job scoped only to my authorized workspace and active Matters: summarize shared-memory progress and weekly usage metrics into a Markdown report and push a notification card.`

## Quick Start

```ts
import { createPierHub } from '@ai-pier/hub';

const hub = await createPierHub({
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
const grant = await hub.issueSessionGrant(sessionId, {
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

## Zero-Code Webhook Managed Hub (Stateless or Non-Node BFFs)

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
- **Readiness (`GET /readyz`)**: Unauthenticated read-only probe verifying configured Hub storage (`SQLite` or `PostgreSQL`) and `EventStore` readiness. Returns `200 { ok: true, status: "ready" }`, or `503` while shutting down (`shutting_down`) or when storage is unavailable (`not_ready`).
- **Safe Header Forwarding (`PIER_WEBHOOK_FORWARD_HEADERS` / `webhookForwardHeaders`)**: Comma-separated allowlist (case-insensitive, empty by default) forwarded on outbound `authResolveUrl`, `enrollAuthUrl`, and `sessionAclUrl` HTTP calls for canary lane / distributed trace propagation. Sensitive headers (`authorization`, `proxy-authorization`, `cookie`, `host`, `content-length`, `content-type`, `transfer-encoding`, `connection`, `x-forwarded-*`, and `x-pier-*`) are unconditionally blocked even if misconfigured.
- **Configurable Plugin Loading (`PIER_PLUGINS`)**: Default loads zero plugins. Pass `ARG PIER_PLUGINS=@ai-pier/plugin-matters` during `docker build -f Dockerfile.hub` to pre-install official/custom `PierPlugin v1` packages, and control runtime loading with `-e PIER_PLUGINS=...`.

### Pluggable Async Storage, PostgreSQL Backend & Cross-Instance Event Bus (RFC-5 Phase 1 + 2)

By default (when `PIER_DATABASE_URL`, `databaseUrl`, `database`, and `storage` are omitted), the Hub uses zero-config local `node:sqlite` (`devices.sqlite`, `pier.sqlite`, `events.sqlite`) and an in-process zero-overhead `HubEventBus` with zero external dependencies; official plugins keep their own local SQLite files.

For container / Kubernetes / PaaS deployments where pod disks are ephemeral, enable the optional PostgreSQL backend:

- **Full Hub Persistence (`DevicesStore` + `SendJournal` + `EventStore`)**: Persists device credentials, pairing invitations, remote operation routes, send idempotency journal, immutable `maxPermissionMode` locks, hidden/ephemeral session isolation, password/share auth, `SessionGrant` tokens, durable event streams, catalog revisions, and live overlays in PostgreSQL via idempotent `pier_schema_migrations`.
- **Official Plugin Storage (`matters` / `cron` / `usage`)**: When PostgreSQL is enabled, `PierPluginServerHost.database` exposes the Hub-managed schema-validated PostgreSQL context (sharing the Hub's pool and dynamic IAM token lifecycle with zero cloud-vendor SDK coupling). Official plugins (`@ai-pier/plugin-matters`, `@ai-pier/plugin-cron`, `@ai-pier/plugin-usage`) automatically initialize prefixed PostgreSQL tables (`pier_matters_*`, `pier_cron_*`, `pier_usage_*`) via `pier_plugin_migrations`; when unset, plugins keep 100% zero-config local `node:sqlite`.
- **Multi-Replica Cross-Instance Event Bus (`HubEventBus`)**: Defaults to zero-overhead in-process dispatch for local SQLite; when backed by PostgreSQL, uses `PG LISTEN/NOTIFY` (with automatic exponential-backoff reconnection and self-echo suppression) to broadcast `catalog.changed`, `event.appended`, `attention.changed`, and `device.status` signals across Hub replicas.
- **Fail-Fast Guarantee**: When `PIER_DATABASE_URL`, `databaseUrl`, `database`, or `storage` is explicitly configured, startup connects, verifies credentials, runs idempotent migrations, and initializes the event bus before listening. Unreachable databases, invalid URLs/schemas, or authentication/migration errors **immediately throw and fail startup** — the Hub never silently falls back to local SQLite.
- **Standalone CLI / Container (`pier serve`)**:

```bash
PIER_DATABASE_URL="postgres://pier:secret@pg.example.com:5432/pier" \
PIER_DATABASE_SCHEMA="pier_hub" \
PIER_DATABASE_SSL="require" \
pier serve
```

- **Embedded Hub with Dynamic Cloud IAM Token Callback or External `pg.Pool`**:

```ts
import { Pool } from 'pg';
import { createPierHub, createPostgresHubStorage } from '@ai-pier/hub';

// Option A: Standard connection string + dynamic short-lived token callback (zero vendor SDK coupling)
const hub = await createPierHub({
  stateDir: '/tmp/pier-hub-local',
  database: {
    connectionString: 'postgres://iam_user@pg.example.com:5432/pier',
    schema: 'pier_hub',
    ssl: 'require',
    password: async () => fetchShortLivedDbToken(),
  },
});

// Option B: Reuse an externally managed pg.Pool (Hub will NOT call pool.end() on close by default)
const sharedPool = new Pool({ connectionString: process.env.DATABASE_URL });
const hubWithPool = await createPierHub({
  stateDir: '/tmp/pier-hub-local',
  storage: createPostgresHubStorage({
    stateDir: '/tmp/pier-hub-local',
    pool: sharedPool,
    schema: 'pier_hub',
  }),
});
```

Supported environment variables:

- `PIER_DATABASE_URL`: PostgreSQL URI (`postgres://...` or `postgresql://...`). Leave unset for local SQLite.
- `PIER_DATABASE_SCHEMA`: Optional target schema name (default `public`; strictly validated against `/^[a-z_][a-z0-9_]{0,62}$/i`).
- `PIER_DATABASE_SSL`: Optional TLS mode (`disable`, `require`, `verify-ca`, `verify-full`, `no-verify`, `true`, `false`).

### Upgrading the workspace dispatch default

Each PostgreSQL Hub schema owns one default in `pier_journal_settings` under `workspace:default-dispatch-permission-mode`. This uses the existing key/value table and requires no DDL. Only workspace admins can read or update the setting over HTTP. Replicas read it on demand when explicit settings, caller inheritance and plugin policies have all abstained. An unreadable setting stops that creation. Existing sessions and their permission ceilings are unchanged. Local workspaces continue using `workspace-settings.json`.

1. Before switching versions or discarding state directories, pause dispatch and review every replica’s `workspace-settings.json`. A clean replica cannot discover files on other hosts. The file carries no Hub identity or administrator authorization. Resolve differences with the workspace administrator before proceeding. Avoid mixed-version traffic because older replicas still use local files.
2. If the shared setting is absent and a local tier exists, startup stops with `Unconfirmed workspace-settings.json`. Keep the file for review. Start one upgraded Hub privately with a clean state directory on the intended schema. As a workspace admin, check `GET /api/workspace/permission-default` and confirm the chosen value with `PUT` to the same endpoint, for example `{"defaultDispatchPermissionMode":"ask"}`. Use `"unset"` to explicitly clear the policy. No action is needed for a new workspace with no previous setting.
3. A shared value, including an explicit clear, takes precedence. A remaining file produces `PIER_LEGACY_WORKSPACE_SETTINGS` at startup and is left untouched. Verify the shared value, archive the reviewed files and bring upgraded replicas into service. Before a rollback, reconcile each old replica’s local policy with the approved setting.

Custom PostgreSQL journals must expose `workspacePermissionSettings` at startup. Its getter reads the current shared tier and its setter returns the value written, with `undefined` representing a cleared tier.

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

嵌入式 Hub 由宿主显式注册插件，如 `await createPierHub({ stateDir, plugins: [createMattersPlugin()] })`。Web 端的独立设置与插件管理仅适用于 CLI 工作区。核心完整 MCP 列表只读 9 个工具、读写 21 个；启用 Matters 插件（注册 37 个事项工具：14 读 + 23 读写）后分别为只读 23 个和读写 58 个。详见 [PierPlugin v1](../../docs/plugins.md)。

## Full-stack plugins

Register plugins explicitly in the embedding application, e.g. `await createPierHub({ stateDir, plugins: [createMattersPlugin()] })`. Web settings and plugin installation/removal are available only in CLI workspaces. Core MCP exposes 7 read or 16 read-write tools; with Matters enabled (31 registered tools: 11 read + 20 read-write), these counts become 18 read and 47 read-write. See [PierPlugin v1](../../docs/plugins.en.md).
