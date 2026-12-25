import {
  HudListeners,
  alwaysVisibleHud,
  documentHudVisibility,
  reportHudListenerError,
  systemHudScheduler,
  type HudScheduler,
  type HudVisibility,
} from './hud-runtime.ts';

export interface HudStoreOptions {
  /** Page visibility source (defaults to `document.visibilityState` when available). */
  visibility?: HudVisibility;
  /** Timer/clock seam (defaults to global timers and `Date.now`). */
  scheduler?: HudScheduler;
}

/**
 * Framework-agnostic external store base shared by every HUD controller.
 *
 * - `getSnapshot()` returns an immutable value whose identity only changes on
 *   real updates, so it plugs straight into `useSyncExternalStore`, Vue
 *   `shallowRef`, or a render loop.
 * - `start()` / `stop()` are idempotent and restartable (React StrictMode
 *   mounts twice); `dispose()` is terminal and drops every listener.
 * - Hidden pages call `onPause()`; visible pages call `onResume()`.
 */
export abstract class HudStore<S> {
  protected readonly scheduler: HudScheduler;
  protected readonly visibility: HudVisibility;
  private readonly listeners = new HudListeners(reportHudListenerError);
  private snapshot: S;
  private running = false;
  private disposed = false;
  private stopVisibility: (() => void) | undefined;

  protected constructor(initial: S, options: HudStoreOptions) {
    this.snapshot = initial;
    this.scheduler = options.scheduler ?? systemHudScheduler;
    this.visibility =
      options.visibility ??
      (typeof document === 'undefined' ? alwaysVisibleHud : documentHudVisibility());
  }

  readonly getSnapshot = (): S => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    return this.listeners.add(listener);
  };

  get isRunning(): boolean {
    return this.running;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Number of active snapshot subscribers (diagnostics and leak tests). */
  get listenerCount(): number {
    return this.listeners.size;
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.stopVisibility = this.visibility.onChange((visible) => {
      if (!this.running) return;
      if (visible) this.onResume();
      else this.onPause();
    });
    this.onStart(this.visibility.isVisible());
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    const stopVisibility = this.stopVisibility;
    this.stopVisibility = undefined;
    stopVisibility?.();
    this.onStop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    this.onDispose();
    this.listeners.clear();
  }

  protected get pageVisible(): boolean {
    return this.visibility.isVisible();
  }

  protected setSnapshot(next: S): void {
    if (this.disposed || Object.is(next, this.snapshot)) return;
    this.snapshot = next;
    this.listeners.emit();
  }

  protected abstract onStart(visible: boolean): void;
  protected abstract onStop(): void;
  protected abstract onPause(): void;
  protected abstract onResume(): void;
  protected onDispose(): void {}
}
