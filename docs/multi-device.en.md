# Multi-Device Hub & Pairing

**English** · [简体中文](./multi-device.md) · [Home](../README.md) · [SDK Guide](../packages/sdk/README.md)

Designate one always-on machine as the **Hub** and connect laptops, workstations, or Linux devboxes as **Nodes**. Once paired, all devices appear in one unified catalog with cross-device `@session` mentions while every read, reply, model query, interrupt, and approval executes natively on the originating machine.

> **Zero-Server Option for Personal Setups**: No cloud VM, public IP, or Nginx? Run `pier expose tailscale` over Tailscale Serve to get an automatic private trusted HTTPS Hub (with direct phone access and zero port forwarding) — see [Zero-Server Multi-Device Setup (Tailscale Serve)](./zero-server-tailscale.en.md).

## Easiest Way: Let Your Agents Pair Both Machines

**Step 1 — Paste to your Hub Agent:**

```text
Run `pier expose tailscale` (or `pier pair-code --origin https://your-hub.example` if using an existing HTTPS proxy) and reply with the ready-to-copy one-line enrollment command for my second machine.
```

**Step 2 — Paste to your Node Agent:**

```text
Run `npx -y @ai-pier/setup --hub <HUB_ORIGIN> --pair <CODE> --json` to enroll this machine into my AI Pier Hub, then confirm online status with `pier status`.
```

| Role     | What You Do                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------------- |
| **Hub**  | Run Pier behind a reachable HTTPS origin (or Tailscale Serve) and mint a 10-minute one-time short pair code.      |
| **Node** | Run one line `npx -y @ai-pier/setup --hub ... --pair <CODE>` (works even on a fresh box without Node 24 or Pier). |

## 1. Mint a Short Pair Code on the Hub

For personal multi-device setups without a server, use Tailscale Serve. If you already have an HTTPS reverse proxy forwarding to `127.0.0.1:4477` (supporting WebSocket upgrades on `/api/device-link` and `/api/device-stream` plus unbuffered SSE on `/api/events`; both root origins `https://pier.example` and clean path-prefix proxies `https://host.example/pier-hub` are supported), run `pier pair-code`:

```sh
# Option A: Zero-server personal Hub (Tailscale) — exposes private HTTPS & mints a pair code
pier expose tailscale

# Option B: Existing HTTPS Hub — mints a 10-minute one-time short pair code
pier pair-code --origin https://pier.example
```

> If your HTTPS proxy uses a self-signed certificate, set `PIER_PUBLIC_CERT` to the absolute path of its PEM certificate before starting the Hub so pairing commands automatically embed `--pin <CERT_PIN>`. Skip this for trusted CA certificates or Tailscale.

## 2. Enroll Any Node in One Line

On your laptop or remote Linux devbox, run the Hub's pairing details with **`@ai-pier/setup`** — it automatically installs Node 24, `@ai-pier/cli`, local runtimes, and plugins, starts the background daemon, and pairs in one step:

```sh
# Recommended: fresh-machine one-liner (optionally add --pin <CERT_PIN> or --name <label>)
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>

# Already have @ai-pier/cli installed on this machine? Connect directly:
pier connect --hub https://pier.example --pair <CODE>
```

Confirm enrollment anytime with `pier status` (`role: "node"`, `hub.connection: "connected"`).

## 3. Cross-Device Discovery, Creation & Collaboration

Once connected, verify the node shows **Online** in **Devices** or via CLI (use `pnpm pier` if running from source):

```sh
pier workspace-devices
pier find --workspace --device "$DEVICE_ID" --agent codex "gateway"
pier read --workspace "$SESSION_ID"
```

- **Cross-Device `@session` Context Handoff**: Type `@` in any thread (or pass `--mention` in CLI) to reference a sibling session on another machine without manual copy-paste — see [Cross-Device Context Example](../examples/cross-device-context/README.md).
- **Spawn Remote Collaborative Sessions**: Use the **New** dialog (choose target device), `pier.createWorkspaceSession()`, or MCP tool `workspace_session_create` to start a new session directly on a remote node with `pierMcp: 'read-write'`.
- **Cross-Device Image Handoff**: Agents using `pier mcp --access read-write` can pass local `imagePaths` in `session_send`; the local MCP process validates and forwards images over the hub to any session on another machine.

## Other Pairing Methods (Advanced Reference)

- **Web UI**: Mint a pair code or invitation link under **Devices** on the Hub, then paste under **Devices → Join existing workspace** on the Node.
- **Direct SSO / Bearer Token Enrollment**: For enterprise managed Hubs, enroll without a pair code via `npx -y @ai-pier/setup --hub https://pier.example --token <TOKEN>` (or `pier connect --hub ... --auth-command "<cmd>"`).
- **Full `pier://pair` Invitation Links**: Still supported via `pier invite-device --origin https://pier.example` and `pier connect --invitation <link>`.

## Offline Resilience & Ownership

