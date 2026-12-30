# PierPlugin v1 standard and development guide

[简体中文](./plugins.md) · [Zero-Intrusion](./zero-intrusion.en.md) · [Workspace](./workspace.en.md) · [Matters Playbook](./matters.en.md) · [Reference implementation](../plugins/matters/src/index.ts)

## At a Glance: Zero-Intrusion Plugin Substrate ↔ Pier World Interactive Workspace

The Pier core substrate loads **zero capability plugins by default** (enforced by static isolation guards). The exact same live Matters and sessions can be steered inside the high-density **Native Matters Workspace** or, whenever you opt in, inside the official **Pier World (`@ai-pier/plugin-world`)** simulation workspace — featuring 3 switchable skins (Cyber Foundry, Sunny Cafe & Farm, Ocean Ark) plus an **in-place chat & approval overlay**.

![Native Matters Workspace vs Pier World Interactive Simulation](./images/plugins-matters-vs-world.en.png)

- **Optional Official Plugin — Pier World (Bundled Offline Package, Not Installed by Default — Install in 1 Second on Demand: `pier plugin add world`)**: No CLI memorization required — simply tell your Coordinator **`"Turn on Pier World"`** to install and enable it in one step (or run `pier plugin add world && pier connect --restart`). Disable or remove it anytime with zero trace left in core or native threads.
- **How to use this guide**: The top section introduces the official plugin matrix; everything below (`Install and migrate` through the end) preserves the complete **5-file Starter template, lifecycle APIs, events, OCC optimistic locking, daily stats, and `--pier-hud-*` token contracts** as the single source of truth for developers and Agents.

## Official Plugin Suite (10 Built-In Aliases + Optional Pier World)

All official plugins implement `PierPlugin v1` with zero core coupling (`npx -y @ai-pier/setup` bundles `matters`, `terminal`, and `preview` by default; pass `--minimal` for 0 plugins). Install all 10 aliases in one command:

```sh
pier plugin add matters terminal preview files git screen cron usage notify sync
pier connect --restart
pier skill install --target all
```

| Alias               | Package                    | Positioning & Core Capabilities                                                                                                                                                                                                                                                                                                                         | CLI             | MCP Tools & Skill                                                                                                                     | Cross-Device & Workbench Placement                                                                                                                     |
| ------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `matters`           | `@ai-pier/plugin-matters`  | Recursive Matters, ancestor-inherited shared memory, managed review/acceptance, zero-friction bootstrap (`pier matter start` / `matter_bootstrap`), Coordinators tab, and thread-top escalation decision cards                                                                                                                                          | `pier matter`   | 33 Matters MCP tools (12 read + 21 read-write); merged into `ai-pier` Skill                                                           | Cross-device session orchestration; Sidebar tree + thread-top action cards                                                                             |
| `terminal`          | `@ai-pier/plugin-terminal` | `xterm.js` interactive PTY terminal (zero native C++ build) with one-click output attachment to the Composer draft                                                                                                                                                                                                                                      | `pier terminal` | Merged into `ai-pier` Skill                                                                                                           | Local & cross-device (`node()` + outbound `openDeviceStream`); right workbench **Tools** menu                                                          |
| `preview`           | `@ai-pier/plugin-preview`  | Local & cross-device Dev Server headless Chromium browser preview (loopback-only anti-SSRF + sandbox fallback) + Pick Element / Attach Screenshot to Composer                                                                                                                                                                                           | `pier preview`  | 5 `preview_*` MCP tools; merged into `ai-pier` Skill                                                                                  | Local & cross-device (`node()` HTTP proxy + frame stream); right workbench **Tools** menu                                                              |
| `files`             | `@ai-pier/plugin-files`    | Workspace file tree explorer, content search & safe text editor (`realpath` sandbox + `expectedMtimeMs` optimistic lock + one-click line-range quote to chat)                                                                                                                                                                                           | `pier files`    | 3 read-only MCP (`files_tree`/`files_read`/`files_search`); standalone `ai-pier-files` Skill                                          | Local & cross-device (isomorphic `node()` RPC); right workbench **Tools** menu                                                                         |
| `git`               | `@ai-pier/plugin-git`      | Git status, unified Diff reviewer, line-level comments appended to Composer drafts & local commit (`execFile` zero-shell safety, never auto-pushes)                                                                                                                                                                                                     | `pier git`      | 3 read-only MCP (`git_status`/`git_diff`/`git_log`); standalone `pier-git` Skill                                                      | Local & cross-device (isomorphic `node()` RPC); right workbench **Tools** menu (auto-hides outside Git repos via `watchVisibility`)                    |
| `screen`            | `@ai-pier/plugin-screen`   | Cross-device read-only / interactive remote desktop (VNC over outbound WSS, RFB 3.3/3.7/3.8, loopback-only anti-SSRF, server-enforced View-Only filter, screenshot capture)                                                                                                                                                                             | `pier screen`   | Standalone `pier-screen` Skill                                                                                                        | Local & cross-device (`node()` + outbound `openDeviceStream`); right workbench **Tools** menu                                                          |
| `cron`              | `@ai-pier/plugin-cron`     | Zero-dependency 5-field Cron (IANA timezone/DST) & one-shot scheduler with SQLite persistence & reentrancy lock; wakes existing or safely spawns new sessions                                                                                                                                                                                           | `pier cron`     | 6 `cron_*` MCP tools (2 read + 4 write); standalone `pier-cron` Skill                                                                 | Targets local or paired online devices; primary left-rail view (`placement: 'primary'`)                                                                |
| `usage`             | `@ai-pier/plugin-usage`    | Unified Usage + Quota HUD + Weekly Performance & Cache Observability dashboard across Claude Code, Codex & Agy (weekly cache hit rates, per-call input bloat, 7-day cross-channel model comparison, zero secrets/transcripts, SQLite + PostgreSQL timezone parity)                                                                                      | `pier usage`    | 5 read-only MCP (`usage_summary`/`usage_timeseries`/`usage_session`/`quota_read` + deferred `usage_observability`); merged into Skill | Local & cross-device incremental federation (`node()` RPC); left-rail **More** & `⌘K` (`placement: 'secondary'`) + React `/ui` & Vue `/vue` dashboards |
| `notify`            | `@ai-pier/plugin-notify`   | Anti-disturbance proactive notifications & mobile decision loop (approvals, questions, Matter escalations & coordinator/standalone terminal replies, app-wide Pier focus silencing, PWA Web Push + IM interactive cards)                                                                                                                                | `pier notify`   | 1 read-only MCP (`notify_status`); merged into `ai-pier` Skill                                                                        | Active on Hub only; **Settings → Plugins** (`settings.plugin`) + app-wide focus presence heartbeat                                                     |
| `sync`              | `@ai-pier/plugin-sync`     | Cross-device bidirectional sync for memories, skills, rules & typed MCP configs (Hub canonical store + optional private Git one-way backup, 3-way merge, zero-pollution surgical writers & lossless rollback)                                                                                                                                           | `pier sync`     | 2 read-only MCP (`sync_status`/`sync_plan_get`, writes via Web/CLI); merged into Skill                                                | Local & cross-device (isomorphic `node()` RPC); **Settings → Plugins** (`settings.plugin`)                                                             |
| `world` (opt-in)    | `@ai-pier/plugin-world`    | Interactive simulation workspace (Cyber Foundry, Sunny Cafe & Farm, Ocean Ark skins + in-place chat & approval overlay + generic capability landmarks, dual ON/OFF fallback & unknown extension discovery; bundled offline package, not installed by default — install in 1 second on demand via `pier plugin add world` or say `"Turn on Pier World"`) | `pier world`    | `world_status` read-only MCP; standalone `pier-world` Skill                                                                           | Consumes Core generic read-only capability projections (zero hardcoded plugin IDs); primary left-rail view once enabled, zero trace when removed       |
| `briefing` (opt-in) | `@ai-pier/plugin-briefing` | Coordinator Inbox (matter-lead reply debounced FIFO triage queue, composable priority filter rules, AI supervisor sorting, inline replies & bidirectional state sync; bundled offline, off by default — install on demand via `pier plugin add briefing` and activate in settings)                                                                      | `pier briefing` | `briefing_*` MCP tools; standalone `pier-briefing` Skill                                                                              | Active on Hub only (`scope: 'hub-only'`); left-rail **Overview** view once explicitly enabled in settings                                              |

