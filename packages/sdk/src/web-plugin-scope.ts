type Stop = () => void;
type MountHandle<C> = { update?(ctx: C): void; dispose?(): void };
type Mount<C> = (node: HTMLElement, ctx: C) => MountHandle<C> | Stop | void;

/** All resources created through a plugin's facade share one lifetime. */
export function createPluginScope(onFailure: (phase: string) => void) {
  const cleanups = new Set<Stop>();
  const controller = new AbortController();
  let active = true;

  function stop() {
    if (!active) return;
    active = false;
    controller.abort();
    for (const release of [...cleanups].reverse()) release();
  }

  function fail(phase: string) {
    if (!active) return;
    stop();
    onFailure(phase);
  }

  function guard<T>(phase: string, run: () => T): T | undefined {
    if (!active) return;
    try {
      const result = run();
      if (result instanceof Promise) void result.catch(() => fail(phase));
      return result;
    } catch {
      fail(phase);
    }
  }

  function own(cleanup: Stop): Stop {
    const release = () => {
      if (!cleanups.delete(release)) return;
      try {
        cleanup();
      } catch {
        if (active) fail('dispose');
        else onFailure('dispose');
      }
    };
    cleanups.add(release);
    if (!active) release();
    return release;
  }

  function mount<C>(fn: Mount<C>) {
    return (node: HTMLElement, ctx: C) => {
      const handle = guard('mount', () => fn(node, ctx));
      const dispose = own(() => {
        if (typeof handle === 'function') handle();
        else if (handle?.dispose) handle.dispose();
        else node.replaceChildren();
      });
      return {
        dispose,
        update(next: C) {
          if (cleanups.has(dispose) && typeof handle !== 'function') {
            guard('update', () => handle?.update?.(next));
          }
        },
      };
    };
  }

  function assertActive() {
    if (!active) throw new Error('Plugin scope closed');
  }

  function signal(other?: AbortSignal | null) {
    return other ? AbortSignal.any([controller.signal, other]) : controller.signal;
  }

  return { assertActive, active: () => active, signal, guard, own, mount, fail, stop };
}

export type PluginScope = ReturnType<typeof createPluginScope>;
