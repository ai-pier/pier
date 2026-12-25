<div align="center">

# AI Pier

**One Multi-Device Workbench for Your Native Agents, Organized Around Persistent Matters**

_AI Pier brings your native Codex, Claude Code, Agy, Gemini, and OpenCode sessions across machines into one multi-device workbench organized around persistent **Matters**. Even if you start with everyday single chats on day one, you get immediate wins: ① one unified entry across all your Agent tools with fewer window hops; ② faster, lighter loading and switching on long threads; ③ seamless mobile browser continuity whenever you step away from your desk. Your native configs and session files stay untouched so you can switch back anytime — and when building your own platform, reuse HTTP/SSE, SDK, MCP, and React/Vue primitives directly._

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://ai-pier.github.io/pier/?lang=en"><strong>Docs Portal</strong></a> &nbsp;·&nbsp;
  <a href="https://ai-pier.github.io/pier/demo/?lang=en"><strong>60s Interactive Demo</strong></a> &nbsp;·&nbsp;
  <a href="./docs/matters.en.md"><strong>Matters &amp; Coordinator Playbook</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#why-ai-pier">Why AI Pier</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="./examples/README.md">Examples</a>
</p>

<p>
  <img src="https://img.shields.io/badge/License-MIT-111827?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.12-111827?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/Protocol-HTTP%20%7C%20SSE%20%7C%20MCP%20%7C%20WSS-111827?style=flat-square" alt="Open Protocols" />
  <img src="https://img.shields.io/badge/UI%20Packages-React%2019%20%7C%20Vue%203-111827?style=flat-square" alt="React 19 and Vue 3" />
  <img src="https://img.shields.io/badge/Scope-%40ai--pier-111827?style=flat-square" alt="@ai-pier scope" />
</p>

<br />

<img src="./docs/images/showcase-context-handoff.en.png" alt="AI Pier — Multi-Device Agent Command & Cross-Device @session Handoff" width="100%" />

</div>

---

## Why AI Pier

**AI Pier** unifies your native Agent sessions across laptops, remote devboxes, and phones without locking you into a single vendor or workflow:

| Pillar                                              | How AI Pier Works                                                                                                                                                                                                                                                                  | Direct Benefit                                                                                            |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **1. Day-1 Single-Chat Value & Zero Intrusion**     | Unifies Codex, Claude Code, Agy, Gemini, and OpenCode in one fast web workspace; standalone and `organize` sessions get **0 hidden prompt injection**, and native `~/.codex` / `~/.claude` files stay untouched                                                                    | Fewer window hops, snappier long threads, mobile continuity from day one — switch back to native anytime  |
| **2. Persistent Matters (Just 2 Concepts)**         | A **Matter** is a long-lived workspace for an entire product or ongoing theme, built on just two concepts: **long-lived shared memory** (strictly isolated per topic) and **interconnected collaborating sessions** (multiple coordinators can run side-by-side by phase or track) | Start from a regular chat, promote it in place when it grows, and run coding, research, and docs together |
| **3. Quota Protection & Seamless Continuity**       | Unifies shared quota views across runtimes, keeps routine child tasks from burning heavy reasoning tiers, and lets you switch to another provider/model with context intact — or hand an active Matter to a fresh coordinator in one click when hitting quota or rate limits       | Keep moving through quota limits and rate throttling without re-explaining your work                      |
| **4. Plain-Language Setup & Fast Mobile Workbench** | Configure schedules, notifications, sync, and rules in plain language through your coordinator (secrets stay isolated in local `0600` forms); fast mobile web workbench with local file and `.pdf` preview                                                                         | Skip dense settings forms; review, approve, and reply smoothly from your phone browser                    |

### Design Philosophy: Zero Prompt Injection & Control-Plane Collaboration

AI Pier separates the **Control Plane** from the **Context Plane**:

- **Zero hidden prompt injection by default**: standalone sessions and default Matter `organize` bindings add **0 bytes** to your prompt context, preserving native model reasoning and **95.1%–96.7%** KV-Cache hit rates.
- **Event-driven callbacks**: delegation states persist in isolated `matters.sqlite`; the daemon listens directly to native runtime transitions (`idle`, `waiting-approval`, `failed`) and `stallTimeoutMs` watchdogs, merging sibling receipts within `callbackBatchWindowMs` into one `<pier-matter-events>` wakeup — zero callback prompt coaching, zero polling.
- **Pull-first shared memory & explicit `@mention`**: opt-in `collaborate` threads receive a one-time compact `<pier-matter>` role & `memory_keys` pointer, pulling full memory or peer context on demand via `matter_context` / `session_read`, while `@mention` stays explicitly scoped (`auto` / `reference` / `summary`).

