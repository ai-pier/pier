import { computeNextScheduledDigest } from './cron-schedule.ts';
import type { BriefingDigestTrigger } from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface BriefingSchedulerCallbacks {
  onTriggerDigest(
    ownerId: string,
    coordinatorId: string,
    trigger: BriefingDigestTrigger,
  ): Promise<void>;
  onError?(ownerId: string, coordinatorId: string, error: unknown): void;
}

/**
 * Zero-idle-polling per-coordinator rhythm orchestrator:
 * - Strictly 0 timers when no coordinator instance is enabled.
 * - Debounce timers are armed ONLY when new soft buffer entries arrive for an enabled, non-0-model coordinator.
 * - Schedule timers arm a single next-fire setTimeout per enabled coordinator with active morning/evening/cron schedule.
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
    const coordinators = await this.store.listAllCoordinators();
    for (const coord of coordinators) {
      if (!coord.enabled) continue;
      await this.rescheduleCoordinator(coord.ownerId, coord.id);
    }
  }

  stop(): void {
    this.closed = true;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const timer of this.scheduleTimers.values()) clearTimeout(timer);
    this.scheduleTimers.clear();
  }

  async notifyBufferAppended(ownerId: string, coordinatorId: string): Promise<void> {
    if (this.closed) return;
    const coord = await this.store.getCoordinator(ownerId, coordinatorId);
    if (!coord || !coord.enabled || coord.deterministicOnly || coord.debounceSeconds <= 0) return;

    const existing = this.debounceTimers.get(coordinatorId);
    if (existing) clearTimeout(existing);

    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(100, coord.debounceSeconds * 1000));
    const timer = setTimeout(() => {
      this.debounceTimers.delete(coordinatorId);
      if (this.closed) return;
      void this.callbacks.onTriggerDigest(ownerId, coordinatorId, 'debounce').catch((err) => {
        this.callbacks.onError?.(ownerId, coordinatorId, err);
      });
    }, delayMs);
    timer.unref?.();
    this.debounceTimers.set(coordinatorId, timer);
  }

  cancelDebounce(coordinatorId: string): void {
    const existing = this.debounceTimers.get(coordinatorId);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(coordinatorId);
    }
  }

  removeCoordinator(coordinatorId: string): void {
    this.cancelDebounce(coordinatorId);
    const existing = this.scheduleTimers.get(coordinatorId);
    if (existing) {
      clearTimeout(existing);
      this.scheduleTimers.delete(coordinatorId);
    }
  }

  async rescheduleCoordinator(ownerId: string, coordinatorId: string): Promise<string | undefined> {
    const existing = this.scheduleTimers.get(coordinatorId);
    if (existing) {
      clearTimeout(existing);
      this.scheduleTimers.delete(coordinatorId);
    }
    if (this.closed) return undefined;

    const coord = await this.store.getCoordinator(ownerId, coordinatorId);
    if (!coord || !coord.enabled) {
      this.cancelDebounce(coordinatorId);
      if (coord) {
        const digestState = await this.store.getDigestState(ownerId, coordinatorId);
        if (digestState.nextScheduledAt !== undefined) {
          await this.store.saveDigestState(coordinatorId, {
            ...digestState,
            nextScheduledAt: undefined,
            updatedAt: new Date(this.now()).toISOString(),
          });
        }
      }
      return undefined;
    }

    const next = computeNextScheduledDigest(
      {
        morningEnabled: coord.morningEnabled,
        morningTime: coord.morningTime,
        eveningEnabled: coord.eveningEnabled,
        eveningTime: coord.eveningTime,
        customCron: coord.customCron,
        timezone: coord.timezone,
      },
      this.now(),
    );

    const digestState = await this.store.getDigestState(ownerId, coordinatorId);
    const nextScheduledAt = next?.nextRunAt;
    if (digestState.nextScheduledAt !== nextScheduledAt) {
      await this.store.saveDigestState(coordinatorId, {
        ...digestState,
        nextScheduledAt,
        updatedAt: new Date(this.now()).toISOString(),
      });
    }

    if (!next) return undefined;

    const rawDelay = Math.max(50, next.nextRunMs - this.now());
    const clampedDelay = Math.min(MAX_TIMEOUT_MS, rawDelay);
    const timer = setTimeout(() => {
      this.scheduleTimers.delete(coordinatorId);
      if (this.closed) return;
      if (rawDelay > MAX_TIMEOUT_MS) {
        void this.rescheduleCoordinator(ownerId, coordinatorId).catch((err) =>
          this.callbacks.onError?.(ownerId, coordinatorId, err),
        );
        return;
      }
      void (async () => {
        try {
          await this.callbacks.onTriggerDigest(ownerId, coordinatorId, next.trigger);
        } catch (err) {
          this.callbacks.onError?.(ownerId, coordinatorId, err);
        } finally {
          if (!this.closed) {
            await this.rescheduleCoordinator(ownerId, coordinatorId).catch((err) =>
              this.callbacks.onError?.(ownerId, coordinatorId, err),
            );
          }
        }
      })();
    }, clampedDelay);
    timer.unref?.();
    this.scheduleTimers.set(coordinatorId, timer);
    return nextScheduledAt;
  }

  hasPendingDebounce(coordinatorId: string): boolean {
    return this.debounceTimers.has(coordinatorId);
  }

  hasPendingSchedule(coordinatorId: string): boolean {
    return this.scheduleTimers.has(coordinatorId);
  }

  activeTimerCount(): number {
    return this.debounceTimers.size + this.scheduleTimers.size;
  }
}
