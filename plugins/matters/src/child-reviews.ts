import type { Activity, Detail, PierEvent, SessionTurnFailure } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';
import { callback, delegationRearmMeta } from './callback-state.ts';
import { fullReply } from './callback-delivery.ts';
import { formatDelegationFailureSummary } from './failure-format.ts';
import {
  consumed,
  extractToolOnlySummary,
  isFinalAssistantMessage,
  isTerminalActivityState,
  mergeSameRoundFailureIdentity,
  newDispatch,
  reviewOutput,
  waitingOnActors,
  type ReviewEvent,
  type TerminalState,
} from './child-round.ts';
import { emitFollowup, emitTransition } from './events.ts';

interface Options {
  latest(sessionId: string): Activity | undefined;
  read(sessionId: string, recentTurns?: number): Promise<Detail | undefined>;
  schedule(supervisor: string, opts?: { urgent?: boolean; batchWindowMs?: number }): void;
  stopped(): boolean;
}

export class ChildReviews {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: Options;

  constructor(store: MattersStoreLike, host: PierPluginServerHost, options: Options) {
    this.store = store;
    this.host = host;
    this.options = options;
  }

  // A background result may append an answer to an already idle turn.
  // Only the actual latest assistant message can advance an existing review.
  async observeReply(event: PierEvent) {
    const { sessionId, messageId } = event;
    const reviews = await this.store.listDelegations({
      childSessionId: sessionId,
      statuses: ['reviewing', 'active'],
    });
    let read: Promise<Detail | undefined> | undefined;
    for (const d of reviews) {
      const { child } = callback(d);
      const rearmMeta = delegationRearmMeta(d);
      if (d.status === 'active' ? d.inputRev === 1 && !child?.last : !child?.last) continue;
      if (child?.last?.reply === messageId) continue;
      const allowDespiteWaiting =
        Boolean(rearmMeta?.pendingReplyTurnId) ||
        (d.status === 'active' && (d.inputRev > 1 || Boolean(rearmMeta?.lastRearmRequestId)));
      if (child?.waiting && !allowDespiteWaiting) continue;
      const detail = await (read ??= this.options.read(sessionId));
      if (
        !detail ||
        detail.session.activity.state !== 'idle' ||
        waitingOnActors(detail.session.activity) ||
        this.options.stopped()
      ) {
        return;
      }
      if (await this.store.hasOpenChildDelegations(sessionId)) return;
      if (await this.finish(d, detail.session.activity, () => Promise.resolve(detail), event)) {
        this.host.notifyWorkspaceChange();
      }
    }
  }

