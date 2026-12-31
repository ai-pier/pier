import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { nativeProviderId, PierError, type ReplyModels } from '@ai-pier/core';
import { PierClient } from '@ai-pier/sdk';
import { SendJournal } from '../../daemon/src/journal.ts';
import { ProviderStore } from '../../daemon/src/provider-store.ts';
import { buildServer } from '../../daemon/src/server.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import {
  hasCatalogVerificationFailure,
  loadModelCatalog,
  readModelCatalog,
  refreshModelCatalog,
} from '../src/model-catalog-cache.ts';
import { catalogScopeKey, catalogStorageKey } from '../src/model-catalog-verification.ts';
import {
  buildEffortSelectionSettings,
  buildServiceTierSelectionSettings,
  validateTargetModelSubmission,
} from '../src/target-model-settings.ts';
import { applyPendingForkModelChange } from '../src/useComposerSettingsControls.ts';
import type { ComposerForkPlan } from '../src/useComposerFork.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCatalog(modelIds: string[]): ReplyModels {
  return {
    controls: { model: true, effort: false },
    models: modelIds.map((id, idx) => ({
      id,
      name: id,
      efforts: [],
      ...(idx === 0 && { isDefault: true }),
    })),
  };
}

test('R4-10: Late ordinary catalog query returning stale daemon snapshot after failed manual refresh MUST NOT clear verification failure or restore submission eligibility', async (t) => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  t.after(() => cache.clear());
  const calls: Array<{ kind: 'provider' | 'create'; refresh: boolean }> = [];
  let mode: 'initial' | 'race' | 'still-down' | 'recovered' = 'initial';
  const manualRefreshDeferred = deferred<ReplyModels>();
  const lateOrdinaryDeferred = deferred<ReplyModels>();

  const client = {
    baseUrl: 'http://127.0.0.1:49991',
    async providerModels(
      _providerId: string,
      opts?: { deviceId?: string; signal?: AbortSignal; refresh?: boolean },
    ): Promise<ReplyModels> {
      const refresh = Boolean(opts?.refresh);
      calls.push({ kind: 'provider', refresh });
      if (mode === 'initial') {
        return makeCatalog(['stale-m1']);
      }
      if (mode === 'race') {
        // Deliberately ignore opts.signal on the ordinary query to simulate a late response
        // arriving from daemon's ModelCatalogCache right after manual refresh fails with 502.
        return refresh ? manualRefreshDeferred.promise : lateOrdinaryDeferred.promise;
      }
      if (mode === 'still-down') {
        if (!refresh) return makeCatalog(['stale-m1']);
        throw new Error('502 upstream unavailable');
      }
      return makeCatalog(['fresh-m2']);
    },
    async createModels(
      _agent: string,
      _cwd?: string,
      opts?: { deviceId?: string; signal?: AbortSignal; refresh?: boolean },
    ): Promise<ReplyModels> {
      calls.push({ kind: 'create', refresh: Boolean(opts?.refresh) });
      return makeCatalog(['native-m1']);
    },
  } as unknown as PierClient;

  const scope = {
    client,
    deviceId: 'dev-r4-10',
    agent: 'codex' as const,
    providerId: 'proxy-r4-10',
    proxy: true,
  };

  // 1. Seed warm catalog cache (enters 5-min TanStack Query cache & memory snapshot)
  const initial = await loadModelCatalog(cache, scope);
  assert.deepEqual(
    initial.models.map((m) => m.id),
    ['stale-m1'],
  );
  assert.equal(hasCatalogVerificationFailure(cache, scope), false);
  assert.ok(readModelCatalog(scope));

  // 2. Manual force refresh starts in flight; concurrently an ordinary (refresh=false) query
  //    starts via the REAL registered `loadOrdinary` queryFn (simulating window focus / remount).
  mode = 'race';
  const manualPromise = refreshModelCatalog(cache, scope);
  const ordinaryQueryKey = catalogScopeKey(scope);
  await Promise.resolve();
  // Trigger the exact registered `loadOrdinary` queryFn on the target query while manual refresh is in flight
  const ordinaryPromise = cache.refetchQueries({ queryKey: ordinaryQueryKey, exact: true });

  // 3. Manual refresh fails with 502 -> verification failure recorded & snapshots purged
  manualRefreshDeferred.reject(new Error('502 manual refresh failed'));
  await assert.rejects(() => manualPromise, /502 manual refresh failed/);
  assert.equal(hasCatalogVerificationFailure(cache, scope), true);
  assert.equal(readModelCatalog(scope), undefined);

  // 4. Late ordinary query resolves with daemon's old cached snapshot -> MUST NOT clear failure!
  lateOrdinaryDeferred.resolve(makeCatalog(['stale-m1']));
  await ordinaryPromise.catch(() => undefined);

  assert.equal(
    hasCatalogVerificationFailure(cache, scope),
    true,
    'Late ordinary query returning stale daemon snapshot MUST NEVER clear verification failure',
  );
  assert.equal(
    readModelCatalog(scope),
    undefined,
    'Late ordinary query MUST NOT resurrect purged snapshot after verification failure',
  );

  // 5. Submission-time validation MUST force refresh=true and stay blocked while upstream is 502
  mode = 'still-down';
  const callsBeforeSubmit = calls.length;
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: {},
        provider: { id: 'proxy-r4-10' },
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: () => loadModelCatalog(cache, scope),
      }),
    /failed to load|verify/i,
  );
  assert.deepEqual(
    calls.slice(callsBeforeSubmit),
    [{ kind: 'provider', refresh: true }],
    'loadModelCatalog MUST force refresh=true after failure instead of trusting stale cache',
  );
  assert.equal(hasCatalogVerificationFailure(cache, scope), true);

  // 6. Stale earlier authoritative refresh resolving after a newer failure MUST NOT clear failure
  const staleAuthFirst = deferred<ReplyModels>();
  const newerAuthSecond = deferred<ReplyModels>();
  let authSeq = 0;
  client.providerModels = (async (_id: string, opts?: { refresh?: boolean }) => {
    assert.equal(opts?.refresh, true);
    authSeq += 1;
    return authSeq === 1 ? staleAuthFirst.promise : newerAuthSecond.promise;
  }) as PierClient['providerModels'];
  const firstAuthReq = refreshModelCatalog(cache, scope);
  const secondAuthReq = refreshModelCatalog(cache, scope);
  newerAuthSecond.reject(new Error('502 newer refresh failed'));
  await assert.rejects(() => secondAuthReq, /502 newer refresh failed/);
  staleAuthFirst.resolve(makeCatalog(['stale-m1']));
  await assert.rejects(() => firstAuthReq, /502 newer refresh failed/);
  assert.equal(
    hasCatalogVerificationFailure(cache, scope),
    true,
    'Stale earlier authoritative refresh MUST NOT clear a newer failure generation',
  );

  // 7. A NEW authoritative force refresh started after the failure recovers cleanly -> submission succeeds
  const recoveryCalls: boolean[] = [];
  client.providerModels = (async (_id: string, opts?: { refresh?: boolean }) => {
    recoveryCalls.push(Boolean(opts?.refresh));
    return makeCatalog(['fresh-m2']);
  }) as PierClient['providerModels'];
  const recovered = await refreshModelCatalog(cache, scope);
  assert.deepEqual(recoveryCalls, [true], 'Authoritative recovery refresh MUST pass refresh=true');
  assert.deepEqual(
    recovered.models.map((m) => m.id),
    ['fresh-m2'],
  );
  assert.equal(hasCatalogVerificationFailure(cache, scope), false);

  const validated = await validateTargetModelSubmission({
    settings: {},
    provider: { id: 'proxy-r4-10' },
    allowModelFallback: true,
    explicit: { model: false, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: () => loadModelCatalog(cache, scope),
  });
  assert.deepEqual(validated, { model: 'fresh-m2' });
});

