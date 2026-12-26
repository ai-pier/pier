# CLI, MCP & HTTP API Reference

**English** · [简体中文](./api.md) · [Quick Start](../examples/README.md) · [Plugins](./plugins.en.md) · [Architecture](./architecture.md)

**One unified protocol across terminal CLI, Agent MCP tools, and HTTP/SSE.** Core loads zero plugins by default (7 read / 16 read-write MCP tools); installing official plugins such as `matters` and running `pier connect --restart` extends it automatically (9 read / 26 read-write with Matters; see [PierPlugin v1](./plugins.en.md)).

| Surface              | Best For                                                                  | Entry Point                                                          |
| -------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **CLI (`pier`)**     | Local/SSH inspection, multi-device pairing, plugin & share management     | Run `pier <cmd>` globally (or `pnpm pier <cmd>` inside the monorepo) |
| **MCP (`pier mcp`)** | Cross-machine discovery, reading, image handoff & dispatch for Agents     | Register stdio server `pier mcp --access read-write`                 |
| **HTTP / SSE**       | Custom web apps, orchestrators, or BFFs (`Authorization: Bearer <token>`) | Call `/api/*` directly or use typed `@ai-pier/sdk`                   |

## CLI Reference

### Discovery, Reading & Messaging

```sh
# Check local runtimes, session counts, and source issues
pier doctor

# Find sessions locally or across all paired workspace devices
pier find --agent codex
pier workspace-devices
pier find --workspace --device "$DEVICE_ID" "gateway"

# Read recent turns and send an idempotent follow-up
pier read "$SESSION_ID" --turns 2
OP_ID=$(node -e 'console.log(crypto.randomUUID())')
printf '%s' 'Summarize the latest status in one sentence.' | pier send "$SESSION_ID" --request-id "$OP_ID"
pier trace "$OP_ID"

# Attach native @session mentions on send, create, or fork (repeatable; :auto | :reference | :summary)
pier send "$SESSION_ID" --text "Cross-check against @Investigation" --mention "$OTHER_SESSION_ID"
pier send "$SESSION_ID" --text "Include remote digest" --mention "$OTHER_SESSION_ID:summary"

# Event-driven wait until the session reaches a terminal or approval state (no polling)
pier wait "$SESSION_ID" --timeout 300

# Stream real-time NDJSON events (optionally scoped to one session)
pier events --session "$SESSION_ID" --after 42
```

### Cross-session requests and receipts

```sh
pier send "$TARGET_ID" --as-agent --from "$MY_ID" --reply-mode send-back --text "Please check the result"
```

The HTTP messages endpoint, MCP `session_send` and SDK `client.send(targetId, text, requestId, { actor: 'agent', fromSessionId, replyMode })` accept optional `fromSessionId` and `replyMode` fields. Both `--from` and `--reply-mode` imply `--as-agent`. Setting either field directly over HTTP requires administrator access. Ordinary human messages are unchanged.

| `replyMode`    | How to handle an incoming `<pier-peer-message>`                                                                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send-back`    | Requires a sender ID distinct from the target. Send the result once with `session_send`, using the header’s `fromSessionId` as the destination `sessionId`, a new `requestId` and `replyMode: "none"`. The CLI equivalent is `pier send "$FROM_SESSION_ID" --as-agent --reply-mode none --text "$RESULT"`. |
| `caller-waits` | Default with a sender ID. The caller runs `session_wait` and `session_read`. Answer in the receiving session only.                                                                                                                                                                                         |
| `none`         | One-way notice or receipt. Never reply automatically, to prevent loops.                                                                                                                                                                                                                                    |

`--reply-back` is shorthand for `--reply-mode send-back`. An explicit public workspace ID takes precedence. Bound Pier MCP and agent CLI calls can use `PIER_SESSION_ID` when available. On paired devices prefer the bound MCP tool so the hub can translate the local ID. Creation and fork may lack an ID. Never guess one. With neither field, messages stay plain.

Send plain text and structured fields. The daemon supplies the title, runtime and device name from its catalog, retaining just the ID and mode if lookup fails. Sender metadata guides routing and conveys no authority. The header can coexist with trailing `<pier-mentions>`. Web, React and Vue show a sender badge. Hosts can implement `onPreviewSession(id)` to open the source.

### Single-Session Password Sharing

```sh
# Create a password-protected share (omitting --password auto-generates a 12-char password)
pier share create "$SESSION_ID" --mode read-only --ttl 24 --origin https://pier.example

# List active shares for a session
pier share list "$SESSION_ID"

# Rotate password (immediately invalidates existing guest tokens)
pier share password "$SESSION_ID" "$SHARE_ID" --password "new-secret-pass"

# Revoke share immediately
pier share revoke "$SESSION_ID" "$SHARE_ID"
```

### Model Providers (Native / Proxy Gateways) & Fork Switching

```sh
# Create a local or cross-device session directly from CLI (with optional provider/model/MCP)
pier create --agent codex --cwd "$PWD" --title "Release review" --provider local-gateway --model gpt-5.4 --text "Start investigation"

