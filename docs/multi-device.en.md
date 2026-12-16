# Multi-Device Hub & Pairing

**English** · [简体中文](./multi-device.md) · [Home](../README.md) · [SDK Guide](../packages/sdk/README.md)

Designate one always-on machine as the **Hub** and connect laptops, workstations, or build servers as **Nodes**. Once paired, all devices appear in one unified catalog while every read, reply, model query, interrupt, and approval executes natively on the originating machine.

> **Zero-Server Option for Personal Multi-Device Setups**: No cloud VM, public IP, or Nginx? Use `pier expose tailscale` over Tailscale Serve to get an automatic private trusted HTTPS Hub in one command — see [Zero-Server Multi-Device Setup (Tailscale Serve)](./zero-server-tailscale.en.md).

| Role     | What You Do                                                                                               |
| -------- | --------------------------------------------------------------------------------------------------------- |
| **Hub**  | Run Pier behind an HTTPS entry point and generate a one-time pairing invitation link.                     |
| **Node** | Run Pier, install the local runtime extensions you want to expose, and join with the hub invitation link. |

## 1. Start the Hub & Create an Invitation

1. Start Pier from source (`bash start-device.sh`) or via the [installer](../packages/setup/README.md). Press `Enter` at the first-run pairing prompt.
2. Expose `127.0.0.1:4477` through an HTTPS reverse proxy that forwards WebSocket upgrades on `/api/device-link` and `/api/device-stream` and streams SSE on `/api/events` without buffering. Both root origins (`https://pier.example`) and clean path-prefix reverse-proxy URLs (`https://host.example/pier-hub`, with the proxy stripping the prefix before forwarding upstream; `..`, `//`, queries, and hashes are rejected) are supported end-to-end.
3. If your HTTPS proxy uses a self-signed certificate, set `PIER_PUBLIC_CERT` to the absolute path of the PEM certificate before starting the hub. Pairing links will embed the public key pin so nodes verify the hub before sending credentials.
4. Generate a 10-minute one-time pairing link either from **Devices** in the Web UI or via CLI:

```sh
pier invite-device --origin https://pier.example
```

## 2. Join from a Node

Paste the invitation link during first-run setup, inside **Devices → Join existing workspace**, or via CLI:

```sh
# Paste the link, press Enter, then press Ctrl+D
pier join
```

## 3. Cross-Device Discovery, Creation & Collaboration

Once connected, verify the node shows **Online** in **Devices**. You can now:

- **Search & Read Across Devices**:
  ```sh
  pier workspace-devices
  pier find --workspace --device "$DEVICE_ID" --agent codex "gateway"
  pier read --workspace "$SESSION_ID"
  ```
- **Spawn Remote Collaborative Sessions**: Use the **New** dialog (choose target device), `pier.createWorkspaceSession()`, or MCP tool `workspace_session_create` to start a new session directly on a remote node with `pierMcp: 'read-write'`.
- **Cross-Device Image Handoff**: Agents using `pier mcp --access read-write` can pass local `imagePaths` in `session_send`; the local MCP process validates and forwards images over the hub to any session on another machine.

## Offline Resilience & Ownership

- **Stable Identity**: Each node persists a stable device UUID; hub session IDs combine device identity and native session ID so identical local paths or native IDs on different machines never collide.
- **Offline Snapshots**: If a node disconnects, the hub preserves its last published catalog snapshot and already-opened transcripts, returning `device_offline` on write attempts until reconnection.
- **Recovery & Replay**: Reconnecting nodes resume from their acknowledged event cursor or publish a fresh baseline if past the retention window. Operations in flight across a disconnect resolve idempotently via `requestId`.
- **Revocation**: Revoke any node from the hub's **Devices** panel (or `pier revoke-device <deviceId>`). Each node holds an independent credential whose hash is stored on the hub.

## Production Hosting & SQLite WAL Operations

When deploying a managed Hub via `Dockerfile.hub` (see [`packages/hub/README.md`](../packages/hub/README.md) for full options):

- **Health Probes**: `GET /healthz` (unauthenticated liveness + version) and `GET /readyz` (unauthenticated readiness checking SQLite stores; returns `503` while shutting down or when storage is unavailable). `Dockerfile.hub` ships with a built-in `/healthz` `HEALTHCHECK`.
- **Configurable Plugins & Webhook Header Allowlist**: Zero plugins are loaded by default; pre-install optional `PierPlugin v1` packages with `--build-arg PIER_PLUGINS=...` and enable them at runtime via `PIER_PLUGINS`. Use `PIER_WEBHOOK_FORWARD_HEADERS` to allowlist safe tracing/canary headers on outbound auth/enroll/ACL webhooks (sensitive headers including `authorization`, `cookie`, `host`, `content-length`, `transfer-encoding`, `connection`, `x-forwarded-*`, and `x-pier-*` are unconditionally blocked).
- **Graceful Shutdown & WAL Checkpoint**: Mount `PIER_STATE_DIR` (`/data/state`) on a single-writer local/block volume (avoid NFS/SMB for SQLite WAL). `Dockerfile.hub` runs `pier serve` directly as PID 1 so `SIGTERM` / `SIGINT` flips `/readyz` to `503`, closes active streams, and runs `PRAGMA wal_checkpoint(TRUNCATE)` on `devices.sqlite`, `journal.sqlite`, and `events.sqlite` before exiting (set Kubernetes `terminationGracePeriodSeconds >= 30`).
- **Online Hot Backups**: Never copy active `.sqlite` files directly with `cp`; use SQLite's online backup API while the Hub is running:

```sh
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```
