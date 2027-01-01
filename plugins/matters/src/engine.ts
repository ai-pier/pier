import type { HumanSendLifecycleEvent, PluginOperationRecord } from '@ai-pier/core/plugin';
import { callback, delegationRearmMeta } from './callback-state.ts';
import { CallbackDelivery, resolveAnchoredReviewReply } from './callback-delivery.ts';
import {
  resolveUnconfirmedBackoffMs,
  UnconfirmedReconcileScheduler,
} from './callback-reconcile.ts';
import {
  CallbackFlushScheduler,
  groupPendingBySupervisor,
  resolveSupervisorBatchDelayMs,
} from './callback-batching.ts';
import {
  PierError,
  extractMentionDigest,
  type Activity,
  type PierEvent,
  type Receipt,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';
import {
  formatDelegationFailureSummary,
  isGenericFailureDigest,
  resolveActiveChildFailure,
} from './failure-format.ts';
import { DEFAULT_DIGEST_READ_CONCURRENCY, SessionReplies } from './session-replies.ts';
import { ChildReviews } from './child-reviews.ts';
import {
  blocksReview,
  isSupervisorBusy,
  isWaitingActivityState,
  waitingOnActors,
  isTerminalActivityState,
  eventActivityState,
} from './child-round.ts';
import { matterLimits, type DelegationInput, type MatterDelegation } from './model.ts';
import { buildEscalationPayload } from './store-logic.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MattersStoreLike } from './store-types.ts';
import { emitFollowup, emitTransition } from './events.ts';
import { StallWatchdog, advanceStallProgress, type StallProgressKind } from './stall-watchdog.ts';
import { MemberAnomalyNotifier } from './member-anomaly-notifier.ts';
import { ParentEscalationNotifier } from './parent-escalation-notifier.ts';
import { SupervisorRecovery } from './supervisor-recovery.ts';
import {
  backfillRearmedHumanInput,
  buildAutoIdleRollbackPatch,
  handleClosedDelegationHumanDelivered,
  rearmDelegationOnSend,
  type DelegationRearmGeneration,
  type DelegationRearmSenderKind,
} from './delegation-rearm.ts';

const HUMAN_SEND_BUSY_GRACE_MS = 1200;
const CALLBACK_BATCH_LIMIT = 32;
const TRANSIENT_WAKE_RETRY_LIMIT = 5;
const TRANSIENT_WAKE_BASE_DELAY_MS = 2000;
const TRANSIENT_WAKE_MAX_DELAY_MS = 16000;

export class RecursiveDelegationEngine {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly coalesceMs: number;
  private readonly transientRetryBaseMs: number;
  private readonly transientRetryMaxMs: number;
  private readonly transientRetryLimit: number;
  private readonly unconfirmedBackoffMs?: readonly number[];
  private readonly unconfirmedMaxWindowMs?: number;
  private readonly activityBySession = new Map<string, Activity>();
  private readonly failureBySession = new Map<string, SessionTurnFailure>();
  private readonly children: ChildReviews;
  private readonly replies: SessionReplies;
  private readonly sessionEventSeq = new Map<string, number>();
  private readonly flushScheduler: CallbackFlushScheduler;
  private readonly reconcileScheduler: UnconfirmedReconcileScheduler;
  // A timer that matures during a flush owes one more pass after it completes.
  private readonly flushing = new Map<string, boolean>();
  private readonly onCallbackReleased = (supervisor: string) =>
    this.scheduleCallbackFlush(supervisor);
  private readonly callbacks: CallbackDelivery;
  private readonly watchdog: StallWatchdog;
  private readonly memberAnomalyNotifier: MemberAnomalyNotifier;
  private readonly parentEscalationNotifier: ParentEscalationNotifier;
  private readonly supervisorRecovery: SupervisorRecovery;
  private readonly humanSendPendingSince = new Map<string, number>();
  private readonly humanDispatchMeta = new Map<string, { seq: number; textPreview: string }>();
  private readonly closeAbort = new AbortController();
  private readonly unsubscribeShutdownBegin?: () => void;
  private readonly unsubscribeOperationReconciled?: () => void;
  private eventQueue: Promise<void> = Promise.resolve();
  private draining = false;
  private closed = false;

  constructor(
    store: MattersStoreLike,
    host: PierPluginServerHost,
    options?: {
      coalesceMs?: number;
      transientRetryBaseMs?: number;
      transientRetryMaxMs?: number;
      transientRetryLimit?: number;
      stallEscalationAlerts?: number;
      supervisorRecoverySweepMs?: number;
      memberAnomalyDebounceMs?: number;
      parentEscalationDebounceMs?: number;
      unconfirmedBackoffMs?: readonly number[];
      unconfirmedMaxWindowMs?: number;
      now?: () => number;
      autoSubscribeHost?: boolean;
    },
  ) {
    this.store = store;
    this.host = host;
    this.coalesceMs = options?.coalesceMs ?? 800;
    this.transientRetryBaseMs = options?.transientRetryBaseMs ?? TRANSIENT_WAKE_BASE_DELAY_MS;
    this.transientRetryMaxMs = Math.max(
      this.transientRetryBaseMs,
      options?.transientRetryMaxMs ?? TRANSIENT_WAKE_MAX_DELAY_MS,
    );
    this.transientRetryLimit = options?.transientRetryLimit ?? TRANSIENT_WAKE_RETRY_LIMIT;
    this.unconfirmedBackoffMs = options?.unconfirmedBackoffMs;
    this.unconfirmedMaxWindowMs = options?.unconfirmedMaxWindowMs;
    this.flushScheduler = new CallbackFlushScheduler((supervisorSessionId) => {
      if (this.isStopping()) return;
      if (this.flushing.has(supervisorSessionId)) {
        this.flushing.set(supervisorSessionId, true);
        return;
      }
      void this.flushSupervisor(supervisorSessionId).catch((error) => {
        this.host.log('error', 'pier.matters.callback_flush_failed', {
          supervisorSessionId,
          code: error instanceof PierError ? error.code : 'flush_failed',
        });
      });
    });
    this.reconcileScheduler = new UnconfirmedReconcileScheduler((delegationId) => {
      if (this.isStopping()) return;
      void this.callbacks.reconcileDelegation(delegationId).catch((error) => {
        if (!this.isStopping()) {
          this.host.log('warn', 'pier.matters.unconfirmed_reconcile_failed', {
            delegationId,
            code: error instanceof PierError ? error.code : 'reconcile_failed',
          });
        }
      });
    });
    this.replies = new SessionReplies(store, host, () => this.isStopping());
    this.parentEscalationNotifier = new ParentEscalationNotifier(store, host, {
      debounceMs: options?.parentEscalationDebounceMs,
      getActivity: (id) => this.activityBySession.get(id),
      stopped: () => this.closed,
      isShuttingDown: () => this.isStopping(),
    });
    this.children = new ChildReviews(store, host, {
      read: (id, recentTurns) => this.replies.read(id, recentTurns),
      latest: (id) => this.activityBySession.get(id),
      schedule: (supervisor, opts) => this.scheduleCallbackFlush(supervisor, opts),
      onSystemEscalated: (delegation) => this.parentEscalationNotifier.observe(delegation),
      stopped: () => this.closed,
    });
    this.supervisorRecovery = new SupervisorRecovery(store, host, {
      stopped: () => this.isStopping(),
      scheduleImmediate: (supervisor) => this.scheduleFlush(supervisor, 0),
      sweepIntervalMs: options?.supervisorRecoverySweepMs,
    });
    this.callbacks = new CallbackDelivery(store, host, {
      retryLimit: this.transientRetryLimit,
      stopped: () => this.closed,
      isShuttingDown: () => this.isStopping(),
      blocked: (child) =>
        blocksReview(this.activityBySession.get(child)) ||
        this.humanSendGraceRemainingMs(child) > 0,
      schedule: (supervisor, attempt) =>
        this.scheduleFlush(
          supervisor,
          Math.min(
            this.transientRetryMaxMs,
            this.transientRetryBaseMs * 2 ** Math.min(Math.max(0, attempt - 1), 10),
          ),
        ),
      scheduleImmediate: (supervisor) => this.scheduleFlush(supervisor, 0),
      scheduleUnconfirmed: (delegationId, delayMs) => {
        if (!this.isStopping()) this.reconcileScheduler.schedule(delegationId, delayMs);
      },
      cancelUnconfirmed: (delegationId) => this.reconcileScheduler.cancel(delegationId),
      onSupervisorUnavailable: () => this.supervisorRecovery.arm(),
      onSystemEscalated: (delegation) => this.parentEscalationNotifier.observe(delegation),
      unconfirmedBackoffMs: this.unconfirmedBackoffMs,
      unconfirmedMaxWindowMs: this.unconfirmedMaxWindowMs,
      now: options?.now,
    });
    store.callbackReleases.on('released', this.onCallbackReleased);
    this.watchdog = new StallWatchdog(store, host, {
      readSession: (id, recentTurns) => this.replies.read(id, recentTurns),
      getActivity: (id) => this.activityBySession.get(id),
      scheduleSupervisorFlush: (supervisor, opts) => this.scheduleCallbackFlush(supervisor, opts),
      onSystemEscalated: (delegation) => this.parentEscalationNotifier.observe(delegation),
      stopped: () => this.isStopping(),
      defaultEscalationAlerts: options?.stallEscalationAlerts,
      now: options?.now,
    });
    this.memberAnomalyNotifier = new MemberAnomalyNotifier(store, host, {
      debounceMs: options?.memberAnomalyDebounceMs,
      getActivity: (id) => this.activityBySession.get(id),
      getCachedFailure: (id) => this.failureBySession.get(id),
      stopped: () => this.isStopping(),
    });
    if (options?.autoSubscribeHost !== false) {
      this.unsubscribeShutdownBegin = host.onShutdownBegin?.(() => this.beginShutdown());
      this.unsubscribeOperationReconciled = host.onOperationReconciled?.((record) => {
        void this.handleOperationReconciled(record);
      });
    }
  }

  private isStopping(): boolean {
    return this.closed || this.draining || Boolean(this.host.isShuttingDown?.());
  }

  /**
   * Enter graceful shutdown drain: stop scheduling new flushes/reconciles and abort
   * in-flight read-only digest reads immediately while keeping the store open so any
   * already-claimed transaction commits cleanly before `close()`.
   */
  beginShutdown(): void {
    if (this.draining) return;
    this.draining = true;
    this.closeAbort.abort();
    this.flushScheduler.clear();
    this.reconcileScheduler.clear();
    this.watchdog.close();
    this.memberAnomalyNotifier.close();
    this.supervisorRecovery.close();
    this.parentEscalationNotifier.beginShutdown();
  }

  async handleOperationReconciled(record: PluginOperationRecord): Promise<void> {
    if (this.isStopping() || !record.requestId || !record.sessionId) return;
    try {
      await this.callbacks.reconcileByOperation(record);
    } catch (error) {
      if (!this.isStopping()) {
        this.host.log('warn', 'pier.matters.operation_reconcile_failed', {
          supervisorSessionId: record.sessionId,
          requestId: record.requestId,
          code: error instanceof PierError ? error.code : 'reconcile_failed',
        });
      }
    }
  }

  private bumpSessionEventSeq(sessionId: string) {
    this.sessionEventSeq.set(sessionId, (this.sessionEventSeq.get(sessionId) ?? 0) + 1);
  }

  private humanSendGraceRemainingMs(sessionId: string): number {
    const since = this.humanSendPendingSince.get(sessionId);
    if (since === undefined) return 0;
    const remaining = HUMAN_SEND_BUSY_GRACE_MS - (Date.now() - since);
    if (remaining <= 0) {
      this.humanSendPendingSince.delete(sessionId);
      return 0;
    }
    return remaining;
  }

  private enqueueEventWork(
    work: () => Promise<void>,
    options?: { propagateError?: boolean },
  ): Promise<void> {
    const task = this.eventQueue.then(async () => {
      if (this.closed) return;
      await work();
    });
    // Keep the internal serial chain alive even if one event fails, while
    // optionally propagating the failure to callers that must withhold cursor commits.
    this.eventQueue = task.catch((error) => {
      if (!this.closed) {
        this.host.log('warn', 'pier.matters.engine_event_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    return options?.propagateError ? task : this.eventQueue;
  }

  close() {
    this.closed = true;
    this.draining = true;
    this.closeAbort.abort();
    this.unsubscribeShutdownBegin?.();
    this.unsubscribeOperationReconciled?.();
    this.store.callbackReleases.off('released', this.onCallbackReleased);
    this.flushScheduler.clear();
    this.reconcileScheduler.clear();
    this.watchdog.close();
    this.memberAnomalyNotifier.close();
    this.parentEscalationNotifier.close();
    this.supervisorRecovery.close();
    this.humanSendPendingSince.clear();
    this.humanDispatchMeta.clear();
    this.sessionEventSeq.clear();
    this.activityBySession.clear();
    this.failureBySession.clear();
  }

  observeParentEscalation(delegation: MatterDelegation) {
    if (this.isStopping()) return;
    this.parentEscalationNotifier.observe(delegation);
  }

  hasUnconfirmedReconcileTimers() {
    return this.reconcileScheduler.size() > 0;
  }

  hasParentEscalationTimers() {
    return this.parentEscalationNotifier.hasPendingTimers();
  }

  parentEscalationDeferredCount() {
    return this.parentEscalationNotifier.deferredCount();
  }

  armStallWatchdog() {
    this.watchdog.arm();
  }

  hasStallWatchdogTimer() {
    return this.watchdog.hasScheduledTimer();
  }

  hasSupervisorRecoveryTimer() {
    return this.supervisorRecovery.hasSweepTimer();
  }

  hasMemberAnomalyTimers() {
    return this.memberAnomalyNotifier.hasPendingTimers();
  }

  memberAnomalyDeferredCount() {
    return this.memberAnomalyNotifier.deferredCount();
  }

  async checkStallWatchdogNow() {
    await this.watchdog.checkDueNow();
  }

  async recordExternalProgress(
    childSessionId: string,
    kind: StallProgressKind = 'note',
    matterId?: string,
  ) {
    if (this.closed) return;
    const active = await this.store.listDelegations({
      ...(matterId && { matterId }),
      childSessionId,
      statuses: ['active'],
    });
    if (!active.length) return;
    const now = new Date().toISOString();
    for (const d of active) {
      await this.store.transitionDelegation(d.id, {
        expected: d,
        progressOnly: true,
        stallWatchdog: advanceStallProgress(d.stallWatchdog, now, kind),
      });
    }
    this.watchdog.arm();
  }

  /** Called right after dispatching a fresh child session so its first idle transition triggers review. */
  async markChildRunning(delegationId: string, childSessionId: string) {
    this.activityBySession.set(childSessionId, { state: 'running' });
    this.bumpSessionEventSeq(childSessionId);
    await this.store.transitionDelegation(delegationId, {
      status: 'active',
      lastChildActivity: 'running',
      pendingCallback: false,
    });
    this.watchdog.arm();
  }

  sessionEventSequence(sessionId: string): number {
    return this.sessionEventSeq.get(sessionId) ?? 0;
  }

  private autoRearmDeps() {
    return {
      store: this.store,
      host: this.host,
      sessionEventSequence: (id: string) => this.sessionEventSequence(id),
      getActivity: (id: string) => this.activityBySession.get(id),
      reconcileChild: (
        delegation: MatterDelegation,
        activity: Activity,
        event?: Parameters<ChildReviews['reconcile']>[2],
      ) => this.children.reconcile(delegation, activity, event),
      armWatchdog: () => this.watchdog.arm(),
      stopped: () => this.closed,
    };
  }

  async rearmDelegationAfterSend(params: {
    sessionId: string;
    matterId: string;
    requestId: string;
    seqBeforeSend: number;
    senderKind: DelegationRearmSenderKind;
    captured?: DelegationRearmGeneration;
  }): Promise<MatterDelegation | undefined> {
    if (this.closed) return undefined;
    let result: MatterDelegation | undefined;
    await this.enqueueEventWork(
      async () => {
        result = await rearmDelegationOnSend(this.autoRearmDeps(), params);
      },
      { propagateError: true },
    );
    return result;
  }

  /**
   * Reconcile child state after resolving an escalation by sending a decision message to the child.
   * Preserves synchronous failures/completions observed during send and guards active transitions
   * with `expected` so newer turn completions are never overwritten.
   */
  async observeEscalationResolvedChild(
    delegation: MatterDelegation,
    turnStatus: Receipt['turnStatus'] | undefined,
    seqBeforeSend: number,
    options?: { queued?: boolean; requestId?: string; turnId?: string },
  ): Promise<MatterDelegation> {
    if (this.closed) return delegation;
    const childId = delegation.childSessionId;
    const markRunningConditionally = async (): Promise<MatterDelegation> => {
      const updated = await this.store.transitionDelegation(delegation.id, {
        expected: delegation,
        status: 'active',
        lastChildActivity: 'running',
        pendingCallback: false,
      });
      if (updated) {
        this.activityBySession.set(childId, { state: 'running' });
        this.bumpSessionEventSeq(childId);
        return updated;
      }
      return (await this.store.getDelegation(delegation.id)) ?? delegation;
    };
    if (options?.queued && turnStatus !== 'failed') {
      return markRunningConditionally();
    }
    const observed = this.sessionEventSequence(childId) > seqBeforeSend;
    const activity =
      turnStatus === 'failed'
        ? { state: 'failed' as const }
        : observed
          ? this.activityBySession.get(childId)
          : undefined;
    if (activity?.state === 'waiting-approval') {
      return (await this.children.approval(delegation)) ?? delegation;
    }
    if (activity && isTerminalActivityState(activity.state)) {
      this.activityBySession.set(childId, activity);
      if (await this.store.hasOpenChildDelegations(childId)) {
        return (
          (await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            lastChildActivity: activity.state,
            pendingCallback: false,
          })) ?? delegation
        );
      }
      const terminalEvent =
        options?.requestId || options?.turnId
          ? {
              type:
                activity.state === 'failed'
                  ? ('turn.failed' as const)
                  : activity.state === 'interrupted'
                    ? ('turn.interrupted' as const)
                    : ('turn.completed' as const),
              ...(options.requestId && { requestId: options.requestId }),
              ...(options.turnId && { turnId: options.turnId }),
            }
          : undefined;
      return this.children.reconcile(delegation, activity, terminalEvent);
    }

    return markRunningConditionally();
  }

  /** Sync initial activity if a delegation is attached to an already-running child session. */
  async observeDelegationCreated(delegation: MatterDelegation) {
    const activity = this.activityBySession.get(delegation.childSessionId);
    if (waitingOnActors(activity)) {
      await this.children.wait(delegation);
      return;
    }
    const state = activity?.state;
    if (state === 'running' || state === 'waiting-approval') {
      await this.store.transitionDelegation(delegation.id, {
        expected: delegation,
        status: state === 'waiting-approval' ? 'waiting-approval' : 'active',
        lastChildActivity: state,
      });
    }
    this.watchdog.arm();
  }

  /** Reconcile child session activity when a paused or escalated delegation is resumed to active. */
  async observeDelegationResumed(
    previous: MatterDelegation,
    current: MatterDelegation,
  ): Promise<MatterDelegation> {
    if (this.closed || previous.status === 'active' || current.status !== 'active') {
      return current;
    }
    if (await this.store.hasOpenChildDelegations(current.childSessionId)) {
      return current;
    }

    const seqBeforeList = this.sessionEventSeq.get(current.childSessionId) ?? 0;
    let liveChild: Session | undefined;
    try {
      const list = await this.host.listSessions();
      liveChild = list.sessions.find((s) => s.id === current.childSessionId);
    } catch (error) {
      this.host.log('warn', 'pier.matters.catalog_unavailable', {
        sessionId: current.childSessionId,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
    }
    if (this.closed) return (await this.store.getDelegation(current.id)) ?? current;

    const latest = await this.store.getDelegation(current.id);
    if (!latest || latest.status !== 'active') {
      return latest ?? current;
    }
    if (await this.store.hasOpenChildDelegations(latest.childSessionId)) {
      return latest;
    }

    const seqAfterList = this.sessionEventSeq.get(latest.childSessionId) ?? 0;
    const activity =
      seqAfterList === seqBeforeList && liveChild && liveChild.activity.state !== 'unknown'
        ? liveChild.activity
        : this.activityBySession.get(latest.childSessionId);
    if (!activity) return latest;
    this.activityBySession.set(latest.childSessionId, activity);
    const childState = activity.state;
    if (waitingOnActors(activity)) return (await this.children.wait(latest)) ?? latest;
    if (childState === 'running' || childState === 'waiting-approval') {
      const nextStatus = childState === 'waiting-approval' ? 'waiting-approval' : 'active';
      if (latest.status !== nextStatus || latest.lastChildActivity !== childState) {
        return (
          (await this.store.transitionDelegation(latest.id, {
            expected: latest,
            status: nextStatus,
            lastChildActivity: childState,
          })) ?? latest
        );
      }
      return latest;
    }

    if (isTerminalActivityState(childState)) {
      const resumedFromSuspension =
        previous.status === 'paused-by-human' ||
        previous.status === 'needs-human' ||
        previous.status === 'waiting-approval';
      const hadChildWork =
        previous.lastChildActivity !== undefined ||
        latest.lastChildActivity !== undefined ||
        latest.inputRev > 1 ||
        previous.autoRounds > 0;
      if (!resumedFromSuspension || !hadChildWork) {
        return latest;
      }

      return this.children.reconcile(latest, activity);
    }

    return latest;
  }

  handleHumanSendLifecycle(event: HumanSendLifecycleEvent, recovering = false) {
    if (this.closed) return;
    const { sessionId } = event;
    const requestId = event.submissionId ?? event.requestId;
    const dispatchKey = `${sessionId}:${requestId}`;
    if (event.phase === 'dispatching') {
      this.humanSendPendingSince.set(sessionId, Date.now());
      if (this.humanDispatchMeta.size >= 2048) {
        const oldestKey = this.humanDispatchMeta.keys().next().value;
        if (oldestKey !== undefined) this.humanDispatchMeta.delete(oldestKey);
      }
      this.humanDispatchMeta.set(dispatchKey, {
        seq: this.sessionEventSequence(sessionId),
        textPreview: event.textPreview,
      });
    }
    return this.enqueueEventWork(async () => {
      const incoming = await this.store.listDelegations({
        childSessionId: sessionId,
        onlyOpen: true,
      });
      if (!incoming.length) {
        if (event.phase === 'failed') {
          this.humanDispatchMeta.delete(dispatchKey);
          this.humanSendPendingSince.delete(sessionId);
          return;
        }
        if (event.phase === 'delivered') {
          const dispatchMeta = this.humanDispatchMeta.get(dispatchKey);
          this.humanDispatchMeta.delete(dispatchKey);
          const rearmed = await handleClosedDelegationHumanDelivered(this.autoRearmDeps(), {
            sessionId,
            requestId,
            rawRequestId: event.requestId,
            delivery: event.delivery,
            textPreview: dispatchMeta?.textPreview,
            receipt: event.receipt,
            seqBeforeSend: dispatchMeta?.seq ?? this.sessionEventSequence(sessionId),
          });
          if (rearmed) this.humanSendPendingSince.delete(sessionId);
        }
        return;
      }
      const dispatchMeta = this.humanDispatchMeta.get(dispatchKey);
      if (event.phase !== 'dispatching') this.humanDispatchMeta.delete(dispatchKey);
      if (incoming.every((d) => d.status === 'reviewing' && d.autoRounds >= d.maxAutoRounds)) {
        if (event.phase === 'failed') this.humanSendPendingSince.delete(sessionId);
        return;
      }
      for (const d of incoming) {
        if (d.status === 'reviewing' && d.autoRounds >= d.maxAutoRounds) continue;
        const inputs = await this.store.listDelegationInputs(d.id);
        const previous = inputs.find((i) => i.requestId === requestId);
        const child = callback(d).child;
        if (event.phase === 'dispatching') {
          if (previous && previous.state !== 'failed') continue;
          const canDeferReview = d.status === 'reviewing' && d.autoRounds < d.maxAutoRounds;
          await this.store.transitionDelegation(d.id, {
            expected: d,
            input: {
              requestId,
              state: 'dispatching',
              delivery: event.delivery,
              textPreview: event.textPreview,
            },
            ...(canDeferReview && {
              status: 'active',
              pendingCallback: false,
              child: { ...child, deferredReview: d.pendingCallback },
            }),
          });
          continue;
        }
        if (
          event.phase === 'delivered' &&
          !previous &&
          delegationRearmMeta(d)?.lastRearmRequestId === requestId
        ) {
          this.humanSendPendingSince.delete(sessionId);
          await backfillRearmedHumanInput(this.autoRearmDeps(), d, {
            sessionId,
            requestId,
            rawRequestId: event.requestId,
            delivery: event.delivery,
            textPreview: dispatchMeta?.textPreview,
            receipt: event.receipt,
            seqBeforeSend: dispatchMeta?.seq ?? this.sessionEventSequence(sessionId),
          });
          continue;
        }
        const queuedDrainUpdate =
          previous?.state === 'delivered' &&
          Boolean(previous.queuedId) &&
          !previous.turnId &&
          (event.phase === 'failed' ||
            (event.phase === 'delivered' &&
              (Boolean(event.receipt.turnId) || !event.receipt.queuedId)));
        if (
          !previous ||
          (previous.state !== 'dispatching' && previous.state !== 'unknown' && !queuedDrainUpdate)
        )
          continue;
        if (
          queuedDrainUpdate &&
          event.phase === 'failed' &&
          !event.deliveryUnknown &&
          (event.code === 'turn_not_active' ||
            event.code === 'turn_not_steerable' ||
            event.code === 'send_in_progress' ||
            event.code === 'session_in_use' ||
            event.code === 'device_offline')
        ) {
          // Transient pre-delivery drain/steer rejection leaves the queued item in the daemon queue.
          // Preserve the queued delegation input so review cannot complete before the item drains.
          continue;
        }
        const drainedToDirect =
          queuedDrainUpdate && event.phase === 'delivered' && !event.receipt.queuedId;
        const input: DelegationInput =
          event.phase === 'delivered'
            ? {
                ...previous,
                state: 'delivered',
                delivery: event.delivery ?? (drainedToDirect ? 'start' : previous.delivery),
                turnId: event.receipt.turnId,
                queuedId: event.receipt.queuedId,
                clientMessageId:
                  event.receipt.clientMessageId ??
                  (event.requestId !== requestId ? event.requestId : previous.clientMessageId),
              }
            : {
                ...previous,
                state:
                  event.deliveryUnknown || event.code === 'delivery_unknown' ? 'unknown' : 'failed',
              };
        const terminalDelivery =
          event.phase === 'delivered' &&
          event.receipt.turnStatus === 'failed' &&
          !event.receipt.queuedId;
        const restore =
          input.state === 'failed' &&
          child?.deferredReview !== undefined &&
          d.status === 'active' &&
          inputs.every((i) => i.requestId === requestId || i.state === 'failed');
        const rollbackAutoIdle = buildAutoIdleRollbackPatch(d, inputs, input, requestId);
        const currentRearmMeta = delegationRearmMeta(d);
        const clearRestorable =
          drainedToDirect && Boolean(currentRearmMeta?.restorableAutoIdle)
            ? { ...currentRearmMeta, restorableAutoIdle: undefined }
            : undefined;
        const delivered = input.state === 'delivered' && !queuedDrainUpdate;
        const updated = await this.store.transitionDelegation(d.id, {
          expected: d,
          ...(terminalDelivery ? { consumedInputs: [requestId] } : { input }),
          bumpInputRev: delivered,
          clearUnknown: delivered,
          ...(restore && { status: 'reviewing', pendingCallback: child.deferredReview }),
          ...(rollbackAutoIdle ?? {}),
          ...(clearRestorable && !rollbackAutoIdle && { rearmMeta: clearRestorable }),
          ...(input.state === 'unknown' &&
            d.status === 'active' && {
              lastSummary: '人工消息送达状态未知，请核对子会话后接管并恢复托管。',
            }),
          ...(delivered &&
            d.status === 'active' &&
            inputs.some((i) => i.state === 'unknown') && {
              lastSummary: '已收到新的人工输入，等待子会话回复。',
            }),
          child: {
            ...child,
            ...(rollbackAutoIdle && { waiting: false }),
            terminalDuringSend: undefined,
            ...((restore || delivered || rollbackAutoIdle) && { deferredReview: undefined }),
          },
        });
        if (!updated) continue;
        this.humanSendPendingSince.delete(sessionId);
        if (updated.pendingCallback) this.scheduleCallbackFlush(updated.supervisorSessionId);
        if (restore && !updated.pendingCallback) {
          await this.callbacks.reconcile([updated]);
          const delivery = callback(updated).delivery;
          if (delivery?.phase === 'delivered' && delivery.turnId) {
            try {
              const detail = await this.host.readSession(updated.supervisorSessionId, 4);
              const turn = detail.turns?.find((t) => t.id === delivery.turnId);
              if (
                turn &&
                (turn.status === 'completed' ||
                  turn.status === 'failed' ||
                  turn.status === 'interrupted')
              ) {
                await this.callbacks.terminal(updated.supervisorSessionId, {
                  type:
                    turn.status === 'completed'
                      ? 'turn.completed'
                      : turn.status === 'failed'
                        ? 'turn.failed'
                        : 'turn.interrupted',
                  turnId: delivery.turnId,
                });
              }
            } catch {
              // Supervisor history unavailable; live events or next recovery will settle it.
            }
          }
        }
        const liveActivity = this.activityBySession.get(sessionId);
        const drainedTerminal =
          drainedToDirect &&
          !terminalDelivery &&
          Boolean(liveActivity && isTerminalActivityState(liveActivity.state));
        if (
          updated.status === 'active' &&
          (child?.terminalDuringSend ||
            (recovering && delivered) ||
            terminalDelivery ||
            drainedTerminal) &&
          !(await this.store.hasOpenChildDelegations(sessionId))
        ) {
          if (recovering && delivered)
            await this.children.recover(updated, child?.terminalDuringSend);
          else if (terminalDelivery)
            await this.children.reconcile(
              updated,
              { state: 'failed' },
              {
                type: 'turn.failed',
                requestId,
                turnId: event.receipt.turnId,
              },
            );
          else if (child?.terminalDuringSend)
            await this.children.reconcile(
              updated,
              { state: child.terminalDuringSend.state },
              child.terminalDuringSend,
            );
          else if (drainedTerminal && liveActivity) {
            await this.children.reconcile(
              updated,
              liveActivity,
              event.receipt.turnId
                ? {
                    type:
                      liveActivity.state === 'failed'
                        ? 'turn.failed'
                        : liveActivity.state === 'interrupted'
                          ? 'turn.interrupted'
                          : 'turn.completed',
                    requestId: event.requestId,
                    turnId: event.receipt.turnId,
                  }
                : undefined,
            );
          }
        }
      }
      if (event.phase === 'failed') this.humanSendPendingSince.delete(sessionId);
      if (incoming.length) this.host.notifyWorkspaceChange();
    });
  }

  handleEvent(event: PierEvent) {
    if (this.closed) return;
    const sessionId = event.sessionId;
    const previous = this.activityBySession.get(sessionId);
    if (event.type === 'message.added' && event.messageId && event.source === 'snapshot') {
      if (previous && (previous.state !== 'idle' || waitingOnActors(previous))) return;
      return this.enqueueEventWork(() => this.children.observeReply(event));
    }
    if (event.type === 'session.capabilities' || event.type === 'session.updated') {
      return this.enqueueEventWork(async () => {
        await this.supervisorRecovery.tryRecoverSupervisor(sessionId);
      });
    }
    const nextState = eventActivityState(event);
    if (!nextState) {
      if (event.type === 'session.discovered') {
        return this.enqueueEventWork(async () => {
          await this.supervisorRecovery.tryRecoverSupervisor(sessionId);
        });
      }
      return;
    }
    if (event.lastFailure) {
      this.failureBySession.set(sessionId, event.lastFailure);
    } else if (nextState === 'running' || nextState === 'idle') {
      this.failureBySession.delete(sessionId);
    }
    const prevState = previous?.state ?? event.previousState;
    const activity: Activity = {
      state: nextState,
      waiting:
        event.type === 'turn.completed' && !event.activity
          ? previous?.waiting
          : event.activity?.waiting,
    };
    this.activityBySession.set(sessionId, activity);
    if (isSupervisorBusy(activity)) {
      this.memberAnomalyNotifier.onSupervisorBusy(sessionId);
      this.parentEscalationNotifier.onSupervisorBusy(sessionId);
    }
    this.bumpSessionEventSeq(sessionId);
    if (nextState === 'running' || isWaitingActivityState(nextState)) {
      this.humanSendPendingSince.delete(sessionId);
    } else if (prevState === 'running' || isWaitingActivityState(prevState)) {
      this.humanSendPendingSince.delete(sessionId);
    }
    return this.enqueueEventWork(() => this.applyEventAsync(event, activity, prevState));
  }

  /**
   * Idempotently replay a durable terminal turn event from the EventStore cursor
   * so `phase='delivered'` delegations recover cleanly across daemon restarts.
   * Rejects on persistence or handler errors so callers never advance the cursor past failed work.
   */
  handleTerminalReplayEvent(event: PierEvent): Promise<void> {
    if (this.closed || !event.sessionId) return Promise.resolve();
    if (
      event.type !== 'turn.completed' &&
      event.type !== 'turn.failed' &&
      event.type !== 'turn.interrupted'
    ) {
      return Promise.resolve();
    }
    const { sessionId, type, turnId, requestId } = event;
    return this.enqueueEventWork(
      async () => {
        await this.callbacks.terminal(sessionId, { type, turnId, requestId });
      },
      { propagateError: true },
    );
  }

  private async applyEventAsync(
    event: PierEvent,
    activity: Activity,
    prevState: Activity['state'] | undefined,
  ) {
    const sessionId = event.sessionId;
    const nextState = activity.state;
    if (isTerminalActivityState(nextState)) {
      // A session-level idle edge carries no review identity.
      if (
        event.type === 'turn.completed' ||
        event.type === 'turn.failed' ||
        event.type === 'turn.interrupted'
      ) {
        await this.callbacks.terminal(sessionId, {
          type: event.type,
          turnId: event.turnId,
          requestId: event.requestId,
        });
      }

      // 1b. If this session is a supervisor with queued child callbacks, flush once it becomes idle.
      if (nextState === 'idle') {
        await this.supervisorRecovery.tryRecoverSupervisor(sessionId);
        if (!isSupervisorBusy(activity)) {
          await this.memberAnomalyNotifier.onSupervisorIdle(sessionId);
          await this.parentEscalationNotifier.onSupervisorIdle(sessionId);
        }
        const queued = await this.store.listDelegations({
          supervisorSessionId: sessionId,
          onlyPendingCallbacks: true,
        });
        if (queued.length > 0) {
          this.scheduleCallbackFlush(sessionId, { pending: queued });
        }
        // 1c. Record substantive user-facing reply preview for coordinator sessions only.
        const finishedTurn =
          event.type === 'turn.completed' ||
          prevState === 'running' ||
          prevState === 'waiting-approval' ||
          prevState === 'waiting-input';
        if (finishedTurn && (await this.store.getBinding(sessionId))?.role === 'coordinator') {
          void this.recordCoordinatorReply(sessionId);
        }
      }
    } else if (event.type === 'session.discovered') {
      await this.supervisorRecovery.tryRecoverSupervisor(sessionId);
    }
    await this.children.observe(event, activity, prevState);
    if (event.type === 'turn.failed' || event.type === 'turn.interrupted') {
      await this.memberAnomalyNotifier.observe(event);
    }
    this.watchdog.arm();
  }

  async escalate(
    delegationId: string,
    input: {
      reason: string;
      options?: readonly string[];
      raisedBy?: string;
      toHuman?: boolean;
    },
  ): Promise<MatterDelegation> {
    const delegation = await this.store.requireDelegation(delegationId);
    const escalation = buildEscalationPayload(input);
    const matter = await this.store.getMatter(delegation.matterId);
    const canWakeSupervisor =
      input.toHuman === false &&
      (matter?.policy.autoWakeSupervisors ?? true) &&
      delegation.autoRounds < delegation.maxAutoRounds;

    const updated = await this.store.transitionDelegation(delegation.id, {
      expected: delegation,
      status: canWakeSupervisor ? 'reviewing' : 'needs-human',
      ...(canWakeSupervisor && { autoRounds: delegation.autoRounds + 1 }),
      lastSummary: escalation.reason,
      escalation,
      bumpEscalationRevision: true,
      pendingCallback: canWakeSupervisor,
    });
    if (!updated) throw new PierError('delegation_changed', '托管任务已变化，请重新核对。', 409);
    if (canWakeSupervisor) emitFollowup(this.host, updated);
    this.scheduleCallbackFlush(updated.supervisorSessionId, { urgent: true });
    await emitTransition(this.host, this.store, 'delegation.escalated', updated);
    if (updated.status === 'needs-human') {
      this.parentEscalationNotifier.observe(updated);
    }
    this.host.notifyWorkspaceChange();
    return updated;
  }

  scheduleCallbackFlush(
    supervisorSessionId: string,
    opts?: { urgent?: boolean; batchWindowMs?: number; pending?: readonly MatterDelegation[] },
  ) {
    if (this.isStopping()) return;
    if (opts?.urgent) return this.scheduleFlush(supervisorSessionId, 0);
    if (opts?.batchWindowMs !== undefined && opts.batchWindowMs <= this.coalesceMs) {
      return this.scheduleFlush(supervisorSessionId, this.coalesceMs);
    }
    void resolveSupervisorBatchDelayMs(
      this.store,
      supervisorSessionId,
      this.activityBySession,
      this.coalesceMs,
      () => this.isStopping(),
      opts?.pending,
    )
      .then((delayMs) => {
        if (delayMs !== undefined && !this.isStopping()) {
          this.scheduleFlush(supervisorSessionId, delayMs);
        }
      })
      .catch((error) => {
        if (this.isStopping()) return;
        this.host.log('warn', 'pier.matters.batch_delay_resolve_failed', {
          supervisorSessionId,
          code: error instanceof PierError ? error.code : 'batch_delay_failed',
        });
        this.scheduleFlush(supervisorSessionId, this.coalesceMs);
      });
  }

  reevaluateBatchWait(supervisorSessionId: string) {
    if (this.isStopping() || !this.flushScheduler.has(supervisorSessionId)) return;
    this.scheduleCallbackFlush(supervisorSessionId);
  }

  scheduleFlush(supervisorSessionId: string, delayMs = this.coalesceMs) {
    if (this.isStopping()) return;
    this.flushScheduler.schedule(supervisorSessionId, delayMs);
  }

  cancelSupervisorTimers(supervisorSessionId: string) {
    this.flushScheduler.cancel(supervisorSessionId);
  }

  async recordCoordinatorReply(sessionId: string) {
    return this.replies.recordCoordinatorReply(sessionId);
  }

  async recoverCallbacks(): Promise<void> {
    const pending = await this.store.listDelegations({ onlyOpen: true, onlyDispatching: true });
    for (const d of pending) {
      for (const { requestId, state } of await this.store.listDelegationInputs(d.id)) {
        if (state !== 'dispatching' && state !== 'unknown') continue;
        const sessionId = d.childSessionId;
        try {
          const op = await this.host.readOperation?.(requestId);
          if (!op || op.requestId !== requestId || op.sessionId !== sessionId) continue;
          if (
            op.state === 'completed' &&
            op.receipt &&
            (!op.receipt.sessionId || op.receipt.sessionId === sessionId)
          ) {
            await this.handleHumanSendLifecycle(
              { sessionId, requestId, phase: 'delivered', receipt: op.receipt },
              true,
            );
          } else if (op.state === 'failed' || op.state === 'unknown') {
            const deliveryUnknown = op.state === 'unknown' || op.error?.code === 'delivery_unknown';
            if (deliveryUnknown && state === 'unknown') continue;
            await this.handleHumanSendLifecycle(
              {
                sessionId,
                requestId,
                phase: 'failed',
                code: op.error?.code ?? (deliveryUnknown ? 'delivery_unknown' : 'send_failed'),
                ...(deliveryUnknown && { deliveryUnknown: true }),
              },
              true,
            );
          }
        } catch (error) {
          this.host.log('warn', 'pier.matters.input_lookup_failed', {
            sessionId,
            requestId,
            code: error instanceof PierError ? error.code : 'lookup_failed',
          });
        }
      }
    }
    // Recover active delegations whose terminal event arrived while history lagged
    // (or whose delivered inputs were persisted before restart) so fresh engines
    // settle newly landed answers without waiting for another activity edge.
    const activeDelegations = await this.store.listDelegations({ statuses: ['active'] });
    for (const d of activeDelegations) {
      if (this.closed) return;
      const meta = delegationRearmMeta(d);
      const hasPendingLag = Boolean(meta?.pendingReplyTurnId);
      const hasDeliveredInputs =
        !hasPendingLag &&
        (await this.store.listDelegationInputs(d.id)).some(
          (item) => item.state === 'delivered' && !item.queuedId,
        );
      if (!hasPendingLag && !hasDeliveredInputs) continue;
      if (await this.store.hasOpenChildDelegations(d.childSessionId)) continue;
      await this.children.recover(d);
    }
    const initialCallbacks = await this.store.listDelegations({ onlyCallbacks: true });
    for (const d of initialCallbacks) {
      if (this.closed) return;
      const pendingLagTurn = delegationRearmMeta(d)?.pendingReplyTurnId;
      if (
        d.status === 'reviewing' &&
        d.autoRounds >= d.maxAutoRounds &&
        ((d.pendingCallback && (d.lastChildActivity === 'running' || callback(d).child?.waiting)) ||
          (!d.pendingCallback && Boolean(pendingLagTurn)))
      ) {
        if (!d.pendingCallback && (await this.store.hasOpenChildDelegations(d.childSessionId))) {
          continue;
        }
        await this.children.recover(
          d,
          pendingLagTurn ? { type: 'turn.completed', turnId: pendingLagTurn } : undefined,
        );
      }
    }
    if (this.isStopping()) return;
    const work = await this.store.listDelegations({ onlyCallbacks: true });
    await this.callbacks.reconcile(work);
    if (this.isStopping()) return;
    const refreshed = await this.store.listDelegations({ onlyCallbacks: true });
    for (const [supervisor, pending] of groupPendingBySupervisor(refreshed)) {
      this.scheduleCallbackFlush(supervisor, { pending });
    }
    for (const d of refreshed) {
      const delivery = callback(d).delivery;
      if (delivery?.phase === 'unconfirmed' && !this.reconcileScheduler.has(d.id)) {
        this.reconcileScheduler.schedule(
          d.id,
          resolveUnconfirmedBackoffMs(delivery.unconfirmedAttempts ?? 0, this.unconfirmedBackoffMs),
        );
      }
    }
    await this.supervisorRecovery.recoverAll();
    await this.parentEscalationNotifier.recoverPending();
    this.watchdog.arm();
  }

  async flushSupervisor(supervisorSessionId: string): Promise<void> {
    if (this.isStopping() || this.flushing.has(supervisorSessionId)) return;
    this.flushing.set(supervisorSessionId, false);
    try {
      const work = await this.store.listDelegations({ supervisorSessionId, onlyCallbacks: true });
      await this.callbacks.reconcile(work);
      if (this.isStopping()) return;
      const pendingAfterReconcile = await this.store.listDelegations({
        supervisorSessionId,
        onlyPendingCallbacks: true,
      });
      if (this.isStopping() || !pendingAfterReconcile.length) return;

      const seqBeforeList = this.sessionEventSeq.get(supervisorSessionId) ?? 0;
      const childSeqBeforeList = new Map<string, number>();
      for (const d of pendingAfterReconcile) {
        childSeqBeforeList.set(d.childSessionId, this.sessionEventSequence(d.childSessionId));
      }
      let sessionsById: Map<string, Session>;
      try {
        const list = await this.host.listSessions();
        sessionsById = new Map(list.sessions.map((s) => [s.id, s]));
      } catch (error) {
        this.host.log('warn', 'pier.matters.catalog_unavailable', {
          supervisorSessionId,
          code: error instanceof PierError ? error.code : 'catalog_failed',
        });
        return;
      }
      if (this.isStopping()) return;

      const liveSupervisor = sessionsById.get(supervisorSessionId);
      const seqAfterList = this.sessionEventSeq.get(supervisorSessionId) ?? 0;
      const cachedActivity = this.activityBySession.get(supervisorSessionId);
      const liveActivity = liveSupervisor?.activity;
      const liveState = liveActivity?.state;
      const supervisorActivity =
        seqAfterList !== seqBeforeList
          ? cachedActivity
          : liveState && liveState !== 'unknown'
            ? liveActivity
            : cachedActivity;
      if (seqAfterList === seqBeforeList && liveActivity && liveState && liveState !== 'unknown') {
        this.activityBySession.set(supervisorSessionId, liveActivity);
      }
      // Never interrupt a supervisor that is running, waiting for approval/input, or waiting on actors.
      if (isSupervisorBusy(supervisorActivity)) {
        return;
      }
      const humanGraceBefore = this.humanSendGraceRemainingMs(supervisorSessionId);
      if (humanGraceBefore > 0) {
        this.scheduleFlush(supervisorSessionId, humanGraceBefore);
        return;
      }

      // Re-read pending delegations inside the lock in case one was paused/cancelled while reading catalog.
      const batch = await this.store.listDelegations({
        supervisorSessionId,
        onlyPendingCallbacks: true,
      });
      if (!batch.length) return;

      // Filter out busy/grace-blocked children FIRST so a busy child inside a deferred
      // `busy` group never starves unrelated ready delegations waiting on the same supervisor.
      const eligibleBatch = batch.filter((d) => {
        const sealedFinalReview =
          d.status === 'reviewing' &&
          d.autoRounds >= d.maxAutoRounds &&
          Boolean(callback(d).child?.last?.reply);
        if (sealedFinalReview) return true;
        if (this.humanSendGraceRemainingMs(d.childSessionId) > 0) return false;
        const catalogFresh =
          this.sessionEventSequence(d.childSessionId) ===
          (childSeqBeforeList.get(d.childSessionId) ?? 0);
        if (
          d.status === 'reviewing' &&
          ((catalogFresh &&
            blocksReview(sessionsById.get(d.childSessionId)?.activity, d.lastChildActivity)) ||
            blocksReview(this.activityBySession.get(d.childSessionId)))
        ) {
          return false;
        }
        return true;
      });
      if (!eligibleBatch.length) return;

      // From the remaining sendable candidates, prefer a `busy` retry group if any member
      // is sendable; otherwise pick normal/retry_wait candidates, capped at 32 items.
      const deferredBusy = eligibleBatch.find((d) => callback(d).delivery?.phase === 'busy');
      const deferredRequestId = deferredBusy && callback(deferredBusy).delivery?.requestId;
      const orderedBatch = (
        deferredRequestId
          ? eligibleBatch.filter((d) => callback(d).delivery?.requestId === deferredRequestId)
          : eligibleBatch.filter((d) => {
              const phase = callback(d).delivery?.phase;
              return phase === undefined || phase === 'retry_wait';
            })
      ).sort((a, b) => {
        const aAnchor = a.pendingSince ?? a.updatedAt;
        const bAnchor = b.pendingSince ?? b.updatedAt;
        return aAnchor.localeCompare(bAnchor) || a.id.localeCompare(b.id);
      });
      const selectedBatch = orderedBatch.slice(0, CALLBACK_BATCH_LIMIT);
      if (!selectedBatch.length) return;

      const titles = new Map<string, string>();
      for (const d of selectedBatch) {
        if (!titles.has(d.matterId))
          titles.set(d.matterId, (await this.store.requireMatter(d.matterId)).title);
      }
      // Snapshot each child's event sequence BEFORE async detail reads so a late
      // stale `running` detail snapshot can never overwrite a newer `idle` terminal.
      const childSeqBeforeRead = new Map<string, number>();
      for (const d of selectedBatch) {
        childSeqBeforeRead.set(d.childSessionId, this.sessionEventSequence(d.childSessionId));
      }
      const details = await this.replies.readMany(
        selectedBatch.map((d) => d.childSessionId),
        {
          concurrency: DEFAULT_DIGEST_READ_CONCURRENCY,
          signal: this.closeAbort.signal,
          shouldAbort: () =>
            this.isStopping() || isSupervisorBusy(this.activityBySession.get(supervisorSessionId)),
        },
      );
      if (this.isStopping()) return;
      // Re-check supervisor activity after async digest reads in case a user sent a message during the reads.
      if (isSupervisorBusy(this.activityBySession.get(supervisorSessionId))) {
        return;
      }
      const humanGraceAfter = this.humanSendGraceRemainingMs(supervisorSessionId);
      if (humanGraceAfter > 0) {
        this.scheduleFlush(supervisorSessionId, humanGraceAfter);
        return;
      }
      const candidates = selectedBatch.flatMap((d, i) => {
        const detail = details[i];
        const sealedFinalReview =
          d.status === 'reviewing' &&
          d.autoRounds >= d.maxAutoRounds &&
          Boolean(callback(d).child?.last?.reply);
        if (!sealedFinalReview) {
          if (this.humanSendGraceRemainingMs(d.childSessionId) > 0) return [];
          const currentChildSeq = this.sessionEventSequence(d.childSessionId);
          const catalogFresh = currentChildSeq === (childSeqBeforeList.get(d.childSessionId) ?? 0);
          const detailFresh = currentChildSeq === (childSeqBeforeRead.get(d.childSessionId) ?? 0);
          const blockedByCatalog =
            catalogFresh &&
            blocksReview(sessionsById.get(d.childSessionId)?.activity, d.lastChildActivity);
          const blockedByCache = blocksReview(this.activityBySession.get(d.childSessionId));
          const blockedByDetail =
            detailFresh && blocksReview(detail?.session.activity, d.lastChildActivity);
          if (d.status === 'reviewing' && (blockedByCatalog || blockedByCache || blockedByDetail)) {
            if (detailFresh && detail?.session.activity && blockedByDetail) {
              this.activityBySession.set(d.childSessionId, detail.session.activity);
            }
            return [];
          }
        }
        const anchored = resolveAnchoredReviewReply(detail, d);
        const rawDigest = anchored.anchored
          ? anchored.digest
          : detail && extractMentionDigest(detail);
        const lastFailure = resolveActiveChildFailure({
          lastChildActivity: d.lastChildActivity,
          detail,
          session: sessionsById.get(d.childSessionId),
          persistedFailure: callback(d).child?.last?.failure,
          cachedFailure: this.failureBySession.get(d.childSessionId),
        });
        const digest =
          lastFailure && isGenericFailureDigest(rawDigest)
            ? formatDelegationFailureSummary(lastFailure)
            : rawDigest;
        return [
          {
            delegation: d,
            digest,
            finalReply: anchored.finalReply,
            ...(lastFailure && { lastFailure }),
          },
        ];
      });
      if (!candidates.length) {
        if (
          deferredRequestId &&
          eligibleBatch.some((d) => {
            const phase = callback(d).delivery?.phase;
            return phase === undefined || phase === 'retry_wait';
          })
        ) {
          this.flushing.set(supervisorSessionId, true);
        }
        return;
      }
      const sequence = this.sessionEventSequence(supervisorSessionId);
      const sent = await this.callbacks.send(supervisorSessionId, candidates, sessionsById, titles);
      if (
        sent &&
        !this.isStopping() &&
        sequence === this.sessionEventSequence(supervisorSessionId)
      ) {
        this.activityBySession.set(supervisorSessionId, { state: 'running' });
        this.memberAnomalyNotifier.onSupervisorBusy(supervisorSessionId);
        this.parentEscalationNotifier.onSupervisorBusy(supervisorSessionId);
        this.bumpSessionEventSeq(supervisorSessionId);
      }
    } finally {
      const requested = this.flushing.get(supervisorSessionId);
      this.flushing.delete(supervisorSessionId);
      if (requested && !this.isStopping() && !this.flushScheduler.has(supervisorSessionId))
        this.scheduleFlush(supervisorSessionId, 0);
    }
  }
}