- **Stable Identity**: Each node persists a stable device UUID; hub session IDs combine device identity and native session ID so identical local paths or native IDs on different machines never collide.
- **Offline Snapshots**: If a node disconnects, the hub preserves its last published catalog snapshot and already-opened transcripts, returning `device_offline` on write attempts until reconnection.
- **Recovery & Replay**: Reconnecting nodes resume from their acknowledged event cursor or publish a fresh baseline if past the retention window. Operations in flight across a disconnect resolve idempotently via `requestId`.
- **Disconnect / Revocation**: Stop and unpair cleanly on a node via `pier disconnect --stop`, or revoke any node from the hub's **Devices** panel (`pier revoke-device <deviceId>`). Each node holds an independent credential whose hash is stored on the hub.

## Reading large remote sessions

The node and hub negotiate `chunkedRpc` on each connection. When both support it, they split JSON-RPC responses larger than 1 MiB into ordered chunks. Each complete response can contain up to 64 MiB of UTF-8 JSON. Each connection has a 128 MiB chunk buffer budget per direction. If the response is incomplete 60 seconds after the first chunk arrives, the receiver releases its buffer and returns `504 rpc_chunk_timeout`.

Upgrade the sending node to enable size checks even with older hubs. Without negotiation, the upgraded node limits responses to 8 MiB. A response over the applicable limit returns `413 payload_too_large`. Use `GET /api/sessions/:id?toolBodies=on-demand` to load tool bodies separately or `?turns=2` (`recentTurns` in the SDK) to read the latest two turns.

## Production Hosting, Subpath Reverse Proxy & SQLite WAL Operations

When deploying a managed Hub via `Dockerfile.hub` or embedded `@ai-pier/hub` (see [`packages/hub/README.md`](../packages/hub/README.md) for full options):

- **Full Same-Origin Subpath Reverse Proxy Support (`hubOrigin` Path Prefix + Cookie Adaptation, RFC-6)**:
  - When hosting the Hub under a same-origin subpath (e.g. a reverse proxy stripping `/pier-hub` from `https://host.example/pier-hub/api/*` → `/api/*`), `hubOrigin` natively preserves the path prefix for pairing and outbound WSS tunnels (`/api/device-link` and `/api/device-stream`):
    ```sh
    pier pair-code --origin https://host.example/pier-hub
    npx -y @ai-pier/setup --hub https://host.example/pier-hub --pair <CODE>
    # Or when @ai-pier/cli is already installed: pier connect --hub https://host.example/pier-hub --pair <CODE>
    ```
  - On the Hub, configure **`PIER_PUBLIC_BASE_PATH=/pier-hub`** (or `createPierHub({ publicBasePath: '/pier-hub' })`) so the short-lived `pier_assets` cookie automatically emits `Path=/pier-hub/api/plugins/` for browser plugin bundles.
  - When a trusted reverse proxy injects `X-Forwarded-Prefix` and `X-Forwarded-Proto`, explicitly enable **`PIER_TRUST_FORWARDED_PREFIX=true`** (or `createPierHub({ trustForwardedPrefix: true })`, default `false`). Invalid or unsafe prefixes are safely ignored and fall back to the static base path, while `X-Forwarded-Proto: https` automatically appends `; Secure` to `pier_assets`.
- **Health Probes & Plugin Diagnostics**: `GET /healthz` (unauthenticated liveness + version) and `GET /readyz` (unauthenticated readiness checking SQLite stores; returns `503` while shutting down or when storage is unavailable). `Dockerfile.hub` ships with a built-in `/healthz` `HEALTHCHECK`. Administrators can inspect loaded plugins and isolated startup failures via `GET /api/plugins/diagnostics`.
- **Configurable Plugins & Webhook Header Allowlist**: Zero plugins are loaded by default; pre-install any subset of the 8 official `@ai-pier/plugin-*` packages with `--build-arg PIER_PLUGINS=...` and enable them at runtime via `PIER_PLUGINS`. Use `PIER_WEBHOOK_FORWARD_HEADERS` to allowlist safe tracing/canary headers on outbound auth/enroll/ACL webhooks (sensitive headers including `authorization`, `cookie`, `host`, `content-length`, `transfer-encoding`, `connection`, `x-forwarded-*`, and `x-pier-*` are unconditionally blocked).
- **Graceful Shutdown & WAL Checkpoint**: Mount `PIER_STATE_DIR` (`/data/state`) on a single-writer local/block volume (avoid NFS/SMB for SQLite WAL). `Dockerfile.hub` runs `pier serve` directly as PID 1 so `SIGTERM` / `SIGINT` flips `/readyz` to `503`, closes active streams, and runs `PRAGMA wal_checkpoint(TRUNCATE)` on `devices.sqlite`, `journal.sqlite`, and `events.sqlite` before exiting (set Kubernetes `terminationGracePeriodSeconds >= 30`).
- **Online Hot Backups**: Never copy active `.sqlite` files directly with `cp`; use SQLite's online backup API while the Hub is running:

```sh
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```
