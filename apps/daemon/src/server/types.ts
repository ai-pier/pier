import type { LocalQuotaService } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { PierPlugin } from '@ai-pier/core/plugin';
import type { QuotaExhaustionStore } from '../quota-exhaustion.ts';
import type { PluginLoadFailure, PluginManagement } from '../plugins.ts';
import type { RuntimeManagement } from '../runtime-catalog.ts';
import type { RuntimeBrokerControl } from '../runtime-broker-control.ts';
import type { AutoUpdateApplyPlan, AutoUpdateScheduler } from '../auto-update-scheduler.ts';
import type { HubEventBus } from '../storage/event-bus.ts';
import type { EventStoreInput } from '../storage/event-types.ts';
import type { SessionSearchStorage } from '../storage/session-search-types.ts';
import type { JournalStoreInput, PierHubStorage } from '../storage/types.ts';
import type { ProviderStore } from '../provider-store.ts';
import type { DeviceHub } from '../device-hub.ts';
import type { DeviceNode } from '../device-node.ts';
import type { LocalBrowserApproval } from '../local-browser-approval.ts';
import type { HubAuthPolicy, HubEventListener } from '../hub-policy.ts';
import type { ShutdownPhases } from '../shutdown-phases.ts';
import type { ReadinessCheck, ShutdownBarrier } from '../lifecycle/index.ts';
import type { RuntimeLoadFailure } from '../runtime-load.ts';
import type { LanTlsManager } from '../lan-tls.ts';
import type { LegacyOrResolvedOriginSuggester } from '../hub-origin-suggest.ts';

export interface ServerDependencies {
  quota?: LocalQuotaService;
  quotaExhaustions?: QuotaExhaustionStore;
  service: PierService;
  journal: JournalStoreInput;
  /** Optional Hub storage container owned by this server (checked by `/readyz` and closed on shutdown). */
  storage?: PierHubStorage;
  /** Optional explicit EventStore / EventStorage override (defaults to `storage.events` or local SQLite). */
  events?: EventStoreInput;
  /** Optional explicit HubEventBus override (defaults to `storage.eventBus` or in-memory bus). */
  eventBus?: HubEventBus;
  /** Optional explicit full-text session search store override (defaults to `storage.sessionSearch` or local SQLite). */
  sessionSearch?: SessionSearchStorage;
  /** Initial delay before starting background search backfill (`null` disables auto-timer, useful in tests). */
  searchBackfillDelayMs?: number | null;
  providers?: ProviderStore;
  webRoot?: string;
  logLevel?: string;
  /** When set and stdout is not a TTY, structured logs rotate through this file instead of the inherited fd. */
  logFile?: string;
  hub?: DeviceHub;
  node?: DeviceNode;
  tls?: { key: Buffer; cert: Buffer };
  localBrowserApproval?: LocalBrowserApproval;
  policy?: HubAuthPolicy;
  /**
   * Real-time in-process listener dispatched asynchronously via a bounded FIFO worker pool
   * (default concurrency 8, buffered queue 4096; oldest unstarted queued event is evicted under overflow).
   */
  onEvent?: HubEventListener;
  /** Optional explicit public origin configured via `PIER_PUBLIC_ORIGIN`. */
  publicOrigin?: string;
  /** Optional in-process LAN HTTPS listener manager owned by the CLI host. */
  lanTls?: LanTlsManager;
  /** Optional provider returning an auto-detected remote HTTPS origin (e.g. Tailscale Serve) for hub pairing UI. */
  suggestOrigin?: LegacyOrResolvedOriginSuggester;
  plugins?: readonly PierPlugin[];
  /** Non-fatal plugin load failures captured before server startup (exposed for structured logs & diagnostics). */
  pluginFailures?: readonly PluginLoadFailure[];
  /** Non-fatal runtime extension load failures captured before server startup (exposed via /api/doctor). */
  runtimeFailures?: readonly RuntimeLoadFailure[];
  /** Optional dynamic runtime load failures provider (e.g. merged with live detached broker failures). */
  getRuntimeFailures?: () => readonly RuntimeLoadFailure[];
  /** Only a standalone CLI host owns the persistent plugin configuration. */
  pluginManagement?: PluginManagement;
  /** Optional runtime inventory/mutation manager owned by the standalone CLI host. */
  runtimeManagement?: RuntimeManagement;
  /** Optional detached runtime broker status & reload controller owned by the standalone CLI host. */
  runtimeBroker?: RuntimeBrokerControl;
  /** Explicit self-restart capability for embedders. */
  canSelfRestart?: boolean;
  triggerRestart?: () => Promise<void> | void;
  restartManagedDaemon?: (entryScript: string) => Promise<void> | void;
  /** Optional auto-update upgrade executor & test scheduler override. */
  triggerAutoUpdate?: (plan: AutoUpdateApplyPlan) => Promise<void>;
  autoUpdateScheduler?: AutoUpdateScheduler;
  /** Optional version reported by `GET /healthz` (falls back to package.json). */
  version?: string;
  /** Optional predicate returning true while the host process is draining for graceful shutdown. */
  isShuttingDown?: () => boolean;
  /**
   * Post-drain teardown hook (e.g. runtime broker detach). Executed strictly after HTTP
   * transport close and active work-lease draining so in-flight requests never lose dependencies.
   */
  onPreClose?: () => Promise<void> | void;
  /** Optional three-phase shutdown orchestrator shared with the host process. */
  shutdownPhases?: ShutdownPhases;
  /** Optional explicit in-process admission/drain barrier (defaults to `shutdownPhases.barrier`). */
  shutdownBarrier?: ShutdownBarrier;
  /** Optional readiness checks evaluated by `GET /readyz` alongside storage ping. */
  readinessChecks?: readonly ReadinessCheck[];
  /** Optional finite-work drain budget in milliseconds before cooperative cancellation. */
  drainTimeoutMs?: number;
  /** Optional post-drain cleanup callback invoked after plugin disposal and before service close. */
  onAfterDrain?: () => Promise<void> | void;
  /** Optional public base path prefix when deployed behind a subpath reverse proxy (e.g. `'/pier-hub'`). */
  publicBasePath?: string;
  /** Whether to trust `X-Forwarded-Prefix` and `X-Forwarded-Proto` from a reverse proxy (default `false`). */
  trustForwardedPrefix?: boolean;
}
