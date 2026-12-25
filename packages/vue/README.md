# @ai-pier/vue

**English** · [简体中文](./README.zh-CN.md) · [Home](../../README.md) · [Architecture](../../docs/architecture.md)

Embeddable **Vue 3 (`>= 3.3.8`)** conversation components for AI Pier. Customize any segment with Vue scoped slots while sharing the exact same Markdown, diff, image viewer, card, and QuickJS HTML sandbox renderer as `@ai-pier/react` (bridged via Veaury).

## Quick Start

```vue
<script setup lang="ts">
import type { Detail } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { MessageFlow, PlanDock, RunningBar } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

defineProps<{ detail: Detail; client: PierClient }>();
</script>

<template>
  <MessageFlow
    :session-id="detail.session.id"
    :agent="detail.session.agent"
    :messages="detail.messages"
    :turns="detail.turns"
    :active="detail.session.activity.state === 'running'"
    :client="client"
    hide-clock
  >
    <template #answer="{ preset }">
      <section class="team-answer"><component :is="preset" /></section>
    </template>
  </MessageFlow>
  <PlanDock
    :session-id="detail.session.id"
    :messages="detail.messages"
    :turns="detail.turns"
    :latest-plan="detail.latestPlan"
    :active="detail.session.activity.state === 'running'"
  />
  <RunningBar :activity="detail.session.activity" :turns="detail.turns" />
</template>
```

Pass the latest detail’s `latestPlan` through pagination. Pending and in-progress steps stay visible between turns. The dock closes when the list is settled and the turn ends. While running, `RunningBar` displays `activity.focus.text` and measures elapsed time from `activity.focus.since` when provided.

## High-Level Drop-In Embedding (`PierSessionPicker` & `PierSessionEmbed`)

Drop a ready-made device/session picker or live SSE session viewer/composer into any Vue 3 app:

```vue
<script setup lang="ts">
import { ref } from 'vue';
import { PierSessionPicker, PierSessionEmbed } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

const selectedId = ref('');
</script>

<template>
  <PierSessionPicker
    hub-origin="https://hub.example.com"
    :token="userToken"
    :selected-session-id="selectedId"
    @select="(session) => (selectedId = session.id)"
  />
  <PierSessionEmbed
    v-if="selectedId"
    hub-origin="https://hub.example.com"
    :token="grantToken"
    :session-id="selectedId"
    mode="auto"
    :on-token-expired="() => fetchFreshGrantToken(selectedId)"
  />
</template>
```

### Keep the host header in sync

Bind `@detail-change="updateHeader"` on `PierSessionEmbed`. The explicit callback prop `:on-detail-change="updateHeader"` (`onDetailChange`) takes precedence. Use one binding. The handler receives `Detail | null` from `@ai-pier/core` whenever loaded details change. Clear the previous title and status on `null` during a session reset. Use `onSessionChange` separately to track navigation after a built-in fork or runtime switch.

Set `presentation="auto"` on `PierToolsMenu` for a three-column bottom sheet at viewport widths up to 760 px and a popover above that. Use `"sheet"` to always open the sheet or `"popover"` (default) to always open the popover. Supply `session` and enable `showHeaderActions` to include the `session.header.actions` plugin slot.

## Capabilities

- **Standalone Workspace Primitives (Wave 3)**: Symmetrically exports `PierAttentionList`, `PierDevicesPanel`, `PierNewSessionDialog`, `PierShareDialog`, and `PierForkDialog` (Normal Fork & locked Read-only Fork) with full `theme` (`'light' | 'dark'`) and `locale` (`'zh' | 'en'`) support. See [Architecture & Embedding](../../docs/architecture.md#wave-3-embedded-ui-primitives-react-19--vue-3-parity).
- **Progressive Embed Enhancements (`enableDeliveryControls` & `enableQuestions`)**: Enable in-flight `steer` / `queue` delivery switching + queued message previews and interactive native question cards on `PierSessionEmbed`, or mount `PierQuestionCard` standalone.
- **Scoped Slots**: Customize `user`, `answer`, `work`, `tool`, `reasoning`, `plan`, `questions`, `notice`, `visualization`, and `attachment` on `MessageFlow`, plus `#leading` / `#trailing` on `RunningBar`. `#plan` receives Markdown document plans inside work traces; structured step checklists render exclusively via `PlanDock` during running turns (pass `:on-open-file` to keep `file://` links inside plan notes clickable).
- **Clickable `@session` Mentions (`onOpenMention`)**: Pass `:on-open-mention` on `MessageFlow`, `PierSessionEmbed`, or `SubmissionPreview` to handle clicked `@Title` mention chips consistently with `@ai-pier/react`.
- **Clickable `file://` Artifact Chips (`onOpenFile` / `@open-file`)**: Pass `:onOpenFile` / `:on-open-file` or listen to `@open-file` on `PierSessionEmbed` (and `:onOpenFile` on `MessageFlow` / `PlanDock`) to receive `FileLinkRef` and open `<PierArtifactPreview />`.
- **Single-Block Embedding (`MessageBlock`)**: Keep your existing chat list/pagination and delegate individual messages, tool records, and custom cards to `MessageBlock`.
- **Custom Card Registry (`createPierCards`)**: Register Vue components per `(type, version)` globally via `app.use(extensions)` or per session via `:extensions`.
- **HTML Sandbox (`HtmlPreview` + Vite Plugin / `buildHtmlRuntime`)**: In Vite apps, add `pierHtmlRuntime()` from `@ai-pier/sdk/vite` (also re-exported from `@ai-pier/vue/vite` as `pierHtmlRuntime` / `pierHtmlRuntimePlugin`) to serve QuickJS runtime assets with strict CSP in dev/preview, adapt subpath reverse-proxy `base`/dev `proxy`, and emit assets on build automatically; for custom bundlers, call `await buildHtmlRuntime(distDir)` from `@ai-pier/vue/build-html-runtime`.
- **Live Reference**: Open `/vue/#session=<SESSION_ID>` from a running Pier daemon (or see [vue-preview.ts](../../apps/web/src/vue-preview.ts) and [Host.vue](./test/fixtures/Host.vue)).
