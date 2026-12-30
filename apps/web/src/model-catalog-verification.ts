import type { QueryClient } from '@tanstack/react-query';
import { nativeProviderId, type Agent } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';

export interface ModelCatalogScope {
  client: PierClient;
  deviceId?: string;
  agent: Agent;
  providerId?: string;
  sessionId?: string;
  cwd?: string;
  proxy?: boolean;
}

export interface RefreshFailureState {
  scopeKey: readonly unknown[];
  queryKey: readonly unknown[];
  cause: unknown;
  failedAt: number;
  failureGeneration: number;
}

export interface CatalogVerificationState {
  generation: number;
  inFlightAuthoritative: number;
  lastAuthoritativeSuccessGeneration: number;
  failure?: RefreshFailureState;
}

export const modelCatalogVersion = 'v3';
export const modelCatalogStoragePrefix = `pier:model-catalog:${modelCatalogVersion}:`;

const cacheVerificationStates = new WeakMap<QueryClient, Map<string, CatalogVerificationState>>();

function verificationStatesFor(cache: QueryClient): Map<string, CatalogVerificationState> {
  let map = cacheVerificationStates.get(cache);
  if (!map) {
    map = new Map();
    cacheVerificationStates.set(cache, map);
  }
  return map;
}

function queryKeyId(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey);
}

/**
 * Canonical scope key including transport kind (`provider` / `reply` / `create`)
 * and scope dimension (`sessionId` or trimmed `cwd`, enforced for BOTH native and proxy queries).
 * Verification failure states, refresh generations, metadata caches, and storage snapshots
 * all key strictly on this tuple so distinct directories/sessions never clear or shadow each other.
 */
export function catalogScopeKey({
  client,
  deviceId,
  agent,
  providerId,
  sessionId,
  cwd,
  proxy,
}: ModelCatalogScope): readonly unknown[] {
  const isProxy = Boolean(proxy);
  const normalizedSessionId = sessionId?.trim() || undefined;
  const normalizedCwd = cwd?.trim() || '';
  return [
    'model-catalog',
    modelCatalogVersion,
    client.baseUrl,
    deviceId ?? '',
    agent,
    providerId || nativeProviderId,
    isProxy ? 'provider' : normalizedSessionId ? 'reply' : 'create',
    isProxy
      ? normalizedSessionId
        ? `reply:${normalizedSessionId}`
        : `create:${normalizedCwd}`
      : (normalizedSessionId ?? normalizedCwd),
  ];
}

export function catalogMetadataKey(scope: ModelCatalogScope): readonly unknown[] {
  return [...catalogScopeKey(scope), 'metadata'];
}

export function catalogStorageKey(scope: ModelCatalogScope): string {
  return modelCatalogStoragePrefix + JSON.stringify(catalogScopeKey(scope).slice(1));
}

export function isNonRefreshCatalogQuery(
  scopeKey: readonly unknown[],
  queryKey: readonly unknown[],
): boolean {
  if (queryKey.length < scopeKey.length) return false;
  for (let i = 0; i < scopeKey.length; i += 1) {
    if (queryKey[i] !== scopeKey[i]) return false;
  }
  if (queryKey.length === scopeKey.length) return true;
  return queryKey[scopeKey.length] !== 'refresh';
}

export function verificationStateFor(
  cache: QueryClient,
  scope: ModelCatalogScope,
): CatalogVerificationState {
  const states = verificationStatesFor(cache);
  const id = queryKeyId(catalogScopeKey(scope));
  let state = states.get(id);
  if (!state) {
    state = {
      generation: 0,
      inFlightAuthoritative: 0,
      lastAuthoritativeSuccessGeneration: 0,
    };
    states.set(id, state);
  }
  return state;
}

export function getRefreshFailure(
  cache: QueryClient,
  scope: ModelCatalogScope,
): RefreshFailureState | undefined {
  return verificationStatesFor(cache).get(queryKeyId(catalogScopeKey(scope)))?.failure;
}

export function hasCatalogVerificationFailure(
  cache: QueryClient,
  scope: ModelCatalogScope,
): boolean {
  return Boolean(getRefreshFailure(cache, scope));
}

export function hasInFlightAuthoritativeRefresh(
  cache: QueryClient,
  scope: ModelCatalogScope,
): boolean {
  return (
    (verificationStatesFor(cache).get(queryKeyId(catalogScopeKey(scope)))?.inFlightAuthoritative ??
      0) > 0
  );
}

export function canApplyAuthoritativeSuccess(
  state: CatalogVerificationState,
  refreshGeneration: number,
): boolean {
  if (refreshGeneration < state.lastAuthoritativeSuccessGeneration) return false;
  if (state.failure && refreshGeneration <= state.failure.failureGeneration) return false;
  return true;
}

export function clearCatalogVerificationFailure(
  cache: QueryClient,
  scope: ModelCatalogScope,
  refreshGeneration: number,
): boolean {
  const state = verificationStateFor(cache, scope);
  if (!canApplyAuthoritativeSuccess(state, refreshGeneration)) return false;
  state.failure = undefined;
  state.lastAuthoritativeSuccessGeneration = Math.max(
    state.lastAuthoritativeSuccessGeneration,
    refreshGeneration,
  );
  return true;
}

export function recordCatalogVerificationFailure(
  cache: QueryClient,
  scope: ModelCatalogScope,
  queryKey: readonly unknown[],
  cause: unknown,
  refreshGeneration: number,
): readonly unknown[] | undefined {
  const state = verificationStateFor(cache, scope);
  if (refreshGeneration < state.lastAuthoritativeSuccessGeneration) return undefined;
  const scopeKey = catalogScopeKey(scope);
  state.generation += 1;
  state.failure = {
    scopeKey,
    queryKey,
    cause,
    failedAt: Date.now(),
    failureGeneration: state.generation,
  };
  return scopeKey;
}

export function clearMatchingCatalogVerificationFailures(
  cache: QueryClient,
  matches: (key: readonly unknown[]) => boolean,
): void {
  const states = verificationStatesFor(cache);
  for (const entry of states.values()) {
    if (entry.failure && matches(entry.failure.scopeKey)) {
      entry.failure = undefined;
    }
  }
}
