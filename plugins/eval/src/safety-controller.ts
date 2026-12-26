import type { SafetyLimits } from './model.ts';

export interface SafetyDecision {
  halted: boolean;
  reason?: string;
}

/**
 * Enforces all online execution guardrails:
 * 1. Per-model single-turn mutual exclusion across harnesses and scenarios.
 * 2. Shared sliding-window RPM rate limiting (zero burst above maxRpm).
 * 3. Immediate batch halt on first HTTP 403, 429, or confirmed quota exhaustion.
 * 4. Sliding-window HTTP 5xx circuit breaker (halts when count >= max5xxInWindow).
 */
export class EvalSafetyController {
  private readonly limits: SafetyLimits;
  private readonly now: () => number;
  private readonly activeModels = new Set<string>();
  private readonly modelWaiters = new Map<string, Array<() => void>>();
  private readonly requestTimestamps: number[] = [];
  private readonly error5xxTimestamps: number[] = [];
  private haltedReason: string | null = null;

  constructor(limits: SafetyLimits, options: { now?: () => number } = {}) {
    this.limits = limits;
    this.now = options.now ?? (() => Date.now());
  }

  get isHalted(): boolean {
    return this.haltedReason !== null;
  }

  get haltReason(): string | null {
    return this.haltedReason;
  }

  halt(reason: string): void {
    if (!this.haltedReason) {
      this.haltedReason = reason;
    }
    for (const waiters of this.modelWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.modelWaiters.clear();
  }

  async acquireModelSlot(model: string): Promise<void> {
    if (this.haltedReason) {
      throw new Error(`Safety halt active: ${this.haltedReason}`);
    }
    while (this.activeModels.has(model)) {
      if (this.haltedReason) {
        throw new Error(`Safety halt active: ${this.haltedReason}`);
      }
      await new Promise<void>((resolve) => {
        const queue = this.modelWaiters.get(model) ?? [];
        queue.push(resolve);
        this.modelWaiters.set(model, queue);
      });
    }
    if (this.haltedReason) {
      throw new Error(`Safety halt active: ${this.haltedReason}`);
    }
    this.activeModels.add(model);
  }

  releaseModelSlot(model: string): void {
    this.activeModels.delete(model);
    const queue = this.modelWaiters.get(model);
    if (queue && queue.length > 0) {
      const next = queue.shift();
      if (queue.length === 0) this.modelWaiters.delete(model);
      next?.();
    }
  }

  /**
   * Reserve one RPM token in the 60-second sliding window.
   * Returns the delay in ms that the caller would need to wait (0 if immediate).
   */
  reserveRpmSlot(): { allowed: boolean; waitMs: number } {
    const nowMs = this.now();
    const cutoff = nowMs - 60_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0]! <= cutoff) {
      this.requestTimestamps.shift();
    }
    if (this.requestTimestamps.length < this.limits.maxRpm) {
      this.requestTimestamps.push(nowMs);
      return { allowed: true, waitMs: 0 };
    }
    const oldest = this.requestTimestamps[0]!;
    return { allowed: false, waitMs: Math.max(1, oldest + 60_000 - nowMs) };
  }

  recordHttpOutcome(status: number, quotaExhausted = false): SafetyDecision {
    if (quotaExhausted && this.limits.haltOn403Or429) {
      this.halt('quota_exhausted');
      return { halted: true, reason: 'quota_exhausted' };
    }
    if ((status === 403 || status === 429) && this.limits.haltOn403Or429) {
      const reason = `http_${status}_immediate_halt`;
      this.halt(reason);
      return { halted: true, reason };
    }
    if (status >= 500 && status <= 599) {
      const nowMs = this.now();
      const cutoff = nowMs - this.limits.window5xxMs;
      while (this.error5xxTimestamps.length > 0 && this.error5xxTimestamps[0]! <= cutoff) {
        this.error5xxTimestamps.shift();
      }
      this.error5xxTimestamps.push(nowMs);
      if (this.error5xxTimestamps.length >= this.limits.max5xxInWindow) {
        const reason = 'http_5xx_circuit_breaker_window_hit';
        this.halt(reason);
        return { halted: true, reason };
      }
    }
    return { halted: this.isHalted, reason: this.haltedReason ?? undefined };
  }
}
