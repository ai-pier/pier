import { randomUUID } from 'node:crypto';
import type { PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost, PluginEventBatch } from '@ai-pier/core/plugin';
import type { CaptainCaptureExclusions } from './capture-exclusions.ts';
import {
  CollectorEscalationHandler,
  type AttentionEscalationReconcileSummary,
} from './collector-escalation.ts';
import {
  CollectorHostReader,
  WATCHED_EVENT_TYPES,
  delegationTerminalStatus,
  extractAssistantTextForTurn,
  isOriginProgressSignalEvent,
  isRelevantCollectorEvent,
  isTurnOutcomeEvent,
  resolveDeferredChildSummary,
  resolveNonEscalationSourceTurnId,
  resolveTargetSessionId,
} from './collector-host-reads.ts';
import {
  archiveDeferredChildDigest,
  persistTriagedDecision,
  resolveTurnLineage,
} from './collector-lineage.ts';
import { isTransientCollectorError } from './escalation-card.ts';
import type { CaptainEventPublisher } from './events.ts';
import type { CaptainInboxReconciler } from './inbox-reconciliation.ts';
import { selectCaptainForUpstream } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';
import {
  evaluateL0HardGate,
  isEscalationEventType,
  runCaptainTriagePipeline,
} from './triage-pipeline.ts';

export type { AttentionEscalationReconcileSummary } from './collector-escalation.ts';

const COLLECTOR_CONSUMER_ID = 'upstream-collector';

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_INITIAL_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 4_000;
const DEFAULT_MAX_RESUBSCRIBE_CYCLES = 3;
const DEFAULT_RESUBSCRIBE_BASE_DELAY_MS = 2_000;
const DEFAULT_BOOT_READY_DELAY_MS = 0;

export interface CollectorRetryPolicy {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  maxResubscribeCycles?: number;
  resubscribeBaseDelayMs?: number;
  bootReadyDelayMs?: number;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class CaptainUpstreamCollector {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly exclusions: CaptainCaptureExclusions;
  private readonly events: CaptainEventPublisher;
  private readonly reconciler?: CaptainInboxReconciler;
  private readonly reader: CollectorHostReader;
  private readonly escalations: CollectorEscalationHandler;
  private readonly retry: Required<CollectorRetryPolicy>;
  private stopWatch?: () => void;
  private bootReadyTimer?: ReturnType<typeof setTimeout>;
  private bootReadyPromise?: Promise<void>;
  private resubscribeTimer?: ReturnType<typeof setTimeout>;
  private resubscribeAttempts = 0;
  private watchGeneration = 0;
  private closed = false;
  private abortController = new AbortController();

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    exclusions: CaptainCaptureExclusions;
    events: CaptainEventPublisher;
    reconciler?: CaptainInboxReconciler;
    retryPolicy?: CollectorRetryPolicy;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.exclusions = deps.exclusions;
    this.events = deps.events;
    this.reconciler = deps.reconciler;
    this.reader = new CollectorHostReader(deps.host, deps.store);
    this.escalations = new CollectorEscalationHandler({
      host: deps.host,
      store: deps.store,
      exclusions: deps.exclusions,
      events: deps.events,
      reader: this.reader,
      isClosed: () => this.closed,
    });
    this.retry = {
      maxRetries: Math.max(0, deps.retryPolicy?.maxRetries ?? DEFAULT_MAX_RETRIES),
      initialDelayMs: Math.max(1, deps.retryPolicy?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS),
      maxDelayMs: Math.max(1, deps.retryPolicy?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS),
      maxResubscribeCycles: Math.max(
        0,
        deps.retryPolicy?.maxResubscribeCycles ?? DEFAULT_MAX_RESUBSCRIBE_CYCLES,
      ),
      resubscribeBaseDelayMs: Math.max(
        1,
        deps.retryPolicy?.resubscribeBaseDelayMs ?? DEFAULT_RESUBSCRIBE_BASE_DELAY_MS,
      ),
      bootReadyDelayMs: Math.max(
        0,
        deps.retryPolicy?.bootReadyDelayMs ?? DEFAULT_BOOT_READY_DELAY_MS,
      ),
    };
  }

  async start(): Promise<void> {
    if (typeof this.host.watchEvents !== 'function') return;
    this.closed = false;
    this.abortController = new AbortController();
    this.resubscribeAttempts = 0;
    this.armBootReadyGate();
    await this.attachWatch();
  }

  close(): void {
    this.closed = true;
    this.watchGeneration += 1;
    if (this.bootReadyTimer !== undefined) {
      clearTimeout(this.bootReadyTimer);
      this.bootReadyTimer = undefined;
    }
    this.clearResubscribeTimer();
    this.abortController.abort();
    this.stopWatch?.();
    this.stopWatch = undefined;
  }

