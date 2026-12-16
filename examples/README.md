# Quick Start & Examples — Build Your Own Agent Command Platform

**English** · [简体中文](./README.zh-CN.md) · [Back to Home](../README.md)

AI Pier separates the **open capability substrate** from the **built-in showcase UI**. Start a real workspace on any Mac or Linux machine (including remote SSH devboxes) in under a minute without cloning this repository.

## 0. From Zero to Running (1-Minute Setup)

### Option 1: Paste to Your Agent (Recommended)

Paste this prompt directly into **Claude Code, Codex, or Antigravity** and let it install, configure, and verify everything for you:

```text
Run `npx -y @ai-pier/setup --json` on this machine to install and start AI Pier (automatically prepares Node 24, detects local Agent runtimes, installs recommended official plugins & Skill, and starts the background daemon).
Read the JSON output and reply with:
1. If `isSsh` is true, send me the exact `access.sshForwardCommand`, `access.ideAutoForwardHint`, and `access.loginUrl` (noting that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port 4477 so I can open the login URL directly);
2. If `isSsh` is false, send me `access.loginUrl` to open the workspace;
3. Any brief items from `warnings` if non-empty.
```

### Option 2: One-Command Terminal Setup

Works on **Node.js 18+** with zero manual `nvm` switching or multi-step setup:

```sh
# Prepares Node 24, registers local Agent runtimes, installs recommended plugins & Skill, and starts the daemon
npx -y @ai-pier/setup

# Core-only minimal setup (skips recommended official plugins)
npx -y @ai-pier/setup --minimal
```

> **Remote SSH devbox?** No need to memorize port-forwarding flags. `@ai-pier/setup` detects SSH automatically, runs headless, and prints your real copy-ready `ssh -N -L ...` command plus a 10-minute one-time login URL; in VS Code / Cursor / Antigravity Remote-SSH, port `4477` is usually forwarded automatically so you can open the link directly.
>
> **Pair a second machine or open on your phone?** Run `pier expose tailscale` (zero-server private HTTPS, zero port forwarding) or `pier pair-code --origin https://pier.example` on your Hub, then run `npx -y @ai-pier/setup --hub <ORIGIN> --pair <CODE>` on the second machine (works even with zero preinstalled Node 24 or Pier). See [Multi-Device Hub & Pairing](../docs/multi-device.en.md) and [Zero-Server Tailscale Setup](../docs/zero-server-tailscale.en.md).

## 1. Zero-Dependency Browser Showcase (`/examples/`)

After starting the local daemon, visit `http://127.0.0.1:4477/examples/` to interact with all three reference paradigms using an in-memory fixture (zero native setup, zero private API calls):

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

## 3. Advanced Reference: Manual Global Install (`@ai-pier/cli`)

If you already run Node.js `>= 24.12` and prefer manual step-by-step installation instead of `@ai-pier/setup`:

```sh
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier plugin add matters terminal preview   # Optional: recommended official plugins
pier skill install --target all            # Optional: sync bundled Agent Skill
pier connect --restart && pier doctor
pier open --print
```

- After adding new runtimes or plugins later, reload safely without unpairing via `pier connect --restart`.
- `agy-app` requires its local/desktop Sidecar bridge to read and reply to live sessions.
- See [`packages/setup/README.md`](../packages/setup/README.md) for all flags (`--runtimes`, `--plugins`, `--registry`, `--dry-run --json`) and offline tarball `install.sh`.
