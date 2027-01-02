# Changelog

All notable user-facing changes to open-source **AI Pier** (`@ai-pier/*`) are documented in this file.

- Format: grouped strictly into **Added**, **Changed**, and **Fixed** per release (bug fixes are never presented as new features).
- Single source of truth: this file powers the repository root, GitHub Releases, and the [AI Pier Docs Portal](https://ai-pier.github.io/pier/?lang=en#docs/changelog). Chinese version: [`CHANGELOG.zh-CN.md`](./CHANGELOG.zh-CN.md).

---

## v0.16.61 (2027-01-02)

### Fixed

- **Captain Cold-Upgrade Startup `/readyz` Starvation & Shutdown Log Spam (`@ai-pier/plugin-captain`)**: Bounded startup watch-callback reconciliation on untracked sessions to a recent 15-minute catch-up window (up to 20 most recent sessions) while keeping persisted watching routes and pending watch cursors unconditionally reconciled, cached `/api/matters/workspace` snapshots once per batch instead of N+1 reads, yielded between candidates so `/readyz` probes stay responsive during auto-upgrades, and added cooperative `isClosed()` cancellation to eliminate `Fastify has already been closed` warnings on shutdown.

---

## v0.16.60 (2027-01-02)

### Added

- **Captain Unified First-Level Watch Callbacks & Self-Raised Inbox (`@ai-pier/plugin-captain`, opt-in experimental plugin)**: Extended Captain's proxy coverage to both non-muted Matter coordinators (`matter_lead`) and standalone sessions (never bypassing into child worker sessions), delivering compact `<pier-captain-watch-events>` wakeups with live-chat anti-noise (`readCursors`), echo suppression, and Owner ACL enforcement. Added `captain_inbox_create` across MCP, REST, and CLI so Captain can raise actionable cards on demand with safe clickable HTTPS links (`LinkedText`), in-place message jump (`HostSessionMountHandle.scrollToMessage`), and silent dismiss.
- **Structured Daily Log Disposal Ledger (`@ai-pier/plugin-captain`)**: Extended `captain_digest_archive` symmetrically across SQLite and PostgreSQL (Migration v8, backward-compatible fallback to `auto`) with `actor`, `action`, `basis`, and `outcome` across all disposal write paths (user decisions, Captain dispatches, inbox governance/card creation, matter/handover ops, and automatic stream collection). Redesigned the **Today's Log** tray with a 2-tab switcher (**Disposals** by default | **All Activity (N)**), `HH:mm` timestamps, distinct actor/action badges, full 2-line preview, in-place expansion with clickable safe links, and an on-demand **View Session** action.

### Changed

- **Captain L0-Only Direct Escalation & Simplified 2-Capsule Dock**: Removed regex text-to-decision guessing from Captain's triage analyzer so passive direct cards in **Needs You** are strictly limited to deterministic L0 physical blockers (`approval`, `input`, `escalation`, `failed`), routing non-L0 completions to Captain first. Simplified the Captain composer dock to two capsules (**Needs You** + **Today's Log**).
- **Minimal Quick Config Layout**: Reordered **Quick Config** to put plugin sections (such as Collaboration Recipes) first, folded native-only runtimes into a single faint footer summary, replaced segmented channel switches with compact single-row `PierSelect` dropdowns (`390px` bottom sheets on mobile), folded `>4` switchable runtimes by default, and prevented header action buttons from wrapping.

### Fixed

- **Mobile/PWA Dropped Refresh-Cookie Session Loss**: Fixed a delayed 30-minute sign-out when a mobile browser drops the `Set-Cookie` header of a rotated refresh token by caching ephemeral grace-window refresh tokens to re-emit `Set-Cookie` on replay, and adding persistent `refresh_confirmed` tracking (SQLite + PostgreSQL Migration v28) so unconfirmed rotations recover safely across mobile sleep or daemon restarts while confirmed stale rotations remain strictly rejected (`401`).

---

## v0.16.59 (2027-01-02)

### Added

- **Native "Quick Config" Primary View & Generic Plugin Slots**: Added a built-in top-level **Quick Config** view (sidebar on desktop, bottom bar on mobile, usable with zero plugins) unifying per-runtime **New-Session Defaults** (plain channel selection with zero protocol jargon, affecting only new Pier sessions) and generic plugin slots (`quick-config.section`, `quick-config.banner`, `openPluginSettings`, and `ProviderExtensionContribution.quickConfig`).
- **Native Logical Session Groups & Stable Logical Addressing**: Added a dual-database (SQLite + PostgreSQL) **Session Group** primitive that merges multiple native runtime/model sessions into a single sidebar entry with a strict single-active-member invariant (`409 session_group_inactive_member`), a compact top-header dropdown switcher (hidden for single sessions; bottom sheet on `390px` mobile), `group:<id>` / `matter:<id>` stable logical target addressing, and per-principal REST/SSE authorization isolation.
- **Official Auto Standby Plugin (`@ai-pier/plugin-standby`, opt-in)**: Added an independent official plugin providing passive quota-exhaustion (`429`/`403`) failover, trust-domain isolation (`strictTrustDomain`), linked standby recipes with 3-state failover (`lead_only` / `worker_only` / `both`) driven by Core Session Groups, and automatic recovery with hysteresis and CAS protection.
- **Matters 2-Tier Collaboration Recipes**: Simplified Matters collaboration recipe cards and editor to **Lead + Worker** 2-tier selection (with foldable 10-role fine-tuning) and dynamic provider quick-recipe recommendations.
- **Captain Self-Handover & Lead Handover Guards (`@ai-pier/plugin-captain`, opt-in experimental plugin)**: Added lossless Captain self-handover/slimming across REST, MCP, CLI, SDK, and Web, plus quiet-window and pre-distill guards for `handover_lead`.

