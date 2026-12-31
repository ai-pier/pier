import { ReadinessRegistry, ShutdownBarrier, type ReadinessCheck } from './lifecycle/index.ts';

export type ShutdownPhase = 'begin' | 'beforeTransport' | 'afterTransport';
export type ShutdownHook = () => void | Promise<void>;

export interface ShutdownPhaseError {
  readonly phase: ShutdownPhase;
  readonly name: string;
  readonly error: unknown;
}

export interface ShutdownPhasesOptions {
  onError?: (failure: ShutdownPhaseError) => void;
  /** Optional shared shutdown barrier (defaults to a fresh in-process ShutdownBarrier). */
  barrier?: ShutdownBarrier;
  /** Optional shared readiness check registry (defaults to a fresh ReadinessRegistry). */
  readiness?: ReadinessRegistry;
  /** Default finite-request drain budget in milliseconds (default 3500ms). */
  drainTimeoutMs?: number;
  /** Grace window after cooperative drain cancellation in milliseconds (default 500ms). */
  cancelGraceMs?: number;
  /** Default Retry-After hint in seconds for 503 maintenance responses (default 2s). */
  retryAfterSec?: number;
  /** Optional explicit instance generation ID. */
  instanceId?: string;
}

interface RegisteredHook {
  readonly id: number;
  readonly name: string;
  readonly fn: ShutdownHook;
  readonly order: number;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Three-phase daemon shutdown orchestrator (`begin` -> `beforeTransport` -> `afterTransport`).
 * `begin` executes synchronously before the first await, closes external intake via
 * `barrier.stopIntake()`, and marks `draining = true`.
 * Per-hook errors are isolated so every remaining step runs; `run()` is idempotent
 * and rethrows the first encountered error after all phases complete.
 */
export class ShutdownPhases {
  readonly barrier: ShutdownBarrier;
  readonly readiness: ReadinessRegistry;
  private readonly hooks: Record<ShutdownPhase, RegisteredHook[]> = {
    begin: [],
    beforeTransport: [],
    afterTransport: [],
  };
  private readonly onError?: (failure: ShutdownPhaseError) => void;
  private readonly recordedErrors: ShutdownPhaseError[] = [];
  private nextId = 0;
  private isDraining = false;
  private beginDone = false;
  private beforeTransportPromise?: Promise<void>;
  private afterTransportPromise?: Promise<void>;
  private runPromise?: Promise<void>;
  private hasFirstError = false;
  private firstErrorValue: unknown;

  constructor(options: ShutdownPhasesOptions = {}) {
    this.onError = options.onError;
    this.barrier =
      options.barrier ??
      new ShutdownBarrier({
        drainTimeoutMs: options.drainTimeoutMs,
        cancelGraceMs: options.cancelGraceMs,
        retryAfterSec: options.retryAfterSec,
        instanceId: options.instanceId,
      });
    this.readiness = options.readiness ?? new ReadinessRegistry();
  }

  get instanceId(): string {
    return this.barrier.instanceId;
  }

  get draining(): boolean {
    return this.isDraining || !this.barrier.isAdmitting();
  }

  registerReadinessCheck(check: ReadinessCheck): () => void {
    return this.readiness.register(check);
  }

  errors(): readonly ShutdownPhaseError[] {
    return [...this.recordedErrors];
  }

  register(phase: ShutdownPhase, name: string, fn: ShutdownHook, order = 0): () => void {
    const entry: RegisteredHook = {
      id: ++this.nextId,
      name,
      fn,
      order: Number.isFinite(order) ? order : 0,
    };
    const list = this.hooks[phase];
    list.push(entry);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  private recordError(phase: ShutdownPhase, name: string, error: unknown): void {
    const failure: ShutdownPhaseError = { phase, name, error };
    this.recordedErrors.push(failure);
    if (!this.hasFirstError) {
      this.hasFirstError = true;
      this.firstErrorValue = error;
    }
    try {
      this.onError?.(failure);
    } catch {
      /* Never let an error reporter abort remaining shutdown steps. */
    }
  }

  private sorted(phase: ShutdownPhase): RegisteredHook[] {
    return [...this.hooks[phase]].sort((a, b) => a.order - b.order || a.id - b.id);
  }

  runBegin(): void {
    if (this.beginDone) return;
    this.isDraining = true;
    this.beginDone = true;
    this.barrier.stopIntake('shutdown');
    for (const hook of this.sorted('begin')) {
      try {
        const result = hook.fn();
        if (isPromiseLike(result)) {
          void Promise.resolve(result).catch((error: unknown) => {
            this.recordError('begin', hook.name, error);
          });
        }
      } catch (error) {
        this.recordError('begin', hook.name, error);
      }
    }
  }

  runBeforeTransport(): Promise<void> {
    this.runBegin();
    return (this.beforeTransportPromise ??= this.runAsyncPhase('beforeTransport'));
  }

  runAfterTransport(): Promise<void> {
    this.runBegin();
    return (this.afterTransportPromise ??= this.runAsyncPhase('afterTransport'));
  }

  private async runAsyncPhase(phase: 'beforeTransport' | 'afterTransport'): Promise<void> {
    for (const hook of this.sorted(phase)) {
      try {
        await hook.fn();
      } catch (error) {
        this.recordError(phase, hook.name, error);
      }
    }
  }

  run(closeTransport?: () => void | Promise<void>): Promise<void> {
    if (this.runPromise) return this.runPromise;
    this.runBegin();
    this.runPromise = (async () => {
      await Promise.resolve();
      await this.runBeforeTransport();
      if (closeTransport) {
        try {
          await closeTransport();
        } catch (error) {
          this.recordError('beforeTransport', 'transport', error);
        }
      }
      await this.runAfterTransport();
      if (this.hasFirstError) throw this.firstErrorValue;
    })();
    return this.runPromise;
  }
}

export function createShutdownPhases(options?: ShutdownPhasesOptions): ShutdownPhases {
  return new ShutdownPhases(options);
}
