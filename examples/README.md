# 1-Minute Quick Start & Examples — Launch AI Pier

**English** · [简体中文](./README.zh-CN.md) · [Zero-Intrusion](../docs/zero-intrusion.en.md) · [Matters Playbook](../docs/matters.en.md) · [Plugins](../docs/plugins.en.md) · [Multi-Device](../docs/multi-device.en.md)

**Start a real multi-device Agent workbench on Mac, Linux (including remote SSH devboxes), or Windows in under a minute without cloning this repo.** Unify Codex, Claude Code, Agy, Gemini, and OpenCode into one workspace, dispatch parallel Matters, unlock 10 official plugins, and toggle an optional 2.5D simulation view with one sentence — zero edits to your native configs, switch back to native terminals anytime.

## At a Glance: Single-Session Terminal vs. AI Pier Workbench

| Dimension                  | Traditional CLI Tabs / IDE Sidebars                              | AI Pier Open Workbench (`v0.16.35+`)                                                                                                                                                                           |
| -------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Effortless Parallelism** | Juggling 7–8 terminal tabs, copying context & babysitting output | **Save real mental energy**: coordinators dispatch & review asynchronously; you only weigh in at key sign-offs & mobile approvals                                                                              |
| **Phone & Multi-Device**   | Disconnected away from desk; dropped SSH hides progress          | **Mobile + Multi-Machine Federation**: LAN HTTPS or zero-server Tailscale for instant phone approvals                                                                                                          |
| **Plugins & Custom UI**    | Hardcoded client features; extending requires a fork             | **10 Official Plugins Out of the Box** + two-step zero-backend WorkspaceView plugin creation                                                                                                                   |
| **Gamified View**          | Flat thread lists hide bottlenecks across 10+ concurrent tasks   | **Optional Pier World 2.5D Simulation**: off by default (0 overhead), toggle / reskin / close in one sentence                                                                                                  |
| **Zero-Intrusion & Cache** | Wrapper tools inject hidden prompts and bust KV-Cache            | **Strict 0 B injection** on standalone & `organize` threads; native config files, credentials & history untouched (optional standalone Skill sync can be skipped with `--no-skill`); `95.1%–96.7%` cache reads |
| **Open Substrate**         | Closed desktop shell that cannot be embedded                     | **HTTP / SSE / 16 Core MCP / SDK / React 19 & Vue 3 / `@ai-pier/hub`** composable at every layer                                                                                                               |

---

## 1. 1-Minute Setup

### Option 1: Paste to Your Agent (Recommended)

Send this prompt to **Claude Code, Codex, or Antigravity** and let it install everything and return your ready-to-open link:

```text
Run `npx -y @ai-pier/setup --json` on this machine to install and start AI Pier (automatically prepares an isolated Node 24 without touching my default Node, native config files, credentials, or session history—only optionally syncing standalone Skill files, skippable via `--no-skill`—detects local Agent runtimes, installs recommended official plugins, and starts the background daemon).
Read the JSON output and reply with:
1. If `isSsh` is true, send me the exact `access.sshForwardCommand`, `access.ideAutoForwardHint`, and `access.loginUrl` (noting that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port 4477 so I can open the login URL directly);
2. If `isSsh` is false, send me `access.loginUrl` to open the workspace;
3. Any brief items from `warnings` if non-empty.
```

### Option 2: One-Command Terminal Setup (Node 18+, zero sudo)

```sh
# Prepares isolated Node 24, registers local runtimes, installs recommended plugins & Skill, and starts the daemon
npx -y @ai-pier/setup

# Core-only minimal setup (0 plugins)
npx -y @ai-pier/setup --minimal
```

