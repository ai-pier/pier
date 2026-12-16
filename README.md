<div align="center">

# AI Pier

**An Open Multi-Device Agent Command & Orchestration Substrate**

_Discover, stream, orchestrate, and share native coding-agent sessions across machines — built on open HTTP/SSE, SDK, MCP, and embeddable React/Vue primitives. Use the built-in web showcase out of the box, remix individual pieces, or throw the UI away entirely to build your own Agent command platform._

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://ai-pier.github.io/pier/?lang=en"><strong>Docs Portal</strong></a> &nbsp;·&nbsp;
  <a href="https://ai-pier.github.io/pier/demo/?lang=en"><strong>Live Demo</strong></a> &nbsp;·&nbsp;
  <a href="./docs/matters.en.md"><strong>Matters &amp; Coordinator Playbook</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#core-scenarios--showcase">Core Scenarios</a> &nbsp;·&nbsp;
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

<img src="./docs/images/showcase-context-handoff.en.png" alt="AI Pier — Cross-Device @session Context Handoff (Mac Codex @ Linux Devbox Agy)" width="100%" />

</div>

---

## Core Design Philosophy

Most agent tools force you into one proprietary UI or copy transcripts into a siloed backend. **AI Pier** is built on three principles:

1. **Open Substrate First — Built-in UI as an Adopt-or-Discard Showcase**
   Every capability in this repository is designed as a composable platform primitive: versioned HTTP/SSE endpoints, `@ai-pier/sdk`, standard stdio MCP tools, embeddable `@ai-pier/react` / `@ai-pier/vue` renderers, and server-enforced single-session sharing. The included Web app is an **open showroom** demonstrating how to assemble those primitives — you can run it directly, embed one component into an existing product, or **discard the UI completely** and build your own Agent command platform.
2. **Native Ownership, Never a Forked Clone**
   Native runtimes (Codex CLI, Claude Code, Agy CLI/App, or any custom [`RuntimeExtension`](./docs/runtime-extensions.en.md)) remain the single source of truth for histories, session locks, models, reasoning effort, permissions, and approvals. Multi-device hubs federate discovery and route operations back to the originating device over pinned WSS + JSON-RPC without duplicating or mutating native state.
3. **Built for Cross-Device Context Handoff & High-Concurrency Workflows**
   Managing one local agent is easy; passing real context between **Codex on your Mac**, **Agy App / Claude Code on a Linux devbox**, and dozens of parallel sessions across machines is hard. Pier treats **cross-device `@session` context handoff**, **attention triage**, **all-to-all peer collaboration**, and **isolated single-session sharing** as first-class primitives.

---

## Two Ways to Adopt: Out of the Box vs. Build Your Own

Don't want to customize? Run or drop in the ready-made experience in minutes. Building your own Agent platform? Take only the primitives and extension hooks you need.

| Adoption Path                                           | Best For                                                                                                         | What You Use                                                                                                                                                                                        |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Out of the Box — Ready-to-Use Workspace**          | Teams & individuals who want immediate multi-device PC + mobile control with zero frontend work                  | `npm i -g @ai-pier/cli` + `pier runtime add codex claude agy-app` + `pier connect` (and one-command pairing `pier connect --hub ... --pair <CODE>`)                                                 |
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

Designed for high-concurrency workspaces on both desktop and mobile:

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
  subgraph Devices["Origin Devices (macOS / Linux)"]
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