# Probe an unsaved gateway draft, or register with --verify before saving
pier provider probe --wire-api openai-responses --base-url http://127.0.0.1:4000/v1 --api-key-env LOCAL_GATEWAY_API_KEY
pier provider add local-gateway \
  --label "Local Gateway" \
  --wire-api openai-responses \
  --base-url http://127.0.0.1:4000/v1 \
  --api-key-env LOCAL_GATEWAY_API_KEY \
  --verify [--default]

# View, star, or clear per-wireApi default gateways (auto-applied to new sessions; never hijacks native threads)
pier provider default [providerId] [--clear [wireApi]] [--device <deviceId>] [--json]

# List providers (native, extension-managed, and custom), probe, fetch live upstream models, or remove a custom gateway
pier provider list
pier provider test local-gateway
pier provider models local-gateway --refresh
pier provider remove local-gateway

# Manage pluggable gateway extensions (provider-extensions.json; supports npm packages, --registry, --upgrade, local .tgz, or local paths) and CLI command extensions (cli-extensions.json)
pier provider extension add @acme/provider-gateway --registry https://registry.example.com
pier provider extension add @acme/provider-gateway --upgrade
pier provider extension add ./acme-provider-gateway-1.0.0.tgz
pier provider extension add /abs/path/to/gateway-ext.mjs --options '{"tenant":"team-a"}'
pier provider extension list
pier provider extension remove @acme/provider-gateway   # Also accepts extension ID or module path
pier extension add /abs/path/to/my-cli-ext.mjs --options '{"env":"dev"}'
pier extension list
pier extension remove /abs/path/to/my-cli-ext.mjs

