# PierPlugin v1 standard and development guide

[简体中文](./plugins.md) · [Docs](./README.md) · [Reference implementation](../plugins/matters/src/index.ts)

The Pier core substrate (`@ai-pier/cli`, `createPierHub`, `Dockerfile.hub`) loads **zero capability plugins by default**. When bootstrapping with the one-command installer `npx -y @ai-pier/setup`, the recommended official plugins (`matters`, `terminal`, `preview`) and bundled Skill are installed automatically for out-of-the-box convenience (pass `--minimal` or `--no-plugins` to keep zero plugins). A plugin package can contribute HTTP routes, session hooks, MCP tools, CLI commands, Skill sections and browser UI. Install trusted code only. Plugins share the Node process or browser origin. Native runtimes retain ownership of their sessions and profiles.

## Official Plugin Suite (8 Independent Packages)

All 8 official plugins implement `PierPlugin v1` with zero core coupling and can be installed individually or all at once in a single command:

```sh
pier plugin add matters terminal preview usage files git screen cron
pier connect --restart
pier skill install --target all
```

| Alias      | Package                    | Capability Summary                                                                                                                      |
| ---------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `matters`  | `@ai-pier/plugin-matters`  | Recursive Matters, ancestor-inherited shared memory, session roster index, and non-blocking multi-coordinator delegation                |
| `terminal` | `@ai-pier/plugin-terminal` | Cross-device interactive remote PTY terminal (`node()` + `openDeviceStream` + xterm.js) in `workbench.sidePane`                         |
| `preview`  | `@ai-pier/plugin-preview`  | Cross-device headless Chromium & local dev-server preview with loopback anti-SSRF protection and Composer element/screenshot capture    |
| `usage`    | `@ai-pier/plugin-usage`    | Cross-device federated token & cost analytics across Claude Code, Codex, and Agy with a workspace view plus React/Vue dashboards        |
| `files`    | `@ai-pier/plugin-files`    | Cross-device workspace file explorer, search, and text editor with `realpath` sandboxing and optimistic locking in `workbench.sidePane` |
| `git`      | `@ai-pier/plugin-git`      | Cross-device Git status, unified diff review with line comments appended to Composer drafts, staging, and local commits                 |
| `screen`   | `@ai-pier/plugin-screen`   | Cross-device loopback-only VNC/RFB 3.8 viewer & controller over outbound WSS tunnels with read-only filtering and screenshot capture    |
| `cron`     | `@ai-pier/plugin-cron`     | Zero-dependency 5-field Cron & one-shot task scheduler with SQLite persistence, reentrancy lock, safe session dispatch & workspace view |

## Install and migrate

Easiest way: let your Agent install and reload them, or run in your terminal:

```sh
# Install all 8 official plugins at once (or pick any subset of aliases)
pier plugin add matters terminal preview usage files git screen cron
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

The built-in aliases `matters`, `terminal`, `preview`, `usage`, `files`, `git`, `screen`, and `cron` resolve to `@ai-pier/plugin-*`. Restarting a running daemon is only required when a plugin declares `server` or `web` capabilities (`restartRequired: true`); pure CLI + Skill plugins return `restartRequired: false` and do not require a daemon restart. Relaunch a foreground `pier serve` manually. Reconnect MCP, reload the workspace, and run `pier skill status` or `pier skill install` to verify or sync local Skills. Keep the original state directory to migrate `matters.sqlite` in place. Run `pier plugin remove matters` and restart to disable it: plugin state under `plugin-data/<id>` and databases remain on disk, while unreferenced `<stateDir>/plugin-packages/install-*` directories are automatically reclaimed.

`pier plugin add <targets...>` accepts npm names with optional versions, local tarballs, package directories and ESM files. Supply `--options '{"coalesceMs":250}'` for a single target. Use `--registry <url>` to select a private or custom npm registry and `--upgrade` to reinstall; the saved `registry` is persisted in `plugins.json` and automatically reused on subsequent `--upgrade` runs when `--registry` is omitted. Failed `npm install` calls emit a redacted diagnostic summary (clearly distinguishing 401/403 private registry auth failures, 404 package not found, and network timeouts without ever printing tokens or passwords). npm packages and tarballs install under `<stateDir>/plugin-packages/` with lifecycle scripts disabled. Local files and directories register an absolute entry path. Remove by ID or path. The default manifest is `<stateDir>/plugins.json`. To override it set `PIER_PLUGINS_CONFIG` to an absolute path. A minimal manifest looks like this.

```json
[{ "module": "/opt/pier/example.mjs", "options": {} }]
```

If an entry breaks, repair the module or use `pier plugin list` and remove it. CLI-only extensions still use `pier extension` and `cli-extensions.json`. Native runtime and provider integrations use [RuntimeExtension](./runtime-extensions.en.md) and [ProviderExtension](./extensions.en.md).

## Build a package

Import the [public contract](../packages/core/src/plugin.ts) from `@ai-pier/core/plugin` or `@ai-pier/core/runtime`. Default-export a version 1 object. IDs must match `^[a-z0-9][a-z0-9._-]{0,63}$` and tool names must match `^[a-z][a-z0-9_]{1,63}$`. Duplicate IDs, conflicting tools, incompatible versions and missing assets prevent startup.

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
- Observe native activities and human takeover via `onEvent` and `onHumanSend`. Use `listSessions`, `readSession`, `readSessionConfiguration` and `sendSystemMessage` for session operations. Call `notifyWorkspaceChange()` after changes. Log source, operation ID and outcome only.
- Cross-device execution and real-time streaming substrate:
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

| Endpoint                                            | Behavior                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                                  | `PierClient.plugins()` returns summaries with route availability, tool count, CLI, Web and Skill flags and optional asset URLs.                                           |
| `GET /api/agent/tools?access=read`                  | `pluginAgentTools(access)` lists plugin tools only. Read mode excludes write tools. Use `read-write` for all tools.                                                       |
| `POST /api/agent/tools/:toolName?access=read-write` | Send an argument object. Core names take precedence. Invalid input returns 400 and forbidden writes return 403. The original `POST /api/agent-tools` supports core calls. |

Plugin routes and assets require workspace administrator access. Share guests cannot access them. MCP discovers tools at startup for its access mode and preserves plugin JSON Schemas. Core offers 7 read or 16 read-write tools. With Matters these counts become 9 and 25.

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

Other slots are `session.header.actions`, `thread.top`, `new-session.fields`, `workbench.sidePane` and `overlay`. Retain the mounted node and update it via `update(context)`. In addition, the web host provides `registerSidePaneTab` / `openSidePaneTab` for persistent side-pane tabs (`terminal`, `preview`, `files`, `git`, `screen`) and `registerWorkspaceView` / `openWorkspaceView` for full workspace views (`usage` analytics, `cron` scheduler). When rendering grouped session lists inside `sidebar.top`, call `context.mountSessionRow(li, { session, pills, indent })` to reuse the host's native `AgentLogo`, compact timestamps, activity/MCP/device badges and light/dark styles instead of duplicating session-row markup. Side-pane tabs and web plugins can call `appendComposerContext({ text, markdown, images, focus, sessionId })` to safely append draft text/markdown or image attachments and focus the session composer (draft-only; never auto-sends), and register global commands via `registerCommand(...)` / `getRegisteredCommands()` (consumed by `CommandBar` and keyboard shortcuts with zero extra UI overhead when no plugins register commands). A field calls `context.setPluginData(value)` to write its own key or passes undefined to clear it. Use `request`, `getState`, `subscribe`, `selectSession`, `openNewSession` and `refreshCatalog` for workspace interactions. Call `invalidate()` when plugin state changes. Register bubble text and pills via `registerBubbleTransformer`, session scores and labels via `registerMentionRanker`, and grouped `hiddenSessionIds` via `registerSidebarPartitioner`.

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';

const hub = createPierHub({ stateDir, plugins: [createMattersPlugin()] });
const workspace = await new MattersClient(client).mattersWorkspace();
```

Embedded Hubs use explicitly supplied plugins. Run `pnpm build` before using the source module. Depend on public packages and common libraries only. Run `pnpm pack:distribution` to produce an independent tarball with Node ESM, declarations, browser assets, Skill, README and license. Before publishing, verify empty startup, installation, direct consumption after restart, both access modes, guest isolation, removal, data migration, and visual desktop/mobile screenshots in both light and dark themes.