| Area                                         | Highlights                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Multi-Device Federation & Onboarding**     | Pair laptops, workstations, and headless Linux devboxes over certificate-pinned WSS — via one-command background daemon + short pair codes (`pier connect --hub ... --pair <CODE>` / `status` / `disconnect --stop`), direct SSO enrollment (`pier join --hub`), device metadata + offline pruning (`DELETE /api/devices/offline`), or an in-process desktop/IDE collector (`createPierNode`).                                                                           |
| **Standalone, Embedded & Webhook Hub**       | Run `@ai-pier/cli` standalone, deploy a zero-code Webhook Managed Hub (`Dockerfile.hub` with HMAC-SHA256 delegated auth/ACL/events + Chrome PNA preflight) for Serverless/Go/Python/Java BFFs, or embed `@ai-pier/hub` (`createPierHub`) in-process with `HubAuthPolicy`, batch status lookup (`POST /api/sessions/status`), passwordless grants (`pier grant`), and `onEvent` hooks.                                                                                    |
| **Agent-to-Agent MCP Collaboration & Skill** | Standard stdio MCP server (`pier mcp --access read \| read-write`) exposing 16 core tools (`workspace_devices`, `sessions_find`, `session_read`, event-driven `session_wait`, `session_send` with cross-device `imagePaths` and `mentions`, `session_fork`, `workspace_session_create`, provider management, and `operation_get`), plus a bundled [`ai-pier` Agent Skill](./skills/ai-pier/SKILL.md) (`pier skill print` / `pier skill install`) for shell-first agents. |
| **Pluggable Recursive Matters & Memory**     | Optional [`PierPlugin`](./docs/matters.en.md) (`matters.sqlite`, install with `pier plugin add matters`) adding arbitrary-depth Matters side-by-side with standalone sessions, pluggable inherited memory (`MatterMemoryStore`), same-Matter `@mention` priority, and non-blocking multi-coordinator recursive delegation with coalesced callbacks, circuit breakers, human takeover protection, and zero pollution of standalone or `organize` sessions.                |
| **First-Class `@session` Mentions**          | Public `SessionMention` primitive across Core, Daemon, HTTP, SDK, MCP, CLI (`--mention <id[:mode]>`), `@ai-pier/react` (`onOpenMention`), and Web UI. Smart defaults keep prompts lean (pure reference on same-device or MCP sessions; concise auto-digest on cross-device non-MCP sessions), while share guests are strictly blocked (`403`).                                                                                                                           |
| **Model Providers & Fork Switching**         | Switch cleanly between native CLI auth and custom/extension proxy API gateways (`openai-responses`, `anthropic-messages`, `openai-chat`) without mutating `~/.codex/config.toml` or `~/.claude/settings.json`. Live upstream `/models` discovery, pre-save connectivity probing, and safe Fork-on-Switch for existing sessions.                                                                                                                                          |
| **Single-Session Password Sharing**          | Platform-wide capability across Core, Daemon, CLI (`pier share`), SDK (`createSessionShare` / `loginShare`), and Web UI. `scrypt`-hashed passwords, `read-only` or `reply` grants, TTL, password rotation, instant revoke, path sanitization, and strict default-deny API + SSE isolation.                                                                                                                                                                               |
| **Embeddable React & Vue UI**                | Drop ready-to-use `<PierSessionPicker />` and `<PierSessionEmbed />` (live SSE, composer, approvals, interrupt, token-expiry refresh) from `@ai-pier/react` / `@ai-pier/vue`, compose low-level `<MessageFlow />` (with `onOpenMention`), `<RunningBar />`, `<TurnImages />`, `<CardHost />`, and QuickJS `<HtmlPreview />`, or go headless with `@ai-pier/core/timeline`.                                                                                               |
| **Plugin and extension contracts**           | Use [PierPlugin v1](./docs/plugins.en.md) for full-stack features. Specific integrations include [`RuntimeExtension` v1](./docs/runtime-extensions.en.md) for custom runtimes (`runtimes.json`), [`ProviderExtension` v1](./docs/extensions.en.md) for private proxy gateways (`provider-extensions.json` + translator hooks), and [`CliExtension` v1](./docs/extensions.en.md) for custom `pier` subcommands (`cli-extensions.json`).                                   |
| **Idempotent & Resilient Delivery**          | Caller-generated UUID `requestId`, per-session SQLite write locks, durable send journal, ETag/revision-validated compact reads, and SSE cursor replay across reconnects and restarts.                                                                                                                                                                                                                                                                                    |

---

### Coordinating a Matter (Best-Practice Playbook)

> **Recommended Playbook**: Read the complete **[Matters, Shared Memory & Coordinator Playbook](./docs/matters.en.md)** for copy-ready shared memory templates, zero-conflict parallel `git worktree` dispatch, sidebar shortcuts (`⌘J` / `Ctrl+J`, 1-click archive & `Clean N`), `PierSidePane` terminal/browser inspection, and delegation lifecycle governance.

Pier loads zero plugins by default and exposes 7 read or 16 read-write MCP tools. Run `pier plugin add matters` (or `@ai-pier/plugin-matters`, optionally alongside `terminal` and `preview`) and restart a running background daemon with `pier connect --restart` and a new MCP connection for 9 read or 25 read-write tools. Embed with `createPierHub({ stateDir, plugins: [createMattersPlugin()] })`. See [PierPlugin v1](./docs/plugins.en.md).

