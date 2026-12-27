import { randomUUID } from 'node:crypto';
import { PierError, type Approval, type Detail } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterDelegation } from '../model.ts';
import type { MattersStoreLike } from '../store-types.ts';

export interface CancelApprovalCleanupResult {
  action: 'skipped' | 'interrupted' | 'declined' | 'failed';
  reason?: string;
  declinedCount?: number;
}

function isInterruptUnsupported(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  return (
    error.code === 'interrupt_unavailable' ||
    error.code === 'unsupported' ||
    error.status === 404 ||
    error.status === 501
  );
}

/**
 * Releases a child session stuck in `waiting-approval` when its last open delegation
 * is cancelled, preventing abandoned approval prompts from wedging runtime broker reloads.
 * Strictly leaves `running` / `idle` / `waiting-input` sessions untouched.
 */
export async function cleanupCancelledApprovalChild(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  req: unknown,
  delegation: MatterDelegation,
): Promise<CancelApprovalCleanupResult> {
  if (typeof host.captureSubject !== 'function' || typeof host.requestAs !== 'function') {
    return { action: 'skipped', reason: 'request_as_unavailable' };
  }

  const otherOpen = (
    await store.listDelegations({ childSessionId: delegation.childSessionId, onlyOpen: true })
  ).filter((item) => item.id !== delegation.id);
  if (otherOpen.length > 0) {
    return { action: 'skipped', reason: 'shared_open_delegation' };
  }

  const subject = host.captureSubject(req);
  if (!subject) {
    return { action: 'skipped', reason: 'subject_unavailable' };
  }

  const encodedId = encodeURIComponent(delegation.childSessionId);
  try {
    const detail = await host.requestAs<Detail>(subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/sessions/${encodedId}?turns=1`,
    });
    if (detail.session?.activity?.state !== 'waiting-approval') {
      return { action: 'skipped', reason: 'not_waiting_approval' };
    }

    const turnId = detail.interruptibleTurnId?.trim();
    if (turnId) {
      try {
        await host.requestAs(subject, {
          origin: 'automation',
          method: 'POST',
          url: `/api/sessions/${encodedId}/interrupt`,
          payload: { turnId, requestId: randomUUID() },
        });
        host.log('info', 'pier.matters.cancel_approval_interrupted', {
          delegationId: delegation.id,
          childSessionId: delegation.childSessionId,
          turnId,
        });
        return { action: 'interrupted' };
      } catch (interruptError) {
        if (!isInterruptUnsupported(interruptError)) {
          throw interruptError;
        }
      }
    }

    const approvals = await host.requestAs<Approval[]>(subject, {
      origin: 'automation',
      method: 'POST',
      url: `/api/sessions/${encodedId}/approvals/inspect`,
    });
    const keys = Array.isArray(approvals)
      ? approvals
          .map((item) => (typeof item?.key === 'string' ? item.key.trim() : ''))
          .filter(Boolean)
      : [];
    let declinedCount = 0;
    for (const key of keys) {
      await host.requestAs(subject, {
        origin: 'automation',
        method: 'POST',
        url: `/api/sessions/${encodedId}/approvals/decision`,
        payload: { key, decision: 'decline', requestId: randomUUID() },
      });
      declinedCount += 1;
    }
    if (declinedCount > 0) {
      host.log('info', 'pier.matters.cancel_approval_declined', {
        delegationId: delegation.id,
        childSessionId: delegation.childSessionId,
        declinedCount,
      });
      return { action: 'declined', declinedCount };
    }
    return { action: 'skipped', reason: 'no_actionable_approval' };
  } catch (error) {
    host.log('warn', 'pier.matters.cancel_approval_cleanup_failed', {
      delegationId: delegation.id,
      childSessionId: delegation.childSessionId,
      code: error instanceof PierError ? error.code : 'cleanup_failed',
      message: error instanceof Error ? error.message : String(error),
    });
    return { action: 'failed', reason: error instanceof PierError ? error.code : 'cleanup_failed' };
  }
}
