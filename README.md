<div align="center">

# AI Pier

**Multi-Device Native Agent Workbench: Parallel Matters · Full-Stack Plugins · Optional 2.5D Simulation**

_Unify your native Codex, Claude Code, Agy, Gemini, and OpenCode sessions across Mac, Linux devboxes, and mobile into one workbench: dispatch parallel Matters with isolated shared memory, install 10 official plugins or build your own view in two steps, and toggle an optional 2.5D simulation view in one sentence. Zero edits to native configs—switch back anytime, or embed HTTP/SSE, 16 core MCP tools, SDK, and React 19 / Vue 3 primitives directly._

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://ai-pier.github.io/pier/?lang=en"><strong>Docs Portal</strong></a> &nbsp;·&nbsp;
  <a href="https://ai-pier.github.io/pier/demo/?lang=en"><strong>60s Interactive Demo</strong></a> &nbsp;·&nbsp;
  <a href="./CHANGELOG.md"><strong>Changelog</strong></a> &nbsp;·&nbsp;
  <a href="#1-minute-quick-start">1-Min Quick Start</a> &nbsp;·&nbsp;
  <a href="#three-pillars-parallel-plugins-and-gamified">Three Pillars</a> &nbsp;·&nbsp;
  <a href="#zero-intrusion-and-performance-baseline">Performance</a> &nbsp;·&nbsp;
  <a href="#open-substrate-and-packages">Open Substrate</a>
</p>

<p>
  <img src="https://img.shields.io/badge/License-MIT-111827?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.12-111827?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/Protocol-HTTP%20%7C%20SSE%20%7C%20MCP%20%7C%20WSS-111827?style=flat-square" alt="Open Protocols" />
  <img src="https://img.shields.io/badge/UI%20Packages-React%2019%20%7C%20Vue%203-111827?style=flat-square" alt="React 19 and Vue 3" />
  <img src="https://img.shields.io/badge/Scope-%40ai--pier-111827?style=flat-square" alt="@ai-pier scope" />
</p>

<img src="./docs/images/plugins-matters-vs-world.en.png" alt="AI Pier — Native Two-Column Matters Workbench vs. Pier World 2.5D Simulation View" width="100%" />

</div>

---

## Three Pillars: Parallel, Plugins, and Gamified

| Pillar                                                | How It Works                                                                                                                                                                                                                                                                                                                          | Direct Payoff                                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **① Parallel · Save Mental Energy + Mobile Sign-Off** | Start from any regular chat and promote it in place into a **Matter**: pull-first shared memory, coordinator async dispatch into parallel `git worktree` children, coalesced review callbacks, and mobile browser approvals away from your desk                                                                                       | **Save real mental energy**: stop tab-hopping, copy-pasting context, or babysitting terminals—step in only for key sign-offs & phone approvals |
| **② Plugins · 10 Official + 2-Step Custom UI**        | Install 10 official plugins (`matters`, `terminal`, `preview`, `files`, `git`, `screen`, `cron`, `usage`, `notify`, `sync`) in one line and configure them in plain language; build zero-backend custom WorkspaceView plugins in **two steps** with `ctx.createSdkClient()` and HUD primitives                                        | Terminal, files, Git diff, scheduled checks, and remote screen side-by-side in one pane—extend without forking                                 |
| **③ Gamified · Optional Pier World 2.5D**             | Optional official plugin `@ai-pier/plugin-world`, off by default with zero background overhead; consumes Core's generic read-only capability projections for themed landmarks with graceful zero-plugin fallback—tell your coordinator **"Turn on Pier World"**, **"Switch to Ocean Ark skin"**, or **"Turn off Pier World"** anytime | Spot running tracks, pending approvals, and finished deliveries across 10+ concurrent tasks at a glance, or flip back cleanly to native lists  |

### Workbench Showcase: Parallel Matters Sidebar & Cross-Device `@session` Handoff

<img src="./docs/images/matters-workspace-sidebar.en.png" alt="AI Pier native two-column Matters workspace showcase screenshot with parallel child sessions and one-click review archive" width="100%" />

- **Type `@` in any thread for cross-device context handoff**: mention a Linux devbox Claude Code / Agy session directly from Codex on your Mac—lightweight reference when local/MCP, automatic concise digest across non-MCP boundaries, click the chip to slide open the live source thread.
- **Full-text message search & unified cross-device read sync**: search user prompts and assistant replies across sessions from the sidebar, `Cmd+K`, `pier find --scope`, or MCP `sessions_find` (local SQLite FTS5 trigram / Postgres Hub), click any highlighted snippet to jump straight to that historical message, and keep unread badges synchronized across sidebar, console, and plugin views.
- **Unified usage, quota & weekly cache observability + single-session sharing**: track per-device remaining quotas, token spend, weekly cache hit rates, and cross-channel model efficiency in `@ai-pier/plugin-usage`; share one session with a password and TTL (`read-only` or `reply`), or fork with full context to another provider/model the moment you hit rate limits.