1. Start with `matter_context` or `pier matter show`. Narrow a large roster with `onlyActive`, `query` and `includeDescendants`. Skip unrelated `fresh`, `done` and `archived` rows. Read only relevant `stale`, `unindexed` or matching sessions via `session_read` or `pier read`. After review or a milestone, share a short summary, tags and work state with other coordinators via `matter_session_note` or `pier matter note`.
2. **Every independent deliverable must use a formal Pier child via `matter_dispatch` or `pier matter dispatch`.** This includes development, investigation, multi-file edits, long tests and work needing visibility, intervention or acceptance. Never substitute a private runtime subagent (`invoke_subagent`, `Agent`, `spawn_agent`). Users and peers cannot see or take over those runs in the Matter. Reserve them for one-off, read-only lookups within one turn with no deliverable.
3. Pass your session ID as `supervisorSessionId` or `--supervisor` for callbacks and inheritance of runtime, directory, device and compatible settings. Switch only at the user's request or for a task-specific capability such as rigorous Codex/Claude review, image generation, multimodal interaction or execution on a remote `deviceId`. Check `workspace_devices` and `pier doctor` first. Use `session_send` or `pier send --as-agent` for coordinator updates so callbacks stay active.
4. Coordinators default to `collaborate`, ordinary member assignments to `organize` with no prompt injection. Explicit mode wins. Dispatched children collaborate.

## Quick Start

### 1. From Zero to Running — Single Machine (macOS / Linux, Node.js `>= 24.12`)

No repository clone or local build required. If your devbox defaults to Node 20/22, switch first with `nvm install 24 && nvm use 24` (or use the self-contained zero-Node installer [`@ai-pier/setup`](./packages/setup/README.md)). Then install `@ai-pier/cli`, register whichever native runtimes exist on your machine, and start the background daemon:

```sh
# 1. Install the Pier CLI & daemon globally (add --registry=https://registry.npmjs.org if behind a mirror)
npm install -g @ai-pier/cli
pier --version

# 2. Install & register native runtimes on this machine (codex / claude / agy / agy-app)
pier runtime add codex claude agy-app
pier runtime list         # Already running Pier? Reload with `pier connect --restart`

# 3. Start in the background (SSH-safe; stays running after terminal disconnect)
pier connect
pier doctor               # Verify discovered runtimes, session counts, and zero issues
pier status               # Inspect daemon PID, version, role, and connected devices

# 4. Open the Web Console (or inspect the zero-dependency /examples/ showcase)
pier open --print         # Prints a 10-minute one-time login URL (or use `pier password` over HTTPS)
```

> **Opening from a remote SSH devbox?** Pier safely listens on `127.0.0.1:4477` by default. Before opening the URL printed by `pier open --print` in your local browser, forward port `4477` first (`ssh -N -L 4477:127.0.0.1:4477 <user>@<host>` or enable port `4477` in your IDE Remote-SSH panel) — or skip port forwarding via `pier expose tailscale` + `pier open --tailscale --print`.
>
> **Note on `agy-app`**: Registering `agy-app` succeeds on any machine, while discovering and replying to live `agy-app` sessions requires its local/desktop Sidecar bridge to be running.

### 2. Pair a Second Machine in One Command (Hub ↔ Remote Node)

Turn your first machine (e.g. a Linux devbox) into a multi-device Hub and connect your laptop or another server in two commands:

```sh
# On Machine A (Hub): generate a 10-minute one-time pair command
pier pair-code --origin https://pier.example
# Output includes a ready-to-run command with --hub, --pair, and optional TLS --pin:
#   pier connect --hub https://pier.example --pair <CODE> --pin <CERT_PIN>

# On Machine B (Remote Node — after installing @ai-pier/cli and adding its runtimes):
pier connect --hub https://pier.example --pair <CODE> --pin <CERT_PIN>
pier status               # Confirms role: "node" and hub.connection: "connected"

# Back on Machine A (Hub): verify both machines & aggregated sessions are online
pier workspace-devices
```

- **Zero-server personal multi-device setup**: No cloud VM or reverse proxy? Run `pier expose tailscale` on your always-on machine for an automatic private trusted HTTPS Hub and ready-to-paste pair command — see [Zero-Server Multi-Device Setup (Tailscale Serve)](./docs/zero-server-tailscale.en.md).
- **Try the zero-dependency showcase immediately**: visit `http://127.0.0.1:4477/examples/`
- **Stop or unpair cleanly**: `pier disconnect --stop` (on a node) or `pier revoke-device <deviceId>` (on the hub)
- **Run from source / contribute**: `git clone https://github.com/ai-pier/pier.git && cd pier && bash start-device.sh`
- **No Node.js on target machine?** Use the [One-Command Installer](./packages/setup/README.md).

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

