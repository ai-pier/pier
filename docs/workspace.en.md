# Using the Workspace & Single-Session Sharing

**English** · [简体中文](./workspace.md) · [Home](../README.md) · [Multi-Device Pairing](./multi-device.en.md)

## Opening the Workspace

Run `pier open` (or `pnpm open` from source) on the machine running Pier. By default, Pier safely listens on loopback `http://127.0.0.1:4477`.

- **Remote SSH Devbox**: Run `npx -y @ai-pier/setup` (or paste `npx -y @ai-pier/setup --json` to your Agent) — it detects SSH automatically, prints your real copy-ready `ssh -N -L ...` port-forward command plus a 10-minute one-time login link, and notes that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port `4477`. To skip port forwarding entirely on personal devices, run `pier expose tailscale` + `pier open --tailscale --print`.
- **Local macOS Approval**: Open `http://127.0.0.1:4477`, click **Confirm on this Mac**, and match the confirmation code in the system prompt. Approved browsers stay signed in for 30 days.
- **Remote HTTPS Access**: Put Pier behind an HTTPS reverse proxy (supporting WebSocket upgrade for `/api/device-link` and unbuffered SSE for `/api/events`). You can sign in either via:
  - **Workspace Password**: Auto-generated on first boot; view it with `pier password` (or inside **Devices**). Sessions persist for 30 days.
  - **One-Time Invite Link**: Run `pier open --origin https://pier.example --print` (valid 10 minutes, single-use).
- **Zero-Dependency Showcase**: Visit `/examples/` anytime to explore cross-device `@session` context handoff, the 1,000+ session console, and all-to-all Mesh collaboration with simulated multi-device sessions and zero private API calls.

## Two Workspace Views

The left navigation rail switches between two complementary views over the same underlying multi-device sessions:

1. **Console (`会话`)** — Built for 1,000+ sessions and everyday cross-device context handoff (e.g. typing `@` inside a Mac Codex session to reference a Linux devbox Agy / Claude session). Unified chronological list with collaboration tags, custom filter menus (by Time, Project, or Device), a focused `Needs Attention` queue (active approvals/inputs + recent failures within 72h, with persistent cross-device dismissal), and a unified Execution Panel (Runtime · Provider · Model · Permission Mode). Press `⌘/Ctrl + K` to search and `⌘/Ctrl + Enter` to send.
2. **Mesh (`协作网`)** — Visualize sessions across devices as interactive nodes. Click any node to pull live `session_read` context or send cross-model review/dispatch messages directly to any peer session.

Click **底座 (Open Substrate)** in the bottom-left rail at any time to inspect the exact HTTP, SDK, and MCP primitives powering the current view.

## First-Class `@session` Mentions

Reference peer sessions across machines without copying opaque session IDs:

- **Type `@` or click the `@` toolbar button** inside any composer or the New Session modal — candidates automatically prioritize sibling title prefixes, same working directory, running status, and same device.
- **Clean inline chips & live preview**: Drafts and sent bubbles render crisp `@SessionTitle` chips (hiding the raw machine envelope); clicking any chip opens a live slide-over preview drawer without losing your place.
- **Silent smart resolution**: On the same device or when the receiver has Pier MCP enabled, Pier sends a lightweight pure reference (zero token bloat); when mentioning a session on another machine from a non-MCP session, the hub automatically attaches a concise latest-conclusion digest. Developers can explicitly override via CLI (`--mention <id[:auto|reference|summary]>`), SDK, or MCP. Single-session share guests are blocked (`403`).

## Creating & Continuing Native Sessions

Click **新建 (New)** to start a session on the local machine or any online paired node that supports collaborative creation:

- Browse auto-discovered local directories (with recent workspace shortcuts) instead of typing full paths manually.
- Use the same unified Execution Panel as the thread composer to pick Runtime, Provider gateway, live upstream Model, reasoning effort, and permission mode.
- Toggle cross-device MCP collaboration (`pierMcp`), attach up to 4 images per message (up to 4 MiB each, 8 MiB total), and `@mention` existing sessions right in the opening prompt.

Native runtimes always retain ownership: if a Claude Code session is open in another terminal, Pier displays it read-only until that client exits; Codex sessions support live steering (`turn/steer`), interruption, and native approval cards when write ownership is confirmed.

## Model Providers & Proxy API Gateways (Native ↔ Proxy)