The `matters` plugin includes Pilot Mode, dispatch presets and role prompts. Experimental features are off by default. In Pilot Mode, Pilot leads use Git worktree isolation by default when dispatching writable tasks on the local device.

## Install and migrate

Administrators can subscribe to catalogs, install, configure, enable, disable and uninstall plugins in **Plugins**. Web installation accepts IDs bundled with the CLI or listed by an enabled subscription. Register other npm names and local paths through the CLI.

To expose a **Configure** button, call `host.registerSlot('settings.plugin', mount)`. The host mounts only the selected plugin and provides `{ isEn }`. The plugin handles its own settings and persistence.

Easiest way: let your Agent install and reload them, or run in your terminal:

```sh
# Install all 10 official plugins at once (or pick any subset of aliases)
pier plugin add matters terminal preview files git screen cron usage notify sync
pier connect --restart
pier skill install --target all
```

Or install and inspect individual plugins:

```sh
pier plugin add matters
pier plugin list
pier connect --restart
pier skill print
pier matter list
```

Changes to plugins with `server`, `web` or `node` hooks may return `restartRequired: true`. Restart the daemon, reload the workspace and reconnect MCP. Relaunch a foreground `pier serve` manually. Pure CLI / Skill changes take effect immediately (`restartRequired: false`). Use `pier skill status` or `pier skill install` to check or sync local Skills. Keep the original state directory to migrate `matters.sqlite` in place. Uninstalling with `pier plugin remove matters` unregisters the plugin and reclaims unreferenced `<stateDir>/plugin-packages/install-*` directories. Plugin data and external source files remain intact.

Both `pier plugin add matters --upgrade` and `pier plugin add @ai-pier/plugin-matters --upgrade` install the registry’s latest release and save the unversioned package name in `plugins.json` as `source`. To pin a version, specify it explicitly with a command like `pier plugin add matters@0.13.2 --upgrade`.

`pier plugin add <targets...>` accepts npm names with optional versions, local tarballs, package directories and ESM files. Supply `--options '{"coalesceMs":250}'` for a single target. Use `--registry <url>` to select a private or custom npm registry and `--upgrade` to reinstall; the saved `registry` is persisted in `plugins.json` and automatically reused on subsequent `--upgrade` runs when `--registry` is omitted. Failed `npm install` calls emit a redacted diagnostic summary (clearly distinguishing 401/403 private registry auth failures, 404 package not found, and network timeouts without ever printing tokens or passwords). npm packages and tarballs install under `<stateDir>/plugin-packages/` with lifecycle scripts disabled. Local files and directories register an absolute entry path. Remove by ID or path. The default manifest is `<stateDir>/plugins.json`. To override it set `PIER_PLUGINS_CONFIG` to an absolute path. A minimal manifest looks like this.

```json
[{ "module": "/opt/pier/example.mjs", "options": {} }]
```

If an entry breaks, repair the module or use `pier plugin list` and remove it. CLI-only extensions still use `pier extension` and `cli-extensions.json`. Native runtime and provider integrations use [RuntimeExtension](./runtime-extensions.en.md) and [ProviderExtension](./extensions.en.md).

### Disable and re-enable

```sh
pier plugin disable matters
pier plugin list
pier plugin enable matters
```

`pier plugin list` shows the effective `enabled` value. An omitted field or `true` in `plugins.json` enables the plugin. `pier plugin disable <id>` writes `false` and preserves the registration, `options`, `source`, `registry`, installed package and `plugin-data/<id>`. New processes skip the import. CLI commands disappear immediately. Restore the plugin with `pier plugin enable <id> [--replace-conflicts]`. Include the ID when writing a disabled entry by hand so Pier can identify it without importing it.

Only enabled plugins participate in conflict checks. A declaration in either plugin’s `conflicts` or a shared `exclusiveCapabilities` value requires confirmation. Use `--replace-conflicts` to disable conflicting plugins while keeping their data. Modules injected via `PIER_PLUGINS` are read-only. Change their external configuration first.

### Subscribe to plugin catalogs

```sh
pier plugin source add github:acme/pier-plugins --name Acme --kind community
pier plugin source add https://plugins.example.org/catalog.json --kind internal
pier plugin source list
pier plugin source refresh
pier plugin source remove github:acme/pier-plugins
```

`pier plugin source add <url-or-github-shorthand> [--name <label>] [--kind community|internal|official]` accepts HTTPS URLs. Test mirrors may use `http://127.0.0.1` or `http://localhost`. Pier blocks cloud metadata addresses, redirects and embedded login credentials. Administrators assign the source label (default `community`). It does not verify the publisher. Remove a source by ID, URL or GitHub shorthand. Installed plugins remain manageable.

`github:<owner>/<repo>[@<ref>][/<path>]` defaults to `catalog.json` on `main`. For example, `github:acme/pier-plugins@stable/registry/catalog.json` reads `https://raw.githubusercontent.com/acme/pier-plugins/stable/registry/catalog.json`. Once contributors merge a new entry into that file, subscribers see it on the next refresh.

Pier stores subscriptions in `<stateDir>/plugin-sources.json` (mode `0600`) and catalogs in `<stateDir>/plugin-catalog-cache.json`. Reads refresh caches older than 15 minutes. Click **Refresh catalogs** or run `pier plugin source refresh` to force a refresh. Each source has a 10-second timeout and a 512 KiB response limit. On failure, Pier shows the last successful catalog and `lastError`. Installation from that source resumes after a successful refresh.

#### catalog.json v1

