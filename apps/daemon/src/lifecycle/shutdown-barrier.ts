import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type ShutdownResource = 'http' | 'plugin' | 'broker' | 'storage' | 'service';
export type ShutdownLeaseKind = 'request' | 'internal' | 'task' | 'stream';

export interface ShutdownLease {
  readonly id: number;
  readonly kind: ShutdownLeaseKind;
  readonly label: string;
  readonly resource: ShutdownResource;
  readonly parentId?: number;
  readonly startedAtMs: number;
  readonly signal: AbortSignal;
  release(): void;
}

export interface PendingLeaseSnapshot {
  readonly id: number;
  readonly kind: ShutdownLeaseKind;
  readonly label: string;
  readonly resource: ShutdownResource;
  readonly parentId?: number;
  readonly ageMs: number;
}

export interface DrainReport {
  readonly drained: boolean;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly remaining: number;
  readonly pending: readonly PendingLeaseSnapshot[];
  readonly heldResources: ReadonlySet<ShutdownResource>;
}

export interface ShutdownBarrierOptions {
  /** Default finite-work drain budget before cooperative cancel (default 3500ms). */
  drainTimeoutMs?: number;
  /** Grace window after cooperative cancel abort to observe settled leases (default 500ms). */
  cancelGraceMs?: number;
  /** Default Retry-After hint in seconds returned on 503 maintenance rejections (default 2). */
  retryAfterSec?: number;
  /** Optional explicit instance generation identifier (defaults to a fresh UUID). */
  instanceId?: string;
}

export interface AdmitLeaseInput {
  readonly kind: ShutdownLeaseKind;
  readonly label: string;
  readonly resource?: ShutdownResource;
  /**
   * When true (default), nested calls running inside an already-admitted active
   * parent lease's `AsyncLocalStorage` context continue to be admitted after
   * `stopIntake()` so in-flight operations can complete their internal sub-calls.
   */
  readonly allowInheritedWhenClosed?: boolean;
}

export interface DrainOptions {
  readonly timeoutMs?: number;
  readonly cancelGraceMs?: number;
}

interface InternalLeaseRecord {
  readonly lease: ShutdownLease;
  readonly isStream: boolean;
  released: boolean;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 3_500;
const DEFAULT_CANCEL_GRACE_MS = 500;
const DEFAULT_RETRY_AFTER_SEC = 2;

function sanitizeLabel(raw: string): string {
  const base = raw.split('?', 1)[0]?.trim() || 'unknown';
  return base.slice(0, 128);
}

/**
 * Single-process atomic admission and work-lease barrier for graceful daemon shutdown.
 *
 * - `stopIntake()` synchronously closes external admission before the first `await`.
 * - Already-admitted requests hold an unforgeable `AsyncLocalStorage` lease so derived
 *   internal `app.inject()` / plugin / broker calls finish cleanly while all new external
 *   entries are rejected with 503 before touching storage or plugins.
 * - Long-lived streams (`kind: 'stream'`, e.g. SSE / WebSocket) are tracked separately
 *   so they never block finite-request draining.
 * - `drain()` is idempotent, waits for all finite leases to settle within budget, emits
 *   cooperative cancellation on timeout, and reports any still-held resources so teardown
 *   never manually closes an actively held database handle.
 */
export class ShutdownBarrier {
  readonly instanceId: string;
  private readonly als = new AsyncLocalStorage<ShutdownLease>();
  private readonly activeLeases = new Map<number, InternalLeaseRecord>();
  private readonly activeStreams = new Map<number, InternalLeaseRecord>();
  private readonly drainWaiters = new Set<() => void>();
  private readonly cancelController = new AbortController();
  private readonly defaultDrainTimeoutMs: number;
  private readonly defaultCancelGraceMs: number;
  private readonly retryAfterSec: number;

  private admitting = true;
  private stopReason: string | undefined;
  private drainStartedAtMs: number | undefined;
  private nextLeaseId = 0;
  private drainPromise: Promise<DrainReport> | undefined;

  constructor(options: ShutdownBarrierOptions = {}) {
    this.instanceId = options.instanceId?.trim() || randomUUID();
    this.defaultDrainTimeoutMs = Math.max(
      10,
      Math.trunc(options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS),
    );
    this.defaultCancelGraceMs = Math.max(
      0,
      Math.trunc(options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS),
    );
    this.retryAfterSec = Math.max(
      1,
      Math.min(60, Math.trunc(options.retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC)),
    );
  }

  isAdmitting(): boolean {
    return this.admitting;
  }

  getStopReason(): string | undefined {
    return this.stopReason;
  }

  getRetryAfterSeconds(): number {
    return this.retryAfterSec;
  }

  getDrainTimeoutMs(): number {
    return this.defaultDrainTimeoutMs;
  }

  /** Wait up to `timeoutMs` for all active finite leases to release without triggering cancel. */
  waitForIdle(timeoutMs: number): Promise<boolean> {
    return this.waitUntilEmpty(Math.max(0, Math.trunc(timeoutMs)));
  }

  /** Returns the active in-process lease bound to the current async execution context. */
  currentLease(): ShutdownLease | undefined {
    const candidate = this.als.getStore();
    if (!candidate) return undefined;
    const record = this.activeLeases.get(candidate.id) ?? this.activeStreams.get(candidate.id);
    if (!record || record.released) return undefined;
    return record.lease;
  }

  activeCount(options: { includeStreams?: boolean } = {}): number {
    return this.activeLeases.size + (options.includeStreams ? this.activeStreams.size : 0);
  }

  activeStreamCount(): number {
    return this.activeStreams.size;
  }

