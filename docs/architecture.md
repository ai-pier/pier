# Architecture, Lifecycle & Embedding

**English** · [简体中文](./integration.md) · [Home](../README.md) · [API Reference](./api.en.md)

AI Pier is designed as a **layered, open Agent command substrate**. You can run the built-in showcase UI out of the box, embed individual React/Vue components or SDK hooks into an existing product, or discard the web UI completely to build your own orchestrator and command center.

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

| Goal                                                         | Recommended Entry Point                                                                                                                                                                      |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build your own Agent orchestrator or command center          | Use `@ai-pier/sdk` + `GET /api/events` (SSE) + `POST /api/agent-tools`                                                                                                                       |
| Let Agents collaborate across machines and runtimes          | Register `pier mcp --access read-write` ([API Reference](./api.en.md#mcp-tools))                                                                                                             |
| Drop in a ready-to-use live session panel (React / Vue)      | Import `<PierSessionPicker />` + `<PierSessionEmbed />` (with `onOpenFile`, `enableDeliveryControls`, `enableQuestions`, and `<PierQuestionCard />`) from `@ai-pier/react` or `@ai-pier/vue` |
| Embed a full conversation timeline in React 19 or Vue 3      | Import `MessageFlow` from [`@ai-pier/react`](../packages/react/README.md) or [`@ai-pier/vue`](../packages/vue/README.md)                                                                     |
| Embed only message blocks, work disclosures, or running bars | Use `MessageBlock`, `WorkDisclosure`, `WorkSteps`, and `RunningBar` with your own navigation/composer                                                                                        |
| Build a completely custom renderer                           | Consume `@ai-pier/core/timeline` (`selectExchanges`, `groupWorkSteps`) directly                                                                                                              |
| Embed password-protected single-session shares               | Call `createSessionShare()` on owner side and `loginShare()` on guest side ([Example](../examples/session-share/README.md))                                                                  |
| Add a new native agent runtime                               | Implement `RuntimeExtension` v1 ([Runtime Extensions](./runtime-extensions.en.md))                                                                                                           |

## Key Runtime Guarantees

- **Revision-Validated Reads**: `list()`, `findWorkspaceSessions()`, `workspaceDevices()`, and `readConversation()` / `readWorkspaceConversation()` return deterministic `ETag` / `revision` hashes. Passing `ifRevision` returns `{ changed: false, revision }` when nothing changed after re-checking live permissions and visibility.
- **Windowed History & Lazy Tool Bodies**: Call `read(id, { recentTurns: 4, toolBodies: 'on-demand' })` for instant loads on 1,000-turn sessions, page backward via `readHistory(id, { before, turns })`, and hydrate heavy tool payloads lazily via `readToolBody(id, ref)`.
- **Idempotent Delivery**: Every `send`, `create`, `workspace_session_create`, `interrupt`, and `approval` carries a caller-generated UUID `requestId`. SQLite serializes writes per session via lock files and journals outcomes (`submitted` / `completed` / `failed` / `unknown`). Re-submitting the same `requestId` replays the durable receipt instead of double-sending.
- **Scoped Single-Session Share Isolation**: Guest tokens issued by `POST /api/shares/:shareId/login` are enforced in the `/api` `onRequest` hook by a strict default-deny route whitelist (`403 share_scope_denied`). Detail and compact conversation responses sanitize `cwd` to basename only, strip `pierMcp` and `device`, force `canReview: false`, and terminate live SSE streams within 100ms on password rotation or revocation.

## Embedded `<PierSessionEmbed />` & Primitives (React 19 & Vue 3, RFC-4)

`@ai-pier/react` and `@ai-pier/vue` share full feature parity on `<PierSessionEmbed />`, with progressive opt-in flags (all defaulting to `false` to preserve lightweight embeds):

- **`onOpenFile` Forwarding**: Handle `onOpenFile={(ref) => ...}` in React/Vue (or `@open-file` in Vue) to receive parsed `FileLinkRef` (`path`, `name`, `startLine`, `endLine`, `rawHref`) when clicking inline `file://` chips and open `<PierArtifactPreview />` or your own file drawer.
- **In-Flight Delivery Controls (`enableDeliveryControls`)**: Enables switching between `steer` and `queue` delivery during running turns and displays a collapsible `queuedMessages` preview bar.
- **Native Question Cards (`enableQuestions` & Standalone `<PierQuestionCard />`)**: Renders interactive single-select, multi-select, and free-text cards for `detail.pendingQuestions` via `client.answerQuestion`. You can also import **`<PierQuestionCard />`** standalone from both `@ai-pier/react` and `@ai-pier/vue` (`request`/`requests`, `sessionId`, `client`/`onSubmit`, `collapsible`, `locale`, `embedded`).
- **Zero-Jump Upward History & Multi-Answer Exchanges**: Upward scroll automatically loads earlier history pages with zero-jump scroll anchoring; `@ai-pier/core/timeline` (`selectExchanges`) splits multiple `phase: 'final_answer'` wakeups under the same `turnId` into independent top-level exchanges; `enableReplyControls` displays standard `read-only` permission labels.

## Multi-Tenant Hub, Cloud-Native Storage & Subpath Reverse Proxy (RFC-1 / 3 / 5 / 6)

When embedding `@ai-pier/hub` (`await createPierHub(...)`) inside a multi-user platform BFF:

- **Read-Only Fork & Permission Ceiling Lock (RFC-1)**: `HubSessionAction` adds `'fork-readonly'`; creating or forking a session with `maxPermissionMode` persists an immutable server-side permission ceiling, returning `403 permission_locked` on any send, child fork, or approval exceeding the ceiling.
- **Hidden / Ephemeral Sessions & Delegated Ownership (RFC-3)**: `client.create` and `client.fork` accept `visibility: 'hidden'`, `ephemeral: true`, and `delegatedOwnerId`. Hidden sessions are omitted from default listings unless requested with `client.list({ includeHidden: true })` / `client.refreshCatalog({ includeHidden: true })` (tenant-scoped).
- **Pluggable Async Storage & Optional PostgreSQL Backend (RFC-5 Phase 1)**: Keeps zero-config local `node:sqlite` by default when no external database is configured. For stateless container / Kubernetes / PaaS deployments, configure `PIER_DATABASE_URL` (with optional `PIER_DATABASE_SCHEMA` and `PIER_DATABASE_SSL`) or pass `database` / `storage: createPostgresHubStorage(...)` (supporting `password: async () => token` short-lived IAM token callbacks and host-managed `pg.Pool` reuse with zero cloud-vendor SDK coupling). Explicit PostgreSQL configuration fails fast on unreachable hosts, invalid schemas, auth errors, or migration failures rather than silently falling back to SQLite. **Phase 1** covers `DevicesStore` and `SendJournal` (paired device credentials, one-time pairing codes, send idempotency, permission ceiling locks, hidden/ephemeral session isolation, and `SessionGrant` tokens); **Phase 2** plans to extend storage adapters to `EventStore` and plugin state.
- **Same-Origin Subpath Reverse Proxy (RFC-6)**: Configure `createPierHub({ publicBasePath: '/pier-hub', trustForwardedPrefix: true })` (or `PIER_PUBLIC_BASE_PATH` / `PIER_TRUST_FORWARDED_PREFIX`) to adapt the `pier_assets` cookie `Path` (`<basePath>/api/plugins/`) and `; Secure` attribute automatically, matching path-prefixed `hubOrigin` device enrollment (`https://host.example/pier-hub`).

## Customizing Reads, Caching & Reconnection (`lifecycle`)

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