```json
{
  "catalogVersion": 1,
  "name": "Acme",
  "updatedAt": "2026-12-01T12:00:00Z",
  "plugins": [
    {
      "id": "release-notes",
      "name": "Release Notes",
      "description": "Read release notes from the CLI.",
      "descriptionZh": "从命令行查阅发版记录。",
      "version": "1.2.0",
      "package": "@acme/pier-release-notes@1.2.0",
      "registry": "https://npm.example.org/",
      "homepage": "https://github.com/acme/pier-plugins",
      "author": "Acme",
      "tags": ["cli"],
      "conflicts": ["legacy-notes"],
      "exclusiveCapabilities": ["release-notes"]
    }
  ]
}
```

The root requires `catalogVersion: 1`, `name` and a `plugins` array. The optional `updatedAt` is an ISO 8601 timestamp with a time zone. Each plugin requires `id`, `name` and `package`. All other fields are optional. Both levels reject unknown fields. IDs must be unique within a catalog, match `^[a-z0-9][a-z0-9._-]{0,63}$` and equal the module’s exported ID. Use an npm package name with an optional scope, version or tag. Paths and tarballs are prohibited. Pin the version in `package` for reproducibility. The separate `version` is for display. Use HTTP(S) URLs for `registry` and `homepage`. Pier combines conflicts with those exported by the plugin.

**Refreshing only reads metadata.** Check the source, package and registry before confirming installation. Omitting `registry` uses the host’s npm configuration. Installation disables lifecycle scripts and imports plugin code to validate its exports. The code runs with host process permissions.

## Build a package

Import the [public contract](../packages/core/src/plugin.ts) from `@ai-pier/core/plugin` or `@ai-pier/core/runtime`. Default-export a version 1 object. IDs must match `^[a-z0-9][a-z0-9._-]{0,63}$` and tool names must match `^[a-z][a-z0-9_]{1,63}$`. During `pier serve` startup, **single-plugin failures are strictly isolated**: if any plugin fails resolution/import, throws inside `node(host)` or `server(host)`, fails route registration, or violates protocol/uniqueness checks, the host rolls back that plugin's partial registrations (prompt contributors, routes, WebSockets, attention providers), logs a structured `pier.plugin.load_failed` warning, and skips only the broken plugin — keeping the daemon and all healthy plugins running. Administrators can inspect loaded IDs and isolated failures anytime via `GET /api/plugins/diagnostics` (also surfaced as `pluginIssues` in `pier status` and `pier doctor`).

```ts
import type { PierPlugin } from '@ai-pier/core/plugin';

export default {
  protocolVersion: 1,
  id: 'example',
  name: 'Example',
  server(host) {
    host.registerAgentTool({
      name: 'example_count',
      title: 'Session count',
      description: 'Count workspace sessions',
      access: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      async handler() {
        return { count: (await host.listSessions()).sessions.length };
      },
    });
  },
  skill: '## Session count\nUse example_count to count workspace sessions.',
} satisfies PierPlugin;
```

- Construct dependencies per `server(host)` invocation. Restore persistent state from `host.stateDir` and validate `host.options`. Use `registerRoutes` to register Fastify routes in the authenticated API scope. For example, `/example` becomes `/api/example`. Tools can use `ctx.request({ method, url, payload })` to invoke the same HTTP handlers. Return a `close()` method to unsubscribe, clear timers and close databases.
- Both `PierClient.create` and `host.createSession` accept `pluginData`, a plain JSON object of up to 64 KiB serialized. Read your own key, for example `{ matters: { matterId, role: 'coordinator' } }`. Validate before native creation in `registerCreatePromptContributor`. Return unchanged text for unrelated sessions. In `onSessionCreated` persist results idempotently by request and session IDs. Record one-time effects in the `onDelivered` callback of `registerSendPromptContributor`.
- Subscribe with `host.onSessionCreated` for local and paired-device creation. When present, `info.sourceSessionId` identifies the predecessor and `info.sessionId` the successor. `info.lineageKind` can be `fork`, `switch-runtime` or `create`. A different target in `pier fork <session> --agent <id>` or the `agent` field of the HTTP tool `session_fork` requests a runtime switch. Look up the source even when `pluginData` is absent. Make replay idempotent. For example, Matters transfers membership and open delegations once and keeps the old coordinator as a member.
- For background work, check `activity.waiting` alongside `activity.state`. Matters defers review while a child is `idle` with outstanding work and counts a distinct output only once, even across repeated status events.
- Observe native activities and human takeover via `onEvent` and `onHumanSend`. Use `listSessions`, `readSession`, `readSessionConfiguration` and `sendSystemMessage` for session operations. Call `notifyWorkspaceChange()` after changes. Log source, operation ID and outcome only.
- The optional read-only hook `host.onPluginEvent?.(listener)` receives live, committed `plugin.<pluginId>.<type>` events, including your own. `onEvent` still excludes plugin events. Emit only metadata such as IDs, enums and counts. Never include content, paths, tool inputs or outputs, or credentials.
- `host.onAgentToolCall?.(listener)` observes registered tools on `/api/agent-tools` and `/api/agent/tools/:toolName`. Each completion reports the tool name, declared access, duration, outcome, optional error code and ISO timestamp. Plugin tools include `pluginId`. A trusted caller may supply `sessionId`. Both hooks return an unsubscribe function and detach automatically on initialization failure or shutdown. Listener errors only produce warnings.
- **Core Generic Read-Only Capability Projections (`PierPluginCapabilityHost`, Zero Plugin Coupling)**:
  - Official and third-party plugins can register read-only overview providers inside `server(host)`: `host.registerScheduleOverviewProvider`, `host.registerChannelOverviewProvider`, `host.registerUsageOverviewProvider`, and `host.registerExtensionSummaryProvider` (with host-authoritative `pluginId` stamping). Session topology providers can now populate 4 additional read-only fields on `SessionTopologyInfo`: `parentSessionId`, `delegationStatus` (`active` | `reviewing` | `waiting_approval` | `needs_human` | `completed` | `paused`), `goalSummary` (<= 120 chars), and `groupSummary` (<= 160 chars).
  - Consumer plugins query aggregated, sanitized projections via `host.readCapabilityOverview`, `readCapabilityAvailability`, `readScheduleOverview`, `readChannelOverview`, `readUsageOverview`, `readExtensionSummaries`, and `readSessionTopologyOverview` (or from the browser via `GET /api/capabilities/{overview,schedules,channels,usage,summaries}`) with zero hardcoded plugin IDs, strict caller ACL enforcement, and `403` share-guest isolation.
