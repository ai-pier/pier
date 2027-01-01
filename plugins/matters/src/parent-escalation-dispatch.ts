import { randomUUID } from 'node:crypto';
import { PierError, type Activity } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { classifyCallbackFailure } from './callback-errors.ts';
import {
  delegationEscalationAlertedRevision,
  delegationEscalationAlertRequestId,
  delegationEscalationAlertState,
} from './callback-state.ts';
import { isSupervisorBusy } from './child-round.ts';
import {
  formatParentEscalationAlertEnvelope,
  MAX_PARENT_ESCALATION_BATCH,
  resolveSingleHopParentTarget,
  type VerifiedParentAlert,
} from './parent-escalation-format.ts';
import {
  previousRevisionForClaimed,
  probeParentAlertSendInProgress,
} from './parent-escalation-recovery.ts';
import type { MattersStoreLike } from './store-types.ts';

export interface ClaimedParentAlert {
  item: VerifiedParentAlert;
  previousRevision: number | null;
}

export interface ParentEscalationDispatchGroup {
  parentCoordId: string;
  claimedRequestId?: string;
  items: VerifiedParentAlert[];
}

export interface ParentEscalationDispatchCallbacks {
  getActivity(sessionId: string): Activity | undefined;
  isStopping(): boolean;
  isClosed(): boolean;
  getIdleSeq(sessionId: string): number;
  hasBusySinceIdle(sessionId: string, idleSeq: number): boolean;
  deferVerified(items: readonly VerifiedParentAlert[], claimedRequestId?: string): void;
  scheduleTransientBackoff(items: readonly VerifiedParentAlert[]): void;
  clearRetryAttempts(items: readonly VerifiedParentAlert[]): void;
  scheduleDeferredIdleRetry(parentCoordId: string, retryIdleSeq: number): void;
}

async function rollbackClaims(
  store: MattersStoreLike,
  host: PierPluginServerHost,
  isClosed: () => boolean,
  claimed: readonly ClaimedParentAlert[],
  requestId: string,
): Promise<void> {
  if (isClosed()) return;
  for (const { item, previousRevision } of claimed) {
    try {
      await store.releaseDelegationEscalationAlert(
        item.delegation.id,
        item.delegation.escalationRevision,
        previousRevision,
        requestId,
      );
    } catch (error) {
      host.log('warn', 'pier.matters.parent_escalation_rollback_failed', {
        delegationId: item.delegation.id,
        code: error instanceof PierError ? error.code : 'rollback_failed',
      });
    }
  }
}

async function settleAlertState(
  store: MattersStoreLike,
  host: PierPluginServerHost,
  claimed: readonly ClaimedParentAlert[],
  requestId: string,
  state: 'delivered' | 'failed',
): Promise<void> {
  for (const { item } of claimed) {
    try {
      if (state === 'delivered') {
        await store.markDelegationEscalationAlertDelivered(
          item.delegation.id,
          item.delegation.escalationRevision,
          requestId,
        );
      } else {
        await store.markDelegationEscalationAlertFailed(
          item.delegation.id,
          item.delegation.escalationRevision,
          requestId,
        );
      }
    } catch (error) {
      host.log('warn', 'pier.matters.parent_escalation_state_update_failed', {
        delegationId: item.delegation.id,
        requestId,
        targetState: state,
        code: error instanceof PierError ? error.code : 'state_update_failed',
      });
    }
  }
}

/**
 * Execute pre-send TOCTOU verification, two-phase CAS (`claimed` -> `delivered`),
 * native dispatch, and unified pre-delivery transient rollback for one isolated
 * parent-coordinator escalation batch.
 */