# Switch provider on an existing session by forking into a new session (leaves the original untouched)
pier fork "$SESSION_ID" --provider local-gateway
pier fork "$SESSION_ID" --agent claude --text "Review the latest changes"
pier fork "$CLAUDE_SESSION_ID" --provider anthropic-proxy --text "Continue on the proxy gateway"
```

### Workspace Access, Runtime Setup, One-Command Connect & Grants

```sh
pier runtime add codex claude agy-app    # Install & register local runtimes (agy-app needs local/desktop Sidecar)
pier runtime list                        # List registered local runtimes
pier runtime remove codex                # Remove a registered runtime
pier connect [--restart]                 # Start or reload background daemon (keeps existing pairing)
pier start                               # Start foreground workspace (use --no-open in SSH)
pier open --print                        # Print loopback login link (forward port 4477 first over SSH)
pier open --origin https://... --print   # Print a 10-minute one-time login link
pier open --tailscale --print            # Print a 10-minute login link using detected Tailscale HTTPS origin
pier password                            # Print the auto-generated workspace password
pier expose tailscale [--https-port 8443] [--force] [--no-start] [--no-pair-code]  # Expose local Hub via Tailscale Serve private HTTPS
pier expose status                       # Inspect Tailscale login, HTTPS cert, and Serve exposure status
pier expose off [--https-port 8443]      # Disable only Pier's Tailscale Serve HTTPS port
pier pair-code [--origin https://...]    # Generate a short pairing code (auto-detects Tailscale HTTPS if --origin omitted)
pier connect --hub https://... --pair ABCD-EFGH  # Start background node daemon & pair in one step
pier status                              # Check background node connection, health & detected tailscaleOrigin
pier disconnect --stop                   # Unpair and stop the background daemon
pier invite-device [--origin https://...]  # Create a one-time pairing link (auto-detects Tailscale HTTPS if --origin omitted)
pier join                                # Read a pairing link from stdin and join a hub
pier devices                             # List paired devices and live online status
pier revoke-device <deviceId>            # Remove a paired device from the hub
pier grant create "$SESSION_ID" --mode read-only --ttl 3600  # Mint passwordless single-session grant
pier grant list "$SESSION_ID"
pier grant revoke "$SESSION_ID" "$GRANT_ID"

# Recursive Matters, inherited memory & multi-coordinator delegation (see docs/matters.en.md; requires pier plugin add matters)
pier matter start "AI Pier" [--session "$SELF_ID" | --prompt "Opening goal"] [--memory "Initial memory"] [--parent "$ROOT_ID"]
pier matter list [--parent root]
pier matter create "AI Pier" [--parent "$ROOT_ID"] [--summary "Goals"] [--max-auto-rounds 20] [--no-auto-wake]
pier matter update "$MATTER_ID" [--max-auto-rounds <n>] [--permission-mode <mode> | --clear-permission-mode] [--summary <text>]
pier matter show "$MATTER_ID" [--session <id>] [--query <text>] [--only-active] [--descendants]
pier matter note "$SESSION_ID" [--summary <text> | --clear-summary] [--tags <a,b> | --clear-tags] [--state active|done|archived]
pier matter dispatch "$MATTER_ID" --goal <text> [--supervisor <id>] [--agent <agent>] [--cwd <dir>] [--text <text> | --stdin] [--acceptance <text>] [--role member|coordinator] [--device <id>] [--provider <id>] [--model <model>] [--effort <effort>] [--permission-mode <mode>] [--mcp read|read-write] [--max-auto-rounds <n>] [--request-id <uuid>]
pier matter assign "$MATTER_ID" "$SESSION_ID" [--role member|coordinator] [--mode organize|collaborate]
pier matter unassign "$SESSION_ID"
pier matter memory "$MATTER_ID" [--set <key> --title <title> --content <text> | --delete <key>]
pier matter delegate "$MATTER_ID" "$SUPERVISOR_ID" "$CHILD_ID" --goal "Goal" [--acceptance "Criteria"]
pier matter escalate "$DELEGATION_ID" --reason "Needs sign-off" [--option "Option A" --option "Option B"]

# Agent Skill self-discovery & installation (for shell-capable agents)
pier skill print
pier skill path
pier skill install [--target agents|claude|codex|all]
```

---

### Matter coordination

1. Start with `matter_context` or `pier matter show`. Narrow a large roster with `onlyActive`, `query` and `includeDescendants`. Skip unrelated `fresh`, `done` and `archived` rows. Read only relevant `stale`, `unindexed` or matching sessions via `session_read` or `pier read`. After review or a milestone, share a short summary, tags and work state with other coordinators via `matter_session_note` or `pier matter note`.
2. **Every independent deliverable must use a formal Pier child via `matter_dispatch` or `pier matter dispatch`.** This includes development, investigation, multi-file edits, long tests and work needing visibility, intervention or acceptance. Never substitute a private runtime subagent (`invoke_subagent`, `Agent`, `spawn_agent`). Users and peers cannot see or take over those runs in the Matter. Reserve them for one-off, read-only lookups within one turn with no deliverable.
3. Pass your session ID as `supervisorSessionId` or `--supervisor` for callbacks and inheritance of runtime, directory, device and compatible settings. Switch only at the user's request or for a task-specific capability such as rigorous Codex/Claude review, image generation, multimodal interaction or execution on a remote `deviceId`. Check `workspace_devices` and `pier doctor` first. Use `session_send` or `pier send --as-agent` for coordinator updates so callbacks stay active.
4. Coordinators default to `collaborate`, ordinary member assignments to `organize` with no prompt injection. Explicit mode wins. Dispatched children collaborate.

`GET /api/matters/:matterId` accepts `query` (title, summary, tags, digest, cwd, session ID, Matter title), `onlyActive` and `includeDescendants` (1 or true). `rosterSummary` counts the scope before filtering except for `returned`. Running and approval come first, followed by active stale, unindexed and fresh work, then done and archived. Dirty means stale or active without a summary.

`PATCH /api/matters/sessions/:sessionId/index` accepts partial `summary` (500 characters, null or empty clears the watermark), `tags` (8 × 40, [] clears), `workState`, `indexedBy` and `indexedSessionUpdatedAt`. A nonempty summary snapshots the current catalog time unless supplied explicitly. Returns `{ binding, indexStatus, dirty }`. No model calls. The SDK exposes `getMatter(id, filters)` and `updateMatterSessionIndex(id, input)`.

`POST /api/matters/dispatch` accepts `matterId`, `goal`, `text` and optional overrides. Without a supervisor the CLI needs `--agent` and uses the working directory. CLI text defaults to the goal, MCP access to read-write. Changing runtime or device isolates settings, changing provider resets model and effort, changing model resets effort. Admin callers can send `actor: "agent"` to `POST /api/sessions/:id/messages`.

### Settings and plugin management

On CLI workspaces, the Web app provides dedicated **Settings** (`?view=settings`) and **Plugins** (`?view=plugins`) pages. Administrators can fetch the inventory of all 10 bundled official plugins and registered third-party plugins (including immediate pure CLI/Skill status, isolated startup failure details, and restart state) with `GET /api/plugin-management`, install or remove bundled official plugins with empty-body `POST /api/plugin-management/:id/install` or `/remove`, and inspect full runtime diagnostics with `GET /api/plugins/diagnostics`. See [PierPlugin v1](./plugins.en.md#discovery-and-authorization).

## MCP Tools

Register `pier mcp` as a stdio MCP server in your agent host. Pass `--access read` for read-only discovery, or `--access read-write` for cross-session messaging, image forwarding, and hierarchical session creation.

```json
{
  "command": "pier",
  "args": ["mcp", "--access", "read-write"]
}
```

| Tool                       | Access                | Purpose                                                                                                                                                                                                                                                                                |
| -------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `workspace_devices`        | `read` / `read-write` | List hub and paired nodes with `deviceId`, online state, `sessionCount`, and `creationAgents`. Supports `ifRevision`.                                                                                                                                                                  |
| `sessions_find`            | `read` / `read-write` | Search published sessions across devices by `query`, `deviceId`, `agent`, or `collaboration`. Paginated via `nextCursor`; supports `ifRevision`.                                                                                                                                       |
| `session_read`             | `read` / `read-write` | Read compact recent turns (`1..10`) and live activity from any authorized session. Supports `ifRevision`.                                                                                                                                                                              |
| `session_wait`             | `read` / `read-write` | Event-driven wait until a session reaches a target state (default: `idle`, `failed`, `interrupted`, or approval wait) — eliminates polling loops.                                                                                                                                      |
| `providers_list`           | `read` / `read-write` | List built-in `native`, extension-provided, and custom proxy gateways plus active per-`wireApi` `defaults` (never returns raw API keys).                                                                                                                                               |
| `provider_models`          | `read` / `read-write` | Fetch live upstream model catalog from `/models` (or extension `listModels()`), with optional `refresh: true`.                                                                                                                                                                         |
| `session_shares_list`      | `read` / `read-write` | List active single-session password shares for a session.                                                                                                                                                                                                                              |
| `matters_list`             | `read` / `read-write` | List recursive Matter groups (optionally filtered by `parentId`), coexisting side-by-side with standalone sessions.                                                                                                                                                                    |
| `matter_context`           | `read` / `read-write` | Pull-first snapshot of a Matter (or a session's bound Matter): ancestor chain, inherited + own memory, members, and delegations.                                                                                                                                                       |
| `session_send`             | `read-write`          | Deliver text, local images (`imagePaths`, up to 4 files forwarded across devices), `mentions`, optional `settings`, `fromSessionId` and `replyMode` to a target session with idempotent `requestId`.                                                                                   |
| `session_fork`             | `read-write`          | Use `sessionId`, UUID `requestId` and optional `settings.provider` or `settings.model`. Claude Code requires `text`. Only the HTTP tool accepts `agent` to switch runtimes.                                                                                                            |
| `workspace_session_create` | `read-write`          | Create with `deviceId`, `agent`, `cwd`, `text` and UUID `requestId`. Optional fields include `title` (up to 160 characters), `settings`, `mentions` and `pierMcp`.                                                                                                                     |
| `provider_probe`           | `read-write`          | Probe an existing `providerId` or an unsaved gateway draft (`wireApi` + `baseUrl`) for reachability, auth, and live `/models`.                                                                                                                                                         |
| `provider_upsert`          | `read-write`          | Add or update a custom proxy gateway (defaults to `verify: true` before writing `0600` `providers.json`; optional `setDefault: true                                                                                                                                                    | false`updates the`wireApi` default gateway). |
| `provider_remove`          | `read-write`          | Delete a custom proxy gateway (`native` and extension-managed providers are protected).                                                                                                                                                                                                |
| `session_share_create`     | `read-write`          | Create a password-protected single-session share (auto-generates a 12-char password when omitted).                                                                                                                                                                                     |
| `session_share_revoke`     | `read-write`          | Immediately revoke a single-session share link and invalidate its guest tokens.                                                                                                                                                                                                        |
| `operation_get`            | `read-write`          | Check durable send, creation, or fork status and native receipt by `requestId`.                                                                                                                                                                                                        |
| `matter_bootstrap`         | `read-write`          | One-step zero-friction Matter bootstrap: create a Matter, optionally seed initial shared memory, and either promote an existing session (`coordinatorSessionId`) or launch a fresh Lead (`prompt`).                                                                                    |
| `matter_create`            | `read-write`          | Create a root or nested sub-Matter with optional delegation policies (`defaultMaxAutoRounds`, `autoWakeSupervisors`).                                                                                                                                                                  |
| `matter_memory_upsert`     | `read-write`          | Upsert a keyed Markdown shared-memory entry inherited automatically by descendant Matters.                                                                                                                                                                                             |
| `matter_memory_delete`     | `read-write`          | Delete a stale keyed memory entry from a Matter.                                                                                                                                                                                                                                       |
| `matter_assign`            | `read-write`          | Assign an existing session to a Matter or update its `role` (`member`/`coordinator`) & `contextMode` (`organize`/`collaborate`). Standalone defaults to `member`/`organize`; moving an existing coordinator across Matters requires explicit `role` (`409 coordinator_role_required`). |
| `matter_session_note`      | `read-write`          | Patch one roster entry by sessionId.                                                                                                                                                                                                                                                   |
| `matter_dispatch`          | `read-write`          | Non-blocking child session spawn inside a Matter (supports cross-device creation and `childRole: "coordinator"` for recursive supervision) with automatic coalesced completion callbacks.                                                                                              |
| `matter_delegate`          | `read-write`          | Attach an existing session to a supervisor or update an existing delegation (`status: "completed"`, resume `paused-by-human`, reassign `supervisorSessionId`; DAG cycle-guarded).                                                                                                      |
| `matter_escalate`          | `read-write`          | Escalate blockers with structured options to the workspace `Needs Attention` queue (`toHuman: true`) or immediate parent supervisor (`toHuman: false`).                                                                                                                                |

---

## HTTP & SSE API

Authenticated requests send `Authorization: Bearer <token>`. Browser sessions redeem one-time links or sign in with the workspace password. Guest share tokens are issued by `POST /api/shares/:shareId/login` and strictly locked to one session by a server-side default-deny whitelist.

| Endpoint                                       | Auth                  | Purpose                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------- |
| `GET /api/sessions`                            | Owner                 | List catalog and source issues (`ETag` / `304`); hides `visibility: 'hidden'` sessions by default unless `?includeHidden=true` is passed (tenant-scoped).                                                                                                                                                     |
| `POST /api/sessions/status`                    | Owner                 | Batch lookup lightweight status (`activity`, `updatedAt`, `online`) for a list of `sessionIds`.                                                                                                                                                                                                               |
| `POST /api/sessions/refresh`                   | Owner                 | Trigger an immediate catalog reconciliation scan.                                                                                                                                                                                                                                                             |
| `GET /api/sessions/search`                     | Owner                 | Search catalog (`query`, `deviceId`, `agent`, `collaboration`, `limit`, `cursor`, `If-None-Match`).                                                                                                                                                                                                           |
| `GET /api/directories`                         | Owner                 | Discover accessible local directories (`?path=`) for the New Session directory picker.                                                                                                                                                                                                                        |
| `GET /api/attention/dismissals`                | Owner                 | Read persistent cross-device dismissed failure watermarks (`sessionId -> stamp`).                                                                                                                                                                                                                             |
| `POST /api/attention/dismiss`                  | Owner                 | Persist dismissal watermarks (`{ items: [{ sessionId, updatedAt }] }`, anchored to `activity.since`).                                                                                                                                                                                                         |
| `POST /api/attention/restore`                  | Owner                 | Restore dismissed failure alerts (`{ sessionIds? }`).                                                                                                                                                                                                                                                         |
| `GET /api/devices`                             | Owner                 | Return workspace role (`hub`/`node`), paired devices with `platform`/`nodeVersion`, and auto-detected `suggestedOrigin` (`PierWorkspace.suggestedOrigin`) when Tailscale Serve is active on a Hub.                                                                                                            |
| `POST /api/devices/pair-code`                  | Owner                 | Generate a short pairing code for `pier connect --pair <CODE>`.                                                                                                                                                                                                                                               |
| `POST /api/devices/pair-with-code`             | Owner (node)          | Redeem a short pairing code from a node against the target Hub.                                                                                                                                                                                                                                               |
| `DELETE /api/devices/offline`                  | Owner                 | Prune stale offline device records older than `?maxAgeDays=` (`0..365`).                                                                                                                                                                                                                                      |
| `POST /api/sessions`                           | Owner                 | Create a native session on the local device (supports `title`, `mentions`, `settings`, `pierMcp`, `maxPermissionMode`, `visibility`, `ephemeral`, `delegatedOwnerId`).                                                                                                                                        |
| `POST /api/workspace/sessions`                 | Owner                 | Create a native session on any online workspace device (supports `title`, `mentions`, `settings`, `pierMcp`).                                                                                                                                                                                                 |
| `GET /api/workspace/devices`                   | Owner                 | List workspace devices, online status, session counts, and `creationAgents`.                                                                                                                                                                                                                                  |
| `GET /api/plugins`                             | Owner                 | List installed plugins and browser assets (issues the `pier_assets` cookie when browser assets are present).                                                                                                                                                                                                  |
| `GET /api/plugins/diagnostics`                 | Admin only            | Return `{ loaded, failures }` listing loaded plugin IDs plus any isolated single-plugin startup/runtime failures and remediation hints.                                                                                                                                                                       |
| `GET /api/agent/tools?access=read`             | Owner                 | Discover plugin tools by access level.                                                                                                                                                                                                                                                                        |
| `POST /api/agent/tools/:toolName`              | Owner                 | Send the argument object. Plugin tools and routes require installation. Share guests are excluded.                                                                                                                                                                                                            |
| `POST /api/agent-tools`                        | Owner                 | Invoke any of the 16 core tools over HTTP (`{ tool, args }`); nodes forward automatically to the hub.                                                                                                                                                                                                         |
| `GET /api/matters/workspace`                   | Owner only            | Read Matters workspace snapshot (matters, bindings, delegations, memory counts; returns `404` when extension is disabled).                                                                                                                                                                                    |
| `POST /api/matters/bootstrap`                  | Owner only            | One-step Matter bootstrap: create a Matter, optionally seed initial shared memory, and promote an existing session or launch a new Coordinator.                                                                                                                                                               |
| `GET/POST /api/matters`                        | Owner only            | List or create arbitrary-depth Matters (cycle-guarded `409 matter_cycle`).                                                                                                                                                                                                                                    |
| `GET/PATCH/DELETE /api/matters/:matterId`      | Owner only            | Read Matter context + inherited memory, update metadata/parent/policy, or delete Matter (promotes children and returns sessions to standalone).                                                                                                                                                               |
| `GET /api/matters/sessions/:id/context`        | Owner only            | Inspect one session's Matter binding and supervising/supervised delegations.                                                                                                                                                                                                                                  |
| `PATCH /api/matters/sessions/:sessionId/index` | Owner only            | Update a roster note.                                                                                                                                                                                                                                                                                         |
| `POST /api/matters/:matterId/sessions`         | Owner only            | Assign session role (`member`/`coordinator`) & mode (`organize`/`collaborate`; moving an existing coordinator across Matters without `role` returns `409 coordinator_role_required`); `DELETE /api/matters/sessions/:id` returns session to standalone.                                                       |
| `GET/PUT/DELETE /api/matters/:matterId/memory` | Owner only            | Read effective inherited memory, upsert (`PUT`), or remove (`DELETE /:key`) keyed shared memory entries.                                                                                                                                                                                                      |
| `GET/POST /api/matters/delegations`            | Owner only            | List or create recursive delegations (`409 delegation_cycle`); paired with `POST /api/matters/dispatch`, `PATCH/DELETE /api/matters/delegations/:id`, and `POST .../escalate`.                                                                                                                                |
| `GET /api/sessions/:id`                        | Owner · Guest\*       | Read session detail (`?turns=N&toolBodies=on-demand`). Sanitized for guest tokens.                                                                                                                                                                                                                            |
| `PATCH /api/sessions/:id`                      | Workspace access      | Set a display title with `{ "title": "Review" }` or restore the runtime title with `{ "title": null }`. Shared links cannot rename sessions.                                                                                                                                                                  |
| `GET /api/sessions/:id/conversation`           | Owner · Guest\*       | Read compact conversation (`?turns=N`, `ETag` / `304`). Sanitized for guest tokens.                                                                                                                                                                                                                           |
| `GET /api/sessions/:id/history`                | Owner · Guest\*       | Load earlier turns (`?before=<cursor>&turns=N&toolBodies=on-demand`).                                                                                                                                                                                                                                         |
| `GET /api/sessions/:id/tool-body`              | Owner · Guest\*       | Lazily fetch an individual tool payload (`?turnId&itemId&revision`).                                                                                                                                                                                                                                          |
| `GET /api/sessions/:id/live`                   | Owner · Guest\*       | Read live streaming deltas and source version.                                                                                                                                                                                                                                                                |
| `GET /api/sessions/:id/images/:key`            | Owner · Guest\*       | Fetch authorized raster image (`?size=thumb                                                                                                                                                                                                                                                                   | full`, transcoded WebP).                                                                                  |
| `GET /api/sessions/:id/visualizations/:key`    | Owner · Guest\*       | Fetch authorized HTML visualization fragment.                                                                                                                                                                                                                                                                 |
| `GET /api/sessions/:id/models`                 | Owner · Reply Guest\* | Read available models, reasoning efforts, and current selection.                                                                                                                                                                                                                                              |
| `GET /api/sessions/:id/permission-modes`       | Owner · Reply Guest\* | Read supported permission modes for the session's runtime.                                                                                                                                                                                                                                                    |
| `POST /api/sessions/:id/messages`              | Owner · Reply Guest\* | Send `{ text, requestId, images?, settings?, mentions?, fromSessionId?, replyMode? }` idempotently. In-place `provider` change returns `409 fork_required`; exceeding a locked `maxPermissionMode` returns `403 permission_locked` (omitted mode defaults to locked ceiling); guest `mentions` returns `403`. |
| `POST /api/sessions/:id/fork`                  | Owner · Fork-ReadOnly | Switch runtimes with a different `agent` or fork with optional `settings.provider` (supports `mentions`, `maxPermissionMode`, `visibility`, `ephemeral`, `delegatedOwnerId`; multi-tenant callers without `reply` can pass `fork-readonly` ACL to create a server-locked read-only fork).                     |
| `GET/POST/DELETE /api/sessions/:id/grants`     | Owner only            | Mint, list, or revoke passwordless single-session capability tokens for embedded UIs.                                                                                                                                                                                                                         |
| `GET /api/providers`                           | Owner only            | List built-in `native`, extension-provided (`provider-extensions.json`), and custom gateways (supports `?agent=`, `?wireApi=`, `?deviceId=`; never exposes raw API keys).                                                                                                                                     |
| `GET /api/providers/defaults`                  | Owner only            | Read per-`wireApi` default gateways `{ defaults }` (supports `?deviceId=` for paired remote machines).                                                                                                                                                                                                        |
| `PUT /api/providers/defaults/:wireApi`         | Admin only            | Set or clear the default model gateway for a `wireApi` (`{ providerId: string                                                                                                                                                                                                                                 | null }`, supports `?deviceId=`; auto-applied to new sessions without hijacking existing native sessions). |
| `POST /api/providers/probe`                    | Owner only            | Validate an unsaved custom gateway draft (reachability, auth, and live upstream `/models` discovery) before saving.                                                                                                                                                                                           |
| `GET /api/providers/:providerId/models`        | Owner only            | Fetch the live model catalog from upstream `/models` (or extension `listModels()`, with optional `?refresh=1`).                                                                                                                                                                                               |
| `PUT /api/providers/:providerId`               | Owner only            | Upsert a custom proxy gateway (`label`, `wireApi`, `baseUrl`, `defaultModel?`, `models?`, `apiKeyEnv?`, `apiKey?`, `publicHeaders?`).                                                                                                                                                                         |
| `DELETE /api/providers/:providerId`            | Owner only            | Remove a custom proxy gateway (`native` and extension-managed providers cannot be deleted via HTTP).                                                                                                                                                                                                          |
| `POST /api/providers/:providerId/probe`        | Owner only            | Test a registered gateway's reachability, latency, and upstream `/models` discovery.                                                                                                                                                                                                                          |
| `POST /api/sessions/:id/interrupt`             | Owner · Reply Guest\* | Interrupt an active turn `{ turnId, requestId }`.                                                                                                                                                                                                                                                             |
| `POST /api/sessions/:id/approvals/inspect`     | Owner only            | Inspect pending native permission prompts on the origin runtime.                                                                                                                                                                                                                                              |
| `POST /api/sessions/:id/approvals/decision`    | Owner only            | Submit `{ key, decision, requestId }`. Choose an offered value from `accept`, `always` or `decline`.                                                                                                                                                                                                          |
| `POST /api/sessions/:id/questions/answer`      | Owner only            | Submit a native answer with `{ key, action: "submit", answers, requestId }`.                                                                                                                                                                                                                                  |
| `GET /api/operations/:requestId`               | Owner · Reply Guest\* | Query durable operation record (guests restricted to their shared session).                                                                                                                                                                                                                                   |
| `GET /api/sessions/:id/shares`                 | Owner only            | List active password-protected shares for a session.                                                                                                                                                                                                                                                          |
| `POST /api/sessions/:id/shares`                | Owner only            | Create a single-session share (`{ password, mode?: 'read-only'                                                                                                                                                                                                                                                | 'reply', ttlHours?: number                                                                                | null }`). |
| `PATCH /api/sessions/:id/shares/:shareId`      | Owner only            | Rotate share password and immediately revoke existing guest sessions.                                                                                                                                                                                                                                         |
| `DELETE /api/sessions/:id/shares/:shareId`     | Owner only            | Revoke a share immediately.                                                                                                                                                                                                                                                                                   |
| `GET /api/shares/:shareId/status`              | Public                | Check if a share link is active; returns `{ available, mode, expiresAt }` only.                                                                                                                                                                                                                               |
| `POST /api/shares/:shareId/login`              | Public                | Verify share password (rate-limited, CSRF-checked) and issue a single-session guest token.                                                                                                                                                                                                                    |
| `GET /share/:shareId`                          | Public                | Redirect (`302`) to `/#share=<shareId>`.                                                                                                                                                                                                                                                                      |
| `GET /api/events`                              | Owner · Guest\*       | SSE event stream (`Accept: text/event-stream`). Guests MUST pass `?session=<grantedSessionId>`.                                                                                                                                                                                                               |

During a turn, use `steerableTurnId` or `queueableTurnId` from session details to select a supported delivery mode. Include `delivery: { mode: "steer", turnId }` in `POST /api/sessions/:id/messages` to guide the current turn, or use `"queue"` for the native queue. Omit `settings` in both cases. A `queuedId` receipt confirms enqueueing. Read `queuedMessages` for pending input. If the turn changed, refresh before choosing a new delivery mode. Password share guests cannot use these modes.

Session details list live requests in `pendingQuestions`. Submit one request at a time. In `answers`, map each question `id` to an array of option values. For a write-in, send a single string in an array keyed by `customId ?? id`. Send `{ key, action: "skip", requestId }` only for `skip: "decline"`. Hide `local` requests locally and disable skipping for `none`. Refresh on `question_stale`. If delivery is uncertain, look up the operation by `requestId` before trying again.

### Multi-Tenant Permission Locks, Hidden Sessions, Cloud-Native Storage & Subpath Reverse Proxy (RFC-1 / 3 / 5 / 6)

- **Read-Only Fork & Immutable Permission Ceiling Lock (RFC-1)**: `HubSessionAction` (and `PluginSessionAction`) adds `'fork-readonly'`. Multi-tenant callers without `'reply'` access to a parent session can still be authorized for `'fork-readonly'` on `POST /api/sessions/:id/fork`, which creates a server-enforced read-only fork carrying an immutable **`maxPermissionMode`** ceiling lock (`POST /api/sessions` and `POST /api/sessions/:id/fork` also accept explicit `maxPermissionMode`). Any subsequent send, child fork, approval accept, or `maxPermissionMode: null` unlock attempt exceeding the locked ceiling is rejected with **`403 permission_locked`** (omitted `permissionMode` automatically defaults to the locked ceiling).
- **Hidden / Ephemeral Sessions & Delegated Ownership (RFC-3)**: `POST /api/sessions` and `POST /api/sessions/:id/fork` accept `visibility: 'hidden'`, `ephemeral: true`, and `delegatedOwnerId` (tenant-guarded: non-admin users cannot assign another user's ID and may only use `delegatedOwnerId` in read-only fork flows). Hidden sessions are omitted from `GET /api/sessions` and `POST /api/sessions/refresh` by default unless `?includeHidden=true` is passed (tenant-scoped; exposed in `@ai-pier/sdk` as `client.list({ includeHidden: true })` and `client.refreshCatalog({ includeHidden: true })`).
- **Pluggable Async Storage, PostgreSQL Backend & Cross-Instance Event Bus (RFC-5 Phase 1 + 2)**: Defaults to zero-config local `node:sqlite` and an in-process `HubEventBus` when no external database is configured. Setting **`PIER_DATABASE_URL`** (with optional **`PIER_DATABASE_SCHEMA`** defaulting to `public` and **`PIER_DATABASE_SSL`** supporting `disable` / `require` / `verify-ca` / `verify-full` / `no-verify`) or passing `databaseUrl` / `database` / `storage: createPostgresHubStorage(...)` to `await createPierHub(...)` (including async `password: () => Promise<string>` IAM token callbacks and host-managed `pg.Pool` reuse) runs idempotent `pier_schema_migrations` at startup and persists **`DevicesStore`**, **`SendJournal`**, and **`EventStore`** in PostgreSQL. Startup fails fast on invalid config, unreachable hosts, auth failures, or migration errors without ever silently falling back to SQLite, and `/readyz` checks the active storage backend. Official plugins (`matters`, `cron`, `usage`) automatically use `PierPluginServerHost.database` with prefixed PostgreSQL tables when configured (retaining local SQLite otherwise), while `HubEventBus` switches to **`PG LISTEN/NOTIFY`** with exponential-backoff reconnect and self-echo suppression for cross-replica event broadcasting.
- **Same-Origin Subpath Reverse Proxy & `hubOrigin` Path Prefix (RFC-6)**: Device enrollment `hubOrigin` supports path prefixes (e.g. `https://host.example/pier-hub`), preserving the prefix across HTTP, `/api/device-link`, and `/api/device-stream` WSS tunnels. When a reverse proxy strips `/pier-hub` from `/pier-hub/api/*`, set **`PIER_PUBLIC_BASE_PATH`** (or **`publicBasePath`** on `createPierHub` / `buildServer`) so the `pier_assets` cookie `Path` is issued as `<basePath>/api/plugins/`. To dynamically trust reverse-proxy `X-Forwarded-Prefix` and `X-Forwarded-Proto` (appending `; Secure` behind TLS-terminating proxies), explicitly enable **`PIER_TRUST_FORWARDED_PREFIX=true`** (or **`trustForwardedPrefix: true`**, default `false`); invalid or unsafe header prefixes are safely ignored and fall back to the static base path.

### Embedded SDK Primitives & Official Vite Plugin (`@ai-pier/sdk/vite` / `@ai-pier/react` / `@ai-pier/vue`)

- **`@ai-pier/sdk/vite`**: Exports `pierHtmlRuntime(options?)` (alias `pierHtmlRuntimePlugin`), `createPierProxyConfig(proxy)`, and `resolveHtmlRuntimeAssetsUrl({ base, outDir })`. Supports `outDir` (default `'pier-html'`), `base`, `proxy` (target URL string or `{ target, prefix, stripPrefix, changeOrigin, ws, secure, headers, preview, rewrite }`), `styles` (`'react' | 'vue' | false`), `themeTokens` / `darkThemeTokens`, and `assetsDir`, plus virtual modules `virtual:ai-pier/runtime` and `virtual:ai-pier/styles.css`. Serves QuickJS sandbox assets with strict CSP in dev/preview and emits them on build.
- **Symmetric `@ai-pier/react` & `@ai-pier/vue` Primitives**: All accept `client` / `hubOrigin` / `token` / `fetch` / `theme` (`'light' | 'dark'`) / `locale` (`'zh' | 'en'`):
  - `PierAttentionList` (unified `GET /api/attention` + `SharedEventStream` incl. plugin events, session selection, handle/dismiss/restore actions, empty state);
  - `PierDevicesPanel` (Hub/Node inventory, online status & runtime/session badges, one-click pair code & copyable connect command, rename/revoke/prune);
  - `PierNewSessionDialog` (cross-device selector, runtime, `PierDirectoryPicker`, provider/model/effort, permission mode with optional `maxPermissionMode` ceiling, initial prompt);
  - `PierShareDialog` (passworded share links create/rekey/revoke + passwordless `SessionGrant` issuance/revocation);
  - `PierForkDialog` (Normal Fork & Read-only Fork switcher, `readOnlyOnly` lock mode, immutable `maxPermissionMode` locked notice, optional `visibility` / `ephemeral` / `delegatedOwnerId`).

_\* Guest tokens are strictly locked to their single granted `sessionId`; any other session ID or route returns `403 share_scope_denied`._
