import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type { PluginScope } from './web-plugin-scope.ts';

export type PluginRegistrationResult = (() => void) | void;

export interface LoadableWebPluginModule {
  register(host: PierWebPluginHost): PluginRegistrationResult | Promise<PluginRegistrationResult>;
}

export interface RemoteWebPluginSource {
  entryUrl: string;
  cssUrl?: string;
  entryHash?: string;
  cssHash?: string;
  entryBytes?: number;
  version?: string;
}

export interface RemoteWebPluginEntry {
  id: string;
  source: RemoteWebPluginSource;
}

export const DEFERRED_BUNDLE_BYTES_THRESHOLD = 1_500_000;
export const MAX_CONCURRENT_PLUGIN_IMPORTS = 4;

export function readActiveViewTarget(explicitView?: string): string | undefined {
  const direct = explicitView?.trim();
  if (direct) return direct;
  if (typeof location === 'undefined') return undefined;
  const searchView = new URLSearchParams(location.search).get('view')?.trim();
  if (searchView) return searchView;
  const hashView = new URLSearchParams(location.hash.slice(1)).get('view')?.trim();
  return hashView || undefined;
}

export function viewTargetsPlugin(viewKey: string | undefined, pluginId: string): boolean {
  const target = viewKey?.trim();
  if (!target) return false;
  return target === pluginId || target.startsWith(`${pluginId}:`);
}

function formatVersionQuery(hash: string | undefined, version: string | undefined): string {
  const token = hash ?? version;
  return token !== undefined ? '?v=' + encodeURIComponent(token) : '';
}

function yieldToMain(idle = false): Promise<void> {
  return new Promise((resolve) => {
    if (idle && typeof globalThis.requestIdleCallback === 'function') {
      globalThis.requestIdleCallback(() => resolve(), { timeout: 250 });
      return;
    }
    setTimeout(resolve, 0);
  });
}

type ImportOutcome =
  | { ok: true; plugin: LoadableWebPluginModule }
  | { ok: false; failedImport: boolean };

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export interface RemoteWaveLoaderContext {
  baseUrl: string;
  signal: AbortSignal;
  allowed(id: string): boolean;
  hasPlugin(id: string): boolean;
  reportDuplicate(id: string): void;
  createScope(id: string): { scope: PluginScope; host: PierWebPluginHost };
  invalidate(): void;
  onSettled(id: string): void;
  loadModule?: (entryUrl: string) => Promise<LoadableWebPluginModule>;
}

/**
 * Download up to `concurrency` remote plugin modules in parallel while streaming
 * `register()` calls in deterministic index order as soon as each index's own
 * import finishes (never blocking an earlier fast plugin behind a slower later one).
 */
export async function loadRemotePluginWave(
  entries: readonly RemoteWebPluginEntry[],
  concurrency: number,
  ctx: RemoteWaveLoaderContext,
): Promise<void> {
  if (entries.length === 0 || ctx.signal.aborted) return;

  const prepared = entries.map((entry) => {
    if (!ctx.allowed(entry.id)) {
      ctx.onSettled(entry.id);
      return { ...entry, skip: true as const };
    }
    if (ctx.hasPlugin(entry.id)) {
      ctx.reportDuplicate(entry.id);
      ctx.onSettled(entry.id);
      return { ...entry, skip: true as const };
    }
    const { scope, host } = ctx.createScope(entry.id);
    return { ...entry, skip: false as const, scope, host };
  });

  const slots = prepared.map(() => createDeferred<ImportOutcome>());
  const loadModule =
    ctx.loadModule ??
    ((url: string) => import(/* @vite-ignore */ url) as Promise<LoadableWebPluginModule>);

  let nextIndex = 0;
  async function importWorker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= prepared.length) return;
      const item = prepared[idx];
      if (item.skip || ctx.signal.aborted) {
        slots[idx].resolve({ ok: false, failedImport: false });
        continue;
      }
      const { id, source, scope } = item;
      try {
        // Only load this plugin's own canonical asset routes from the authenticated discovery.
        const root = '/api/plugins/' + encodeURIComponent(id) + '/web/';
        if (
          !id ||
          id === '.' ||
          id === '..' ||
          source.entryUrl !== root + 'entry.js' ||
          (source.cssUrl !== undefined && source.cssUrl !== root + 'style.css')
        ) {
          throw new Error('Invalid web plugin asset path');
        }
        if (source.cssUrl && typeof document !== 'undefined') {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href =
            ctx.baseUrl + source.cssUrl + formatVersionQuery(source.cssHash, source.version);
          link.dataset.pierPlugin = id;
          link.onerror = () => scope.fail('style');
          scope.own(() => {
            link.onerror = null;
            link.remove();
          });
          document.head.append(link);
        }
        const entryUrl =
          ctx.baseUrl + source.entryUrl + formatVersionQuery(source.entryHash, source.version);
        const plugin = await loadModule(entryUrl);
        slots[idx].resolve({ ok: true, plugin });
      } catch {
        slots[idx].resolve({ ok: false, failedImport: true });
      }
    }
  }

  async function registerInOrder() {
    let lastYield = typeof performance !== 'undefined' ? performance.now() : 0;
    for (let i = 0; i < prepared.length; i++) {
      const item = prepared[i];
      if (item.skip) continue;
      const result = await slots[i].promise;
      if (ctx.signal.aborted) {
        ctx.onSettled(item.id);
        return;
      }
      if (!result.ok) {
        if (result.failedImport && item.scope.active()) item.scope.fail('import');
        ctx.onSettled(item.id);
        continue;
      }
      if (!item.scope.active()) {
        ctx.onSettled(item.id);
        continue;
      }
      try {
        const dispose = await result.plugin.register(item.host);
        if (typeof dispose === 'function') item.scope.own(dispose);
      } catch {
        item.scope.fail('register');
      } finally {
        ctx.onSettled(item.id);
        if (item.scope.active()) ctx.invalidate();
      }
      if (typeof performance !== 'undefined' && performance.now() - lastYield > 16) {
        await yieldToMain(false);
        lastYield = performance.now();
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), prepared.length);
  await Promise.all([
    ...Array.from({ length: workerCount }, () => importWorker()),
    registerInOrder(),
  ]);
}

export { yieldToMain };
