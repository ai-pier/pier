import { PierError, type Detail, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/plugin';
import { isTransientCallbackFailure } from './callback-errors.ts';
import type { CallbackSignal, Delivery } from './callback-state.ts';
import { extractCallbackEnvelopeRequestId, type MatterDelegation } from './model.ts';

export const UNCONFIRMED_BACKOFF_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
export const UNCONFIRMED_MAX_WINDOW_MS = 180_000;
export const UNCONFIRMED_HISTORY_TURNS = 8;

const REMOTE_SESSION_ID_RE = /^device\.[^.]+\..+/i;

export function isRemoteSupervisorSessionId(sessionId: string): boolean {
  return REMOTE_SESSION_ID_RE.test(sessionId);
}

export function resolveUnconfirmedBackoffMs(
  attempts: number,
  schedule: readonly number[] = UNCONFIRMED_BACKOFF_MS,
): number {
  if (!schedule.length) return UNCONFIRMED_BACKOFF_MS[0]!;
  const idx = Math.min(Math.max(0, attempts), schedule.length - 1);
  return Math.max(0, schedule[idx]!);
}

export function hasCallbackRequestIdAnchor(text: string, requestId: string): boolean {
  if (!text || !requestId) return false;
  return extractCallbackEnvelopeRequestId(text) === requestId;
}

export function findCommittedCallbackMessage(
  detail: Detail,
  requestId: string,
): Detail['messages'][number] | undefined {
  return detail.messages.find(
    (m) =>
      m.role === 'user' &&
      !m.provisional &&
      (m.sourceMessageId === requestId || hasCallbackRequestIdAnchor(m.text, requestId)),
  );
}

export function buildUnconfirmedTimeoutReason(params: {
  requestId: string;
  elapsedMs: number;
  journalState: string;
  historyChecked: boolean;
}): string {
  const seconds = Math.max(1, Math.round(params.elapsedMs / 1000));
  const historyNote = params.historyChecked
    ? `主控历史未见请求 ${params.requestId}`
    : '主控历史暂不可读';
  return `主控验收消息送达状态未知（delivery_unknown），对账 ${seconds}s 仍无法确认（SendJournal=${params.journalState}，${historyNote}），为防双发未自动重发，请先核对主控会话，再人工查看子会话结果。 请求 ${params.requestId}`;
}

export interface UnconfirmedReconcileContext {
  host: PierPluginServerHost;
  retryLimit: number;
  unconfirmedBackoffMs?: readonly number[];
  unconfirmedMaxWindowMs?: number;
  now?: () => number;
  detailCache: Map<string, Detail | null>;
  operationCache: Map<string, OperationLookupResult>;
}

export type OperationLookupResult =
  | { ok: true; operation: PluginOperationRecord | undefined }
  | { ok: false; code: string };

export interface UnconfirmedReconcileDecision {
  signal: CallbackSignal;
  /** True when the delegation remains unconfirmed and needs a follow-up timer. */
  scheduleReconcileAfterMs?: number;
  /** True when the delegation moved to `delivered` and should immediately check turn completion. */
  checkAuthoritativeTerminal?: boolean;
  /** True when a pre-delivery retry was unlocked and supervisor flush should be scheduled. */
  scheduleRetryFlush?: boolean;
}

async function readSupervisorDetail(
  ctx: UnconfirmedReconcileContext,
  supervisor: string,
  requestId: string,
): Promise<Detail | null> {
  const cached = ctx.detailCache.get(supervisor);
  if (cached !== undefined) return cached;
  try {
    const detail = (await ctx.host.readSession(supervisor, UNCONFIRMED_HISTORY_TURNS)) ?? null;
    ctx.detailCache.set(supervisor, detail);
    return detail;
  } catch (error) {
    ctx.host.log('warn', 'pier.matters.unconfirmed_history_lookup_failed', {
      supervisorSessionId: supervisor,
      requestId,
      code: error instanceof PierError ? error.code : 'session_lookup_failed',
    });
    ctx.detailCache.set(supervisor, null);
    return null;
  }
}

async function lookupOperation(
  ctx: UnconfirmedReconcileContext,
  supervisor: string,
  requestId: string,
): Promise<OperationLookupResult> {
  const cacheKey = `${supervisor}:${requestId}`;
  const cached = ctx.operationCache.get(cacheKey);
  if (cached) return cached;
  if (typeof ctx.host.readOperation !== 'function') {
    const result: OperationLookupResult = { ok: false, code: 'operation_lookup_unavailable' };
    ctx.operationCache.set(cacheKey, result);
    return result;
  }
  try {
    const operation = await ctx.host.readOperation(requestId);
    const result: OperationLookupResult = { ok: true, operation };
    ctx.operationCache.set(cacheKey, result);
    return result;
  } catch (error) {
    const code = error instanceof PierError ? error.code : 'operation_lookup_failed';
    ctx.host.log('warn', 'pier.matters.callback_lookup_failed', {
      supervisorSessionId: supervisor,
      requestId,
      code,
    });
    const result: OperationLookupResult = { ok: false, code };
    ctx.operationCache.set(cacheKey, result);
    return result;
  }
}

function receiptFromHistory(
  detail: Detail,
  supervisor: string,
  matched: Detail['messages'][number],
): Receipt {
  return {
    nativeId: detail.session.nativeId,
    sessionId: supervisor,
    ...(typeof matched.turnId === 'string' &&
      matched.turnId.length > 0 && { turnId: matched.turnId }),
  };
}

/**
 * Four-tier single-source-of-truth reconciliation decision tree for `sending` and
 * `unconfirmed` callback deliveries. Guarantees exact-once / zero-duplicate semantics:
 *
 * - Tier 1 (`SendJournal`): `completed` -> `ack`; transient `failed` -> safe `retry_wait`;
 *   permanent `failed` -> `needs-human`; `submitted` -> wait (history check on timeout).
 * - Tier 2 (`operation_not_found`): remote sessions never infer unsent from local absence;
 *   local same-DB sessions run double-insurance history verification AND verify an exact
 *   persisted payload snapshot (`pendingTargetSessionId` + `pendingPayloadText` anchored to `R`).
 *   Only when both hold does it unlock an idempotent same-`requestId` replay (so SendJournal's
 *   atomic primary-key deduplication mathematically prevents double-send even if a peer instance
 *   is still blocked inside `prepareSend()`). Missing snapshots or unreadable/offline history
 *   strictly fail closed until `unconfirmedMaxWindowMs`.
 * - Tier 3 (`unknown` / missing receipt): positive history proof (`sourceMessageId === R` or
 *   `<pier-matter-events requestId="R">`) -> `ack`; otherwise strict fail-closed (never resend).
 * - Tier 4 (window exhaustion): after `unconfirmedMaxWindowMs` (default 180s), escalate to
 *   `needs-human` (`phase = 'stopped'`) with full reconciliation audit trail.
 */
export async function reconcileUnconfirmedDelivery(
  ctx: UnconfirmedReconcileContext,
  delegation: MatterDelegation,
  state: Delivery,
): Promise<UnconfirmedReconcileDecision> {
  const supervisor = delegation.supervisorSessionId;
  const requestId = state.requestId;
  const schedule = ctx.unconfirmedBackoffMs ?? UNCONFIRMED_BACKOFF_MS;
  const maxWindowMs = Math.max(0, ctx.unconfirmedMaxWindowMs ?? UNCONFIRMED_MAX_WINDOW_MS);
  const nowMs = (ctx.now ?? Date.now)();
  const firstBackoffMs = resolveUnconfirmedBackoffMs(0, schedule);

  const lookup = await lookupOperation(ctx, supervisor, requestId);

  // [1A]/[1B]/[1C] Authoritative terminal journal records apply equally to `sending` and `unconfirmed`.
  if (lookup.ok && lookup.operation) {
    const op = lookup.operation;
    if (op.requestId === requestId && op.sessionId === supervisor) {
      if (op.state === 'completed' && op.receipt) {
        return {
          signal: { kind: 'ack', receipt: op.receipt },
          checkAuthoritativeTerminal: true,
        };
      }
      if (op.state === 'failed') {
        const code = op.error?.code ?? 'send_failed';
        return {
          signal: { kind: 'failure', code, busyLimit: ctx.retryLimit },
          scheduleRetryFlush: isTransientCallbackFailure(code),
        };
      }
    }
  }

  // `phase === 'sending'` may represent a live peer engine between `claimCallbacks()` and
  // `SendJournal.dispatch()`. Never run negative-proof retry while still in `sending`;
  // first demote to `unconfirmed` and let the bounded backoff / reconcile loop settle it.
  if (state.phase === 'sending') {
    const code = !lookup.ok
      ? lookup.code
      : !lookup.operation
        ? 'operation_not_found'
        : lookup.operation.requestId !== requestId || lookup.operation.sessionId !== supervisor
          ? 'operation_mismatch'
          : lookup.operation.state === 'completed'
            ? 'receipt_missing'
            : lookup.operation.state;
    return {
      signal: { kind: 'unconfirmed', code },
      scheduleReconcileAfterMs: firstBackoffMs,
    };
  }

  // From here on, `state.phase === 'unconfirmed'`.
  const parsedSince = state.unconfirmedSince ? Date.parse(state.unconfirmedSince) : Number.NaN;
  const parsedUpdated = Date.parse(delegation.updatedAt);
  const sinceMs = Number.isFinite(parsedSince)
    ? parsedSince
    : Number.isFinite(parsedUpdated)
      ? parsedUpdated
      : nowMs;
  const elapsedMs = Math.max(0, nowMs - sinceMs);
  const timedOut = elapsedMs >= maxWindowMs;
  const nextAttempts = (state.unconfirmedAttempts ?? 0) + 1;
  const nextBackoffMs = resolveUnconfirmedBackoffMs(nextAttempts, schedule);

  const deferOrFailClosed = (
    code: string,
    journalState: string,
    historyChecked: boolean,
  ): UnconfirmedReconcileDecision => {
    if (timedOut) {
      return {
        signal: {
          kind: 'unconfirmed_timeout',
          reason: buildUnconfirmedTimeoutReason({
            requestId,
            elapsedMs,
            journalState,
            historyChecked,
          }),
        },
      };
    }
    return {
      signal: { kind: 'unconfirmed', code, bumpAttempt: true },
      scheduleReconcileAfterMs: nextBackoffMs,
    };
  };

  if (!lookup.ok) {
    return deferOrFailClosed(lookup.code, lookup.code, false);
  }

  const op = lookup.operation;

  // Guard against mismatched operation identity.
  if (op && (op.requestId !== requestId || op.sessionId !== supervisor)) {
    return deferOrFailClosed('operation_mismatch', 'operation_mismatch', false);
  }

  // [1D] `submitted`: still in flight on broker/runtime — never resend.
  if (op?.state === 'submitted') {
    if (!timedOut) {
      return {
        signal: { kind: 'unconfirmed', code: 'submitted', bumpAttempt: true },
        scheduleReconcileAfterMs: nextBackoffMs,
      };
    }
    // Past the max observation window, perform Step 2 positive history proof before failing closed.
    const detail = await readSupervisorDetail(ctx, supervisor, requestId);
    const matched = detail ? findCommittedCallbackMessage(detail, requestId) : undefined;
    if (detail && matched) {
      return {
        signal: { kind: 'ack', receipt: receiptFromHistory(detail, supervisor, matched) },
        checkAuthoritativeTerminal: true,
      };
    }
    return deferOrFailClosed('submitted', 'submitted', detail !== null);
  }

  // [1E] `op === undefined` (`operation_not_found`)
  if (!op) {
    const remoteById = isRemoteSupervisorSessionId(supervisor);
    const detail = await readSupervisorDetail(ctx, supervisor, requestId);
    if (detail) {
      const matched = findCommittedCallbackMessage(detail, requestId);
      if (matched) {
        return {
          signal: { kind: 'ack', receipt: receiptFromHistory(detail, supervisor, matched) },
          checkAuthoritativeTerminal: true,
        };
      }
      const remoteOrOffline =
        remoteById ||
        Boolean(detail.session.device) ||
        detail.session.device?.online === false ||
        (detail.access.mode === 'read-only' &&
          detail.access.reasonCode === 'native_context_unavailable');
      const hasExactReplaySnapshot =
        typeof state.pendingPayloadText === 'string' &&
        state.pendingPayloadText.length > 0 &&
        state.pendingTargetSessionId === supervisor &&
        hasCallbackRequestIdAnchor(state.pendingPayloadText, requestId);
      if (!remoteOrOffline && hasExactReplaySnapshot) {
        // Guard concurrent two-engine `claimCallbacks -> sendSystemMessage` races:
        // when `unconfirmed` originated from `sending`, wait one backoff interval before
        // replaying under the EXACT SAME `requestId` + payload snapshot (which SendJournal
        // deduplicates atomically even if the original sender is still inside `prepareSend()`).
        const fromLiveSendingRaceWindow =
          state.unconfirmedCode === 'operation_not_found' && elapsedMs < firstBackoffMs;
        if (!fromLiveSendingRaceWindow) {
          return {
            signal: {
              kind: 'reconcile_retry',
              code: 'operation_not_found',
              retryLimit: ctx.retryLimit,
            },
            scheduleRetryFlush: true,
          };
        }
      }
      return deferOrFailClosed('operation_not_found', 'operation_not_found', true);
    }
    // History unreadable/offline: NEVER resend; keep backing off and fail-closed on timeout.
    return deferOrFailClosed('operation_not_found', 'operation_not_found', false);
  }

  // [1F] `op.state === 'unknown'` (or `completed` missing receipt): Step 2 positive proof only.
  const journalState = op.state === 'completed' ? 'receipt_missing' : op.state;
  const detail = await readSupervisorDetail(ctx, supervisor, requestId);
  const matched = detail ? findCommittedCallbackMessage(detail, requestId) : undefined;
  if (detail && matched) {
    return {
      signal: { kind: 'ack', receipt: receiptFromHistory(detail, supervisor, matched) },
      checkAuthoritativeTerminal: true,
    };
  }
  return deferOrFailClosed(journalState, journalState, detail !== null);
}

/**
 * Bounded per-delegation timer scheduler for exponential backoff reconciliation of
 * `phase === 'unconfirmed'` callbacks. All timers are `.unref()`ed and cleared on
 * shutdown begin / engine close.
 */
export class UnconfirmedReconcileScheduler {
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; dueAt: number }>();
  private readonly onTrigger: (delegationId: string) => void;

  constructor(onTrigger: (delegationId: string) => void) {
    this.onTrigger = onTrigger;
  }

  has(delegationId: string): boolean {
    return this.timers.has(delegationId);
  }

  size(): number {
    return this.timers.size;
  }

  schedule(delegationId: string, delayMs: number): void {
    const normalized = Math.max(0, delayMs);
    const dueAt = Date.now() + normalized;
    const existing = this.timers.get(delegationId);
    if (existing) {
      if (existing.dueAt <= dueAt) return;
      clearTimeout(existing.timer);
      this.timers.delete(delegationId);
    }
    const timer = setTimeout(() => {
      this.timers.delete(delegationId);
      this.onTrigger(delegationId);
    }, normalized);
    timer.unref();
    this.timers.set(delegationId, { timer, dueAt });
  }

  cancel(delegationId: string): void {
    const existing = this.timers.get(delegationId);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.timers.delete(delegationId);
  }

  clear(): void {
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
  }
}
