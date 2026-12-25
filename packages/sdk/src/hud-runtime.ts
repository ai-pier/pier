/**
 * Environment seams shared by the HUD controllers: page visibility and timers.
 * Both are injectable so controllers stay deterministic in tests and usable in
 * non-DOM runtimes (workers, Node, canvas engines).
 */

/** Page visibility source; hidden pages pause every HUD timer. */
export interface HudVisibility {
  isVisible(): boolean;
  /** Subscribe to visibility flips. Returns an idempotent unsubscribe. */
  onChange(listener: (visible: boolean) => void): () => void;
}

export type HudTimerHandle = ReturnType<typeof globalThis.setTimeout>;

/** Timer and clock seam. Every HUD timer goes through this so it can be counted and faked. */
export interface HudScheduler {
  setTimeout(fn: () => void, ms: number): HudTimerHandle;
  clearTimeout(handle: HudTimerHandle): void;
  now(): number;
}

export const systemHudScheduler: HudScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  now: () => Date.now(),
};

/** Always-visible source used outside browsers. */
export const alwaysVisibleHud: HudVisibility = {
  isVisible: () => true,
  onChange: () => () => {},
};

/** `document.visibilityState` adapter; returns `alwaysVisibleHud` when no document exists. */
export function documentHudVisibility(doc?: Document): HudVisibility {
  const target = doc ?? (typeof document === 'undefined' ? undefined : document);
  if (!target) return alwaysVisibleHud;
  return {
    isVisible: () => target.visibilityState !== 'hidden',
    onChange(listener) {
      const handler = () => listener(target.visibilityState !== 'hidden');
      target.addEventListener('visibilitychange', handler);
      return () => target.removeEventListener('visibilitychange', handler);
    },
  };
}

/**
 * Single-slot timer that only runs while the page is visible. Re-arming
 * replaces the previous timer so at most one handle is ever outstanding.
 */
export class HudTimerSlot {
  private handle: HudTimerHandle | undefined;
  private readonly scheduler: HudScheduler;

  constructor(scheduler: HudScheduler) {
    this.scheduler = scheduler;
  }

  get armed(): boolean {
    return this.handle !== undefined;
  }

  arm(ms: number, fn: () => void): void {
    this.clear();
    this.handle = this.scheduler.setTimeout(() => {
      this.handle = undefined;
      fn();
    }, ms);
  }

  clear(): void {
    if (this.handle === undefined) return;
    this.scheduler.clearTimeout(this.handle);
    this.handle = undefined;
  }
}

/** Minimal listener registry with isolated failures (a throwing listener never blocks siblings). */
export class HudListeners {
  private readonly listeners = new Set<() => void>();
  private readonly onListenerError: (error: unknown) => void;

  constructor(onListenerError: (error: unknown) => void) {
    this.onListenerError = onListenerError;
  }

  get size(): number {
    return this.listeners.size;
  }

  add(listener: () => void): () => void {
    if (typeof listener !== 'function') throw new Error('Invalid HUD listener');
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        this.onListenerError(error);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export function toError(cause: unknown, fallback: string): Error {
  if (cause instanceof Error) return cause;
  return new Error(typeof cause === 'string' && cause.trim() ? cause : fallback);
}

export function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError';
}

export function reportHudListenerError(error: unknown): void {
  console.error('Pier HUD listener failed', error);
}
