import {
  PierError,
  SEND_IN_PROGRESS_CODE,
  parseSendInProgressDetails,
  type ActiveOperationDeliveryMode,
  type Operation,
  type SendInProgressActiveOperation,
  type SendInProgressDetails,
} from '@ai-pier/core';
import type { JournalSendEntry } from './journal-logic.ts';
import type { JournalDispatchScope } from './types.ts';

export interface ActiveSendSnapshot {
  id: string;
  kind?: Operation['kind'];
  deliveryMode?: ActiveOperationDeliveryMode;
  startedAt?: string;
  principalId?: string;
}

export interface ActiveOperationCallerContext {
  requestId: string;
  principalId?: string;
  isAdmin?: boolean;
  isShareGrant?: boolean;
}

const VALID_DELIVERY_MODES = new Set<ActiveOperationDeliveryMode>(['start', 'steer', 'queue']);

export function normalizeDeliveryMode(value: unknown): ActiveOperationDeliveryMode | undefined {
  if (typeof value === 'string' && VALID_DELIVERY_MODES.has(value as ActiveOperationDeliveryMode)) {
    return value as ActiveOperationDeliveryMode;
  }
  return undefined;
}

export function resolveScopeDeliveryMode(
  scope: Pick<JournalDispatchScope, 'kind' | 'delivery'>,
): ActiveOperationDeliveryMode | undefined {
  if (scope.kind !== 'message') return undefined;
  return normalizeDeliveryMode(scope.delivery?.mode) ?? 'start';
}

export function normalizeJournalTimestamp(created: string | undefined): string | undefined {
  if (!created || typeof created !== 'string') return undefined;
  const trimmed = created.trim();
  if (!trimmed) return undefined;
  return trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T') + 'Z';
}

export function activeSendSnapshotFromRow(
  id: string,
  row: Pick<JournalSendEntry, 'kind' | 'created' | 'delivery_mode' | 'principal_id'>,
): ActiveSendSnapshot {
  const deliveryMode = normalizeDeliveryMode(row.delivery_mode);
  const startedAt = normalizeJournalTimestamp(row.created);
  const principalId =
    typeof row.principal_id === 'string' && row.principal_id.trim()
      ? row.principal_id.trim()
      : undefined;
  return {
    id,
    kind: row.kind,
    ...(deliveryMode !== undefined ? { deliveryMode } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(principalId !== undefined ? { principalId } : {}),
  };
}

export function callerContextFromScope(
  requestId: string,
  scope: Pick<JournalDispatchScope, 'principalId' | 'isAdmin' | 'isShareGrant'>,
): ActiveOperationCallerContext {
  return {
    requestId,
    ...(scope.principalId ? { principalId: scope.principalId } : {}),
    ...(scope.isAdmin !== undefined ? { isAdmin: scope.isAdmin } : {}),
    ...(scope.isShareGrant !== undefined ? { isShareGrant: scope.isShareGrant } : {}),
  };
}

function canExposeActiveOperationId(
  active: ActiveSendSnapshot,
  caller: ActiveOperationCallerContext,
  sameOperation: boolean,
): boolean {
  if (sameOperation) return true;
  if (caller.isShareGrant) return false;
  if (caller.isAdmin === true) return true;
  if (
    caller.principalId &&
    active.principalId &&
    caller.principalId.trim() === active.principalId.trim()
  ) {
    return true;
  }
  // When neither caller nor active carries principal/share metadata (e.g. direct local daemon
  // single-tenant calls with no explicit caller role), treat as local admin unless explicitly
  // restricted (`isAdmin === false` or `isShareGrant === true` or distinct non-empty principalId).
  if (caller.isAdmin === undefined && !caller.principalId && !active.principalId) {
    return true;
  }
  return false;
}

export function buildSendInProgressDetails(
  active: ActiveSendSnapshot | undefined,
  caller: ActiveOperationCallerContext,
  nowMs = Date.now(),
): SendInProgressDetails {
  if (!active) {
    return { activeOperation: { sameOperation: false } };
  }
  const sameOperation = active.id === caller.requestId;
  const exposeId = canExposeActiveOperationId(active, caller, sameOperation);
  const startedAt = normalizeJournalTimestamp(active.startedAt);
  const parsedStart = startedAt ? Date.parse(startedAt) : NaN;
  const elapsedMs = Number.isFinite(parsedStart)
    ? Math.max(0, Math.round(nowMs - parsedStart))
    : undefined;

  const activeOperation: SendInProgressActiveOperation = {
    ...(exposeId ? { operationId: active.id } : {}),
    sameOperation,
    ...(active.kind ? { kind: active.kind } : {}),
    ...(active.deliveryMode ? { deliveryMode: active.deliveryMode } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  };
  return { activeOperation };
}

export function buildSendInProgressError(
  active: ActiveSendSnapshot | undefined,
  caller: ActiveOperationCallerContext,
  nowMs = Date.now(),
): PierError {
  const details = buildSendInProgressDetails(active, caller, nowMs);
  const message = details.activeOperation.sameOperation
    ? '这条消息正在等待引擎接收，请勿重复发送'
    : '这段会话正在处理另一次操作';
  return new PierError(SEND_IN_PROGRESS_CODE, message, 409, undefined, details);
}

/**
 * Redact `operationId` from a `send_in_progress` error when forwarding to a caller
 * that is not authorized to inspect another principal's active operation (e.g. share
 * grants or federated remote responses).
 */
export function sanitizeSendInProgressErrorForCaller(
  error: PierError,
  caller: ActiveOperationCallerContext,
): PierError {
  if (error.code !== SEND_IN_PROGRESS_CODE) return error;
  const parsed = parseSendInProgressDetails(error.details);
  if (!parsed) return error;
  const { activeOperation } = parsed;
  if (activeOperation.sameOperation) return error;
  if (!caller.isShareGrant && caller.isAdmin === true) return error;
  if (activeOperation.operationId === undefined) return error;
  const { operationId: _redacted, ...rest } = activeOperation;
  return new PierError(error.code, error.message, error.status, error.severity, {
    activeOperation: rest,
  });
}
