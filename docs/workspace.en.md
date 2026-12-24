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
- **Desktop Standalone App (PWA) & Trusted LAN HTTPS**: Opening the live workbench over `http://127.0.0.1` or any trusted HTTPS origin automatically registers the Service Worker and supports installing AI Pier as a standalone desktop app. When the browser exposes an install prompt, one-click install entries appear in the left rail, Command Palette (`⌘K` / `Ctrl+K`), and **Settings → General → Install app & certificates** (in macOS Safari, use **File → Add to Dock**). Installed desktop windows support taskbar/dock jump-list shortcuts (New Session, Plugins, Settings), single-window focus reuse (`launch_handler`), and persistent sign-in with local approval or password login. When using built-in LAN HTTPS (`pier expose lan` or the Devices dialog), Pier creates a local Root CA valid for 10 years and uses it to issue 395-day leaf certificates. When the daemon restarts with LAN HTTPS enabled or you run `pier expose lan` again, Pier checks the managed leaf certificate and renews it if it expires within 14 days or has already expired. Download `ai-pier-root-ca.crt` from Devices / Settings (or `pier expose lan ca --out ./ai-pier-root-ca.crt`) and follow the in-app OS trust guide once to clear browser certificate warnings and unlock standalone PWA installation and Web Push.

## Trust the LAN root on a phone

