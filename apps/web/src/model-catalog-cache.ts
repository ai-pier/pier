import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { nativeProviderId, type ReplyModels } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import {
  catalogMetadataKey,
  catalogScopeKey,
  catalogStorageKey,
  clearCatalogVerificationFailure,
  clearMatchingCatalogVerificationFailures,
  getRefreshFailure,
  hasCatalogVerificationFailure,
  hasInFlightAuthoritativeRefresh,
  isNonRefreshCatalogQuery,
  modelCatalogStoragePrefix,
  modelCatalogVersion,
  recordCatalogVerificationFailure,
  verificationStateFor,
  type ModelCatalogScope,
} from './model-catalog-verification.ts';

export { hasCatalogVerificationFailure, modelCatalogStoragePrefix, type ModelCatalogScope };

type Catalog = Pick<ReplyModels, 'models' | 'controls'>;
type Scope = ModelCatalogScope;
interface Snapshot extends Catalog {
  updatedAt: number;
}
const maxEntries = 32;
const maxAge = 24 * 60 * 60_000;
const noEffortMaxAge = 10 * 60_000;
const failedCatalogBackoffMs = 15_000;
const emptyPrefetchCooldownMs = 15_000;
const prefix = modelCatalogStoragePrefix;
const memorySnapshots = new Map<string, Snapshot>();
const providerInvalidatedAt = new Map<string, number>();

function revokeCatalogVerification(
  cache: QueryClient,
  scope: Scope,
  queryKey: readonly unknown[],
  cause: unknown,
  refreshGeneration: number,
): void {
  const scopeKey = recordCatalogVerificationFailure(
    cache,
    scope,
    queryKey,
    cause,
    refreshGeneration,
  );
  if (!scopeKey) return;
  const shared = catalogMetadataKey(scope);
  cache.removeQueries({ queryKey: shared, exact: true });
  const key = catalogStorageKey(scope);
  memorySnapshots.delete(key);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(key);
    } catch (storageError) {
      console.warn('[ai-pier] Failed to clear model catalog snapshot from storage:', storageError);
    }
  }
  const predicate = (query: { queryKey: readonly unknown[] }) =>
    isNonRefreshCatalogQuery(scopeKey, query.queryKey);
  void cache.cancelQueries({ predicate });
  void cache.invalidateQueries({ predicate, refetchType: 'none' });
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
  scope: Scope,
  queryKey: readonly unknown[],
  invalidatedAfter: number,
): boolean {
  if (
    hasCatalogVerificationFailure(cache, scope) ||
    hasInFlightAuthoritativeRefresh(cache, scope)
  ) {
    return false;
  }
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
  const key = catalogStorageKey(scope);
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
  const key = catalogStorageKey(scope);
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
  const scopeKey = catalogScopeKey(scope);
  const shared = catalogMetadataKey(scope);
  const targetQueryKey = scopeKey;
  const known = () =>
    hasCatalogVerificationFailure(cache, scope)
      ? undefined
      : (recent(cache.getQueryData<Snapshot>(shared)) ?? readModelCatalog(scope));
  const persistSnapshot = (data: ReplyModels) => {
    const { models, controls } = data;
    cache.setQueryDefaults(['model-catalog', modelCatalogVersion], { gcTime: 30 * 60_000 });
    if (snapshotMaxAge({ models, controls }) > 0) {
      cache.setQueryData<Snapshot>(shared, { models, controls, updatedAt: Date.now() });
    } else {
      cache.removeQueries({ queryKey: shared, exact: true });
    }
    saveModelCatalog(scope, data);
  };
  const fetchTransport = (signal: AbortSignal, refresh: boolean) =>
    proxy
      ? client.providerModels(provider, { deviceId, signal, refresh })
      : sessionId
        ? client.replyModels(sessionId, { signal, refresh })
        : client.createModels(agent, cwd || undefined, { deviceId, signal, refresh });
  // Ordinary (non-forceRefresh) queries may NEVER clear an authoritative refresh failure
  // or resurrect cached snapshots after a failed or newer authoritative refresh.
  const loadOrdinary = async (signal: AbortSignal): Promise<ReplyModels> => {
    const initial = verificationStateFor(cache, scope);
    const startGeneration = initial.generation;
    const startSuccessGen = initial.lastAuthoritativeSuccessGeneration;
    const startedDuringAuthoritative = initial.inFlightAuthoritative > 0;
    const data = await fetchTransport(signal, false);
    if (!signal.aborted) {
      const state = verificationStateFor(cache, scope);
      if (state.failure) {
        throw state.failure.cause;
      }
      if (
        !startedDuringAuthoritative &&
        state.inFlightAuthoritative === 0 &&
        state.generation === startGeneration &&
        state.lastAuthoritativeSuccessGeneration === startSuccessGen
      ) {
        persistSnapshot(data);
      } else {
        return cache.getQueryData<ReplyModels>(targetQueryKey) ?? data;
      }
    }
    return data;
  };
  return {
    scopeKey,
    fetchTransport,
    persistSnapshot,
    known,
    options: queryOptions<ReplyModels>({
      queryKey: targetQueryKey,
      queryFn: ({ signal }) => loadOrdinary(signal),
      placeholderData: known,
      staleTime: (query) => {
        if (hasCatalogVerificationFailure(cache, scope)) return 0;
        const current = query.state.data;
        if (!current || current.models.length === 0 || current.controls?.effort === false) return 0;
        return 5 * 60_000;
      },
      refetchOnMount: (query) =>
        !hasCatalogVerificationFailure(cache, scope) &&
        !isRecentCatalogError(query.state, invalidatedAfter()),
      refetchOnWindowFocus: (query) =>
        !hasCatalogVerificationFailure(cache, scope) &&
        !isRecentCatalogError(query.state, invalidatedAfter()),
      refetchOnReconnect: (query) =>
        !hasCatalogVerificationFailure(cache, scope) &&
        !isRecentCatalogError(query.state, invalidatedAfter()),
      gcTime: 30 * 60_000,
      retry: false,
    }),
    invalidatedAfter,
  };
}

