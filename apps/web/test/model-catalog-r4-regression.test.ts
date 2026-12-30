import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { nativeProviderId, type ReplyModels } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import {
  hasCatalogVerificationFailure,
  loadModelCatalog,
  readModelCatalog,
  refreshModelCatalog,
} from '../src/model-catalog-cache.ts';
import { validateTargetModelSubmission } from '../src/target-model-settings.ts';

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
  const ordinaryQueryKey = [
    'model-catalog',
    'v3',
    client.baseUrl,
    'dev-r4-10',
    'codex',
    'proxy-r4-10',
    'provider',
    '',
  ];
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

  // 3. Proxy WITH configured defaultModel still resolves provider.defaultModel cleanly on empty catalog
  const withConfiguredDefault = await validateTargetModelSubmission({
    settings: { model: undefined },
    provider: { id: 'proxy-with-default', defaultModel: 'configured-default-m' },
    allowModelFallback: true,
    explicit: { model: false, effort: false, serviceTier: false },
    isEn: true,
    loadCatalog: async () => makeCatalog([]),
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
