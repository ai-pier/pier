# Using the Workspace & Single-Session Sharing

**English** · [简体中文](./workspace.md) · [Zero-Intrusion](./zero-intrusion.en.md) · [Matters Playbook](./matters.en.md) · [Multi-Device](./multi-device.en.md) · [Plugins](./plugins.en.md)

**One unified desktop and mobile workspace uniting your Codex, Claude Code, and Agy sessions across machines**: everyday chat, cross-device `@session` handoff, Matter coordination, and mobile approvals out of the box.

| Workflow Stage                     | What You Get                                                                                            | Entry Point                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **High-Concurrency Console**       | Filter 1,000+ sessions by time/project/device, triage `Needs Attention`, unified model & permission bar | Local `pier open` / **Console**                                                  |
| **Cross-Device `@session` & Mesh** | Type `@` in Mac Codex to pull context from a Linux devbox Agy/Claude thread with zero copy-paste        | Type `@` in composer / `/examples/`                                              |
| **Matters & Mobile Ready**         | Parallel coordinator tracks + install as a phone PWA over LAN QR or zero-server Tailscale               | [Matters Playbook](./matters.en.md) · [Tailscale](./zero-server-tailscale.en.md) |

![High-concurrency workspace Console with cross-device @session context](./images/showcase-console.en.png)

_Figure 1: High-concurrency Console — source filters and `Needs Attention` queue on the left; live `@session` context, interactive HTML previews, action cards, and unified execution controls on the right._

![All-to-all cross-device Mesh collaboration view](./images/showcase-mesh.en.png)

_Figure 2: Multi-device Mesh — sessions across your Mac workstation, Linux devbox, and load node linked on one canvas for instant context inspection and cross-review._

---

## 1. Opening the Workspace & Installing on Phone