Beyond native CLI authentication, Pier provides first-class **ProviderProfile** management so developers can rapidly assemble and switch between **native launch** and **local/remote proxy API gateways** (such as a local LiteLLM/router gateway, Anthropic Messages gateways, or OpenAI Responses gateways). Phase 1 ships with full native adapter support for **Claude Code** and **Codex CLI**:

1. **Extension-First & Custom Gateways**:
   - **Pluggable Extensions (`provider-extensions.json`)**: Mirroring `runtimes.json`, load any external or private gateway module implementing `ProviderExtension` (`protocolVersion: 1`) with dynamic launch-time credentials (`resolveCredentials`), custom upstream model discovery (`listModels`), and optional cross-protocol `translators` — keeping internal or proprietary gateways completely outside Pier core.
   - **Verified Custom Gateways**: Open **通道 (Providers)** on the left rail to add any custom gateway (`wireApi`, `baseUrl`, env/inline/no-auth credentials, and optional custom headers). Clicking **验证并拉取模型** or **验证并保存** probes connectivity, auth, and upstream `/models` before saving (with an explicit override for offline/non-standard endpoints).
2. **Upstream-First Live Model Catalogs**: New Session, Fork Confirmation, and active proxy session model pickers fetch live model catalogs directly from upstream `/models` (or extension `listModels()`) with one-click refresh and graceful fallback to custom model entry.
3. **Fork-on-Switch with Explicit Confirmation**: Switching the provider on an **existing session** opens a confirmation modal explaining that the original session remains untouched and forks a new session onto the target gateway (instant zero-turn `thread/fork` on Codex CLI; prompt-bearing `--resume --fork-session` on Claude Code). Direct in-place provider overrides via API return `409 fork_required`.
4. **Zero Native Config Mutation**: Proxy settings are injected strictly per child process (`childOnlyEnv` / isolated `stdio://` `codex app-server`), never modifying `~/.codex/config.toml` or `~/.claude/settings.json`, and never leaking keys to guests or API responses.

## Single-Session Password Sharing

Need to share **one specific session** with a teammate or external reviewer without exposing your workspace?

1. Open the target session and click the **Share** icon in the thread header.
2. Choose permission mode:
   - **Read-Only (default)**: Guests can inspect history, tool steps, images, HTML previews, and live updates, but cannot send messages.
   - **Allow Reply**: Guests can also send follow-up turns to this single session (native host approvals remain disabled).
3. Choose an expiration (**24 hours**, **7 days**, or **Never**) and enter a password (≥ 6 characters) or click **Generate**.
4. Copy the link (`https://your-host/#share=<id>` or `/share/<id>`) and password.

Guests see a clean, isolated single-session view with no navigation rail, no sidebar, and no access to other sessions or devices. You can rotate the password (immediately kicking out existing guest tokens) or revoke the link at any time from the same dialog or via `pier share`.

## Environment Configuration

| Variable                   | Default & Purpose                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `PIER_PORT`                | `4477` — HTTP/WSS daemon port shared by server and local CLI                            |
| `PIER_PROJECTS`            | Unset (full user scope), or JSON array of allowed absolute directory roots              |
| `PIER_STATE_DIR`           | `$XDG_STATE_HOME/ai-pier` or `~/.local/state/ai-pier`                                   |
| `PIER_RUNTIME_CONFIG`      | Absolute path to `runtimes.json` (defaults to state directory)                          |
| `PIER_PROVIDERS_CONFIG`    | Absolute path to custom `providers.json` (`0600` file, defaults to state directory)     |
| `PIER_PROVIDER_EXTENSIONS` | Absolute path to `provider-extensions.json` for pluggable gateway/translator extensions |
| `PIER_CLI_EXTENSIONS`      | Absolute path to `cli-extensions.json` for pluggable CLI subcommands (`pier extension`) |
| `PIER_PUBLIC_CERT`         | Absolute path to PEM certificate when pairing devices through a self-signed HTTPS proxy |
| `PIER_LOG_LEVEL`           | `info` (set `debug` for catalog counts, source diagnostics, and capability traces)      |
| `CODEX_HOME`               | `~/.codex` — Codex runtime profile directory                                            |
| `PIER_CLAUDE_HOME`         | Falls back to `CLAUDE_CONFIG_DIR` or `~/.claude`                                        |