- Cross-device execution and real-time streaming substrate:
  - `scope?: 'any' | 'hub-only'` (defaults to `'any'` when omitted): declares the plugin's deployment topology scope. Plugins marked `scope: 'hub-only'` load normally on the Hub (`server(host)`), while `NodePluginRuntime` enforces a host-level hard guard that skips them before invoking `node()`, recording `hub_only_skipped` in structured logs (`pier.node_plugin.hub_only_skipped`) and `GET /api/plugins/diagnostics` (`skipped`).
  - `node(host)` runs isomorphically on both the local Hub and remote `DeviceNode` instances. Register device-local RPC handlers with `host.registerMethod(method, handler)` and duplex data-stream handlers with `host.registerStreamHandler(streamType, handler)`, alongside read-only path helpers `resolveLocalPath` and `inspectLocalPath`. Remote nodes advertise optional `plugins` and `capabilities` during handshake while remaining strictly backwards-compatible with legacy nodes.
  - On the Hub, `host.listDevices()` returns the local Hub and paired remote devices with online state, announced `plugins`, and capabilities. `host.callDevicePlugin(deviceId, pluginId, method, params, options?)` dispatches locally on the Hub or transparently over federated `plugin.call` RPC on remote nodes, enforcing strict `pluginId` ownership and multi-tenant isolation.
  - On the Hub, `host.registerWebSocket(path, handler, options?)` mounts `/api/plugins/<pluginId>/<path>` with mandatory Origin validation (CSWSH protection), one-time 30s stream tickets (`issueStreamTicket` / `consumeStreamTicket`; long-lived tokens in URL query parameters are always rejected), `allowUserPrincipals` / `authorizeResource` boundaries (external Share Tokens always receive 403), and immediate close/revocation callbacks on device disconnect or permission revocation.
  - On the Hub, `host.openDeviceStream(deviceId, { pluginId, streamType, params, maxBufferedBytes? })` returns a framed duplex stream (in-memory direct pair on the local Hub, or an on-demand outbound WSS tunnel from the remote `DeviceNode` to `/api/device-stream` using a one-time 30s `streamTicket`, keeping the JSON-RPC control link free of bulk binary traffic) with configurable 512 KiB backpressure, per-device concurrent tunnel limits (default 8), heartbeat/idle reclaim, and immediate teardown on device disconnect.
- In `cli(ctx)` mount commands on the Commander root `ctx.program`. Reuse `ctx.client()`, `ctx.output()`, and `ctx.pluginDataDir(pluginId)`.
  - **Isolated plugin data directory**: `ctx.pluginDataDir(pluginId)` validates `pluginId` against traversal and returns `<stateDir>/plugin-data/<pluginId>` created with `0700` permissions for credentials, caches, and audit logs without polluting `plugins.json`.
  - **Command-based lazy loading & single-plugin fault isolation**: `pier plugin add` probes and caches top-level subcommand names in `plugins.json` (`commands`). Standard `pier <subcommand>` invocations dynamically `import()` only the matching plugin (zero import overhead for unrelated plugins; legacy entries without `commands` gracefully fall back to full loading). If a single plugin fails to `import()` or throws during `cli()` initialization, Pier logs a diagnostic warning to `stderr` and skips it without breaking `pier status`, `pier list`, `pier --help`, or other healthy plugins; only invoking the broken plugin's own command exits non-zero.
  - **Semantic exit codes & structured errors**: Throw `PierPluginCliError` from `@ai-pier/core/plugin` (with `code`, `message`, `exitCode`, `recoverable`, `hint`, `details`) or any compatible object carrying string `code` and numeric `exitCode`. The top-level CLI handler emits structured JSON to `stderr` and preserves `process.exitCode = err.exitCode` (e.g. `2`, `3`, `10`).
- **Progressive multi-file Skills (backward compatible with `skill`)**:
  - A legacy `skill` string or sync/async factory appends a section to `ai-pier/SKILL.md` in manifest order.
  - When `skillSummary` is provided, only the lightweight `skillSummary` is appended to `ai-pier/SKILL.md` instead of `skill`.
  - When `skills` (`PierPluginSkillBundle[]` or sync/async factory) is provided, each bundle is materialized independently to `<skillRoot>/<name>/SKILL.md` (strictly validating `name` against `/^[a-z0-9][a-z0-9-]{0,63}$/` and rejecting `ai-pier`, with standard YAML header and `<!-- pier-managed-skill: plugin=<pluginId>@<version> -->` ownership marker) plus on-demand `references/<relPath>` (strictly blocking path traversal).
  - `pier plugin add` refreshes any existing `ai-pier/SKILL.md` and automatically writes standalone plugin `skills` into detected Agent host directories (`~/.agents`, `~/.claude`, `~/.codex`, or custom absolute directories in `PIER_SKILL_ROOTS`), **never overwriting** user-authored Skills that lack the matching plugin ownership marker. `pier plugin remove` deletes only directories bearing that plugin's ownership marker. `pier skill install` and `pier skill status` sync and detect drift across both `ai-pier/SKILL.md` and standalone plugin Skills + `references/`.

## Discovery and authorization

| Endpoint                                            | Behavior                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                                  | `PierClient.plugins()` returns summaries with route availability, tool count, CLI, Web, Node, WebSocket and Skill flags and optional asset URLs.                                                                                                                                                                                                                  |
| `GET /api/plugins/diagnostics`                      | Admin-only: returns `{ loaded: string[], failures: PluginLoadFailure[], skipped: NodePluginSkippedEntry[] }` listing loaded plugin IDs, isolated failures across `resolve`/`load`/`node`/`server` stages with remediation hints (surfaced as `pluginIssues` in `pier status` & `pier doctor`), and `hub_only_skipped` entries skipped by the Node topology guard. |
| `GET /api/agent/tools?access=read`                  | `pluginAgentTools(access)` lists plugin tools only. Read mode excludes write tools. Use `read-write` for all tools.                                                                                                                                                                                                                                               |
| `POST /api/agent/tools/:toolName?access=read-write` | Send an argument object. Core names take precedence. Invalid input returns 400 and forbidden writes return 403. The original `POST /api/agent-tools` supports core calls.                                                                                                                                                                                         |

Workspace administrators can fetch `{ plugins, sources, restartRequired, issues? }` from `GET /api/plugin-management`. Entries distinguish registration (`installed`), desired state (`enabled`), current runtime state (`active`) and management access (`managed`). The `originKind` is `official`, `community`, `internal` or `local`. Catalog plugins keep package and source details in `catalogSource`. The following operations are relative to `/api/plugin-management` and return updated inventory. Embedded hosts register plugins directly.

- `POST /sources` takes `{ url, name?, kind? }` and fetches the catalog. `POST /sources/refresh` refreshes enabled sources. `DELETE /sources/:sourceId` unsubscribes.
- `POST /:id/install` optionally takes `{ sourceId?, replaceConflicts? }`. Bundled IDs are reserved. Specify `sourceId` when multiple sources list the same ID. The UI sends the confirmed catalog revision via `If-Match` and requires renewed confirmation after a change.
- `POST /:id/enable` optionally accepts `{ replaceConflicts?: boolean }`. Setting it to `true` also disables conflicting managed plugins. Send an empty body to `POST /:id/disable` or `POST /:id/remove`. Members and share credentials receive 403. Changes to externally injected modules return 409.

