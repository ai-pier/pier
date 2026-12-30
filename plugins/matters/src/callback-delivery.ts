import { randomUUID } from 'node:crypto';
import { selectExchanges } from '@ai-pier/core/timeline';
import {
  extractMentionDigest,
  PierError,
  type Detail,
  type Receipt,
  type Session,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  callback,
  childBusy,
  delegationRearmMeta,
  isRecoverableSupervisorUnavailable,
  type CallbackCandidate,
  type CallbackSignal,
  type ReviewTerminal,
} from './callback-state.ts';
import { emitTransition } from './events.ts';
import { formatMatterCallbackEnvelope, type MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export function fullReply(detail: Detail, anchoredReplyId?: string, afterReplyId?: string) {
  const isFinalAssistant = (m: Detail['messages'][number]) =>
    m.role === 'assistant' &&
    !m.provisional &&
    !m.presentation &&
    m.phase !== 'commentary' &&
    Boolean(m.text.trim());
  if (anchoredReplyId) {
    const idx = detail.messages.findIndex((m) => m.id === anchoredReplyId && isFinalAssistant(m));
    if (idx < 0) return undefined;
    const anchored = detail.messages[idx]!;
    // Strictly bound to messages strictly AFTER both `afterReplyId` (previous round's reply)
    // and the latest `user` message before `anchoredReplyId`, and AT OR BEFORE `anchoredReplyId`
    // so neither earlier rounds nor later appends leak into this round's reply.
    const afterIdx =
      afterReplyId && afterReplyId !== anchoredReplyId
        ? detail.messages.findIndex((m) => m.id === afterReplyId)
        : -1;
    let lastUserIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      if (detail.messages[i]!.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const startExclusive = Math.max(afterIdx >= 0 && afterIdx < idx ? afterIdx : -1, lastUserIdx);
    const startIdx = startExclusive + 1;
    const bounded = detail.messages.slice(startIdx, idx + 1);
    if (anchored.turnId) {
      const sameTurn = bounded.filter((m) => m.turnId === anchored.turnId && isFinalAssistant(m));
      if (sameTurn.length) return sameTurn.map((m) => m.text).join('\n\n');
    }
    // Without native `turnId`, collect all non-commentary final assistant bubbles in
    // `(startExclusive, idx]` directly rather than letting `selectExchanges()` split
    // consecutive `phase: 'final_answer'` bubbles into separate exchanges.
    const answers = bounded.filter(isFinalAssistant);
    if (answers.length) return answers.map((m) => m.text).join('\n\n');
    return anchored.text;
  }
  const turn = detail.turns?.at(-1);
  if (turn && turn.status !== 'completed') return;
  const turnMessages = turn && detail.messages.filter((m) => m.turnId === turn.id);
  const latest = turnMessages?.length
    ? turnMessages
    : selectExchanges(detail.messages).at(-1)?.answer;
  if (!latest || (turn && !turnMessages?.length && latest.some((m) => m.turnId))) return;
  return latest
    .filter(isFinalAssistant)
    .map((m) => m.text)
    .join('\n\n');
}

export function resolveAnchoredReviewReply(
  detail: Detail | undefined,
  delegation: MatterDelegation,
): { finalReply?: string; digest?: string; anchored: boolean } {
  const childLast = callback(delegation).child?.last;
  const isFailedOrInterrupted =
    delegation.lastChildActivity === 'failed' ||
    delegation.lastChildActivity === 'interrupted' ||
    childLast?.state === 'failed' ||
    childLast?.state === 'interrupted';
  const anchoredId = childLast?.reply;

  if (delegation.status !== 'reviewing') {
    return { finalReply: undefined, anchored: false };
  }

  // A failed/interrupted round without its own fresh reply MUST NOT inherit or replay
  // a previous round's completed answer (`FIRST_ANSWER`) in either `finalReply` or `digest`.
  if (isFailedOrInterrupted && !anchoredId) {
    const safeFailureDigest =
      delegation.lastSummary &&
      (delegation.lastSummary.startsWith('[执行失败]') ||
        delegation.lastSummary.startsWith('[已中断]'))
        ? delegation.lastSummary
        : delegation.lastChildActivity === 'failed' || childLast?.state === 'failed'
          ? '[执行失败] 本轮执行失败'
          : '[已中断] 本轮执行已中断';
    return {
      finalReply: undefined,
      digest: safeFailureDigest,
      anchored: true,
    };
  }

  if (!anchoredId) {
    // When `childLast` explicitly recorded an `idle` round with no final assistant reply
    // (e.g. a tool-only / commentary-only turn), use the persisted round summary directly
    // and never scrape older turns from `detail`.
    if (childLast?.state === 'idle' && delegation.lastSummary) {
      return {
        finalReply: undefined,
        digest: delegation.lastSummary,
        anchored: true,
      };
    }
    return {
      finalReply: detail ? fullReply(detail) : undefined,
      anchored: false,
    };
  }

  const persisted = delegationRearmMeta(delegation)?.anchoredReply;
  const afterReplyId = persisted?.id === anchoredId ? persisted.afterReplyId : undefined;
  const fromDetail = detail ? fullReply(detail, anchoredId, afterReplyId) : undefined;
  const text = fromDetail ?? (persisted?.id === anchoredId ? persisted.text : undefined);
  if (text) {
    let digest: string;
    if (fromDetail && detail) {
      const idx = detail.messages.findIndex((m) => m.id === anchoredId);
      const afterIdx =
        afterReplyId && afterReplyId !== anchoredId
          ? detail.messages.findIndex((m) => m.id === afterReplyId)
          : -1;
      let lastUserIdx = -1;
      for (let i = idx - 1; i >= 0; i--) {
        if (detail.messages[i]!.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const startExclusive = Math.max(afterIdx >= 0 && afterIdx < idx ? afterIdx : -1, lastUserIdx);
      const startIdx = startExclusive + 1;
      const slicedDetail: Detail =
        idx >= 0 ? { ...detail, messages: detail.messages.slice(startIdx, idx + 1) } : detail;
      digest = extractMentionDigest(slicedDetail) ?? text.trim().slice(0, 600);
    } else {
      digest = text.trim().slice(0, 600);
    }
    return {
      finalReply: text,
      digest,
      anchored: true,
    };
  }
  // Legacy row whose anchored reply slid out of the history window and has no persisted
  // `anchoredReply`: fall back ONLY to the persisted delegation summary (never extract a
  // newer generation's answer from `detail`).
  return {
    finalReply: undefined,
    digest: delegation.lastSummary,
    anchored: true,
  };
}

interface Options {
  stopped(): boolean;
  blocked(child: string): boolean;
  schedule(supervisor: string, attempt: number): void;
  scheduleImmediate?(supervisor: string): void;
  onSupervisorUnavailable?(supervisor: string): void;
  retryLimit: number;
}

export class CallbackDelivery {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: Options;

  constructor(store: MattersStoreLike, host: PierPluginServerHost, options: Options) {
    this.store = store;
    this.host = host;
    this.options = options;
  }

  private async record(d: MatterDelegation, observation: CallbackSignal) {
    if (this.options.stopped()) return;
    const updated = await this.store.transitionDelegation(d.id, { expected: d, observation });
    if (!updated) return;
    if (updated.status === 'completed') {
      await emitTransition(
        this.host,
        this.store,
        'delegation.completed',
        updated,
        'supervisor_review_turn_idle',
      );
    } else if (updated.status === 'needs-human') {
      await emitTransition(this.host, this.store, 'delegation.escalated', updated);
      if (isRecoverableSupervisorUnavailable(updated)) {
        this.options.onSupervisorUnavailable?.(updated.supervisorSessionId);
      }
    }
    this.host.notifyWorkspaceChange();
    return updated;
  }

  private async lookup(supervisor: string, requestId: string): Promise<CallbackSignal> {
    try {
      const op = await this.host.readOperation(requestId);
      if (!op) return { kind: 'unconfirmed', code: 'operation_not_found' };
      if (op.requestId !== requestId || op.sessionId !== supervisor)
        return { kind: 'unconfirmed', code: 'operation_mismatch' };
      if (op.state === 'completed' && op.receipt) return { kind: 'ack', receipt: op.receipt };
      if (op.state === 'failed') return { kind: 'failure', code: op.error?.code ?? 'send_failed' };
      return { kind: 'unconfirmed', code: op.state === 'completed' ? 'receipt_missing' : op.state };
    } catch (error) {
      const code = error instanceof PierError ? error.code : 'operation_lookup_failed';
      this.host.log('warn', 'pier.matters.callback_lookup_failed', {
        supervisorSessionId: supervisor,
        requestId,
        code,
      });
      return { kind: 'unconfirmed', code };
    }
  }

  private async resolveAuthoritativeTerminal(
    d: MatterDelegation,
    requestId: string,
    knownTurnId: string | undefined,
    detailCache: Map<string, Detail | null>,
  ): Promise<ReviewTerminal | undefined> {
    let turnId = knownTurnId;
    if (!turnId) {
      try {
        const op = await this.host.readOperation(requestId);
        if (
          op &&
          op.requestId === requestId &&
          op.sessionId === d.supervisorSessionId &&
          op.state === 'completed' &&
          op.receipt &&
          !op.receipt.queuedId &&
          op.receipt.turnId
        ) {
          turnId = op.receipt.turnId;
        }
      } catch (error) {
        this.host.log('warn', 'pier.matters.delivered_operation_lookup_failed', {
          supervisorSessionId: d.supervisorSessionId,
          requestId,
          code: error instanceof PierError ? error.code : 'operation_lookup_failed',
        });
      }
    }

    let detail = detailCache.get(d.supervisorSessionId);
    if (detail === undefined) {
      try {
        detail = (await this.host.readSession(d.supervisorSessionId, 12)) ?? null;
      } catch (error) {
        this.host.log('warn', 'pier.matters.delivered_session_lookup_failed', {
          supervisorSessionId: d.supervisorSessionId,
          requestId,
          code: error instanceof PierError ? error.code : 'session_lookup_failed',
        });
        detail = null;
      }
      detailCache.set(d.supervisorSessionId, detail);
    }
    if (!detail) return undefined;

    if (!turnId) {
      const committedUser = detail.messages.find(
        (m) =>
          m.role === 'user' &&
          !m.provisional &&
          m.sourceMessageId === requestId &&
          typeof m.turnId === 'string' &&
          m.turnId.length > 0,
      );
      turnId = committedUser?.turnId;
    }
    if (!turnId) return undefined;

    const matchedTurn = detail.turns?.find((t) => t.id === turnId);
    if (!matchedTurn) return undefined;
    if (matchedTurn.status === 'completed') {
      return { type: 'turn.completed', requestId, turnId };
    }
    if (matchedTurn.status === 'failed') {
      return { type: 'turn.failed', requestId, turnId };
    }
    if (matchedTurn.status === 'interrupted') {
      return { type: 'turn.interrupted', requestId, turnId };
    }
    return undefined;
  }

  // Reconcile one native operation per batch. Absence is never proof of non-delivery.
  async reconcile(delegations: MatterDelegation[]) {
    const operations = new Map<string, CallbackSignal>();
    const supervisorDetails = new Map<string, Detail | null>();
    for (const d of delegations) {
      if (this.options.stopped()) return;
      const state = callback(d).delivery;
      if (
        state?.phase === 'delivered' &&
        !childBusy(d) &&
        !this.options.blocked(d.childSessionId)
      ) {
        if (state.early) {
          await this.record(d, { kind: 'terminal', event: state.early });
          continue;
        }
        if (d.status === 'reviewing') {
          const authoritative = await this.resolveAuthoritativeTerminal(
            d,
            state.requestId,
            state.turnId,
            supervisorDetails,
          );
          if (authoritative) {
            await this.record(d, { kind: 'terminal', event: authoritative });
          }
        }
        continue;
      }
      if (!state || (state.phase !== 'sending' && state.phase !== 'unconfirmed')) continue;
      const key = d.supervisorSessionId + ':' + state.requestId;
      const signal =
        operations.get(key) ?? (await this.lookup(d.supervisorSessionId, state.requestId));
      operations.set(key, signal);
      await this.record(d, signal);
    }
  }

  async terminal(supervisor: string, event: ReviewTerminal) {
    if (!event.requestId && !event.turnId) return;
    const list = await this.store.listDelegations({
      supervisorSessionId: supervisor,
      onlyCallbacks: true,
    });
    const pending: MatterDelegation[] = [];
    for (const d of list) {
      const delivery = callback(d).delivery;
      if (!delivery || d.status !== 'reviewing') continue;
      if (this.options.blocked(d.childSessionId) && !childBusy(d)) continue;
      await this.record(d, { kind: 'terminal', event });
      if (delivery.phase === 'unconfirmed' || delivery.phase === 'sending') pending.push(d);
    }
    await this.reconcile(pending);
  }

  async send(
    supervisor: string,
    candidates: CallbackCandidate[],
    sessions: Map<string, Session>,
    titles: Map<string, string>,
  ) {
    const busy = candidates.find((c) => callback(c.delegation).delivery?.phase === 'busy');
    const deferred = busy && callback(busy.delegation).delivery;
    // Both `busy` (`send_in_progress`) and `retry_wait` are definite pre-delivery
    // rejections, and every retry re-renders the callback envelope from the latest
    // child state (title/digest may legitimately change). Mint a fresh requestId on
    // every retry so SendJournal / operationRoute digest checks never collide, while
    // keeping `busy` batch isolation via `deferred.requestId`.
    const requestId = randomUUID();
    // Bound metadata even for batches of escalations. Remaining pending
    // rows are picked up when this supervisor next goes idle.
    const selected = (
      deferred
        ? candidates.filter(
            (c) => callback(c.delegation).delivery?.requestId === deferred.requestId,
          )
        : candidates.filter((c) => {
            const phase = callback(c.delegation).delivery?.phase;
            return phase === undefined || phase === 'retry_wait';
          })
    ).slice(0, 32);
    if (!selected.length || this.options.stopped()) return false;
    const supervisorBinding = await this.store.getBinding(supervisor);
    if (supervisorBinding?.handedOverTo) {
      let liveTarget = supervisorBinding.handedOverTo;
      const seen = new Set<string>([supervisor, liveTarget]);
      for (let hop = 0; hop < 8; hop++) {
        const nextBinding = await this.store.getBinding(liveTarget);
        if (!nextBinding?.handedOverTo || seen.has(nextBinding.handedOverTo)) break;
        seen.add(nextBinding.handedOverTo);
        liveTarget = nextBinding.handedOverTo;
      }
      this.host.log('info', 'pier.matters.callback_aborted_demoted_supervisor', {
        supervisorSessionId: supervisor,
        redirectedToSessionId: liveTarget,
        delegationCount: selected.length,
      });
      this.options.scheduleImmediate?.(liveTarget);
      return false;
    }
    if (
      !supervisorBinding ||
      supervisorBinding.role !== 'coordinator' ||
      supervisorBinding.workState === 'archived'
    ) {
      this.host.log('info', 'pier.matters.callback_aborted_ineligible_supervisor', {
        supervisorSessionId: supervisor,
        role: supervisorBinding?.role ?? 'unbound',
        workState: supervisorBinding?.workState ?? 'unbound',
        delegationCount: selected.length,
      });
      return false;
    }
    const batch = await this.store.claimCallbacks({
      supervisor,
      requestId,
      candidates: selected,
    });
    if (!batch.length || this.options.stopped()) return false;
    // A handover can transfer only part of a multi-matter batch.
    const current = await this.store.listDelegations({
      supervisorSessionId: supervisor,
      onlyCallbacks: true,
    });
    const live = new Set(
      current.filter((d) => callback(d).delivery?.requestId === requestId).map((d) => d.id),
    );
    const claimed = batch.filter((d) => live.has(d.id));
    for (const d of batch) {
      if (live.has(d.id)) continue;
      const target = (await this.store.getDelegation(d.id))?.supervisorSessionId;
      if (target && target !== supervisor) this.options.scheduleImmediate?.(target);
    }
    if (!claimed.length || this.options.stopped()) return false;
    // Final boundary re-check immediately before invoking sendSystemMessage: if the
    // supervisor was demoted, archived, or handed over between claim and send, release
    // the sending claim cleanly without dispatching to an ineligible session.
    const liveSupervisor = await this.store.getBinding(supervisor);
    if (
      !liveSupervisor ||
      liveSupervisor.role !== 'coordinator' ||
      liveSupervisor.workState === 'archived' ||
      Boolean(liveSupervisor.handedOverTo)
    ) {
      for (const d of claimed) {
        const claimedDelivery = callback(d).delivery;
        if (!claimedDelivery) continue;
        await this.record(d, {
          kind: 'abort_ineligible',
          requestId: claimedDelivery.requestId,
          attempt: claimedDelivery.attempt,
        });
      }
      if (liveSupervisor?.handedOverTo) {
        let liveTarget = liveSupervisor.handedOverTo;
        const seen = new Set<string>([supervisor, liveTarget]);
        for (let hop = 0; hop < 8; hop++) {
          const nextBinding = await this.store.getBinding(liveTarget);
          if (!nextBinding?.handedOverTo || seen.has(nextBinding.handedOverTo)) break;
          seen.add(nextBinding.handedOverTo);
          liveTarget = nextBinding.handedOverTo;
        }
        this.host.log('info', 'pier.matters.callback_aborted_demoted_supervisor', {
          supervisorSessionId: supervisor,
          redirectedToSessionId: liveTarget,
          delegationCount: claimed.length,
        });
        this.options.scheduleImmediate?.(liveTarget);
      } else {
        this.host.log('info', 'pier.matters.callback_aborted_ineligible_supervisor', {
          supervisorSessionId: supervisor,
          role: liveSupervisor?.role ?? 'unbound',
          workState: liveSupervisor?.workState ?? 'unbound',
          delegationCount: claimed.length,
        });
      }
      return false;
    }
    const reports = new Map(selected.map((c) => [c.delegation.id, c]));
    const text = formatMatterCallbackEnvelope(
      claimed.map((d) => ({
        delegationId: d.id,
        childSessionId: d.childSessionId,
        childTitle: sessions.get(d.childSessionId)?.title || d.childSessionId,
        matterId: d.matterId,
        matterTitle: titles.get(d.matterId)!,
        goal: d.goal,
        status: d.status,
        autoRounds: d.autoRounds,
        maxAutoRounds: d.maxAutoRounds,
        finalReply: reports.get(d.id)?.finalReply,
        digest: reports.get(d.id)?.digest ?? '（暂无法拉取子会话最新摘要，请查看会话详情）',
        receipt: d.receipt,
        lastChildActivity: d.lastChildActivity,
        lastFailure: reports.get(d.id)?.lastFailure,
        escalationReason: d.escalation?.reason,
        escalationOptions: d.escalation?.options,
        doneWhen: d.doneWhen,
      })),
    );
    let receipt: Receipt;
    try {
      receipt = await this.host.sendSystemMessage(supervisor, text, requestId);
    } catch (error) {
      const code = error instanceof PierError ? error.code : 'send_failed';
      let attempt = 0;
      for (const d of claimed) {
        const updated = await this.record(d, {
          kind: 'failure',
          code,
          busyLimit: this.options.retryLimit,
        });
        if (updated?.pendingCallback) attempt = callback(updated).delivery!.attempt;
      }
      if (attempt) {
        this.host.log('warn', 'pier.matters.supervisor_wake_deferred', {
          supervisorSessionId: supervisor,
          requestId,
          code,
          attempt,
          delegationCount: claimed.length,
        });
        this.options.schedule(supervisor, attempt);
      } else {
        this.host.log('warn', 'pier.matters.supervisor_wake_failed', {
          supervisorSessionId: supervisor,
          requestId,
          code,
        });
      }
      return false;
    }
    // A storage failure after acknowledgement must leave the original claim
    // reconcilable, never enter the native send error path.
    for (const d of claimed) await this.record(d, { kind: 'ack', receipt });
    this.host.log('info', 'pier.matters.supervisor_woken', {
      supervisorSessionId: supervisor,
      requestId,
      delegationCount: claimed.length,
    });
    return true;
  }
}
