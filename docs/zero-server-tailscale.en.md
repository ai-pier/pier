# Zero-Server Multi-Device Setup (Tailscale Serve)

**English** · [简体中文](./zero-server-tailscale.md) · [Multi-Device Guide](./multi-device.en.md) · [Workspace & `@session`](./workspace.en.md) · [Zero-Intrusion](./zero-intrusion.en.md)

**No cloud VM, no domain, no Nginx, and no self-signed CA installs** — **Tailscale Serve** turns one always-on personal machine (Mac Mini, laptop, NAS, or devbox) into a private trusted HTTPS Pier Hub reachable directly from your phone and other browsers with zero port forwarding.

| Dimension                   | Self-Hosted Cloud VM                                        | Tailscale Serve Zero-Server                                                     |
| --------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Server / Domain / Nginx** | Rent VM, manage DNS & WSS/SSE reverse proxy                 | **Zero servers, zero proxy config**, automatic `*.ts.net` private DNS           |
| **HTTPS & Mobile Trust**    | Renew TLS certs or manually install self-signed CA profiles | Automatic trusted Let's Encrypt certs with zero browser warnings                |
| **Traffic & Privacy**       | Exposed public ingress                                      | Peer-to-peer WireGuard tunnels (or E2E-encrypted DERP), private to your tailnet |

![All-to-all cross-device Mesh collaboration view](./images/showcase-mesh.en.png)

_Figure 1: Once your Mac, devbox, and phone join over private Tailscale HTTPS, all native sessions collaborate on one Mesh canvas._

---

## 1. Easiest Way: Paste to Your Hub Agent

Send this prompt to **Claude Code, Codex, or Antigravity** on your always-on Hub machine:

```text
Enable AI Pier's Tailscale zero-server Hub on this machine:
1. Verify Tailscale is installed and signed in (`tailscale status`); if Pier is not installed yet, run `npx -y @ai-pier/setup --json` first;
2. Run `pier expose tailscale` to expose private HTTPS and mint a pair code, then run `pier open --tailscale --print` for a mobile/browser login link;
3. Reply with the copy-ready one-liner for my second machine (`npx -y @ai-pier/setup --hub <origin> --pair <pairCode>`) and the one-time phone login URL.
```

---

## 2. 3-Step Manual Setup

**One-time prerequisite**: Sign in to the same [Tailscale](https://tailscale.com/download) account on your Hub, nodes, and phone, and enable **MagicDNS** + **Enable HTTPS** under Tailscale Admin Console → **DNS**.

1. **Expose your Hub in one command** (add `--https-port 8443` if `443` is busy):
   ```sh
   pier expose tailscale
   ```
   Starts the daemon if needed, proxies `https://<host>.<tailnet>.ts.net` → `127.0.0.1:4477` (WSS + SSE), and prints a 10-minute `pairCode` and `connectCommand`. Subsequent `pier pair-code` calls and the Web **Devices** dialog auto-detect your Tailscale origin.
2. **Enroll any other laptop or devbox in one line**:
   ```sh
   # Fresh machine (Node 18+ compatible, installs & pairs in one step)
   npx -y @ai-pier/setup --hub https://mac-mini.tail12345.ts.net --pair <CODE>
   # Existing Pier CLI installation
   pier connect --hub https://mac-mini.tail12345.ts.net --pair <CODE>
   ```
3. **Open on your phone or another browser**:
   ```sh
   pier open --tailscale --print   # 10-minute login link; or open https://<host>.ts.net with `pier password`
   ```

---

## 3. How It Stays Reachable, Operations & Troubleshooting

- **Network-Switch Resilient**: WireGuard Overlay + MagicDNS give each device a permanent private DNS name so nodes auto-resume by event cursor across Wi-Fi / hotspot switches; direct UDP hole punching falls back seamlessly to E2E-encrypted DERP; `*.ts.net` is private to your tailnet with no `PIER_PUBLIC_CERT` or `--pin` needed.
- **Management Commands**:
  ```sh
  pier expose status   # Check Tailscale login, HTTPS cert, and active serve rules
  pier status          # Inspect daemon, connected nodes, and detected tailscaleOrigin
  pier expose off      # Disable only Pier's Tailscale Serve mapping
  ```
- **Troubleshooting**:
  - **Hub sleep**: Aggregation pauses if the Hub sleeps and resumes automatically on wake; disable sleep on power adapter or use `caffeinate -s` on macOS.
  - **Global HTTP proxy**: Exclude `.ts.net` via `NO_PROXY="localhost,127.0.0.1,.ts.net"`.
  - **Corporate networks**: Where personal Tailscale isn't permitted, use an internal HTTPS reverse proxy ([Multi-Device Guide](./multi-device.en.md)) or the [Embedded / Webhook Hub](../packages/hub/README.md).
