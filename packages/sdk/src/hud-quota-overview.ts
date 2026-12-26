import type {
  QuotaOverviewEmptyReason,
  QuotaOverviewItem,
  QuotaOverviewResponse,
} from '@ai-pier/core';
import type { HudQuotaClient } from './hud-client.ts';
import {
  isHiddenUnsupportedQuotaView,
  summarizeQuotaOverview,
  type HudLocale,
  type HudQuotaSummary,
} from './hud-quota-model.ts';
import { HudTimerSlot, isAbortError, toError } from './hud-runtime.ts';
import { HudStore, type HudStoreOptions } from './hud-store.ts';

export type HudLoadPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface QuotaOverviewSnapshot extends HudQuotaSummary {
  phase: HudLoadPhase;
  error?: Error;
  /** Raw overview items (empty when no quota source or plugin is installed). */
  items: readonly QuotaOverviewItem[];
  /** True when quota overview capability is active with at least one supported channel. */
  quotaAvailable: boolean;
  /** True when a quota overview provider or local quota capability is active. */
  quotaHasProvider: boolean;
  /** Number of supported quota channels observed in the response. */
  supportedChannelCount: number;
  /** Structured explanation when `accounts` is empty (`no_provider` | `no_supported_channel` | `empty`). */
  emptyReason?: QuotaOverviewEmptyReason;
  /** True while the page is hidden and every timer is parked. */
  paused: boolean;
  /** Clock used for the countdown values in this snapshot. */
  now: number;
}

export interface QuotaOverviewControllerOptions extends HudStoreOptions {
  client: HudQuotaClient;
  /** Restrict the overview to one device. */
  deviceId?: string;
  /** Background refresh cadence while visible (default 60s, `0` disables polling). */
  pollIntervalMs?: number;
  /** Countdown tick while a reset is within one hour (default 1s). */
  tickMs?: number;
  /** Countdown tick while every reset is more than one hour away (default 30s). */
  slowTickMs?: number;
  locale?: HudLocale;
  onError?: (error: Error) => void;
}

const DEFAULT_POLL_MS = 60_000;
const DEFAULT_TICK_MS = 1_000;
const DEFAULT_SLOW_TICK_MS = 30_000;
const FAST_TICK_WINDOW_MS = 60 * 60 * 1000;

/**
 * Headless quota overview state: fetches `GET /api/quota/overview`, normalizes
 * per-account remaining shares and cooldowns, and ticks reset countdowns only
 * while the page is visible and a reset is actually pending.
 */
export class QuotaOverviewController extends HudStore<QuotaOverviewSnapshot> {
  private readonly client: HudQuotaClient;
  private readonly deviceId: string | undefined;
  private readonly pollIntervalMs: number;
  private readonly tickMs: number;
  private readonly slowTickMs: number;
  private readonly onError: ((error: Error) => void) | undefined;
  private locale: HudLocale;
  private readonly pollTimer: HudTimerSlot;
  private readonly tickTimer: HudTimerSlot;
  private abort: AbortController | undefined;
  private inflight: Promise<void> | undefined;
  private lastFetchedAt = 0;
  private quotaAvailable = false;
  private quotaHasProvider = false;
  private supportedChannelCount = 0;
  private emptyReason: QuotaOverviewEmptyReason | undefined = 'no_provider';

  constructor(options: QuotaOverviewControllerOptions) {
    const scheduler = options.scheduler;
    super(
      {
        phase: 'idle',
        items: [],
        accounts: [],
        exhaustedCount: 0,
        unsupportedCount: 0,
        quotaAvailable: false,
        quotaHasProvider: false,
        supportedChannelCount: 0,
        emptyReason: 'no_provider',
        paused: false,
        now: (scheduler ?? { now: () => Date.now() }).now(),
      },
      options,
    );
    if (!options.client || typeof options.client.readQuotaOverview !== 'function') {
      throw new Error('QuotaOverviewController requires a client with readQuotaOverview()');
    }
    this.client = options.client;
    this.deviceId = options.deviceId;
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.tickMs = Math.max(250, options.tickMs ?? DEFAULT_TICK_MS);
    this.slowTickMs = Math.max(this.tickMs, options.slowTickMs ?? DEFAULT_SLOW_TICK_MS);
    this.onError = options.onError;
    this.locale = options.locale ?? 'zh';
    this.pollTimer = new HudTimerSlot(this.scheduler);
    this.tickTimer = new HudTimerSlot(this.scheduler);
  }

  /** True while any HUD timer is armed (diagnostics and zero-idle tests). */
  get hasPendingTimers(): boolean {
    return this.pollTimer.armed || this.tickTimer.armed;
  }

  setLocale(locale: HudLocale): void {
    if (locale === this.locale) return;
    this.locale = locale;
    this.recompute();
  }