Plugin routes and assets require workspace administrator access by default (opt into multi-tenant `role: 'user'` callers via `allowUserPrincipals` + `authorizeResource`). External share guests are unconditionally rejected (`403`). MCP discovers tools at startup for its access mode and preserves plugin JSON Schemas. Core offers 7 read or 16 read-write tools; installing `matters` brings those counts to 10 read and 30 read-write (installing `preview`, `files`, `git`, `cron`, or `usage` likewise merges their respective MCP tools).

## Embedding the browser host

Use `createPierWebPluginHost(client, options?)` from `@ai-pier/sdk` or `@ai-pier/sdk/plugins`. Each plugin receives its own `PierWebPluginHost` facade during registration.

```ts
import { PierClient } from '@ai-pier/sdk';
import { createPierWebPluginHost } from '@ai-pier/sdk/plugins';

const client = new PierClient({ token, baseUrl: '/pier-hub' });
const host = createPierWebPluginHost(client, {
  allowPlugins: ['files', 'git', 'usage', 'screen'],
  denyPlugins: ['screen'],
  actions: { getState, subscribe, appendComposerContext: appendLocalDraft },
});
await host.ready;
const ctx = { sessionId, cwd, locale: 'en', theme: 'light' } as const;
const stop = host.watchVisibility(ctx);
const render = () => drawTools(host.visibleSidePaneTabs(ctx), host.getSnapshot().failures);
const off = host.subscribe(render);
render();
// On teardown call off(), stop() and host.dispose().
```

- Omit `allowPlugins` to accept the server-authorized list. An empty array excludes every plugin. Denials take priority before any JS or CSS loads. Only load trusted plugins because their code executes in the page.
- Discovery uses the client's credentials. A same-origin `options.baseUrl` overrides the prefix for discovery, assets and plugin API calls. Preserve Host and strip the prefix at the proxy. Configure `publicBasePath: '/pier-hub'` on the Hub so the short-lived HttpOnly cookie reaches `/pier-hub/api/plugins/<id>/web/entry.js` and optional `style.css`.
- Supply `selectSession`, `openNewSession`, `refreshCatalog`, `openSidePaneTab`, `openWorkspaceView`, `appendComposerContext`, `getState` and `subscribe` as needed through `actions`. Draft callbacks must only append local draft content. An optional `eventStream` shares SSE. Import, registration and mount failures remove the affected plugin's contributions and record a plugin ID and phase in `failures`.
- React 19 and Vue 3 export `<PierPluginHost>`, `usePierPluginHost()`, `<PierPluginSlot>`, `<PierToolsMenu>` and `<PierSidePane>`. Filter slots with `pluginId`, pass the corresponding `PierWebSlotContexts` value, and use `setPluginData(pluginId, value)` for form slots. The pane mounts the tab and its plugin's `workbench.sidePane` slot together. Unmounting releases pane commands and DOM handles. Custom layouts can pass an `entry` and `context` directly to `<PierPluginWorkspaceView>` or `<PierPluginSidePaneTab>`. See the [embedding example](architecture.md#browser-plugin-host-rfc-7-phase-1).

## Browser and distribution

Use absolute paths for `web.entryFile` and optional `web.cssFile`. Bundle a self-contained ESM module exporting `register(host: PierWebPluginHost)`, optionally returning a cleanup function. The workspace discovers assets after authentication. The manifest request issues a short-lived HttpOnly asset cookie for module and stylesheet requests. Assets are served with no-store caching. Demo and share views skip discovery.

```ts
import type { PierWebPluginHost } from '@ai-pier/core/plugin';

export function register(host: PierWebPluginHost) {
  return host.registerSlot('sidebar.top', (node, context) => {
    const update = ({ sessions }: typeof context) => {
      node.textContent = String(sessions.length);
    };
    update(context);
    return { update, dispose: () => node.replaceChildren() };
  });
}
```

Other slots are `session.header.actions`, `thread.top`, `new-session.fields`, `workbench.sidePane` and `overlay`. Retain the mounted node and update it via `update(context)`. In `v0.11`, the browser host provides full cross-device workbench and navigation primitives:

- **Right Workbench Tabs & Reactive Visibility (`registerSidePaneTab` + `watchVisibility`)**: Register persistent side-pane tabs (`terminal`, `preview`, `files`, `git`, `screen`) via `registerSidePaneTab` / `openSidePaneTab`. Whenever 2 or more side-pane tabs are visible for the active session, the thread header automatically collapses them into a single compact **"Tools ⌄"** dropdown menu (with an active open-tab counter badge). Tabs can pair synchronous `isVisible(ctx)` with asynchronous `watchVisibility(ctx, notify)` (and call `host.invalidateSidePaneTabs()`) — for instance, `@ai-pier/plugin-git` probes whether the session's `cwd` is a Git repository and automatically hides itself on non-Git directories.
- **Primary vs. Secondary Workspace Views (`registerWorkspaceView({ placement })`)**: Register full-screen workspace views via `registerWorkspaceView` / `openWorkspaceView`. Views with `placement: 'primary'` (default; up to 3 shown directly in the primary rail, such as `cron` Automations) appear in the top rail strip, while `placement: 'secondary'` views (such as `usage` Token analytics, plus any overflow primary views) fold neatly into the bottom-left **More** menu and are auto-registered in the `⌘K` / `Ctrl+K` Command Palette.
- **Draft-Only Composer Context (`appendComposerContext`) & Global Commands (`registerCommand`)**: Both `PierSidePaneContext` and `PierWebPluginHost` expose `appendComposerContext({ text, markdown, images, focus, sessionId })` so terminal output, browser element picks/screenshots, file line quotes, Git diff comments, and remote desktop snapshots safely append to the active composer draft and focus it (strictly draft-only — never auto-sends). Global commands registered via `registerCommand(...)` / `getRegisteredCommands()` are consumed by the `CommandBar` palette (`⌘K` / `Mod+Shift+P`) with zero rendering overhead when no commands are registered.
- **AI-Native Setup Assist (`configureWithCoordinator` + `<PierAssistBar />`, `v0.16.8+`)**: Configuration-heavy plugins (`cron`, `notify`, `sync`, `matters`) and Core settings share a low-cognitive-load paradigm: **live status overview + one-sentence Agent setup + collapsible manual controls**. Plugins call optional `host.configureWithCoordinator?.(request)` paired with `@ai-pier/react`'s `<PierAssistBar />`. By default (when `targetSessionId` is omitted), requests open a **standalone new setup session** (with Pier MCP enabled, preselected for the Hub local device when `targetScope: 'hub-local'`) instead of guessing or polluting an existing coordinator. Only when `targetSessionId` is explicitly supplied does routing target that specific session (safely falling back to a standalone new session if unavailable). Built-in secret guards hard-block API keys, App Secrets, tokens, and pairing codes before reaching any draft or chat prompt.
- **Sidebar Reuse & Workspace Hooks**: When rendering grouped session lists inside `sidebar.top`, call `context.mountSessionRow(li, { session, pills, indent })` to reuse the host's native `AgentLogo`, compact timestamps, activity/MCP/device badges and light/dark styles. A field calls `context.setPluginData(value)` to write its own key or passes `undefined` to clear it. Use `request`, `getState`, `subscribe`, `selectSession`, `openNewSession` and `refreshCatalog` for workspace interactions, and call `invalidate()` when plugin state changes. Register bubble text and pills via `registerBubbleTransformer`, session scores and labels via `registerMentionRanker`, and grouped `hiddenSessionIds` via `registerSidebarPartitioner`.
- **Session mention groups** Each entry returned by `registerMentionRanker` can include a `group` with a stable nonempty `id`, a searchable `label`, an optional `order` (lower first, default 0) and an optional `badge`. Use the same group metadata for all members. Within a group the picker sorts by descending `score`, breaking ties by most recent activity. Ungrouped results appear last. When no group matches, the picker keeps the original flat list.

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';