test('R4-11: Authoritative empty proxy catalog blocks implicit auto-default model M while preserving explicit manual custom proxy model', async () => {
  // 1. User entered NO model (raw input omitted), proxy has no defaultModel, authoritative catalog is empty -> MUST reject
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: undefined },
        provider: { id: 'proxy-no-default' },
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: false,
        loadCatalog: async () => makeCatalog([]),
      }),
    /未返回可用模型|No models/,
  );

  // 2. Defensive check: even if an outdated implicit auto-default model 'old-m1' is passed with explicit.model=false,
  //    authoritative empty catalog MUST reject instead of submitting stale 'old-m1'!
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: 'old-m1' },
        provider: { id: 'proxy-no-default' },
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: async () => makeCatalog([]),
      }),
    /No models|manually/i,
  );

  // 3. Proxy WITH configured defaultModel MUST NOT bypass authoritative empty catalog when user did not type a model
  let configuredDefaultCatalogCalls = 0;
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: undefined },
        provider: { id: 'proxy-with-default', defaultModel: 'configured-default-m' },
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: async () => {
          configuredDefaultCatalogCalls += 1;
          return makeCatalog([]);
        },
      }),
    /No models|manually/i,
  );
  assert.equal(
    configuredDefaultCatalogCalls,
    1,
    'Proxy with provider.defaultModel MUST load authoritative catalog instead of short-circuiting',
  );

  // 3b. Proxy WITH configured defaultModel ALLOWS submission when authoritative catalog contains that model
  const withConfiguredDefault = await validateTargetModelSubmission({
    settings: { model: undefined },
    provider: { id: 'proxy-with-default', defaultModel: 'configured-default-m' },
    allowModelFallback: true,
    explicit: { model: false, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: async () => makeCatalog(['other-default-m', 'configured-default-m']),
  });
  assert.deepEqual(withConfiguredDefault, { model: 'configured-default-m' });

  // 4. User EXPLICITLY typed a custom proxy model on an empty-catalog proxy channel -> MUST remain allowed!
  const explicitCustom = await validateTargetModelSubmission({
    settings: { model: 'custom-manual-proxy-m' },
    provider: { id: 'proxy-no-default' },
    allowModelFallback: false,
    explicit: { model: true, effort: false, serviceTier: false },
    isEn: false,
    loadCatalog: async () => makeCatalog([]),
  });
  assert.deepEqual(explicitCustom, { model: 'custom-manual-proxy-m' });

  // 5. Explicit native model on empty catalog remains fail-closed
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: 'native-m1' },
        provider: { id: nativeProviderId },
        allowModelFallback: false,
        explicit: { model: true, effort: false, serviceTier: false },
        canListModels: true,
        isEn: true,
        loadCatalog: async () => makeCatalog([]),
      }),
    /native-m1|no longer available/i,
  );
});