Read the full deep dive in **[Zero-Intrusion Philosophy & Control-Plane Mechanics](./docs/zero-intrusion.en.md)**.

### How a Matter Works (Only 2 Things to Know)

Think of a **Matter** as a dedicated long-lived workspace for **an entire product or ongoing theme** (rather than a disposable one-off ticket). Inside any Matter, there are only two moving parts:

1. **Long-Lived Shared Memory**: strictly isolated between different products or themes, accumulating decisions, facts, and conventions across days and sessions and loaded on demand when needed.
2. **Interconnected Collaborating Sessions**: each Matter has its own coordinator(s), and **a single Matter can attach multiple coordinators side-by-side by phase or track**. You can click into any working session anytime to chat details directly, and whenever a regular thread grows into something larger, promote it in place into a new Matter or coordinator with one sentence.

---

## Two Ways to Adopt: Out of the Box vs. Build Your Own

Don't want to customize? Run or drop in the ready-made experience in minutes. Building your own Agent platform? Take only the primitives and extension hooks you need.

| Adoption Path                                           | Best For                                                                                                         | What You Use                                                                                                                                                                                        |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Out of the Box — Ready-to-Use Workspace**          | Teams & individuals who want immediate multi-device PC + mobile control with zero frontend work                  | Paste the quick-start prompt to your Agent or run 1 line `npx -y @ai-pier/setup` (and `npx -y @ai-pier/setup --hub ... --pair <CODE>` to enroll more machines)                                      |
| **2. Out of the Box — Drop-In UI / Zero-Code Hub**      | Existing React/Vue apps or Go/Python/Java/Serverless platforms adding live session panels fast                   | Drop in `<PierSessionPicker />` + `<PierSessionEmbed />` (`@ai-pier/react` / `@ai-pier/vue`) and optionally deploy `Dockerfile.hub` (HMAC-SHA256 webhook auth/ACL/events)                           |
| **3. Composable — Custom UI & Orchestrators**           | Platform teams designing bespoke Agent command surfaces, workflows, or headless automations                      | Throw away the built-in Web UI; build directly on HTTP/SSE, `@ai-pier/sdk` (+ `/lifecycle`), 16 core stdio MCP tools, `@ai-pier/core/timeline`, or low-level `<MessageFlow />` / `<MessageBlock />` |
| **4. Composable — Embedded Hub & Pluggable Extensions** | Enterprises integrating SSO, private runtimes, internal proxy gateways, or custom CLI workflows (zero core fork) | Embed `@ai-pier/hub` (`createPierHub`) + `createPierNode`, and mount [`RuntimeExtension`](./docs/runtime-extensions.en.md), [`ProviderExtension`, or `CliExtension`](./docs/extensions.en.md)       |

---

## Core Scenarios & Showcase

Start the server and open `/examples/` to experience these real workflows immediately with zero native setup and zero private API calls — every view also runs live on your real paired devices.

### 1. Cross-Device Context Handoff (`@session` across Mac & Linux Devbox)

The classic everyday multi-device workflow: investigate a bug or inspect logs in **Agy App / Claude Code on your Linux devbox**, then switch to **Codex on your Mac** (or vice versa) and pass context directly with **`@`** — zero manual copy-paste.

- **Type `@` in any thread (or run `pier send --mention`)** to reference any session on any paired machine and runtime.
- **Smart token efficiency**: sends a lightweight reference on the same device or MCP-enabled sessions, and automatically attaches a concise conclusion digest when handing off across devices to a non-MCP session.
- **One-click live preview**: sent mentions render as clean clickable `@SessionTitle` chips — click any chip to slide open the originating machine's live session without leaving your current thread.

> Powered by: `SessionMention`, `pier send --mention`, `GET /api/sessions/search`, `session_read`, `POST /api/sessions/:id/messages`

<img src="./docs/images/showcase-context-handoff.en.png" alt="Cross-Device @session Context Handoff — Mac Codex mentioning Linux Devbox Agy App" width="100%" />

### 2. All-to-All Mesh Collaboration (`Mesh`)

Break session silos across machines and runtimes. Any session — whether Codex on a Linux build box, Claude Code on a workstation, or Agy App on macOS — can discover peers, pull compact context (`session_read`), send follow-up prompts with local screenshots (`session_send` + `imagePaths`), and run cross-model reviews.

> Powered by: `sessions_find`, `session_read`, `session_send` (text + cross-device images), `operation_get`

<img src="./docs/images/showcase-mesh.en.png" alt="All-to-All Mesh Collaboration Canvas" width="100%" />