const hub = createPierHub({ stateDir, plugins: [createMattersPlugin()] });
const workspace = await new MattersClient(client).mattersWorkspace();
```

## Zero-Backend Frontend WorkspaceView Plugin Guide (HUD & Generic Primitives)

If you are building a custom dashboard, workspace view, triage board, or themed UI skin, **you do not need a single line of backend code** — AI Pier Core exposes a complete set of generic host primitives:

### 1. Generic Host & SDK Contract Overview

| Layer                             | Capability / API                                                      | Description                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host context                      | `ctx.createSdkClient()`                                               | Returns an authenticated `PierWebSdkClient` ready to pass directly (zero casts, zero adapters) into `usePierSessionHudState`, `usePierLeadRoster`, `usePierQuotaOverview`, `<PierLeadQuickDock>`, `<PierQuotaPanel>`, and `<PierSessionOverlay>`                                                                                                                                                              |
| Overlay stack                     | `ctx.pushOverlayLayer(onDismiss)`                                     | Integrates overlays/drawers with desktop LIFO `Escape` handling and mobile back navigation                                                                                                                                                                                                                                                                                                                    |
| Live SSE stream                   | `ctx.onEvent(fn)` / `ctx.onPluginEvent(key, fn)`                      | Reuses the host's main SSE connection for incremental `session.activity`, `turn.completed`, `session.read_cursors.updated`, and plugin events                                                                                                                                                                                                                                                                 |
| Read cursors                      | `GET/POST /api/sessions/read-cursors`                                 | Durable per-principal monotonic read watermarks (`client.readSessionReadCursors()` / `client.markSessionsRead()`), broadcast via SSE `session.read_cursors.updated` across sidebar, Web console, and fullscreen plugin views; `PierWebState.consoleActive` prevents background views from falsely marking sessions read while hidden                                                                          |
| Daily completed activity          | `GET /api/sessions/activity-daily`                                    | Read-only trailing daily summary (`days` 1..90 default 14, `tzOffsetMinutes` -840..840 signed offset from UTC such as `+480` for UTC+8 / `-new Date().getTimezoneOffset()`), filtered to caller-visible sessions, zero-filled, `403` for share guests (`client.readSessionDailyActivity()`)                                                                                                                   |
| Read-only topology                | `GET /api/sessions/topology`                                          | Returns `{ available, hasProvider, providerCount, reason?, items }` with extended read-only `SessionTopologyInfo` fields (`parentSessionId`, `delegationStatus`, `goalSummary`, `groupSummary`), filtered to the caller's visible sessions with prototype-pollution protection                                                                                                                                |
| Generic capability projections    | `GET /api/capabilities/{overview,schedules,channels,usage,summaries}` | Zero-coupling capability availability & sanitized extension inventory plus read-only schedule, channel, usage, and extension summary projections; strictly ACL-filtered (`schedules` strips invisible `targetSessionId`) and `403` for share guests                                                                                                                                                           |
| Quota capability meta             | `GET /api/quota/overview`                                             | Returns `{ items, available, hasProvider, supportedChannelCount, emptyReason? }`, cleanly distinguishing `no_provider`, `no_supported_channel`, and `empty`                                                                                                                                                                                                                                                   |
| Active tool & work phase          | `Session.activity.activeTool` + `classifyWorkPhase()`                 | Exposes only a sanitized tool name (<= 64 chars, never paths/args/secrets); `@ai-pier/sdk` exports pure zero-token `classifyWorkPhase(activeTool, focusText)` returning `research` / `build` / `verify`                                                                                                                                                                                                       |
| Per-principal plugin KV           | `GET/PUT /api/plugins/:id/state`                                      | Symmetric SQLite + PostgreSQL persistence keyed by `(principal_id, plugin_id)`, enabled-plugin validation, plain JSON object <= 64 KiB UTF-8 (`413` on overflow, `403` for share guests); supports `?expectedRevision` / `If-Match` optimistic concurrency control (`409 plugin_state_conflict` with `currentRevision`/`currentState`, plus `readPluginStateConflict` / `isPluginStateConflictError` helpers) |
| HUD primitives & collapsible dock | `@ai-pier/react` / `@ai-pier/vue`                                     | `usePierSessionHudState`, `usePierLeadRoster`, `usePierQuotaOverview` (Vue 3 composables have zero React dependency), `<PierHudStrip>`, `<PierLeadQuickDock collapsible />`, `<PierQuotaPanel>`, `<PierSessionOverlay>` (native question cards enabled by default via `enableQuestions: true`; opt out with `embedProps={{ enableQuestions: false }}`)                                                        |

### 2. Optional Plugin Capability Awareness, Graceful Degradation & Clear Guidance

Capabilities such as session topology grouping and quota overview depend on whether optional provider extensions are enabled. Always follow the **Detect → Degrade → Inform** pattern:

1. **Detect capability metadata**: Never hardcode or guess plugin IDs. Read `topologyHasProvider` / `topologyAvailable` / `topologyEmptyReason` from `SessionHudSnapshot` and `quotaHasProvider` / `quotaAvailable` / `emptyReason` from `QuotaOverviewSnapshot`.
2. **Degrade gracefully**: When `topologyHasProvider === false`, render a flat session list and omit ineffective topology/lead-only filters. When `quotaHasProvider === false` or `emptyReason === 'no_supported_channel'`, never render a fake `0%` progress bar or red error banner.
3. **Inform clearly**: `<PierLeadQuickDock>` and `<PierQuotaPanel>` display clear built-in guidance per reason (`no_provider` / `no_supported_channel` / `empty`) and pass the structured `reason` to `renderEmpty(reason)` (React) or `#empty="{ reason }"` (Vue 3).
4. **Dual-mode landmarks & unknown extension classification (Pier World pattern)**: Using `GET /api/capabilities/{overview,schedules,channels,usage,summaries}`, visual workspace plugins can deliver seamless ON/OFF dual gameplay without coupling to concrete plugin IDs. For example, `@ai-pier/plugin-world` automatically unlocks themed map landmarks when matching providers are active (Clock Tower for `schedules`, Signal Relay for `channels`, Output Vault for `usage`), hides unavailable landmarks to stay clean in basic workspace mode when disabled, and dynamically classifies unknown enabled extensions into `linked`, `summary_borrowed`, or `coming_soon`.

