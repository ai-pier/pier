import { useSyncExternalStore } from 'react';
import { appBase } from '../environment.ts';
import {
  computeRecoveryDelayMs,
  parsePasswordStatusFallbackResponse,
  parseReadyzResponse,
  type ReadyzProbeOutcome,
} from './backoff.ts';

export type RecoveryPhase =
  | 'idle'
  | 'probing'
  | 'maintenance'
  | 'offline'
  | 'recovered'
  | 'prolonged_outage';

export type RecoveryReason = 'none' | 'maintenance' | 'network' | 'restarting' | 'upgrading';

export interface RecoverySnapshot {
  readonly phase: RecoveryPhase;
  readonly reason: RecoveryReason;
  readonly attempt: number;
  readonly nextRetryAtMs: number | null;
  readonly outageStartedAtMs: number | null;
  readonly prolongedOutage: boolean;
  readonly inFlight: boolean;
  readonly lastInstanceId: string | null;
  readonly lastServerVersion: string | null;
  readonly lastWebBuildId: string | null;
}

export type RecoveryTimerHandle = ReturnType<typeof globalThis.setTimeout>;

export interface RecoveryControllerDeps {
  readonly fetchImpl?: typeof fetch;
  readonly basePath?: () => string;
  readonly origin?: () => string;
  readonly isDocumentHidden?: () => boolean;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly setTimeoutFn?: (fn: () => void, ms: number) => RecoveryTimerHandle;
  readonly clearTimeoutFn?: (id: RecoveryTimerHandle) => void;
  readonly prolongedOutageMs?: number;
  readonly prolongedOutageAttempts?: number;
}

export type ReadyDomainCheckOutcome<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false; readonly transientOutage?: boolean; readonly retryAfterMs?: number };

export interface WaitForRecoveryOptions<T> {
  readonly reason: Exclude<RecoveryReason, 'none'>;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  /** Initial delay before first readiness probe (defaults to unified 500ms step). */
  readonly initialDelayMs?: number;
  /**
   * Optional idempotent read-only domain verifier invoked strictly AFTER `/readyz` confirms
   * the daemon is ready (e.g. checking `/api/plugin-management` or `/api/system/auto-update`).
   */
  readonly verifyDomain?: (
    ready: Extract<ReadyzProbeOutcome, { readonly ready: true }>,
    context: { readonly observedOutage: boolean; readonly attempt: number },
  ) => Promise<ReadyDomainCheckOutcome<T>>;
}

export type WaitForRecoveryResult<T> =
  | {
      readonly status: 'recovered';
      readonly value: T;
      readonly ready: Extract<ReadyzProbeOutcome, { readonly ready: true }>;
      readonly observedOutage: boolean;
    }
  | { readonly status: 'timeout'; readonly observedOutage: boolean }
  | { readonly status: 'aborted'; readonly observedOutage: boolean }
  | { readonly status: 'unauthorized'; readonly httpStatus: 401 | 403 };

const DEFAULT_PROLONGED_OUTAGE_MS = 45_000;
const DEFAULT_PROLONGED_OUTAGE_ATTEMPTS = 8;

const INITIAL_SNAPSHOT: RecoverySnapshot = Object.freeze({
  phase: 'idle',
  reason: 'none',
  attempt: 0,
  nextRetryAtMs: null,
  outageStartedAtMs: null,
  prolongedOutage: false,
  inFlight: false,
  lastInstanceId: null,
  lastServerVersion: null,
  lastWebBuildId: null,
});

function defaultOrigin(): string {
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return location.origin;
  }
  return 'http://127.0.0.1';
}

function defaultBasePath(): string {
  try {
    if (typeof document !== 'undefined') return appBase();
  } catch {
    return '/';
  }
  return '/';
}

function defaultIsHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/**
 * Single-page unified recovery controller shared across top banners, restart apply flows,
 * and auto-update recovery hooks.
 *
 * Guarantees:
 * - Strictly ONE in-flight read-only same-origin `no-store` `/readyz` probe at any time.
 * - Capped exponential backoff (`0.5 -> 1 -> 2 -> 4 -> 8s` ±20% jitter) honoring `Retry-After`.
 * - Slows while hidden, wakes once on `online` and `visibilitychange` -> visible.
 * - Never treats HTML 200 or 401/403 as ready; never replays any mutating write request.
 */
export class RecoveryController {
  private readonly fetchImpl: typeof fetch;
  private readonly resolveBasePath: () => string;
  private readonly resolveOrigin: () => string;
  private readonly isHidden: () => boolean;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => RecoveryTimerHandle;
  private readonly clearTimeoutFn: (id: RecoveryTimerHandle) => void;
  private readonly prolongedOutageMs: number;
  private readonly prolongedOutageAttempts: number;

  private snapshot: RecoverySnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private readonly wakeListeners = new Set<() => void>();
  private inFlightProbe: Promise<ReadyzProbeOutcome> | null = null;
  private activeWaiters = 0;
  private browserListenersAttached = false;
  private onBrowserOnline: (() => void) | undefined;
  private onVisibilityChange: (() => void) | undefined;

  constructor(deps: RecoveryControllerDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
    this.resolveBasePath = deps.basePath ?? defaultBasePath;
    this.resolveOrigin = deps.origin ?? defaultOrigin;
    this.isHidden = deps.isDocumentHidden ?? defaultIsHidden;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeoutFn = deps.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
    this.prolongedOutageMs = deps.prolongedOutageMs ?? DEFAULT_PROLONGED_OUTAGE_MS;
    this.prolongedOutageAttempts =
      deps.prolongedOutageAttempts ?? DEFAULT_PROLONGED_OUTAGE_ATTEMPTS;
  }

  getSnapshot = (): RecoverySnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private update(patch: Partial<RecoverySnapshot>): void {
    const next: RecoverySnapshot = Object.freeze({ ...this.snapshot, ...patch });
    if (
      next.phase === this.snapshot.phase &&
      next.reason === this.snapshot.reason &&
      next.attempt === this.snapshot.attempt &&
      next.nextRetryAtMs === this.snapshot.nextRetryAtMs &&
      next.outageStartedAtMs === this.snapshot.outageStartedAtMs &&
      next.prolongedOutage === this.snapshot.prolongedOutage &&
      next.inFlight === this.snapshot.inFlight &&
      next.lastInstanceId === this.snapshot.lastInstanceId &&
      next.lastServerVersion === this.snapshot.lastServerVersion &&
      next.lastWebBuildId === this.snapshot.lastWebBuildId
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private resolveProbeUrls(): { readyzUrl: string; fallbackUrl: string } {
    const rawBase = this.resolveBasePath() || '/';
    const base = rawBase.endsWith('/') ? rawBase : rawBase + '/';
    const origin = this.resolveOrigin();
    return {
      readyzUrl: new URL(base + 'readyz', origin).href,
      fallbackUrl: new URL(base + 'api/access/password/status', origin).href,
    };
  }

  /** Execute or coalesce onto the single in-flight read-only same-origin `/readyz` probe. */
  probeReadyNow(): Promise<ReadyzProbeOutcome> {
    if (this.inFlightProbe) return this.inFlightProbe;
    this.update({ inFlight: true });
    const run = this.executeSingleProbe().finally(() => {
      if (this.inFlightProbe === run) {
        this.inFlightProbe = null;
      }
      this.update({ inFlight: false });
    });
    this.inFlightProbe = run;
    return run;
  }

  private async executeSingleProbe(): Promise<ReadyzProbeOutcome> {
    const { readyzUrl, fallbackUrl } = this.resolveProbeUrls();
    try {
      const response = await this.fetchImpl(readyzUrl, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { Accept: 'application/json' },
      });
      if (response.status === 404) {
        const fallback = await this.fetchImpl(fallbackUrl, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          redirect: 'error',
          headers: { Accept: 'application/json' },
        });
        const fbOutcome = await parsePasswordStatusFallbackResponse(fallback);
        if (fbOutcome.ready) {
          this.update({
            lastInstanceId: fbOutcome.instanceId ?? this.snapshot.lastInstanceId,
            lastWebBuildId: fbOutcome.webBuildId ?? this.snapshot.lastWebBuildId,
          });
        }
        return fbOutcome;
      }
      const outcome = await parseReadyzResponse(response);
      if (outcome.ready) {
        this.update({
          lastInstanceId: outcome.instanceId ?? this.snapshot.lastInstanceId,
          lastServerVersion: outcome.serverVersion ?? this.snapshot.lastServerVersion,
          lastWebBuildId: outcome.webBuildId ?? this.snapshot.lastWebBuildId,
        });
      }
      return outcome;
    } catch {
      return { ready: false, status: 0, maintenance: false, retryAfterMs: 0 };
    }
  }

