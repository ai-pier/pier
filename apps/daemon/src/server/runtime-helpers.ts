import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import type { FastifyBaseLogger } from 'fastify';
import type {
  DrainReport,
  ReadinessCheck,
  ShutdownBarrier,
  ShutdownResource,
} from '../lifecycle/index.ts';
import { formatPluginRemediationHint, type PluginLoadFailure } from '../plugins.ts';
import { formatRuntimeRemediationHint, type RuntimeLoadFailure } from '../runtime-load.ts';
import { ShutdownPhases } from '../shutdown-phases.ts';

export function readDefaultServerVersion(fromUrl: string): string {
  for (const rel of ['../../../package.json', '../../../../package.json', '../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, fromUrl), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return '0.0.0-dev';
}

export function subscribeNativeDiagnostics(log: FastifyBaseLogger): Array<() => void> {
  const disposers = [
    'ai-pier.device.sync',
    'ai-pier.codex.transport',
    'ai-pier.codex.observation',
    'ai-pier.claude.native',
    'ai-pier.claude.stream',
  ].map((name) => {
    const source = channel(name);
    const listener = (event: unknown) =>
      log.warn({ source: name, event }, 'pier.native.diagnostic');
    source.subscribe(listener);
    return () => source.unsubscribe(listener);
  });
  for (const [ch, level, msg] of [
    ['ai-pier.claude.history', 'debug', 'pier.claude.history'],
    ['ai-pier.operation', 'warn', 'pier.operation.unconfirmed'],
    ['ai-pier.device.link', 'warn', 'pier.device.handshake_failed'],
  ] as const) {
    const src = channel(ch);
    const fn = (event: unknown) => log[level]({ event }, msg);
    src.subscribe(fn);
    disposers.push(() => src.unsubscribe(fn));
  }
  return disposers;
}

export function normalizeAndLogStartupFailures(
  log: FastifyBaseLogger,
  pluginFailures: readonly PluginLoadFailure[],
  runtimeFailures: readonly RuntimeLoadFailure[],
): {
  startupPluginFailures: PluginLoadFailure[];
  startupRuntimeFailures: RuntimeLoadFailure[];
} {
  const startupPluginFailures: PluginLoadFailure[] = pluginFailures.map((failure) => {
    const target = failure.id ?? failure.module;
    return {
      ...failure,
      hint: failure.hint ?? formatPluginRemediationHint(target),
      stage: failure.stage ?? 'load',
    };
  });
  for (const failure of startupPluginFailures) {
    log.warn(
      {
        pluginId: failure.id ?? null,
        module: failure.module,
        stage: failure.stage,
        error: failure.error,
        hint: failure.hint,
      },
      'pier.plugin.load_failed',
    );
  }
  const startupRuntimeFailures: RuntimeLoadFailure[] = runtimeFailures.map((failure) => ({
    ...failure,
    hint: failure.hint || formatRuntimeRemediationHint(failure.stage),
  }));
  for (const failure of startupRuntimeFailures) {
    log.warn(
      {
        runtimeId: failure.id ?? null,
        module: failure.module,
        stage: failure.stage,
        code: failure.code ?? null,
        error: failure.error,
        hint: failure.hint,
      },
      'pier.runtime.load_failed',
    );
  }
  return { startupPluginFailures, startupRuntimeFailures };
}

export function resolveServerShutdownPhases(options: {
  log: FastifyBaseLogger;
  shutdownPhases?: ShutdownPhases;
  shutdownBarrier?: ShutdownBarrier;
  drainTimeoutMs?: number;
  readinessChecks?: readonly ReadinessCheck[];
}): ShutdownPhases {
  const phases =
    options.shutdownPhases ??
    new ShutdownPhases({
      barrier: options.shutdownBarrier,
      drainTimeoutMs: options.drainTimeoutMs,
      onError({ phase, name, error }) {
        options.log.warn(
          { phase, hook: name, error: error instanceof Error ? error.message : String(error) },
          'pier.shutdown.hook_failed',
        );
      },
    });
  for (const check of options.readinessChecks ?? []) {
    phases.registerReadinessCheck(check);
  }
  return phases;
}

export const RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES: readonly ShutdownResource[] = [
  'plugin',
  'broker',
  'service',
];

export const STORAGE_DEPENDENT_SHUTDOWN_RESOURCES: readonly ShutdownResource[] = [
  'storage',
  'broker',
  'plugin',
  'service',
];

/**
 * Check whether any lease matching `resources` is still held after drain (either recorded on
 * `drainReport` or still live on `barrier`) so teardown skips closing active DB/runtime handles.
 */
export function hasHeldShutdownResource(
  barrier: ShutdownBarrier,
  resources: readonly ShutdownResource[],
  drainReport?: DrainReport,
): boolean {
  if (drainReport?.timedOut && resources.some((res) => drainReport.heldResources.has(res))) {
    return true;
  }
  if (barrier.activeCount() === 0) return false;
  const set = new Set<ShutdownResource>(resources);
  return barrier.snapshotPending().some((item) => set.has(item.resource));
}

export function bindBrokerReconnectedRefresh(
  runtimeBroker: { onReconnected?: (listener: () => void) => () => void } | undefined,
  events: { clearTransientRestartIssues?: () => Promise<number> },
  observer: { wake(): void },
  isDraining: () => boolean,
): (() => void) | undefined {
  return runtimeBroker?.onReconnected?.(() => {
    if (isDraining()) return;
    void Promise.resolve(events.clearTransientRestartIssues?.())
      .catch(() => undefined)
      .finally(() => {
        if (!isDraining()) observer.wake();
      });
  });
}