  async observe(event: PierEvent, activity: Activity, previous?: Activity['state']) {
    const { sessionId } = event;
    const { state } = activity;
    const terminal = isTerminalActivityState(state);
    if (!terminal && state !== 'waiting-approval' && state !== 'running') return;
    if (terminal && (await this.store.hasOpenChildDelegations(sessionId))) return;
    const incoming = await this.store.listDelegations({
      childSessionId: sessionId,
      onlyOpen: true,
    });
    let changed = false;
    let read: Promise<Detail | undefined> | undefined;
    for (const d of incoming) {
      if (this.options.stopped()) return;
      const child = callback(d).child;
      const rearmMeta = delegationRearmMeta(d);
      const sawWork =
        (d.status === 'active' && d.inputRev > 1) ||
        Boolean(rearmMeta?.pendingReplyTurnId) ||
        event.type.startsWith('turn.') ||
        event.type === 'session.failed' ||
        previous === 'running' ||
        previous === 'waiting-approval' ||
        d.lastChildActivity === 'running' ||
        d.lastChildActivity === 'waiting-approval' ||
        child?.waiting ||
        waitingOnActors(activity);
      if (d.status === 'paused-by-human' || d.status === 'needs-human') {
        if ((!terminal || sawWork) && d.lastChildActivity !== state) {
          await this.store.transitionDelegation(d.id, { expected: d, lastChildActivity: state });
          changed = true;
        }
        continue;
      }
      if (state === 'waiting-approval') {
        if (d.status === 'waiting-approval') continue;
        await this.approval(d);
      } else if (state === 'running') {
        if (d.status === 'reviewing' && d.autoRounds >= d.maxAutoRounds) {
          // Budget exhausted: record live `lastChildActivity = 'running'` via `progressOnly`
          // so a delivered round-1 review cannot prematurely auto-close while the child is
          // actively running a rework turn (preserving needs-human circuit breaker), while
          // never reopening to `active` or wiping `pendingCallback`/`delivery`. Record real
          // dispatch identity (`start`) only on genuine turn starts (not running snapshots).
          const start = !d.pendingCallback ? newDispatch(event, child) : undefined;
          if (d.lastChildActivity !== state || (start && !child?.start)) {
            await this.store.transitionDelegation(d.id, {
              expected: d,
              progressOnly: true,
              lastChildActivity: state,
              ...(start && { child: { ...child, start } }),
            });
          } else continue;
        } else {
          const start = newDispatch(event, child);
          if (start || d.status === 'waiting-approval') {
            await this.store.transitionDelegation(d.id, {
              expected: d,
              status: 'active',
              lastChildActivity: state,
              pendingCallback: false,
              child: { ...child, start: start ?? child?.start },
            });
          } else if (d.lastChildActivity !== state) {
            // A running snapshot has no dispatch identity. Retain the pending
            // review and its exact claim until new work is actually observed.
            await this.store.transitionDelegation(d.id, {
              expected: d,
              progressOnly: true,
              lastChildActivity: state,
            });
          } else continue;
        }
      } else {
        if (!sawWork && state === 'idle' && !child?.last) continue;
        const result = await this.finish(
          d,
          activity,
          () => (read ??= this.options.read(sessionId)),
          event,
        );
        if (!result) continue;
      }
      changed = true;
    }
    if (changed) this.host.notifyWorkspaceChange();
  }

  async approval(d: MatterDelegation) {
    const pendingCallback = (await this.store.requireMatter(d.matterId)).policy.autoWakeSupervisors;
    const updated = await this.store.transitionDelegation(d.id, {
      expected: d,
      status: 'waiting-approval',
      lastChildActivity: 'waiting-approval',
      pendingCallback,
      child: { ...callback(d).child, waiting: false },
    });
    if (updated) this.options.schedule(updated.supervisorSessionId, { urgent: true });
    return updated;
  }

  async wait(d: MatterDelegation) {
    const child = callback(d).child;
    if (child?.waiting && d.lastChildActivity === 'idle') return;
    return this.store.transitionDelegation(d.id, {
      expected: d,
      lastChildActivity: 'idle',
      child: { ...child, waiting: true },
      ...(d.status === 'waiting-approval'
        ? { status: 'active', pendingCallback: false }
        : { progressOnly: true }),
    });
  }

  async recover(d: MatterDelegation, terminal?: ReviewEvent) {
    const detail = await this.options.read(d.childSessionId);
    if (detail)
      await this.finish(d, detail.session.activity, () => Promise.resolve(detail), terminal);
  }

  async reconcile(d: MatterDelegation, activity: Activity, event?: ReviewEvent) {
    return (await this.finish(d, activity, () => this.options.read(d.childSessionId), event)) ?? d;
  }

