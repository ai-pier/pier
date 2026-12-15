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

| Goal                                                         | Recommended Entry Point                                                                                                     |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Build your own Agent orchestrator or command center          | Use `@ai-pier/sdk` + `GET /api/events` (SSE) + `POST /api/agent-tools`                                                      |
| Let Agents collaborate across machines and runtimes          | Register `pier mcp --access read-write` ([API Reference](./api.en.md#mcp-tools))                                            |
| Embed a full conversation timeline in React 19 or Vue 3      | Import `MessageFlow` from [`@ai-pier/react`](../packages/react/README.md) or [`@ai-pier/vue`](../packages/vue/README.md)    |
| Embed only message blocks, work disclosures, or running bars | Use `MessageBlock`, `WorkDisclosure`, `WorkSteps`, and `RunningBar` with your own navigation/composer                       |
| Build a completely custom renderer                           | Consume `@ai-pier/core/timeline` (`selectExchanges`, `groupWorkSteps`) directly                                             |
| Embed password-protected single-session shares               | Call `createSessionShare()` on owner side and `loginShare()` on guest side ([Example](../examples/session-share/README.md)) |
| Add a new native agent runtime                               | Implement `RuntimeExtension` v1 ([Runtime Extensions](./runtime-extensions.en.md))                                          |

## Key Runtime Guarantees

- **Revision-Validated Reads**: `list()`, `findWorkspaceSessions()`, `workspaceDevices()`, and `readConversation()` / `readWorkspaceConversation()` return deterministic `ETag` / `revision` hashes. Passing `ifRevision` returns `{ changed: false, revision }` when nothing changed after re-checking live permissions and visibility.
- **Windowed History & Lazy Tool Bodies**: Call `read(id, { recentTurns: 4, toolBodies: 'on-demand' })` for instant loads on 1,000-turn sessions, page backward via `readHistory(id, { before, turns })`, and hydrate heavy tool payloads lazily via `readToolBody(id, ref)`.
- **Idempotent Delivery**: Every `send`, `create`, `workspace_session_create`, `interrupt`, and `approval` carries a caller-generated UUID `requestId`. SQLite serializes writes per session via lock files and journals outcomes (`submitted` / `completed` / `failed` / `unknown`). Re-submitting the same `requestId` replays the durable receipt instead of double-sending.
- **Scoped Single-Session Share Isolation**: Guest tokens issued by `POST /api/shares/:shareId/login` are enforced in the `/api` `onRequest` hook by a strict default-deny route whitelist (`403 share_scope_denied`). Detail and compact conversation responses sanitize `cwd` to basename only, strip `pierMcp` and `device`, force `canReview: false`, and terminate live SSE streams within 100ms on password rotation or revocation.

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