| Package              | Role                                                                                                                                                    | Docs                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `@ai-pier/cli`       | CLI (`pier`), Fastify HTTP/SSE/WSS daemon, SQLite journal, MCP server, and bundled Web showcase                                                         | [apps/daemon/README.md](./apps/daemon/README.md)                 |
| `@ai-pier/hub`       | Embeddable multi-user Hub server (`createPierHub`) with pluggable `HubAuthPolicy`, direct device enrollment, capability grants, and `onEvent` hooks     | [packages/hub/README.md](./packages/hub/README.md)               |
| `@ai-pier/core`      | Session, message, event, share, and `RuntimeExtension` v1 contracts; headless timeline & live reducers                                                  | [docs/architecture.md](./docs/architecture.md)                   |
| `@ai-pier/sdk`       | Typed HTTP/SSE client, local auth helper (`/local`), MCP config builder, and framework-agnostic TanStack lifecycle (`/lifecycle`)                       | [packages/sdk/README.md](./packages/sdk/README.md)               |
| `@ai-pier/react`     | Embeddable React 19 `MessageFlow`, `RunningBar`, `TurnImages`, `CardHost`, and QuickJS `HtmlPreview`                                                    | [packages/react/README.md](./packages/react/README.md)           |
| `@ai-pier/vue`       | Embeddable Vue 3 (`>= 3.3.8`) `MessageFlow`, `MessageBlock`, scoped slots, custom card registry, and `HtmlPreview`                                      | [packages/vue/README.md](./packages/vue/README.md)               |
| `@ai-pier/setup`     | Portable one-command installer (`install.sh`) for macOS and Linux (x64 & arm64)                                                                         | [packages/setup/README.md](./packages/setup/README.md)           |
| `@ai-pier/runtime-*` | Standalone runtime adapters (Codex CLI, Claude Code, Agy CLI, Agy App) in [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md) |

---

## Documentation

Full bilingual documentation is indexed in [docs/README.md](./docs/README.md):

| Topic                                             | English                                                                | 简体中文                                                         |
| ------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Using the Workspace & Sharing**                 | [docs/workspace.en.md](./docs/workspace.en.md)                         | [docs/workspace.md](./docs/workspace.md)                         |
| **Matters, Shared Memory & Coordinator Playbook** | [docs/matters.en.md](./docs/matters.en.md)                             | [docs/matters.md](./docs/matters.md)                             |
| **Multi-Device Hub & Pairing**                    | [docs/multi-device.en.md](./docs/multi-device.en.md)                   | [docs/multi-device.md](./docs/multi-device.md)                   |
| **Zero-Server Personal Hub (Tailscale)**          | [docs/zero-server-tailscale.en.md](./docs/zero-server-tailscale.en.md) | [docs/zero-server-tailscale.md](./docs/zero-server-tailscale.md) |
| **CLI, MCP & HTTP API Reference**                 | [docs/api.en.md](./docs/api.en.md)                                     | [docs/api.md](./docs/api.md)                                     |
| **Agent CLI Skill (`ai-pier`)**                   | [skills/ai-pier/SKILL.md](./skills/ai-pier/SKILL.md)                   | [skills/ai-pier/SKILL.md](./skills/ai-pier/SKILL.md)             |
| **Architecture, Lifecycle & Embedding**           | [docs/architecture.md](./docs/architecture.md)                         | [docs/integration.md](./docs/integration.md)                     |
| **Runtime Extensions (Protocol v1)**              | [docs/runtime-extensions.en.md](./docs/runtime-extensions.en.md)       | [docs/runtime-extensions.md](./docs/runtime-extensions.md)       |
| **Provider & CLI Extensions (Plugins)**           | [docs/extensions.en.md](./docs/extensions.en.md)                       | [docs/extensions.md](./docs/extensions.md)                       |
| **Development, Testing, Packaging & Releases**    | [docs/development.en.md](./docs/development.en.md)                     | [docs/development.md](./docs/development.md)                     |
| **Package Naming & Scope Boundaries**             | —                                                                      | [docs/naming.md](./docs/naming.md)                               |

---

## Verified Native Runtimes

| Runtime             | Verified Version                      | Reply Requirements                                                                                                       |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Codex CLI**       | `0.167.2` (`@ai-pier/runtime-codex`)  | Original working directory accessible; app-server confirms thread identity and write ownership                           |
| **Claude Code**     | `2.1.296` (`@ai-pier/runtime-claude`) | Original working directory accessible; native session confirmed not held by another live client                          |
| **Agy CLI**         | `@ai-pier/runtime-agy`                | `agy acp` available locally; supports streaming, images, creation, and dynamic MCP                                       |
| **Agy App**         | `@ai-pier/runtime-agy-app`            | Read-only discovery out of the box; enable bundled Sidecar `agentapi` bridge for reply, creation, image handoff, and MCP |
| **Custom Runtimes** | `RuntimeExtension` v1                 | Declared per-adapter (`list`, `lookup`, `read`, `send`, optional `create`, `interrupt`, images, approvals, `sessionMcp`) |

Images, model catalogs, reasoning effort, permission modes, interrupts, and approvals are advertised dynamically per session by its originating runtime.

---

## License

Released under the [MIT License](./LICENSE).
