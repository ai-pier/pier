# @ai-pier/react

**English** · [简体中文](./README.zh-CN.md) · [Home](../../README.md) · [Architecture](../../docs/architecture.md)

Embeddable **React 19** conversation components for AI Pier. Bring your own layout, navigation, and orchestration — `<MessageFlow />` renders native turns, collapsible work steps, lazy tool payloads, streaming Markdown/math/code diffs, zoomable turn images, interactive Cards, and QuickJS-sandboxed HTML visualizations.

## Quick Start

```tsx
import { MessageFlow, PlanDock, RunningBar } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
import type { Detail } from '@ai-pier/core';
import type { PierImageLoader, MessageRenderers } from '@ai-pier/react';

const renderers: MessageRenderers = {
  answer: ({ preset }) => <div className="team-answer">{preset}</div>,
};

export function TeamThread({ detail, media }: { detail: Detail; media?: PierImageLoader }) {
  const active = detail.session.activity.state === 'running';
  return (
    <>
      <MessageFlow
        className="team-thread"
        sessionId={detail.session.id}
        agent={detail.session.agent}
        messages={detail.messages}
        turns={detail.turns}
        active={active}
        client={media}
        renderers={renderers}
      />
      <PlanDock
        sessionId={detail.session.id}
        messages={detail.messages}
        turns={detail.turns}
        latestPlan={detail.latestPlan}
        active={active}
      />
      <RunningBar activity={detail.session.activity} turns={detail.turns} />
    </>
  );
}
```

Pass the latest detail’s `latestPlan` through pagination. Pending and in-progress steps stay visible between turns. The dock closes when the list is settled and the turn ends. While running, `RunningBar` displays `activity.focus.text` and measures elapsed time from `activity.focus.since` when provided.

## High-Level Drop-In Embedding (`PierSessionPicker` & `PierSessionEmbed`)

Embed a complete device/session picker or a live SSE-subscribed session panel (with reply composer, approvals, interrupt, and automatic token-expiry refresh) in a few lines:

```tsx
import { PierSessionPicker, PierSessionEmbed } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

<PierSessionPicker
  hubOrigin="https://hub.example.com"
  token={userToken}
  selectedSessionId={selectedId}
  onSelect={(session) => setSelectedId(session.id)}
/>;

<PierSessionEmbed
  hubOrigin="https://hub.example.com"
  token={grantToken}
  sessionId={selectedId}
  mode="auto"
  onTokenExpired={async () => fetchFreshGrantToken(selectedId)}
/>;
```

### Keep the host header in sync

Pass `onDetailChange={updateHeader}` to `PierSessionEmbed`. The handler receives `Detail | null` from `@ai-pier/core` whenever loaded details change. Clear the previous title and status on `null` during a session reset. Use `onSessionChange` separately to track navigation after a built-in fork or runtime switch.

Set `presentation="auto"` on `PierToolsMenu` for a three-column bottom sheet at viewport widths up to 760 px and a popover above that. Use `"sheet"` to always open the sheet or `"popover"` (default) to always open the popover. Supply `session` and enable `showHeaderActions` to include the `session.header.actions` plugin slot.

## Customization & Primitives

- **Standalone Workspace Primitives (Wave 3)**: Import `PierAttentionList`, `PierDevicesPanel`, `PierNewSessionDialog`, `PierShareDialog`, and `PierForkDialog` (supporting Normal Fork & locked Read-only Fork) directly from `@ai-pier/react` — all share `client` / `hubOrigin` / `token` / `theme` (`'light' | 'dark'`) / `locale` (`'zh' | 'en'`) and `--pier-*` CSS tokens with `PierSessionEmbed`. See [Architecture & Embedding](../../docs/architecture.md#wave-3-embedded-ui-primitives-react-19--vue-3-parity).
- **Workspace editor and images** — Pass `composerEditor={ctx.composerEditor}` to `PierSessionEmbed` to use the host editor when available. A separate React root can set `UserBubbleMarkdown.Provider` to the editor's `markdown` preference. Set `enableImages` to accept image selection, paste and drop in supported sessions.
- **In-Flight Delivery Controls (`enableDeliveryControls`)**: Opt in on `<PierSessionEmbed enableDeliveryControls />` to toggle `steer` / `queue` delivery during running turns and display a collapsible preview bar for `queuedMessages`.
- **Native Question Cards (`enableQuestions` & `<PierQuestionCard />`)**: Opt in on `<PierSessionEmbed enableQuestions />` (or mount `<PierQuestionCard />` standalone) to answer single-select, multi-select, and free-text `pendingQuestions` via `client.answerQuestion(...)`.
- **Typed Renderers (`renderers`)**: Override or wrap `user`, `answer`, `work`, `reasoning`, `tool`, `plan`, `questions`, `notice`, `visualization`, or `attachment`. Return `undefined` to keep the preset or `null` to hide a block. `plan` applies to Markdown document plans inside work traces; structured step checklists render exclusively in `<PlanDock />` while the turn is running (pass `onOpenFile` to keep `file://` links inside plan notes clickable).
- **Clickable `@session` Mentions (`onOpenMention`)**: `<MessageFlow />` automatically strips raw `<pier-mentions>` envelopes and renders referenced `@Title` tokens as clean clickable chips; handle `onOpenMention={(mention) => ...}` to open a preview drawer or jump to the referenced session.
- **Clickable `file://` Artifact Chips (`onOpenFile`)**: Pass `onOpenFile={(ref) => ...}` on `<MessageFlow />`, `<PlanDock />`, or `<PierSessionEmbed />` to receive parsed `FileLinkRef` (`path`, `name`, `startLine`, `endLine`, `rawHref`) and open `<PierArtifactPreview />` directly.
- **Lazy Tool Bodies (`toolBodyLoader`)**: Pair with `read(id, { toolBodies: 'on-demand' })` to fetch large tool inputs/outputs only when expanded.
- **Authorized Media (`PierImageLoader`)**: Pass a `PierClient` directly or implement `image(sessionId, key, { size, signal })` backed by your own media/auth service.
- **Interactive Cards (`CardHost`)**: Wrap `<MessageFlow />` in `<CardHost onReply={...} onOpen={...} canOpen={...} />` so interactive cards delegate replies and navigation back to your host.
- **HTML Sandbox Runtime & Dev Proxy**: In Vite apps, add `pierHtmlRuntime()` from `@ai-pier/sdk/vite` (also re-exported from `@ai-pier/react/vite` as `pierHtmlRuntime` / `pierHtmlRuntimePlugin`) for automatic dev/preview serving with strict CSP headers, reverse-proxy `base`/dev `proxy` adaptation, and production bundling; or call `await buildHtmlRuntime(distDir)` from `@ai-pier/react/build-html-runtime` and serve `/assets/pier-html/` with isolated Worker + iframe CSP headers (see [server.ts](../../apps/daemon/src/server.ts)).
- **Theming**: Scoped CSS variables (`--pier-font`, `--pier-mono`, `--pier-text`, `--pier-muted`, `--pier-surface`, `--pier-subtle-fill`, `--pier-code-fill`, `--pier-border`, `--pier-link`, `--pier-focus`).
- **Headless Mode**: Import `selectExchanges` and `groupWorkSteps` from `@ai-pier/core/timeline` to render a completely custom UI.
