import type { FastifyBaseLogger } from 'fastify';
import { PierError, type NativeLiveText } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote } from './device-hub.ts';
import { LiveTextScopeGate } from './live-text-scope-gate.ts';
import { getSharedObservationReadBudget } from './observation-budget/read-budget.ts';
import {
  lookupAndUpsertHintedSession,
  runObserverPendingBackfillPass,
  TieredPendingBackfill,
} from './observation-budget/tiered-backfill.ts';
import { CatalogCadenceController, LiveHintDispatcher } from './observer-catalog-cadence.ts';
import {
  DEFAULT_BACKFILL_YIELD_MS,
  DEFAULT_COLLECT_SESSION_TIMEOUT_MS,
  DEFAULT_MAX_HINTS_BUDGET_MS,
  DEFAULT_MAX_HINTS_PER_PASS,
  DEFAULT_MAX_PENDING_BACKFILL_MS,
  DEFAULT_MAX_PENDING_BACKFILL_PER_PASS,
  PendingBackfillScheduler,
  SourceIssueTracker,
  computeNextScanDelay,
  createHintPassBudget,
  drainPrioritizedHints,
  failureCode,
  raceWithTimeout,
  reconcileUnknownHints,
  runBoundedHintPass,
  runBoundedPostCatalogHints,
  type NativeObserverOptions,
} from './observer-backfill.ts';
import { persistedBrokerChanges } from './runtime-broker-proxy.ts';
import type { EventStorage, EventStoreInput } from './storage/event-types.ts';
import { partitionCatalogRestartIssues } from './storage/observation/restart-source-issues.ts';
import { asEventStorage } from './storage/sqlite.ts';

export type { NativeObserverOptions };

const catalogReconciliationInterval = 120_000;
const lockContentionBackoffMs = 150;