### 3. 1,000+ Session Console & Native Rendering (`Console`)

**On a phone**, start from the session list. Long-press a row for actions, use the bottom tabs for Search and More, or tap the floating New chat button. Back closes overlays before returning to the list. The 52 px detail header groups navigation, session identity and actions. Tools open in a three-column bottom sheet. Scroll back in longer conversations for the floating outline.

**On desktop**, the header adapts to the conversation pane as you resize a split. Jump between prompts from the outline button or use **⋯** to rename or share. See the [workspace guide](./docs/workspace.en.md).

- **Focused Attention Triage**: Unified chronological session list with collaboration tags, custom filter menus (by Time, Project, or Device), and a noise-free `Needs Attention` queue (active approvals/inputs + recent failures within 72h, with cross-device persistent dismissal anchored to each failure event).
- **First-Class `@session` Mentions**: Type `@` or click the `@` toolbar button in any thread or New Session dialog to reference sibling sessions across devices; rendered as clean clickable chips that open a live slide-over preview drawer. Under the hood, Pier sends lightweight pure references on the same device or MCP-enabled sessions and automatically attaches a concise conclusion digest for cross-device non-MCP sessions.
- **Rich Native Rendering**: Expandable work steps, on-demand tool bodies, streaming diffs, zoomable images, interactive Cards, and QuickJS-sandboxed HTML previews — all exported in `@ai-pier/react` and `@ai-pier/vue`.
- **Single-Session Password Sharing**: Share one specific session with a password, selectable permission (`read-only` or `reply`), TTL, password rotation, and instant revocation — enforced by a server-side default-deny whitelist.

> Powered by: `GET /api/sessions` (ETag 304), `GET /api/events` (SSE), `SessionMention`, `POST /api/sessions/:id/shares`, `MessageFlow`

<img src="./docs/images/showcase-console.en.png" alt="1,000+ Session Console and Native Rendering" width="100%" />

---

## Architecture

```mermaid
flowchart LR
  subgraph Devices["Origin Devices (macOS / Linux / Windows)"]
    R1["Codex CLI"]
    R2["Claude Code"]
    R3["Custom RuntimeExtension v1"]
    N["Node Daemon (Origin Owner)"]
    R1 & R2 & R3 --> N
  end

  subgraph Hub["Pier Hub / Local Daemon (Fastify + SQLite)"]
    FED["Federated Routing & Pinned WSS"]
    AUTH["Auth & Single-Session Share Isolation"]
    EVT["Durable Event Stream (SSE) & Idempotent Send Journal"]
    N <-->|"Pinned WSS / JSON-RPC"| FED
    FED --- EVT
    FED --- AUTH
  end

  subgraph Primitives["Open Platform Primitives"]
    HTTP["HTTP / SSE API"]
    MCP["Stdio MCP Server (16 Core Tools)"]
    SDK["@ai-pier/sdk + Lifecycle"]
    CLI["pier CLI"]
  end

  Hub --> HTTP & MCP & SDK & CLI

  subgraph Consumers["Adopt, Remix, or Build Your Own"]
    WEB["Built-in Showcase Web App (Console · Cross-Device @Context · Mesh)"]
    CUSTOM["Your Own Agent Command Platform (React · Vue · Mobile · Orchestrator)"]
    GUEST["Isolated Shared-Session Viewers"]
  end

  SDK & HTTP --> WEB & CUSTOM & GUEST
  MCP -->|"Cross-session discovery, images & spawn"| Devices
```

---

## Key Capabilities