  private async finish(
    d: MatterDelegation,
    activity: Activity,
    read: () => Promise<Detail | undefined>,
    event?: ReviewEvent,
  ) {
    const { state } = activity;
    if (!isTerminalActivityState(state)) return;
    if (d.status === 'reviewing' && d.autoRounds >= d.maxAutoRounds && d.pendingCallback) {
      // Sealed budget-exhausted review awaiting supervisor delivery: immediately clear any
      // stale running/waiting blocker and schedule the pending callback without letting
      // out-of-budget inputs or lagged snapshots swallow it.
      const child = callback(d).child;
      const progress =
        d.lastChildActivity !== state || child?.waiting
          ? await this.store.transitionDelegation(d.id, {
              expected: d,
              lastChildActivity: state,
              progressOnly: true,
              ...(child && { child: { ...child, waiting: false } }),
            })
          : undefined;
      this.options.schedule(d.supervisorSessionId);
      return progress ?? d;
    }
    if (waitingOnActors(activity)) return this.wait(d);
    const inputs = await this.store.listDelegationInputs(d.id);
    const delivered = inputs.filter((input) => input.state === 'delivered').length;
    // Several queued turns can finish between observations, including across a restart.
    const detail =
      delivered > 1
        ? await this.options.read(d.childSessionId, Math.min(delivered, 32))
        : await read();
    if (this.options.stopped()) return;
    // Native turn terminals may precede the activity snapshot, including on
    // a fresh engine. An idle edge alone cannot establish quiescence.
    if (state === 'idle') {
      if (!detail) return;
      const latest = this.options.latest(d.childSessionId);
      if (waitingOnActors(latest)) return this.wait(d);
      const live = detail.session.activity;
      if (waitingOnActors(live)) return this.wait(d);
      if (live.state !== 'idle') return;
      if (detail.queuedMessages?.length && detail.access.mode === 'reply') return;
    }
    const child = callback(d).child;
    const consumedInputs: string[] = [];
    let blocked = false;
    let dispatching = false;
    for (const input of inputs) {
      if (input.state === 'failed') continue;
      if (consumed(input, detail, event)) consumedInputs.push(input.requestId);
      else blocked = true;
      if (input.state === 'dispatching') dispatching = true;
    }
    if (blocked) {
      // Persist observed terminal lag when delivered inputs are not yet reflected in history
      // so subsequent `message.added` snapshots or fresh-engine `recoverCallbacks()` settle it.
      const rearmMeta = delegationRearmMeta(d);
      const persistPendingTurn =
        !dispatching && state === 'idle' && d.status === 'active'
          ? (event?.turnId ?? rearmMeta?.pendingReplyTurnId ?? 'pending')
          : undefined;
      const nextRearmMeta =
        persistPendingTurn && persistPendingTurn !== rearmMeta?.pendingReplyTurnId
          ? { ...rearmMeta, pendingReplyTurnId: persistPendingTurn }
          : undefined;
      if (dispatching || consumedInputs.length || nextRearmMeta) {
        await this.store.transitionDelegation(d.id, {
          expected: d,
          progressOnly: true,
          consumedInputs,
          ...(nextRearmMeta && { rearmMeta: nextRearmMeta }),
          ...(dispatching && {
            child: {
              ...child,
              terminalDuringSend: { state, turnId: event?.turnId, requestId: event?.requestId },
            },
          }),
        });
      }
      return;
    }
    const failure: SessionTurnFailure | undefined =
      state === 'failed'
        ? (detail?.lastFailure ?? detail?.session.lastFailure ?? event?.lastFailure)
        : undefined;
    const failureSummary = failure ? formatDelegationFailureSummary(failure) : undefined;
    const rearmMeta = delegationRearmMeta(d);
    const priorReplyId = child?.last?.reply ?? rearmMeta?.lastDeliveredReplyId;
    const last = reviewOutput(state, detail, child, event, {
      requireFreshReply: Boolean(rearmMeta?.lastRearmRequestId || rearmMeta?.pendingReplyTurnId),
      lastDeliveredReplyId: rearmMeta?.lastDeliveredReplyId,
      consumedInput: consumedInputs.length > 0,
    });
    if (event?.type === 'message.added' && (!last?.reply || last.reply !== event.messageId)) return;
    // Existing reviews created without a checkpoint already consumed their
    // round. Record the first observed output without claiming it a second time.
    const baseline = d.status === 'reviewing' && !child?.last && state === 'idle';
    if (!last || baseline) {
      const latestReplyId = detail?.messages.findLast(isFinalAssistantMessage)?.id;
      const budgetExhaustedReviewLagged =
        d.status === 'reviewing' &&
        d.autoRounds >= d.maxAutoRounds &&
        !d.pendingCallback &&
        (Boolean(child?.start) ||
          Boolean(rearmMeta?.pendingReplyTurnId) ||
          (event?.type === 'turn.completed' &&
            (!event.turnId || event.turnId !== child?.last?.turnId)) ||
          Boolean(event?.turnId && event.turnId !== child?.last?.turnId) ||
          Boolean(event?.requestId && event.requestId !== child?.last?.requestId));
      const mismatchedStartEvent = Boolean(
        (child?.start?.turnId && event?.turnId && event.turnId !== child.start.turnId) ||
        (child?.start?.requestId && event?.requestId && event.requestId !== child.start.requestId),
      );
      if (!baseline && mismatchedStartEvent) return;
      const laggedReplyTurnId =
        !baseline &&
        state === 'idle' &&
        (d.status === 'active' || budgetExhaustedReviewLagged) &&
        Boolean(priorReplyId) &&
        (!latestReplyId || latestReplyId === priorReplyId)
          ? (event?.turnId ??
            event?.requestId ??
            child?.start?.turnId ??
            child?.start?.requestId ??
            detail?.turns?.at(-1)?.id ??
            rearmMeta?.pendingReplyTurnId ??
            'pending')
          : undefined;
      const enrichFailure =
        state === 'failed' &&
        Boolean(failure) &&
        Boolean(child?.last) &&
        (child?.last?.failure?.kind !== failure?.kind ||
          child?.last?.failure?.detail !== failure?.detail ||
          child?.last?.failure?.resetsAt !== failure?.resetsAt ||
          d.lastSummary !== failureSummary);
      const mergedFailureLast = !baseline
        ? mergeSameRoundFailureIdentity(state, detail, child, event, {
            activeRequestId: rearmMeta?.lastRearmRequestId,
          })
        : undefined;
      const nextLast = mergedFailureLast ?? child?.last;
      const nextRearmMeta =
        laggedReplyTurnId && laggedReplyTurnId !== rearmMeta?.pendingReplyTurnId
          ? { ...rearmMeta, pendingReplyTurnId: laggedReplyTurnId }
          : undefined;
      const progress =
        baseline ||
        child?.waiting ||
        d.lastChildActivity !== state ||
        consumedInputs.length ||
        enrichFailure ||
        Boolean(mergedFailureLast) ||
        Boolean(nextRearmMeta)
          ? await this.store.transitionDelegation(d.id, {
              expected: d,
              lastChildActivity: state,
              progressOnly: true,
              consumedInputs,
              ...(nextRearmMeta && { rearmMeta: nextRearmMeta }),
              ...(enrichFailure && failureSummary ? { lastSummary: failureSummary } : {}),
              child: baseline
                ? { last }
                : (enrichFailure || mergedFailureLast) && nextLast
                  ? {
                      ...child,
                      waiting: false,
                      last: enrichFailure ? { ...nextLast, failure } : nextLast,
                    }
                  : { ...child, waiting: false },
            })
          : undefined;
      const current = progress ?? d;
      if (current.pendingCallback || callback(current).delivery?.early) {
        this.options.schedule(current.supervisorSessionId);
      }
      return progress;
    }
    // Explicit resume/decision paths can return to manual review at the cap.
    if (event && d.autoRounds >= d.maxAutoRounds) return this.escalate(d, state, failure);
    const matter = await this.store.requireMatter(d.matterId);
    const autoWake = matter.policy.autoWakeSupervisors;
    const pendingCallback = autoWake && d.autoRounds < d.maxAutoRounds;
    const afterReplyId =
      state === 'idle' && last.reply && priorReplyId && priorReplyId !== last.reply
        ? priorReplyId
        : undefined;
    const anchoredText =
      state === 'idle' && last.reply && detail
        ? fullReply(detail, last.reply, afterReplyId)
        : undefined;
    const nextLastDeliveredReplyId =
      state === 'idle' && last.reply
        ? last.reply
        : (priorReplyId ?? rearmMeta?.lastDeliveredReplyId);
    const toolOnlySummary =
      state === 'idle' && !last.reply && detail
        ? extractToolOnlySummary(
            detail,
            last.historyTurn,
            priorReplyId,
            event?.turnId ?? child?.start?.turnId,
          )
        : undefined;
    const settledSummary =
      failureSummary ??
      toolOnlySummary ??
      (state === 'failed' && !last.reply
        ? '[执行失败] 本轮执行失败'
        : state === 'interrupted' && !last.reply
          ? '[已中断] 本轮执行已中断'
          : undefined);
    const settledRearmMeta =
      rearmMeta || nextLastDeliveredReplyId || (state === 'idle' && last.reply && anchoredText)
        ? {
            ...rearmMeta,
            restorableAutoIdle: undefined,
            pendingReplyTurnId: undefined,
            ...(nextLastDeliveredReplyId && { lastDeliveredReplyId: nextLastDeliveredReplyId }),
            anchoredReply:
              state === 'idle' && last.reply && anchoredText
                ? {
                    id: last.reply,
                    text: anchoredText,
                    ...(afterReplyId && { afterReplyId }),
                  }
                : undefined,
          }
        : undefined;
    const updated = await this.store.transitionDelegation(d.id, {
      expected: d,
      status: 'reviewing',
      lastChildActivity: state,
      ...(settledSummary ? { lastSummary: settledSummary } : {}),
      pendingCallback,
      autoRounds: d.autoRounds + Number(pendingCallback),
      clearInputs: inputs.length > 0,
      ...(rearmMeta?.lastRearmRequestId && {
        recordHandledRequestIds: [rearmMeta.lastRearmRequestId],
      }),
      ...(settledRearmMeta && { rearmMeta: settledRearmMeta }),
      child: { last },
    });
    if (updated && pendingCallback) {
      emitFollowup(this.host, updated);
      this.options.schedule(updated.supervisorSessionId, {
        batchWindowMs: matter.policy.callbackBatchWindowMs ?? 0,
      });
    }
    return updated;
  }