  /** Trigger an immediate wake for any sleeping backoff wait (e.g. manual Retry button). */
  wakeNow(): void {
    for (const wake of [...this.wakeListeners]) {
      wake();
    }
  }

  reset(): void {
    this.update({
      phase: 'idle',
      reason: 'none',
      attempt: 0,
      nextRetryAtMs: null,
      outageStartedAtMs: null,
      prolongedOutage: false,
    });
  }

  private attachBrowserWakeListeners(): void {
    if (this.browserListenersAttached || typeof window === 'undefined') return;
    this.browserListenersAttached = true;
    this.onBrowserOnline = () => {
      if (!this.inFlightProbe) this.wakeNow();
    };
    this.onVisibilityChange = () => {
      if (!this.isHidden() && !this.inFlightProbe) this.wakeNow();
    };
    window.addEventListener('online', this.onBrowserOnline);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  private detachBrowserWakeListeners(): void {
    if (!this.browserListenersAttached) return;
    this.browserListenersAttached = false;
    if (typeof window !== 'undefined' && this.onBrowserOnline) {
      window.removeEventListener('online', this.onBrowserOnline);
    }
    if (typeof document !== 'undefined' && this.onVisibilityChange) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.onBrowserOnline = undefined;
    this.onVisibilityChange = undefined;
  }

  private sleepUntil(
    delayMs: number,
    signal?: AbortSignal,
  ): Promise<'elapsed' | 'woken' | 'aborted'> {
    if (signal?.aborted) return Promise.resolve('aborted');
    if (delayMs <= 0) return Promise.resolve('elapsed');
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: 'elapsed' | 'woken' | 'aborted') => {
        if (settled) return;
        settled = true;
        this.clearTimeoutFn(timer);
        this.wakeListeners.delete(onWake);
        signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onWake = () => finish('woken');
      const onAbort = () => finish('aborted');
      this.wakeListeners.add(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = this.setTimeoutFn(() => finish('elapsed'), delayMs);
    });
  }