/** Reconcile independent native writers even when nobody has a browser tab open. */
export class NativeObserver {
  private readonly hints = new Set<string>();
  private readonly createdHints = new Set<string>();
  private readonly backfill = new PendingBackfillScheduler();
  private readonly tieredBackfill = new TieredPendingBackfill();
  private urgentHint = false;
  private nativePending = false;
  private hasRemainingBackfill = false;
  private backfillNextRetryAt?: number;
  private lockBackoffUntil = 0;
  private initialReconcilePublished = false;
  private timer?: NodeJS.Timeout;
  private scheduledFor = 0;
  private scan?: Promise<void>;
  private observing?: Promise<() => void>;
  private closed = false;
  private catalogDue = 0;
  private readonly cadence: CatalogCadenceController;
  private readonly liveHints: LiveHintDispatcher;
  private readonly sourceIssues = new SourceIssueTracker();
  private readonly liveTextScopeGate: LiveTextScopeGate;
  private readonly store: EventStorage;
  private readonly service: PierService;
  private readonly log: FastifyBaseLogger;
  private readonly interval: number;
  private readonly maxPendingPerPass: number;
  private readonly maxPendingBudgetMs: number;
  private readonly maxHintsPerPass: number;
  private readonly maxHintsBudgetMs: number;
  private readonly collectSessionTimeoutMs: number;
  private readonly backfillYieldMs: number;
  private readonly isShuttingDown?: () => boolean;
  constructor(
    store: EventStoreInput,
    service: PierService,
    log: FastifyBaseLogger,
    interval = 4000,
    options: NativeObserverOptions = {},
  ) {
    this.store = asEventStorage(store);
    this.service = service;
    this.log = log;
    this.interval = interval;
    this.cadence = new CatalogCadenceController({
      baseIntervalMs: interval,
      idleIntervalMs: options.idleCatalogIntervalMs,
      reconcileIntervalMs: catalogReconciliationInterval,
    });
    this.liveHints = new LiveHintDispatcher({
      publish: (hints) => this.store.publishHints(hints),
      onError: (error) => this.log.error({ code: failureCode(error) }, 'pier.events.hint_failed'),
      isClosed: () => this.closed,
    });
    this.maxPendingPerPass = Math.max(
      1,
      options.maxPendingPerPass ?? DEFAULT_MAX_PENDING_BACKFILL_PER_PASS,
    );
    this.maxPendingBudgetMs = Math.max(
      1,
      options.maxPendingBudgetMs ?? DEFAULT_MAX_PENDING_BACKFILL_MS,
    );
    this.maxHintsPerPass = Math.max(1, options.maxHintsPerPass ?? DEFAULT_MAX_HINTS_PER_PASS);
    this.maxHintsBudgetMs = Math.max(1, options.maxHintsBudgetMs ?? DEFAULT_MAX_HINTS_BUDGET_MS);
    this.collectSessionTimeoutMs = Math.max(
      1,
      options.collectSessionTimeoutMs ?? DEFAULT_COLLECT_SESSION_TIMEOUT_MS,
    );
    this.backfillYieldMs = Math.max(0, options.backfillYieldMs ?? DEFAULT_BACKFILL_YIELD_MS);
    this.isShuttingDown = options.isShuttingDown;
    this.liveTextScopeGate = new LiveTextScopeGate({
      service,
      log,
      isClosed: () => this.closed,
      failureCode,
    });
    this.store.configureSessionPublicationPolicy?.(
      (id, cwd) => !!parseRemote(id) || this.service.visibleRecord(id, cwd),
      () => this.service.ownershipGeneration,
    );
  }
  start() {
    this.observing = this.service.observe(
      (id, change) => {
        const { transition, scope, liveText, changedTurn, historyRewritten } = change;
        if (this.closed) return;
        if (liveText) {
          void this.recordText(id, liveText);
          return;
        }
        const alreadyPersisted = persistedBrokerChanges.has(change);
        const writes: Promise<unknown>[] = [];
        if (!alreadyPersisted) {
          if (transition) {
            writes.push(
              Promise.resolve(this.store.queueNative(id, transition)).then(
                () => {
                  if (!this.closed) {
                    this.nativePending = true;
                    this.schedule(0);
                  }
                },
                (error) => {
                  if (!this.closed) {
                    this.log.warn(
                      { session: id, code: failureCode(error) },
                      'pier.events.queue_failed',
                    );
                  }
                  throw error;
                },
              ),
            );
          }
          const queueHistoryErr = (error: unknown) => {
            if (!this.closed) {
              this.log.warn(
                { session: id, code: failureCode(error) },
                'pier.events.history_queue_failed',
              );
            }
            throw error;
          };
          const turnId = changedTurn ?? transition?.turnId;
          if (historyRewritten) {
            writes.push(this.store.queueHistory(id, '').catch(queueHistoryErr));
          } else if (turnId) {
            writes.push(this.store.queueHistory(id, turnId).catch(queueHistoryErr));
          }
        }
        this.cadence.markActive();
        this.backfill.clearFailure(id);
        this.tieredBackfill.clearFailure(id);
        this.hints.add(id);
        if (transition && alreadyPersisted) {
          this.nativePending = true;
        }
        this.liveHints.enqueue(id, scope);
        this.schedule(transition ? 0 : 150);
        if (writes.length) {
          void Promise.allSettled(writes);
        }
      },
      (agent, error, sessionId) => {
        const code = failureCode(error);
        // A single observed session missing or outside visibility scope is quiet at debug.
        if (sessionId && code === 'session_not_found') {
          this.log.debug({ agent, session: sessionId, code }, 'pier.events.session_unavailable');
          return;
        }
        this.log.warn(
          { agent, ...(sessionId && { session: sessionId }), code },
          'pier.events.source_subscription',
        );
      },
    );
    this.schedule(0);
  }
  wake() {
    this.cadence.markActive();
    this.schedule(0);
  }
  /** Hint that a local session was just created or updated so the observer publishes it immediately. */
  hintSession(sessionId: string) {
    if (this.closed || !sessionId || parseRemote(sessionId)) return;
    this.cadence.markActive();
    this.liveTextScopeGate.invalidate(sessionId);
    this.backfill.clearFailure(sessionId);
    this.tieredBackfill.clearFailure(sessionId);
    this.hints.add(sessionId);
    this.createdHints.add(sessionId);
    this.urgentHint = true;
    const backoff = Math.max(0, this.lockBackoffUntil - Date.now());
    this.schedule(backoff);
  }
  private async recordText(id: string, sample: NativeLiveText) {
    const resolved = await this.liveTextScopeGate.resolve(id, sample);
    if (!resolved.ok || this.closed) return;
    try {
      if (this.service.visibleRecord(id, resolved.source.cwd)) {
        await this.store.nativeText(resolved.source, sample);
      }
    } catch (error) {
      if (this.closed) return;
      this.log.warn(
        { session: id, turn: sample.turnId, item: sample.itemId, code: failureCode(error) },
        'pier.events.live_text_failed',
      );
    }
  }
  private isStopping(): boolean {
    return this.closed || Boolean(this.isShuttingDown?.());
  }
  /** Synchronously freeze new observer scans and catalog writes before transport/broker detach. */
  beginShutdown() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  private schedule(delay: number) {
    if (this.isStopping() || this.scan) return;
    // A burst of native frames gets one bounded, trailing snapshot. Never postpone a scheduled read.
    const at = Date.now() + delay;
    if (this.timer && this.scheduledFor <= at) return;
    clearTimeout(this.timer);
    this.scheduledFor = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.scan = this.collect()
        .catch((error) => this.log.error({ code: failureCode(error) }, 'pier.events.scan_failed'))
        .finally(() => {
          this.scan = undefined;
          void (async () => {
            if (this.closed) return;
            let needsScan = this.hints.size > 0 || this.nativePending;
            if (!needsScan) {
              try {
                needsScan = await this.store.catalogNeedsScan();
              } catch (error) {
                this.log.debug(
                  { code: failureCode(error) },
                  'pier.events.catalog_needs_scan_failed',
                );
                needsScan = false;
              }
            }
            this.schedule(
              computeNextScanDelay({
                now: Date.now(),
                lockBackoffUntil: this.lockBackoffUntil,
                urgentHint: this.urgentHint,
                nativePending: this.nativePending,
                needsScan,
                hasRemainingBackfill: this.hasRemainingBackfill,
                backfillYieldMs: this.backfillYieldMs,
                catalogDue: this.catalogDue,
                backfillNextRetryAt: this.backfillNextRetryAt,
              }),
            );
          })();
        });
    }, delay);
    this.timer.unref();
  }
  private isCatalogReady(work: { reconciledAt: number }): boolean {
    return (
      this.initialReconcilePublished &&
      work.reconciledAt > 0 &&
      (typeof this.service.hasCompletedCatalogScan !== 'function' ||
        this.service.hasCompletedCatalogScan())
    );
  }
  private async collect() {
    const locked = await this.store.withCollectorLock(async () => {
      this.lockBackoffUntil = 0;
      const { orderedHints: hints, createdSnapshot: createdHints } = drainPrioritizedHints(
        this.hints,
        this.createdHints,
        this.maxHintsPerPass,
      );
      this.urgentHint = false;
      const initialWork = await this.store.catalogWork();
      const initialNow = Date.now();
      const needsInitialReconcileForHints =
        !this.initialReconcilePublished && createdHints.size > 0;
      const initialDue =
        needsInitialReconcileForHints ||
        initialWork.requested > initialWork.completed ||
        initialNow - initialWork.reconciledAt >= catalogReconciliationInterval ||
        initialNow >= this.catalogDue;
      // Cold-start full reconcile (when hints arrive before the first reconcile of this instance)
      // and ownership inventory are publication fences, not later clean-ups.
      // Normal warm restarts without created hints still reuse durable `reconciledAt` ('indexed').
      let initialExcluded: ReadonlySet<string> | undefined;
      let catalogRan = false;
      if (
        (needsInitialReconcileForHints ||
          initialWork.reconciledAt === 0 ||
          this.service.ownershipEnabled) &&
        initialDue
      ) {
        initialExcluded = await this.publishCatalog(initialWork, {
          forceReconcile: needsInitialReconcileForHints || initialWork.reconciledAt === 0,
        });
        catalogRan = true;
      }
      const postInitialWork = catalogRan ? await this.store.catalogWork() : initialWork;
      let catalogReady = this.isCatalogReady(postInitialWork);
      // When a catalog scan is already due (even with ownership disabled), defer publishNative
      // until after publishCatalog refreshes observed visibility/cwd so moved-out sessions
      // cannot leak queued transitions, while still letting known-session hints (which verify
      // live cwd via readObserved) complete before a slow catalog refresh blocks.
      if (!initialDue || catalogRan) {
        this.nativePending = false;
        await this.store.publishNative();
      }
      const canFlushNativeInline = () => !initialDue || catalogRan;
      const flushNativeInline = async () => {
        if (!this.nativePending || !canFlushNativeInline() || this.closed) return;
        this.nativePending = false;
        await this.store.publishNative();
      };
      const hintBudget = createHintPassBudget(this.maxHintsPerPass, this.maxHintsBudgetMs);
      const isRemote = (id: string) => Boolean(parseRemote(id));
      const hintPass = await runBoundedHintPass({
        orderedHints: hints,
        createdSnapshot: createdHints,
        hints: this.hints,
        createdHints: this.createdHints,
        budget: hintBudget,
        initialExcluded,
        isClosed: () => this.closed,
        isRemote,
        isKnown: (id) => this.store.known(id),
        collectOne: (id) => this.collectSession(id, catalogReady),
        hasPendingExclusion: (id) => this.service.hasPendingVisibilityExclusion(id),
        flushNativeInline,
      });
      if (hintPass.aborted) return;
      const { attempted, unknownHints } = hintPass;
      const unknownOutcome = await reconcileUnknownHints({
        unknownHints,
        createdSnapshot: createdHints,
        hints: this.hints,
        createdHints: this.createdHints,
        attempted,
        budget: hintBudget,
        catalogReady,
        initialReconcilePublished: this.initialReconcilePublished,
        initialHasExcluded: hintPass.hasExcludedHint,
        isClosed: () => this.closed,
        isRemote,
        isKnown: (id) => this.store.known(id),
        hasPendingExclusion: (id) => this.service.hasPendingVisibilityExclusion(id),
        upsertHintedSession: (id) => this.upsertHintedSession(id),
        collectOne: (id) => this.collectSession(id, catalogReady),
      });
      if (unknownOutcome.aborted) return;
      const { hasUnknownHint, forceReconcileHint, hasExcludedHint, postCatalogHints } =
        unknownOutcome;
      const work = await this.store.catalogWork();
      const now = Date.now();
      const newRequest = work.requested > work.completed;
      const dueAfterHints =
        newRequest ||
        now - work.reconciledAt >= catalogReconciliationInterval ||
        now >= this.catalogDue;
      if (
        hasUnknownHint ||
        hasExcludedHint ||
        newRequest ||
        (!catalogRan && (initialDue || dueAfterHints))
      ) {
        await this.publishCatalog(work, { forceReconcile: forceReconcileHint });
        catalogReady = this.isCatalogReady(await this.store.catalogWork());
      }
      // Catalog discovery may have made queued transitions for a new session publishable.
      this.nativePending = false;
      await this.store.publishNative();
      const flushNativePostCatalog = async () => {
        if (
          this.nativePending &&
          !this.closed &&
          (!this.service.ownershipEnabled || catalogReady)
        ) {
          this.nativePending = false;
          await this.store.publishNative();
        }
      };
      // Prioritize newly discovered live hints from this pass ahead of cold backfill.
      const postCatalogAborted = await runBoundedPostCatalogHints({
        postCatalogHints,
        createdSnapshot: createdHints,
        hints: this.hints,
        createdHints: this.createdHints,
        attempted,
        budget: hintBudget,
        isClosed: () => this.closed,
        isRemote,
        collectOne: (id) => this.collectSession(id, catalogReady),
        flushNative: flushNativePostCatalog,
      });
      if (postCatalogAborted) return;
      const backfillResult = await runObserverPendingBackfillPass({
        store: this.store,
        tiered: this.tieredBackfill,
        fallback: this.backfill,
        excluded: attempted,
        maxPerPass: this.maxPendingPerPass,
        maxBudgetMs: this.maxPendingBudgetMs,
        isClosed: () => this.closed,
        hasUrgentWork: () => this.nativePending || this.urgentHint || this.hints.size > 0,
        isRemote,
        collectOne: (id) => this.collectSession(id, catalogReady),
        flushNativeIfPending: flushNativePostCatalog,
        onLongFailing: (session, attempts, { code, nextRetryMs }) =>
          this.log.warn(
            { session, attempts, code, nextRetryMs },
            'pier.events.pending_backfill_repeated_failure',
          ),
      });
      this.hasRemainingBackfill = backfillResult.hasRemaining;
      this.backfillNextRetryAt = backfillResult.nextRetryAt;
    });
    if (!locked.acquired) {
      // Keep pending hints intact so nothing is lost while backing off cleanly instead of 0ms spinning.
      this.urgentHint = false;
      this.lockBackoffUntil = Date.now() + lockContentionBackoffMs;
      this.catalogDue = Date.now() + this.interval;
    }
  }
  private async publishCatalog(
    work: {
      requested: number;
      completed: number;
      reconciledAt: number;
    },
    options?: { forceReconcile?: boolean },
  ): Promise<ReadonlySet<string>> {
    if (this.isStopping()) return new Set();
    const reconcile =
      options?.forceReconcile === true ||
      work.requested > work.completed ||
      Date.now() - work.reconciledAt >= catalogReconciliationInterval;
    const mode = reconcile ? 'reconcile' : 'indexed';
    const started = performance.now();
    const revBefore = await this.store.directoryRevision();
    const { list, excludedIds } = await this.service.localCatalogScan(mode);
    if (this.isStopping()) return new Set();
    const scanDurationMs = Math.round(performance.now() - started);
    const { observedAgents, actionableIssues, allSuppressed, effectiveList } =
      partitionCatalogRestartIssues(list, this.service.agents);
    if (allSuppressed) {
      this.catalogDue = Date.now() + 250;
      return new Set();
    }
    this.sourceIssues.reconcile(actionableIssues, mode, scanDurationMs, this.log);
    await this.store.catalog(
      effectiveList,
      (id, cwd) => this.service.visibleRecord(id, cwd),
      observedAgents,
      {
        mode,
        request: work.requested,
        ...(excludedIds.size > 0 && { excludedIds }),
        isRevoked: (id, cwd) => this.service.revokedRecord(id, cwd),
      },
    );
    const revAfter = await this.store.directoryRevision();
    this.catalogDue =
      Date.now() +
      this.cadence.nextIntervalMs({
        hasActiveHints: this.hints.size > 0 || this.nativePending,
        hasRemainingBackfill: this.hasRemainingBackfill,
        hadCatalogChanges: revAfter !== revBefore || work.requested > work.completed,
        observerRegistered: this.observing !== undefined,
      });
    if (mode === 'reconcile') {
      this.initialReconcilePublished = true;
    }
    this.log.debug(
      {
        mode,
        durationMs: Math.round(performance.now() - started),
        sessions: list.sessions.length,
        issues: list.issues.length,
        requested: work.requested,
      },
      'pier.catalog.publish',
    );
    return excludedIds;
  }
  private isWriteFenceValid(
    fence: ReturnType<PierService['captureVisibilityFence']> | undefined,
    id: string,
    cwd: string,
  ): boolean {
    if (this.closed) return false;
    if (fence && this.service.isVisibilityFenceValid?.(fence, id, cwd) === false) return false;
    return !this.service.hasPendingVisibilityExclusion(id) && this.service.visibleRecord(id, cwd);
  }
  private upsertHintedSession(id: string) {
    return lookupAndUpsertHintedSession({
      id,
      service: this.service,
      store: this.store,
      isClosed: () => this.closed,
      isWriteFenceValid: (fence, sid, cwd) => this.isWriteFenceValid(fence, sid, cwd),
      onUnavailable: (error) =>
        this.log.debug(
          { session: id, code: failureCode(error) },
          'pier.events.hint_lookup_unavailable',
        ),
    });
  }
  private async collectSession(
    id: string,
    catalogReady = false,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    const fenceBlocked = () =>
      this.closed ? ({ ok: true } as const) : ({ ok: false, code: 'visibility_fence' } as const);
    try {
      const started = performance.now();
      const work = await this.store.historyWork(id);
      const fence = this.service.captureVisibilityFence?.(id);
      const readBudget = getSharedObservationReadBudget(this.service);
      const { detail, history } = await raceWithTimeout(
        readBudget.run('observer', () => this.service.readObserved(id, work), { priority: 10 }),
        this.collectSessionTimeoutMs,
        () => new PierError('observe_timeout', '观测读取会话超时', 504),
        (lateError) => {
          if (!this.closed) {
            this.log.debug(
              { session: id, code: failureCode(lateError) },
              'pier.events.session_late_error',
            );
          }
        },
      );
      if (!this.isWriteFenceValid(fence, id, detail.session.cwd)) return fenceBlocked();
      if (catalogReady && !(await this.store.known(id))) {
        await this.store.upsertCatalogSession(detail.session);
        if (!this.isWriteFenceValid(fence, id, detail.session.cwd)) return fenceBlocked();
      }
      await this.store.detail(detail, history, work);
      this.log.debug(
        {
          session: id,
          agent: detail.session.agent,
          durationMs: Math.round(performance.now() - started),
          turns: history?.turns.length,
          readTurns: history?.readTurns.length,
          messages: detail.messages.length,
        },
        'pier.events.observe',
      );
      return { ok: true };
    } catch (error) {
      const code = failureCode(error);
      this.log.debug({ session: id, code }, 'pier.events.session_unavailable');
      return { ok: false, code };
    }
  }
  async close() {
    this.closed = true;
    this.liveTextScopeGate.clear();
    this.liveHints.clear();
    this.backfill.clear();
    this.tieredBackfill.clear();
    this.sourceIssues.clear();
    clearTimeout(this.timer);
    const stop = await this.observing;
    stop?.();
    await this.scan;
    this.hints.clear();
    this.createdHints.clear();
  }
}