| Area                                         | Highlights                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Multi-Device Federation & Onboarding**     | Pair laptops, workstations, and headless Linux devboxes over certificate-pinned WSS — via LAN/self-hosted one-command HTTPS pairing (`pier expose lan`, issuing a fingerprint-verified one-line join command), zero-config Tailscale Serve (`pier expose tailscale`), short pair codes (`pier connect --hub ... --pair <CODE>` / `status` / `disconnect --stop`), direct SSO enrollment (`pier join --hub`), device metadata + offline pruning (`DELETE /api/devices/offline`), or an in-process desktop/IDE collector (`createPierNode`).                                                                          |
| **Standalone, Embedded & Webhook Hub**       | Run `@ai-pier/cli` standalone, deploy a zero-code Webhook Managed Hub (`Dockerfile.hub` with HMAC-SHA256 delegated auth/ACL/events + Chrome PNA preflight) for Serverless/Go/Python/Java BFFs, or embed `@ai-pier/hub` (`createPierHub`) in-process with `HubAuthPolicy`, batch status lookup (`POST /api/sessions/status`), passwordless grants (`pier grant`), and `onEvent` hooks.                                                                                                                                                                                                                               |
| **Agent-to-Agent MCP Collaboration & Skill** | Standard stdio MCP server (`pier mcp --access read \| read-write`) exposing 16 core tools (`workspace_devices`, `sessions_find`, `session_read`, event-driven `session_wait`, `session_send` with cross-device `imagePaths` and `mentions`, `session_fork`, `workspace_session_create`, provider management, and `operation_get`), plus a bundled [`ai-pier` Agent Skill](./skills/ai-pier/SKILL.md) (`pier skill print` / `pier skill install`) for shell-first agents.                                                                                                                                            |
| **Pluggable Matters, Memory & Handover**     | Optional [`PierPlugin`](./docs/matters.en.md) (`matters.sqlite`, install with `pier plugin add matters`) organizing long-lived workspaces with isolated shared memory, in-place promotion (`pier matter start` / `matter_bootstrap`), multiple side-by-side coordinators per Matter, a cross-Matter `Leads` tab, one-click coordinator handover for active Matters, same-Matter `@mention` priority, and thread-top decision cards — with zero pollution of standalone or `organize` sessions.                                                                                                                      |
| **First-Class `@session` Mentions**          | Public `SessionMention` primitive across Core, Daemon, HTTP, SDK, MCP, CLI (`--mention <id[:mode]>`), `@ai-pier/react` (`onOpenMention`), and Web UI. Smart defaults keep prompts lean (pure reference on same-device or MCP sessions; concise auto-digest on cross-device non-MCP sessions), while share guests are strictly blocked (`403`).                                                                                                                                                                                                                                                                      |
| **Model Providers, Defaults & Fork Switch**  | Switch cleanly between native CLI auth and custom/extension proxy API gateways (`openai-responses`, `anthropic-messages`, `openai-chat`) without mutating `~/.codex/config.toml` or `~/.claude/settings.json`. When a model hits quota limits or rate throttling, carry your session context straight into another provider or model in one click via Fork-on-Switch; also supports per-`wireApi` default gateways (`pier provider default`), dual-protocol presets (**Magpie**, **CLIProxyAPI**, **LiteLLM**, custom), `pier provider extension add`, and live `/models` discovery.                                |
| **Single-Session Password Sharing**          | Platform-wide capability across Core, Daemon, CLI (`pier share`), SDK (`createSessionShare` / `loginShare`), and Web UI. `scrypt`-hashed passwords, `read-only` or `reply` grants, TTL, password rotation, instant revoke, path sanitization, and strict default-deny API + SSE isolation.                                                                                                                                                                                                                                                                                                                          |
| **Embeddable React & Vue UI**                | Drop ready-to-use `<PierSessionPicker />` and `<PierSessionEmbed />` (live SSE, upward-scroll auto-history, `onOpenFile`, progressive `enableDeliveryControls` for `steer`/`queue`, `enableQuestions` + standalone `<PierQuestionCard />`, approvals, interrupt, token refresh) from `@ai-pier/react` / `@ai-pier/vue`, compose low-level `<MessageFlow />` / `<HtmlPreview />`, or go headless with `@ai-pier/core/timeline`.                                                                                                                                                                                      |
| **Plugin and extension contracts**           | Use [PierPlugin v1](./docs/plugins.en.md) for full-stack cross-device plugins (isomorphic `node()` RPC, outbound WSS `openDeviceStream`, `appendComposerContext`, `registerWorkspaceView({ placement })`, `registerSidePaneTab({ watchVisibility })`, `registerCommand`, progressive `skills`, `pier serve` single-plugin fault isolation + `/api/plugins/diagnostics`, and 10 official `@ai-pier/plugin-*` packages). Specific integrations include [`RuntimeExtension` v1](./docs/runtime-extensions.en.md), [`ProviderExtension` v1](./docs/extensions.en.md), and [`CliExtension` v1](./docs/extensions.en.md). |
| **Idempotent & Resilient Delivery**          | Caller-generated UUID `requestId`, per-session SQLite write locks, durable send journal, ETag/revision-validated compact reads, and SSE cursor replay across reconnects and restarts.                                                                                                                                                                                                                                                                                                                                                                                                                               |

---

### Coordinating a Matter (Best-Practice Playbook)

> **Recommended Playbook**: Read the complete **[Matters, Shared Memory & Coordinator Playbook](./docs/matters.en.md)** to start from a regular chat and promote it in place, run multiple coordinators side-by-side in one Matter, hand over active work in one click, and organize parallel `git worktree` tracks with sidebar shortcuts (`⌘J` / `Ctrl+J`, 1-click archive & `Clean N`).