  snapshotPending(nowMs = Date.now()): readonly PendingLeaseSnapshot[] {
    const snapshots: PendingLeaseSnapshot[] = [];
    for (const { lease } of this.activeLeases.values()) {
      snapshots.push({
        id: lease.id,
        kind: lease.kind,
        label: lease.label,
        resource: lease.resource,
        ...(lease.parentId !== undefined && { parentId: lease.parentId }),
        ageMs: Math.max(0, nowMs - lease.startedAtMs),
      });
    }
    return snapshots;
  }

  /**
   * Synchronously stop admitting new external work. Already-admitted work and its
   * unforgeable `AsyncLocalStorage` child leases remain allowed until drained.
   */
  stopIntake(reason = 'shutdown'): void {
    if (!this.admitting) return;
    this.admitting = false;
    this.stopReason = reason;
    this.drainStartedAtMs = Date.now();
  }

  /**
   * Atomically verify admission and register a lease. Returns `undefined` when
   * external intake is closed and no active parent lease exists in `AsyncLocalStorage`.
   */
  tryAdmit(input: AdmitLeaseInput): ShutdownLease | undefined {
    const parent = this.currentLease();
    const allowInherited = input.allowInheritedWhenClosed !== false;
    const isStream = input.kind === 'stream';

    if (!this.admitting) {
      if (isStream || !allowInherited || !parent) {
        return undefined;
      }
    }

    const id = ++this.nextLeaseId;
    const startedAtMs = Date.now();
    const resource = input.resource ?? (isStream ? 'http' : 'service');
    const label = sanitizeLabel(input.label);
    const bucket = isStream ? this.activeStreams : this.activeLeases;

    let released = false;
    const lease: ShutdownLease = {
      id,
      kind: input.kind,
      label,
      resource,
      ...(parent && { parentId: parent.id }),
      startedAtMs,
      signal: this.cancelController.signal,
      release: () => {
        if (released) return;
        released = true;
        const entry = bucket.get(id);
        if (entry) {
          entry.released = true;
          bucket.delete(id);
        }
        if (!isStream && this.activeLeases.size === 0) {
          this.notifyDrained();
        }
      },
    };

    bucket.set(id, { lease, isStream, released: false });
    return lease;
  }

  runWithLease<T>(lease: ShutdownLease, fn: () => T): T {
    return this.als.run(lease, fn);
  }

  /**
   * Track an async unit of work (e.g. plugin task, internal dispatch, observer commit)
   * until its returned Promise settles. Returns `undefined` when rejected by closed intake.
   */
  async trackAsync<T>(
    input: {
      label: string;
      kind?: 'internal' | 'task';
      resource?: ShutdownResource;
      allowInheritedWhenClosed?: boolean;
    },
    fn: (lease: ShutdownLease) => Promise<T>,
  ): Promise<{ admitted: true; value: T } | { admitted: false }> {
    const lease = this.tryAdmit({
      kind: input.kind ?? 'task',
      label: input.label,
      resource: input.resource,
      allowInheritedWhenClosed: input.allowInheritedWhenClosed,
    });
    if (!lease) return { admitted: false };
    try {
      const value = await this.als.run(lease, () => fn(lease));
      return { admitted: true, value };
    } finally {
      lease.release();
    }
  }

  /** Wait until all finite leases settle, or until budget expires and cooperative cancel finishes. */
  drain(options: DrainOptions = {}): Promise<DrainReport> {
    this.stopIntake('drain');
    if (this.drainPromise) return this.drainPromise;

    const timeoutMs = Math.max(0, Math.trunc(options.timeoutMs ?? this.defaultDrainTimeoutMs));
    const cancelGraceMs = Math.max(
      0,
      Math.trunc(options.cancelGraceMs ?? this.defaultCancelGraceMs),
    );

    this.drainPromise = this.executeDrain(timeoutMs, cancelGraceMs);
    return this.drainPromise;
  }

  private async executeDrain(timeoutMs: number, cancelGraceMs: number): Promise<DrainReport> {
    const startedAt = this.drainStartedAtMs ?? Date.now();
    if (this.activeLeases.size === 0) {
      return {
        drained: true,
        timedOut: false,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        remaining: 0,
        pending: [],
        heldResources: new Set<ShutdownResource>(),
      };
    }

    const drainedBeforeTimeout = await this.waitUntilEmpty(timeoutMs);
    if (!drainedBeforeTimeout && this.activeLeases.size > 0) {
      if (!this.cancelController.signal.aborted) {
        this.cancelController.abort(new Error('shutdown_drain_timeout'));
      }
      if (cancelGraceMs > 0) {
        await this.waitUntilEmpty(cancelGraceMs);
      }
    }

    const nowMs = Date.now();
    const pending = this.snapshotPending(nowMs);
    const heldResources = new Set<ShutdownResource>();
    for (const item of pending) {
      heldResources.add(item.resource);
    }

    return {
      drained: pending.length === 0,
      timedOut: pending.length > 0,
      elapsedMs: Math.max(0, nowMs - startedAt),
      remaining: pending.length,
      pending,
      heldResources,
    };
  }

  private waitUntilEmpty(ms: number): Promise<boolean> {
    if (this.activeLeases.size === 0) return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (empty: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.drainWaiters.delete(onEmpty);
        resolve(empty);
      };
      const onEmpty = () => finish(true);
      this.drainWaiters.add(onEmpty);
      const timer = setTimeout(() => finish(this.activeLeases.size === 0), ms);
      timer.unref?.();
    });
  }

  private notifyDrained(): void {
    for (const waiter of [...this.drainWaiters]) {
      waiter();
    }
  }
}