### Changed

- **Zero-Intrusion Context & MCP Payload Slimming**: Converted `<pier-matter-events>` callbacks to Pull-First compact envelopes (`-96.9%` characters on average; full transcripts loaded on demand via `session_read`), slimmed compact eager MCP tool schemas (`-60.7%` bytes overall, `-84.7%` for standalone sessions) with bounded `pier_sessions_<8hex>` cache pruning, and sanitized session titles derived from synthetic envelopes.

### Fixed

- **Captain Running-State SSOT & Today Digest Accuracy**: Removed the misleading `0 → 20` fallback badge in the Captain composer dock, unified running-state detection across direct turns, active child delegations, and native waits, fixed "Today Digest" to filter by local calendar day with keyset pagination for restricted principals, subscribed Captain UI to host SSE updates, and cleared stale `waiting[]` entries from exited processes in `@ai-pier/runtime-claude@0.1.34`.
- **Hot-Upgrade Plugin Asset 404 Handling & `handover_lead` Edge Cases**: Mapped missing plugin static asset `ENOENT`/`ENOTDIR` reads during hot upgrades to `404` (`Cache-Control: no-store`) instead of `500`, and fixed `handover_lead` schema validation, `createReplacement` local/desktop defaults, and duplicate initial-turn `notify` errors.

---

## v0.16.58 (2027-01-01)

### Added

- **Codex-style Conversation Navigator**: Removed the floating mobile outline FAB in favor of a compact top-bar entry; mobile defaults to the full **My Prompts** history index (with a **Recent Sessions** tab, search, and synthetic-message filtering), while desktop adds a slim `16px` timeline rail and `Cmd/Ctrl+J` shortcut backed by lightweight `GET /api/sessions/:id/prompts` and cross-page `aroundTurn` jumping.
- **Markdown Embedded Media & Rich Blocks**: Authorized 1-hop local images embedded inside session-referenced Markdown documents (`![...](...)`), and added rendering support for GitHub-style alert callouts and carousels.
- **Captain Plugin (`@ai-pier/plugin-captain`, opt-in experimental plugin, disabled by default)**: Added scope-ACL-enforced, on-demand read-only tools for Matter shared memory bodies, delegation details, and session tail conclusions (1:1 parity across MCP and `pier captain` CLI).

### Fixed

- **Daemon Memory Growth & Native Event Stream Stall**: Fixed a `runtime-broker` single out-of-order event (`StreamOrderError`) stalling continuous ACK and causing backfill queue/RSS growth, added stratified backfill backoff, and fixed cold-tail duplicate `step_index` turn-ID drift across 512 KiB boundaries in `@ai-pier/runtime-agy@0.2.30` / `@ai-pier/runtime-agy-app@0.3.27`.
- **Mobile Table Overflow**: Fixed wide Markdown tables overflowing on `390px` mobile viewports.

---

## v0.16.57 (2027-01-01)

### Added

- **System Protocol Envelope Visualization**: Unified parsing and compact collapsible cards for internal injected protocol envelopes (`<pier-matter-events>`, `<pier-route>`, `<pier-peer-message>`, etc.); queued message cards now show the originating plugin display name instead of a generic plugin badge.
- **Captain Full Governance Toolchain (`@ai-pier/plugin-captain`, opt-in experimental plugin, disabled by default)**: Added 13 MCP/REST/CLI tools covering full inbox lifecycle governance (untruncated single-card details, silent dismiss/resolve, snooze, batch ops, atomic zero-echo handoff), global situational overview, read-only session diagnostics, and triage policy controls.

### Fixed

- **Captain Reliability Hardening**: Eliminated child-matter escalation blackholes, prevented router receipts or subsequent non-decision turns from prematurely closing open decision cards, fixed top-bar session title fallback, and added a 6-scenario end-to-end reliability regression suite.
- **Mobile Button Overlap**: Fixed visual overlap between the bubble expand control and the outline button on narrow mobile screens.

---

## v0.16.56 (2027-01-01)

### Fixed