Pier loads zero plugins by default and exposes 7 read or 16 read-write MCP tools. On CLI workspaces, administrators can install bundled official plugins directly from the left-rail **Plugins** page (or via the dedicated **Settings** page) as well as running `pier plugin add matters` (or `@ai-pier/plugin-matters`, optionally alongside `terminal`, `preview`, `usage`, `files`, `git`, `screen`, `cron`). Restart a running background daemon with `pier connect --restart`, refresh the browser and reconnect MCP for 9 read or 26 read-write tools with Matters. Embed with `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`. See [PierPlugin v1](./docs/plugins.en.md).

1. Start with `matter_context` or `pier matter show`. Narrow a large roster with `onlyActive`, `query` and `includeDescendants`. Skip unrelated `fresh`, `done` and `archived` rows. Read only relevant `stale`, `unindexed` or matching sessions via `session_read` or `pier read`. After review or a milestone, share a short summary, tags and work state with other coordinators via `matter_session_note` or `pier matter note`.
2. **Every independent deliverable must use a formal Pier child via `matter_dispatch` or `pier matter dispatch`.** This includes development, investigation, multi-file edits, long tests and work needing visibility, intervention or acceptance. Never substitute a private runtime subagent (`invoke_subagent`, `Agent`, `spawn_agent`). Users and peers cannot see or take over those runs in the Matter. Reserve them for one-off, read-only lookups within one turn with no deliverable.
3. Pass your session ID as `supervisorSessionId` or `--supervisor` for callbacks and inheritance of runtime, directory, device and compatible settings. Switch only at the user's request or for a task-specific capability such as rigorous Codex/Claude review, image generation, multimodal interaction or execution on a remote `deviceId`. Check `workspace_devices` and `pier doctor` first. Use `session_send` or `pier send --as-agent` for coordinator updates so callbacks stay active.
4. Coordinators default to `collaborate`, ordinary member assignments to `organize` with no prompt injection. Explicit mode wins. Dispatched children collaborate.

## Quick Start

### 1. Start in 1 Minute — Local Mac, Linux, Windows or Remote SSH Devbox

No repository clone, no manual `nvm` switching (works on **Node.js 18+**), and no memorized SSH port-forwarding flags.