  async waitForReady<T = void>(
    options: WaitForRecoveryOptions<T>,
  ): Promise<WaitForRecoveryResult<T>> {
    const startedAt = this.now();
    let attempt = 0;
    let observedOutage = false;
    let nextDelayMs =
      options.initialDelayMs !== undefined
        ? Math.max(0, Math.round(options.initialDelayMs))
        : computeRecoveryDelayMs({
            attempt: 0,
            hidden: this.isHidden(),
            random: this.random,
          });

    this.activeWaiters += 1;
    this.attachBrowserWakeListeners();
    this.update({
      phase: options.reason === 'network' ? 'offline' : 'maintenance',
      reason: options.reason,
      attempt: 0,
      outageStartedAtMs: this.snapshot.outageStartedAtMs ?? startedAt,
      prolongedOutage: false,
      nextRetryAtMs: startedAt + nextDelayMs,
    });

    try {
      while (!options.signal?.aborted) {
        const elapsed = this.now() - startedAt;
        if (elapsed > options.deadlineMs) {
          this.update({
            phase: 'prolonged_outage',
            prolongedOutage: true,
            nextRetryAtMs: null,
          });
          return { status: 'timeout', observedOutage };
        }

        const remaining = options.deadlineMs - elapsed;
        const sleepResult = await this.sleepUntil(Math.min(nextDelayMs, remaining), options.signal);
        if (sleepResult === 'aborted' || options.signal?.aborted) {
          return { status: 'aborted', observedOutage };
        }

        this.update({ phase: 'probing', nextRetryAtMs: null });
        const readyOutcome = await this.probeReadyNow();
        if (options.signal?.aborted) {
          return { status: 'aborted', observedOutage };
        }

        if (!readyOutcome.ready) {
          if (readyOutcome.authStatus) {
            this.reset();
            return { status: 'unauthorized', httpStatus: readyOutcome.authStatus };
          }
          observedOutage = true;
          attempt += 1;
          const outageElapsed = this.now() - startedAt;
          const prolonged =
            attempt >= this.prolongedOutageAttempts || outageElapsed >= this.prolongedOutageMs;
          nextDelayMs = computeRecoveryDelayMs({
            attempt,
            retryAfterMs: readyOutcome.retryAfterMs,
            hidden: this.isHidden(),
            random: this.random,
          });
          this.update({
            phase: prolonged
              ? 'prolonged_outage'
              : readyOutcome.maintenance || options.reason !== 'network'
                ? 'maintenance'
                : 'offline',
            reason: readyOutcome.maintenance ? 'maintenance' : options.reason,
            attempt,
            prolongedOutage: prolonged,
            nextRetryAtMs: this.now() + nextDelayMs,
          });
          continue;
        }

        if (!options.verifyDomain) {
          this.update({
            phase: 'recovered',
            attempt,
            nextRetryAtMs: null,
            outageStartedAtMs: null,
            prolongedOutage: false,
          });
          return {
            status: 'recovered',
            value: undefined as T,
            ready: readyOutcome,
            observedOutage,
          };
        }

        const domainResult = await options.verifyDomain(readyOutcome, {
          observedOutage,
          attempt,
        });
        if (options.signal?.aborted) {
          return { status: 'aborted', observedOutage };
        }
        if (domainResult.done) {
          this.update({
            phase: 'recovered',
            attempt,
            nextRetryAtMs: null,
            outageStartedAtMs: null,
            prolongedOutage: false,
          });
          return {
            status: 'recovered',
            value: domainResult.value,
            ready: readyOutcome,
            observedOutage,
          };
        }

        if (domainResult.transientOutage) {
          observedOutage = true;
        }
        attempt += 1;
        const outageElapsed = this.now() - startedAt;
        const prolonged =
          attempt >= this.prolongedOutageAttempts || outageElapsed >= this.prolongedOutageMs;
        nextDelayMs = computeRecoveryDelayMs({
          attempt,
          retryAfterMs: domainResult.retryAfterMs,
          hidden: this.isHidden(),
          random: this.random,
        });
        this.update({
          phase: prolonged ? 'prolonged_outage' : 'maintenance',
          attempt,
          prolongedOutage: prolonged,
          nextRetryAtMs: this.now() + nextDelayMs,
        });
      }

      return { status: 'aborted', observedOutage };
    } finally {
      this.activeWaiters = Math.max(0, this.activeWaiters - 1);
      if (this.activeWaiters === 0) {
        this.detachBrowserWakeListeners();
      }
    }
  }
}

let sharedController: RecoveryController | undefined;

export function getSharedRecoveryController(): RecoveryController {
  if (!sharedController) {
    sharedController = new RecoveryController();
  }
  return sharedController;
}

export function resetSharedRecoveryControllerForTests(next?: RecoveryController): void {
  sharedController = next;
}

export function useRecoveryControllerSnapshot(
  controller: RecoveryController = getSharedRecoveryController(),
): RecoverySnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, () => INITIAL_SNAPSHOT);
}
