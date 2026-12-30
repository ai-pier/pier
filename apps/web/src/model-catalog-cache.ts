import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { nativeProviderId, type Agent, type ReplyModels } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';

type Catalog = Pick<ReplyModels, 'models' | 'controls'>;
interface Scope {
  client: PierClient;
  deviceId?: string;
  agent: Agent;
  providerId?: string;
  sessionId?: string;
  cwd?: string;
  proxy?: boolean;
}
interface Snapshot extends Catalog {
  updatedAt: number;
}
interface RefreshFailureState {
  queryKey: readonly unknown[];
  cause: unknown;
  failedAt: number;
}
const maxEntries = 32;
const maxAge = 24 * 60 * 60_000;
const noEffortMaxAge = 10 * 60_000;
const failedCatalogBackoffMs = 15_000;
const emptyPrefetchCooldownMs = 15_000;
const catalogVersion = 'v3';
export const modelCatalogStoragePrefix = `pier:model-catalog:${catalogVersion}:`;
const prefix = modelCatalogStoragePrefix;
const memorySnapshots = new Map<string, Snapshot>();
const providerInvalidatedAt = new Map<string, number>();
const cacheRefreshFailures = new WeakMap<QueryClient, Map<string, RefreshFailureState>>();

function refreshFailuresFor(cache: QueryClient): Map<string, RefreshFailureState> {
  let map = cacheRefreshFailures.get(cache);
  if (!map) {
    map = new Map();
    cacheRefreshFailures.set(cache, map);
  }
  return map;
}

function queryKeyId(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey);
}

function getRefreshFailure(
  cache: QueryClient,
  queryKey: readonly unknown[],
): RefreshFailureState | undefined {
  return refreshFailuresFor(cache).get(queryKeyId(queryKey));
}

function hasRefreshFailure(cache: QueryClient, queryKey: readonly unknown[]): boolean {
  return refreshFailuresFor(cache).has(queryKeyId(queryKey));
}

function clearCatalogVerificationFailure(cache: QueryClient, queryKey: readonly unknown[]): void {
  refreshFailuresFor(cache).delete(queryKeyId(queryKey));
}

function revokeCatalogVerification(
  cache: QueryClient,
  scope: Scope,
  queryKey: readonly unknown[],
  cause: unknown,
): void {
  refreshFailuresFor(cache).set(queryKeyId(queryKey), {
    queryKey,
    cause,
    failedAt: Date.now(),
  });
  const shared = [...catalogKey(scope), 'metadata'];
  cache.removeQueries({ queryKey: shared, exact: true });
  const key = storageKey(scope);
  memorySnapshots.delete(key);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(key);
    } catch (storageError) {
      console.warn('[ai-pier] Failed to clear model catalog snapshot from storage:', storageError);
    }
  }
  void cache.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
}

function providerInvalidationKey(client: PierClient, providerId?: string): string {
  return `${client.baseUrl}\0${providerId || nativeProviderId}`;
}

function isRecentCatalogError(
  state: { status: string; errorUpdatedAt: number } | undefined,
  invalidatedAfter: number,
): boolean {
  return Boolean(
    state &&
    state.status === 'error' &&
    state.errorUpdatedAt > 0 &&
    state.errorUpdatedAt >= invalidatedAfter &&
    Date.now() - state.errorUpdatedAt < failedCatalogBackoffMs,
  );
}

function shouldPrefetchModelCatalog(
  cache: QueryClient,
  queryKey: readonly unknown[],
  invalidatedAfter: number,
): boolean {
  if (hasRefreshFailure(cache, queryKey)) return false;
  const state = cache.getQueryState<ReplyModels>(queryKey);
  if (!state) return true;
  if (state.fetchStatus === 'fetching') return false;
  if (isRecentCatalogError(state, invalidatedAfter)) return false;
  if (
    state.status === 'success' &&
    !state.isInvalidated &&
    state.data &&
    state.data.models.length === 0 &&
    state.dataUpdatedAt > 0 &&
    Date.now() - state.dataUpdatedAt < emptyPrefetchCooldownMs
  ) {
    return false;
  }
  return true;
}