On **Windows x64 or arm64**, open Windows PowerShell 5.1 or later. The [Windows installer](./packages/setup/README.md#windows) can prepare Node automatically.

```powershell
irm https://raw.githubusercontent.com/ai-pier/pier/main/packages/setup/install.ps1 | iex
```

**Option A — Paste to Your Agent (Recommended)**

Paste this prompt into **Claude Code, Codex, or Antigravity**:

```text
Run `npx -y @ai-pier/setup --json` on this machine to install and start AI Pier (automatically prepares Node 24, detects local Agent runtimes, installs recommended official plugins & Skill, and starts the background daemon).
Read the JSON output and reply with:
1. If `isSsh` is true, send me the exact `access.sshForwardCommand`, `access.ideAutoForwardHint`, and `access.loginUrl` (noting that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port 4477 so I can open the login URL directly);
2. If `isSsh` is false, send me `access.loginUrl` to open the workspace;
3. Any brief items from `warnings` if non-empty.
```

**Option B — One-Command Terminal Setup**

```sh
# Prepares Node 24, registers local runtimes (codex/claude/agy-app/agy/gemini/opencode), installs official plugins & Skill, and starts Pier
npx -y @ai-pier/setup

# Core-only minimal setup (skip recommended official plugins)
npx -y @ai-pier/setup --minimal
```

> **Remote SSH devbox?** `@ai-pier/setup` detects SSH automatically, switches to headless mode, and prints your real copy-ready `ssh -N -L ...` command plus a 10-minute one-time login link. In VS Code / Cursor / Antigravity Remote-SSH, port `4477` is usually forwarded automatically so you can open the link directly.
>
> **Prefer manual global install (`Node.js >= 24.12`)?** Run `npm install -g @ai-pier/cli && pier runtime add codex claude agy-app && pier connect --restart && pier open --print` (see [Quick Start & Examples](./examples/README.md) and [`@ai-pier/setup`](./packages/setup/README.md)).

### 2. Multi-Device & Mobile Access in One Command

Choose whichever networking mode fits your setup — **LAN / self-hosted HTTPS pairing** or **zero-config Tailscale Serve**:

```sh
# Option A — LAN / Self-Hosted One-Command HTTPS Pairing (run on your Hub)
# Sets up HTTPS on your LAN/self-hosted address and prints a fingerprint-verified 1-line join command:
pier expose lan
# Paste the printed command on your second machine (works even on a fresh box without Node 24 or Pier):
npx -y @ai-pier/setup --hub https://<your-lan-ip>:4477 --pair <CODE> --pin <PIN>

# Option B — Zero-Config Personal Hub (Tailscale Serve): run on your always-on Hub
pier expose tailscale
# On your second machine (also 1 line, zero preinstalled Node 24 or Pier required):
npx -y @ai-pier/setup --hub https://<your-node>.tailnet.ts.net --pair <CODE>
# Open directly on your phone or laptop browser (zero port forwarding):
pier open --tailscale --print

# Option C — Existing Custom HTTPS Hub: mint a short pair code, then enroll any machine in one line
pier pair-code --origin https://pier.example
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>
# (Already have @ai-pier/cli installed? Run `pier connect --hub https://pier.example --pair <CODE>`)
```

- **Verify connected machines**: `pier workspace-devices` (on Hub) or `pier status` (on Node)
- **Zero-server personal Hub guide**: [Zero-Server Multi-Device Setup (Tailscale Serve)](./docs/zero-server-tailscale.en.md)
- **Try the zero-dependency showcase immediately**: visit `http://127.0.0.1:4477/examples/`
- **Stop or unpair cleanly**: `pier disconnect --stop` (on a node) or `pier revoke-device <deviceId>` (on the hub)
- **Run from source / contribute**: `git clone https://github.com/ai-pier/pier.git && cd pier && bash start-device.sh`

### 3. Give Your Agents Cross-Session MCP Tools

Register `pier mcp` as a stdio MCP server in your agent host (use `--access read` for read-only discovery, or `--access read-write` for cross-session messaging, image handoff, and hierarchical spawning):

```json
{
  "command": "pier",
  "args": ["mcp", "--access", "read-write"]
}
```

### 4. Share One Session with a Password (Web, CLI, or SDK)

```sh
# Create a password-protected single-session share (auto-generates a password if omitted)
pier share create "$SESSION_ID" --mode read-only --ttl 24 --origin https://pier.example

# Rotate password (immediately invalidates existing guest tokens) or revoke
pier share password "$SESSION_ID" "$SHARE_ID" --password "new-secret-pass"
pier share revoke "$SESSION_ID" "$SHARE_ID"
```

---

## Runnable Examples

Beyond the interactive browser showcase (`/examples/`), this repository ships self-contained TypeScript examples built directly on `@ai-pier/sdk`:

| Example                           | What It Demonstrates                                                                                                                                    | File                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cross-Device Context Handoff**  | Pass context from a Linux devbox Agy / Claude session into a Mac Codex session via `@session` mentions (`client.send(..., { mentions })`) and watch SSE | [examples/cross-device-context/handoff-context.ts](./examples/cross-device-context/handoff-context.ts) · [Guide](./examples/cross-device-context/README.md) |
| **Mesh Cross-Model Review**       | Find a session across devices (`findWorkspaceSessions`), read cached compact context (`ifRevision`), and send a cross-review prompt via `session_send`  | [examples/mesh-review/cross-review.ts](./examples/mesh-review/cross-review.ts) · [Guide](./examples/mesh-review/README.md)                                  |
| **Single-Session Password Share** | Owner creates a scoped share, guest logs in with `loginShare()`, verifies `403` isolation on the workspace catalog, and owner revokes access            | [examples/session-share/share-session.ts](./examples/session-share/share-session.ts) · [Guide](./examples/session-share/README.md)                          |

See [examples/README.md](./examples/README.md) for how to run each script against your local or paired hub.

---

## Packages (`@ai-pier/*`)

| Package              | Role                                                                                                                                                      | Docs                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `@ai-pier/cli`       | CLI (`pier`), Fastify HTTP/SSE/WSS daemon, SQLite journal, MCP server, and bundled Web showcase                                                           | [apps/daemon/README.md](./apps/daemon/README.md)                 |
| `@ai-pier/hub`       | Embeddable multi-user Hub server (`createPierHub`) with pluggable `HubAuthPolicy`, direct device enrollment, capability grants, and `onEvent` hooks       | [packages/hub/README.md](./packages/hub/README.md)               |
| `@ai-pier/core`      | Session, message, event, share, and `RuntimeExtension` v1 contracts; headless timeline & live reducers                                                    | [docs/architecture.md](./docs/architecture.md)                   |
| `@ai-pier/sdk`       | Typed HTTP/SSE client, local auth helper (`/local`), MCP config builder, and framework-agnostic TanStack lifecycle (`/lifecycle`)                         | [packages/sdk/README.md](./packages/sdk/README.md)               |
| `@ai-pier/react`     | Embeddable React 19 `MessageFlow`, `RunningBar`, `TurnImages`, `CardHost`, and QuickJS `HtmlPreview`                                                      | [packages/react/README.md](./packages/react/README.md)           |
| `@ai-pier/vue`       | Embeddable Vue 3 (`>= 3.3.8`) `MessageFlow`, `MessageBlock`, scoped slots, custom card registry, and `HtmlPreview`                                        | [packages/vue/README.md](./packages/vue/README.md)               |
| `@ai-pier/setup`     | Zero-dependency one-command installer (`npx -y @ai-pier/setup` / `install.sh` / `install.ps1`, Node 18+, auto Node 24, runtimes, plugins & SSH detection) | [packages/setup/README.md](./packages/setup/README.md)           |
| `@ai-pier/runtime-*` | Standalone runtime adapters (Codex CLI, Claude Code, Agy CLI, Agy App) in [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions)   | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md) |

