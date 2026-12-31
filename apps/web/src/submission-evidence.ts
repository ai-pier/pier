import type { Activity, Detail } from '@ai-pier/core';

/** After this grace period from acceptance, manual restore/clear controls become available. */
export const SYNC_ACTION_GRACE_MS = 5_000;
/** Legacy / idle unmatched grace period before marking a non-active send as `unlinked`. */
export const SYNC_UNLINKED_GRACE_MS = 15_000;
/** Bounded diagnostic threshold (120s) before an active/stalled accepted send enters `needs-review`. */
export const SYNC_NEEDS_REVIEW_MS = 120_000;
/** Short settle grace after target turn ends if authoritative history timestamp is unavailable. */
export const TURN_END_HISTORY_GRACE_MS = 3_000;

export type SubmissionReconcilePhase =
  | 'sending'
  | 'accepted'
  | 'awaiting-record'
  | 'linked'
  | 'unconfirmed'
  | 'needs-review'
  | 'unlinked';

export interface AcceptedSubmissionEvidence {
  submittedAt?: number;
  acceptedAt?: number;
  receiptClientId?: string;
  receiptTurnId?: string;
  deliveryMode?: 'steer' | 'queue';
}

export interface SubmissionEvidenceInput {
  status: 'pending' | 'success';
  requestId: string;
  clientId?: string;
  receiptTurnId?: string;
  deliveryMode?: 'steer' | 'queue';
  submittedAt?: number;
  acceptedAt?: number;
  stored?: boolean;
  linked: boolean;
  activeTurnIds?: ReadonlySet<string>;
  sessionActivityState?: Activity['state'];
  authoritativeHistoryUpdatedAt?: number;
  now: number;
}

export interface SubmissionEvidenceDecision {
  phase: SubmissionReconcilePhase;
  unlinked: boolean;
  canManage: boolean;
  targetTurnActive: boolean;
  targetTurnEnded: boolean;
  nextDeadline?: number;
}

export function isValidEvidenceTimestamp(value: number | undefined): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    !Number.isNaN(new Date(value).getTime())
  );
}

export function isActiveSessionState(state?: Activity['state']): boolean {
  return state === 'running' || state === 'waiting-approval' || state === 'waiting-input';
}

/** Collect currently active turn IDs from an authoritative `Detail` snapshot. */
export function collectActiveTurnIds(
  detail: Pick<Detail, 'steerableTurnId' | 'interruptibleTurnId' | 'queueableTurnId' | 'turns'>,
): ReadonlySet<string> {
  const active = new Set<string>();
  if (detail.steerableTurnId?.trim()) active.add(detail.steerableTurnId.trim());
  if (detail.interruptibleTurnId?.trim()) active.add(detail.interruptibleTurnId.trim());
  if (detail.queueableTurnId?.trim()) active.add(detail.queueableTurnId.trim());
  if (detail.turns) {
    for (const turn of detail.turns) {
      if (turn.status === 'running' && turn.id.trim()) {
        active.add(turn.id.trim());
      }
    }
  }
  return active;
}

/**
 * Pure state-machine evaluator for accepted / pending submission reconciliation.
 *
 * Key invariants:
 * - Progress and deadlines are measured from `acceptedAt` (falling back to `submittedAt` only
 *   for legacy stored drafts), so slow send RPCs (>15s before ACK) never immediately downgrade.
 * - While the target turn (or active session) is still running with strong receipt identity,
 *   15s NEVER causes `unlinked`; it stays in `awaiting-record` / `accepted` (with manual controls
 *   after 5s) and transitions to `needs-review` after 120s without authoritative progress.
 * - Only when the target turn has ended AND authoritative history has been observed (or after
 *   bounded idle grace), or on mismatched clientId / missing legacy timestamp, does it enter `unlinked`.
 */