test('R5-6: Catalog verification failure, refresh generation, and snapshots stay strictly isolated per cwd and sessionId', async (t) => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  t.after(() => cache.clear());

  const createCalls: Array<{ cwd: string | undefined; refresh: boolean }> = [];
  const replyCalls: Array<{ sessionId: string; refresh: boolean }> = [];
  let dirAMode: 'warm' | 'fail' | 'recovered' = 'warm';
  let dirBMode: 'warm' | 'fresh' = 'warm';
  let sessionAMode: 'warm' | 'fail' | 'recovered' = 'warm';

  const client = {
    baseUrl: 'http://127.0.0.1:49996',
    async createModels(
      _agent: string,
      cwd?: string,
      opts?: { deviceId?: string; signal?: AbortSignal; refresh?: boolean },
    ): Promise<ReplyModels> {
      const refresh = Boolean(opts?.refresh);
      createCalls.push({ cwd, refresh });
      if (cwd === '/repo-a') {
        if (dirAMode === 'warm') return makeCatalog(['dir-a-stale']);
        if (dirAMode === 'fail') {
          if (!refresh) return makeCatalog(['dir-a-stale']);
          throw new Error('502 dir-a upstream failed');
        }
        return makeCatalog(['dir-a-fresh']);
      }
      if (cwd === '/repo-b') {
        return dirBMode === 'warm' ? makeCatalog(['dir-b-old']) : makeCatalog(['dir-b-fresh']);
      }
      return makeCatalog(['fallback']);
    },
    async replyModels(
      sessionId: string,
      opts?: { signal?: AbortSignal; refresh?: boolean },
    ): Promise<ReplyModels> {
      const refresh = Boolean(opts?.refresh);
      replyCalls.push({ sessionId, refresh });
      if (sessionId === 'session-a') {
        if (sessionAMode === 'warm') return makeCatalog(['sess-a-stale']);
        if (sessionAMode === 'fail') {
          if (!refresh) return makeCatalog(['sess-a-stale']);
          throw new Error('502 session-a failed');
        }
        return makeCatalog(['sess-a-fresh']);
      }
      return makeCatalog(['sess-b-fresh']);
    },
  } as unknown as PierClient;

  const scopeA = {
    client,
    deviceId: 'dev-r5-6',
    agent: 'codex' as const,
    providerId: nativeProviderId,
    cwd: '/repo-a',
  };
  const scopeB = {
    client,
    deviceId: 'dev-r5-6',
    agent: 'codex' as const,
    providerId: nativeProviderId,
    cwd: '/repo-b',
  };

  // 1. Warm both directory A and directory B caches independently
  await loadModelCatalog(cache, scopeA);
  await loadModelCatalog(cache, scopeB);
  assert.deepEqual(
    readModelCatalog(scopeA)?.models.map((m) => m.id),
    ['dir-a-stale'],
  );
  assert.deepEqual(
    readModelCatalog(scopeB)?.models.map((m) => m.id),
    ['dir-b-old'],
  );

  // 2. Force refresh directory A fails with 502
  dirAMode = 'fail';
  await assert.rejects(() => refreshModelCatalog(cache, scopeA), /502 dir-a upstream failed/);
  assert.equal(hasCatalogVerificationFailure(cache, scopeA), true);
  assert.equal(readModelCatalog(scopeA), undefined);
  assert.equal(hasCatalogVerificationFailure(cache, scopeB), false);
  assert.deepEqual(
    readModelCatalog(scopeB)?.models.map((m) => m.id),
    ['dir-b-old'],
    'Failure on dir A MUST NOT purge dir B snapshot',
  );

  // 3. Force refresh directory B succeeds -> MUST NOT clear dir A failure or shadow dir A snapshot!
  dirBMode = 'fresh';
  const freshB = await refreshModelCatalog(cache, scopeB);
  assert.deepEqual(
    freshB.models.map((m) => m.id),
    ['dir-b-fresh'],
  );
  assert.equal(hasCatalogVerificationFailure(cache, scopeB), false);
  assert.equal(
    hasCatalogVerificationFailure(cache, scopeA),
    true,
    'Successful refresh on dir B MUST NEVER clear verification failure on dir A',
  );
  assert.equal(
    readModelCatalog(scopeA),
    undefined,
    'Dir B snapshot MUST NOT masquerade as a verified snapshot for dir A',
  );

  // 4. Submitting on dir A MUST still force refresh=true and stay blocked while dir A is down
  const callsBeforeDirASubmit = createCalls.length;
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: 'dir-a-stale' },
        provider: { id: nativeProviderId },
        allowModelFallback: false,
        explicit: { model: true, effort: false, serviceTier: false },
        canListModels: true,
        isEn: true,
        loadCatalog: () => loadModelCatalog(cache, scopeA),
      }),
    /failed to load|verify/i,
  );
  assert.deepEqual(
    createCalls.slice(callsBeforeDirASubmit),
    [{ cwd: '/repo-a', refresh: true }],
    'loadModelCatalog(dir A) MUST force refresh=true while dir A failure is active',
  );
  assert.equal(hasCatalogVerificationFailure(cache, scopeA), true);

  // 5. Dir A recovers only after its own authoritative refresh succeeds
  dirAMode = 'recovered';
  const freshA = await refreshModelCatalog(cache, scopeA);
  assert.deepEqual(
    freshA.models.map((m) => m.id),
    ['dir-a-fresh'],
  );
  assert.equal(hasCatalogVerificationFailure(cache, scopeA), false);
  const validatedA = await validateTargetModelSubmission({
    settings: { model: 'dir-a-fresh' },
    provider: { id: nativeProviderId },
    allowModelFallback: false,
    explicit: { model: true, effort: false, serviceTier: false },
    canListModels: true,
    isEn: true,
    loadCatalog: () => loadModelCatalog(cache, scopeA),
  });
  assert.deepEqual(validatedA, { model: 'dir-a-fresh' });

  // 6. Reply scopes (sessionId A vs sessionId B) are also strictly isolated
  const scopeSessionA = {
    client,
    deviceId: 'dev-r5-6',
    agent: 'codex' as const,
    providerId: nativeProviderId,
    sessionId: 'session-a',
  };
  const scopeSessionB = {
    client,
    deviceId: 'dev-r5-6',
    agent: 'codex' as const,
    providerId: nativeProviderId,
    sessionId: 'session-b',
  };
  await loadModelCatalog(cache, scopeSessionA);
  sessionAMode = 'fail';
  await assert.rejects(() => refreshModelCatalog(cache, scopeSessionA), /502 session-a failed/);
  await refreshModelCatalog(cache, scopeSessionB);
  assert.equal(
    hasCatalogVerificationFailure(cache, scopeSessionA),
    true,
    'Successful refresh on session B MUST NOT clear failure on session A',
  );
  assert.equal(readModelCatalog(scopeSessionA), undefined);
  const replyBeforeSubmit = replyCalls.length;
  await assert.rejects(() => loadModelCatalog(cache, scopeSessionA), /502 session-a failed/);
  assert.deepEqual(replyCalls.slice(replyBeforeSubmit), [
    { sessionId: 'session-a', refresh: true },
  ]);
  sessionAMode = 'recovered';
  await refreshModelCatalog(cache, scopeSessionA);
  assert.equal(hasCatalogVerificationFailure(cache, scopeSessionA), false);
});