### Official Plugins (`@ai-pier/plugin-*`, 10 Built-In Aliases)

Install all 10 official `PierPlugin v1` packages in one line (or pick any subset):

```sh
pier plugin add matters terminal preview files git screen cron usage notify sync
```

| Alias      | Package                    | Capabilities, CLI, MCP / Skill & Cross-Device Support                                                                                                                                                                                                                                         | Docs                                                       |
| ---------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `matters`  | `@ai-pier/plugin-matters`  | Recursive Matters, ancestor-inherited shared memory, managed review/acceptance, zero-friction bootstrap (`pier matter start` / `matter_bootstrap`), Coordinators tab, and thread-top escalation decision cards (`pier matter`, 10 `matter_*` MCP tools)                                       | [plugins/matters/README.md](./plugins/matters/README.md)   |
| `terminal` | `@ai-pier/plugin-terminal` | `xterm.js` local & cross-device interactive PTY terminal (`node()` + outbound `openDeviceStream` + `appendComposerContext`, `pier terminal`)                                                                                                                                                  | [plugins/terminal/README.md](./plugins/terminal/README.md) |
| `preview`  | `@ai-pier/plugin-preview`  | Local & cross-device Dev Server headless Chromium preview (loopback-only anti-SSRF) + Pick Element / Attach Screenshot to composer (`pier preview`, 5 `preview_*` MCP tools)                                                                                                                  | [plugins/preview/README.md](./plugins/preview/README.md)   |
| `files`    | `@ai-pier/plugin-files`    | Cross-device workspace file explorer, search & safe text editor (`realpath` sandbox + optimistic locking, `pier files`, read-only `files_*` MCP, `ai-pier-files` Skill)                                                                                                                       | [plugins/files/README.md](./plugins/files/README.md)       |
| `git`      | `@ai-pier/plugin-git`      | Cross-device Git Diff review, line comments appended to composer drafts & local commit (`pier git`, read-only `git_*` MCP, `pier-git` Skill)                                                                                                                                                  | [plugins/git/README.md](./plugins/git/README.md)           |
| `screen`   | `@ai-pier/plugin-screen`   | Cross-device read-only / interactive remote desktop (VNC over outbound WSS, RFB 3.3/3.7/3.8, loopback-only anti-SSRF, server-enforced View-Only filter, screenshot to composer, `pier screen`, `pier-screen` Skill)                                                                           | [plugins/screen/README.md](./plugins/screen/README.md)     |
| `cron`     | `@ai-pier/plugin-cron`     | 5-field Cron (IANA timezone/DST) & one-shot automation scheduler with SQLite persistence & reentrancy lock; wakes existing or spawns new sessions (`pier cron`, 6 `cron_*` MCP tools, `pier-cron` Skill, primary rail view)                                                                   | [plugins/cron/README.md](./plugins/cron/README.md)         |
| `usage`    | `@ai-pier/plugin-usage`    | Multi-channel & cross-device federated Token usage analytics (`pier usage`, read-only `usage_*` MCP, left-rail **More** & `⌘K`, embeddable `@ai-pier/plugin-usage/ui` React & `@ai-pier/plugin-usage/vue` Vue dashboards)                                                                     | [plugins/usage/README.md](./plugins/usage/README.md)       |
| `notify`   | `@ai-pier/plugin-notify`   | Anti-disturbance proactive notifications & mobile decision loop (PWA Web Push and open interactive notification channels for approvals, questions, Matter escalations & coordinator/standalone terminal replies, app-wide Pier focus silencing, `pier notify`, read-only `notify_status` MCP) | [plugins/notify/README.md](./plugins/notify/README.md)     |
| `sync`     | `@ai-pier/plugin-sync`     | Cross-device bidirectional sync for memories, skills, rules & typed MCP configs (Hub canonical store + optional private Git one-way backup, 3-way merge, dry-run/conflicts, zero-pollution surgical writers & lossless rollback, `pier sync`, 2 read-only `sync_*` MCP tools)                 | [plugins/sync/README.md](./plugins/sync/README.md)         |

