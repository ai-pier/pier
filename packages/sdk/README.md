# @ai-pier/sdk

**English** · [简体中文](./README.zh-CN.md) · [Home](../../README.md) · [API Reference](../../docs/api.en.md) · [Architecture](../../docs/architecture.md)

Typed TypeScript/JavaScript client for **AI Pier** — discover, read, stream, orchestrate, and share native agent sessions across paired devices from Node.js CLIs, custom web platforms, or agent orchestrators.

## Installation

```sh
npm install @ai-pier/sdk
```

Inside this monorepo, workspace packages depend on `"@ai-pier/sdk": "workspace:*"`. The `/local` entrypoint requires Node.js `>= 24.12`.

## Quick Start — Read a Session

```ts
import { openLocalPier } from '@ai-pier/sdk/local';

const pier = openLocalPier();
const { sessions } = await pier.find(process.argv[2] ?? '', { limit: 1 });
const session = sessions[0];

if (session) {
  console.log(session.title, session.id);
  const result = await pier.readConversation(session.id, { turns: 2 });
  if (result.changed) console.log(JSON.stringify(result.conversation, null, 2));
}
```

For browser hosts or remote services with an explicit bearer token, construct `new PierClient({ baseUrl, token })`.

## Multi-Device Discovery & Orchestration

| Task                                                  | Method                                                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| List local or hub catalog (`ETag 304`)                | `list()` / `find(query, options)`                                                                                 |
| Batch lookup lightweight session status               | `sessionStatuses(sessionIds)`                                                                                     |
| List paired devices, online state & `creationAgents`  | `workspaceDevices({ ifRevision })`                                                                                |
| One-command short pair code & offline pruning         | `createDevicePairCode()` / `pairDeviceWithCode()` / `pruneOfflineDevices()`                                       |
| Search across all paired devices                      | `findWorkspaceSessions(query, { deviceId, agent, collaboration, limit, cursor, ifRevision })`                     |
| Read compact turns from any device                    | `readWorkspaceConversation(sessionId, { turns, ifRevision })`                                                     |
| Event-driven wait for session completion (no polling) | `waitSession(sessionId, { until, timeoutMs })`                                                                    |
| Spawn a collaborative session on a chosen device      | `createWorkspaceSession({ deviceId, agent, cwd, text, requestId, title, pierMcp, settings, mentions })`           |
| Send follow-up with `@session` mentions & images      | `send(id, text, requestId, { images, settings, mentions })`                                                       |
| Manage proxy gateways & fork-switch provider          | `providers()` / `probeProviderDraft()` / `upsertProvider()` / `providerModels()` / `fork(id, requestId, options)` |
| Cross-device dismissed failure state                  | `attentionDismissals()` / `dismissAttention(items)` / `restoreAttention(sessionIds)`                              |
| Passwordless single-session capability grants         | `issueSessionGrant(sessionId, opts)` / `listSessionGrants()` / `revokeSessionGrant()`                             |
| Invoke any of the 16 MCP tools over HTTP              | `callAgentTool(tool, args)`                                                                                       |
| Stream durable SSE events                             | `subscribe(onEvent, { session, after, onReady, onCatalog, onError })`                                             |
| Multiplex one SSE connection across widgets           | `createSharedEventStream(client, options)` (`SharedEventStream`, ref-counted + backoff + session/type filters)    |

## Create and rename sessions

Set an optional display title of up to 160 characters. Omit it or leave it blank to use the runtime title. Choose one creation method and use a fresh UUID for each new operation.

```ts
await pier.create(agent, cwd, text, requestId, { title });
```

```ts
await pier.createWorkspaceSession({ deviceId, agent, cwd, text, requestId, title });
```

For an existing ID, use `pier.renameSession(sessionId, title)`. Pass `null` as the second argument to restore the runtime title, just like **⋯ → Rename session → Reset to default**. Use `pier create --title <title>` with the usual creation arguments, `pier rename <session> <title>` to rename, or `pier rename <session> --reset` to restore. MCP `workspace_session_create` takes `title` at the top level.

To switch runtimes, call `pier.fork(sessionId, requestId, { agent, text })` with a different target agent. Include essential context in `text` because the handoff carries only an excerpt of the latest assistant reply.

## First-Class `@session` Mentions

Attach `mentions` when calling `send()`, `create()`, `createWorkspaceSession()`, or `fork()`. With `mode: 'auto'` (default), same-device and MCP-enabled receivers get a lean pure reference, while cross-device non-MCP receivers automatically receive a concise conclusion digest:

```ts
await pier.send(targetId, 'Cross-check with @Investigation', crypto.randomUUID(), {
  mentions: [{ sessionId: peerId, mode: 'auto' }], // 'auto' | 'reference' | 'summary'
});
```

## Single-Session Password Sharing

Issue strictly isolated, password-protected shares for any single session (server-enforced default-deny whitelist):

```ts
import { PierClient } from '@ai-pier/sdk';

// 1. Owner creates a share ('read-only' | 'reply', ttlHours: number | null)
const share = await pier.createSessionShare(sessionId, {
  password: 'shared-password',
  mode: 'read-only',
  ttlHours: 24,
});

// 2. Guest or third-party app exchanges the password for a single-session token
const anon = new PierClient({ baseUrl });
const grant = await anon.loginShare(share.id, 'shared-password');
const guest = new PierClient({ baseUrl, token: grant.token });
const detail = await guest.read(grant.sessionId);

// 3. Owner rotates password (invalidating old guest tokens) or revokes anytime
await pier.updateSessionSharePassword(sessionId, share.id, 'new-password');
await pier.revokeSessionShare(sessionId, share.id);
```

## Official Vite Plugin (`@ai-pier/sdk/vite`)

One-line Vite configuration for QuickJS HTML sandbox assets (with strict CSP headers in dev/preview and automatic build emission), subpath reverse-proxy prefix adaptation, HTTP/SSE/WS dev proxy, and virtual style/runtime modules (`virtual:ai-pier/runtime`, `virtual:ai-pier/styles.css`):

```ts
import { defineConfig } from 'vite';
import { pierHtmlRuntime } from '@ai-pier/sdk/vite';

export default defineConfig({
  base: '/console/',
  plugins: [
    pierHtmlRuntime({
      outDir: 'pier-html',
      proxy: { target: 'http://127.0.0.1:4477', prefix: '/pier-hub' },
      styles: 'react', // or 'vue'
    }),
  ],
});
```

## Framework-Agnostic Lifecycle (`@ai-pier/sdk/lifecycle`)

Pair `createPierLifecycle(source, queryClient, { scope })` with TanStack Query in React, Vue, or Node.js for coalesced SSE updates, windowed history pagination (`createPierHistoryView`), lazy tool-body hydration, and live delta merging. See [Architecture & Lifecycle](../../docs/architecture.md) and [Runnable Examples](../../examples/README.md).