- **Windows (PowerShell 5.1+)**: Run `irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex`.
- **Remote SSH Devbox**: Auto-detects SSH and prints a copy-ready `ssh -N -L ...` tunnel plus a 10-minute login link (Remote-SSH IDEs usually forward `4477` automatically).
- **Pair a Second Machine or Phone**: Run `pier expose tailscale` (zero-server HTTPS) or `pier expose lan` (one-command LAN HTTPS pairing) on your Hub, then `npx -y @ai-pier/setup --hub <ORIGIN> --pair <CODE>` on the second box. See [Multi-Device Hub & Pairing](../docs/multi-device.en.md) and [Zero-Server Tailscale](../docs/zero-server-tailscale.en.md).

---

## 2. First 3 Minutes After Setup (Parallel + Plugins + Gamified — Copy 1 Sentence)

Talk directly to your coordinator — no CLI flags to memorize.

### ① Parallel · Save Mental Energy: Multi-Matter Dispatch & Mobile Sign-Off

The real payoff of parallelism is **saving mental energy** — no more tab-hopping, copy-pasting context, or babysitting running terminals. Hand the coordination to a Matter lead running async in parallel, and step in only for key decisions or quick mobile approvals. Start in any normal chat, and when the work grows, tell your coordinator:

> `Create a new Matter for this project, promote this session as coordinator with our context in shared memory, and dispatch independent tasks to parallel child sessions—review their results and report back to me.`

![AI Pier Matters workspace sidebar showcase screenshot with parallel child sessions and one-click review archive](../docs/images/matters-workspace-sidebar.en.png)

Step away from your desk and open the workspace from your phone browser to track live progress, approve tool calls, and resolve escalations without staying glued to a terminal.

> Further reading: [Matters, Shared Memory & Coordinator Playbook](../docs/matters.en.md) · [Multi-Device & Mobile Access](../docs/multi-device.en.md)

### ② Plugins · 10 Official Plugins + Build Your Own in 2 Steps

All 10 official plugins (`matters`, `terminal`, `preview`, `files`, `git`, `screen`, `cron`, `usage`, `notify`, `sync`) can be configured in plain language. Tell your coordinator:

> `Install the recommended official plugins and set up a lightweight daily morning check—report to the coordinator on anomalies and log silently when clean.`

![Unified session console showcase screenshot with cross-device tools sidepane](../docs/images/showcase-console.en.png)

Want a custom dashboard or HUD? **Two steps, zero backend code**: ask your Agent to build a frontend WorkspaceView plugin using `ctx.createSdkClient()` and `@ai-pier/react` / `@ai-pier/vue` HUD primitives, then run `pier plugin add <path>`.

- **Centralized Team Hub + Automated Weekly Productivity Reports**: Deploy [`@ai-pier/hub`](../packages/hub/README.md) centrally for your team or department with unified SSO and permission boundaries, then pair `matters` shared memory, `cron` schedules, and `usage` multi-channel analytics to automatically compile and archive weekly engineering progress and productivity reports. Copy this scoped prompt to your coordinator:
  > `Set up a Friday 17:30 cron job scoped strictly to my authorized workspace and active Matters: aggregate shared-memory milestones and weekly usage stats, generate a Markdown productivity report, and push a notification card.`

> Further reading: [PierPlugin v1 & 10 Official Plugins](../docs/plugins.en.md) · [Centralized Hub](../packages/hub/README.md) · [Workspace & `@session`](../docs/workspace.en.md)

### ③ Gamified · Pier World 2.5D Simulation Workbench (Optional Official Plugin, Off by Default)

Want an overhead view of 10+ concurrent tracks at a glance? The optional **Pier World (`@ai-pier/plugin-world`)** plugin stays off by default with zero background overhead and toggles with one sentence:

- Open: `Turn on Pier World for me`
- Switch skin: `Switch Pier World to the Ocean Ark skin` (supports Cyber Foundry, Sunny Cafe & Farm, Ocean Ark)
- Close: `Turn off Pier World` (cleanly returns to the native two-column workbench)

![Native two-column Matters workbench vs. Pier World 2.5D simulation view](../docs/images/plugins-matters-vs-world.en.png)

---

## 3. Zero-Intrusion Architecture & `v0.16.35+` Performance Baseline

