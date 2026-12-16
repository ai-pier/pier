# @ai-pier/plugin-screen

Official `PierPlugin v1` cross-device remote desktop / VNC (RFB 3.3 / 3.7 / 3.8) screen observer and interactive controller for AI Pier.

## Features

- **Zero-Inbound-Port Outbound WSS Tunnel**: Reuses `PierPlugin.node()`, `host.callDevicePlugin()`, `host.openDeviceStream()`, and `host.registerWebSocket()` with 512 KiB bidirectional backpressure and deterministic TCP cleanup.
- **Strict Security Boundaries**:
  - Loopback-only enforcement (`127.0.0.1` / `::1`) and port allowlist (`5900–5999` by default) on both Hub and DeviceNode.
  - 30s single-use WebSocket stream tickets, same-origin enforcement, and unconditional `403` rejection for external Share Tokens.
  - Server-enforced View-Only mode that strips RFB `KeyEvent` (4), `PointerEvent` (5), and `ClientCutText` (6) packets before forwarding.
- **Zero-Dependency RFB 3.3 / 3.7 / 3.8 Canvas Client**:
  - Supports `None` (1) and `VNC Auth` (2, DES challenge-response with in-memory password prompt), `Raw` (0), `CopyRect` (1), and `DesktopSize` (-223).
  - Mounted in `workbench.sidePane` (`keepMounted: true`) with Fit / 1:1 scaling, View-Only / Interactive toggle, one-click **Capture to Chat** PNG draft feedback (`ctx.appendComposerContext`), and bilingual light/dark styling using `--pier-*` tokens.
- **Lightweight CLI & Skill**: `pier screen status [sessionId]` and standalone `pier-screen` skill.