### 3. `--pier-hud-*` Theming CSS Custom Properties

Override any of these variables on your `[data-pier-hud]` container to theme every HUD primitive across light and `[data-pier-theme='dark']` / `[data-theme='dark']` modes:

| CSS Variable                                     | Default Fallback                                   | Purpose                                                  |
| ------------------------------------------------ | -------------------------------------------------- | -------------------------------------------------------- |
| `--pier-hud-surface`                             | `var(--pier-surface)`                              | Card / dock / panel base background                      |
| `--pier-hud-surface-elevated`                    | `var(--pier-surface-elevated)`                     | Overlay / elevated surface background                    |
| `--pier-hud-subtle-fill`                         | `var(--pier-subtle-fill)`                          | Badge / capability hint background                       |
| `--pier-hud-hover-fill`                          | `var(--pier-hover-fill)`                           | Hover state background                                   |
| `--pier-hud-text` / `--pier-hud-muted`           | `var(--pier-text)` / `var(--pier-muted)`           | Primary and secondary foreground text                    |
| `--pier-hud-border` / `--pier-hud-border-strong` | `var(--pier-border)` / `var(--pier-border-strong)` | Standard and emphasized borders                          |
| `--pier-hud-focus`                               | `var(--pier-focus)`                                | Keyboard focus ring color                                |
| `--pier-hud-waiting` / `-bg`                     | `var(--pier-warning)` / `-bg`                      | Waiting (`waiting-approval` / `waiting-input`) indicator |
| `--pier-hud-unread` / `-bg`                      | `var(--pier-success)` / `-bg`                      | Unread completion indicator                              |
| `--pier-hud-working` / `-bg`                     | `var(--pier-info)` / `-bg`                         | Running (`working`) indicator                            |
| `--pier-hud-cooldown` / `-bg`                    | `var(--pier-danger)` / `-bg`                       | Quota/rate-limit cooldown indicator                      |
| `--pier-hud-radius-sm` / `-md` / `-lg`           | `var(--pier-radius-*)`                             | Border radius scale                                      |
| `--pier-hud-shadow` / `-lg`                      | `var(--pier-shadow-md)` / `-lg`                    | Elevation shadow scale                                   |

### 4. Complete Buildable Pure-Frontend WorkspaceView Starter (5 Files)

No backend code is required. Scaffold a complete 5-file project in one command (headless Agents can also fetch machine-readable docs directly from `/llms.txt` and `/docs/plugins.en.md` / `/docs/plugins.md`):

```sh
pier plugin init ./my-studio-board --template workspace-view
```

The generated directory contains the 5 core files below (plus `.gitignore`) and builds directly with `npm install && npm run build`:

- `package.json`: standard ESM `"exports": "./index.js"`, full dependencies, and a production `esbuild` script with `--minify --define:process.env.NODE_ENV='"production"'` (prevents ~11 MB unminified dev React bundles)
- `tsconfig.json`: standalone JSX (`"react-jsx"`) and `NodeNext` type-checking config
- `index.js`: real `PierPlugin v1` ESM entry exporting absolute `web.entryFile` and `web.cssFile` paths via `fileURLToPath(new URL(..., import.meta.url))`
- `src/style.css`: starts with `@import '@ai-pier/react/primitives.css';` so standalone plugin styles are self-contained, and sets `flex-shrink: 0` on the `<PierLeadQuickDock>` wrapper to prevent vertical clipping on 390px mobile viewports
- `src/web.tsx`: complete interactive example (unified `openSession` marking read on custom card & dock clicks + `<PierSessionOverlay>` with native question cards enabled by default + `expectedRevision` 409 OCC merge-and-retry + `readSessionDailyActivity`)

```json
// package.json
{
  "name": "pier-plugin-studio-board",
  "version": "0.1.0",
  "type": "module",
  "exports": "./index.js",
  "dependencies": {
    "@ai-pier/core": "latest",
    "@ai-pier/react": "latest",
    "@ai-pier/sdk": "latest",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0",
    "esbuild": "^0.27.0",
    "typescript": "^5.8.0"
  },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "build": "esbuild src/web.tsx --bundle --format=esm --platform=browser --jsx=automatic --minify --define:process.env.NODE_ENV='\"production\"' --outfile=dist/web.js && esbuild src/style.css --bundle --minify --outfile=dist/style.css"
  }
}
```

```json
// tsconfig.json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "src/**/*.tsx"]
}
```

```js
// index.js — Real PierPlugin v1 ESM entry (web.entryFile / cssFile must be absolute paths)
import { fileURLToPath } from 'node:url';

export default {
  protocolVersion: 1,
  id: 'studio-board',
  name: 'Studio Board',
  version: '0.1.0',
  web: {
    entryFile: fileURLToPath(new URL('./dist/web.js', import.meta.url)),
    cssFile: fileURLToPath(new URL('./dist/style.css', import.meta.url)),
  },
};
```

```css
/* src/style.css — Import shared primitive styles first so standalone bundles are self-contained */
@import '@ai-pier/react/primitives.css';

.studio-board-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  min-width: 0;
  box-sizing: border-box;
  overflow-x: hidden;
  --pier-hud-radius-md: 14px;
}

/* Always set flex-shrink: 0 on the Dock wrapper to prevent vertical clipping on 390px viewports */
.studio-board-dock {
  flex-shrink: 0;
  min-width: 0;
}

.studio-board-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
  gap: 10px;
}
```

