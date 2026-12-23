import { computeNextScheduledDigest } from './cron-schedule.ts';
import type { BriefingDigestTrigger } from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface BriefingSchedulerCallbacks {
  onTriggerDigest(ownerId: string, trigger: BriefingDigestTrigger): Promise<void>;
  onError?(ownerId: string, error: unknown): void;
}

/**
 * Zero-idle-polling rhythm orchestrator:
 * - Debounce timers are armed ONLY when new soft buffer entries arrive.
 * - Cron/morning/evening schedule timers arm a single next-fire setTimeout per owner.
 */
export class BriefingScheduler {
  private readonly store: BriefingStoreLike;
  private readonly callbacks: BriefingSchedulerCallbacks;
  private readonly now: () => number;
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scheduleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    store: BriefingStoreLike,
    callbacks: BriefingSchedulerCallbacks,
    now: () => number = Date.now,
  ) {
    this.store = store;
    this.callbacks = callbacks;
    this.now = now;
  }

  async start(): Promise<void> {
    if (this.closed) return;
    const owners = await this.store.listConfiguredOwners();
    for (const ownerId of owners) {
      await this.rescheduleOwner(ownerId);
    }
  }

  stop(): void {
    this.closed = true;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const timer of this.scheduleTimers.values()) clearTimeout(timer);
    this.scheduleTimers.clear();
  }

  async notifyBufferAppended(ownerId: string): Promise<void> {
    if (this.closed) return;
    const config = await this.store.getConfig(ownerId);
    if (config.deterministicOnly || config.debounceSeconds <= 0) return;

    const existing = this.debounceTimers.get(ownerId);
    if (existing) clearTimeout(existing);

    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(100, config.debounceSeconds * 1000));
    const timer = setTimeout(() => {
      this.debounceTimers.delete(ownerId);
      if (this.closed) return;
      void this.callbacks.onTriggerDigest(ownerId, 'debounce').catch((err) => {
        this.callbacks.onError?.(ownerId, err);
      });
    }, delayMs);
    timer.unref?.();
    this.debounceTimers.set(ownerId, timer);
  }

  cancelDebounce(ownerId: string): void {
    const existing = this.debounceTimers.get(ownerId);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(ownerId);
    }
  }

  async rescheduleOwner(ownerId: string): Promise<string | undefined> {
    const existing = this.scheduleTimers.get(ownerId);
    if (existing) {
      clearTimeout(existing);
      this.scheduleTimers.delete(ownerId);
    }
    if (this.closed) return undefined;

    const config = await this.store.getConfig(ownerId);
    const next = computeNextScheduledDigest(
      {
        morningEnabled: config.morningEnabled,
        morningTime: config.morningTime,
        eveningEnabled: config.eveningEnabled,
        eveningTime: config.eveningTime,
        customCron: config.customCron,
        timezone: config.timezone,
      },
      this.now(),
    );

    const digestState = await this.store.getDigestState(ownerId);
    const nextScheduledAt = next?.nextRunAt;
    if (digestState.nextScheduledAt !== nextScheduledAt) {
      await this.store.saveDigestState({
        ...digestState,
        nextScheduledAt,
        updatedAt: new Date(this.now()).toISOString(),
      });
    }

    if (!next) return undefined;

    const rawDelay = Math.max(50, next.nextRunMs - this.now());
    const clampedDelay = Math.min(MAX_TIMEOUT_MS, rawDelay);
    const timer = setTimeout(() => {
      this.scheduleTimers.delete(ownerId);
      if (this.closed) return;
      if (rawDelay > MAX_TIMEOUT_MS) {
        void this.rescheduleOwner(ownerId).catch((err) => this.callbacks.onError?.(ownerId, err));
        return;
      }
      void (async () => {
        try {
          await this.callbacks.onTriggerDigest(ownerId, next.trigger);
        } catch (err) {
          this.callbacks.onError?.(ownerId, err);
        } finally {
          if (!this.closed) {
            await this.rescheduleOwner(ownerId).catch((err) =>
              this.callbacks.onError?.(ownerId, err),
            );
          }
        }
      })();
    }, clampedDelay);
    timer.unref?.();
    this.scheduleTimers.set(ownerId, timer);
    return nextScheduledAt;
  }

  hasPendingDebounce(ownerId: string): boolean {
    return this.debounceTimers.has(ownerId);
  }
}