  private armBootReadyGate(): void {
    if (this.bootReadyTimer !== undefined) {
      clearTimeout(this.bootReadyTimer);
      this.bootReadyTimer = undefined;
    }
    const signal = this.abortController.signal;
    this.bootReadyPromise = new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const finish = () => {
        this.bootReadyTimer = undefined;
        signal.removeEventListener('abort', finish);
        resolve();
      };
      this.bootReadyTimer = setTimeout(finish, this.retry.bootReadyDelayMs);
      this.bootReadyTimer.unref?.();
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  private clearResubscribeTimer(): void {
    if (this.resubscribeTimer !== undefined) {
      clearTimeout(this.resubscribeTimer);
      this.resubscribeTimer = undefined;
    }
  }

  private async attachWatch(): Promise<void> {
    if (this.closed || typeof this.host.watchEvents !== 'function') return;
    const generation = ++this.watchGeneration;
    this.stopWatch?.();
    this.stopWatch = undefined;

    const workspaceId = this.host.workspace().id;
    const persisted = await this.store.getCursor(workspaceId, COLLECTOR_CONSUMER_ID);
    if (this.closed || generation !== this.watchGeneration) return;

    this.stopWatch = this.host.watchEvents(
      {
        types: WATCHED_EVENT_TYPES,
        ...(persisted && { after: { epoch: persisted.epoch, cursor: persisted.cursor } }),
      },
      async (batch) => this.consumeBatch(workspaceId, batch, generation),
    );
  }

  private scheduleWatchResubscribe(): void {
    if (this.closed || this.resubscribeTimer !== undefined) return;
    if (this.resubscribeAttempts >= this.retry.maxResubscribeCycles) return;
    this.resubscribeAttempts += 1;
    const delay = Math.min(
      this.retry.resubscribeBaseDelayMs * 2 ** (this.resubscribeAttempts - 1),
      this.retry.maxDelayMs * 4,
    );
    const timer = setTimeout(() => {
      if (this.resubscribeTimer === timer) {
        this.resubscribeTimer = undefined;
      }
      if (this.closed) return;
      void this.attachWatch().catch((error) => {
        console.warn(
          '[pier.captain] Collector watch resubscribe failed:',
          error instanceof Error ? error.message : String(error),
        );
      });
    }, delay);
    timer.unref?.();
    this.resubscribeTimer = timer;
  }

  private async runWithBoundedRetry<T>(
    label: string,
    operation: () => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.closed || this.abortController.signal.aborted) {
        return { aborted: true };
      }
      try {
        const value = await operation();
        return { aborted: false, value };
      } catch (error) {
        if (this.closed || this.abortController.signal.aborted) {
          return { aborted: true };
        }
        if (!isTransientCollectorError(error) || attempt >= this.retry.maxRetries) {
          throw error;
        }
        const delay = Math.min(this.retry.initialDelayMs * 2 ** attempt, this.retry.maxDelayMs);
        console.warn(
          `[pier.captain] Collector transient error (${label}); retrying in ${delay}ms (${attempt + 1}/${this.retry.maxRetries}):`,
          error instanceof Error ? error.message : String(error),
        );
        const continued = await sleepWithAbort(delay, this.abortController.signal);
        if (!continued || this.closed) {
          return { aborted: true };
        }
      }
    }
  }

  private async consumeBatch(
    workspaceId: string,
    batch: PluginEventBatch,
    generation: number,
  ): Promise<void> {
    if (this.bootReadyPromise) {
      await this.bootReadyPromise;
    }
    if (this.closed || generation !== this.watchGeneration) return;

    if (batch.reset) {
      const outcome = await this.runWithBoundedRetry('attention_reconcile_on_reset', () =>
        this.escalations.reconcileFromAttentionOnce(),
      );
      if (outcome.aborted || this.closed || generation !== this.watchGeneration) return;
      await this.store.saveCursor(workspaceId, COLLECTOR_CONSUMER_ID, batch.epoch, batch.cursor);
      this.resubscribeAttempts = 0;
      this.clearResubscribeTimer();
      return;
    }

    let lastCommittedCursor: number | undefined;
    for (const event of batch.events) {
      if (this.closed || generation !== this.watchGeneration) return;
      try {
        const outcome = await this.runWithBoundedRetry(`event:${event.type}:${event.cursor}`, () =>
          this.handleEvent(event),
        );
        if (outcome.aborted || this.closed || generation !== this.watchGeneration) return;
      } catch (error) {
        if (lastCommittedCursor !== undefined) {
          await this.store.saveCursor(
            workspaceId,
            COLLECTOR_CONSUMER_ID,
            batch.epoch,
            lastCommittedCursor,
          );
        }
        if (isTransientCollectorError(error)) {
          this.scheduleWatchResubscribe();
        }
        throw error;
      }
      lastCommittedCursor = event.cursor;
    }

    if (this.closed || generation !== this.watchGeneration) return;
    await this.store.saveCursor(workspaceId, COLLECTOR_CONSUMER_ID, batch.epoch, batch.cursor);
    this.resubscribeAttempts = 0;
    this.clearResubscribeTimer();
  }

  /**
   * Startup & journal-reset read-only `/api/attention` catch-up:
   * idempotently backfills L0 decision cards for live `needs-human` escalations
   * keyed by `escalation:<delegationId>:<rev>` so repeated restarts never duplicate cards.
   */
  async reconcilePendingEscalationsFromAttention(): Promise<AttentionEscalationReconcileSummary> {
    const outcome = await this.runWithBoundedRetry('startup_attention_reconcile', () =>
      this.escalations.reconcileFromAttentionOnce(),
    );
    if (outcome.aborted) {
      return { checked: 0, created: 0, skipped: 0 };
    }
    return outcome.value;
  }

  async handleEvent(event: PierEvent): Promise<void> {
    const terminalDelStatus = delegationTerminalStatus(event.type);
    if (terminalDelStatus) {
      const delegationId =
        (event.payload && typeof event.payload.delegationId === 'string'
          ? event.payload.delegationId
          : undefined) ?? event.resourceId;
      if (delegationId) {
        await this.reconciler?.resolveByDelegationTerminal(delegationId, terminalDelStatus);
      }
      return;
    }

    if (isOriginProgressSignalEvent(event)) {
      const originSessionId = event.sessionId?.trim();
      if (originSessionId) {
        await this.reconciler?.reconcileSessionOpenItems(originSessionId);
      }
      return;
    }

    if (!isRelevantCollectorEvent(event)) return;
    const sessionId = resolveTargetSessionId(event);
    if (!sessionId) return;

    const exclusion = await this.exclusions.isExcludedFromUpstreamCapture(sessionId);
    if (exclusion.excluded) return;

    if (typeof this.host.readSessionTopology !== 'function') return;

    const workspaceId = this.host.workspace().id;
    const byOwner = await this.reader.listCaptainsByOwner();
    if (!byOwner.size) return;

    const isEscalation = isEscalationEventType(event.type);
    const eventDelegationId =
      (event.payload && typeof event.payload.delegationId === 'string'
        ? event.payload.delegationId.trim()
        : undefined) || event.resourceId?.trim();
    const payloadMatterId =
      event.payload && typeof event.payload.matterId === 'string'
        ? event.payload.matterId.trim()
        : undefined;
    const payloadMatterTitle =
      event.payload && typeof event.payload.matterTitle === 'string'
        ? event.payload.matterTitle.trim()
        : undefined;
    const eventTurnId =
      event.turnId ||
      (event.payload && typeof event.payload.turnId === 'string'
        ? event.payload.turnId
        : undefined);

    for (const [ownerId, ownerCaptains] of byOwner) {
      const pref = await this.store.getPreference(workspaceId, ownerId);

      if (isEscalation) {
        await this.escalations.handleEventForOwner({
          event,
          sessionId,
          ownerId,
          ownerCaptains,
          defaultCaptainId: pref?.defaultCaptainId,
          eventDelegationId,
          payloadMatterId,
          payloadMatterTitle,
          eventTurnId,
        });
        continue;
      }

      const defaultCaptain = pref?.defaultCaptainId
        ? ownerCaptains.find((c) => c.id === pref.defaultCaptainId)
        : undefined;
      const baseSubject = await this.reader.resolveOwnerSubject(
        ownerId,
        defaultCaptain,
        ownerCaptains,
      );

      const ownerTopology = await this.reader.readOwnerTopology(baseSubject);
      if (!ownerTopology) continue;

      const topo = ownerTopology.get(sessionId);
      if (!topo || topo.role !== 'lead' || topo.isManagedChild || !topo.groupId) continue;

      const winner = selectCaptainForUpstream(
        ownerCaptains,
        pref?.defaultCaptainId,
        topo.groupId,
        topo.ancestorGroupIds ?? [],
      );
      if (!winner) continue;

      const winnerSubject = await this.reader.resolveOwnerSubject(ownerId, winner, ownerCaptains);
      if (!(await this.reader.canSubjectReadMatter(winnerSubject, topo.groupId))) continue;

      const detailRes = await this.reader.readAuthorizedSessionDetail(winnerSubject, sessionId, {
        allowUnavailable: false,
      });
      if (detailRes.status !== 'ok') continue;
      const detail = detailRes.detail;

      const isFailureEvent = event.type === 'turn.failed' || event.type === 'session.failed';
      const assistantText = extractAssistantTextForTurn(
        detail.messages,
        eventTurnId || detail.turns?.at(-1)?.id,
        isFailureEvent ? { strictTurn: true } : undefined,
      );
      const policies = await this.store.listTriagePolicies({
        ownerSubject: ownerId,
        captainId: winner.id,
        matterId: topo.groupId,
        includeGlobal: true,
      });

      const matterTitle = topo.groupTitle || topo.groupId;
      const sessionTitle = detail.session?.title || undefined;
      const ancestorGroupIds = topo.ancestorGroupIds ?? [];
      const lineage = await resolveTurnLineage({
        store: this.store,
        captainId: winner.id,
        sessionId,
        matterId: topo.groupId,
        ancestorGroupIds,
        ownerTopology,
        ownerCaptains,
        defaultCaptainId: pref?.defaultCaptainId,
        detail,
        event,
        eventTurnId,
        verifyActiveMatters: (ids) => this.reader.readActiveManagedMatters(winnerSubject, ids),
      });

      const sourceTurnId = resolveNonEscalationSourceTurnId(event, detail);
      const isTurnEvent = isTurnOutcomeEvent(event);

      // Entry-layer hierarchy gate: child matters defer ordinary turns and turn failures
      // to the nearest active co-managed parent lead; only physical human gates remain exempt.
      const l0Match = evaluateL0HardGate(event, detail);
      const isPhysicalHumanGate =
        l0Match?.sourceKind === 'approval' || l0Match?.sourceKind === 'input';
      if (lineage.activeParent.deferred && !isPhysicalHumanGate) {
        const isFailure = l0Match?.sourceKind === 'failed';
        const deferredSummary = resolveDeferredChildSummary({
          assistantText,
          isFailure,
          parentMatterTitle: lineage.activeParent.parentMatterTitle,
          failureDetail: event.lastFailure?.detail ?? detail.lastFailure?.detail,
        });
        if (deferredSummary) {
          await archiveDeferredChildDigest({
            store: this.store,
            events: this.events,
            captainId: winner.id,
            ownerId,
            matterId: topo.groupId,
            matterTitle,
            sessionId,
            sourceTurnId,
            summaryText: deferredSummary,
            parentMatterId: lineage.activeParent.parentMatterId,
            parentMatterTitle: lineage.activeParent.parentMatterTitle,
            parentLeadSessionId: lineage.activeParent.parentLeadSessionId,
            ...(isFailure && { needsLook: true }),
            onBeforeArchive: isTurnEvent
              ? async () => {
                  await this.reconciler?.supersedeOlderForSession({
                    captainId: winner.id,
                    sessionId,
                    excludeSourceTurnId: sourceTurnId,
                  });
                }
              : undefined,
          });
        } else if (isTurnEvent) {
          await this.reconciler?.supersedeOlderForSession({
            captainId: winner.id,
            sessionId,
            excludeSourceTurnId: sourceTurnId,
          });
        }
        continue;
      }

      const outcome = runCaptainTriagePipeline({
        event,
        captainId: winner.id,
        matterId: topo.groupId,
        matterTitle,
        sessionId,
        sessionTitle,
        assistantText,
        detail,
        policies,
        ...(lineage.isReplyEcho && { isReplyEcho: true }),
        ...(lineage.repliedQuestionFingerprint && {
          repliedQuestionFingerprint: lineage.repliedQuestionFingerprint,
        }),
        ...(lineage.hasManagedParentLead && { hasManagedParentLead: true }),
      });

      if (outcome.verdict === 'decision') {
        await persistTriagedDecision({
          store: this.store,
          events: this.events,
          reconciler: this.reconciler,
          captainId: winner.id,
          ownerId,
          matterId: topo.groupId,
          matterTitle,
          sessionId,
          sessionTitle,
          sourceTurnId,
          eventCursor: event.cursor,
          isTurnEvent,
          ancestorGroupIds,
          assistantText,
          lineage,
          outcome,
        });
        continue;
      }

      if (isTurnEvent) {
        await this.reconciler?.supersedeOlderForSession({
          captainId: winner.id,
          sessionId,
          excludeSourceTurnId: sourceTurnId,
        });
      }

      if (!assistantText.trim() && outcome.verdict === 'ignore' && !outcome.matchedPolicyId) {
        continue;
      }
      const { entry, created } = await this.store.createDigestEntry({
        id: randomUUID(),
        captainId: winner.id,
        ownerId,
        matterId: topo.groupId,
        matterTitle,
        sessionId,
        sourceTurnId,
        title: outcome.title,
        summary: outcome.summary,
        kind: outcome.kind,
        needsLook: outcome.needsLook,
      });

      if (created) {
        await this.events.emit({
          type: 'digest.ready',
          ownerId,
          resourceId: entry.id,
          sessionId,
          payload: {
            captainId: winner.id,
            digestEntryId: entry.id,
            matterId: topo.groupId,
            kind: entry.kind,
            needsLook: entry.needsLook,
          },
        });
      }
    }
  }
}