export function evaluateSubmissionEvidence(
  input: SubmissionEvidenceInput,
): SubmissionEvidenceDecision {
  const {
    status,
    requestId,
    clientId,
    receiptTurnId,
    deliveryMode,
    submittedAt,
    acceptedAt,
    stored,
    linked,
    activeTurnIds,
    sessionActivityState,
    authoritativeHistoryUpdatedAt,
    now,
  } = input;

  if (status === 'pending') {
    return {
      phase: 'sending',
      unlinked: false,
      canManage: false,
      targetTurnActive: false,
      targetTurnEnded: false,
    };
  }
  if (linked) {
    return {
      phase: 'linked',
      unlinked: false,
      canManage: false,
      targetTurnActive: false,
      targetTurnEnded: false,
    };
  }

  const validAcceptedAt = isValidEvidenceTimestamp(acceptedAt) ? acceptedAt : undefined;
  const validSubmittedAt = isValidEvidenceTimestamp(submittedAt) ? submittedAt : undefined;
  const anchorAt = validAcceptedAt ?? validSubmittedAt;
  const missingStoredTimestamp = Boolean(stored && anchorAt === undefined);
  const clientIdMismatch = clientId !== undefined && clientId !== requestId;
  const hasStrongIdentity = !clientIdMismatch && (clientId === requestId || Boolean(receiptTurnId));

  if (clientIdMismatch || missingStoredTimestamp) {
    return {
      phase: 'unlinked',
      unlinked: true,
      canManage: true,
      targetTurnActive: false,
      targetTurnEnded: false,
    };
  }

  const sessionActive = isActiveSessionState(sessionActivityState);
  const normalizedTurnId = receiptTurnId?.trim() || undefined;
  const hasActiveTurns = Boolean(activeTurnIds && activeTurnIds.size > 0);
  const targetTurnActive = normalizedTurnId
    ? Boolean(activeTurnIds?.has(normalizedTurnId)) || (!hasActiveTurns && sessionActive)
    : sessionActive;
  const targetTurnEnded = Boolean(
    normalizedTurnId &&
    !targetTurnActive &&
    (hasActiveTurns || (sessionActivityState !== undefined && !sessionActive)),
  );

  const elapsed = anchorAt !== undefined ? Math.max(0, now - anchorAt) : undefined;
  const canManageByGrace = elapsed !== undefined && elapsed >= SYNC_ACTION_GRACE_MS;

  // Case 1: Strong identity & target turn (or active session) is still running.
  // Never downgrade to `unlinked` at 15s; show `awaiting-record` / `accepted` and bound at 120s (`needs-review`).
  if (hasStrongIdentity && targetTurnActive) {
    if (elapsed !== undefined && elapsed >= SYNC_NEEDS_REVIEW_MS) {
      return {
        phase: 'needs-review',
        unlinked: false,
        canManage: true,
        targetTurnActive: true,
        targetTurnEnded: false,
      };
    }
    const phase: SubmissionReconcilePhase =
      deliveryMode === 'steer' || Boolean(normalizedTurnId) ? 'awaiting-record' : 'accepted';
    const nextDeadline =
      anchorAt !== undefined
        ? canManageByGrace
          ? anchorAt + SYNC_NEEDS_REVIEW_MS
          : anchorAt + SYNC_ACTION_GRACE_MS
        : undefined;
    return {
      phase,
      unlinked: false,
      canManage: canManageByGrace,
      targetTurnActive: true,
      targetTurnEnded: false,
      nextDeadline,
    };
  }

  // Case 2: Target turn explicitly ended. Require authoritative history observation (or settle grace)
  // before declaring `unlinked` so a single `turn.completed` event cannot prematurely flip state.
  if (targetTurnEnded) {
    const historyObservedAfterAccept =
      isValidEvidenceTimestamp(authoritativeHistoryUpdatedAt) &&
      anchorAt !== undefined &&
      authoritativeHistoryUpdatedAt > anchorAt;
    const gracePassed =
      elapsed !== undefined &&
      elapsed >= (historyObservedAfterAccept ? 0 : TURN_END_HISTORY_GRACE_MS);
    if (historyObservedAfterAccept || gracePassed) {
      return {
        phase: 'unlinked',
        unlinked: true,
        canManage: true,
        targetTurnActive: false,
        targetTurnEnded: true,
      };
    }
    return {
      phase: 'accepted',
      unlinked: false,
      canManage: canManageByGrace,
      targetTurnActive: false,
      targetTurnEnded: true,
      nextDeadline: anchorAt !== undefined ? anchorAt + TURN_END_HISTORY_GRACE_MS : undefined,
    };
  }

  // Case 3: Inactive/unknown session without active target turn.
  // Preserve bounded 15s grace for legacy/idle sends without active turn evidence;
  // if `acceptedAt` is present and session is idle with authoritative history observed after 15s -> unlinked.
  const timedOut = elapsed !== undefined && elapsed >= SYNC_UNLINKED_GRACE_MS;
  if (timedOut) {
    return {
      phase: 'unlinked',
      unlinked: true,
      canManage: true,
      targetTurnActive: false,
      targetTurnEnded: false,
    };
  }

  const nextDeadline =
    anchorAt !== undefined
      ? canManageByGrace
        ? anchorAt + SYNC_UNLINKED_GRACE_MS
        : anchorAt + SYNC_ACTION_GRACE_MS
      : undefined;
  return {
    phase: 'accepted',
    unlinked: false,
    canManage: canManageByGrace,
    targetTurnActive: false,
    targetTurnEnded: false,
    nextDeadline,
  };
}
