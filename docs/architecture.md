# Architecture, Lifecycle & Embedding

**English** · [简体中文](./integration.md) · [Quick Start](../examples/README.md) · [API Reference](./api.en.md) · [Plugins](./plugins.en.md)

**A layered, open Agent control-plane substrate: run the built-in workbench out of the box, drop React 19 / Vue 3 primitives into your app, or build a custom orchestrator directly on HTTP/SSE, MCP, and SDK.** Origin runtimes remain the sole source of truth for conversation and execution facts.

| Your Goal                                                   | Recommended Layer                                                      | Entry Point                                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Run the full workbench immediately**                      | 1-minute setup + built-in showcase UI                                  | [Quick Start](../examples/README.md) · [Workspace](./workspace.en.md)                             |
| **Embed live session panels in minutes**                    | `<PierSessionPicker />` + `<PierSessionEmbed />` + 5 Wave 3 primitives | [Embedded Primitives](#embedded-piersessionembed-and-primitives-react-19-vue-3-rfc-4)             |
| **Cross-machine Agent collaboration / custom orchestrator** | 16 core MCP tools, HTTP/SSE & `@ai-pier/sdk/lifecycle`                 | [API Reference](./api.en.md) · [Lifecycle](#customizing-reads-caching-and-reconnection-lifecycle) |
| **Multi-tenant BFF / private runtimes**                     | `@ai-pier/hub`, `PierPlugin v1`, `RuntimeExtension v1`                 | [Enterprise Hub](../packages/hub/README.md) · [Runtime Extensions](./runtime-extensions.en.md)    |

## Layer Responsibilities

| Layer                        | Packages / Modules                                  | Responsibilities                                                                                                                                                                                                                                                     |
| ---------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Origin Runtimes**          | [`RuntimeExtension` v1](./runtime-extensions.en.md) | Discover native sessions, read authoritative history and live activity, and deliver turns/approvals/interrupts only when the native runtime confirms ownership.                                                                                                      |
| **Core Contracts**           | `@ai-pier/core`                                     | Defines `Session`, `Detail`, `Message`, `TurnSummary`, `Activity`, `Access`, `PierEvent`, `SessionShare`, and `RuntimeExtension`. Provides headless reducers (`selectExchanges`, `groupWorkSteps`, `applyLiveConversation`).                                         |
| **Daemon & Federation**      | `apps/daemon` (`@ai-pier/cli`)                      | Fastify HTTP/SSE/WSS server, SQLite durable send journal, per-session write locks, pinned multi-device hub/node routing, server-enforced single-session sharing, CLI, and stdio MCP server.                                                                          |
| **Typed Client & Lifecycle** | `@ai-pier/sdk`                                      | Typed `PierClient`, local auth helper (`@ai-pier/sdk/local`), MCP server config helper, and framework-agnostic TanStack Query cache + SSE watcher (`@ai-pier/sdk/lifecycle`).                                                                                        |
| **Embeddable UI & Showcase** | `@ai-pier/react`, `@ai-pier/vue`, `apps/web`        | Reusable `MessageFlow`, `RunningBar`, `TurnImages`, `CardHost`, and QuickJS-sandboxed `HtmlPreview`. `apps/web` assembles them into a multi-device Console (with cross-device `@session` context handoff), Mesh collaboration view, and isolated guest share viewer. |

```mermaid
flowchart LR
  N[Native Runtimes] --> D[Runtime Adapters & Daemon]
  D --> A[Agents / MCP / CLI / SDK]
  D --> F[Normalized Session & Message Facts]
  B[Custom Agent Backends] --> H[Host Mapping Layer]
  H --> F
  F --> V[React 19 / Vue 3 / Custom UI]
```

## Choosing Your Integration Granularity

| Goal                                                         | Recommended Entry Point                                                                                                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build your own Agent orchestrator or command center          | Use `@ai-pier/sdk` + `GET /api/events` (SSE) + `POST /api/agent-tools`                                                                                                                                        |
| Let Agents collaborate across machines and runtimes          | Register `pier mcp --access read-write` ([API Reference](./api.en.md#mcp-tools))                                                                                                                              |
| Drop in a ready-to-use live session panel (React / Vue)      | Import `<PierSessionPicker />` + `<PierSessionEmbed />` (with `theme`, `onOpenFile`, `enableDeliveryControls`, `enableQuestions`, and `<PierQuestionCard />`) from `@ai-pier/react` or `@ai-pier/vue`         |
| Embed cross-device attention, devices, create/share/fork UI  | Import `PierAttentionList`, `PierDevicesPanel`, `PierNewSessionDialog`, `PierShareDialog`, and `PierForkDialog` from `@ai-pier/react` or `@ai-pier/vue`, and add `pierHtmlRuntime()` from `@ai-pier/sdk/vite` |
| Embed a full conversation timeline in React 19 or Vue 3      | Import `MessageFlow` from [`@ai-pier/react`](../packages/react/README.md) or [`@ai-pier/vue`](../packages/vue/README.md)                                                                                      |
| Embed only message blocks, work disclosures, or running bars | Use `MessageBlock`, `WorkDisclosure`, `WorkSteps`, and `RunningBar` with your own navigation/composer                                                                                                         |
| Build a completely custom renderer                           | Consume `@ai-pier/core/timeline` (`selectExchanges`, `groupWorkSteps`) directly                                                                                                                               |
| Embed password-protected single-session shares               | Call `createSessionShare()` on owner side and `loginShare()` on guest side ([Example](../examples/session-share/README.md))                                                                                   |
| Add a new native agent runtime                               | Implement `RuntimeExtension` v1 ([Runtime Extensions](./runtime-extensions.en.md))                                                                                                                            |

## Key Runtime Guarantees

- **Revision-Validated Reads**: `list()`, `findWorkspaceSessions()`, `workspaceDevices()`, and `readConversation()` / `readWorkspaceConversation()` return deterministic `ETag` / `revision` hashes. Passing `ifRevision` returns `{ changed: false, revision }` when nothing changed after re-checking live permissions and visibility.
- **Windowed History & Lazy Tool Bodies**: Call `read(id, { recentTurns: 4, toolBodies: 'on-demand' })` for instant loads on 1,000-turn sessions, page backward via `readHistory(id, { before, turns })`, and hydrate heavy tool payloads lazily via `readToolBody(id, ref)`.
- **Idempotent Delivery**: Every `send`, `create`, `workspace_session_create`, `interrupt`, and `approval` carries a caller-generated UUID `requestId`. SQLite serializes writes per session via lock files and journals outcomes (`submitted` / `completed` / `failed` / `unknown`). Re-submitting the same `requestId` replays the durable receipt instead of double-sending.
- **Scoped Single-Session Share Isolation**: Guest tokens issued by `POST /api/shares/:shareId/login` are enforced in the `/api` `onRequest` hook by a strict default-deny route whitelist (`403 share_scope_denied`). Detail and compact conversation responses sanitize `cwd` to basename only, strip `pierMcp` and `device`, force `canReview: false`, and terminate live SSE streams within 100ms on password rotation or revocation.

## Embedded PierSessionEmbed and Primitives (React 19, Vue 3, RFC-4)

`@ai-pier/react` and `@ai-pier/vue` share full feature parity on `<PierSessionEmbed />`, with progressive opt-in flags (all defaulting to `false` to preserve lightweight embeds):

- **`onOpenFile` Forwarding**: Handle `onOpenFile={(ref) => ...}` in React/Vue (or `@open-file` in Vue) to receive parsed `FileLinkRef` (`path`, `name`, `startLine`, `endLine`, `rawHref`) when clicking inline `file://` chips and open `<PierArtifactPreview />` or your own file drawer.
- **In-Flight Delivery Controls (`enableDeliveryControls`)**: Enables switching between `steer` and `queue` delivery during running turns and displays a collapsible `queuedMessages` preview bar.
- **Native Question Cards (`enableQuestions` & Standalone `<PierQuestionCard />`)**: Renders interactive single-select, multi-select, and free-text cards for `detail.pendingQuestions` via `client.answerQuestion`. You can also import **`<PierQuestionCard />`** standalone from both `@ai-pier/react` and `@ai-pier/vue` (`request`/`requests`, `sessionId`, `client`/`onSubmit`, `collapsible`, `locale`, `embedded`).
- **Zero-Jump Upward History & Multi-Answer Exchanges**: Upward scroll automatically loads earlier history pages with zero-jump scroll anchoring; `@ai-pier/core/timeline` (`selectExchanges`) splits multiple `phase: 'final_answer'` wakeups under the same `turnId` into independent top-level exchanges; `enableReplyControls` displays standard `read-only` permission labels.

- **Public Replies & Work Boundaries**: `phase` records native reply completion, not text importance. All public assistant text (including brief commentary, stage reports and unphased legacy replies) stays directly visible exactly once in native order. `Exchange.content` interleaves these replies with independently collapsible structured work runs; only tools, reasoning and other structured trace items belong inside `WorkDisclosure`. Mixed action headings count both named tools and classified commands/files.

## Wave 3 Embedded UI Primitives (React 19 & Vue 3 Parity)

Both `@ai-pier/react` and `@ai-pier/vue` symmetrically export 5 standalone, zero-glue workspace primitives sharing the same `client` / `hubOrigin` / `token` / `theme` (`'light' | 'dark'`) / `locale` (`'zh' | 'en'`), `SharedEventStream`, and `--pier-*` CSS tokens as `PierSessionEmbed`:

- **`PierAttentionList`**: Backed by unified `GET /api/attention` + live SSE (including plugin attention events). Supports clicking to navigate (`onSelectSession` / `@select-session`), explicit Handle action (`onAction` / `@action`), dismissing/restoring failed items, and clean empty state.
- **`PierDevicesPanel`**: Displays local Hub/Node and paired remote devices, online status, OS/session-count/runtime capability badges, one-click pair code issuance + copyable connect command, rename, revoke, and offline pruning.
- **`PierNewSessionDialog`**: Cross-device session creation dialog/inline panel (device, runtime, built-in `PierDirectoryPicker`, provider, model/effort, permission mode with optional `maxPermissionMode` ceiling + elevated permission guard, initial prompt) calling `onCreated(receipt)` / `@created`.
- **`PierShareDialog`**: Manages passworded single-session share links (read-only/reply, TTL, random/custom password, rotate password, revoke) and passwordless `SessionGrant` capability tokens.
- **`PierForkDialog`**: Supports **Normal Fork** and **Read-only Fork** (`defaultForkMode?: 'normal' | 'read-only'`, `allowReadOnlyFork`, `readOnlyOnly`, plus `visibility` / `ephemeral` / `delegatedOwnerId`). Read-only Fork locks the permission mode selector to the runtime's read-only ceiling, shows an explicit locked-permission notice, and persists server-enforced `maxPermissionMode`.

```tsx
// React 19 example (symmetric imports available from '@ai-pier/vue' + '@ai-pier/vue/styles.css')
import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
import {
  PierAttentionList,
  PierDevicesPanel,
  PierNewSessionDialog,
  PierShareDialog,
  PierForkDialog,
} from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const client = new PierClient({ baseUrl: '/pier-hub', token });
const eventStream = createSharedEventStream(client);

<PierAttentionList client={client} eventStream={eventStream} theme="dark" onSelectSession={(id) => open(id)} />
<PierDevicesPanel client={client} eventStream={eventStream} theme="dark" />
<PierNewSessionDialog client={client} open={newOpen} theme="dark" onCreated={(r) => open(r.sessionId)} onClose={() => setNewOpen(false)} />
<PierShareDialog client={client} sessionId={activeId} open={shareOpen} theme="dark" onClose={() => setShareOpen(false)} />
<PierForkDialog client={client} sessionId={activeId} open={forkOpen} defaultForkMode="read-only" theme="dark" onForked={(r) => open(r.sessionId)} onClose={() => setForkOpen(false)} />
```

## Browser plugin host (RFC-7 Phase 1)

`@ai-pier/sdk` and `@ai-pier/sdk/plugins` expose the same framework-independent runtime. Each instance owns discovery, plugin registrations, visibility watchers, failures, stylesheet links and open tab keys. Applications own session state, routing and draft storage. The standalone Web app supplies its query cache and composer through this same boundary.

```ts
import { PierClient, createPierWebPluginHost } from '@ai-pier/sdk';

const client = new PierClient({ token, baseUrl: '/pier-hub' });
const host = createPierWebPluginHost(client, {
  allowPlugins: ['files', 'git', 'usage', 'preview'],
  denyPlugins: ['preview'],
  actions: { appendComposerContext: appendLocalDraft },
});
await host.ready;
const unsubscribe = host.subscribe(() => renderDiagnostics(host.getSnapshot().failures));
```

With React 19, import the components and `@ai-pier/react/styles.css` from the React package. Vue 3 exports the same components and `@ai-pier/vue/styles.css`. Pass the runtime as `host={host}` in JSX or `:host="host"` in a Vue template.

```tsx
<PierPluginHost host={host}>
  <PierToolsMenu sessionId={session.id} session={session} showHeaderActions locale="en" />
  <PierPluginSlot name="overlay" />
  <PierSidePane />
</PierPluginHost>
```

- Call `unsubscribe()` and `host.dispose()` when the external owner is done. Passing `client` and options directly to the provider gives it lifecycle ownership. A supplied shared event stream stays owned by its creator.
- `usePierPluginHost()` exposes the runtime in React and a shallow ref in Vue. The menu passes the active session context to the pane. To control tab state, pass `openTabIds` and `activeTabId` to both, handle `onOpenTab` / `onToggleTab` and the pane's select and close events, and supply `pluginTabs={host.sidePaneTabs}` for explicit registrations. Keys use `pluginId:tabId`.
- The proxy preserves the browser's Host header, strips the prefix on the upstream request and forwards the asset cookie. Configure `publicBasePath: '/pier-hub'` on the Hub. See [browser plugin integration](plugins.en.md#embedding-the-browser-host) for filtering, errors and cleanup.

## Shared session sidebar (RFC-7 Phase 2)

The Web app, React 19 and Vue 3 use the same sidebar model, row renderer and rename dialog. The Web app supplies its cached catalog, dismissal watermarks and mutation callbacks. In an embed, omit `sessions` for a live catalog from `client.list()` and the shared event stream. Passing an array, even an empty one, gives the caller ownership of catalog updates. Selection always uses the public session ID.

The following examples assume a configured `client` and `eventStream = createSharedEventStream(client)`. Import the components and `styles.css` from the corresponding framework package. The [integration guide](integration.md#拼装带会话侧栏的工作台rfc-7-phase-2) includes complete imports.

```tsx
// React 19
const [id, select] = useState('');
return (
  <PierPluginHost client={client} eventStream={eventStream}>
    <PierSessionSidebar
      client={client}
      selectedSessionId={id}
      onSelectSession={select}
      renderSessionExtra={(session) => <small>{session.agent}</small>}
      locale="en"
    />
    {id && <PierToolsMenu sessionId={id} locale="en" />}
    {id && (
      <PierSessionEmbed client={client} eventStream={eventStream} sessionId={id} locale="en" />
    )}
    <PierSidePane />
  </PierPluginHost>
);
```

```vue
<!-- Vue 3, with const id = ref('') in setup -->
<PierPluginHost :client="client" :event-stream="eventStream">
  <PierSessionSidebar :client="client" :selected-session-id="id" locale="en" @select-session="id = $event">
    <template #session-extra="{ session }"><small>{{ session.agent }}</small></template>
  </PierSessionSidebar>
  <PierToolsMenu v-if="id" :session-id="id" locale="en" />
  <PierSessionEmbed v-if="id" :client="client" :event-stream="eventStream" :session-id="id" locale="en" />
  <PierSidePane />
</PierPluginHost>
```

A runtime binds one mounted sidebar. Explicit host actions take precedence, including `getState`, `selectSession`, `openNewSession` and `refreshCatalog`. Otherwise the binding exposes the complete catalog and forwards actions to the sidebar callbacks. The partitioner sees the full catalog, while `sidebar.top` receives filtered sessions and a stable `mountSessionRow` handle. Plugin-owned containers host the same row through a portal. This preserves menus, theme and host content in each group. No tree is mounted when the slot has no registrations. The sidebar supplies the plugin overlay slot by default. Set `showPluginOverlays={false}` if the application mounts it separately.

Use `onNewSession` / `@new-session` to open a form with the optional plugin seed. The default rename action calls `PATCH /api/sessions/:id` through the client. An `onRenameSession` / `@rename-session` handler takes over persistence and receives `(id, title)`, with `null` for reset. React's `headerExtra` and `footerExtra` map to Vue's `#header-extra` and `#footer-extra`.

## Official Vite Plugin (`@ai-pier/sdk/vite` -> `pierHtmlRuntime()`)

Configure QuickJS HTML sandbox assets, strict CSP headers, subpath reverse-proxy prefixes, dev HTTP/SSE/WS proxying, and optional virtual style/runtime modules in one line (re-exported by `@ai-pier/react/vite` and `@ai-pier/vue/vite` as `pierHtmlRuntime` / `pierHtmlRuntimePlugin`):

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { pierHtmlRuntime } from '@ai-pier/sdk/vite';

export default defineConfig({
  base: '/console/',
  plugins: [
    pierHtmlRuntime({
      outDir: 'pier-html',
      proxy: {
        target: 'http://127.0.0.1:4477',
        prefix: '/pier-hub', // strips prefix and injects X-Forwarded-Prefix for RFC-6 parity
      },
      styles: 'react', // or 'vue' for `import 'virtual:ai-pier/styles.css'`
      themeTokens: { '--pier-accent': '#2563eb' },
    }),
  ],
});
```

- Automatically defines `__PIER_HTML_RUNTIME_ASSETS__` so `<HtmlPreview />` and `<PierSessionEmbed />` resolve `<base><outDir>/` under any reverse-proxy prefix without manual prop plumbing.
- Exposes typed virtual modules `virtual:ai-pier/runtime` (`{ base, outDir, htmlRuntimeAssets, hubBaseUrl, apiPrefix }`) and `virtual:ai-pier/styles.css`.

## Multi-Tenant Hub, Cloud-Native Storage & Subpath Reverse Proxy (RFC-1 / 3 / 5 / 6)

When embedding `@ai-pier/hub` (`await createPierHub(...)`) inside a multi-user platform BFF:

- **Read-Only Fork & Permission Ceiling Lock (RFC-1)**: `HubSessionAction` adds `'fork-readonly'`; creating or forking a session with `maxPermissionMode` persists an immutable server-side permission ceiling, returning `403 permission_locked` on any send, child fork, or approval exceeding the ceiling.
- **Hidden / Ephemeral Sessions & Delegated Ownership (RFC-3)**: `client.create` and `client.fork` accept `visibility: 'hidden'`, `ephemeral: true`, and `delegatedOwnerId`. Hidden sessions are omitted from default listings unless requested with `client.list({ includeHidden: true })` / `client.refreshCatalog({ includeHidden: true })` (tenant-scoped).
- **Pluggable Async Storage, PostgreSQL Backend & Cross-Instance Event Bus (RFC-5 Phase 1 + 2)**: Keeps zero-config local `node:sqlite` and an in-process `HubEventBus` by default when no external database is configured. For stateless container / Kubernetes / PaaS deployments, configure `PIER_DATABASE_URL` (with optional `PIER_DATABASE_SCHEMA` and `PIER_DATABASE_SSL`) or pass `database` / `storage: createPostgresHubStorage(...)` (supporting `password: async () => token` short-lived IAM token callbacks and host-managed `pg.Pool` reuse with zero cloud-vendor SDK coupling). Explicit PostgreSQL configuration fails fast on unreachable hosts, invalid schemas, auth errors, or migration failures rather than silently falling back to SQLite. Persists **`DevicesStore`**, **`SendJournal`**, and **`EventStore`** (paired device credentials, one-time pairing codes, send idempotency, permission ceiling locks, hidden/ephemeral session isolation, `SessionGrant` tokens, durable event streams, and catalog state), exposes controlled `PierPluginServerHost.database` to official plugins (`matters`, `cron`, `usage`) with automatic prefixed table migrations, and activates **`HubEventBus`** over **`PG LISTEN/NOTIFY`** (with exponential-backoff reconnect and self-echo suppression) for cross-replica `catalog.changed`, `event.appended`, `attention.changed`, and `device.status` fan-out.
- **Same-Origin Subpath Reverse Proxy (RFC-6)**: Configure `createPierHub({ publicBasePath: '/pier-hub', trustForwardedPrefix: true })` (or `PIER_PUBLIC_BASE_PATH` / `PIER_TRUST_FORWARDED_PREFIX`) to adapt the `pier_assets` cookie `Path` (`<basePath>/api/plugins/`) and `; Secure` attribute automatically, matching path-prefixed `hubOrigin` device enrollment (`https://host.example/pier-hub`).

## Customizing Reads, Caching, and Reconnection (`lifecycle`)

`@ai-pier/sdk/lifecycle` provides framework-agnostic `createPierLifecycle` on top of TanStack `QueryClient`:

```ts
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';

const pier = createPierLifecycle(client, queryClient, {
  scope: 'my-command-platform',
  batchMs: 100,
  onRead: ({ resource, outcome, durationMs }) => recordMetric(resource, outcome, durationMs),
});

const stop = pier.watch({
  session: sessionId,
  after: savedCursor,
  onConnection: showConnectionState,
  onObservation: recordEvent,
});

const detail = await queryClient.fetchQuery(pier.detailOptions(sessionId));
// Call stop() when unmounting.
```

- `detailOptions`, `liveOptions`, `historyOptions`, `toolBodyOptions`, `operationOptions`, and `conversationOptions` isolate cache keys by `scope` and session ID.
- Pair `liveOptions(id)` with `applyLiveConversation` from `@ai-pier/core/live` so `message.delta` bursts stream smoothly without overwriting canonical history.
- Use `visiblePierData(data, error)` to immediately hide stale cached snapshots after `401`, `403`, or `404`.

## Custom Business Cards & HTML Sandbox

- Emit `presentation: { kind: 'card', card: { type, version, summary, data } }` to render domain-specific approval or workflow cards. Register renderers by `(type, version)` in Vue (`createPierCards`) or React (`renderers`), falling back cleanly to `summary`.
- For QuickJS-sandboxed `HtmlPreview`, deploy the static runtime assets during build via `buildHtmlRuntime(distDir)` and serve them from `/assets/pier-html/` with strict CSP headers (see [server.ts](../apps/daemon/src/server.ts)).