AI Pier keeps scheduling state machines, shared memory, and event listeners inside the local Daemon and isolated SQLite control plane, leaving native directories and model contexts completely clean:

![Architecture diagram: Traditional intrusive wrapper vs. AI Pier zero-intrusion control plane](../docs/images/zero-intrusion-compare.en.png)

Real-device long-running multi-session benchmark (`v0.16.35+`):

| Metric                 | Before                             | `v0.16.35+` Measured          | Gain / Notes                                              |
| ---------------------- | ---------------------------------- | ----------------------------- | --------------------------------------------------------- |
| **Idle CPU**           | `121%`                             | **`0.47%`**                   | **`-257×`**, event-driven wakeups                         |
| **Idle Disk Read I/O** | `314 MB/s`                         | **`0.64 MB/s`**               | **`-493×`**, zero polling scans                           |
| **Memory VmRSS**       | `1,650+ MB`                        | **`378.6 MB`**                | **`-4.4×`**; zero-plugin `pier mcp` down to **`92.1 MB`** |
| **Typing Latency**     | `16,225` sync `localStorage` scans | **`0` scans / P95 `15.5 ms`** | Zero dropped keystrokes, zero jank                        |
| **Prompt Cache Reads** | Wrapper prompts bust KV-Cache      | **`95.1%–96.7%`**             | Strict 0 B injection on standalone & `organize`           |

> Full deep dive: [Zero-Intrusion Philosophy & Control-Plane Mechanics](../docs/zero-intrusion.en.md).

---

## 4. Reference: Browser Showcase (`/examples/`) & Runnable SDK Scripts

Open `http://127.0.0.1:4477/examples/` to explore **Console** and **Mesh** on an in-memory multi-device fixture with zero private API calls.

Run these TypeScript SDK scripts directly on Node.js `>= 24.12` (continuously verified by `pnpm typecheck`):

| Directory                                                   | Paradigm                        | Primitives Demonstrated                                                                            | Run Command                                                                                              |
| ----------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`cross-device-context/`](./cross-device-context/README.md) | Cross-Device Context Handoff    | `workspaceDevices`, `findWorkspaceSessions`, `send(..., { mentions })`, `subscribe`                | `node examples/cross-device-context/handoff-context.ts --from <src> --to <dst> --prompt "<instruction>"` |
| [`mesh-review/`](./mesh-review/README.md)                   | All-to-All Mesh Collaboration   | `findWorkspaceSessions`, `readWorkspaceConversation`, `callAgentTool('session_send')`, `operation` | `node examples/mesh-review/cross-review.ts --query "<topic>" --reviewer <sessionId>`                     |
| [`session-share/`](./session-share/README.md)               | Single-Session Password Sharing | `createSessionShare`, `shareStatus`, `loginShare`, scoped `read`, `revokeSessionShare`             | `node examples/session-share/share-session.ts --session <sessionId>`                                     |

### Advanced Reference: Manual Global Install (`@ai-pier/cli`)

If you already have Node.js `>= 24.12` and prefer manual steps:

```sh
npm install -g @ai-pier/cli
pier runtime add codex claude agy-app
pier plugin add matters terminal preview   # Optional: pick any official plugin aliases
pier skill install --target all            # Optional: sync bundled Agent Skill
pier connect --restart && pier doctor
pier open --print
```

- Reload safely after adding runtimes or plugins without unpairing: `pier connect --restart`.
- `agy-app` requires its local desktop Sidecar bridge to read and reply to live sessions.
- See [`packages/setup/README.md`](../packages/setup/README.md) for all flags (`--runtimes`, `--plugins`, `--registry`, `--dry-run --json`) and offline `install.sh`.

Next in docs: [Zero-Intrusion](../docs/zero-intrusion.en.md) · [Matters Playbook](../docs/matters.en.md) · [10 Official Plugins](../docs/plugins.en.md) · [CLI / MCP / HTTP Reference](../docs/api.en.md)