function catalogKey({ client, deviceId, agent, providerId }: Scope) {
  return [
    'model-catalog',
    catalogVersion,
    client.baseUrl,
    deviceId ?? '',
    agent,
    providerId || nativeProviderId,
  ];
}

function storageKey(scope: Scope) {
  return prefix + JSON.stringify(catalogKey(scope).slice(1));
}

function snapshotMaxAge(snapshot: Pick<Catalog, 'models' | 'controls'>): number {
  if (!Array.isArray(snapshot.models) || snapshot.models.length === 0) return 0;
  return snapshot.controls?.effort === false ? noEffortMaxAge : maxAge;
}

function recent(snapshot?: Snapshot) {
  if (!snapshot) return undefined;
  const limit = snapshotMaxAge(snapshot);
  return limit > 0 && Date.now() - snapshot.updatedAt < limit ? snapshot : undefined;
}

export function readModelCatalog(scope: Scope): Snapshot | undefined {
  const key = storageKey(scope);
  const inMemory = recent(memorySnapshots.get(key));
  if (inMemory) return inMemory;
  memorySnapshots.delete(key);
  try {
    const text = localStorage.getItem(key);
    if (!text) return;
    const parsed: Snapshot = JSON.parse(text);
    if (Array.isArray(parsed.models) && Number.isFinite(parsed.updatedAt)) {
      const valid = recent({
        models: parsed.models,
        controls: parsed.controls,
        updatedAt: parsed.updatedAt,
      });
      if (valid) {
        memorySnapshots.set(key, valid);
        return valid;
      }
      localStorage.removeItem(key);
    }
  } catch {
    // Storage may be blocked, full, or contain data written by an older client.
  }
}

function saveModelCatalog(scope: Scope, { models, controls }: Catalog) {
  const key = storageKey(scope);
  if (snapshotMaxAge({ models, controls }) === 0) {
    memorySnapshots.delete(key);
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore restricted storage environments.
    }
    return;
  }
  const entry: Snapshot = { models, controls, updatedAt: Date.now() };
  memorySnapshots.set(key, entry);
  if (memorySnapshots.size > maxEntries) {
    const oldestKey = memorySnapshots.keys().next().value;
    if (oldestKey !== undefined) memorySnapshots.delete(oldestKey);
  }
  try {
    const keys = Object.keys(localStorage).filter(
      (item) => item.startsWith(prefix) && item !== key,
    );
    if (keys.length >= maxEntries) {
      const oldest = keys
        .map((item) => ({
          item,
          at:
            Number(
              (JSON.parse(localStorage.getItem(item) ?? '{}') as Partial<Snapshot>).updatedAt,
            ) || 0,
        }))
        .sort((a, b) => a.at - b.at);
      for (const { item } of oldest.slice(0, keys.length - maxEntries + 1))
        localStorage.removeItem(item);
    }
    localStorage.setItem(key, JSON.stringify(entry));
  } catch {
    // A write to storage is optional. The query still owns the live result.
  }
}