1. On a trusted computer, sign in as an administrator, open **Devices** or **Settings → Install app & certificates**, and choose **Download CA on phone**. Connect the phone to the same trusted LAN and scan the code to open the phone setup guide without signing in. Switch from in-app browsers to Safari or your system browser. This option requires a managed CA on a private IPv4 address.
2. The temporary HTTP port stays open for 180 seconds, with up to 20 guide views, 6 certificate downloads and 32 requests total. Generating another code or turning LAN HTTPS off invalidates the old one. **HTTP cannot authenticate the source. Before installing, compare the full SHA-256 fingerprint in the system certificate details with the value on a trusted computer.** If it differs or you cannot check it, stop. Export the file on the computer with `pier expose lan ca --out ./ai-pier-root-ca.crt` and transfer it over a trusted channel.
3. New root names end in an eight-character SHA-256 public key ID for identification. Existing valid roots keep their names. If two roots share a name but have different fingerprints, confirm the old one is retired before removing it. On Android, download the `.crt` file or use `.cer` if the file picker disables `.crt`. Set a screen lock, install the CA in Settings, then fully quit and reopen the browser. On iOS, download the `.mobileconfig` file in Safari and open **Settings → Profile Downloaded → More Details**. Tap **Install** only if the profile contains just this one AI Pier root certificate and its SHA-256 fingerprint matches the value on the trusted computer. Then [enable full trust](https://support.apple.com/en-us/102390) in **Settings → General → About → Certificate Trust Settings**.

When the browser reports a certificate error and live updates repeatedly fail, open **Certificate help** in the banner. Direct download is available only for the active managed origin. The built-in listener supports HTTP/2 and uses HTTP/1.1 for WebSocket upgrades. Returning to the foreground checks the last event or heartbeat and resumes from the saved cursor if needed.

## Navigate on a phone

The session list is the root page. Long-press a session row for its actions. Use the bottom tab bar for Console, Search and More. Open **More → Settings** for preferences or choose Devices, Model providers or Plugin management on More. Tap the floating **New chat** button to start a conversation.

The 52 px detail header has three touch areas. Use the left arrow to go back, the center for title and status, and the right for Tools and **⋯**. Available tools open in a three-column bottom sheet. System or browser Back unwinds open overlays before leaving the conversation. Choose **⋯ → Outline** to jump to a prompt. With at least three prompts, a floating Outline button also appears alongside the jump to latest control when you scroll up.

## Name a session

Choose **⋯ → Rename session** in the conversation. Save a display title of up to 160 characters. Choose **Reset to default** or save an empty field to restore the runtime title. The public session ID stays the same.

```sh
pier create --agent codex --cwd "$PWD" --title "Release review" --text "Review the release notes"
pier rename "$SESSION_ID" "Final review"
pier rename "$SESSION_ID" --reset
```

Set `SESSION_ID` to the ID returned by the first command before running either rename command. The SDK accepts `title` in the options for `create` and the input for `createWorkspaceSession`. Call `renameSession(sessionId, title)` or pass `null` to reset. MCP `workspace_session_create` accepts an optional top-level `title`.

## Minimalist Navigation Rail & Unified Right Workbench

On desktop, the header adapts to the width of the conversation pane, including in split view. Open the outline from the header button. Use **⋯** for session details, sharing, renaming and Search and commands. When space is tight, plugin information moves into the menu.

- **Minimalist Left Rail**: In live workspace mode, the primary rail focuses on high-frequency views — **Console (`会话`)** plus up to 3 primary plugin views (such as **Automations (`定时任务`)** when `@ai-pier/plugin-cron` is installed). Lower-frequency workspace views (such as `@ai-pier/plugin-usage` Token analytics registered with `placement: 'secondary'`) are grouped neatly under the bottom-left **More (`更多`)** menu and indexed automatically in the **`⌘K` / `Ctrl+K`** (or `Mod+Shift+P`) Command Palette. (In the interactive `/examples/` showcase, **Mesh (`协作网`)** and the bottom-left **API (`底座`)** drawer remain available for exploration.)
- **Tools** opens the available plugin tabs for this session. Drag the divider to resize the right workbench while keeping the conversation in view.
- **High-Concurrency Console**: Built for 1,000+ sessions and everyday cross-device context handoff (e.g. typing `@` inside a Mac Codex session to reference a Linux devbox Agy / Claude session). Unified chronological list with collaboration tags, custom filter menus (by Time, Project, or Device), a focused `Needs Attention` queue (active approvals/inputs + recent failures within 72h, with persistent cross-device dismissal), and a unified Execution Panel (Runtime · Provider · Model · Permission Mode). Press `⌘/Ctrl + Enter` to send.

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

Native runtimes always retain ownership: if a Claude Code session is open in another terminal, Pier displays it read-only until that client exits; Codex sessions support standard **`read-only`**, `ask`, `auto`, and `full-access` permission modes, live steering (`turn/steer`), interruption, and native approval cards when write ownership is confirmed.

## Reading History & Multi-Answer Timeline

- **Zero-Jump Auto-Load History on Upward Scroll**: Scrolling up toward the top of a long transcript automatically loads earlier history pages with zero-jump scroll anchoring (in Pier Web, React `<PierSessionEmbed />`, and the Vue preview), eliminating manual load-more clicks.
- **Top-Level Multi-Answer Rendering (`final_answer` vs. `commentary`)**: Whenever a single native `turnId` emits multiple distinct formal replies (`phase: 'final_answer'`, such as background task or subagent wakeups), each reply splits into its own top-level exchange instead of being folded into "Worked" (`已工作`). Progress commentary (`phase: 'commentary'`) remains cleanly folded under work steps, and inline text + images render together inside the same bubble across all 4 official runtimes.

## Model Providers & Proxy API Gateways (Native ↔ Proxy)

Beyond native CLI authentication, Pier provides first-class **ProviderProfile** management so developers can rapidly assemble and switch between **native launch** and **local/remote proxy API gateways** (such as a local LiteLLM/router gateway, Anthropic Messages gateways, or OpenAI Responses gateways). Phase 1 ships with full native adapter support for **Claude Code** and **Codex CLI**:

1. **Extension-First, Per-`wireApi` Default Gateways & Dual-Protocol Templates**:
   - **Pluggable Extensions (`provider-extensions.json`)**: Mirroring `runtimes.json`, install and register any external or private `ProviderExtension` v1 module in one command via `pier provider extension add <npm-pkg|local.tgz|local-path>` (`--registry`, `--upgrade`) with dynamic launch-time credentials (`resolveCredentials`), custom upstream model discovery (`listModels`), and optional cross-protocol `translators`.
   - **Dual-Protocol Quick Templates**: Switch to Dual-Protocol mode inside **Gateways (`通道`)** to add paired Codex CLI (`openai-responses`) + Claude Code (`anthropic-messages`) channels in one click using built-in templates for **Magpie** (`127.0.0.1:3425`), **CLIProxyAPI** (`127.0.0.1:8317`), **LiteLLM** (`127.0.0.1:4000`), or a **Custom Dual-Protocol Gateway**.
   - **Verified Custom Gateways**: Open **Gateways (`通道`)** on the left rail to add any custom gateway (`wireApi`, `baseUrl`, env/inline/no-auth credentials, and optional custom headers). Clicking **Verify & Fetch Models** or **Verify & Save** probes connectivity, auth, and upstream `/models` before saving (with an explicit override for offline/non-standard endpoints).
   - **Per-Protocol Default Gateways (One-Click Star)**: Click the **star** icon on any proxy gateway (or run `pier provider default <id>`) to make it the default for its `wireApi`. Newly created Codex / Claude Code sessions automatically use the starred gateway without ever hijacking existing native sessions, and you can switch back to **Native** in one click (or run `pier provider default --clear`).
2. **Upstream-First Live Model Catalogs**: New Session, Fork Confirmation, and active proxy session model pickers fetch live model catalogs directly from upstream `/models` (or extension `listModels()`) with one-click refresh and graceful fallback to custom model entry.
3. **Fork-on-Switch with Explicit Confirmation**: Switching the provider on an **existing session** opens a confirmation modal explaining that the original session remains untouched and forks a new session onto the target gateway (instant zero-turn `thread/fork` on Codex CLI; prompt-bearing `--resume --fork-session` on Claude Code). Direct in-place provider overrides via API return `409 fork_required`.
4. **Zero Native Config Mutation**: Proxy settings are injected strictly per child process (`childOnlyEnv` / isolated `stdio://` `codex app-server`), never modifying `~/.codex/config.toml` or `~/.claude/settings.json`, and never leaking keys to guests or API responses.

## Read usage and quota

With the usage plugin enabled, open the usage dashboard from **More**. For each device, check the remaining percentage bar and the reset countdown or date. Expand **Other channels** for channels without a reading. `unsupported` describes a runtime capability and gives no indication of the balance. Use **Refresh** for updates or **⋯** for an incremental rescan and CSV or JSON export. See [quota and session channels](provider-quota.md).

## Single-Session Password Sharing

Need to share **one specific session** with a teammate or external reviewer without exposing your workspace?

1. Open the session and choose **⋯ → Share**.
2. Choose permission mode:
   - **Read-Only (default)**: Guests can inspect history, tool steps, images, HTML previews, and live updates, but cannot send messages.
   - **Allow Reply**: Guests can also send follow-up turns to this single session (native host approvals remain disabled).
3. Choose an expiration (**24 hours**, **7 days**, or **Never**) and enter a password (≥ 6 characters) or click **Generate**.
4. Copy the link (`https://your-host/#share=<id>` or `/share/<id>`) and password.

Guests see a clean, isolated single-session view with no navigation rail, no sidebar, and no access to other sessions or devices. You can rotate the password (immediately kicking out existing guest tokens) or revoke the link at any time from the same dialog or via `pier share`.

## Environment Configuration

| Variable                      | Default & Purpose                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `PIER_PORT`                   | `4477` — HTTP/WSS daemon port shared by server and local CLI                                                      |
| `PIER_PROJECTS`               | Unset (full user scope), or JSON array of allowed absolute directory roots                                        |
| `PIER_STATE_DIR`              | `$XDG_STATE_HOME/ai-pier` or `~/.local/state/ai-pier`                                                             |
| `PIER_RUNTIME_CONFIG`         | Absolute path to `runtimes.json` (defaults to state directory)                                                    |
| `PIER_PROVIDERS_CONFIG`       | Absolute path to custom `providers.json` (`0600` file, defaults to state directory)                               |
| `PIER_PROVIDER_EXTENSIONS`    | Absolute path to `provider-extensions.json` for pluggable gateway/translator extensions                           |
| `PIER_PLUGINS_CONFIG`         | Absolute path to `plugins.json` for `PierPlugin v1` packages (`pier plugin`)                                      |
| `PIER_CLI_EXTENSIONS`         | Absolute path to `cli-extensions.json` for pluggable CLI subcommands (`pier extension`)                           |
| `PIER_PUBLIC_BASE_PATH`       | Subpath reverse-proxy prefix (e.g. `/pier-hub`) adapting `pier_assets` cookie `Path` to `<basePath>/api/plugins/` |
| `PIER_TRUST_FORWARDED_PREFIX` | Set to `true` to trust reverse-proxy `X-Forwarded-Prefix` and `X-Forwarded-Proto` headers (default `false`)       |
| `PIER_PUBLIC_CERT`            | Absolute path to PEM certificate when pairing devices through a self-signed HTTPS proxy                           |
| `PIER_LOG_LEVEL`              | `info` (set `debug` for catalog counts, source diagnostics, and capability traces)                                |
| `CODEX_HOME`                  | `~/.codex` — Codex runtime profile directory                                                                      |
| `PIER_CLAUDE_HOME`            | Falls back to `CLAUDE_CONFIG_DIR` or `~/.claude`                                                                  |
