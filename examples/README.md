# Quick Start & Examples — Build Your Own Agent Command Platform

**English** · [简体中文](./README.zh-CN.md) · [Zero-Intrusion](../docs/zero-intrusion.en.md) · [Workspace](../docs/workspace.en.md) · [Matters](../docs/matters.en.md) · [Plugins](../docs/plugins.en.md)

**Start a real multi-device workspace on Mac or Linux (including remote SSH devboxes) in under a minute without cloning this repo.** AI Pier keeps its control plane outside your native configs so you can return to native CLIs anytime.

| Setup Path                            | Best For                                               | Entry Point                                           |
| ------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| **Paste to Your Agent (Recommended)** | Zero memorization; auto-handles local & SSH forwarding | Paste the prompt below into Claude Code / Codex / Agy |
| **One-Command Terminal Setup**        | Node 18+ compatible; auto-prepares Node 24 & plugins   | `npx -y @ai-pier/setup` (`--minimal` for 0 plugins)   |
| **Zero-Config Browser Showcase**      | Try Console & Mesh before configuring any local CLI    | Open `http://127.0.0.1:4477/examples/` after start    |

![High-concurrency workspace Console with cross-device @session context](../docs/images/showcase-console.en.png)

_Figure 1: Manage 1,000+ native sessions, hand off cross-device `@session` context, preview HTML dashboards, and approve native tool prompts in one workspace._

---

## 1. 1-Minute Setup

### Option 1: Paste to Your Agent (Recommended)

Send this prompt to **Claude Code, Codex, or Antigravity** and let it install and return your ready-to-open link:

```text
Run `npx -y @ai-pier/setup --json` on this machine to install and start AI Pier (automatically prepares Node 24, detects local Agent runtimes, installs recommended official plugins & Skill, and starts the background daemon).
Read the JSON output and reply with:
1. If `isSsh` is true, send me the exact `access.sshForwardCommand`, `access.ideAutoForwardHint`, and `access.loginUrl` (noting that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port 4477 so I can open the login URL directly);
2. If `isSsh` is false, send me `access.loginUrl` to open the workspace;
3. Any brief items from `warnings` if non-empty.
```

### Option 2: One-Command Terminal Setup

```sh
# Prepares Node 24, registers local runtimes, installs recommended plugins & Skill, and starts the daemon
npx -y @ai-pier/setup

# Core-only minimal setup (0 plugins)
npx -y @ai-pier/setup --minimal
```

- **Remote SSH Devbox**: Auto-detects SSH and prints a copy-ready `ssh -N -L ...` tunnel plus a 10-minute login link (Remote-SSH IDEs usually forward `4477` automatically).
- **Pair a Second Machine or Phone**: Run `pier expose tailscale` (zero-server HTTPS) or `pier pair-code --origin https://pier.example` on your Hub, then `npx -y @ai-pier/setup --hub <ORIGIN> --pair <CODE>` on the second box. See [Multi-Device Hub & Pairing](../docs/multi-device.en.md) and [Zero-Server Tailscale](../docs/zero-server-tailscale.en.md).

---

## 2. Browser Showcase (`/examples/`) & Runnable SDK Scripts

Open `http://127.0.0.1:4477/examples/` to explore **Console** and **Mesh** on an in-memory multi-device fixture with zero private API calls.

Run these TypeScript SDK scripts directly on Node.js `>= 24.12` (continuously verified by `pnpm typecheck`):

| Directory                                                   | Paradigm                        | Primitives Demonstrated                                                                            | Run Command                                                                                              |
| ----------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`cross-device-context/`](./cross-device-context/README.md) | Cross-Device Context Handoff    | `workspaceDevices`, `findWorkspaceSessions`, `send(..., { mentions })`, `subscribe`                | `node examples/cross-device-context/handoff-context.ts --from <src> --to <dst> --prompt "<instruction>"` |
| [`mesh-review/`](./mesh-review/README.md)                   | All-to-All Mesh Collaboration   | `findWorkspaceSessions`, `readWorkspaceConversation`, `callAgentTool('session_send')`, `operation` | `node examples/mesh-review/cross-review.ts --query "<topic>" --reviewer <sessionId>`                     |
| [`session-share/`](./session-share/README.md)               | Single-Session Password Sharing | `createSessionShare`, `shareStatus`, `loginShare`, scoped `read`, `revokeSessionShare`             | `node examples/session-share/share-session.ts --session <sessionId>`                                     |

---

## 3. Advanced Reference: Manual Global Install (`@ai-pier/cli`)

If you already have Node.js `>= 24.12` and prefer manual steps:

```sh
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier plugin add matters terminal preview   # Optional: recommended official plugins
pier skill install --target all            # Optional: sync bundled Agent Skill
pier connect --restart && pier doctor
pier open --print
```

- Reload safely after adding runtimes or plugins without unpairing: `pier connect --restart`.
- `agy-app` requires its local desktop Sidecar bridge to read and reply to live sessions.
- See [`packages/setup/README.md`](../packages/setup/README.md) for all flags (`--runtimes`, `--plugins`, `--registry`, `--dry-run --json`) and offline `install.sh`.

Next in docs: [Zero-Intrusion](../docs/zero-intrusion.en.md) · [Workspace & `@session`](../docs/workspace.en.md) · [Matters Playbook](../docs/matters.en.md) · [Multi-Device](../docs/multi-device.en.md)
