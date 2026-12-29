---
name: ai-pier
description: >-
  Operate and orchestrate multi-device coding-agent sessions with the AI Pier CLI (`pier`) and MCP tools.
  Use when the user asks to discover, read, follow up on, mention (`@session`), wait for, create, fork, share,
  or group sessions across local and paired remote machines (Codex, Claude Code, Agy CLI/App), or to manage
  optional plugins, proxy providers, runtimes, or Tailscale zero-server exposure.
---

# AI Pier CLI & Multi-Device Session Orchestration

Use `pier` to discover, inspect, coordinate, and organize native Agent sessions across paired machines without modifying native agent storage or polluting standalone sessions.

All `pier` subcommands print structured JSON to `stdout` (diagnostic hints go to `stderr`), and every Core command (as well as root `pier --json <cmd>`) accepts `--json` idempotently without failing.

## 1. Quick Orientation & Environment

Before running commands against a custom port or state directory, check whether the user or environment sets `PIER_PORT` (default `4477`) and `PIER_STATE_DIR` (default `~/.local/state/ai-pier`).

```sh
pier status [--json]            # Daemon running state, PID, role (hub/node), paired devices, tailscaleOrigin, pluginIssues
pier status --fast [--json]     # Fast local status via GET /api/daemon/status only (no tailscale subprocess or full catalog read)
pier doctor                     # Registered runtimes (canCreate), session counts per runtime, source issues & pluginIssues
pier doctor report [--session "$SESSION_ID"] [--request-id "$OP_ID"] [--out ./diag.json] [--json] # Export redacted diagnostics bundle (0600, no transcript text)
pier workspace-devices          # Online devices across hub + nodes and each device's creationAgents
pier quota [--refresh] [--json] # Inspect local/cross-device account quota windows (provided by usage plugin)
```

For embedded Electron desktop hosts or frequent local health checks, prefer HTTP `GET /api/daemon/status` with the local Bearer token (or `client.daemonStatus()` via `@ai-pier/sdk/local`) for ~1–2 ms in-memory status with zero process overhead, or `pier status --fast` from shell scripts.

If `pier` is not in `PATH` inside a repo checkout, substitute `pnpm pier` or `node apps/daemon/src/cli.ts`.

## 2. Discover, Read, Message & Wait (Never Poll in a Loop)

- **List, search, or instantly resolve a single session**:
  ```sh
  pier list [--agent codex] [--cwd "$PWD"] [--limit 20]         # Catalog: { sessions: [{ id, agent, nativeId, title, cwd, updatedAt, activity, device? }], issues }
  pier find --workspace "keyword"                               # Search across hub + all paired devices
  pier find --workspace --device "$DEVICE_ID" --agent codex --cwd "$PWD" "topic"
  pier resolve --agent codex --native-id "$NATIVE_ID"           # Resolve 1 native session directly into local catalog & Hub (no full disk scan)
  pier resolve --agent codex --hint key=val --no-sync           # Resolve via adapter hint without pushing to Hub
  ```
- **Read compact recent turns** (preferred over raw transcript dumps):
  ```sh
  pier read "$SESSION_ID" --turns 2   # --tail <n> is a compatible alias for --turns <n>
  # JSON shape: { changed, revision, conversation: { session: { id, title, activity, updatedAt }, exchanges: [{ id, turnId, turnStatus, messages: [{ role, text, presentation? }] }], hasEarlier } }
  ```
- **Send a message (with idempotent UUID & optional `@session` mentions)**:
  ```sh
  OP_ID=$(node -e 'console.log(crypto.randomUUID())')
  pier send "$SESSION_ID" --text "Cross-check with @PeerSession" --mention "$PEER_SESSION_ID" --request-id "$OP_ID"
  # --mention accepts <sessionId>[:auto|reference|summary] and may be repeated.
  pier trace "$OP_ID"   # Check delivery receipt if a network call was interrupted
  ```
- **Wait for completion or stream live events WITHOUT polling**:
  ```sh
  pier wait "$SESSION_ID" --timeout 300               # Event-driven wait until idle / failed / interrupted / waiting-approval
  pier events [--session "$SESSION_ID"] [--after 0]   # Stream NDJSON native session events over SSE
  ```
- **Smart model & effort routing (`pier route`)**:
  ```sh
  pier route recommend --role review --risk medium [--cwd "$PWD"] [--json]
  pier route preference list [--scope workspace] [--json]       # `pier route pref` is a short alias for `pier route preference`
  pier route pref set --action prefer --role review --agent codex --effort high [--json]
  pier route pref delete "$RULE_ID" [--json]
  pier route pref reset [--scope workspace] [--json]
  pier route policy [--json]
  ```