export async function refreshModelCatalog(cache: QueryClient, scope: Scope): Promise<ReplyModels> {
  const { scopeKey, options, fetchTransport, persistSnapshot } = modelCatalogOptions(scope, cache);
  const targetQueryKey = options.queryKey;
  const state = verificationStateFor(cache, scope);
  state.generation += 1;
  const refreshGeneration = state.generation;
  state.inFlightAuthoritative += 1;
  const nonRefreshPredicate = (query: { queryKey: readonly unknown[] }) =>
    isNonRefreshCatalogQuery(scopeKey, query.queryKey);
  let aborted = false;
  try {
    await cache.cancelQueries({ predicate: nonRefreshPredicate });
    // Fetch the explicit refresh separately so normal observers keep their displayed list on error,
    // while immediately revoking submission verification eligibility until a fresh catalog succeeds.
    const data = await cache.fetchQuery({
      ...options,
      queryKey: [...targetQueryKey, 'refresh', refreshGeneration],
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
        return fetchTransport(signal, true);
      },
    });
    if (aborted) return data;
    await cache.cancelQueries({ predicate: nonRefreshPredicate });
    if (!clearCatalogVerificationFailure(cache, scope, refreshGeneration)) {
      const latestFailure = getRefreshFailure(cache, scope);
      if (latestFailure) throw latestFailure.cause;
      return cache.getQueryData<ReplyModels>(targetQueryKey) ?? data;
    }
    persistSnapshot(data);
    cache.setQueryData(targetQueryKey, data);
    return data;
  } catch (cause) {
    if (!aborted) {
      revokeCatalogVerification(cache, scope, targetQueryKey, cause, refreshGeneration);
    }
    throw cause;
  } finally {
    state.inFlightAuthoritative = Math.max(0, state.inFlightAuthoritative - 1);
  }
}

export function loadModelCatalog(
  cache: QueryClient,
  scope: Scope,
  options?: { force?: boolean },
): Promise<ReplyModels> {
  const { options: queryOpts } = modelCatalogOptions(scope, cache);
  if (
    options?.force ||
    hasCatalogVerificationFailure(cache, scope) ||
    hasInFlightAuthoritativeRefresh(cache, scope)
  ) {
    return refreshModelCatalog(cache, scope);
  }
  return cache.fetchQuery(queryOpts);
}

export function useModelCatalog(scope: Scope, enabled: boolean, open: boolean) {
  const cache = useQueryClient();
  const { options, known, invalidatedAfter } = modelCatalogOptions(scope, cache);
  const existingState = cache.getQueryState<ReplyModels>(options.queryKey);
  const activeRefreshFailure = getRefreshFailure(cache, scope);
  const suppressAutomaticRetry =
    Boolean(activeRefreshFailure) || isRecentCatalogError(existingState, invalidatedAfter());
  const query = useQuery({
    ...options,
    enabled: enabled && open && !suppressAutomaticRetry,
  });
  const [refreshError, setRefreshError] = useState<{ key: string; cause: unknown }>();
  const [refreshingKeys, setRefreshingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const key = JSON.stringify(options.queryKey);
  const refreshing = refreshingKeys.has(key);
  function prefetch() {
    if (
      enabled &&
      !open &&
      shouldPrefetchModelCatalog(cache, scope, options.queryKey, invalidatedAfter())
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
  const data: ReplyModels | undefined = query.data ?? known();
  const isLiveData = Boolean(query.data && !query.isPlaceholderData && !activeRefreshFailure);
  return {
    ...query,
    data,
    isLiveData,
    isPending: query.isPending && !data && !suppressAutomaticRetry,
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
  const { client, deviceId, agent, providerId, sessionId, cwd, proxy } = scope;
  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      const currentScope = { client, deviceId, agent, providerId, sessionId, cwd, proxy };
      const { options, invalidatedAfter } = modelCatalogOptions(currentScope, cache);
      if (shouldPrefetchModelCatalog(cache, currentScope, options.queryKey, invalidatedAfter())) {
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
  }, [cache, enabled, client, deviceId, agent, providerId, sessionId, cwd, proxy]);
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
    key[1] === modelCatalogVersion &&
    key[2] === client.baseUrl &&
    key[3] === '' &&
    typeof key[5] === 'string' &&
    ids.includes(key[5]);
  clearMatchingCatalogVerificationFailures(cache, matches);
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
