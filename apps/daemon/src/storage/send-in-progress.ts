import type { DatabaseSync } from 'node:sqlite';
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
import type { JournalDispatchScope, SqlExecutor } from './types.ts';

export interface ActiveSendSnapshot {
  id: string;
  kind?: Operation['kind'];
  deliveryMode?: ActiveOperationDeliveryMode;
  startedAt?: string;
  principalId?: string;
  /** Internal request digest for same-process contention verification; never serialized. */
  digest?: string;
}

export interface ActiveOperationCallerContext {
  requestId: string;
  principalId?: string;
  isAdmin?: boolean;
  isShareGrant?: boolean;
}

type ActiveRowFields = Pick<
  JournalSendEntry,
  'kind' | 'created' | 'delivery_mode' | 'principal_id' | 'digest'
> & { id: string };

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
  row: Pick<JournalSendEntry, 'kind' | 'created' | 'delivery_mode' | 'principal_id' | 'digest'>,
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
    ...(row.digest ? { digest: row.digest } : {}),
  };
}

export function createInFlightSnapshot(
  id: string,
  digest: string,
  scope: Pick<JournalDispatchScope, 'kind' | 'delivery' | 'principalId'>,
): ActiveSendSnapshot {
  return {
    id,
    digest,
    kind: scope.kind,
    deliveryMode: resolveScopeDeliveryMode(scope),
    startedAt: new Date().toISOString(),
    ...(scope.principalId ? { principalId: scope.principalId } : {}),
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
  if (caller.isAdmin === undefined && !caller.principalId && !active.principalId) {
    return true;
  }
  return false;
}

export function buildActiveOperationDetails(
  active: ActiveSendSnapshot | undefined,
  caller: ActiveOperationCallerContext,
  options: { sameOperation: boolean; inFlight: boolean; nowMs?: number },
): SendInProgressDetails {
  if (!active) {
    return { activeOperation: { sameOperation: false } };
  }
  const exposeId = canExposeActiveOperationId(active, caller, options.sameOperation);
  const startedAt = normalizeJournalTimestamp(active.startedAt);
  const parsedStart = startedAt ? Date.parse(startedAt) : NaN;
  const nowMs = options.nowMs ?? Date.now();
  const elapsedMs = Number.isFinite(parsedStart)
    ? Math.max(0, Math.round(nowMs - parsedStart))
    : undefined;
  const activeOperation: SendInProgressActiveOperation = {
    ...(exposeId ? { operationId: active.id } : {}),
    sameOperation: options.sameOperation,
    inFlight: options.inFlight,
    ...(active.kind ? { kind: active.kind } : {}),
    ...(active.deliveryMode ? { deliveryMode: active.deliveryMode } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  };
  return { activeOperation };
}

/**
 * Same-requestId replay while the original operation is verified live in-flight.
 * Preserves the backward-compatible `409 delivery_unknown` error code so legacy hubs,
 * new-session creation, matters, and queue callers never rotate requestId or double-enqueue,
 * while carrying structured `activeOperation: { sameOperation: true, inFlight: true, ... }`.
 */
export function buildSameOperationInFlightError(
  active: ActiveSendSnapshot,
  caller: ActiveOperationCallerContext,
  nowMs = Date.now(),
): PierError {
  const details = buildActiveOperationDetails(active, caller, {
    sameOperation: true,
    inFlight: true,
    nowMs,
  });
  return new PierError(
    'delivery_unknown',
    '这条消息正在等待引擎接收，请勿重复发送',
    409,
    undefined,
    details,
  );
}

/** Different-operation contention: deterministic pre-delivery `409 send_in_progress`. */
export function buildSendInProgressError(
  active: ActiveSendSnapshot | undefined,
  caller: ActiveOperationCallerContext,
  nowMs = Date.now(),
): PierError {
  const details = buildActiveOperationDetails(active, caller, {
    sameOperation: false,
    inFlight: Boolean(active),
    nowMs,
  });
  return new PierError(
    SEND_IN_PROGRESS_CODE,
    '这段会话正在处理另一次操作',
    409,
    undefined,
    details,
  );
}

/**
 * Resolve an error when acquiring the session lock fails.
 * Never fabricates `sameOperation: true` when the active holder's identity or digest cannot
 * be verified (e.g. cross-process lock before DB claim).
 */
export function resolveContendedDispatchError(input: {
  inProcessActive: ActiveSendSnapshot | undefined;
  persistedActive: ActiveSendSnapshot | undefined;
  requestId: string;
  digest: string;
  caller: ActiveOperationCallerContext;
  nowMs?: number;
}): PierError {
  const { inProcessActive, persistedActive, requestId, digest, caller, nowMs } = input;
  if (inProcessActive && inProcessActive.id === requestId) {
    if (inProcessActive.digest !== undefined && inProcessActive.digest !== digest) {
      return new PierError('request_conflict', '这个请求标识已用于另一次操作', 409);
    }
    if (inProcessActive.digest === digest) {
      return buildSameOperationInFlightError(inProcessActive, caller, nowMs);
    }
  }
  if (persistedActive && persistedActive.id === requestId) {
    if (persistedActive.digest && persistedActive.digest !== digest) {
      return new PierError('request_conflict', '这个请求标识已用于另一次操作', 409);
    }
    if (persistedActive.digest === digest && !inProcessActive) {
      return buildSameOperationInFlightError(persistedActive, caller, nowMs);
    }
  }
  const activeOther =
    inProcessActive && inProcessActive.id !== requestId
      ? inProcessActive
      : persistedActive && persistedActive.id !== requestId
        ? persistedActive
        : undefined;
  return buildSendInProgressError(activeOther, caller, nowMs);
}

/** Verify whether a SQLite `submitted` row is genuinely owned by a live lock/broker owner. */
export function isLiveSqliteSubmittedOwner(input: {
  id: string;
  session: string;
  inFlightSessionOps: ReadonlyMap<string, ActiveSendSnapshot>;
  isActive?: (requestId: string) => boolean;
  db: DatabaseSync;
}): boolean {
  const { id, session, inFlightSessionOps, isActive, db } = input;
  if (isActive?.(id)) return true;
  const localHolder = inFlightSessionOps.get(session);
  if (localHolder) return localHolder.id === id;
  // Cross-process lock: only treat as live owner when no newer submitted row exists for this session.
  const newest = db
    .prepare(
      "SELECT id FROM sends WHERE session=? AND state='submitted' ORDER BY created DESC LIMIT 1",
    )
    .get(session) as { id: string } | undefined;
  return newest?.id === id;
}

/** Verify whether a Postgres `submitted` row has a live (non-expired) owner lease. */
export function isLivePostgresSubmittedOwner(input: {
  id: string;
  row: Pick<JournalSendEntry, 'session' | 'owner_instance_id' | 'lease_expires_at'>;
  localInstanceId: string;
  inFlightSessionOps: ReadonlyMap<string, ActiveSendSnapshot>;
  isActive?: (requestId: string) => boolean;
  nowMs?: number;
}): boolean {
  const { id, row, localInstanceId, inFlightSessionOps, isActive, nowMs = Date.now() } = input;
  if (isActive?.(id)) return true;
  const localHolder = inFlightSessionOps.get(row.session);
  if (localHolder) return localHolder.id === id;
  if (row.owner_instance_id === localInstanceId) return false;
  const expiresAt =
    row.lease_expires_at === null || row.lease_expires_at === undefined
      ? NaN
      : Number(row.lease_expires_at);
  return Number.isFinite(expiresAt) && expiresAt > nowMs;
}

export function querySqliteActiveSend(
  db: DatabaseSync,
  session: string,
  excludeId?: string,
): ActiveSendSnapshot | undefined {
  const row = (
    excludeId !== undefined
      ? db
          .prepare(
            "SELECT id,kind,created,delivery_mode,principal_id,digest FROM sends WHERE session=? AND state='submitted' AND id<>? ORDER BY created DESC LIMIT 1",
          )
          .get(session, excludeId)
      : db
          .prepare(
            "SELECT id,kind,created,delivery_mode,principal_id,digest FROM sends WHERE session=? AND state='submitted' ORDER BY created DESC LIMIT 1",
          )
          .get(session)
  ) as ActiveRowFields | undefined;
  return row ? activeSendSnapshotFromRow(row.id, row) : undefined;
}

export async function queryPostgresActiveSend(
  executor: SqlExecutor,
  sendsTable: string,
  session: string,
  options?: { excludeId?: string; nowMs?: number },
): Promise<ActiveSendSnapshot | undefined> {
  const res =
    options?.excludeId !== undefined
      ? await executor.query<ActiveRowFields & Record<string, unknown>>(
          `SELECT id, kind, created, delivery_mode, principal_id, digest
             FROM ${sendsTable}
            WHERE session = $1 AND state = 'submitted' AND id <> $2
            ORDER BY created DESC
            LIMIT 1`,
          [session, options.excludeId],
        )
      : await executor.query<ActiveRowFields & Record<string, unknown>>(
          `SELECT id, kind, created, delivery_mode, principal_id, digest
             FROM ${sendsTable}
            WHERE session = $1 AND state = 'submitted'
              AND lease_expires_at IS NOT NULL AND lease_expires_at > $2
            ORDER BY created DESC
            LIMIT 1`,
          [session, options?.nowMs ?? Date.now()],
        );
  const row = res.rows[0];
  return row ? activeSendSnapshotFromRow(row.id, row) : undefined;
}

/**
 * Redact `operationId` from a `send_in_progress` error when forwarding to a caller
 * that is not authorized to inspect another principal's active operation.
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
