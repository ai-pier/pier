import {
  abortable,
  quotaFlightKey,
  sameTarget,
  snapshotFresh,
  mergeSnapshot,
  readPassiveQuotaObservation,
} from './quota-observations.ts';
import { randomUUID } from 'node:crypto';
import {
  PierError,
  type LocalQuotaService,
  type LocalQuotaScope,
  type QuotaListOptions,
  type QuotaOwner,
  type QuotaReadOptions,
  type QuotaReadResult,
  type QuotaTarget,
  type QuotaView,
  type SessionQuotaAttribution,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { localQuotaReadSchema, quotaScopeSchema, quotaViewSchema } from './quota-schema.ts';
import { QuotaStore, quotaRecordKey, unverifiedScopeSource } from './quota-store.ts';
import {
  buildPoolReserveKeys,
  commitActiveRefresh,
  findVerifiedPoolSiblings,
  isRefreshCommitFenced,
  isVerifiedRuntimeScope,
  projectPoolLeaderResult,
  resolveSharedCachedView,
  sharedPoolFlightKey,
} from './quota-shared-pool.ts';
import { resolveQuotaAttribution } from './quota-attribution.ts';
import type { ProviderQuotaReader } from './provider-quota.ts';
import { sanitizeDiagnosticSource } from './diagnostic-allowlist.ts';
import {
  extractSafeQuotaError,
  type QuotaDiagnosticFields,
  type QuotaDiagnosticStage,
} from './quota-diagnostics.ts';

export { extractSafeQuotaError, type QuotaDiagnosticFields, type QuotaDiagnosticStage };

export interface QuotaServiceOptions {
  deviceId: string;
  service: PierService;
  store: QuotaStore;
  providers: ProviderQuotaReader;
  clock?: () => number;
  ttlMs?: number;
  cooldownMs?: number;
  timeoutMs?: number;
  diagnostic?: (fields: QuotaDiagnosticFields) => void;
}
/** The only committing owner for this device; plugins consume it through the read-only Core facade. */
export class DeviceQuotaService implements LocalQuotaService {
  private readonly inFlight = new Map<string, Promise<QuotaView>>();
  private readonly poolInFlight = new Map<string, Promise<QuotaView>>();
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly cooldown: number;
  private readonly timeout: number;
  private readonly options: QuotaServiceOptions;
  constructor(options: QuotaServiceOptions) {
    this.options = options;
    if (!options.service || !options.store || !options.providers || !options.deviceId)
      throw new Error('LocalQuotaService requires explicit dependencies');
    this.now = options.clock ?? Date.now;
    this.ttl = options.ttlMs ?? 60_000;
    this.cooldown = options.cooldownMs ?? 60_000;
    this.timeout = options.timeoutMs ?? 10_000;
    for (const value of [this.ttl, this.cooldown, this.timeout])
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error('Invalid quota scheduling policy');
  }
  private binding(source: string, owner: QuotaOwner) {
    const binding = this.options.service.quotaBindings().find((b) => b.sourceBindingId === source);
    if (!binding || (owner.kind === 'runtime' && binding.agent !== owner.agent))
      throw new PierError('quota_target_not_found', 'Unknown quota owner on this source', 404);
    if (
      owner.kind === 'provider' &&
      !this.options.providers.list().some((p) => p.id === owner.providerId && p.mode === 'proxy')
    )
      throw new PierError('quota_target_not_found', 'Unknown provider quota owner', 404);
    return binding;
  }
  private capabilities(target: QuotaTarget) {
    return target.owner.kind === 'runtime'
      ? this.binding(target.sourceBindingId, target.owner).quotaCapabilities
      : this.options.providers.capabilities(target.owner.providerId);
  }
  private async liveScopeOf(
    source: string,
    owner: QuotaOwner,
    signal?: AbortSignal,
  ): Promise<LocalQuotaScope | undefined> {
    signal?.throwIfAborted();
    const pending =
      owner.kind === 'runtime'
        ? this.binding(source, owner).quotaScope()
        : this.options.providers.scope(owner.providerId, source);
    const raw = signal ? await abortable(pending, signal) : await pending;
    return raw && !this.options.store.isScopeDetached(raw) ? raw : undefined;
  }
  private async target(
    source: string,
    owner: QuotaOwner,
    signal?: AbortSignal,
  ): Promise<QuotaTarget> {
    this.binding(source, owner);
    const live = await this.liveScopeOf(source, owner, signal);
    const persisted = this.options.store.read(quotaRecordKey(source, owner))?.target;
    const prior =
      persisted &&
      persisted.deviceId === this.options.deviceId &&
      persisted.sourceBindingId === source &&
      quotaRecordKey(source, persisted.owner) === quotaRecordKey(source, owner) &&
      !this.options.store.isScopeDetached(persisted)
        ? { quotaScopeId: persisted.quotaScopeId, accountGeneration: persisted.accountGeneration }
        : undefined;
    // A cold source may not prove the current account yet. Keep the historical scope only for
    // its persisted cooldown and explicitly unassociated stale observation, never session binding.
    const scope: LocalQuotaScope =
      live ?? prior ?? this.options.store.scope(unverifiedScopeSource(source, owner));
    quotaScopeSchema.parse(scope);
    return { deviceId: this.options.deviceId, sourceBindingId: source, owner, ...scope };
  }
  private isCanonicalPlaceholder(
    source: string,
    owner: QuotaOwner,
    scope: LocalQuotaScope,
  ): boolean {
    const canonical = this.options.store.peekScope(unverifiedScopeSource(source, owner));
    return (
      canonical !== undefined &&
      canonical.quotaScopeId === scope.quotaScopeId &&
      canonical.accountGeneration === scope.accountGeneration
    );
  }
  private isUnverifiedScope(source: string, owner: QuotaOwner, scope: LocalQuotaScope): boolean {
    return (
      this.options.store.isScopeDetached(scope) || this.isCanonicalPlaceholder(source, owner, scope)
    );
  }
  private async cached(target: QuotaTarget, signal?: AbortSignal): Promise<QuotaView> {
    const key = quotaRecordKey(target.sourceBindingId, target.owner);
    const previous = this.options.store.read(key);
    let valid = previous && sameTarget(previous.target, target) ? previous : undefined;
    const binding = this.binding(target.sourceBindingId, target.owner);
    const live = await this.liveScopeOf(target.sourceBindingId, target.owner, signal);
    const verified =
      live &&
      live.quotaScopeId === target.quotaScopeId &&
      live.accountGeneration === target.accountGeneration;
    const placeholder = this.isUnverifiedScope(target.sourceBindingId, target.owner, target);
    const capabilities = this.capabilities(target);
    let nextRefreshAt = this.options.store.nextAllowed(quotaFlightKey(target));
    if (verified && !placeholder && target.owner.kind === 'runtime') {
      const siblings = await findVerifiedPoolSiblings(
        this.options.deviceId,
        target,
        this.options.service.quotaBindings(),
        (s, o, sc) => this.isUnverifiedScope(s, o, sc),
        signal,
      );
      if (siblings.length > 0) {
        const resolved = resolveSharedCachedView(
          target,
          capabilities,
          binding.label,
          valid,
          siblings,
          this.options.store,
        );
        valid = resolved.view;
        nextRefreshAt = resolved.nextRefreshAt;
      }
    }
    const current: QuotaReadResult = valid?.current ?? {
      kind: 'unavailable',
      reason: 'not-observed',
    };
    const snapshot = current.kind === 'available' ? current.snapshot : valid?.lastSnapshot;
    // Any unverified observation (including historical available/failed/not-observed states)
    // projects canonically as `scope-unverified` so detached/cold channels never rejoin a pool.
    const displayedCurrent: QuotaReadResult =
      !verified &&
      (current.kind === 'available' ||
        current.kind === 'failed' ||
        (current.kind === 'unavailable' && current.reason === 'not-observed'))
        ? { kind: 'unavailable', reason: 'scope-unverified' }
        : current;
    return {
      target,
      capabilities,
      current: displayedCurrent,
      ...(snapshot && { lastSnapshot: snapshot }),
      freshness:
        displayedCurrent.kind === 'available' &&
        snapshotFresh(displayedCurrent.snapshot, this.now(), this.ttl)
          ? 'fresh'
          : 'stale',
      connectivity: 'online',
      ...(valid?.fetchedAt && { fetchedAt: valid.fetchedAt }),
      ...(nextRefreshAt && { nextRefreshAt }),
    };
  }
  /**
   * Passive merges preserve the durable active-failure outcome and can reattach
   * a historical `failed` to the synthetic placeholder. The read boundary must
   * still present the canonical establishment state; real scopes are untouched.
   */
  private canonicalizePlaceholderFailure(
    source: string,
    owner: QuotaOwner,
    view: QuotaView,
  ): QuotaView {
    if (view.current.kind === 'failed' && this.isUnverifiedScope(source, owner, view.target))
      return {
        ...view,
        current: { kind: 'unavailable', reason: 'scope-unverified' },
        freshness: 'stale',
      };
    return view;
  }
  async list(options?: QuotaListOptions): Promise<QuotaView[]> {
    const budgetMs =
      options?.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : undefined;
    const listSignal =
      options?.signal && budgetMs !== undefined
        ? AbortSignal.any([options.signal, AbortSignal.timeout(budgetMs)])
        : options?.signal
          ? options.signal
          : budgetMs !== undefined
            ? AbortSignal.timeout(budgetMs)
            : undefined;
    listSignal?.throwIfAborted();

    const tasks: Array<{ sourceBindingId: string; owner: QuotaOwner }> = [];
    for (const binding of this.options.service.quotaBindings()) {
      const owners: QuotaOwner[] = [
        { kind: 'runtime', agent: binding.agent },
        ...this.options.providers
          .list()
          .filter((p) => p.mode === 'proxy' && (!p.agents || p.agents.includes(binding.agent)))
          .map((p) => ({ kind: 'provider' as const, providerId: p.id })),
      ];
      for (const owner of owners) {
        tasks.push({ sourceBindingId: binding.sourceBindingId, owner });
      }
    }
    if (tasks.length === 0) return [];

    // Bounded concurrent fan-out sharing one deadline signal so multi-binding lists finish
    // within the caller's budget and cancel all in-flight reads together on timeout/abort.
    const results = new Array<QuotaView>(tasks.length);
    const concurrency = Math.min(4, tasks.length);
    let nextIdx = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          listSignal?.throwIfAborted();
          const idx = nextIdx++;
          if (idx >= tasks.length) break;
          const task = tasks[idx]!;
          results[idx] = await this.read(task.sourceBindingId, task.owner, {
            mode: 'cached',
            ...(listSignal && { signal: listSignal }),
          });
        }
      }),
    );
    return results;
  }
  private fencedView(view: QuotaView, expected: LocalQuotaScope | undefined): QuotaView {
    if (
      !expected ||
      // The canonical placeholder is establishment intent, not an account
      // authorization: a successful read is allowed to replace it.
      this.isUnverifiedScope(view.target.sourceBindingId, view.target.owner, expected)
    )
      return view;
    if (
      expected.quotaScopeId === view.target.quotaScopeId &&
      expected.accountGeneration === view.target.accountGeneration
    )
      return view;
    return {
      target: { ...view.target, ...expected },
      capabilities: view.capabilities,
      current: { kind: 'unavailable', reason: 'scope-unverified' },
      freshness: 'stale',
      connectivity: view.connectivity,
    };
  }
  private async commitPassive(
    source: string,
    owner: QuotaOwner,
    view: QuotaView,
    signal?: AbortSignal,
  ): Promise<QuotaView> {
    const current = await this.target(source, owner, signal);
    if (!sameTarget(current, view.target)) return this.cached(current, signal);
    return this.options.store.writePassive(
      quotaRecordKey(source, owner),
      view,
      quotaFlightKey(view.target),
      this.now(),
      this.ttl,
    );
  }
  async read(source: string, owner: QuotaOwner, readOptions: QuotaReadOptions): Promise<QuotaView> {
    readOptions.signal?.throwIfAborted();
    const target = await this.target(source, owner, readOptions.signal);
    if (readOptions.mode === 'cached') {
      let view = await this.cached(target, readOptions.signal);
      const binding = this.binding(source, owner);
      const capabilities =
        owner.kind === 'runtime'
          ? binding.quotaCapabilities
          : this.options.providers.capabilities(owner.providerId);
      if (capabilities.passive) {
        const signal = readOptions.signal
          ? AbortSignal.any([readOptions.signal, AbortSignal.timeout(this.timeout)])
          : AbortSignal.timeout(this.timeout);
        try {
          view = await readPassiveQuotaObservation(
            view,
            () =>
              abortable(
                owner.kind === 'runtime'
                  ? binding.readQuota({ mode: 'cached', signal })
                  : this.options.providers.read(owner.providerId, source, {
                      mode: 'cached',
                      signal,
                    }),
                signal,
              ),
            () =>
              abortable(
                owner.kind === 'runtime'
                  ? binding.quotaScope()
                  : this.options.providers.scope(owner.providerId, source),
                signal,
              ),
            this.now(),
            this.ttl,
            (target) => this.options.store.activeFailure(quotaFlightKey(target)),
            () => this.target(source, owner, signal).then((target) => this.cached(target, signal)),
          );
          view = await this.commitPassive(source, owner, view, signal);
        } catch (error) {
          const code =
            error instanceof PierError && error.code === 'quota_protocol_error'
              ? 'protocol-error'
              : signal.aborted
                ? 'timeout'
                : 'upstream-error';
          this.options.diagnostic?.({
            source: sanitizeDiagnosticSource(
              owner.kind === 'provider' ? 'provider' : binding.agent,
            ),
            operationId: randomUUID(),
            code,
            stage: 'passive',
            ...extractSafeQuotaError(error),
          });
          view = {
            ...view,
            current:
              this.options.store.activeFailure(quotaFlightKey(view.target)) &&
              view.current.kind === 'failed'
                ? view.current
                : { kind: 'failed', code },
            freshness: 'stale',
          };
          readOptions.signal?.throwIfAborted();
          view = await this.commitPassive(source, owner, view);
          readOptions.signal?.throwIfAborted();
        }
      }
      view = this.canonicalizePlaceholderFailure(source, owner, view);
      if (
        view.current.kind === 'unavailable' &&
        (view.current.reason === 'not-observed' || view.current.reason === 'scope-unverified') &&
        !capabilities.passive &&
        capabilities.active === 'unsupported'
      )
        view.current = { kind: 'unavailable', reason: 'unsupported' };
      return view;
    }
    if (readOptions.expectedScope) {
      quotaScopeSchema.parse(readOptions.expectedScope);
      // The canonical placeholder carries no account identity; a stale mirror
      // may still send it as expectedScope. Treat it as establishment intent,
      // not as an authorization fence, and let the live-scope proof decide.
      const placeholderExpected = this.isUnverifiedScope(source, owner, readOptions.expectedScope);
      if (
        !placeholderExpected &&
        (readOptions.expectedScope.quotaScopeId !== target.quotaScopeId ||
          readOptions.expectedScope.accountGeneration !== target.accountGeneration)
      )
        return this.fencedView(
          {
            target,
            capabilities: this.capabilities(target),
            current: { kind: 'unavailable', reason: 'scope-unverified' },
            freshness: 'stale',
            connectivity: 'online',
          },
          readOptions.expectedScope,
        );
    }
    const flightKey = quotaFlightKey(target);
    const refreshBinding = this.binding(source, owner);
    const isVerifiedRuntimePool = await isVerifiedRuntimeScope(
      refreshBinding,
      target,
      (s, o, sc) => this.isUnverifiedScope(s, o, sc),
      readOptions.signal,
    );
    const existing = this.inFlight.get(flightKey);
    if (existing) {
      const result = readOptions.signal
        ? await abortable(existing, readOptions.signal)
        : await existing;
      return this.fencedView(result, readOptions.expectedScope);
    }
    const poolKey = isVerifiedRuntimePool ? sharedPoolFlightKey(target) : undefined;
    const existingPool = poolKey ? this.poolInFlight.get(poolKey) : undefined;
    if (existingPool) {
      // Wait abortably for the in-flight leader without cancelling it; propagate errors explicitly.
      const leaderView = readOptions.signal
        ? await abortable(existingPool, readOptions.signal)
        : await existingPool;
      const projected = await projectPoolLeaderResult({
        target,
        binding: refreshBinding,
        leaderView,
        store: this.options.store,
        signal: readOptions.signal,
      });
      return this.fencedView(projected, readOptions.expectedScope);
    }
    const work = this.refresh(target, readOptions);
    this.inFlight.set(flightKey, work);
    if (poolKey) this.poolInFlight.set(poolKey, work);
    try {
      return this.fencedView(await work, readOptions.expectedScope);
    } finally {
      this.inFlight.delete(flightKey);
      if (poolKey && this.poolInFlight.get(poolKey) === work) this.poolInFlight.delete(poolKey);
    }
  }
  private async refresh(target: QuotaTarget, readOptions: QuotaReadOptions): Promise<QuotaView> {
    const key = quotaRecordKey(target.sourceBindingId, target.owner);
    const flightKey = quotaFlightKey(target);
    const binding = this.binding(target.sourceBindingId, target.owner);
    // Only a fresh logout probe can block the read. Some runtimes prove identity during refresh.
    const detachBefore = this.options.store.detachedProbeSeq(target.sourceBindingId, target.owner);
    const preLive = await this.liveScopeOf(
      target.sourceBindingId,
      target.owner,
      readOptions.signal,
    );
    const detachAfter = this.options.store.detachedProbeSeq(target.sourceBindingId, target.owner);
    if (
      !preLive &&
      detachAfter !== undefined &&
      (detachBefore === undefined || detachAfter !== detachBefore)
    ) {
      return {
        target,
        capabilities: this.capabilities(target),
        current: { kind: 'unavailable', reason: 'scope-unverified' },
        freshness: 'stale',
        connectivity: 'online',
      };
    }
    const reserveKeys = await buildPoolReserveKeys({
      deviceId: this.options.deviceId,
      target,
      binding,
      bindings: this.options.service.quotaBindings(),
      isUnverifiedScope: (s, o, sc) => this.isUnverifiedScope(s, o, sc),
      signal: readOptions.signal,
    });
    if (!this.options.store.reserveAll(reserveKeys, this.now(), this.cooldown))
      return this.cached(target, readOptions.signal);
    const previous = await this.cached(target, readOptions.signal);
    const timeoutSignal = AbortSignal.timeout(this.timeout);
    const signal = readOptions.signal
      ? AbortSignal.any([readOptions.signal, timeoutSignal])
      : timeoutSignal;
    const operationId = randomUUID();
    let current: QuotaReadResult;
    let effectiveTarget = target;
    let failureDiagnostics: Pick<QuotaDiagnosticFields, 'errorName' | 'errorCode'> | undefined;
    try {
      const operation =
        target.owner.kind === 'runtime'
          ? binding.readQuota({ mode: 'refresh', signal })
          : this.options.providers.read(target.owner.providerId, target.sourceBindingId, {
              mode: 'refresh',
              signal,
            });
      const raw = await abortable(operation, signal);
      if (Buffer.byteLength(JSON.stringify(raw)) > 64 * 1024)
        throw new PierError('quota_protocol_error', 'Quota response too large', 502);
      const result = localQuotaReadSchema.safeParse(raw);
      if (!result.success) {
        current = { kind: 'failed', code: 'protocol-error' };
        failureDiagnostics = {
          errorName: 'ValidationError',
          errorCode: 'schema_validation_failed',
        };
      } else if (result.data.kind === 'available') {
        const { scope, ...snapshot } = result.data.snapshot;
        const liveScope = await this.liveScopeOf(target.sourceBindingId, target.owner, signal);
        const expectedIsPlaceholder =
          readOptions.expectedScope !== undefined &&
          this.isUnverifiedScope(target.sourceBindingId, target.owner, readOptions.expectedScope);
        const expectedMismatch =
          readOptions.expectedScope !== undefined &&
          !expectedIsPlaceholder &&
          (readOptions.expectedScope.quotaScopeId !== scope.quotaScopeId ||
            readOptions.expectedScope.accountGeneration !== scope.accountGeneration);
        if (
          expectedMismatch ||
          !liveScope ||
          this.options.store.isScopeDetached(scope) ||
          scope.quotaScopeId !== liveScope.quotaScopeId ||
          scope.accountGeneration !== liveScope.accountGeneration
        )
          current = { kind: 'unavailable', reason: 'scope-unverified' };
        else {
          effectiveTarget = { ...target, ...scope };
          current = {
            kind: 'available',
            snapshot: mergeSnapshot(previous.lastSnapshot, {
              ...snapshot,
              target: effectiveTarget,
            }),
          };
        }
      } else current = result.data;
    } catch (error) {
      failureDiagnostics = extractSafeQuotaError(error);
      current = {
        kind: 'failed',
        code: timeoutSignal.aborted
          ? 'timeout'
          : error instanceof PierError && error.code === 'quota_protocol_error'
            ? 'protocol-error'
            : 'upstream-error',
      };
    }
    if (current.kind === 'failed') {
      this.options.diagnostic?.({
        source: sanitizeDiagnosticSource(
          target.owner.kind === 'provider' ? 'provider' : binding.agent,
        ),
        operationId,
        code: current.code,
        stage: 'refresh',
        ...failureDiagnostics,
      });
    }
    // Only apply the caller's external deadline signal to post-read probes while it is still live:
    // if the caller already aborted during `readQuota`, let the local failure/cooldown commit
    // finish cleanly under `timeoutSignal` before rethrowing `readOptions.signal.reason`.
    const liveCallerSignal =
      readOptions.signal && !readOptions.signal.aborted ? readOptions.signal : undefined;
    const postLiveSignal =
      liveCallerSignal && !timeoutSignal.aborted
        ? AbortSignal.any([liveCallerSignal, timeoutSignal])
        : liveCallerSignal
          ? liveCallerSignal
          : timeoutSignal.aborted
            ? undefined
            : timeoutSignal;
    let postLiveAborted = false;
    const postLive = await this.liveScopeOf(
      target.sourceBindingId,
      target.owner,
      postLiveSignal,
    ).catch(() => {
      if (postLiveSignal?.aborted) {
        postLiveAborted = true;
      }
      return undefined;
    });
    const detached =
      this.options.store.isScopeDetached(effectiveTarget) ||
      (!postLive && this.options.store.isBindingDetached(target.sourceBindingId, target.owner));
    // Distinguish a deadline/caller-aborted postLive probe from a genuine logout/account switch:
    // if `readQuota` already returned a confirmed failure (e.g. `rate-limited` with `retryAt`)
    // and the target was not detached, persist the failure cooldown & view on the reserved scope
    // before rethrowing the caller's abort so the rate limit is never lost.
    const persistFailedOnPostLiveAbort = postLiveAborted && current.kind === 'failed' && !detached;
    if (
      !persistFailedOnPostLiveAbort &&
      isRefreshCommitFenced({
        target,
        effectiveTarget,
        postLive,
        isCanonicalPlaceholder: this.isCanonicalPlaceholder(
          target.sourceBindingId,
          target.owner,
          target,
        ),
        store: this.options.store,
      })
    ) {
      readOptions.signal?.throwIfAborted();
      const retainedSnapshot =
        !detached && sameTarget(effectiveTarget, previous.target)
          ? previous.lastSnapshot
          : undefined;
      return {
        target: effectiveTarget,
        capabilities: this.capabilities(effectiveTarget),
        current: { kind: 'unavailable', reason: 'scope-unverified' },
        ...(retainedSnapshot && { lastSnapshot: retainedSnapshot }),
        freshness: 'stale',
        connectivity: 'online',
      };
    }
    if (current.kind === 'failed' && current.retryAt) {
      this.options.store.deferAll(reserveKeys, current.retryAt);
    }
    const view = await commitActiveRefresh({
      deviceId: this.options.deviceId,
      key,
      initialFlightKey: flightKey,
      effectiveTarget,
      capabilities: this.capabilities(effectiveTarget),
      current,
      previous,
      now: this.now(),
      ttlMs: this.ttl,
      cooldownMs: this.cooldown,
      binding,
      bindings: this.options.service.quotaBindings(),
      store: this.options.store,
      isUnverifiedScope: (s, o, sc) => this.isUnverifiedScope(s, o, sc),
      skipSharedPoolSync: persistFailedOnPostLiveAbort,
      ...(liveCallerSignal
        ? { signal: liveCallerSignal }
        : timeoutSignal.aborted
          ? {}
          : { signal: timeoutSignal }),
    });
    readOptions.signal?.throwIfAborted();
    return view;
  }
  async attribution(sessionId: string): Promise<SessionQuotaAttribution> {
    const resolved = await this.options.service.quotaBindingFor(sessionId);
    let value: SessionQuotaAttribution;
    try {
      value = await resolveQuotaAttribution(
        sessionId,
        this.options.deviceId,
        resolved,
        this.options.providers,
      );
    } catch (error) {
      this.options.diagnostic?.({
        source: sanitizeDiagnosticSource(resolved.binding.agent),
        operationId: randomUUID(),
        code: 'attribution-source-unavailable',
        stage: 'attribution',
        ...extractSafeQuotaError(error),
      });
      value = {
        sessionId,
        deviceId: this.options.deviceId,
        sourceBindingId: resolved.binding.sourceBindingId,
        agent: resolved.binding.agent,
        observedAt: new Date(this.now()).toISOString(),
        channel: 'unknown',
        reason: 'source-unavailable',
      };
    }
    this.options.store.rememberProvenance(sessionId, value);
    return value;
  }
}