function modelCatalogOptions(scope: Scope, cache: QueryClient) {
  const { client, deviceId, agent, providerId, sessionId, cwd, proxy } = scope;
  const provider = providerId || nativeProviderId;
  const invalidationKey = providerInvalidationKey(client, provider);
  const invalidatedAfter = () => providerInvalidatedAt.get(invalidationKey) ?? 0;
  const shared = [...catalogKey(scope), 'metadata'];
  const targetQueryKey = [
    ...catalogKey(scope),
    proxy ? 'provider' : sessionId ? 'reply' : 'create',
    proxy ? '' : (sessionId ?? (cwd?.trim() || '')),
  ];
  const known = () => recent(cache.getQueryData<Snapshot>(shared)) ?? readModelCatalog(scope);
  const load = async (signal: AbortSignal, refresh = false) => {
    try {
      const data = proxy
        ? await client.providerModels(provider, { deviceId, signal, refresh })
        : sessionId
          ? await client.replyModels(sessionId, { signal, refresh })
          : await client.createModels(agent, cwd || undefined, { deviceId, signal, refresh });
      if (!signal.aborted) {
        clearCatalogVerificationFailure(cache, targetQueryKey);
        const { models, controls } = data;
        cache.setQueryDefaults(['model-catalog', catalogVersion], { gcTime: 30 * 60_000 });
        if (snapshotMaxAge({ models, controls }) > 0) {
          cache.setQueryData<Snapshot>(shared, { models, controls, updatedAt: Date.now() });
        }
        saveModelCatalog(scope, data);
      }
      return data;
    } catch (cause) {
      if (!signal.aborted && (refresh || hasRefreshFailure(cache, targetQueryKey))) {
        revokeCatalogVerification(cache, scope, targetQueryKey, cause);
      }
      throw cause;
    }
  };
  return {
    load,
    known,
    options: queryOptions<ReplyModels>({
      // Only the transport result is scoped. A warm catalog is usable immediately across scopes.
      queryKey: targetQueryKey,
      queryFn: ({ signal }) => load(signal, hasRefreshFailure(cache, targetQueryKey)),
      placeholderData: known,
      staleTime: (query) => {
        if (hasRefreshFailure(cache, query.queryKey)) return 0;
        const current = query.state.data;
        if (!current || current.models.length === 0 || current.controls?.effort === false) return 0;
        return 5 * 60_000;
      },
      refetchOnMount: (query) =>
        hasRefreshFailure(cache, query.queryKey) ||
        !isRecentCatalogError(query.state, invalidatedAfter()),
      refetchOnWindowFocus: (query) =>
        !hasRefreshFailure(cache, query.queryKey) &&
        !isRecentCatalogError(query.state, invalidatedAfter()),
      gcTime: 30 * 60_000,
      retry: false,
    }),
    invalidatedAfter,
  };
}

export async function refreshModelCatalog(cache: QueryClient, scope: Scope): Promise<ReplyModels> {
  const { options, load } = modelCatalogOptions(scope, cache);
  const targetQueryKey = options.queryKey;
  let aborted = false;
  try {
    await cache.cancelQueries({ queryKey: targetQueryKey, exact: true });
    // Fetch the explicit refresh separately so normal observers keep their displayed list on error,
    // while immediately revoking submission verification eligibility until a fresh catalog succeeds.
    const data = await cache.fetchQuery({
      ...options,
      queryKey: [...targetQueryKey, 'refresh'],
      staleTime: 0,
      gcTime: 0,
      queryFn: ({ signal }) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
          },
          { once: true },
        );
        return load(signal, true);
      },
    });
    await cache.cancelQueries({ queryKey: targetQueryKey, exact: true });
    clearCatalogVerificationFailure(cache, targetQueryKey);
    cache.setQueryData(targetQueryKey, data);
    return data;
  } catch (cause) {
    if (!aborted) {
      revokeCatalogVerification(cache, scope, targetQueryKey, cause);
    }
    throw cause;
  }
}

export function loadModelCatalog(
  cache: QueryClient,
  scope: Scope,
  options?: { force?: boolean },
): Promise<ReplyModels> {
  const { options: queryOpts } = modelCatalogOptions(scope, cache);
  if (options?.force || hasRefreshFailure(cache, queryOpts.queryKey)) {
    return refreshModelCatalog(cache, scope);
  }
  return cache.fetchQuery(queryOpts);
}