  /** Fetch the overview now. Concurrent calls share one request. */
  refresh(): Promise<void> {
    if (this.isDisposed) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const abort = new AbortController();
    this.abort = abort;
    const current = this.getSnapshot();
    if (current.phase === 'idle' || current.phase === 'error') {
      this.setSnapshot({ ...current, phase: 'loading' });
    }
    const run = (async () => {
      try {
        const response = await this.client.readQuotaOverview({
          ...(this.deviceId && { deviceId: this.deviceId }),
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        const items = Array.isArray(response?.items) ? response.items : [];
        this.applyCapabilityMeta(response, items);
        this.lastFetchedAt = this.scheduler.now();
        this.publish(items, 'ready', undefined);
      } catch (cause) {
        if (abort.signal.aborted || isAbortError(cause)) return;
        const error = toError(cause, 'Failed to load quota overview');
        this.publish(this.getSnapshot().items, 'error', error);
        this.onError?.(error);
      } finally {
        if (this.abort === abort) {
          this.abort = undefined;
          this.inflight = undefined;
          if (this.isRunning && this.pageVisible) this.schedulePoll();
        }
      }
    })();
    this.inflight = run;
    return run;
  }

  protected onStart(visible: boolean): void {
    this.patchPaused(!visible);
    if (visible) void this.refresh();
  }

  protected onStop(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.inflight = undefined;
    this.pollTimer.clear();
    this.tickTimer.clear();
  }

  protected onPause(): void {
    this.pollTimer.clear();
    this.tickTimer.clear();
    this.patchPaused(true);
  }

  protected onResume(): void {
    this.patchPaused(false);
    const stale =
      this.pollIntervalMs > 0 && this.scheduler.now() - this.lastFetchedAt >= this.pollIntervalMs;
    if (stale || this.getSnapshot().phase !== 'ready') void this.refresh();
    else {
      this.recompute();
      this.schedulePoll();
    }
  }

  private patchPaused(paused: boolean): void {
    const current = this.getSnapshot();
    if (current.paused !== paused) this.setSnapshot({ ...current, paused });
  }

  private applyCapabilityMeta(
    response: QuotaOverviewResponse | undefined,
    items: readonly QuotaOverviewItem[],
  ): void {
    const hasItems = items.some((item) => item.views.length > 0);
    const derivedSupportedCount = items.reduce(
      (sum, item) => sum + item.views.filter((view) => !isHiddenUnsupportedQuotaView(view)).length,
      0,
    );
    this.quotaHasProvider =
      typeof response?.hasProvider === 'boolean' ? response.hasProvider : hasItems;
    this.supportedChannelCount =
      typeof response?.supportedChannelCount === 'number' &&
      Number.isFinite(response.supportedChannelCount) &&
      response.supportedChannelCount >= 0
        ? Math.trunc(response.supportedChannelCount)
        : derivedSupportedCount;
    this.quotaAvailable =
      typeof response?.available === 'boolean'
        ? response.available
        : this.quotaHasProvider && this.supportedChannelCount > 0;
    if (
      response?.emptyReason === 'no_provider' ||
      response?.emptyReason === 'no_supported_channel' ||
      response?.emptyReason === 'empty'
    ) {
      this.emptyReason = response.emptyReason;
    } else if (!this.quotaHasProvider) {
      this.emptyReason = 'no_provider';
    } else if (this.supportedChannelCount === 0) {
      this.emptyReason = 'no_supported_channel';
    } else if (!hasItems) {
      this.emptyReason = 'empty';
    } else {
      this.emptyReason = undefined;
    }
  }

  private publish(
    items: readonly QuotaOverviewItem[],
    phase: HudLoadPhase,
    error: Error | undefined,
  ): void {
    const now = this.scheduler.now();
    const summary = summarizeQuotaOverview(items, now, this.locale);
    const derivedEmptyReason: QuotaOverviewEmptyReason | undefined =
      summary.accounts.length > 0
        ? undefined
        : (this.emptyReason ??
          (!this.quotaHasProvider
            ? 'no_provider'
            : this.supportedChannelCount === 0
              ? 'no_supported_channel'
              : 'empty'));
    this.setSnapshot({
      ...summary,
      phase,
      ...(error && { error }),
      items,
      quotaAvailable: this.quotaAvailable,
      quotaHasProvider: this.quotaHasProvider,
      supportedChannelCount: this.supportedChannelCount,
      ...(derivedEmptyReason !== undefined && { emptyReason: derivedEmptyReason }),
      paused: !this.pageVisible,
      now,
    });
    this.scheduleTick();
  }

  private recompute(): void {
    const current = this.getSnapshot();
    this.publish(current.items, current.phase, current.error);
  }

  private schedulePoll(): void {
    if (!this.isRunning || !this.pageVisible || this.pollIntervalMs <= 0) return;
    this.pollTimer.arm(this.pollIntervalMs, () => void this.refresh());
  }

  private scheduleTick(): void {
    this.tickTimer.clear();
    if (!this.isRunning || !this.pageVisible) return;
    const next = this.getSnapshot().nextResetInMs;
    if (next === undefined) return;
    const delay = next <= FAST_TICK_WINDOW_MS ? this.tickMs : this.slowTickMs;
    this.tickTimer.arm(Math.min(delay, Math.max(next, this.tickMs)), () => {
      const before = this.getSnapshot();
      this.recompute();
      // A window just reset: pull the authoritative post-reset state once.
      if (before.nextResetInMs !== undefined && before.nextResetInMs <= delay) {
        void this.refresh();
      }
    });
  }
}

export function createQuotaOverviewController(
  options: QuotaOverviewControllerOptions,
): QuotaOverviewController {
  return new QuotaOverviewController(options);
}