- **Interrupt, handle approvals/questions, switch permissions & inspect models**:
  ```sh
  pier interrupt "$SESSION_ID" [--turn "$TURN_ID"] [--json]                           # Stop the active turn (auto-resolves interruptibleTurnId)
  pier approvals "$SESSION_ID" [--inspect [approvalId]] [--json]                      # List pending approvals/questions (--inspect probes runtime live)
  pier approve "$SESSION_ID" "$APPROVAL_ID" --decision accept|always|decline [--json] # Submit an approval decision
  pier answer "$SESSION_ID" "$QUESTION_ID" --answer "yes" [--item "$ITEM_ID"] [--json]# Answer a pending native question (or --answers-json / --skip)
  pier permission "$SESSION_ID" --list [--json]                                       # List allowed permission modes for a session
  pier permission "$SESSION_ID" auto [--json]                                         # Switch a session's live permission mode
  pier models [agent] [--session "$SESSION_ID"] [--provider "$PROVIDER_ID"] [--json]  # Inspect model IDs, efforts, and exhausted/resetsAt status
  pier attention [--restore [sessionId]] [--dismiss "$SESSION_ID"] [--json]           # Triage waiting-approval / waiting-input / failed sessions
  ```
- **Create, rename or fork a session**:

  ```sh
  pier create --agent codex --cwd "$PWD" --title "Issue triage" --text "Investigate the issue"
  pier rename "$SESSION_ID" "Reproduction steps"
  pier rename "$SESSION_ID" --reset
  pier fork "$SESSION_ID" --provider gw --text "Continue on the gateway"
  pier fork "$SESSION_ID" --agent claude --text "Verify the reproduction steps"
  ```

  Use an optional display `title` (up to 160 characters) in MCP `workspace_session_create` alongside `deviceId`, `agent`, `cwd`, `text` and a UUID `requestId`. In the SDK use `client.create(agent, cwd, text, requestId, { title })` or `client.createWorkspaceSession({ deviceId, agent, cwd, text, requestId, title })`. Use `client.renameSession(sessionId, title)` to rename or pass `null` to restore the runtime title. In the workspace use **⋯ → Rename session → Reset to default**. Keep using the public ID after a rename.

  For a native fork, stdio MCP accepts `session_fork({ sessionId, requestId, text, settings: { provider, model } })`. To change runtimes, use CLI `--agent` or the HTTP agent tool `session_fork` with a different top-level `agent`. The stdio tool omits this field. Supply any essential instructions in `text` because the handoff includes only source identity, title and a short latest-reply excerpt.

  With Matters enabled, a successor inherits the source matter and open delegations. A successor coordinator takes over and the original remains a member. Treat `idle` with pending background work as waiting. Review each distinct child output once, even if completion events repeat.

### Cross-session messages and replies

Use the sender’s full public workspace session ID as `--from` (MCP `session_send.fromSessionId`). Choose `--reply-mode` (MCP `replyMode`) according to who will collect the result.

```sh
pier send "$TARGET_ID" --as-agent --from "$MY_ID" --reply-mode send-back --text "Please review the patch"
```

- **`send-back`** (`--reply-back`) requests one reply to a different, known sender. On receipt of a `<pier-peer-message>` with this mode, finish the work, then call `session_send` once with `sessionId` set to the header’s `fromSessionId`, a fresh `requestId`, the result as `text` and `replyMode: "none"`. The CLI equivalent is `pier send "$FROM_SESSION_ID" --as-agent --reply-mode none --text "$RESULT"`. Use your own ID for the return message’s `--from` when known.
- **`caller-waits`** is the default with a sender ID. The caller runs `session_wait` then `session_read` (CLI `pier wait` then `pier read`). Answer in the receiving session only.
- **`none`** marks a one-way notice or receipt. Never automatically send another reply.

`--from` and `--reply-mode` imply `--as-agent`. Only use a verified session ID. Session-bound Pier MCP and agent CLI calls can use `PIER_SESSION_ID` when provided by the runtime. Explicit IDs take precedence. On paired devices prefer the bound MCP tool for workspace routing. If the ID is unknown (for example, during creation), never guess from titles or directories. Without an ID or mode, the message stays plain. The header is routing information and grants no permissions.

## 3. Optional Official Plugins (`PierPlugin v1`)

Pier loads zero plugins by default. Install any subset of the **10 built-in official plugin aliases** (or any trusted npm package / tarball / ESM path) in one line, then reload the background daemon (`pier connect --restart`) if the plugin declares `server` or `web` capabilities:

```sh
pier plugin list
pier plugin add matters terminal preview files git screen cron usage notify sync
pier plugin enable <id> [--replace-conflicts] | pier plugin disable <id>
pier plugin remove <id>
pier plugin source list | pier plugin source add <url-or-github-shorthand> [--name <label>] [--kind community|internal|official]
pier plugin source remove <id-or-url> | pier plugin source refresh
pier connect --restart
```

| Alias      | Package                    | Key CLI / MCP / Skill                                                                                                                |
| ---------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `matters`  | `@ai-pier/plugin-matters`  | Recursive goals, shared memory, zero-friction bootstrap & delegation playbooks (standalone `pier-matters` Skill)                     |
| `terminal` | `@ai-pier/plugin-terminal` | Cross-device `xterm.js` PTY terminal (`pier terminal devices\|shells\|list\|open\|show\|send\|resize\|close`)                        |
| `preview`  | `@ai-pier/plugin-preview`  | Cross-device loopback Dev Server headless preview (`pier preview`, 5 `preview_*` MCP tools)                                          |
| `files`    | `@ai-pier/plugin-files`    | Cross-device sandboxed file tree/search/edit (`pier files`, `files_*` MCP, standalone `ai-pier-files` Skill)                         |
| `git`      | `@ai-pier/plugin-git`      | Cross-device Git diff review & local commit (`pier git`, `git_*` MCP, standalone `pier-git` Skill)                                   |
| `screen`   | `@ai-pier/plugin-screen`   | Cross-device loopback VNC/RFB 3.3–3.8 observer (`pier screen status`, standalone `pier-screen` Skill)                                |
| `cron`     | `@ai-pier/plugin-cron`     | 5-field Cron & one-shot scheduler (`pier cron`, 6 `cron_*` MCP tools, standalone `pier-cron` Skill)                                  |
| `usage`    | `@ai-pier/plugin-usage`    | Multi-channel & cross-device Token analytics & account quota (`pier usage`, `pier quota [--refresh]`, 3 `usage_*` MCP tools)         |
| `notify`   | `@ai-pier/plugin-notify`   | Proactive PWA Web Push & interactive cards (`pier notify`, read-only `notify_status` MCP)                                            |
| `sync`     | `@ai-pier/plugin-sync`     | Cross-device memory/skill/rule/MCP sync & rollback (`pier sync`, 2 read-only MCP: `sync_status`/`sync_plan_get`, writes via Web/CLI) |

Additional opt-in bundled official plugins (disabled by default — enable or disable directly when the user asks in natural language, never ask the user to hunt through Settings or type CLI commands):

- `succession` (`@ai-pier/plugin-succession`): Automatic coordinator retirement & clean next-generation cutover (`pier plugin add succession && pier connect --restart`; standalone `pier-succession` Skill).
- `world` (`@ai-pier/plugin-world`): **Pier World** 2.5D pixel simulation workspace (Cyber Foundry, Sunny Cafe & Farm, Ocean Ark skins; standalone `pier-world` Skill). When the user asks to enable/open/try Pier World (or the pixel game view), run `pier plugin add world && pier connect --restart` (bundled locally for instant offline install); when the user asks to turn it off, run `pier plugin disable world && pier connect --restart`; to switch skins, run `pier world skin <cyber|farm|raft>`.

Single-plugin startup failures are isolated automatically without crashing `pier serve`; check `pier status` / `pier doctor` (`pluginIssues`) or `GET /api/plugins/diagnostics`. Run `pier skill print` to read installed combined playbooks (and look for standalone skills `pier-matters`, `ai-pier-files`, `pier-git`, `pier-screen`, `pier-cron`, `pier-succession`, `pier-world`).

On CLI workspaces, administrators can also manage bundled plugins in **Plugins**. After changing the installed set, restart the daemon, refresh the browser and reconnect MCP. Plugin-specific settings are available under **Configure** when the active plugin provides them.

### Build a custom WorkspaceView ADE plugin

When the user asks to create a custom dashboard, themed view, or zero-backend `WorkspaceView` plugin, scaffold the standard 5-file template directly via CLI instead of hand-writing boilerplate:

```sh
pier plugin init <dir> --template workspace-view [--id <id>] [--title <title>] [--json]
cd <dir> && npm install && npm run build && pier plugin add ./ && pier restart --yes
```

Keep `--minify --define:process.env.NODE_ENV='"production"'` on the `esbuild` script and `flex-shrink: 0` on the `<PierLeadQuickDock>` wrapper for 390px narrow viewports. After restarting the daemon and refreshing the workbench, open the new view from the left rail (if all 3 primary left-rail slots are occupied, open it from the bottom-left **More / 更多** menu or via `⌘K`).