test('R5-7: Proxy defaultModel without explicit user entry is validated against authoritative catalog, while explicit manual custom model stays allowed', async () => {
  const providerWithDefault = { id: 'proxy-default-r5-7', defaultModel: 'cfg-default-m' };

  // 1. Empty authoritative catalog + no explicit user input -> MUST load catalog & block
  let emptyLoads = 0;
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: {},
        provider: providerWithDefault,
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: false,
        loadCatalog: async () => {
          emptyLoads += 1;
          return makeCatalog([]);
        },
      }),
    /未返回可用模型|手动输入/,
  );
  assert.equal(emptyLoads, 1);

  // 2. Failed authoritative catalog + no explicit user input -> MUST block
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: {},
        provider: providerWithDefault,
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: async () => {
          throw new Error('502 upstream down');
        },
      }),
    /failed to load|verify/i,
  );

  // 3. Authoritative catalog lacks defaultModel and declares no catalog default -> MUST block
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: {},
        provider: providerWithDefault,
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: async () => ({
          controls: { model: true, effort: false },
          models: [{ id: 'unmarked-other-m', name: 'Other', efforts: [] }],
        }),
      }),
    /No models|manually/i,
  );

  // 4. Authoritative catalog lacks defaultModel while implicit settings carried stale defaultModel (no fallback) -> MUST block
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: 'cfg-default-m' },
        provider: providerWithDefault,
        allowModelFallback: false,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: async () => makeCatalog(['live-replacement-m']),
      }),
    /No models|manually/i,
  );

  // 5. Authoritative catalog lacks defaultModel but exposes a live catalog default with fallback -> uses authoritative default (never stale cfg-default-m)
  const fellBack = await validateTargetModelSubmission({
    settings: {},
    provider: providerWithDefault,
    allowModelFallback: true,
    explicit: { model: false, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: async () => makeCatalog(['live-replacement-m']),
  });
  assert.deepEqual(fellBack, { model: 'live-replacement-m' });

  // 6. Authoritative catalog contains defaultModel -> prefers provider.defaultModel and allows
  const matched = await validateTargetModelSubmission({
    settings: {},
    provider: providerWithDefault,
    allowModelFallback: true,
    explicit: { model: false, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: async () => makeCatalog(['other-default-m', 'cfg-default-m']),
  });
  assert.deepEqual(matched, { model: 'cfg-default-m' });

  // 7. User EXPLICITLY entered a custom proxy model on empty/failed catalog -> MUST remain allowed!
  const explicitEmpty = await validateTargetModelSubmission({
    settings: { model: 'user-typed-custom-m' },
    provider: providerWithDefault,
    allowModelFallback: false,
    explicit: { model: true, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: async () => makeCatalog([]),
  });
  assert.deepEqual(explicitEmpty, { model: 'user-typed-custom-m' });

  const explicitFailed = await validateTargetModelSubmission({
    settings: { model: 'user-typed-custom-m' },
    provider: providerWithDefault,
    allowModelFallback: false,
    explicit: { model: true, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: async () => {
      throw new Error('502 catalog offline');
    },
  });
  assert.deepEqual(explicitFailed, { model: 'user-typed-custom-m' });
});

test('R6-7: Proxy catalog (proxy: true) isolates verification failures, refresh generations, query caches, and snapshots per cwd and sessionId', async (t) => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  t.after(() => cache.clear());

  const calls: Array<{ refresh: boolean; phase: string }> = [];
  let activePhase:
    | 'warm-a'
    | 'warm-b'
    | 'fail-a'
    | 'fresh-b'
    | 'recover-a'
    | 'reply-a-fail'
    | 'reply-b-fresh'
    | 'reply-a-recover' = 'warm-a';

  const client = {
    baseUrl: 'http://127.0.0.1:49997',
    async providerModels(
      _providerId: string,
      opts?: { deviceId?: string; signal?: AbortSignal; refresh?: boolean },
    ): Promise<ReplyModels> {
      const refresh = Boolean(opts?.refresh);
      calls.push({ refresh, phase: activePhase });
      if (activePhase === 'warm-a') return makeCatalog(['proxy-a-stale']);
      if (activePhase === 'warm-b') return makeCatalog(['proxy-b-old']);
      if (activePhase === 'fail-a') {
        if (!refresh) return makeCatalog(['proxy-a-stale']);
        throw new Error('502 proxy dir-a refresh failed');
      }
      if (activePhase === 'fresh-b') return makeCatalog(['proxy-b-fresh']);
      if (activePhase === 'recover-a') return makeCatalog(['proxy-a-fresh']);
      if (activePhase === 'reply-a-fail') {
        if (!refresh) return makeCatalog(['proxy-sess-a-stale']);
        throw new Error('502 proxy session-a failed');
      }
      if (activePhase === 'reply-b-fresh') return makeCatalog(['proxy-sess-b-fresh']);
      return makeCatalog(['proxy-sess-a-fresh']);
    },
  } as unknown as PierClient;

  const scopeA = {
    client,
    deviceId: 'dev-r6-7',
    agent: 'codex' as const,
    providerId: 'proxy-shared-r6-7',
    cwd: '/proxy-repo-a',
    proxy: true,
  };
  const scopeB = {
    client,
    deviceId: 'dev-r6-7',
    agent: 'codex' as const,
    providerId: 'proxy-shared-r6-7',
    cwd: '/proxy-repo-b',
    proxy: true,
  };

  assert.notDeepEqual(catalogScopeKey(scopeA), catalogScopeKey(scopeB));
  assert.notEqual(catalogStorageKey(scopeA), catalogStorageKey(scopeB));

  // 1. Warm proxy catalog caches independently for dir A and dir B
  activePhase = 'warm-a';
  await loadModelCatalog(cache, scopeA);
  activePhase = 'warm-b';
  await loadModelCatalog(cache, scopeB);
  assert.deepEqual(
    readModelCatalog(scopeA)?.models.map((m) => m.id),
    ['proxy-a-stale'],
  );
  assert.deepEqual(
    readModelCatalog(scopeB)?.models.map((m) => m.id),
    ['proxy-b-old'],
  );

  // 2. Force refresh dir A fails -> dir A marked failed & purged, dir B unaffected
  activePhase = 'fail-a';
  await assert.rejects(() => refreshModelCatalog(cache, scopeA), /502 proxy dir-a refresh failed/);
  assert.equal(hasCatalogVerificationFailure(cache, scopeA), true);
  assert.equal(readModelCatalog(scopeA), undefined);
  assert.equal(hasCatalogVerificationFailure(cache, scopeB), false);
  assert.deepEqual(
    readModelCatalog(scopeB)?.models.map((m) => m.id),
    ['proxy-b-old'],
  );

  // 3. Force refresh dir B succeeds -> MUST NOT clear dir A failure or lend dir B cache to dir A!
  activePhase = 'fresh-b';
  const freshB = await refreshModelCatalog(cache, scopeB);
  assert.deepEqual(
    freshB.models.map((m) => m.id),
    ['proxy-b-fresh'],
  );
  assert.equal(hasCatalogVerificationFailure(cache, scopeB), false);
  assert.equal(
    hasCatalogVerificationFailure(cache, scopeA),
    true,
    'Successful proxy refresh on dir B MUST NOT clear verification failure on dir A',
  );
  assert.equal(
    readModelCatalog(scopeA),
    undefined,
    'Proxy dir A MUST NOT reuse dir B snapshot after failure',
  );

  // 4. Submitting on dir A MUST force refresh=true and stay blocked while dir A fails
  activePhase = 'fail-a';
  const callsBeforeSubmitA = calls.length;
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: {},
        provider: { id: 'proxy-shared-r6-7' },
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: () => loadModelCatalog(cache, scopeA),
      }),
    /failed to load|verify/i,
  );
  assert.deepEqual(
    calls.slice(callsBeforeSubmitA),
    [{ refresh: true, phase: 'fail-a' }],
    'Proxy dir A submission MUST force refresh=true instead of reusing dir B cache',
  );
  assert.equal(hasCatalogVerificationFailure(cache, scopeA), true);

  // 5. Dir A recovers only after its own authoritative refresh succeeds
  activePhase = 'recover-a';
  const freshA = await refreshModelCatalog(cache, scopeA);
  assert.deepEqual(
    freshA.models.map((m) => m.id),
    ['proxy-a-fresh'],
  );
  assert.equal(hasCatalogVerificationFailure(cache, scopeA), false);
  const validatedA = await validateTargetModelSubmission({
    settings: {},
    provider: { id: 'proxy-shared-r6-7' },
    allowModelFallback: true,
    explicit: { model: false, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: () => loadModelCatalog(cache, scopeA),
  });
  assert.deepEqual(validatedA, { model: 'proxy-a-fresh' });

  // 6. Proxy reply scopes (sessionId A vs sessionId B) are also strictly isolated
  const replyA = {
    client,
    deviceId: 'dev-r6-7',
    agent: 'codex' as const,
    providerId: 'proxy-shared-r6-7',
    sessionId: 'proxy-sess-a',
    cwd: '/proxy-repo-a',
    proxy: true,
  };
  const replyB = {
    client,
    deviceId: 'dev-r6-7',
    agent: 'codex' as const,
    providerId: 'proxy-shared-r6-7',
    sessionId: 'proxy-sess-b',
    cwd: '/proxy-repo-a',
    proxy: true,
  };
  assert.notDeepEqual(catalogScopeKey(replyA), catalogScopeKey(replyB));
  activePhase = 'reply-a-fail';
  await assert.rejects(() => refreshModelCatalog(cache, replyA), /502 proxy session-a failed/);
  activePhase = 'reply-b-fresh';
  await refreshModelCatalog(cache, replyB);
  assert.equal(
    hasCatalogVerificationFailure(cache, replyA),
    true,
    'Successful proxy refresh on session B MUST NOT clear failure on session A',
  );
  assert.equal(readModelCatalog(replyA), undefined);
  activePhase = 'reply-a-recover';
  await refreshModelCatalog(cache, replyA);
  assert.equal(hasCatalogVerificationFailure(cache, replyA), false);
});

