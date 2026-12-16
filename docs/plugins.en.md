# PierPlugin v1 standard and development guide

[简体中文](./plugins.md) · [Docs](./README.md) · [Reference implementation](../plugins/matters/src/index.ts)

The Pier core substrate (`@ai-pier/cli`, `createPierHub`, `Dockerfile.hub`) loads **zero capability plugins by default**. When bootstrapping with the one-command installer `npx -y @ai-pier/setup`, the recommended official plugins (`matters`, `terminal`, `preview`) and bundled Skill are installed automatically for out-of-the-box convenience (pass `--minimal` or `--no-plugins` to keep zero plugins). A plugin package can contribute HTTP routes, session hooks, MCP tools, CLI commands, Skill sections and browser UI. Install trusted code only. Plugins share the Node process or browser origin. Native runtimes retain ownership of their sessions and profiles.

## Install and migrate

In CLI workspaces, administrators can review installed and available plugins in **Plugins** and confirm installation or removal of Matters, Terminal and Preview. Web installation uses bundled code only. Manage externally loaded plugins through their original configuration. After registration changes, restart the service, refresh the page and reconnect MCP. Removal preserves plugin data.

To expose a **Configure** button, call `host.registerSlot('settings.plugin', mount)`. The host mounts only the selected plugin and provides `{ isEn }`. The plugin handles its own settings and persistence.

Easiest way: let your Agent install and reload them, or run in your terminal:

```sh
# Install all recommended official plugins at once (included by default via npx -y @ai-pier/setup)
pier plugin add matters terminal preview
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

The alias `matters` resolves to `@ai-pier/plugin-matters`. Restart only if a background daemon is running. Relaunch a foreground `pier serve` manually. Reconnect MCP, reload the workspace and run `pier skill install` to update any installed Skill. Keep the original state directory to migrate `matters.sqlite` in place. Run `pier plugin remove matters` and restart to disable it. The database and package files remain on disk.

`pier plugin add <targets...>` accepts npm names with optional versions, local tarballs, package directories and ESM files. Supply `--options '{"coalesceMs":250}'` for a single target. Use `--registry <url>` to select a registry and `--upgrade` to reinstall. npm packages and tarballs install under `<stateDir>/plugin-packages/` with lifecycle scripts disabled. Local files and directories register an absolute entry path. Remove by ID or path. The default manifest is `<stateDir>/plugins.json`. To override it set `PIER_PLUGINS_CONFIG` to an absolute path. A minimal manifest looks like this.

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
- In `cli(ctx)` mount commands on the Commander root `ctx.program`. Reuse `ctx.client()` and `ctx.output()`. Typed clients share authentication and error handling via `PierClient.requestJson<T>(path, init)`. A `skill` string or synchronous or asynchronous factory contributes a section after the core Skill in manifest order.

## Discovery and authorization

| Endpoint                                            | Behavior                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/plugins`                                  | `PierClient.plugins()` returns summaries with route availability, tool count, CLI, Web and Skill flags and optional asset URLs.                                           |
| `GET /api/agent/tools?access=read`                  | `pluginAgentTools(access)` lists plugin tools only. Read mode excludes write tools. Use `read-write` for all tools.                                                       |
| `POST /api/agent/tools/:toolName?access=read-write` | Send an argument object. Core names take precedence. Invalid input returns 400 and forbidden writes return 403. The original `POST /api/agent-tools` supports core calls. |

Administrators can fetch `{ plugins, restartRequired }` with `GET /api/plugin-management`. Each entry reports manifest registration (`installed`), runtime status (`active`) and whether the UI can change registration (`managed`). Send an empty-body `POST` to `/api/plugin-management/:id/install` or `/api/plugin-management/:id/remove` for an updated inventory. Embedded applications register plugins directly.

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

Other slots are `session.header.actions`, `new-session.fields` and `overlay`. Retain the mounted node and update it via `update(context)`. When rendering grouped session lists inside `sidebar.top`, call `context.mountSessionRow(li, { session, pills, indent })` to reuse the host's native `AgentLogo`, compact timestamps, activity/MCP/device badges and light/dark styles instead of duplicating session-row markup. A field calls `context.setPluginData(value)` to write its own key or passes undefined to clear it. Use `request`, `getState`, `subscribe`, `selectSession`, `openNewSession` and `refreshCatalog` for workspace interactions. Call `invalidate()` when plugin state changes. Register bubble text and pills via `registerBubbleTransformer`, session scores and labels via `registerMentionRanker`, and grouped `hiddenSessionIds` via `registerSidebarPartitioner`.

```ts
import { createPierHub } from '@ai-pier/hub';
import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';

const hub = createPierHub({ stateDir, plugins: [createMattersPlugin()] });
const workspace = await new MattersClient(client).mattersWorkspace();
```

Embedded Hubs use explicitly supplied plugins. Run `pnpm build` before using the source module. Depend on public packages and common libraries only. Run `pnpm pack:distribution` to produce an independent tarball with Node ESM, declarations, browser assets, Skill, README and license. Before publishing, verify empty startup, installation, direct consumption after restart, both access modes, guest isolation, removal, data migration, and visual desktop/mobile screenshots in both light and dark themes.
