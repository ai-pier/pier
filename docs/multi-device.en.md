# Multi-Device Hub & Pairing

**English** · [简体中文](./multi-device.md) · [Zero-Server Tailscale](./zero-server-tailscale.en.md) · [Workspace & `@session`](./workspace.en.md) · [Runtime Extensions](./runtime-extensions.en.md) · [Plugins](./plugins.en.md)

**Designate one always-on machine as your Hub and enroll laptops or Linux devboxes as Nodes in one line.** Every paired device appears in one catalog with cross-device `@session` mentions while reads, replies, interrupts, and approvals execute natively on the originating machine.

| Topology                                | Best For                                              | Hub Entry Command                                                                           |
| --------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Tailscale Zero-Server (Recommended)** | Personal multi-device + phone access with no cloud VM | `pier expose tailscale` ([Tailscale Guide](./zero-server-tailscale.en.md))                  |
| **Standard HTTPS Reverse Proxy**        | Existing domain / internal HTTPS proxy (WSS + SSE)    | `pier pair-code --origin https://pier.example`                                              |
| **Same-Origin Subpath Proxy (RFC-6)**   | Hosted under a subpath like `/pier-hub`               | `PIER_PUBLIC_BASE_PATH=/pier-hub` + `pier pair-code --origin https://host.example/pier-hub` |

![All-to-all cross-device Mesh collaboration view](./images/showcase-mesh.en.png)

_Figure 1: Mac workstation, Linux devbox, and load node linked on one Mesh canvas for instant remote inspection and cross-review._

![Cross-device @session context handoff](./images/showcase-context-handoff.en.png)

_Figure 2: Type `@` in a Mac thread to pull conclusions from a Linux devbox session with zero copy-paste, and click chips to preview live output._

---

## 1. Easiest Way: Let Your Agents Pair Both Machines

**Step 1 — Paste to your Hub Agent:**

```text
Run `pier expose tailscale` (or `pier pair-code --origin https://your-hub.example` if using an existing HTTPS proxy) and reply with the ready-to-copy one-line enrollment command for my second machine.
```

**Step 2 — Paste to your Node Agent:**

```text
Run `npx -y @ai-pier/setup --hub <HUB_ORIGIN> --pair <CODE> --json` to enroll this machine into my AI Pier Hub, then confirm online status with `pier status`.
```

### Terminal Equivalent (2 Steps)

```sh
# 1. Mint a 10-minute one-time pair code on the Hub
#    (for self-signed certs, set PIER_PUBLIC_CERT to auto-embed --pin)
pier expose tailscale                         # Option A: zero-server Tailscale
pier pair-code --origin https://pier.example  # Option B: existing HTTPS origin

# 2. Enroll any Node in one line (@ai-pier/setup works even without Node 24/Pier preinstalled)
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>
pier connect --hub https://pier.example --pair <CODE>
```

Verify online status and cross-device search:

```sh
pier status                 # Expect role: "node", hub.connection: "connected"
pier workspace-devices
pier find --workspace --device "$DEVICE_ID" --agent codex "gateway"
pier read --workspace "$SESSION_ID"
```

- Start new collaborative sessions directly on remote nodes via **New**, `pier.createWorkspaceSession()`, or MCP `workspace_session_create`; MCP `session_send` also forwards local `imagePaths` across devices.
- Additional enrollment paths: Web UI **Devices → Join existing workspace**, SSO/Bearer token (`--token <TOKEN>` / `--auth-command "<cmd>"`), and full `pier://pair` links.

---

## 2. Offline Resilience, Ownership & Large Session Chunking

| Condition                | Hub Behavior                                                                         | Next Step                                                    |
| ------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| **Node offline**         | Preserves last catalog snapshot & opened transcripts; writes return `device_offline` | Reconnecting node resumes from its acknowledged event cursor |
| **Disconnect mid-send**  | Returns `delivery_unknown` (never blind-retries)                                     | Check original `requestId` receipt before resending          |
| **Runtime source issue** | Marks published catalog as stale snapshot                                            | Run `pier doctor` on the source node                         |

- **Unpair & Revoke**: Run `pier disconnect --stop` on a node, or revoke from Hub **Devices** (`pier revoke-device <deviceId>`). Each node holds an independent credential stored only as a hash on the Hub.
- **Large Remote Sessions (`chunkedRpc`)**: When negotiated, JSON-RPC responses `> 1 MiB` stream in ordered chunks up to `64 MiB` UTF-8 (`128 MiB` buffer per direction, `60s` `504 rpc_chunk_timeout`). Unnegotiated nodes cap at `8 MiB` (`413 payload_too_large`); use `?toolBodies=on-demand` or `?turns=2` (`recentTurns` in SDK) for targeted reads.

---

## 3. Production Hosting, Subpath Proxy & SQLite WAL Operations

When deploying `Dockerfile.hub` or embedded `@ai-pier/hub` (full reference in [`packages/hub/README.md`](../packages/hub/README.md)):

- **Same-Origin Subpath Reverse Proxy (RFC-6)**: `hubOrigin` preserves path prefixes (e.g. `https://host.example/pier-hub`) for `/api/device-link` and `/api/device-stream`. Configure `PIER_PUBLIC_BASE_PATH=/pier-hub` so the short-lived `pier_assets` cookie emits `Path=/pier-hub/api/plugins/`. Set `PIER_TRUST_FORWARDED_PREFIX=true` (default `false`) when a trusted proxy injects `X-Forwarded-Prefix` and `X-Forwarded-Proto`.
- **Health Probes & Diagnostics**: Unauthenticated `GET /healthz` (liveness) and `GET /readyz` (SQLite readiness; returns `503` during drain); admins inspect plugin health via `GET /api/plugins/diagnostics`.
- **Plugins & Webhook Allowlist**: Loads 0 plugins by default; enable official `@ai-pier/plugin-*` packages via `PIER_PLUGINS`. Allowlist safe tracing headers with `PIER_WEBHOOK_FORWARD_HEADERS` (sensitive headers like `authorization`, `cookie`, `host`, `x-forwarded-*`, `x-pier-*` are unconditionally blocked).
- **Graceful Shutdown & Hot Backups**: Mount `PIER_STATE_DIR` on single-writer local/block storage (avoid NFS/SMB for SQLite WAL). On `SIGTERM`/`SIGINT`, `/readyz` flips to `503` and runs `PRAGMA wal_checkpoint(TRUNCATE)` (`terminationGracePeriodSeconds >= 30`). Never `cp` live `.sqlite` files — use SQLite online backup:

```sh
for db in devices.sqlite journal.sqlite events.sqlite; do
  [ -f "/data/state/$db" ] && sqlite3 "/data/state/$db" ".timeout 5000" ".backup '/backups/$db'"
done
```