test('R6-8(a): Real Daemon ProviderStore and HTTP /api/providers/:id/models never synthesize missing defaultModel on empty, mismatched, or 502 upstream while blocking Web implicit submission', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-r6-8a-'));
  let upstreamMode: 'empty' | 'other-only' | 'fail-502' | 'contains-default' = 'empty';
  const upstreamServer = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (upstreamMode === 'fail-502') {
      res.statusCode = 502;
      res.end(JSON.stringify({ error: 'upstream bad gateway' }));
      return;
    }
    if (upstreamMode === 'empty') {
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (upstreamMode === 'other-only') {
      res.end(JSON.stringify({ data: [{ id: 'other-m' }] }));
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 'other-m' }, { id: 'M' }] }));
  });
  await new Promise<void>((done) => upstreamServer.listen(0, '127.0.0.1', done));
  const addr = upstreamServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const upstreamBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const stateDir = join(root, 'state');
  const providers = new ProviderStore(stateDir, {});
  providers.upsert({
    id: 'http-proxy-m',
    label: 'HTTP Proxy With Default M',
    wireApi: 'openai-responses',
    baseUrl: upstreamBaseUrl,
    defaultModel: 'M',
  });
  providers.registerExtension('r6-8-ext', {
    providers: [
      {
        id: 'ext-proxy-m',
        label: 'Ext Proxy With Default M',
        wireApi: 'openai-responses',
        baseUrl: upstreamBaseUrl,
        defaultModel: 'M',
        listModels: async () => {
          if (upstreamMode === 'fail-502') {
            throw new PierError('model_catalog_unavailable', 'extension upstream 502', 502);
          }
          if (upstreamMode === 'empty') return [];
          if (upstreamMode === 'other-only') return [{ id: 'other-m', name: 'Other M' }];
          return [
            { id: 'other-m', name: 'Other M' },
            { id: 'M', name: 'Configured M' },
          ];
        },
      },
    ],
  });
  providers.upsert({
    id: 'static-custom-proxy',
    label: 'Static Custom Proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:1/v1',
    defaultModel: 'static-1',
    models: ['static-1', 'static-2'],
  });

  const journal = new SendJournal(stateDir);
  const app = buildServer({
    providers,
    journal,
    service: new PierService([], () => true),
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  t.after(async () => {
    await app.close();
    journal.close();
    await providers.close();
    await new Promise<void>((done) => upstreamServer.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });

  for (const providerId of ['http-proxy-m', 'ext-proxy-m'] as const) {
    // 1. Upstream returns empty [] -> Daemon MUST NOT synthesize defaultModel='M', Web blocks submission
    upstreamMode = 'empty';
    const emptyDirect = await providers.replyModels(providerId, { refresh: true });
    assert.deepEqual(emptyDirect.models, []);
    assert.equal(emptyDirect.current, undefined);
    const emptyHttp = await client.providerModels(providerId, { refresh: true });
    assert.deepEqual(emptyHttp.models, []);
    assert.equal(emptyHttp.current, undefined);
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: {},
          provider: { id: providerId, defaultModel: 'M' },
          allowModelFallback: true,
          explicit: { model: false, effort: false, serviceTier: false },
          isEn: true,
          loadCatalog: () => client.providerModels(providerId, { refresh: true }),
        }),
      /No models|manually/i,
    );

    // 2. Upstream returns only [other-m] -> Daemon MUST NOT synthesize 'M' or mark other-m default, Web blocks implicit submission
    upstreamMode = 'other-only';
    const otherHttp = await client.providerModels(providerId, { refresh: true });
    assert.deepEqual(
      otherHttp.models.map((m) => m.id),
      ['other-m'],
    );
    assert.equal(otherHttp.models[0]?.isDefault, undefined);
    assert.equal(otherHttp.current, undefined);
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: {},
          provider: { id: providerId, defaultModel: 'M' },
          allowModelFallback: true,
          explicit: { model: false, effort: false, serviceTier: false },
          isEn: true,
          loadCatalog: () => client.providerModels(providerId, { refresh: true }),
        }),
      /No models|manually/i,
    );
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: { model: 'M' },
          provider: { id: providerId, defaultModel: 'M' },
          allowModelFallback: false,
          explicit: { model: false, effort: false, serviceTier: false },
          isEn: true,
          loadCatalog: () => client.providerModels(providerId, { refresh: true }),
        }),
      /No models|manually/i,
    );

    // 3. Upstream probe fails with 502 -> Daemon MUST throw model_catalog_unavailable (NEVER synthesize 'M'), Web blocks submission
    upstreamMode = 'fail-502';
    await assert.rejects(
      () => providers.replyModels(providerId, { refresh: true }),
      (err: unknown) => err instanceof PierError && err.code === 'model_catalog_unavailable',
    );
    await assert.rejects(
      () => client.providerModels(providerId, { refresh: true }),
      /model_catalog_unavailable|无法读取上游模型列表|502/,
    );
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: {},
          provider: { id: providerId, defaultModel: 'M' },
          allowModelFallback: true,
          explicit: { model: false, effort: false, serviceTier: false },
          isEn: true,
          loadCatalog: () => client.providerModels(providerId, { refresh: true }),
        }),
      /failed to load|verify/i,
    );

    // Explicit manual custom model remains allowed even when upstream is 502
    const manualAllowed = await validateTargetModelSubmission({
      settings: { model: 'manual-override-m' },
      provider: { id: providerId, defaultModel: 'M' },
      allowModelFallback: false,
      explicit: { model: true, effort: false, serviceTier: false },
      isEn: true,
      loadCatalog: () => client.providerModels(providerId, { refresh: true }),
    });
    assert.deepEqual(manualAllowed, { model: 'manual-override-m' });

    // 4. Upstream returns [other-m, M] -> Daemon marks M isDefault=true and Web allows M
    upstreamMode = 'contains-default';
    const okHttp = await client.providerModels(providerId, { refresh: true });
    assert.deepEqual(
      okHttp.models.map((m) => ({ id: m.id, isDefault: Boolean(m.isDefault) })),
      [
        { id: 'other-m', isDefault: false },
        { id: 'M', isDefault: true },
      ],
    );
    assert.deepEqual(okHttp.current, { model: 'M' });
    const okValidated = await validateTargetModelSubmission({
      settings: {},
      provider: { id: providerId, defaultModel: 'M' },
      allowModelFallback: true,
      explicit: { model: false, effort: false, serviceTier: false },
      isEn: true,
      loadCatalog: () => client.providerModels(providerId, { refresh: true }),
    });
    assert.deepEqual(okValidated, { model: 'M' });
  }

  // Pure static custom proxy (explicit models[], no extension listModels) remains readable when upstream is unreachable
  const staticRes = await client.providerModels('static-custom-proxy');
  assert.deepEqual(
    staticRes.models.map((m) => m.id),
    ['static-1', 'static-2'],
  );
  assert.equal(staticRes.models[0]?.isDefault, true);
  assert.deepEqual(staticRes.current, { model: 'static-1' });
});