```tsx
// src/web.tsx — Pure-frontend custom WorkspaceView plugin starter
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PierWebPluginHost, PierWorkspaceViewContext } from '@ai-pier/core/plugin';
import {
  classifyWorkPhase,
  isPluginStateConflictError,
  readPluginStateConflict,
  type SessionDailyActivityResponse,
} from '@ai-pier/sdk';
import {
  PierLeadQuickDock,
  PierQuotaPanel,
  PierSessionOverlay,
  usePierLeadRoster,
  usePierQuotaOverview,
} from '@ai-pier/react';

type BoardPrefs = {
  dockCollapsed?: boolean;
};

const PLUGIN_ID = 'studio-board';

function StudioBoardApp({ ctx }: { ctx: PierWorkspaceViewContext }) {
  const [client] = useState(() => ctx.createSdkClient!());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const revisionRef = useRef<number>(0);
  const [daily, setDaily] = useState<SessionDailyActivityResponse | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');

  // 1) Zero-idle guard: park animations and background work when tab is hidden
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // 2) Zero-backend persistence: load saved state & revision for optimistic concurrency control
  useEffect(() => {
    let alive = true;
    void client
      .readPluginState<BoardPrefs>(PLUGIN_ID)
      .then((res) => {
        if (!alive) return;
        revisionRef.current = res.revision ?? 0;
        if (res.state?.dockCollapsed !== undefined) {
          setCollapsed(Boolean(res.state.dockCollapsed));
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [client]);

  // 3) Optimistic concurrency write (OCC): send expectedRevision; on 409 conflict, merge & retry once
  const savePrefs = useCallback(
    async (patch: Partial<BoardPrefs>) => {
      const next: BoardPrefs = { dockCollapsed: collapsed, ...patch };
      try {
        const saved = await client.writePluginState<BoardPrefs>(PLUGIN_ID, next, {
          expectedRevision: revisionRef.current,
        });
        revisionRef.current = saved.revision ?? revisionRef.current + 1;
      } catch (error) {
        if (!isPluginStateConflictError(error)) return;
        const conflict = readPluginStateConflict<BoardPrefs>(error);
        if (!conflict) return;
        const merged: BoardPrefs = { ...(conflict.currentState ?? {}), ...patch };
        const retried = await client.writePluginState<BoardPrefs>(PLUGIN_ID, merged, {
          expectedRevision: conflict.currentRevision,
        });
        revisionRef.current = retried.revision ?? conflict.currentRevision + 1;
      }
    },
    [client, collapsed],
  );

  const handleCollapsedChange = (next: boolean) => {
    setCollapsed(next);
    void savePrefs({ dockCollapsed: next });
  };

  // 4) Daily completed activity: pass signed UTC offset minutes via -new Date().getTimezoneOffset()
  useEffect(() => {
    if (!visible) return;
    const ac = new AbortController();
    void client
      .readSessionDailyActivity({
        days: 14,
        tzOffsetMinutes: -new Date().getTimezoneOffset(),
        signal: ac.signal,
      })
      .then((res) => setDaily(res))
      .catch(() => {});
    return () => ac.abort();
  }, [client, visible]);

  // 5) Pass ctx.createSdkClient() directly with zero casts or adapter glue
  const quota = usePierQuotaOverview({ client, locale: ctx.locale, enabled: visible });
  const roster = usePierLeadRoster({
    client,
    onEvent: ctx.onEvent,
    quota: quota.controller,
    enabled: visible,
  });

  // 6) Unified open handler: both custom cards and Dock mark the session read before opening the overlay
  const openSession = useCallback(
    (id: string) => {
      setActiveId(id);
      void roster.markRead(id);
    },
    [roster],
  );

  return (
    <div data-pier-hud="" data-pier-theme={ctx.theme} className="studio-board-root">
      {/* 7) Mobile collapsible dock + topology-aware graceful degradation (.studio-board-dock sets flex-shrink: 0 for 390px viewports) */}
      <div className="studio-board-dock">
        <PierLeadQuickDock
          entries={roster.entries}
          counts={roster.counts}
          topologyHasProvider={roster.topologyHasProvider}
          topologyEmptyReason={roster.topologyEmptyReason}
          selectedSessionId={activeId ?? undefined}
          collapsible
          collapsed={collapsed}
          onCollapsedChange={handleCollapsedChange}
          onSelectSession={openSession}
          onMarkRead={(id) => roster.markRead(id)}
          onMarkAllRead={(ids) => roster.markAllRead(ids)}
          locale={ctx.locale}
          theme={ctx.theme}
        />
      </div>

      {/* 8) Trailing 14-day completed activity summary */}
      {daily ? (
        <div className="pier-hud-capability-hint">
          {daily.totalCompletedTurns} completed turns across {daily.activeDays} active days (last{' '}
          {daily.days} days)
        </div>
      ) : null}

      {/* 9) Custom cards using activeTool + zero-token classifyWorkPhase */}
      <div className="studio-board-cards">
        {roster.entries.map((entry) => {
          const phase = classifyWorkPhase(
            entry.session.activity.activeTool,
            entry.session.activity.focus?.text,
          );
          return (
            <button
              key={entry.id}
              type="button"
              onClick={() => openSession(entry.id)}
              style={{ textAlign: 'left', padding: 12, borderRadius: 10 }}
            >
              <strong>{entry.session.customTitle || entry.session.title}</strong>
              <div>
                {entry.status} · {phase}
                {entry.topology?.groupTitle ? ` · ${entry.topology.groupTitle}` : ''}
              </div>
            </button>
          );
        })}
      </div>

      {/* 10) Quota panel: degrades cleanly to human-friendly guidance, never a fake 0% bar */}
      <PierQuotaPanel
        snapshot={quota}
        sessions={roster.entries}
        onSelectSession={openSession}
        onRefresh={() => quota.refresh()}
        locale={ctx.locale}
        theme={ctx.theme}
        renderEmpty={(reason) => (
          <div className="pier-hud-capability-hint">
            {reason === 'no_provider'
              ? 'Basic mode: enable a quota extension to unlock live remaining shares and reset countdowns.'
              : 'No quota snapshots available yet.'}
          </div>
        )}
      />

      {/* 11) Best practice: mount <PierSessionOverlay> at a stable top level; native question cards are enabled by default */}
      <PierSessionOverlay
        open={activeId !== null}
        sessionId={activeId ?? ''}
        client={client}
        pushOverlayLayer={ctx.pushOverlayLayer}
        theme={ctx.theme}
        locale={ctx.locale}
        onClose={() => setActiveId(null)}
      />
    </div>
  );
}

export function register(host: PierWebPluginHost) {
  return host.registerWorkspaceView({
    id: PLUGIN_ID,
    title: { zh: '工作台看板', en: 'Studio Board' },
    placement: 'primary',
    mount(container, ctx) {
      const root = createRoot(container);
      root.render(<StudioBoardApp ctx={ctx} />);
      return {
        update(nextCtx) {
          root.render(<StudioBoardApp ctx={nextCtx} />);
        },
        dispose() {
          root.unmount();
        },
      };
    },
  });
}
```

Local build, install, and reload commands:

```bash
npm install && npm run build
pier plugin add ./
pier restart --yes   # or pier connect --restart
```

- **Restart required**: `pier plugin add ./` registers the local plugin manifest; plugins providing `web` or `server` hooks take effect after restarting the daemon (`pier restart --yes` or `pier connect --restart`) and refreshing the workbench.
- **Left-rail slot limit**: The primary left-rail area displays at most **3** `primary` views. When all 3 slots are occupied, newly added views appear under the bottom-left **More / 更多** menu and remain directly reachable via `⌘K` / `Ctrl+K`.
- **Narrow viewport tip**: Inside a `display: flex; flex-direction: column` root container, wrap `<PierLeadQuickDock>` in a container with `flex-shrink: 0` so it never clips vertically on 390px mobile screens.

> **Important best practice**: Always mount `<PierSessionOverlay />` at a stable top-level container (like `StudioBoardApp` above) — **never** inside a session card subtree that can unmount or reorder when HUD snapshots update, or the overlay will lose draft input and overlay-stack state during live refreshes.

Embedded Hubs use explicitly supplied plugins. Run `pnpm build` before using the source module. Depend on public packages and common libraries only. Run `pnpm pack:distribution` to produce an independent tarball with Node ESM, declarations, browser assets, Skill, README and license. Before publishing, verify empty startup, installation, direct consumption after restart, both access modes, guest isolation, removal, data migration, and visual desktop/mobile screenshots in both light and dark themes.