---

## Documentation

Full bilingual documentation is indexed in [docs/README.md](./docs/README.md):

| Topic                                                   | English                                                                | 简体中文                                                         |
| ------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Zero-Intrusion Philosophy & Control-Plane Mechanics** | [docs/zero-intrusion.en.md](./docs/zero-intrusion.en.md)               | [docs/zero-intrusion.md](./docs/zero-intrusion.md)               |
| **Using the Workspace & Sharing**                       | [docs/workspace.en.md](./docs/workspace.en.md)                         | [docs/workspace.md](./docs/workspace.md)                         |
| **Matters, Shared Memory & Coordinator Playbook**       | [docs/matters.en.md](./docs/matters.en.md)                             | [docs/matters.md](./docs/matters.md)                             |
| **Multi-Device Hub & Pairing**                          | [docs/multi-device.en.md](./docs/multi-device.en.md)                   | [docs/multi-device.md](./docs/multi-device.md)                   |
| **Zero-Server Personal Hub (Tailscale)**                | [docs/zero-server-tailscale.en.md](./docs/zero-server-tailscale.en.md) | [docs/zero-server-tailscale.md](./docs/zero-server-tailscale.md) |
| **CLI, MCP & HTTP API Reference**                       | [docs/api.en.md](./docs/api.en.md)                                     | [docs/api.md](./docs/api.md)                                     |
| **Agent CLI Skill (`ai-pier`)**                         | [skills/ai-pier/SKILL.md](./skills/ai-pier/SKILL.md)                   | [skills/ai-pier/SKILL.md](./skills/ai-pier/SKILL.md)             |
| **Architecture, Lifecycle & Embedding**                 | [docs/architecture.md](./docs/architecture.md)                         | [docs/integration.md](./docs/integration.md)                     |
| **PierPlugin v1 & Official Plugins**                    | [docs/plugins.en.md](./docs/plugins.en.md)                             | [docs/plugins.md](./docs/plugins.md)                             |
| **Runtime Extensions (Protocol v1)**                    | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md)       | [docs/runtime-extensions.md](./docs/runtime-extensions.md)       |
| **Provider & CLI Extensions (Plugins)**                 | [docs/extensions.en.md](./docs/extensions.en.md)                       | [docs/extensions.md](./docs/extensions.md)                       |
| **Development, Testing, Packaging & Releases**          | [docs/development.en.md](./docs/development.en.md)                     | [docs/development.md](./docs/development.md)                     |
| **Package Naming & Scope Boundaries**                   | —                                                                      | [docs/naming.md](./docs/naming.md)                               |

---

## Verified Native Runtimes

| Runtime                         | Verified Version                      | Reply Requirements                                                                                                                                                    |
| ------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex CLI**                   | `0.167.2` (`@ai-pier/runtime-codex`)  | Original working directory accessible; app-server confirms thread identity and write ownership; supports standard `read-only` permission mode & instant `thread/fork` |
| **Claude Code**                 | `2.1.296` (`@ai-pier/runtime-claude`) | Original working directory accessible; native session confirmed not held by another live client; supports `plan` / `ask` / `auto` / `full-access` & `--fork-session`  |
| **Agy CLI**                     | `@ai-pier/runtime-agy`                | `agy acp` available locally; supports streaming, images, creation, dynamic MCP, and native ACP `session/fork`                                                         |
| **Agy App**                     | `@ai-pier/runtime-agy-app`            | Read-only discovery out of the box; enable bundled Sidecar `agentapi` bridge for reply, creation, image handoff, and MCP                                              |
| **Gemini CLI / OpenCode / ACP** | `@ai-pier/runtime-acp`                | Local ACP CLI authenticated (`gemini` / `opencode` auto-detected by setup or added via `pier runtime add gemini opencode`; custom ACP via `acp --options`)            |
| **Custom Runtimes**             | `RuntimeExtension` v1                 | Declared per-adapter (`list`, `lookup`, `read`, `send`, optional `create`, `fork`, `interrupt`, images, approvals, `sessionMcp`)                                      |

Images, model catalogs, reasoning effort, permission modes, interrupts, and approvals are advertised dynamically per session by its originating runtime. All official runtime adapters align on unified timeline semantics: inline text + images share a bubble cleanly, while `phase: 'commentary'` progress updates and top-level `phase: 'final_answer'` replies are distinguished accurately.

---

## License

Released under the [MIT License](./LICENSE).