## 4. MCP vs. CLI Selection & Assisted Configuration

- Prefer available MCP tools for session operations.
- If your session does not have Pier MCP mounted, use the `pier` CLI directly in the shell.
- **Assisted Configuration (Agent-First)**: When the user asks to configure any plugin or workspace setting:
  1. **Verify host & device boundary first**: Run `pier status` to confirm that the local `pier` CLI targets the exact Hub/workspace intended by the user (`role: "hub"` for Hub-side configuration such as settings, plugins, providers, cron, notify, and sync). Never apply Hub-only configuration edits from an unintended paired remote Node.
  2. **Follow the plugin's playbook**: Read the relevant plugin's `SKILL.md` (via `pier skill print` or standalone skill) or run `pier <plugin> --help` / `pier settings --help` and apply changes via CLI. Never ask users to paste plaintext API keys, App Secrets, or one-time pairing codes into chat.
  3. **Confirm high-risk changes & provide a revert path**: Apply routine preferences directly and reply with a plain-language summary plus how to revert; ask for a one-sentence confirmation before high-risk changes (e.g. credential changes, destructive deletes, or relaxing default permissions to `full-access`).

## 5. Runtime, Multi-Device, Tailscale & Sharing Reference

> **Native Profile Guardrail**: Never isolate a user's existing native agent home directory (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `options.profile`) during installation. AI Pier injects proxy overrides per child process and never edits native `config.toml` or `settings.json`; pointing a runtime at an empty isolated profile hides all of the user's existing historical sessions.
>
> **Post-Install Cold Start**: After confirming existing sessions appear in `pier list`, proactively help the user organize 1 active project into their first Matter (`matters` plugin: create matter, attach recent related sessions, write initial shared memory, and bind a coordinator) rather than leaving them with a flat list of historical sessions.

