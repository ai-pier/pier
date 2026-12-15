# Examples — Build Your Own Agent Command Platform

**English** · [简体中文](./README.zh-CN.md) · [Back to Home](../README.md)

AI Pier separates the **open capability substrate** from the **built-in showcase UI**. These examples show both ways to explore and build on the platform:

## 0. From Zero to Running (1-Minute Out-of-the-Box Walkthrough)

Start a real workspace on any Linux devbox or macOS machine without cloning this repository:

```sh
# Single machine (Node.js >= 24.12 — on Node 20/22 run `nvm install 24 && nvm use 24`, or use packages/setup/install.sh)
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier connect && pier doctor && pier open --print
# Adding runtimes after Pier is already running? Reload via `pier connect --restart`

# Pair a second machine: issue a short pair code on the Hub, then paste on the remote node
pier pair-code --origin https://pier.example
# On the remote node:
# pier connect --hub https://pier.example --pair <CODE> [--pin <CERT_PIN>]
```

> **Remote SSH devbox?** Forward port `4477` first (`ssh -N -L 4477:127.0.0.1:4477 <user>@<host>` or IDE Remote-SSH port forwarding) before opening the `127.0.0.1` link printed by `pier open --print`. (`agy-app` also needs its local/desktop Sidecar bridge running to access live sessions.)
>
> **No cloud server or reverse proxy?** Run `pier expose tailscale` on your Hub machine to expose a private trusted HTTPS origin automatically (no `--origin` or `--pin` needed, and `pier open --tailscale --print` needs no port forwarding) — see [Zero-Server Multi-Device Setup (Tailscale Serve)](../docs/zero-server-tailscale.en.md).

## 1. Zero-Dependency Browser Showcase (`/examples/`)

Start the local daemon (`pier connect` or `pier start`) and visit `http://127.0.0.1:4477/examples/` to interact with all three reference paradigms using an in-memory fixture (zero native setup, zero private API calls):

- **Cross-Device `@session` Context Handoff & Console** — Type `@` in a Mac Codex session to pass live context from a Linux devbox Agy App / Claude session, click chips to preview inline, plus attention triage, interactive Cards, QuickJS HTML dashboard, and SSE resync.
- **All-to-All Mesh Collaboration** — Interactive SVG topology graph, live `session_read` peer inspector, and one-click cross-device review simulation.
- **1,000+ Session Console** — Attention triage, rich tool steps, interactive Cards, QuickJS-sandboxed HTML dashboard, and SSE disconnect/resync verification.

## 2. Runnable TypeScript SDK Examples

All scripts below run directly against your local Pier daemon or paired hub using Node.js `>= 24.12` (native TypeScript execution):

| Directory                                                   | Paradigm                        | Primitives Demonstrated                                                                            | Run Command                                                                                              |
| ----------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`cross-device-context/`](./cross-device-context/README.md) | Cross-Device Context Handoff    | `workspaceDevices`, `findWorkspaceSessions`, `send(..., { mentions })`, `subscribe`                | `node examples/cross-device-context/handoff-context.ts --from <src> --to <dst> --prompt "<instruction>"` |
| [`mesh-review/`](./mesh-review/README.md)                   | All-to-All Mesh Collaboration   | `findWorkspaceSessions`, `readWorkspaceConversation`, `callAgentTool('session_send')`, `operation` | `node examples/mesh-review/cross-review.ts --query "<topic>" --reviewer <sessionId>`                     |
| [`session-share/`](./session-share/README.md)               | Single-Session Password Sharing | `createSessionShare`, `shareStatus`, `loginShare`, scoped `read`, `revokeSessionShare`             | `node examples/session-share/share-session.ts --session <sessionId>`                                     |

> Every script in `examples/` is typechecked as part of `pnpm typecheck` so example code never drifts from `@ai-pier/sdk`.
