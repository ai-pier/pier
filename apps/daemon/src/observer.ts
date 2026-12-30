import type { FastifyBaseLogger } from 'fastify';
import {
  PierError,
  normalizeSourceIssueSeverity,
  type NativeLiveText,
  type Session,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote } from './device-hub.ts';
import { persistedBrokerChanges } from './runtime-broker-proxy.ts';
import type { EventStorage, EventStoreInput } from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';

const catalogReconciliationInterval = 120_000;
const lockContentionBackoffMs = 150;
const liveTextScopeCooldownMs = 60_000;
const maxLiveTextScopeCooldowns = 512;

/** Reconcile independent native writers even when nobody has a browser tab open. */
export class NativeObserver {
  private readonly hints = new Set<string>();
  private readonly createdHints = new Set<string>();
  private readonly liveHints = new Map<string, 'session' | 'messages'>();
  private urgentHint = false;
  private lockBackoffUntil = 0;
  private initialReconcilePublished = false;
  private hintTimer?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private scheduledFor = 0;
  private scan?: Promise<void>;
  private observing?: Promise<() => void>;
  private closed = false;
  private catalogDue = 0;
  private readonly activeSourceIssues = new Map<string, { agent: string; code: string }>();
  private readonly liveTextScopeCooldown = new Map<
    string,
    { code: string; until: number; ownershipGeneration: number | undefined }
  >();
  private readonly store: EventStorage;
  private readonly service: PierService;
  private readonly log: FastifyBaseLogger;
  private readonly interval: number;
  constructor(
    store: EventStoreInput,
    service: PierService,
    log: FastifyBaseLogger,
    interval = 4000,
  ) {
    this.store = asEventStorage(store);
    this.service = service;
    this.log = log;
    this.interval = interval;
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
              this.store.queueNative(id, transition).catch((error) => {
                if (!this.closed) {
                  this.log.warn(
                    { session: id, code: failureCode(error) },
                    'pier.events.queue_failed',
                  );
                }
                throw error;
              }),
            );
          }
          const turnId = changedTurn ?? transition?.turnId;
          if (historyRewritten) {
            writes.push(
              this.store.queueHistory(id, '').catch((error) => {
                if (!this.closed) {
                  this.log.warn(
                    { session: id, code: failureCode(error) },
                    'pier.events.history_queue_failed',
                  );
                }
                throw error;
              }),
            );
          } else if (turnId) {
            writes.push(
              this.store.queueHistory(id, turnId).catch((error) => {
                if (!this.closed) {
                  this.log.warn(
                    { session: id, code: failureCode(error) },
                    'pier.events.history_queue_failed',
                  );
                }
                throw error;
              }),
            );
          }
        }
        this.hints.add(id);
        if (scope === 'session' || !this.liveHints.has(id)) this.liveHints.set(id, scope);
        if (!this.hintTimer) {
          this.hintTimer = setTimeout(() => {
            this.hintTimer = undefined;
            const hints = new Map(this.liveHints);
            this.liveHints.clear();
            void this.store.publishHints(hints).catch((error) => {
              if (!this.closed) {
                this.log.error({ code: failureCode(error) }, 'pier.events.hint_failed');
              }
            });
          }, 100);
          this.hintTimer.unref();
        }
        this.schedule(150);
        if (writes.length) {
          void Promise.all(writes).catch(() => {});
        }
      },
      (agent, error, sessionId) => {
        const code = failureCode(error);
        // A single observed session missing or outside visibility scope is not a
        // broken runtime subscription; keep it quiet at debug like collectSession().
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
    this.schedule(0);
  }
  /** Hint that a local session was just created or updated so the observer publishes it immediately. */
  hintSession(sessionId: string) {
    if (this.closed || !sessionId || parseRemote(sessionId)) return;
    this.liveTextScopeCooldown.delete(sessionId);
    this.hints.add(sessionId);
    this.createdHints.add(sessionId);
    this.urgentHint = true;
    const backoff = Math.max(0, this.lockBackoffUntil - Date.now());
    this.schedule(backoff);
  }
  private async recordText(id: string, sample: NativeLiveText) {
    const now = Date.now();
    const ownershipGeneration = this.service.ownershipGeneration;
    const cooled = this.liveTextScopeCooldown.get(id);
    if (cooled) {
      if (now < cooled.until && cooled.ownershipGeneration === ownershipGeneration) {
        return;
      }
      this.liveTextScopeCooldown.delete(id);
    }
    try {
      const source = await this.service.resolveObservedScope(id);
      if (!this.closed && this.service.visibleRecord(id, source.cwd))
        await this.store.nativeText(source, sample);
    } catch (error) {
      if (this.closed) return;
      const code = failureCode(error);
      if (code === 'ownership_changed' || code === 'session_not_found') {
        if (this.liveTextScopeCooldown.size >= maxLiveTextScopeCooldowns) {
          const oldest = this.liveTextScopeCooldown.keys().next().value;
          if (oldest !== undefined) this.liveTextScopeCooldown.delete(oldest);
        }
        this.liveTextScopeCooldown.set(id, {
          code,
          until: Date.now() + liveTextScopeCooldownMs,
          ownershipGeneration: this.service.ownershipGeneration,
        });
        this.log.debug(
          { session: id, turn: sample.turnId, item: sample.itemId, code },
          'pier.events.live_text_unavailable',
        );
        return;
      }
      this.log.warn(
        { session: id, turn: sample.turnId, item: sample.itemId, code },
        'pier.events.live_text_failed',
      );
    }
  }
  private schedule(delay: number) {
    if (this.closed || this.scan) return;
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
            let needsScan = this.hints.size > 0;
            if (!needsScan) {
              try {
                needsScan = await this.store.catalogNeedsScan();
              } catch {
                needsScan = false;
              }
            }
            const backoff = Math.max(0, this.lockBackoffUntil - Date.now());
            const delayMs =
              backoff > 0
                ? backoff
                : this.urgentHint
                  ? 0
                  : needsScan
                    ? 150
                    : Math.max(200, this.catalogDue - Date.now());
            this.schedule(delayMs);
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
      const hints = new Set(this.hints);
      const createdHints = new Set(this.createdHints);
      this.hints.clear();
      this.createdHints.clear();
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
        await this.store.publishNative();
      }
      const attempted = new Set<string>();
      const unknownHints: string[] = [];
      let hasUnknownHint = false;
      let forceReconcileHint = false;
      let hasExcludedHint = false;
      for (const id of hints) {
        if (this.closed) return;
        if (parseRemote(id)) continue;
        if (!(await this.store.known(id))) {
          if (!initialExcluded?.has(id)) unknownHints.push(id);
          continue;
        }
        attempted.add(id);
        await this.collectSession(id, catalogReady);
        if (this.service.hasPendingVisibilityExclusion(id)) hasExcludedHint = true;
      }
      for (const id of unknownHints) {
        if (this.closed) return;
        if (!catalogReady) {
          hasUnknownHint = true;
          if (createdHints.has(id) || !this.initialReconcilePublished) forceReconcileHint = true;
          continue;
        }
        const outcome = await this.upsertHintedSession(id);
        if (outcome === 'upserted') {
          attempted.add(id);
          await this.collectSession(id, catalogReady);
          if (this.service.hasPendingVisibilityExclusion(id)) hasExcludedHint = true;
        } else if (outcome === 'excluded') {
          // Confirmed excluded: skip collectSession (no 2nd lookup).
          // Only trigger reconcile purge if a stale visible entry was previously known in the store.
          attempted.add(id);
          if (await this.store.known(id)) {
            hasExcludedHint = true;
            forceReconcileHint = true;
          }
        } else if (outcome === 'stale') {
          if (this.service.hasPendingVisibilityExclusion(id)) hasExcludedHint = true;
          if (createdHints.has(id)) {
            hasUnknownHint = true;
            forceReconcileHint = true;
          }
        } else if (this.service.hasPendingVisibilityExclusion(id)) {
          attempted.add(id);
          if (await this.store.known(id)) {
            hasExcludedHint = true;
            forceReconcileHint = true;
          }
        } else {
          hasUnknownHint = true;
          if (createdHints.has(id)) forceReconcileHint = true;
        }
      }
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
      await this.store.publishNative();
      const pending = new Set(
        [...(await this.store.pending()), ...hints].filter(
          (id) => !parseRemote(id) && !attempted.has(id),
        ),
      );
      for (const id of pending) {
        if (this.closed) return;
        await this.collectSession(id, catalogReady);
      }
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
    const reconcile =
      options?.forceReconcile === true ||
      work.requested > work.completed ||
      Date.now() - work.reconciledAt >= catalogReconciliationInterval;
    const mode = reconcile ? 'reconcile' : 'indexed';
    const started = performance.now();
    const { list, excludedIds } = await this.service.localCatalogScan(mode);
    const scanDurationMs = Math.round(performance.now() - started);
    this.catalogDue = Date.now() + this.interval;
    const currentErrorIssues = new Set<string>();
    for (const issue of list.issues) {
      if (normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error') {
        const key = `${issue.agent}\0${issue.code}`;
        currentErrorIssues.add(key);
        if (!this.activeSourceIssues.has(key)) {
          this.activeSourceIssues.set(key, { agent: issue.agent, code: issue.code });
          this.log.warn(
            { agent: issue.agent, code: issue.code, mode, durationMs: scanDurationMs },
            'pier.events.source_unavailable',
          );
        } else {
          this.log.debug(
            { agent: issue.agent, code: issue.code, mode, durationMs: scanDurationMs },
            'pier.events.source_unavailable',
          );
        }
      } else {
        this.log.debug(
          { agent: issue.agent, code: issue.code, mode, durationMs: scanDurationMs },
          'pier.events.source_unavailable',
        );
      }
    }
    for (const [key, issue] of [...this.activeSourceIssues]) {
      if (currentErrorIssues.has(key)) continue;
      this.activeSourceIssues.delete(key);
      this.log.info?.(
        { agent: issue.agent, code: issue.code, mode, durationMs: scanDurationMs },
        'pier.events.source_recovered',
      );
    }
    await this.store.catalog(
      list,
      (id, cwd) => this.service.visibleRecord(id, cwd),
      this.service.agents,
      {
        mode,
        request: work.requested,
        ...(excludedIds.size > 0 && { excludedIds }),
        isRevoked: (id, cwd) => this.service.revokedRecord(id, cwd),
      },
    );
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
    if (
      fence &&
      typeof this.service.isVisibilityFenceValid === 'function' &&
      !this.service.isVisibilityFenceValid(fence, id, cwd)
    ) {
      return false;
    }
    return !this.service.hasPendingVisibilityExclusion(id) && this.service.visibleRecord(id, cwd);
  }
  private async upsertHintedSession(
    id: string,
  ): Promise<'upserted' | 'excluded' | 'stale' | 'missing'> {
    const hasStatusApi = typeof this.service.lookupSessionSummaryStatus === 'function';
    if (!hasStatusApi && typeof this.service.lookupSessionSummary !== 'function') {
      return 'missing';
    }
    try {
      const fence =
        typeof this.service.captureVisibilityFence === 'function'
          ? this.service.captureVisibilityFence(id)
          : undefined;
      const result = hasStatusApi
        ? await this.service.lookupSessionSummaryStatus(id)
        : await this.service
            .lookupSessionSummary(id)
            .then((session) =>
              session ? ({ status: 'found', session } as const) : ({ status: 'stale' } as const),
            );
      if (result.status !== 'found') return result.status;
      const { session } = result;
      if (this.closed) return 'upserted';
      // Zero-await write boundary right before upsertCatalogSession.
      if (
        (!this.service.ownershipEnabled && !this.isWriteFenceValid(fence, id, session.cwd)) ||
        this.service.hasPendingVisibilityExclusion(id) ||
        !this.service.visibleRecord(session.id, session.cwd)
      ) {
        return 'excluded';
      }
      await this.store.upsertCatalogSession(session);
      return 'upserted';
    } catch (error) {
      this.log.debug(
        { session: id, code: failureCode(error) },
        'pier.events.hint_lookup_unavailable',
      );
      return 'missing';
    }
  }
  private async collectSession(id: string, catalogReady = false) {
    try {
      const started = performance.now();
      const work = await this.store.historyWork(id);
      const fence =
        typeof this.service.captureVisibilityFence === 'function'
          ? this.service.captureVisibilityFence(id)
          : undefined;
      const { detail, history } = await this.service.readObserved(id, work);
      if (!this.isWriteFenceValid(fence, id, detail.session.cwd)) return;
      if (catalogReady) {
        const alreadyKnown = await this.store.known(id);
        // Zero-await boundary right before upsertCatalogSession after `await store.known(id)`.
        if (!this.isWriteFenceValid(fence, id, detail.session.cwd)) return;
        if (!alreadyKnown) {
          await this.store.upsertCatalogSession(detail.session);
          // Zero-await boundary right before store.detail after `await upsertCatalogSession`.
          if (!this.isWriteFenceValid(fence, id, detail.session.cwd)) return;
        }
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
    } catch (error) {
      this.log.debug({ session: id, code: failureCode(error) }, 'pier.events.session_unavailable');
    }
  }
  async close() {
    this.closed = true;
    this.liveTextScopeCooldown.clear();
    clearTimeout(this.timer);
    clearTimeout(this.hintTimer);
    const stop = await this.observing;
    stop?.();
    await this.scan;
  }
}
function failureCode(error: unknown) {
  return error instanceof PierError ? error.code : error instanceof Error ? error.name : 'unknown';
}