```sh
# Runtimes, runtime broker lifecycle & background daemon
pier runtime list                                     # List registered local runtime extensions
pier runtime add codex claude agy-app [--upgrade]     # Install/register runtimes
pier runtime remove <id|pkg|path>                     # Remove a registered runtime extension
pier runtime status                                   # Inspect detached runtime broker, active sessions & pending reload blockers
pier runtime reload [--force]                         # Gracefully (or forcefully) reload drifted runtime broker without restarting the whole daemon
pier runtime stop [--force]                           # Stop idle (or active with --force) detached runtime broker process
pier connect [--restart]                              # Start or reload background daemon without unpairing
pier autostart status                                 # Linux systemd user unit, boot with linger or otherwise login
pier autostart enable|disable                         # Configure future starts without restarting the current daemon
pier restart --yes [--json]                           # Trigger managed daemon self-restart via HTTP API
pier upgrade [--target-version <version>] [--entry <path>] # Guarded CLI upgrade with automatic rollback on failed startup
pier auto-update status [--device "$DEVICE_ID"]       # Inspect local or paired remote node auto-update state & version
pier auto-update enable [--mode countdown|idle] [--countdown-sec 60] # Enable countdown (default) or idle-gated auto-update
pier auto-update defer [--minutes 60 | --skip]        # Snooze an active countdown or skip the pending version
pier auto-update check [--device "$DEVICE_ID"]        # Trigger immediate update check on local or paired remote node
pier auto-update apply [--device "$DEVICE_ID"] [--force] # Trigger safe update & restart on local or remote node
pier devices                                          # List hub + paired devices and online status
pier devices rename "$DEVICE_ID" "Workstation" [--json]
pier devices prune-offline [--days 7] --yes [--json]  # Remove offline devices older than N days
pier open --print                                     # One-time login link (forward port 4477 over SSH)

# Recovering from 409 `runtime_reload_required`:
# When `pier create` or `pier fork` returns 409 `runtime_reload_required`, a runtime extension changed while
# the detached runtime broker was still hosting older code. Do NOT blindly run `pier connect --restart` if
# other sessions are active:
#   1. Run `pier runtime status` to inspect `blockingSessions` and `blockingRuntimes`.
#   2. Once idle (or when `reloadRecommended: true`), run `pier runtime reload`.
#   3. Only after confirming active turns can be interrupted, run `pier runtime reload --force`.

# Built-in LAN HTTPS & Tailscale Serve personal HTTPS pairing
pier expose lan [--host <ip>] [--port <port>]         # Enable built-in LAN HTTPS + print pinned pair command
pier expose lan status | pier expose lan off
pier expose lan ca [--out ./ai-pier-root-ca.crt | --pem] [--json] # Export managed local LAN Root CA certificate
pier expose tailscale                                 # Enable Tailscale Serve HTTPS + print pair command
pier expose status | pier expose off
pier open --tailscale --print
pier pair-code [--origin https://pier.example] [--command | --json]
pier connect --hub https://pier.example --pair ABCD-EFGH [--pin <PIN>]

# Multi-Hub Uplink (keep local personal Hub while reporting to 0..N upstream Hubs with per-channel policy)
pier connect --keep-local-hub --hub https://hub.example --pair <CODE> [--access catalog_only|read_only_fork|coordinator_inbox|full] [--allow-session <SESSION_ID>] [--disallow-tool <NAME>] [--auth-command <CMD>] [--console-url <URL>]
pier uplink list
pier uplink add --hub https://hub.example (--pair <CODE> | --token <TOKEN> | --auth-command <CMD> | --invitation <LINK>) [--console-url <URL>] [--access catalog_only|read_only_fork|coordinator_inbox|full] [--allow-workspace <DIR>] [--exclude-workspace <DIR>] [--allow-session <SESSION_ID>] [--disallow-tool <NAME>] [--allow-auto-update] [--allow-plugins]
pier uplink update <UPLINK_ID> [--enable|--disable] [--console-url <URL>] [--access ...] [--allow-workspace <DIR>] [--exclude-workspace <DIR>] [--clear-workspaces] [--allow-session <SESSION_ID>] [--clear-allowed-sessions] [--disallow-tool <NAME>] [--clear-disallowed-tools] [--allow-auto-update true|false] [--allow-plugins true|false]
pier uplink remove <UPLINK_ID>

# Model providers, per-wireApi default gateways & one-command provider extensions
pier provider list
pier provider probe --wire-api openai-responses --base-url ... [--api-key-env <ENV>] # Dry-run connectivity & /models without saving
pier provider add <id> --wire-api openai-responses --base-url ... --verify [--default]
pier provider test <id>                               # Probe saved provider connectivity and models
pier provider models <id> [--refresh]                 # Fetch live available model catalog from a provider
pier provider default [providerId] [--clear [wireApi]] [--device <deviceId>] [--json]
pier provider extension add <npm-pkg|local.tgz|local-path> [--registry <url>] [--upgrade]
pier provider extension list | pier provider extension remove <id|pkg|path>

# Workspace global settings
pier settings get                                     # Read workspace defaults (e.g. defaultDispatchPermissionMode)
pier settings set --default-permission-mode ask       # full-access | auto | ask | read-only | unset

# Single-session password sharing & short-lived capability grants
pier share create "$SESSION_ID" --mode read-only --ttl 24
pier share list "$SESSION_ID" | pier share password "$SESSION_ID" "$SHARE_ID" --password <NEW_PW>
pier share revoke "$SESSION_ID" "$SHARE_ID"
pier grant create "$SESSION_ID" --mode read-only --ttl 3600 [--subject "ci-bot"]
pier grant list "$SESSION_ID" | pier grant revoke "$SESSION_ID" "$GRANT_ID"

# Self-discovery & installing this Skill for other Agents
pier skill print                                      # Print this SKILL.md (with version/plugin fingerprint) to stdout
pier skill status                                     # Check whether installed local Skill files match current CLI & plugins
pier skill sync                                       # Refresh already-installed core & detected-host plugin Skills without creating absent hosts
pier skill install [--target agents|claude|codex|all] # Install or refresh ~/.agents/skills/ai-pier/SKILL.md
```

## 6. Keeping this Skill up to date

Each generated `SKILL.md` embeds a compact fingerprint (`<!-- pier-skill: cli=<version> plugins=<id@ver,...> -->`). `pier plugin add`, `pier plugin remove`, and healthy daemon startup on the **default** `PIER_STATE_DIR` (when `PIER_DISABLE_AUTO_SKILL_SYNC` is not set) automatically reconcile already-installed local Skill files with zero writes when unchanged and without touching unmanaged hand-written Skills. Daemons started with a custom/isolated `PIER_STATE_DIR` never overwrite global `~/.agents/skills/` automatically unless explicit `PIER_SKILL_ROOTS` or manual `pier skill sync` is invoked.

When you upgrade `@ai-pier/cli`, add/remove plugins, or notice command flags differ from this playbook:

1. Run `pier skill status` to compare installed Skill fingerprints against the current CLI version and active plugins.
2. Run `pier skill sync` to refresh only already-installed/detected host Skill directories, or `pier skill install --target all` to install across all standard host roots (or `pier skill print` to read without writing).