test('R6-8(b): Armed Fork with explicitModel=false keeps explicitModel=false when clicking reasoning effort (Default or tier) or speed tier and blocks submission when catalog fails', async () => {
  const proxyProvider = {
    id: 'proxy-fork-r6-8b',
    label: 'Proxy Fork',
    mode: 'proxy' as const,
    defaultModel: 'M',
    hasCredentials: true,
  };
  const armedImplicitFork: ComposerForkPlan = {
    provider: proxyProvider,
    model: 'M',
    explicitModel: false,
  };

  // 1. Clicking Effort "Default" carries original implicit model 'M' -> explicitModel MUST remain false
  const afterDefaultEffortClick = applyPendingForkModelChange(
    armedImplicitFork,
    buildEffortSelectionSettings({ model: armedImplicitFork.model }),
  );
  assert.equal(afterDefaultEffortClick.model, 'M');
  assert.equal(afterDefaultEffortClick.effort, undefined);
  assert.equal(
    afterDefaultEffortClick.explicitModel,
    false,
    'Clicking Effort "Default" on an implicit armed Fork MUST NOT flip explicitModel to true',
  );

  // 2. Clicking Effort "high" carries original implicit model 'M' -> explicitModel MUST remain false
  const afterHighEffortClick = applyPendingForkModelChange(
    afterDefaultEffortClick,
    buildEffortSelectionSettings({ model: afterDefaultEffortClick.model }, 'high'),
  );
  assert.equal(afterHighEffortClick.model, 'M');
  assert.equal(afterHighEffortClick.effort, 'high');
  assert.equal(
    afterHighEffortClick.explicitModel,
    false,
    'Clicking a specific effort tier on an implicit armed Fork MUST NOT flip explicitModel to true',
  );

  // 3. Clicking back to Effort "Default" after setting "high" keeps explicitModel=false
  const afterRevertingEffort = applyPendingForkModelChange(
    afterHighEffortClick,
    buildEffortSelectionSettings({
      model: afterHighEffortClick.model,
      effort: afterHighEffortClick.effort,
    }),
  );
  assert.equal(afterRevertingEffort.model, 'M');
  assert.equal(afterRevertingEffort.effort, undefined);
  assert.equal(afterRevertingEffort.explicitModel, false);

  // 4. Clicking a speed/serviceTier pill also keeps explicitModel=false
  const afterFastTierClick = applyPendingForkModelChange(
    armedImplicitFork,
    buildServiceTierSelectionSettings({ model: armedImplicitFork.model }, 'fast'),
  );
  assert.equal(afterFastTierClick.model, 'M');
  assert.equal(afterFastTierClick.serviceTier, 'fast');
  assert.equal(afterFastTierClick.explicitModel, false);

  // 5. Armed Fork with no model (relying on catalog implicit default): clicking effort/tier NEVER injects a model
  const armedNoModelFork: ComposerForkPlan = {
    provider: { ...proxyProvider, defaultModel: undefined },
    model: undefined,
    explicitModel: false,
  };
  const noModelEffortSettings = buildEffortSelectionSettings(undefined, 'high');
  assert.deepEqual(noModelEffortSettings, { effort: 'high' });
  const afterNoModelEffort = applyPendingForkModelChange(armedNoModelFork, noModelEffortSettings);
  assert.equal(afterNoModelEffort.model, undefined);
  assert.equal(afterNoModelEffort.effort, 'high');
  assert.equal(afterNoModelEffort.explicitModel, false);

  // 6. Verify submission validation (matching useComposerFork.ts) BLOCKS all implicit plans when catalog fails!
  for (const plan of [
    afterDefaultEffortClick,
    afterHighEffortClick,
    afterRevertingEffort,
    afterFastTierClick,
    afterNoModelEffort,
  ]) {
    await assert.rejects(
      () =>
        validateTargetModelSubmission({
          settings: {
            model: !plan.explicitModel ? undefined : plan.model,
            effort: plan.effort,
            serviceTier: plan.serviceTier,
          },
          provider: plan.provider,
          allowModelFallback: !plan.explicitModel,
          explicit: {
            model: Boolean(plan.explicitModel),
            effort: Boolean(plan.effort),
            serviceTier: Boolean(plan.serviceTier),
          },
          isEn: true,
          loadCatalog: async () => {
            throw new Error('502 catalog unavailable');
          },
        }),
      /failed to load|verify/i,
    );
  }

  // 7. Selecting a DIFFERENT model flips explicitModel to true; clearing model resets explicitModel to false
  const afterExplicitModelPick = applyPendingForkModelChange(afterHighEffortClick, {
    model: 'M2',
    effort: 'high',
  });
  assert.equal(afterExplicitModelPick.model, 'M2');
  assert.equal(afterExplicitModelPick.explicitModel, true);

  // Subsequent effort click on an ALREADY explicit model preserves explicitModel=true
  const afterEffortOnExplicit = applyPendingForkModelChange(
    afterExplicitModelPick,
    buildEffortSelectionSettings(
      { model: afterExplicitModelPick.model, effort: afterExplicitModelPick.effort },
      'low',
    ),
  );
  assert.equal(afterEffortOnExplicit.model, 'M2');
  assert.equal(afterEffortOnExplicit.effort, 'low');
  assert.equal(afterEffortOnExplicit.explicitModel, true);

  // Clearing settings resets explicitModel to false
  const afterReset = applyPendingForkModelChange(afterEffortOnExplicit, undefined);
  assert.equal(afterReset.model, undefined);
  assert.equal(afterReset.explicitModel, false);
});

