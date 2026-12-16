# Zero-Server Multi-Device Setup (Tailscale Serve)

**English** · [简体中文](./zero-server-tailscale.md) · [Multi-Device Guide](./multi-device.en.md) · [Home](../README.md)

Unify your personal machines (laptop, home Mac Mini, Linux workstation, phone) **without renting a cloud server, buying a domain, configuring Nginx, or managing self-signed TLS certificates**. **Tailscale Serve** turns one always-on machine into a private trusted HTTPS Pier Hub — accessible directly from your phone and browsers with zero port forwarding.

## Easiest Way: Paste to Your Agent to Enable Tailscale Zero-Server

Paste this prompt directly into **Claude Code, Codex, or Antigravity** on your always-on Hub machine:

```text
Enable AI Pier's Tailscale zero-server Hub on this machine:
1. Verify Tailscale is installed and signed in (`tailscale status`); if Pier is not installed yet, run `npx -y @ai-pier/setup --json` first;
2. Run `pier expose tailscale` to expose private HTTPS and mint a pair code, then run `pier open --tailscale --print` for a mobile/browser login link;
3. Reply with the copy-ready one-liner for my second machine (`npx -y @ai-pier/setup --hub <origin> --pair <pairCode>`) and the one-time phone login URL.
```

---

## 3-Step Quickstart

### Prerequisites (One-Time)

1. Install and sign in to [Tailscale](https://tailscale.com/download) with the same account on your Hub machine, remote nodes, and phone.
2. In the Tailscale Admin Console → **DNS**, enable **MagicDNS** and **Enable HTTPS**.

### Step 1: Expose Your Hub Machine in One Command

```sh
# Ensures the background Pier daemon is running, enables Tailscale Serve HTTPS,
# and mints a 10-minute one-time pair command automatically:
pier expose tailscale
```

Example output:

```json
{
  "origin": "https://mac-mini.tail12345.ts.net",
  "httpsPort": 443,
  "target": "http://127.0.0.1:4477",
  "alreadyExposed": false,
  "pairCode": "...",
  "expiresIn": 600,
  "connectCommand": "pier connect --hub https://mac-mini.tail12345.ts.net --pair ..."
}
```

> If port `443` is already serving another local app, specify a dedicated HTTPS port: `pier expose tailscale --https-port 8443`.

### Step 2: Connect Any Other Laptop or Devbox in One Line

On a **fresh machine** (zero Node 24 or Pier preinstalled), use `@ai-pier/setup` to install everything and pair in one command. On a machine that **already has `@ai-pier/cli`**, run the printed `connectCommand` directly:

```sh
# Recommended for a fresh machine (Node 18+ compatible, installs & pairs in one step)
npx -y @ai-pier/setup --hub https://mac-mini.tail12345.ts.net --pair <CODE>

# Already have Pier CLI installed? Connect directly:
pier connect --hub https://mac-mini.tail12345.ts.net --pair <CODE>
```

Whenever you generate additional pair codes on the Hub later, **`--origin` is optional** — Pier auto-detects the active Tailscale Serve HTTPS origin:

```sh
pier pair-code
```

In the Web UI **Devices** dialog, the workspace address field also auto-prefills with your detected Tailscale HTTPS origin.

### Step 3: Open on Your Phone or Another Browser

```sh
# Print a 10-minute one-time login link pointing at your Tailscale HTTPS URL (zero port forwarding):
pier open --tailscale --print
```

Or open `https://mac-mini.tail12345.ts.net` directly on any device signed into your tailnet and log in with `pier password`.

---

## Why Personal Devices Stay Reachable Without a Public Server

Tailscale combines four primitives that match Pier's Hub + Node architecture out of the box:

1. **Stable Private Identity (WireGuard Overlay + MagicDNS)**: Every device receives a permanent private IP (`100.x.y.z`) and DNS name (`<host>.<tailnet>.ts.net`). Moving between home Wi-Fi, office networks, and cellular hotspots never changes the Hub URL, so Pier nodes reconnect automatically without re-pairing.
2. **Direct Peer-to-Peer Tunnels (NAT Traversal)**: Tailscale's control plane exchanges public keys and endpoint candidates only; devices punch through NAT via UDP hole punching and talk over end-to-end encrypted WireGuard directly without routing transcripts through a cloud VM.
3. **Encrypted Relay Fallback (DERP)**: When strict firewalls or symmetric NAT block direct UDP paths, traffic falls back transparently to Tailscale's global DERP relays while remaining WireGuard-encrypted end to end (relays never see plaintext).
4. **Automatic Private Trusted HTTPS (`tailscale serve` + Let's Encrypt)**: Tailscale automatically provisions trusted Let's Encrypt certificates for `*.ts.net` and reverse-proxies HTTPS, WebSocket upgrades (`/api/device-link`), and SSE streams (`/api/events`) directly to `127.0.0.1:4477` — reachable **only by devices in your tailnet**, with zero browser warnings and no `PIER_PUBLIC_CERT` or `--pin` needed.

---

## Managing Exposure

```sh
# Inspect Tailscale login, HTTPS certificate status, and active serve rules
pier expose status

# Inspect Pier daemon status (includes tailscaleOrigin when exposed)
pier status

# Disable only Pier's Tailscale Serve HTTPS port (leaves other rules untouched)
pier expose off
```

---

## Caveats & Troubleshooting

- **Keep the Hub machine awake**: Your chosen machine acts as the private Hub; if it sleeps or shuts down, aggregation pauses until it wakes (nodes resume automatically from their acknowledged event cursors without losing native sessions). On macOS, disable sleep on power adapter or use `caffeinate -s`.
- **Global HTTP proxies**: If a node machine sets `https_proxy`, exclude `.ts.net` via `NO_PROXY="localhost,127.0.0.1,.ts.net"` so private Tailnet traffic bypasses the proxy.
- **Managed corporate machines**: Where personal Tailscale is not permitted, use an internal HTTPS reverse proxy ([Multi-Device Guide](./multi-device.en.md)) or the [Embedded / Webhook Hub](../packages/hub/README.md).