export async function dispatchParentEscalationGroup(
  store: MattersStoreLike,
  host: PierPluginServerHost,
  group: ParentEscalationDispatchGroup,
  cb: ParentEscalationDispatchCallbacks,
): Promise<void> {
  const { parentCoordId, claimedRequestId, items: rawBucket } = group;
  if (cb.isStopping()) return;

  const sortedBucket = [...rawBucket].sort((a, b) =>
    a.delegation.id.localeCompare(b.delegation.id),
  );
  const batchSlice = sortedBucket.slice(0, MAX_PARENT_ESCALATION_BATCH);
  cb.deferVerified(sortedBucket.slice(MAX_PARENT_ESCALATION_BATCH), claimedRequestId);

  if (isSupervisorBusy(cb.getActivity(parentCoordId))) {
    cb.deferVerified(batchSlice, claimedRequestId);
    return;
  }

  // Final pre-send TOCTOU re-verification: discard delegations resolved/changed before send.
  const verified: VerifiedParentAlert[] = [];
  for (const item of batchSlice) {
    if (cb.isStopping()) return;
    const fresh = await store.getDelegation(item.delegation.id);
    if (cb.isStopping() || !fresh) continue;
    if (claimedRequestId) {
      if (
        delegationEscalationAlertedRevision(fresh) !== fresh.escalationRevision ||
        delegationEscalationAlertState(fresh) !== 'claimed' ||
        delegationEscalationAlertRequestId(fresh) !== claimedRequestId
      ) {
        continue;
      }
    }
    const freshTarget = await resolveSingleHopParentTarget(
      store,
      fresh,
      claimedRequestId ? { includeAlerted: true } : undefined,
    );
    if (cb.isStopping() || !freshTarget) continue;
    if (freshTarget.parentCoordinatorSessionId !== parentCoordId) {
      cb.deferVerified([freshTarget], claimedRequestId);
      continue;
    }
    verified.push(freshTarget);
  }
  if (cb.isStopping() || verified.length === 0) return;

  if (isSupervisorBusy(cb.getActivity(parentCoordId))) {
    cb.deferVerified(verified, claimedRequestId);
    return;
  }

  const requestId = claimedRequestId ?? randomUUID();
  const claimed: ClaimedParentAlert[] = [];
  if (claimedRequestId) {
    for (const item of verified) {
      claimed.push({
        item,
        previousRevision: previousRevisionForClaimed(item.delegation.escalationRevision),
      });
    }
  } else {
    // Atomic SQLite/PostgreSQL two-phase CAS (`claimed` + `requestId`) before send.
    for (const item of verified) {
      if (cb.isStopping()) break;
      const res = await store.claimDelegationEscalationAlert(
        item.delegation.id,
        item.delegation.escalationRevision,
        requestId,
      );
      if (res.claimed) claimed.push({ item, previousRevision: res.previousRevision });
    }
  }
  if (claimed.length === 0) return;

  if (cb.isStopping()) {
    if (!claimedRequestId) await rollbackClaims(store, host, cb.isClosed, claimed, requestId);
    return;
  }

  const text = formatParentEscalationAlertEnvelope(
    claimed.map(({ item }) => ({
      delegationId: item.delegation.id,
      matterId: item.childMatter.id,
      matterTitle: item.childMatter.title,
      supervisorSessionId: item.delegation.supervisorSessionId,
      childSessionId: item.delegation.childSessionId,
      escalationRevision: item.delegation.escalationRevision,
      raisedBy: item.raisedByKind,
      goal: item.delegation.goal,
      reason:
        item.delegation.escalation?.reason ??
        item.delegation.lastSummary ??
        (item.raisedByKind === 'system' ? '系统阻断升级' : '子事项主动升级'),
    })),
  );
  const seqBeforeSend = cb.getIdleSeq(parentCoordId);
  try {
    await host.sendSystemMessage(parentCoordId, text, requestId);
    await settleAlertState(store, host, claimed, requestId, 'delivered');
    cb.clearRetryAttempts(claimed.map((c) => c.item));
    host.log('info', 'pier.matters.parent_escalation_alert_sent', {
      parentCoordinatorSessionId: parentCoordId,
      requestId,
      delegationCount: claimed.length,
      delegationIds: claimed.map((c) => c.item.delegation.id),
    });
  } catch (error) {
    const code = error instanceof PierError ? error.code : 'send_failed';
    const failureClass = classifyCallbackFailure(code);
    host.log('warn', 'pier.matters.parent_escalation_alert_failed', {
      parentCoordinatorSessionId: parentCoordId,
      requestId,
      delegationCount: claimed.length,
      delegationIds: claimed.map((c) => c.item.delegation.id),
      code,
      failureClass,
    });
    // Strict single-hop isolation: never bubble to grandparent, never create needs-human.
    if (failureClass === 'transient_pre_delivery' && !cb.isClosed()) {
      if (code === 'send_in_progress') {
        const probe = await probeParentAlertSendInProgress(host, requestId);
        if (probe === 'completed') {
          await settleAlertState(store, host, claimed, requestId, 'delivered');
          return;
        }
        if (probe === 'in_flight_or_unknown') return;
      }
      await rollbackClaims(store, host, cb.isClosed, claimed, requestId);
      if (!cb.isStopping()) {
        if (code === 'send_in_progress') {
          cb.deferVerified(claimed.map((c) => c.item));
          const retryIdleSeq = cb.getIdleSeq(parentCoordId);
          if (
            retryIdleSeq !== seqBeforeSend &&
            !cb.hasBusySinceIdle(parentCoordId, retryIdleSeq) &&
            !isSupervisorBusy(cb.getActivity(parentCoordId))
          ) {
            cb.scheduleDeferredIdleRetry(parentCoordId, retryIdleSeq);
          }
        } else {
          cb.scheduleTransientBackoff(claimed.map((c) => c.item));
        }
      }
    } else if (failureClass === 'permanent' && code !== 'request_conflict' && !cb.isClosed()) {
      await settleAlertState(store, host, claimed, requestId, 'failed');
    }
    // `delivery_unknown` (or `request_conflict`): keep `claimed` + `requestId`, NEVER release/resend.
  }
}
