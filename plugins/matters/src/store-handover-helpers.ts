import { PierError } from '@ai-pier/core';
import { callback, isRecoverableSupervisorUnavailable } from './callback-state.ts';
import type { StoreHandoverCoordinatorInput } from './handover-types.ts';
import type { MatterContextMode, MatterDelegation } from './model.ts';
import { cleanRequired } from './store-logic.ts';
import type { BindingRow } from './store-types.ts';

export const SELF_LOOP_CLOSURE_SUMMARY = '该会话已接任事项主控，原下级托管单自动收口。';

export function encodePreservingChildOnly(d: MatterDelegation): string | null {
  const child = callback(d).child;
  return child ? JSON.stringify({ child }) : null;
}

export function blockingSupervisorOf(d: MatterDelegation): string | undefined {
  const phase = callback(d).delivery?.phase;
  return phase === 'sending' || phase === 'unconfirmed' ? d.supervisorSessionId : undefined;
}

export function assertNoHandoverCycles(
  toSessionId: string,
  transferRows: readonly MatterDelegation[],
  allOpenDelegations: readonly MatterDelegation[],
): void {
  if (transferRows.length === 0) return;
  const transferIds = new Set(transferRows.map((d) => d.id));
  const childrenBySupervisor = new Map<string, string[]>();
  for (const d of allOpenDelegations) {
    if (d.childSessionId === toSessionId && transferIds.has(d.id)) continue;
    const supervisor = transferIds.has(d.id) ? toSessionId : d.supervisorSessionId;
    const list = childrenBySupervisor.get(supervisor) ?? [];
    list.push(d.childSessionId);
    childrenBySupervisor.set(supervisor, list);
  }
  const visited = new Set<string>();
  const queue = transferRows.map((d) => d.childSessionId);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === toSessionId) {
      throw new PierError(
        'delegation_cycle',
        '交接后将形成循环托管关系（目标主控位于待接管托管链的下级）。',
        409,
      );
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const next = childrenBySupervisor.get(current);
    if (next) queue.push(...next);
  }
}

export function nextPendingCallbackOnTransfer(
  d: MatterDelegation,
  autoWakeSupervisors: boolean,
): boolean {
  if (d.status === 'reviewing') {
    return autoWakeSupervisors ? true : d.pendingCallback;
  }
  if (d.status === 'waiting-approval') {
    return d.pendingCallback;
  }
  return false;
}

export function transferDelegationState(
  d: MatterDelegation,
  autoWakeSupervisors: boolean,
  now: string,
  accepted?: ReadonlySet<string>,
  isInFlightSend?: (requestId: string) => boolean,
): {
  callbackJson?: string;
  status: MatterDelegation['status'];
  escalationJson: string | null;
  clearClaim: boolean;
  pendingCallback: boolean;
  pendingSince: string | null;
} {
  if (isRecoverableSupervisorUnavailable(d)) {
    const resumeStatus = callback(d).delivery!.resumeStatus!;
    const pendingCallback = resumeStatus === 'reviewing' ? autoWakeSupervisors : true;
    return {
      status: resumeStatus,
      escalationJson: null,
      clearClaim: true,
      pendingCallback,
      pendingSince: pendingCallback ? now : null,
    };
  }
  const { delivery, child } = callback(d);
  if (delivery && !d.pendingCallback) {
    const confirmedAccepted =
      accepted?.has(delivery.requestId) ||
      (delivery.phase === 'delivered' && Boolean(delivery.nativeAccepted));
    if (confirmedAccepted) {
      // Keep the acknowledgement across further handovers. The former supervisor's turn must
      // never complete the successor's review, so retain only the stable request identity.
      return {
        status: d.status,
        escalationJson: d.escalation ? JSON.stringify(d.escalation) : null,
        clearClaim: false,
        pendingCallback: false,
        pendingSince: null,
        callbackJson: JSON.stringify({
          child,
          phase: 'delivered',
          nativeAccepted: true,
          requestId: delivery.requestId,
          attempt: delivery.attempt,
        }),
      };
    }
    if (
      delivery.phase === 'unconfirmed' ||
      (delivery.phase === 'sending' && Boolean(isInFlightSend?.(delivery.requestId)))
    ) {
      throw new PierError('callback_in_flight', '主控回调尚无接收凭据，请先核对投递状态。', 409);
    }
  }
  const pendingCallback = nextPendingCallbackOnTransfer(d, autoWakeSupervisors);
  const pendingSince = pendingCallback ? (d.pendingCallback ? (d.pendingSince ?? now) : now) : null;
  return {
    status: d.status,
    escalationJson: d.escalation ? JSON.stringify(d.escalation) : null,
    clearClaim: false,
    pendingCallback,
    pendingSince,
  };
}

export function isSameHandoverAlreadyApplied(params: {
  fromRow?: BindingRow;
  toRow?: BindingRow;
  matterId: string;
  toSessionId: string;
  targetContextMode: MatterContextMode;
  hasRemainingFromDelegations: boolean;
}): boolean {
  const { fromRow, toRow, matterId, toSessionId, targetContextMode, hasRemainingFromDelegations } =
    params;
  return Boolean(
    !hasRemainingFromDelegations &&
    fromRow &&
    fromRow.matter_id === matterId &&
    fromRow.handed_over_to === toSessionId &&
    toRow &&
    toRow.matter_id === matterId &&
    toRow.role === 'coordinator' &&
    toRow.context_mode === targetContextMode &&
    toRow.work_state === 'active',
  );
}

export function validateHandoverInputs(input: StoreHandoverCoordinatorInput): {
  toSessionId: string;
  fromSessionId?: string;
  targetContextMode: MatterContextMode;
} {
  const toSessionId = cleanRequired(input.toSessionId, '目标主控会话 ID', 200);
  const fromSessionId =
    input.fromSessionId !== undefined
      ? cleanRequired(input.fromSessionId, '原主控会话 ID', 200)
      : undefined;
  if (fromSessionId && fromSessionId === toSessionId) {
    throw new PierError('invalid_request', '目标主控会话不能与原主控会话相同。', 400);
  }
  const targetContextMode: MatterContextMode = input.contextMode ?? 'collaborate';
  return { toSessionId, fromSessionId, targetContextMode };
}