---

## 1-Minute Quick Start

No repository clone required. Works on **Node.js 18+** (auto-prepares an isolated Node 24 without touching your system Node, native config files, credentials, or session history; optional standalone Skill sync can be skipped with `--no-skill`), adapting automatically to Mac, Linux, Windows, and remote SSH devboxes.

### Option A: Paste to Your Agent (Recommended)

Send this prompt to **Claude Code, Codex, or Antigravity**:

```text
Run `npx -y @ai-pier/setup --json` on this machine to install and start AI Pier (automatically prepares an isolated Node 24, detects local Agent runtimes, installs recommended official plugins & Skill, and starts the background daemon).
Read the JSON output and reply with:
1. If `isSsh` is true, send me the exact `access.sshForwardCommand`, `access.ideAutoForwardHint`, and `access.loginUrl` (noting that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port 4477 so I can open the login URL directly);
2. If `isSsh` is false, send me `access.loginUrl` to open the workspace;
3. Any brief items from `warnings` if non-empty.
```

### Option B: One-Command Terminal Setup

```sh
# macOS / Linux / SSH devbox (add --minimal for 0 plugins)
npx -y @ai-pier/setup

# Windows PowerShell 5.1+
irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex
```

### Multi-Device & Mobile Access in One Line

```sh
# Option 1: LAN / Self-Hosted one-command HTTPS pairing (prints a fingerprint-verified join command)
pier expose lan

# Option 2: Zero-server Tailscale Serve (open directly on phone or laptop with zero port forwarding)
pier expose tailscale && pier open --tailscale --print

# Enroll any second machine in 1 line (no preinstalled Node 24 or Pier required)
npx -y @ai-pier/setup --hub <HUB_ORIGIN> --pair <CODE>
```

> Open `http://127.0.0.1:4477/examples/` for the zero-dependency interactive showcase, or read [1-Minute Quick Start & SDK Examples](./examples/README.md) · [Multi-Device Pairing](./docs/multi-device.en.md) · [Zero-Server Tailscale](./docs/zero-server-tailscale.en.md).

---

## Zero-Intrusion and Performance Baseline

AI Pier keeps the control plane (state machine, event watchers, shared memory) in the local Daemon and isolated SQLite databases, leaving your native directories and model contexts untouched:

<img src="./docs/images/zero-intrusion-compare.en.png" alt="Architecture diagram: Traditional intrusive wrapper vs. AI Pier zero-intrusion control plane" width="100%" />

Real-device long-running multi-session benchmark (`v0.16.35+`):

| Metric                 | Before                             | `v0.16.35+` Measured          | Gain / Notes                                              |
| ---------------------- | ---------------------------------- | ----------------------------- | --------------------------------------------------------- |
| **Idle CPU**           | `121%`                             | **`0.47%`**                   | **`-257×`**, event-driven wakeups                         |
| **Idle Disk Read I/O** | `314 MB/s`                         | **`0.64 MB/s`**               | **`-493×`**, zero polling scans                           |
| **Memory VmRSS**       | `1,650+ MB`                        | **`378.6 MB`**                | **`-4.4×`**; zero-plugin `pier mcp` down to **`92.1 MB`** |
| **Typing Latency**     | `16,225` sync `localStorage` scans | **`0` scans / P95 `15.5 ms`** | Zero dropped keystrokes, zero jank                        |
| **Prompt Cache Reads** | Wrapper prompts bust KV-Cache      | **`95.1%–96.7%`**             | Strict 0 B injection on standalone & `organize`           |

---

## Open Substrate and Packages

Building your own Agent platform? Every layer of AI Pier is independently composable and embeddable:

```mermaid
flowchart LR
  Devices["Origin Devices (Codex / Claude / Agy / Gemini / OpenCode / Custom RuntimeExtension)"]
  Hub["AI Pier Hub / Daemon (Fastify + SQLite / PostgreSQL + Pinned WSS)"]
  Primitives["Open Primitives (HTTP/SSE · 16 Core MCP · @ai-pier/sdk · CLI)"]
  Consumers["Built-in Workbench · React 19 / Vue 3 Embeds · PierPlugin v1 · Custom Orchestrators"]

  Devices <-->|"Pinned WSS / JSON-RPC"| Hub
  Hub --> Primitives --> Consumers
```