  private async escalate(
    delegation: MatterDelegation,
    nextState: TerminalState,
    failure?: SessionTurnFailure,
  ) {
    const failureSummary = failure ? formatDelegationFailureSummary(failure) : undefined;
    const escalated = await this.store.transitionDelegation(delegation.id, {
      expected: delegation,
      status: 'needs-human',
      clearInputs: true,
      lastChildActivity: nextState,
      pendingCallback: false,
      lastSummary:
        failureSummary ??
        `已达到自动推进轮次上限（${delegation.autoRounds}/${delegation.maxAutoRounds}），请人工确认结果或继续推进。`,
      escalation: {
        reason: failureSummary
          ? `子任务已自动推进 ${delegation.autoRounds}/${delegation.maxAutoRounds} 轮且末轮失败（${failureSummary}），已触发熔断等待人工核查。`
          : `子任务已自动推进 ${delegation.autoRounds}/${delegation.maxAutoRounds} 轮仍未收口，已触发熔断等待人工核查。`,
        options: ['查看子会话并直接验收收口', '重置自动轮次让主会话继续推进', '手动接管子会话'],
        raisedBy: 'system',
        raisedAt: new Date().toISOString(),
      },
      bumpEscalationRevision: true,
    });
    if (escalated) {
      await emitTransition(this.host, this.store, 'delegation.escalated', escalated);
      this.options.schedule(escalated.supervisorSessionId, { urgent: true });
    }
    return escalated;
  }
}
