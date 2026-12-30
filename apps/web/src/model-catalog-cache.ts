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
  const known = () => recent(cache.getQueryData<Snapshot>(shared)) ?? readModelCatalog(scope);
  const load = async (signal: AbortSignal, refresh = false) => {
    const data = proxy
      ? await client.providerModels(provider, { deviceId, signal, refresh })
      : sessionId
        ? await client.replyModels(sessionId, { signal, refresh })
        : await client.createModels(agent, cwd || undefined, { deviceId, signal, refresh });
    if (!signal.aborted) {
      const { models, controls } = data;
      cache.setQueryDefaults(['model-catalog', catalogVersion], { gcTime: 30 * 60_000 });
      if (snapshotMaxAge({ models, controls }) > 0) {
        cache.setQueryData<Snapshot>(shared, { models, controls, updatedAt: Date.now() });
      }
      saveModelCatalog(scope, data);
    }
    return data;
  };
  return {
    load,
    known,
    options: queryOptions<ReplyModels>({
      // Only the transport result is scoped. A warm catalog is usable immediately across scopes.
      queryKey: [
        ...catalogKey(scope),
        proxy ? 'provider' : sessionId ? 'reply' : 'create',
        proxy ? '' : (sessionId ?? cwd ?? ''),
      ],
      queryFn: ({ signal }) => load(signal),
      placeholderData: known,
      staleTime: (query) => {
        const current = query.state.data;
        if (!current || current.models.length === 0 || current.controls?.effort === false) return 0;
        return 5 * 60_000;
      },
      refetchOnMount: (query) => !isRecentCatalogError(query.state, invalidatedAfter()),
      refetchOnWindowFocus: (query) => !isRecentCatalogError(query.state, invalidatedAfter()),
      gcTime: 30 * 60_000,
      retry: false,
    }),
    invalidatedAfter,
  };
}

export function loadModelCatalog(cache: QueryClient, scope: Scope): Promise<ReplyModels> {
  return cache.fetchQuery(modelCatalogOptions(scope, cache).options);
}

export function useModelCatalog(scope: Scope, enabled: boolean, open: boolean) {
  const cache = useQueryClient();
  const { options, load, known, invalidatedAfter } = modelCatalogOptions(scope, cache);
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
    const targetQueryKey = options.queryKey;
    setRefreshingKeys((prev) => {
      const next = new Set(prev);
      next.add(targetKey);
      return next;
    });
    setRefreshError((prev) => (prev?.key === targetKey ? undefined : prev));
    try {
      await cache.cancelQueries({ queryKey: targetQueryKey, exact: true });
      // Fetch the explicit refresh separately so normal observers keep their successful result.
      const data = await cache.fetchQuery({
        ...options,
        queryKey: [...targetQueryKey, 'refresh'],
        staleTime: 0,
        gcTime: 0,
        queryFn: ({ signal }) => load(signal, true),
      });
      await cache.cancelQueries({ queryKey: targetQueryKey, exact: true });
      cache.setQueryData(targetQueryKey, data);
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
  const isLiveData = Boolean(query.data && !query.isPlaceholderData);
  return {
    ...query,
    data,
    isLiveData,
    isPending: query.isPending && !data,
    enabled,
    prefetch,
    refresh,
    refreshing,
    refreshError: refreshError?.key === key ? refreshError.cause : undefined,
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
