import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/plugin';
import { classifyCallbackFailure, isTransientCallbackFailure } from './callback-errors.ts';
import { delegationEscalationAlertRequestId } from './callback-state.ts';
import type { MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export const DEFAULT_PARENT_ESCALATION_RETRY_BACKOFF_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];
export const MAX_PARENT_ESCALATION_AUTO_RETRIES = 5;

export function resolveParentAlertRetryDelayMs(
  attempt: number,
  schedule: readonly number[] = DEFAULT_PARENT_ESCALATION_RETRY_BACKOFF_MS,
): number {
  const effective = schedule.length > 0 ? schedule : DEFAULT_PARENT_ESCALATION_RETRY_BACKOFF_MS;
  const idx = Math.min(Math.max(0, attempt - 1), effective.length - 1);
  return Math.max(0, effective[idx]!);
}

export function previousRevisionForClaimed(escalationRevision: number): number | null {
  return escalationRevision > 1 ? escalationRevision - 1 : null;
}

export type SendInProgressJournalProbe = 'completed' | 'in_flight_or_unknown' | 'safe_to_rollback';

/**
 * Before rolling back a `claimed` alert on `send_in_progress`, confirm SendJournal has not
 * already accepted or completed the same `requestId` (e.g. concurrent replay race).
 */
export async function probeParentAlertSendInProgress(
  host: PierPluginServerHost,
  requestId: string,
): Promise<SendInProgressJournalProbe> {
  if (typeof host.readOperation !== 'function') return 'safe_to_rollback';
  try {
    const op = await host.readOperation(requestId);
    if (!op || op.requestId !== requestId) return 'safe_to_rollback';
    if (op.state === 'completed') return 'completed';
    if (op.state === 'submitted' || op.state === 'unknown') return 'in_flight_or_unknown';
    return 'safe_to_rollback';
  } catch (error) {
    host.log('warn', 'pier.matters.parent_escalation_probe_failed', {
      requestId,
      code: error instanceof PierError ? error.code : 'operation_lookup_failed',
    });
    return 'in_flight_or_unknown';
  }
}

async function applyOperationOutcomeToClaimedGroup(params: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  requestId: string;
  group: readonly MatterDelegation[];
  op: PluginOperationRecord;
  onReleased: (delegation: MatterDelegation) => void;
}): Promise<void> {
  const { store, host, requestId, group, op, onReleased } = params;
  if (op.requestId !== requestId) return;

  if (op.state === 'completed') {
    for (const d of group) {
      await store.markDelegationEscalationAlertDelivered(d.id, d.escalationRevision, requestId);
    }
    host.log('info', 'pier.matters.parent_escalation_recovered_delivered', {
      requestId,
      delegationCount: group.length,
      delegationIds: group.map((d) => d.id),
    });
    return;
  }

  if (op.state === 'submitted' || op.state === 'unknown') {
    // Strictly fail-closed: keep `claimed` without releasing or double-sending.
    return;
  }

  if (op.state === 'failed') {
    const code = op.error?.code ?? 'send_failed';
    if (isTransientCallbackFailure(code)) {
      for (const d of group) {
        await store.releaseDelegationEscalationAlert(
          d.id,
          d.escalationRevision,
          previousRevisionForClaimed(d.escalationRevision),
          requestId,
        );
        const refreshed = await store.getDelegation(d.id);
        if (refreshed) onReleased(refreshed);
      }
      return;
    }
    if (classifyCallbackFailure(code) === 'permanent') {
      for (const d of group) {
        await store.markDelegationEscalationAlertFailed(d.id, d.escalationRevision, requestId);
      }
    }
    // `delivery_unknown` or unclassified failure: keep `claimed`, never auto-resend.
  }
}

/**
 * Startup reconciliation for `escalation_alert_state = 'claimed'` rows left behind by a
 * crash between CAS claim and delivery settlement (or an earlier `delivery_unknown`).
 *
 * Uses `host.readOperation(alertReqId)` against SendJournal as single source of truth:
 * - `completed` -> advance to `delivered` (zero resend).
 * - `failed` (pre-delivery transient) -> release claim and schedule normal delivery.
 * - `failed` (permanent) -> advance to `failed` (no infinite retry).
 * - `operation_not_found` -> replay under the EXACT SAME `alertReqId` so SendJournal
 *   deduplication guarantees zero double-send even under concurrency.
 * - `submitted` / `unknown` / lookup error -> keep `claimed` (never auto double-send).
 */
export async function recoverClaimedEscalationAlerts(params: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  isStopping: () => boolean;
  onReleased: (delegation: MatterDelegation) => void;
  onReplayClaimed: (requestId: string, group: readonly MatterDelegation[]) => void;
}): Promise<void> {
  const { store, host, isStopping, onReleased, onReplayClaimed } = params;
  if (isStopping()) return;
  const claimedRows = await store.listClaimedEscalationAlerts();
  if (isStopping() || claimedRows.length === 0) return;

  const byRequestId = new Map<string, MatterDelegation[]>();
  for (const d of claimedRows) {
    const reqId = delegationEscalationAlertRequestId(d);
    if (!reqId) continue;
    const list = byRequestId.get(reqId);
    if (list) list.push(d);
    else byRequestId.set(reqId, [d]);
  }

  for (const [requestId, group] of byRequestId) {
    if (isStopping()) return;
    if (typeof host.readOperation !== 'function') continue;
    let op: PluginOperationRecord | undefined;
    try {
      op = await host.readOperation(requestId);
    } catch (error) {
      host.log('warn', 'pier.matters.parent_escalation_recovery_lookup_failed', {
        requestId,
        delegationCount: group.length,
        code: error instanceof PierError ? error.code : 'operation_lookup_failed',
      });
      continue;
    }
    if (isStopping()) return;
    if (!op) {
      onReplayClaimed(requestId, group);
      continue;
    }
    await applyOperationOutcomeToClaimedGroup({
      store,
      host,
      requestId,
      group,
      op,
      onReleased,
    });
  }
}

/**
 * Live reconciliation hook called when SendJournal settles an operation asynchronously.
 * Converges matching `claimed` parent escalation alerts without waiting for a restart.
 */
export async function reconcileEscalationAlertOperation(params: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  record: PluginOperationRecord;
  isStopping: () => boolean;
  onReleased: (delegation: MatterDelegation) => void;
}): Promise<void> {
  const { store, host, record, isStopping, onReleased } = params;
  if (isStopping() || !record.requestId) return;
  const claimedRows = await store.listClaimedEscalationAlerts();
  if (isStopping() || claimedRows.length === 0) return;
  const matched = claimedRows.filter(
    (d) => delegationEscalationAlertRequestId(d) === record.requestId,
  );
  if (matched.length === 0) return;
  await applyOperationOutcomeToClaimedGroup({
    store,
    host,
    requestId: record.requestId,
    group: matched,
    op: record,
    onReleased,
  });
}
