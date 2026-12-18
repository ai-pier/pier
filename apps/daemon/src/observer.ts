import type { FastifyBaseLogger } from 'fastify';
import { PierError, type NativeLiveText, type Session } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote } from './device-hub.ts';
import type { EventStorage, EventStoreInput } from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';

const catalogReconciliationInterval = 120_000;

/** Reconcile independent native writers even when nobody has a browser tab open. */
export class NativeObserver {
  private readonly hints = new Set<string>();
  private readonly liveHints = new Map<string, 'session' | 'messages'>();
  private readonly scopeReads = new Map<string, Promise<Pick<Session, 'id' | 'cwd' | 'agent'>>>();
  private hintTimer?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private scheduledFor = 0;
  private scan?: Promise<void>;
  private observing?: Promise<() => void>;
  private closed = false;
  private catalogDue = 0;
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
      (id, { transition, scope, liveText, changedTurn, historyRewritten }) => {
        if (this.closed) return;
        if (liveText) {
          void this.recordText(id, liveText);
          return;
        }
        if (transition) {
          void this.store.queueNative(id, transition).catch((error) => {
            if (!this.closed) {
              this.log.warn({ session: id, code: failureCode(error) }, 'pier.events.queue_failed');
            }
          });
        }
        const turnId = changedTurn ?? transition?.turnId;
        if (historyRewritten) {
          void this.store.queueHistory(id, '').catch((error) => {
            if (!this.closed) {
              this.log.warn(
                { session: id, code: failureCode(error) },
                'pier.events.history_queue_failed',
              );
            }
          });
        } else if (turnId) {
          void this.store.queueHistory(id, turnId).catch((error) => {
            if (!this.closed) {
              this.log.warn(
                { session: id, code: failureCode(error) },
                'pier.events.history_queue_failed',
              );
            }
          });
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
      },
      (agent, error) =>
        this.log.warn({ agent, code: failureCode(error) }, 'pier.events.source_subscription'),
    );
    this.schedule(0);
  }
  wake() {
    this.schedule(0);
  }
  private async recordText(id: string, sample: NativeLiveText) {
    try {
      let source: Pick<Session, 'id' | 'cwd' | 'agent'> | undefined;
      {
        let read = this.scopeReads.get(id);
        if (!read) {
          read = this.service
            .authorize(id)
            .then(({ session, adapter }) => ({ id, cwd: session.cwd, agent: adapter.agent }))
            .finally(() => this.scopeReads.delete(id));
          this.scopeReads.set(id, read);
        }
        source = await read;
      }
      if (!this.closed && this.service.visibleRecord(id, source.cwd))
        await this.store.nativeText(source, sample);
    } catch (error) {
      if (!this.closed)
        this.log.warn(
          { session: id, turn: sample.turnId, item: sample.itemId, code: failureCode(error) },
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
            this.schedule(needsScan ? 150 : Math.max(200, this.catalogDue - Date.now()));
          })();
        });
    }, delay);
    this.timer.unref();
  }
  private async collect() {
    const locked = await this.store.withCollectorLock(async () => {
      const hints = new Set(this.hints);
      this.hints.clear();
      const initialWork = await this.store.catalogWork();
      const initialNow = Date.now();
      const initialDue =
        initialWork.requested > initialWork.completed ||
        initialNow - initialWork.reconciledAt >= catalogReconciliationInterval ||
        initialNow >= this.catalogDue;
      // Ownership inventory is a publication fence, not a later catalog clean-up.
      // Run it before publishing native updates whenever a catalog scan is actually due,
      // without forcing a full cross-source scan on every 150ms known-session hint.
      if (this.service.ownershipEnabled && initialDue) {
        await this.publishCatalog(initialWork);
      }
      // Known sessions can be refreshed without waiting for a full cross-source catalog.
      // A slow or disconnected source must not delay a different session's message hint.
      await this.store.publishNative();
      const attempted = new Set<string>();
      let hasUnknownHint = false;
      for (const id of hints) {
        if (this.closed) return;
        if (parseRemote(id)) continue;
        if (!(await this.store.known(id))) {
          hasUnknownHint = true;
          continue;
        }
        attempted.add(id);
        await this.collectSession(id);
      }
      const work = await this.store.catalogWork();
      const now = Date.now();
      const reconcile =
        work.requested > work.completed || now - work.reconciledAt >= catalogReconciliationInterval;
      if (
        hasUnknownHint ||
        (!this.service.ownershipEnabled && (reconcile || now >= this.catalogDue))
      )
        await this.publishCatalog(work);
      // Catalog discovery may have made queued transitions for a new session publishable.
      await this.store.publishNative();
      const pending = new Set(
        [...(await this.store.pending()), ...hints].filter(
          (id) => !parseRemote(id) && !attempted.has(id),
        ),
      );
      for (const id of pending) {
        if (this.closed) return;
        await this.collectSession(id);
      }
    });
    if (!locked.acquired) {
      this.catalogDue = Date.now() + this.interval;
    }
  }
  private async publishCatalog(work: {
    requested: number;
    completed: number;
    reconciledAt: number;
  }) {
    const reconcile =
      work.requested > work.completed ||
      Date.now() - work.reconciledAt >= catalogReconciliationInterval;
    const mode = reconcile ? 'reconcile' : 'indexed';
    const started = performance.now();
    const list = await this.service.localList(mode);
    this.catalogDue = Date.now() + this.interval;
    for (const issue of list.issues)
      this.log.debug({ agent: issue.agent, code: issue.code }, 'pier.events.source_unavailable');
    await this.store.catalog(
      list,
      (id, cwd) => this.service.visibleRecord(id, cwd),
      this.service.agents,
      { mode, request: work.requested },
    );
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
  }
  private async collectSession(id: string) {
    try {
      const started = performance.now();
      const work = await this.store.historyWork(id);
      const { detail, history } = await this.service.readObserved(id, work);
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