- **Matters `delivery_unknown` Silent Hang**: Enforced strict shutdown phase ordering and a system-callback shutdown barrier, stratified pre-write disconnects (`runtime_unavailable`) vs. post-write admission disconnects (`delivery_unknown`), added 4-level idempotent reconciliation with zero duplicate sends, and added single-hop parent coordinator escalation alerts (`@ai-pier/runtime-agy@0.2.29`).
- **Captain Triage & Notify Guardrails (opt-in experimental plugin)**: Replaced keyword heuristics with a structured discourse analyzer to eliminate `option_tradeoff` false positives and confirmation echo loops, enforced parent-child hierarchy deferral, stripped internal model reasoning drafts from `l0_turn_failed` cards, and added explicit observability warnings when `@ai-pier/plugin-notify` has zero outbound channels configured.

---

## v0.16.55 (2027-01-01)

### Fixed

- **Restart Diagnostics & Staged Steer Settlement**: Stopped transient daemon restarts from polluting runtime issue badges, automatically settled stale staged steer drafts after history pagination, and allowlisted `GET /api/matters/workspace` for plugin `requestAs` calls.

---

## v0.16.54 (2026-12-31)

### Added

- **Provider-Aware Matters Collaboration Presets**: Added 4 official collaboration preset cards with live role previews across Coordinator + 9 specialist roles, change diffs, in-place role tuning, 1-click undo, and custom presets.
- **Workbench Runtime & Content Enhancements**:
  - Non-blocking live retry notices when upstream runtimes hit rate limits (`Activity.transientNotice`);
  - Inline preview for local PNG file paths referenced in conversation turns;
  - Sanitized clickable verification/action links on turn failure cards;
  - Multi-view LRU keep-alive when switching between sessions and full-screen plugin views;
  - Strict `steerIfBusy` delivery option in `@ai-pier/plugin-cron`.

### Changed

- **End-to-End Architecture & Performance Hardening**: Event-driven workspace permission-default sync, continuous `catalog.patch` deltas, 60fps virtualized thread window, persistent input bindings with a single submission reducer, zero-404 image handoff, atomic shutdown drain barrier, and PWA Service Worker maintenance recovery.

### Fixed

- **PWA Session Persistence**: Unified revocable `web_sessions` with `HttpOnly` sliding refresh cookies so mobile PWAs no longer repeatedly prompt for re-authentication on foreground resume.
- **Cron & Matters Edge Cases**: Added bounded retry backoff on retryable `session_busy` for one-shot cron jobs, fenced startup recovery with renewable run leases, and prevented one-off runtime/model selections from leaking into Matter shared memory.

---

## v0.16.53 (2026-12-31)

### Changed

- **Large Workspace Responsiveness**: Added incremental catalog deltas, surgical streaming invalidation, instant session-switch prefetch, frame-coalesced viewport scrolling, incremental Markdown/Worker syntax highlighting, and incremental Matters tree updates.

### Fixed

- **Cross-Provider Fork & Multi-Hub Stability**: Unified fail-closed model validation across Fork/Continue entrypoints, enabled superseding live permission switches, and hardened PostgreSQL multi-hub concurrent permission switches, broker chunking/spool indexing, and 4 MiB detail payload caps.

---

## v0.16.52 (2026-12-30)

### Added

- **High-Density Usage Dashboard (`@ai-pier/plugin-usage`)**: Redesigned first-fold layout and compact two-column mobile quota cards unifying quota, token usage, and weekly cache-efficiency observability.
- **Captain Mode Initial Release (`@ai-pier/plugin-captain`, opt-in experimental plugin, disabled by default)**: Introduced the experimental cross-matter inbox and routing plugin with symmetric SQLite and PostgreSQL storage.

### Changed

- **Reconnect Storm & Memory Control**: Eliminated reconnect event storms, catalog CPU/RSS spikes, and redundant `MessageFlow` re-renders.

### Fixed

- **Cross-Device State Consistency**: Unified read-cursor and attention sync onto a single source of truth across devices; fixed duplicate live submission outputs and cross-tab draft sync conflicts.

---

## v0.16.48 ~ v0.16.51 (2026-12-30)

### Added

- **Unified Session Preview Drawer & 9 Specialist Dispatch Roles**: Added an inline flat session preview drawer, expanded Matters dispatch modes to all 9 specialist roles, and added recursive progress verification prior to coordinator succession.
- **Opt-In Session Inbox (`@ai-pier/plugin-briefing`)**: Shipped as an optional standalone plugin with composable routing rules and a persistent FIFO triage queue.

### Changed

- **Mobile / PWA Cold-Start Optimization**: Added content-hashed plugin assets with `ETag/304` zero-disk-read caching, parallel/deferred large plugin bundle loading, and lightweight Matters topology snapshots.

### Fixed

- **Cross-Provider & Mobile Fixes**: Preserved explicit unlisted proxy models on cross-provider forks, hardened steer settlement, fixed mobile overlay stack restoration across reloads, and added backoff on failed model catalog prefetches.
