import { runCallbackAttempt } from './callback-attempt.ts';
import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type Receipt, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/plugin';
import { followHandoverChain, selectCallbackSendPlan } from './callback-batching.ts';
import {
  findCommittedCallbackMessage,
  reconcileUnconfirmedDelivery,
  resolveUnconfirmedBackoffMs,
  type OperationLookupResult,
} from './callback-reconcile.ts';
import {
  callback,
  childBusy,
  isRecoverableSupervisorUnavailable,
  type CallbackCandidate,
  type CallbackSignal,
  type ReviewTerminal,
} from './callback-state.ts';
import { emitTransition } from './events.ts';
import { formatMatterCallbackEnvelope, resolveSupervisorHasMcp } from './callback-envelope.ts';
import type { MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export { fullReply, resolveAnchoredReviewReply } from './callback-reply.ts';

interface Options {
  stopped(): boolean;
  isShuttingDown?(): boolean;
  blocked(child: string): boolean;
  schedule(supervisor: string, attempt: number): void;
  scheduleImmediate?(supervisor: string): void;
  scheduleUnconfirmed?(delegationId: string, delayMs: number): void;
  cancelUnconfirmed?(delegationId: string): void;
  onSupervisorUnavailable?(supervisor: string): void;
  onSystemEscalated?(delegation: MatterDelegation): void;
  unconfirmedBackoffMs?: readonly number[];
  unconfirmedMaxWindowMs?: number;
  now?: () => number;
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

  private isShuttingDown(): boolean {
    return Boolean(this.options.isShuttingDown?.()) || Boolean(this.host.isShuttingDown?.());
  }

  private async record(d: MatterDelegation, observation: CallbackSignal) {
    if (this.options.stopped()) return;
    const updated = await this.store.transitionDelegation(d.id, { expected: d, observation });
    if (!updated) return;
    if (callback(updated).delivery?.phase !== 'unconfirmed') {
      this.options.cancelUnconfirmed?.(updated.id);
    }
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
      if (updated.escalation?.raisedBy === 'system') {
        this.options.onSystemEscalated?.(updated);
      }
    }
    this.host.notifyWorkspaceChange();
    return updated;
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
      const committedUser = findCommittedCallbackMessage(detail, requestId);
      if (
        committedUser &&
        typeof committedUser.turnId === 'string' &&
        committedUser.turnId.length > 0
      ) {
        turnId = committedUser.turnId;
      }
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

  // Reconcile one native operation per batch using the 4-tier single-source-of-truth tree.
  async reconcile(
    delegations: MatterDelegation[],
    prefetchedOperation?: PluginOperationRecord,
  ): Promise<void> {
    const operationCache = new Map<string, OperationLookupResult>();
    if (prefetchedOperation) {
      operationCache.set(`${prefetchedOperation.sessionId}:${prefetchedOperation.requestId}`, {
        ok: true,
        operation: prefetchedOperation,
      });
    }
    const supervisorDetails = new Map<string, Detail | null>();
    for (const d of delegations) {
      if (this.options.stopped() || this.isShuttingDown()) return;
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
      const decision = await reconcileUnconfirmedDelivery(
        {
          host: this.host,
          retryLimit: this.options.retryLimit,
          unconfirmedBackoffMs: this.options.unconfirmedBackoffMs,
          unconfirmedMaxWindowMs: this.options.unconfirmedMaxWindowMs,
          now: this.options.now,
          detailCache: supervisorDetails,
          operationCache,
        },
        d,
        state,
      );
      if (this.options.stopped()) return;
      const updated = await this.record(d, decision.signal);
      if (!updated) continue;
      if (
        decision.checkAuthoritativeTerminal &&
        updated.status === 'reviewing' &&
        callback(updated).delivery?.phase === 'delivered' &&
        !childBusy(updated) &&
        !this.options.blocked(updated.childSessionId) &&
        !this.isShuttingDown()
      ) {
        const authoritative = await this.resolveAuthoritativeTerminal(
          updated,
          state.requestId,
          callback(updated).delivery?.turnId,
          supervisorDetails,
        );
        if (authoritative) {
          await this.record(updated, { kind: 'terminal', event: authoritative });
        }
      } else if (decision.scheduleRetryFlush && updated.pendingCallback && !this.isShuttingDown()) {
        const nextAttempt = Math.max(1, callback(updated).delivery?.attempt ?? 1);
        this.options.schedule(updated.supervisorSessionId, nextAttempt);
      } else if (
        decision.scheduleReconcileAfterMs !== undefined &&
        callback(updated).delivery?.phase === 'unconfirmed' &&
        !this.isShuttingDown()
      ) {
        this.options.scheduleUnconfirmed?.(updated.id, decision.scheduleReconcileAfterMs);
      }
    }
  }

  async reconcileDelegation(delegationId: string): Promise<void> {
    if (this.options.stopped() || this.isShuttingDown()) return;
    const delegation = await this.store.getDelegation(delegationId);
    if (!delegation) return;
    const phase = callback(delegation).delivery?.phase;
    if (phase !== 'unconfirmed' && phase !== 'sending') return;
    await this.reconcile([delegation]);
  }

  async reconcileByOperation(record: PluginOperationRecord): Promise<void> {
    if (this.options.stopped() || this.isShuttingDown()) return;
    const list = await this.store.listDelegations({
      supervisorSessionId: record.sessionId,
      onlyCallbacks: true,
    });
    const matched = list.filter((d) => {
      const delivery = callback(d).delivery;
      return (
        delivery !== undefined &&
        (delivery.phase === 'unconfirmed' || delivery.phase === 'sending') &&
        delivery.requestId === record.requestId
      );
    });
    if (!matched.length) return;
    await this.reconcile(matched, record);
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

  private async abortClaimed(claimed: readonly MatterDelegation[], preserveReplay = false) {
    for (const d of claimed) {
      const claimedDelivery = callback(d).delivery;
      if (!claimedDelivery) continue;
      await this.record(d, {
        kind: 'abort_ineligible',
        requestId: claimedDelivery.requestId,
        attempt: claimedDelivery.attempt,
        ...(preserveReplay && { preserveReplay: true }),
      });
    }
  }

  private async markBatchUnconfirmed(claimed: readonly MatterDelegation[], code: string) {
    const delayMs = resolveUnconfirmedBackoffMs(0, this.options.unconfirmedBackoffMs);
    for (const d of claimed) {
      const updated = await this.record(d, { kind: 'unconfirmed', code });
      if (
        updated &&
        callback(updated).delivery?.phase === 'unconfirmed' &&
        !this.isShuttingDown()
      ) {
        this.options.scheduleUnconfirmed?.(updated.id, delayMs);
      }
    }
  }

  async send(
    supervisor: string,
    candidates: CallbackCandidate[],
    sessions: Map<string, Session>,
    titles: Map<string, string>,
  ) {
    // CR-03 zero-duplicate invariant:
    // - `replayRequestId === true` (`operation_not_found` reconcile retry) MUST replay the
    //   EXACT original `requestId` and byte-identical `pendingPayloadText` without mixing
    //   in any new delegations, so SendJournal primary-key deduplication blocks double-send
    //   even when a peer instance is still blocked inside `prepareSend()`.
    // - Normal pre-delivery rejections (`busy` / `retry_wait`) re-render from latest state
    //   with a fresh UUID while preserving `busy` batch isolation.
    const { selected, replayRequestId, replayPayloadText } = selectCallbackSendPlan(
      supervisor,
      candidates,
      32,
    );
    const requestId = replayRequestId ?? randomUUID();
    if (!selected.length || this.options.stopped() || this.isShuttingDown()) return false;
    const supervisorBinding = await this.store.getBinding(supervisor);
    if (supervisorBinding?.handedOverTo) {
      const liveTarget = await followHandoverChain(
        this.store,
        supervisor,
        supervisorBinding.handedOverTo,
      );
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
    const supervisorHasMcp = await resolveSupervisorHasMcp(this.host, supervisor, sessions);
    const reports = new Map(selected.map((c) => [c.delegation.id, c]));
    const formatEnvelope = (claimedSubset: readonly MatterDelegation[], reqId: string) =>
      formatMatterCallbackEnvelope(
        claimedSubset.map((d) => ({
          delegationId: d.id,
          childSessionId: d.childSessionId,
          childTitle: sessions.get(d.childSessionId)?.title || d.childSessionId,
          matterId: d.matterId,
          matterTitle: titles.get(d.matterId)!,
          goal: d.goal,
          status: d.status,
          autoRounds: d.autoRounds,
          maxAutoRounds: d.maxAutoRounds,
          finalReply: supervisorHasMcp ? undefined : reports.get(d.id)?.finalReply,
          digest: reports.get(d.id)?.digest ?? '（暂无法拉取子会话最新摘要，请查看会话详情）',
          receipt: d.receipt,
          lastChildActivity: d.lastChildActivity,
          lastFailure: reports.get(d.id)?.lastFailure,
          escalationReason: d.escalation?.reason,
          escalationOptions: d.escalation?.options,
          doneWhen: d.doneWhen,
        })),
        { requestId: reqId, supervisorHasMcp },
      );
    return this.deliverClaimed(supervisor, selected, requestId, formatEnvelope, replayPayloadText);
  }

  private async deliverClaimed(
    supervisor: string,
    selected: CallbackCandidate[],
    requestId: string,
    formatEnvelope: (items: readonly MatterDelegation[], requestId: string) => string,
    replayPayloadText?: string,
  ) {
    const batch = await this.store.claimCallbacks({
      supervisor,
      requestId,
      candidates: selected,
      ...(replayPayloadText !== undefined ? { replayPayloadText } : { formatEnvelope }),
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
    let claimed = batch.filter((d) => live.has(d.id));
    for (const d of batch) {
      if (live.has(d.id)) continue;
      const target = (await this.store.getDelegation(d.id))?.supervisorSessionId;
      if (target && target !== supervisor) this.options.scheduleImmediate?.(target);
    }
    if (!claimed.length || this.options.stopped()) return false;
    // If a partial handover shrunk a brand-new batch between claim and send, re-snapshot
    // the surviving subset's exact payload in-place before dispatch so persisted
    // `pendingPayloadText` stays byte-identical to what is actually sent.
    if (!replayPayloadText && claimed.length < batch.length) {
      const shrunkText = formatEnvelope(claimed, requestId);
      const resnapshotted: MatterDelegation[] = [];
      for (const d of claimed) {
        const updated = await this.store.transitionDelegation(d.id, {
          expected: d,
          observation: { kind: 'resnapshot', requestId, payloadText: shrunkText },
        });
        if (updated) resnapshotted.push(updated);
      }
      if (!resnapshotted.length || this.options.stopped()) return false;
      if (resnapshotted.length < claimed.length) {
        await this.abortClaimed(resnapshotted);
        this.options.scheduleImmediate?.(supervisor);
        return false;
      }
      claimed = resnapshotted;
    }
    if (this.isShuttingDown()) {
      await this.abortClaimed(claimed, replayPayloadText !== undefined);
      this.host.log('info', 'pier.matters.callback_aborted_shutting_down', {
        supervisorSessionId: supervisor,
        requestId,
        delegationCount: claimed.length,
      });
      return false;
    }
    return runCallbackAttempt(this.store, requestId, async () => {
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
        await this.abortClaimed(claimed);
        if (liveSupervisor?.handedOverTo) {
          const liveTarget = await followHandoverChain(
            this.store,
            supervisor,
            liveSupervisor.handedOverTo,
          );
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
      const text =
        replayPayloadText ??
        callback(claimed[0]!).delivery?.pendingPayloadText ??
        formatEnvelope(claimed, requestId);
      let receipt: Receipt;
      try {
        receipt = await this.host.sendSystemMessage(supervisor, text, requestId);
      } catch (error) {
        const code = error instanceof PierError ? error.code : 'send_failed';
        if (
          replayPayloadText !== undefined &&
          code === 'send_in_progress' &&
          typeof this.host.readOperation === 'function'
        ) {
          try {
            const existingOp = await this.host.readOperation(requestId);
            if (
              existingOp &&
              existingOp.requestId === requestId &&
              existingOp.sessionId === supervisor
            ) {
              if (existingOp.state === 'completed' && existingOp.receipt) {
                for (const d of claimed) {
                  await this.record(d, { kind: 'ack', receipt: existingOp.receipt });
                }
                return true;
              }
              if (existingOp.state === 'submitted' || existingOp.state === 'unknown') {
                await this.markBatchUnconfirmed(claimed, existingOp.state);
                return false;
              }
            }
          } catch (probeError) {
            this.host.log('warn', 'pier.matters.callback_replay_probe_failed', {
              supervisorSessionId: supervisor,
              requestId,
              code: probeError instanceof PierError ? probeError.code : 'operation_lookup_failed',
            });
          }
        }
        if (code === 'delivery_unknown') {
          await this.markBatchUnconfirmed(claimed, 'delivery_unknown');
          this.host.log('warn', 'pier.matters.supervisor_wake_unconfirmed', {
            supervisorSessionId: supervisor,
            requestId,
            code,
            delegationCount: claimed.length,
          });
          return false;
        }
        let deferredRetry = false;
        let attempt = 0;
        for (const d of claimed) {
          const updated = await this.record(d, {
            kind: 'failure',
            code,
            busyLimit: this.options.retryLimit,
          });
          if (updated?.pendingCallback) {
            deferredRetry = true;
            attempt = Math.max(attempt, callback(updated).delivery?.attempt ?? 0);
          }
        }
        if (deferredRetry) {
          this.host.log('warn', 'pier.matters.supervisor_wake_deferred', {
            supervisorSessionId: supervisor,
            requestId,
            code,
            attempt,
            delegationCount: claimed.length,
          });
          if (!this.isShuttingDown()) {
            this.options.schedule(supervisor, Math.max(1, attempt));
          }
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
    });
  }
}
