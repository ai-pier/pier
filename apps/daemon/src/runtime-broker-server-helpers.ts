import { randomBytes } from 'node:crypto';
import { chmodSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { SessionMcpProvider, SessionProviderResolver } from '@ai-pier/core';
import type { RuntimeContext } from '@ai-pier/core/runtime';
import type { Binding } from '@ai-pier/core/service';
import { loadRuntimeBindingsResilient, type RuntimeLoadFailure } from './runtime-load.ts';
import type { ResolvedRuntimeEntry } from './runtimes.ts';

export const DEFAULT_ADAPTER_CLOSE_TIMEOUT_MS = 3_000;

/** Atomically persist small broker metadata/PID files so crashes never leave truncated JSON. */
export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tempPath, content, { mode });
    if (process.platform !== 'win32') chmodSync(tempPath, mode);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      /* ignore temp cleanup failure */
    }
    throw error;
  }
}

/**
 * Load a single broker runtime entry with full fault isolation so one broken
 * module or throwing `create()` never aborts `broker.attach` for healthy runtimes.
 */
export async function loadBrokerRuntimeEntryResilient(params: {
  entry: ResolvedRuntimeEntry;
  stateDir: string;
  loadEnv: NodeJS.ProcessEnv;
  sessionMcp: (source: string) => SessionMcpProvider;
  sessionProviders: (source: string) => SessionProviderResolver;
  quotaScope: RuntimeContext['quotaScope'];
  peekQuotaScope: RuntimeContext['peekQuotaScope'];
}): Promise<
  | { ok: true; binding: Binding; mtimeMs: number; size: number }
  | { ok: false; failure: RuntimeLoadFailure }
> {
  const { entry, stateDir, loadEnv, sessionMcp, sessionProviders, quotaScope, peekQuotaScope } =
    params;
  let mtimeMs: number;
  let size: number;
  try {
    const info = statSync(entry.module);
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch (error) {
    return {
      ok: false,
      failure: {
        module: entry.module,
        id: entry.identity.id,
        label: entry.identity.label,
        stage: 'import',
        error: error instanceof Error ? error.message : String(error),
        hint: '确认模块文件存在且可读。',
      },
    };
  }
  const loaded = await loadRuntimeBindingsResilient(
    [entry],
    stateDir,
    loadEnv,
    sessionMcp,
    sessionProviders,
    quotaScope,
    peekQuotaScope,
  );
  const binding = loaded.bindings[0];
  if (!binding) {
    return {
      ok: false,
      failure: loaded.failures[0] ?? {
        module: entry.module,
        id: entry.identity.id,
        label: entry.identity.label,
        stage: 'create',
        error: '运行时扩展未能返回有效适配器。',
        hint: '检查扩展依赖并重试。',
      },
    };
  }
  return { ok: true, binding, mtimeMs, size };
}

/**
 * Close all hosted adapters with a strict upper bound so a wedged child process
 * or sidecar never traps the broker in `closing = true` holding its control lock.
 */
export async function closeHostedAdaptersBounded(
  items: Iterable<{ binding: Binding; unobserve?: () => void }>,
  timeoutMs = DEFAULT_ADAPTER_CLOSE_TIMEOUT_MS,
): Promise<{ hadFailure: boolean; timedOut: boolean }> {
  const closing = Promise.allSettled(
    [...items].map(async ({ binding, unobserve }) => {
      unobserve?.();
      await binding.adapter.close?.();
    }),
  );
  if (timeoutMs <= 0) {
    const settled = await closing;
    return {
      hadFailure: settled.some((item) => item.status === 'rejected'),
      timedOut: false,
    };
  }
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, timeoutMs);
    timer.unref();
  });
  try {
    const outcome = await Promise.race([closing, timeout]);
    if (outcome === 'timeout') {
      void closing.catch(() => undefined);
      return { hadFailure: true, timedOut: true };
    }
    return {
      hadFailure: outcome.some((item) => item.status === 'rejected'),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
}
