import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CaptainInboxItem, CaptainInstance } from './model.ts';

/**
 * 4xx error codes that signal an in-flight or uncertain delivery outcome rather than
 * a deterministic pre-delivery rejection. Never auto-release the reply claim on these.
 */
const NON_DEFINITIVE_4XX_CODES = new Set([
  'delivery_unknown',
  'send_in_progress',
  'session_in_use',
]);

/**
 * Returns true for deterministic client/protocol rejections (`409 request_conflict`,
 * `400`, `401`, `403`, `404`, etc.) where the current send was definitively rejected
 * before delivery and MUST NOT be recovered from an unrelated Journal operation.
 */
export function isDefinitiveClientRejection(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  if (error.code === 'request_conflict') return true;
  return error.status >= 400 && error.status < 500 && !NON_DEFINITIVE_4XX_CODES.has(error.code);
}

export type DeliveryOperationInspection =
  | { kind: 'completed'; receipt?: Receipt; sessionId: string; requestId: string }
  | { kind: 'failed' }
  | { kind: 'missing' }
  | { kind: 'mismatch'; reason: string }
  | { kind: 'uncertain' };

/**
 * Strictly inspects a Journal operation by `requestId` for inbox reply reconciliation.
 * Verifies identity (`op.requestId === requestId`), operation kind (`'message'` when
 * exposed), and target session (`op.sessionId` and `op.receipt.sessionId` when given).
 * Any mismatch fails closed (`kind: 'mismatch'`) so unrelated completed operations can
 * never settle the current inbox item.
 */
export async function inspectDeliveryOperation(
  host: Pick<PierPluginServerHost, 'readOperation'>,
  requestId: string,
  expectedSessionId?: string,
): Promise<DeliveryOperationInspection> {
  try {
    const op = await host.readOperation(requestId);
    if (!op) return { kind: 'missing' };
    if (op.requestId !== requestId) {
      return { kind: 'mismatch', reason: 'operation_request_id_mismatch' };
    }
    if (op.kind !== undefined && op.kind !== 'message') {
      return { kind: 'mismatch', reason: `operation_kind_mismatch:${op.kind}` };
    }
    if (expectedSessionId !== undefined && op.sessionId !== expectedSessionId) {
      return { kind: 'mismatch', reason: 'operation_session_mismatch' };
    }
    if (
      expectedSessionId !== undefined &&
      op.receipt?.sessionId &&
      op.receipt.sessionId !== expectedSessionId
    ) {
      return { kind: 'mismatch', reason: 'operation_receipt_session_mismatch' };
    }
    if (op.state === 'failed') return { kind: 'failed' };
    if (op.state === 'completed') {
      return {
        kind: 'completed',
        receipt: op.receipt,
        sessionId: op.sessionId,
        requestId: op.requestId,
      };
    }
    return { kind: 'uncertain' };
  } catch (error) {
    console.warn(
      '[pier.captain] Failed to inspect inbox reply operation; keeping claim locked:',
      error instanceof Error ? error.message : String(error),
    );
    return { kind: 'uncertain' };
  }
}

export interface PriorDeliveryTargetResolution {
  wasDelegation: boolean;
  wasHandoff?: boolean;
  targetSessionId: string;
  targetState: 'replied' | 'delegated' | 'dismissed';
  closeReason?: string;
}

const HANDOFF_PENDING_PREFIX = 'handoff_pending:';

export function formatPendingHandoffCloseReason(matterId: string, sessionId: string): string {
  return `${HANDOFF_PENDING_PREFIX}${matterId}:${sessionId}`;
}

export function parsePendingHandoffCloseReason(
  closeReason?: string,
): { matterId: string; sessionId: string } | undefined {
  if (!closeReason?.startsWith(HANDOFF_PENDING_PREFIX)) return undefined;
  const rest = closeReason.slice(HANDOFF_PENDING_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  return { matterId: rest.slice(0, sep), sessionId: rest.slice(sep + 1) };
}

/**
 * Resolves the verified delivery target of a prior persisted claim that completed in
 * the Journal. Fails closed with `409 request_conflict` if the completed operation
 * belongs to an unrelated session rather than this item's lead, Captain, or handoff target.
 */
export function resolvePriorDeliveryTarget(params: {
  captain: CaptainInstance;
  item: CaptainInboxItem;
  completedSessionId: string;
  receipt?: Receipt;
}): PriorDeliveryTargetResolution {
  const { captain, item, completedSessionId, receipt } = params;
  const pendingHandoff = parsePendingHandoffCloseReason(item.closeReason);
  if (pendingHandoff) {
    if (
      completedSessionId !== pendingHandoff.sessionId ||
      (receipt?.sessionId && receipt.sessionId !== pendingHandoff.sessionId)
    ) {
      throw new PierError(
        'request_conflict',
        '历史转交操作目标与当前待拍板条目不匹配，已拒绝自动结案。',
        409,
      );
    }
    return {
      wasDelegation: false,
      wasHandoff: true,
      targetSessionId: pendingHandoff.sessionId,
      targetState: 'dismissed',
      closeReason: `captain_handoff:${pendingHandoff.matterId}`,
    };
  }
  const wasDelegation = Boolean(
    captain.sessionId &&
    completedSessionId === captain.sessionId &&
    captain.sessionId !== item.sessionId,
  );
  const expectedSessionId = wasDelegation && captain.sessionId ? captain.sessionId : item.sessionId;
  if (
    completedSessionId !== expectedSessionId ||
    (receipt?.sessionId && receipt.sessionId !== expectedSessionId)
  ) {
    throw new PierError(
      'request_conflict',
      '历史回复操作目标与当前待拍板条目不匹配，已拒绝自动结案。',
      409,
    );
  }
  return {
    wasDelegation,
    targetSessionId: expectedSessionId,
    targetState: wasDelegation ? 'delegated' : 'replied',
  };
}
