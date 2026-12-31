export interface LocalProbeClient {
  requestJson<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
}

export async function probeLocalCatalogReadable(
  client: LocalProbeClient,
  signal: AbortSignal,
): Promise<boolean> {
  const payload = await client.requestJson<unknown>('/api/sessions', { signal });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as { sessions?: unknown };
  if ('sessions' in record && !Array.isArray(record.sessions)) return false;
  return true;
}

export async function probeLocalBrokerStatus(
  client: LocalProbeClient,
  signal: AbortSignal,
): Promise<{ pendingUpgrade?: boolean } | undefined> {
  try {
    const status = await client.requestJson<{ pendingUpgrade?: boolean }>(
      '/api/runtime-broker/status',
      { signal },
    );
    return status && typeof status === 'object' ? status : undefined;
  } catch {
    return undefined;
  }
}

export type CatalogProbeOutcome =
  | { readonly state: 'ready' }
  | { readonly state: 'warming_up' }
  | { readonly state: 'invalid' }
  | { readonly state: 'error'; readonly message: string };

export type CatalogProbeFailure = Extract<CatalogProbeOutcome, { state: 'invalid' | 'error' }>;

export interface BoundedCatalogProbeHandle {
  getFailure(): CatalogProbeFailure | undefined;
  finish(graceMs?: number): Promise<CatalogProbeOutcome>;
  cancel(): void;
}

export interface BoundedOptionalProbeHandle<T> {
  finish(graceMs?: number): Promise<T | undefined>;
  cancel(): void;
}

export function formatCatalogProbeFailure(failure: CatalogProbeFailure): string {
  return failure.state === 'invalid'
    ? 'catalog readiness check returned invalid response'
    : 'catalog readiness check failed: ' + failure.message;
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function isCatalogWarmingUpError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; code?: unknown };
  return candidate.status === 503 && candidate.code === 'catalog_unavailable';
}

function invokeProbe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

async function waitUpToMs<T>(promise: Promise<T>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run a bounded catalog readability probe concurrently with the post-start stability window.
 * Real HTTP/auth/server/shape errors surface immediately as failures, while a cold-start
 * slow external runtime scan timing out or returning `503 catalog_unavailable` degrades to
 * `warming_up` instead of triggering a false rollback while `/readyz` is healthy.
 */
export function startBoundedCatalogProbe(
  probe: (signal: AbortSignal) => Promise<boolean>,
  timeoutMs: number,
): BoundedCatalogProbeHandle {
  const controller = new AbortController();
  const effectiveTimeoutMs = Math.max(50, Math.trunc(timeoutMs));
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(effectiveTimeoutMs)]);
  let settledOutcome: CatalogProbeOutcome | undefined;

  const outcomePromise: Promise<CatalogProbeOutcome> = invokeProbe(() => probe(signal)).then(
    (ok): CatalogProbeOutcome => {
      settledOutcome = ok ? { state: 'ready' } : { state: 'invalid' };
      return settledOutcome;
    },
    (error: unknown): CatalogProbeOutcome => {
      if (
        controller.signal.aborted ||
        isAbortOrTimeoutError(error) ||
        isCatalogWarmingUpError(error)
      ) {
        settledOutcome = { state: 'warming_up' };
      } else {
        settledOutcome = {
          state: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      return settledOutcome;
    },
  );

  return {
    getFailure() {
      if (settledOutcome?.state === 'invalid' || settledOutcome?.state === 'error') {
        return settledOutcome;
      }
      return undefined;
    },
    async finish(graceMs = 0): Promise<CatalogProbeOutcome> {
      if (!settledOutcome && graceMs > 0) {
        await waitUpToMs(outcomePromise, graceMs);
      }
      if (!settledOutcome) {
        controller.abort();
        await waitUpToMs(outcomePromise, 100);
      }
      return settledOutcome ?? { state: 'warming_up' };
    },
    cancel() {
      controller.abort();
    },
  };
}

/**
 * Run a non-blocking optional verification probe (e.g. broker status metadata) in parallel
 * with the stability window so slow external runtimes never add sequential restart latency.
 */
export function startBoundedOptionalProbe<T>(
  probe: (signal: AbortSignal) => Promise<T | undefined>,
  timeoutMs: number,
): BoundedOptionalProbeHandle<T> {
  const controller = new AbortController();
  const effectiveTimeoutMs = Math.max(50, Math.trunc(timeoutMs));
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(effectiveTimeoutMs)]);
  let settled = false;
  let value: T | undefined;

  const promise = invokeProbe(() => probe(signal)).then(
    (result) => {
      settled = true;
      if (!controller.signal.aborted) value = result;
      return value;
    },
    () => {
      settled = true;
      return undefined;
    },
  );

  return {
    async finish(graceMs = 0): Promise<T | undefined> {
      if (!settled && graceMs > 0) {
        await waitUpToMs(promise, graceMs);
      }
      if (!settled) {
        controller.abort();
        await waitUpToMs(promise, 50);
      }
      return value;
    },
    cancel() {
      controller.abort();
    },
  };
}