test('R7-5 [P1 #8]: providerCatalogScope v4 invalidates pre-upgrade v3 disk snapshots that contained synthetic defaultModel', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ModelCatalogCache } = await import('../../../apps/daemon/src/model-catalog-cache.ts');
  const { providerCatalogScope, readProviderModelCatalog } =
    await import('../../../apps/daemon/src/provider-models.ts');

  const dir = await mkdtemp(join(tmpdir(), 'pier-r7-catalog-v4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const entry = {
    wireApi: 'openai-responses',
    baseUrl: 'https://proxy.example.test/v1',
    defaultModel: 'stale-synth-m',
    models: [] as string[],
  };
  const scopeV4 = providerCatalogScope(entry, join(dir, 'providers.json'), undefined, 'cred-1');
  assert.equal(scopeV4[0], 'v4', 'providerCatalogScope MUST be bumped to v4');

  // Seed a legacy v3 disk snapshot containing a pre-upgrade synthetic defaultModel
  const cache = new ModelCatalogCache(dir, () => {});
  const scopeV3 = ['v3', ...scopeV4.slice(1)];
  await cache.providerReader('p-r7')(scopeV3, async () => ({
    models: [{ id: 'stale-synth-m', name: 'stale-synth-m', efforts: [], isDefault: true }],
    controls: { model: true, effort: false },
  }));

  // Reload from disk (simulating daemon upgrade from R6 -> R7)
  const reloadedCache = new ModelCatalogCache(dir, () => {});
  let liveLoads = 0;
  const fresh = await readProviderModelCatalog({
    entry,
    file: join(dir, 'providers.json'),
    credDigest: 'cred-1',
    hasExtensionListModels: false,
    catalog: reloadedCache.providerReader('p-r7'),
    bypassSharedCatalog: false,
    load: async () => {
      liveLoads += 1;
      return { models: [], controls: { model: true, effort: false } };
    },
  });

  assert.equal(liveLoads, 1, 'v4 scope MUST bypass stale pre-upgrade v3 disk snapshot');
  assert.deepEqual(fresh.models, [], 'Authoritative empty upstream MUST stay empty');
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: undefined },
        provider: { id: 'p-r7', defaultModel: 'stale-synth-m' },
        allowModelFallback: true,
        explicit: { model: false, effort: false, serviceTier: false },
        isEn: true,
        loadCatalog: async () => fresh,
      }),
    /No models|manually/i,
  );
});