- **Cross-Session MCP**: register `{"command": "pier", "args": ["mcp", "--access", "read-write"]}` for 16 core multi-device tools (automatically extended by plugins like `matters`), plus `pier skill install` for shell-first agents.
- **Drop-In React 19 / Vue 3 UI**: import `<PierSessionPicker />`, `<PierSessionEmbed />`, `<PierQuestionCard />`, and 5 Wave 3 primitives (`PierAttentionList`, `PierDevicesPanel`, `PierNewSessionDialog`, `PierShareDialog`, `PierForkDialog`), paired with `@ai-pier/sdk/vite` (`pierHtmlRuntime()`).
- **Centralized Team Hub + Automated Weekly Reports**: embed [`@ai-pier/hub`](./packages/hub/README.md) (`createPierHub`) in Node 24 or deploy the zero-code Webhook Hub (`Dockerfile.hub`) for unified SSO, tenant permission boundaries, immutable `fork-readonly` permission locks, hidden/ephemeral sessions, PostgreSQL + `PG LISTEN/NOTIFY` multi-replica sync, and subpath reverse proxies; combine `matters` shared memory, `cron` schedules, and `usage` multi-channel analytics to automatically compile and archive team productivity and engineering progress reports.

### Core Packages & 10 Official Plugins

| Category                | Packages / Aliases                                                                   | Role                                                                                                        | Docs                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Daemon & Hub**        | `@ai-pier/cli` · `@ai-pier/hub` · `@ai-pier/setup`                                   | Standalone daemon/CLI/MCP/Web, embeddable multi-user Hub, zero-dep 1-line installer                         | [Hub Guide](./packages/hub/README.md) · [Setup](./packages/setup/README.md) |
| **Contracts, SDK & UI** | `@ai-pier/core` · `@ai-pier/sdk` · `@ai-pier/react` · `@ai-pier/vue`                 | Domain contracts, typed client + lifecycle, React 19 / Vue 3 embeddable components & HUD primitives         | [Architecture](./docs/architecture.md) · [SDK](./packages/sdk/README.md)    |
| **Runtime Adapters**    | `@ai-pier/runtime-codex` / `claude` / `agy` / `agy-app` / `acp`                      | Codex, Claude Code, Agy CLI/App, Gemini CLI, OpenCode & custom `RuntimeExtension v1`                        | [Runtime Extensions](./docs/runtime-extensions.en.md)                       |
| **10 Official Plugins** | `matters` `terminal` `preview` `files` `git` `screen` `cron` `usage` `notify` `sync` | Install all in one line: `pier plugin add matters terminal preview files git screen cron usage notify sync` | [Plugins Guide](./docs/plugins.en.md)                                       |

---

## Documentation Index

Browse the full index in [docs/README.md](./docs/README.md), or jump straight to the **[Online Docs Portal](https://ai-pier.github.io/pier/?lang=en)** and **[60s Interactive Demo](https://ai-pier.github.io/pier/demo/?lang=en)**:

| Topic                                                   | English                                                                                                  | 简体中文                                                                                      |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **1-Minute Quick Start & Runnable SDK Examples**        | [examples/README.md](./examples/README.md)                                                               | [examples/README.zh-CN.md](./examples/README.zh-CN.md)                                        |
| **Zero-Intrusion Philosophy & Control-Plane Mechanics** | [docs/zero-intrusion.en.md](./docs/zero-intrusion.en.md)                                                 | [docs/zero-intrusion.md](./docs/zero-intrusion.md)                                            |
| **Matters, Shared Memory & Coordinator Playbook**       | [docs/matters.en.md](./docs/matters.en.md)                                                               | [docs/matters.md](./docs/matters.md)                                                          |
| **PierPlugin v1 & 10 Official Plugins**                 | [docs/plugins.en.md](./docs/plugins.en.md)                                                               | [docs/plugins.md](./docs/plugins.md)                                                          |
| **Workspace, `@session` & Single-Session Sharing**      | [docs/workspace.en.md](./docs/workspace.en.md)                                                           | [docs/workspace.md](./docs/workspace.md)                                                      |
| **Multi-Device Pairing & Zero-Server Tailscale**        | [docs/multi-device.en.md](./docs/multi-device.en.md) · [Tailscale](./docs/zero-server-tailscale.en.md)   | [docs/multi-device.md](./docs/multi-device.md) · [Tailscale](./docs/zero-server-tailscale.md) |
| **CLI, MCP & HTTP/SSE API Reference**                   | [docs/api.en.md](./docs/api.en.md)                                                                       | [docs/api.md](./docs/api.md)                                                                  |
| **Architecture, SDK & React/Vue Embedding**             | [docs/architecture.md](./docs/architecture.md)                                                           | [docs/integration.md](./docs/integration.md)                                                  |
| **Runtime, Provider & CLI Extensions**                  | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md) · [Extensions](./docs/extensions.en.md) | [docs/runtime-extensions.md](./docs/runtime-extensions.md) · [扩展](./docs/extensions.md)     |
| **Development, Testing & OIDC Releases**                | [docs/development.en.md](./docs/development.en.md)                                                       | [docs/development.md](./docs/development.md)                                                  |

## License

Released under the [MIT License](./LICENSE).