- **Local Access**: Run `pier open` (listens safely on `http://127.0.0.1:4477`). On macOS, click **Confirm on this Mac** for a 30-day browser approval. Over HTTPS, sign in with the auto-generated password (`pier password`, 30-day session) or a 10-minute invite link (`pier open --origin https://pier.example --print`).
- **Remote SSH Devbox**: Run `npx -y @ai-pier/setup` (or paste `npx -y @ai-pier/setup --json` to your Agent) — it detects SSH automatically and prints a copy-ready `ssh -N -L ...` tunnel plus one-time login link (VS Code / Cursor / Antigravity Remote-SSH usually auto-forward `4477`). To skip port forwarding on personal devices, see [Zero-Server Tailscale Access](./zero-server-tailscale.en.md).
- **Install as Desktop / Phone App (PWA)**:
  - **Computer**: Click **Install** in the sidebar or search "Install" in `⌘K` / `Ctrl+K` (Safari on macOS: **File → Add to Dock**).
  - **Phone**: Enable managed LAN HTTPS in **Devices** on a trusted host and click **Install on computer / phone** to scan the QR code (switch from in-app browsers to your system browser). On iPhone, install the Safari profile, [enable full trust](https://support.apple.com/en-us/102390) in **General → About → Certificate Trust Settings**, and **Add to Home Screen**. On Android, import the `.crt` (or `.cer`) CA certificate, restart the browser, and choose **Install app**. Temporary QR links expire after 180 seconds; run `pier expose lan ca` to inspect or export the root CA.
- **Mobile Navigation**: Session list is the root page (long-press rows for actions; bottom bar switches Console / Search / More). The 52 px detail header houses Back, title/status, Tools (3-column bottom sheet), and **⋯** (including **Outline** jump-to-prompt).
- **Zero-Config Showcase**: Visit `/examples/` anytime to try Console and Mesh with simulated multi-device sessions.

---

## 2. Minimalist Rail, Right Workbench & `@session` Mentions

- **Minimalist Left Rail**: Keeps **Console** plus up to 3 primary plugin views (e.g. `@ai-pier/plugin-cron` Automations) up front; secondary views (e.g. `@ai-pier/plugin-usage`) tuck neatly under **More** and the **`⌘K` / `Ctrl+K`** Command Palette.
- **Unified Right Workbench (`PierSidePane`)**: Click **Tools** to dock session plugins (Terminal, Files, Git, Browser Preview, Remote Screen), drag the divider to resize, and attach logs, code quotes, or screenshots straight to your draft.
- **First-Class `@session` Mentions**:
  - Type `@` or click the `@` button in any composer or New Session modal — candidates prioritize same Matter, same directory, running status, and same device;
  - Drafts and bubbles render crisp `@SessionTitle` chips; click any chip to peek live output in a side drawer;
  - Same-device or MCP-enabled targets receive a lightweight pure reference (zero token bloat); cross-device non-MCP targets automatically get a concise latest-conclusion digest. Override explicitly via `--mention <id[:auto|reference|summary]>`. Share guests are blocked (`403`).
- **Full-Text Cross-Session Message Search & Large-Scale Sidebar Virtualization**:
  - Both the sidebar search bar and the **`⌘K` / `Ctrl+K`** Command Palette display highlighted **Message Matches** snippets (plain-text `snippet` + UTF-16 `matchRanges`, backed by debouncing, `AbortController`, client-side LRU caching, IME composition guards, stale-response suppression, and `useDeferredValue`); grouped sidebar mode uses unified visible-row virtualization (mounting ≤ 150 DOM rows even across 2,500+ sessions) with `O(P+M)` optimistic reconciliation. Clicking any match jumps directly to that historical message, auto-loading earlier turns if it lies beyond the initial viewport window.
  - A dedicated local `search.sqlite` (lossless auto-migrated schema v3 with `auto_vacuum = INCREMENTAL`; paired with schema v18 on PostgreSQL Hubs) uses Node 24 built-in `node:sqlite` FTS5 `trigram` tokenizer for arbitrary CJK/Latin substring and multi-term `AND` queries, with a recency-bucketed early-stop scan for 1–2 char short terms across >200 visible sessions matching PostgreSQL Top-20 and 4,000-row parity. Only visible `user` and `assistant` prose is indexed (stripping tool, system, thinking, base64 blobs, long diffs, fenced code blocks over 1,024 chars, and generic `<pier-*>` envelopes; bounded to 4,000 chars per message and 400 messages per session with Head+Tail retention preserving the earliest 5 user prompts). Writes use full-cycle per-session single-flight indexing, cross-instance monotonic `indexVersion` CAS locks, persisted `coverage` (`full` / `tail`) protection for earlier history, message-level incremental diff upserts, bounded 200-turn local backfill using internal `bypassCache + proseOnly` streaming hints that never pollute hot runtime LRU caches (yielding 2s to foreground searches), and periodic `FTS5 optimize` + `WAL TRUNCATE` compaction while enforcing multi-tenant visible-session ACLs and `403` isolation for share guests.
- **Live Direct-Insert / Queue Dual-Mode Toggle & Queue Steering**:
  - While a session is running, the composer exposes an interactive delivery switcher: runtimes advertising `steerableTurnId` (e.g. Codex, Agy App) toggle cleanly between **Direct Insert ↔ Queue**; interruptible-only runtimes default to **Queue** with a one-shot **Interrupt & Insert** toggle (backed by atomic `sendNowIfBusy`, auto-resetting after settlement to avoid accidental interrupts). Queued entries in the queue bar also offer one-click **Direct Insert / Interrupt & Insert / Send Now** actions carrying explicit turn-scoped `intent` (`direct` / `steer(turnId)` / `interrupt(turnId)`, rejecting turn drift with `409`), error banners remain visible even when the queue bar is collapsed, and password share guests are blocked with `403`.
- **Unified Cross-Device Read Cursors & Event-Driven SSE**:
  - Core persists monotonic per-principal read watermarks (`/api/sessions/read-cursors`) and broadcasts `session.read_cursors.updated` over event-driven SSE streams (automatically chunked within UTF-8 `6,500B` limits on PostgreSQL with per-principal burst coalescing), keeping unread badges consistent across the sidebar, main console (`useSessionReadCursorSync`), and fullscreen plugin views. `PierWebState.consoleActive` distinguishes the active console from fullscreen plugin views or mobile overlays so background views never mark sessions read prematurely.

> See how standalone sessions stay strictly 0-byte injected in [Zero-Intrusion Philosophy & Control-Plane Mechanics](./zero-intrusion.en.md).

---

## 3. Creating, Continuing, Renaming & Timeline Ergonomics

- **New & Follow-Up Sessions**: Click **New** to browse auto-discovered directories and configure Runtime, Provider gateway, live upstream Model, reasoning effort, and permission mode in one unified panel. Attach up to 4 images per message (4 MiB each, 8 MiB total; drafts persist per session).
- **Default Dispatch Permission (Unified Opt-In, Zero Silent Escalation)**: Workspaces start on **Runtime default** (`unset`) and **never silently enable `full-access`**. Both the console header banner and the **New Matter** form explicitly explain that **enabling `full-access` is strongly recommended** to unlock maximum value from hands-free multi-agent dispatch (otherwise sessions keep each runtime's original default and commands may pause in `waiting-approval`); admins can opt in with one click, dismiss to keep defaults, or change tiers anytime in **Settings → Workspace**.
- **Rename Sessions**: Choose **⋯ → Rename session** (up to 160 chars) or reset to default without changing the public session ID. CLI: `pier create --agent codex --cwd "$PWD" --title "Release review" --text "..."` / `pier rename "$SESSION_ID" "Final review"` / `pier rename "$SESSION_ID" --reset`.
- **Native Runtime Ownership**: Claude Code sessions open in another terminal show read-only until that client exits; Codex sessions support `read-only`, `ask`, `auto`, and `full-access` modes, live `turn/steer`, interruption, and native approval cards when write ownership is confirmed.
- **Long-Thread Reading**: Scrolling up auto-loads earlier history with zero-jump anchoring; multiple `phase: 'final_answer'` replies within one `turnId` split into top-level bubbles while `commentary` stays folded under work steps. Supports sandboxed HTML previews and interactive cards.

---

## 4. Model Providers & Proxy API Gateways (Native ↔ Proxy)

Beyond native CLI authentication, Pier manages **ProviderProfiles** for switching between native launch and local/remote proxy gateways (**Claude Code** & **Codex CLI**):

1. **Pluggable Extensions & Dual-Protocol Templates**: Install `ProviderExtension` v1 packages via `pier provider extension add <pkg|path>` (dynamic `resolveCredentials`, upstream `listModels`, cross-protocol `translators`), or use built-in dual-protocol templates in **Gateways** for **Magpie** (`127.0.0.1:3425`), **CLIProxyAPI** (`127.0.0.1:8317`), **LiteLLM** (`127.0.0.1:4000`), or a custom endpoint — verified against upstream `/models` before saving.
2. **Per-Protocol Default Gateway**: Star any gateway (or run `pier provider default <id>`) to route new sessions for that `wireApi` without ever hijacking existing native sessions; clear anytime (`pier provider default --clear`).
3. **Fork-on-Switch Confirmation**: Switching providers on an existing session prompts to fork a new thread while leaving the original history untouched (`409 fork_required` on in-place API overrides).
4. **Zero Native Config Mutation & Protocol Fidelity**: Proxy settings inject per child process only — never modifying `~/.codex/config.toml` or `~/.claude/settings.json`. Gateways can declare `capabilities.remoteCompaction: 'v2'` for strict passthrough to compatible runtimes (stripped fail-closed across protocol translators) while keeping native launches 100% untouched.

---

## 5. Unified Usage & Observability Dashboard, Single-Session Sharing & Embedding

- **Unified Usage + Quota + Weekly Performance & Cache Observability**: With `@ai-pier/plugin-usage` enabled, open **More → Usage** (or `⌘K`) for a single dashboard uniting a high-density per-device **Quota HUD** (compact 2-column window grid with zero-ellipsis short labels on 390px mobile, muted `disabled` window states, remaining bars, reset countdowns, and 3-column desktop scaling), **Usage Analytics** (with CSV/JSON export), and **Weekly Performance & Cache Observability** (Monday-aligned weekly cache hit rate trends, average total vs. uncached input per call, and 7-day cross-channel `channel × runtime × model` efficiency comparisons with `low_cache_hit`, `cache_drop`, and `uncached_input_spike` flags). Also accessible via `pier usage observability` and the deferred `usage_observability` MCP tool.
- **Single-Session Password Sharing**: Choose **⋯ → Share** inside any session, pick **Read-Only (default)** or **Allow Reply** (host approvals always disabled), set expiration (`24h` / `7d` / `Never`) and password (≥ 6 chars), and share `/share/<id>`. Guests see an isolated single-session view with redacted `cwd`; rotate or revoke anytime via the dialog or `pier share`.
- **Reusable Components**: Embed `MessageFlow` in React 19 or Vue 3 (live Vue preview at `/vue/#session=<id>`), or build custom UIs with headless `selectExchanges` — see [Architecture & Embedding](./architecture.md).

---

## 6. Environment Configuration

| Variable                                                | Default & Purpose                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `PIER_PORT`                                             | `4477` — HTTP/WSS daemon port shared by server and local CLI                         |
| `PIER_PROJECTS`                                         | Unset (full user scope), or JSON array of allowed absolute directory roots           |
| `PIER_STATE_DIR`                                        | `$XDG_STATE_HOME/ai-pier` or `~/.local/state/ai-pier`                                |
| `PIER_RUNTIME_CONFIG` / `PIER_PLUGINS_CONFIG`           | Paths to `runtimes.json` and `plugins.json` (`PierPlugin v1`)                        |
| `PIER_PROVIDERS_CONFIG` / `PIER_PROVIDER_EXTENSIONS`    | Paths to `providers.json` (`0600`) and `provider-extensions.json`                    |
| `PIER_CLI_EXTENSIONS`                                   | Path to `cli-extensions.json` (`pier extension`)                                     |
| `PIER_PUBLIC_BASE_PATH` / `PIER_TRUST_FORWARDED_PREFIX` | Reverse-proxy subpath prefix (e.g. `/pier-hub`) and forwarded header trust (`false`) |
| `PIER_PUBLIC_CERT`                                      | PEM certificate path when pairing through a self-signed HTTPS proxy                  |
| `PIER_LOG_LEVEL`                                        | `info` (set `debug` for catalog counts and diagnostics)                              |
| `CODEX_HOME` / `PIER_CLAUDE_HOME`                       | Native profile directories (`~/.codex`, `CLAUDE_CONFIG_DIR` / `~/.claude`)           |