export function useModelCatalog(scope: Scope, enabled: boolean, open: boolean) {
  const cache = useQueryClient();
  const { options, known, invalidatedAfter } = modelCatalogOptions(scope, cache);
  const query = useQuery({ ...options, enabled: enabled && open });
  const [refreshError, setRefreshError] = useState<{ key: string; cause: unknown }>();
  const [refreshingKeys, setRefreshingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const key = JSON.stringify(options.queryKey);
  const refreshing = refreshingKeys.has(key);
  function prefetch() {
    if (
      enabled &&
      !open &&
      shouldPrefetchModelCatalog(cache, options.queryKey, invalidatedAfter())
    ) {
      void cache.prefetchQuery(options);
    }
  }
  async function refresh() {
    if (!enabled || refreshingKeys.has(key)) return;
    const targetKey = key;
    setRefreshingKeys((prev) => {
      const next = new Set(prev);
      next.add(targetKey);
      return next;
    });
    setRefreshError((prev) => (prev?.key === targetKey ? undefined : prev));
    try {
      await refreshModelCatalog(cache, scope);
    } catch (cause) {
      setRefreshError({ key: targetKey, cause });
    } finally {
      setRefreshingKeys((prev) => {
        if (!prev.has(targetKey)) return prev;
        const next = new Set(prev);
        next.delete(targetKey);
        return next;
      });
    }
  }
  const activeRefreshFailure = getRefreshFailure(cache, options.queryKey);
  const data: ReplyModels | undefined = query.data ?? known();
  const isLiveData = Boolean(query.data && !query.isPlaceholderData && !activeRefreshFailure);
  return {
    ...query,
    data,
    isLiveData,
    isPending: query.isPending && !data,
    enabled,
    prefetch,
    refresh,
    refreshing,
    refreshError:
      refreshError?.key === key && activeRefreshFailure
        ? refreshError.cause
        : activeRefreshFailure?.cause,
  };
}

export function useWarmModelCatalog(scope: Scope, enabled: boolean) {
  const cache = useQueryClient();
  const { client, deviceId, agent, providerId, cwd, proxy } = scope;
  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      const { options, invalidatedAfter } = modelCatalogOptions(
        { client, deviceId, agent, providerId, cwd, proxy },
        cache,
      );
      if (shouldPrefetchModelCatalog(cache, options.queryKey, invalidatedAfter())) {
        void cache.prefetchQuery(options);
      }
    };
    let idle: number | undefined;
    const debounce = setTimeout(() => {
      if (typeof requestIdleCallback === 'function')
        idle = requestIdleCallback(run, { timeout: 1500 });
      else run();
    }, 200);
    return () => {
      clearTimeout(debounce);
      if (idle !== undefined) cancelIdleCallback(idle);
    };
  }, [cache, enabled, client, deviceId, agent, providerId, cwd, proxy]);
}

export function forgetProviderModelCatalog(
  cache: QueryClient,
  client: PierClient,
  ...ids: string[]
) {
  const now = Date.now();
  for (const id of ids) {
    providerInvalidatedAt.set(providerInvalidationKey(client, id), now);
  }
  const matches = (key: readonly unknown[]) =>
    key[0] === 'model-catalog' &&
    key[1] === catalogVersion &&
    key[2] === client.baseUrl &&
    key[3] === '' &&
    typeof key[5] === 'string' &&
    ids.includes(key[5]);
  const failures = refreshFailuresFor(cache);
  for (const [key, entry] of [...failures.entries()]) {
    if (matches(entry.queryKey)) {
      failures.delete(key);
    }
  }
  cache.removeQueries({ predicate: (query) => matches(query.queryKey) && !query.isActive() });
  for (const key of [...memorySnapshots.keys()]) {
    try {
      if (
        key.startsWith(prefix) &&
        matches(['model-catalog', ...JSON.parse(key.slice(prefix.length))])
      ) {
        memorySnapshots.delete(key);
      }
    } catch {
      memorySnapshots.delete(key);
    }
  }
  try {
    for (const key of Object.keys(localStorage)) {
      if (
        key.startsWith(prefix) &&
        matches(['model-catalog', ...JSON.parse(key.slice(prefix.length))])
      )
        localStorage.removeItem(key);
    }
  } catch {
    // The active cache still invalidates when storage is inaccessible.
  }
  void cache.invalidateQueries({ predicate: (query) => matches(query.queryKey) });
}
