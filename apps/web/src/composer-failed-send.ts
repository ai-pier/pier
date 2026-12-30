import { PierClientError } from '@ai-pier/sdk';
import { discardImages } from './draft-images.ts';
import {
  CLEARED_REQUEST_ENVELOPE,
  EMPTY_REQUEST_ENVELOPE,
  readDraftPendingReconciles,
  removePendingReconcile,
  removePendingReconciles,
  upsertPendingReconcile,
} from './draft-schema.ts';
import { writeComposerDraft } from './draft-events.ts';
import {
  getDraftStorageNamespace,
  loadDraft,
  problem,
  type Draft,
  type FailedSendRecord,
} from './environment.ts';
import { SETTINGS_CONFLICT_CODE, stripDeliveredSettings } from './reply-submission.ts';
import type { SettingsConflictErrorFact } from './composer-conflict.ts';
import {
  parseBrokerBlockingDetails,
  RUNTIME_RELOAD_REQUIRED_CODE,
} from './runtime-reload-details.ts';
import {
  SEND_IN_PROGRESS_CODE,
  formatSendInProgressSummary,
  isSameOperationInFlightRecord,
  isSameOperationInProgressError,
  parseSendInProgressDetails,
} from './send-in-progress-details.ts';
import type { Operation } from '@ai-pier/core';
import { extractBoundCwdFromError, INVALID_DIRECTORY_CODE } from './bound-cwd.ts';

export const DELIVERY_UNKNOWN_CODE = 'delivery_unknown';

const DEFINITE_HTTP_REJECT_STATUSES = new Set([
  400, 401, 402, 403, 404, 405, 409, 410, 412, 413, 415, 422, 429,
]);
/** Deterministic pre-delivery 503 rejections that never reached the native runtime. */
const DEFINITE_PRE_DELIVERY_503_CODES = new Set([
  'device_offline',
  'runtime_unavailable',
  'runtime_resource_exhausted',
  'server_shutting_down',
  'service_busy',
]);
const UNCERTAIN_ERROR_CODES = new Set([
  DELIVERY_UNKNOWN_CODE,
  'timeout',
  'request_timeout',
  'gateway_timeout',
  'bad_gateway',
  'network_error',
]);

/**
 * True when an error leaves server delivery/creation uncertain (network drop,
 * TypeError/AbortError/NetworkError, timeout codes, missing/non-integer status,
 * explicit `delivery_unknown`, HTTP 408, or any 5xx — including structured
 * 500/502 like `plugin_delivery_hook_failed` / `device_error` — except known
 * deterministic pre-delivery 503 codes). Callers MUST retain the original
 * `requestId` so recovery reconciles against `/api/operations/:requestId`
 * instead of blindly double-delivering.
 *
 * Definite pre-delivery rejections — deterministic 4xx (including 409/429,
 * excluding 408 and `delivery_unknown`) plus known pre-delivery 503 codes —
 * return `false` so `requestId` is released immediately for 1-click retry.
 */
export function isDeliveryUnknownError(error: unknown): boolean {
  if (!(error instanceof PierClientError)) return true;
  const code = error.code?.trim();
  if (!code) return true;
  if (code === SETTINGS_CONFLICT_CODE) return false;
  if (UNCERTAIN_ERROR_CODES.has(code) || code.endsWith('_timeout')) return true;
  if (!Number.isInteger(error.status)) return true;
  if (code === 'http_error') {
    return !DEFINITE_HTTP_REJECT_STATUSES.has(error.status);
  }
  if (error.status >= 400 && error.status < 500) {
    return error.status === 408;
  }
  if (error.status === 503 && DEFINITE_PRE_DELIVERY_503_CODES.has(code)) {
    return false;
  }
  return true;
}

/**
 * Only definite rejections (e.g. HTTP 400/401/403/404/413/422 or structured
 * daemon rejection codes) may release the original `requestId`. Uncertain
 * outcomes, settings conflicts, and `409 send_in_progress` where
 * `sameOperation === true` (the exact request is still `submitted` on the
 * server) keep the original `requestId` locked so recovery reconciles against
 * `/api/operations/:requestId` instead of double-sending.
 */
export function shouldKeepRequestIdOnFailure(error: unknown): boolean {
  if (error instanceof PierClientError && error.code === SETTINGS_CONFLICT_CODE) {
    return true;
  }
  if (isSameOperationInProgressError(error)) {
    return true;
  }
  return isDeliveryUnknownError(error);
}

export interface ComposerErrorFacts {
  errorCode?: string;
  errorText?: string;
  errorDetail?: SettingsConflictErrorFact;
}

export function deriveComposerErrorFacts(input: {
  delivered: boolean;
  draft: Draft;
  recorded?: {
    state?: string;
    error?: { code?: string; message?: string; status?: number; details?: unknown };
  };
  localError: unknown;
  locale: 'zh' | 'en';
}): ComposerErrorFacts {
  const { delivered, draft, recorded, localError, locale } = input;
  const errorCode =
    recorded?.error?.code ?? (localError instanceof PierClientError ? localError.code : undefined);
  const errorText =
    !delivered && recorded?.state !== 'completed'
      ? (recorded?.error?.message ??
        (localError ? problem(localError, locale) : undefined) ??
        (draft.requestId && draft.failedSend?.requestId === draft.requestId
          ? draft.failedSend.message
          : undefined))
      : undefined;
  const errorDetail: SettingsConflictErrorFact | undefined = recorded?.error
    ? {
        code: recorded.error.code,
        message: recorded.error.message,
        status: recorded.error.status,
        requestId: draft.requestId,
        details: recorded.error.details,
      }
    : localError instanceof PierClientError
      ? {
          code: localError.code,
          message: localError.message,
          status: localError.status,
          requestId: localError.requestId ?? draft.requestId,
          details: localError.details,
        }
      : undefined;
  return { errorCode, errorText, errorDetail };
}

export function buildFailedSendRecord(
  error: unknown,
  locale: 'zh' | 'en',
  requestId?: string,
  target?: { agent?: string; deviceId?: string },
): FailedSendRecord {
  const unknownOutcome = isDeliveryUnknownError(error);
  const code = unknownOutcome
    ? DELIVERY_UNKNOWN_CODE
    : error instanceof PierClientError && error.code
      ? error.code
      : undefined;
  const rawMessage = problem(error, locale).trim();
  const fallbackMessage = unknownOutcome
    ? locale === 'en'
      ? 'Delivery outcome unknown. Verify before resending.'
      : '未收到确切回执，请核对送达状态后再重试。'
    : locale === 'en'
      ? 'Request did not complete.'
      : '请求未完成。';
  const details =
    code === RUNTIME_RELOAD_REQUIRED_CODE && error instanceof PierClientError
      ? parseBrokerBlockingDetails(error.details)
      : undefined;
  const sendInProgress =
    (code === SEND_IN_PROGRESS_CODE || code === DELIVERY_UNKNOWN_CODE) &&
    error instanceof PierClientError
      ? parseSendInProgressDetails(error.details)
      : undefined;
  const boundCwd =
    code === INVALID_DIRECTORY_CODE
      ? extractBoundCwdFromError(
          error instanceof PierClientError ? error.details : undefined,
          rawMessage,
        )
      : undefined;
  const agent = target?.agent?.trim() || undefined;
  const deviceId = target?.deviceId;
  return {
    message: rawMessage || fallbackMessage,
    ...(code ? { code } : {}),
    at: Date.now(),
    ...(requestId ? { requestId } : {}),
    ...(details ? { details } : {}),
    ...(sendInProgress ? { sendInProgress } : {}),
    ...(boundCwd ? { boundCwd } : {}),
    ...(agent ? { agent } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
  };
}

/**
 * Construct a durable `failedSend` record when cancelling an in-flight request
 * reveals that the server already accepted it into `submitted` state.
 */
export function buildCancelledInProgressFailedSend(
  operation: Pick<Operation, 'kind' | 'recordedAt'>,
  locale: 'zh' | 'en',
  requestId: string,
  nowMs = Date.now(),
): FailedSendRecord {
  const startedAt = operation.recordedAt?.trim() || undefined;
  const parsedStart = startedAt ? Date.parse(startedAt) : NaN;
  const elapsedMs = Number.isFinite(parsedStart)
    ? Math.max(0, Math.round(nowMs - parsedStart))
    : undefined;
  const sendInProgress = {
    activeOperation: {
      operationId: requestId,
      sameOperation: true,
      inFlight: true,
      kind: operation.kind,
      ...(startedAt ? { startedAt } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    },
  };
  return {
    message: formatSendInProgressSummary(sendInProgress, locale === 'en', {
      fromCancelledPending: true,
      elapsedMs,
    }),
    code: DELIVERY_UNKNOWN_CODE,
    at: nowMs,
    requestId,
    sendInProgress,
    fromCancelledPending: true,
  };
}

function safeWriteComposerDraft(
  id: string,
  nextDraft: ReturnType<typeof loadDraft>,
  context: string,
): void {
  try {
    writeComposerDraft(id, nextDraft);
  } catch (storageError) {
    console.warn(`[ai-pier] Failed to persist ${context}:`, storageError);
  }
}

/**
 * Persist send failure metadata into the session draft so reload or daemon
 * restart never wipes the user's unsent message or why it failed.
 *
 * - `delivery_unknown` keeps `requestId` locked for delivery verification.
 * - `reply_settings_unavailable` keeps `requestId` for the conflict recovery UI.
 * - All other definitive failures release `requestId` so 1-click retry sends a
 *   fresh operation ID instead of hitting the journal's failed-entry replay.
 */
function matchesStorageNamespace(expectedNamespace?: string): boolean {
  return expectedNamespace === undefined || getDraftStorageNamespace() === expectedNamespace;
}

export function recordDraftSendFailure(
  id: string,
  outgoingRequestId: string,
  error: unknown,
  locale: 'zh' | 'en',
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  const current = loadDraft(id);
  if (current.requestId !== outgoingRequestId) return;
  const failedSend = buildFailedSendRecord(error, locale, outgoingRequestId);
  const keepRequestLock = shouldKeepRequestIdOnFailure(error);
  safeWriteComposerDraft(
    id,
    keepRequestLock
      ? { ...current, failedSend }
      : {
          ...current,
          ...EMPTY_REQUEST_ENVELOPE,
          failedSend,
        },
    'failedSend draft state',
  );
}

/**
 * Promote a failed journal operation discovered after reload into durable
 * `failedSend` metadata and release the stale request lock (except for settings
 * conflicts, which own their own dedicated recovery card).
 */
export function recordRecoveredOperationFailure(
  id: string,
  requestId: string,
  recordedError: { code?: string; message?: string } | undefined,
  locale: 'zh' | 'en',
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  if (recordedError?.code === SETTINGS_CONFLICT_CODE) return;
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  const fallbackMessage = locale === 'en' ? 'Request did not complete.' : '请求未完成。';
  const failedSend: FailedSendRecord = {
    message: recordedError?.message?.trim() || fallbackMessage,
    ...(recordedError?.code ? { code: recordedError.code } : {}),
    at: Date.now(),
    requestId,
  };
  safeWriteComposerDraft(
    id,
    {
      ...current,
      ...EMPTY_REQUEST_ENVELOPE,
      failedSend,
    },
    'recovered operation failure',
  );
}

/**
 * Release a lingering non-unknown `requestId` when the daemon restarted and its
 * operation journal no longer has the record (`operation_not_found`), while
 * preserving the durable `failedSend` banner and user draft.
 */
export function resolveActiveFailedSend(input: {
  draft: Draft;
  delivered: boolean;
  recorded?: Pick<Operation, 'state' | 'kind' | 'recordedAt'>;
  needsVerification?: boolean;
  pendingReconcileBanner?: FailedSendRecord;
  locale: 'zh' | 'en';
}): FailedSendRecord | undefined {
  const { draft, delivered, recorded, needsVerification, pendingReconcileBanner, locale } = input;
  if (delivered) return pendingReconcileBanner;
  if (needsVerification) {
    // Once `/api/operations/:id` confirms `unknown`, never show an optimistic in-flight banner.
    if (isSameOperationInFlightRecord(draft.failedSend)) return undefined;
    return draft.failedSend;
  }
  if (draft.requestId && recorded?.state === 'submitted') {
    const existing = draft.failedSend;
    if (
      existing &&
      existing.requestId === draft.requestId &&
      isSameOperationInFlightRecord(existing)
    ) {
      if (!existing.sendInProgress?.activeOperation.startedAt && recorded.recordedAt) {
        return {
          ...existing,
          sendInProgress: {
            activeOperation: {
              ...existing.sendInProgress!.activeOperation,
              startedAt: recorded.recordedAt,
            },
          },
        };
      }
      return existing;
    }
    return buildCancelledInProgressFailedSend(recorded, locale, draft.requestId);
  }
  return draft.failedSend ?? pendingReconcileBanner;
}

/**
 * When `/api/operations/:id` transitions an in-flight operation to `unknown`, overwrite any
 * optimistic `inFlight` failedSend metadata with a plain `delivery_unknown` record so reloads
 * and live UI immediately surface the standard verification recovery flow.
 */
export function downgradeInFlightToUnknown(
  id: string,
  requestId: string,
  recordedError: { code?: string; message?: string } | undefined,
  locale: 'zh' | 'en',
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  if (
    current.failedSend?.code === DELIVERY_UNKNOWN_CODE &&
    current.failedSend.requestId === requestId &&
    !current.failedSend.sendInProgress &&
    !current.failedSend.fromCancelledPending
  ) {
    return;
  }
  const fallbackMessage =
    locale === 'en'
      ? 'Delivery outcome unknown. Verify before resending.'
      : '未收到确切回执，请核对送达状态后再重试。';
  safeWriteComposerDraft(
    id,
    {
      ...current,
      failedSend: {
        message: recordedError?.message?.trim() || fallbackMessage,
        code: DELIVERY_UNKNOWN_CODE,
        at: Date.now(),
        requestId,
      },
    },
    'downgrade in-flight to delivery_unknown',
  );
}

/**
 * Persist an independent cancelled-request reconciliation marker as `unknown` so
 * verification remains visible across page reloads without ever touching the user's new draft.
 */
export function markPendingReconcileUnknown(
  id: string,
  requestId: string,
  errorMessage?: string,
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  const current = loadDraft(id);
  const list = readDraftPendingReconciles(current);
  const existing = list.find((item) => item.requestId === requestId);
  if (!existing) return;
  const trimmed = errorMessage?.trim() || undefined;
  if (existing.state === 'unknown' && existing.errorMessage === trimmed) {
    return;
  }
  safeWriteComposerDraft(
    id,
    {
      ...current,
      pendingReconcile: undefined,
      pendingReconciles: upsertPendingReconcile(list, {
        ...existing,
        state: 'unknown',
        ...(trimmed ? { errorMessage: trimmed } : {}),
      }),
    },
    'pendingReconcile unknown state',
  );
}

/** Clear a batch of independent cancelled-request entries by exact requestIds without touching others or the user's draft. */
export function clearPendingReconciles(
  id: string,
  requestIds: readonly string[],
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace) || requestIds.length === 0) return;
  const current = loadDraft(id);
  const list = readDraftPendingReconciles(current);
  const targets = new Set(requestIds);
  if (!list.some((item) => targets.has(item.requestId))) return;
  safeWriteComposerDraft(
    id,
    {
      ...current,
      pendingReconcile: undefined,
      pendingReconciles: removePendingReconciles(list, targets),
    },
    'pendingReconciles batch cleanup',
  );
}

/** Clear one independent cancelled-request reconciliation entry by exact requestId without touching other entries or the user's draft. */
export function clearPendingReconcile(
  id: string,
  requestId: string,
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  const current = loadDraft(id);
  const list = readDraftPendingReconciles(current);
  if (!list.some((item) => item.requestId === requestId)) return;
  safeWriteComposerDraft(
    id,
    {
      ...current,
      pendingReconcile: undefined,
      pendingReconciles: removePendingReconcile(list, requestId),
    },
    'pendingReconcile cleanup',
  );
}

export function releaseMissingOperationLock(
  id: string,
  requestId: string,
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  const isInFlightRecord = isSameOperationInFlightRecord(current.failedSend);
  if (current.failedSend?.code === DELIVERY_UNKNOWN_CODE && !isInFlightRecord) return;
  const clearSameOpBanner = isInFlightRecord && current.failedSend?.requestId === requestId;
  safeWriteComposerDraft(
    id,
    {
      ...current,
      ...(clearSameOpBanner ? CLEARED_REQUEST_ENVELOPE : EMPTY_REQUEST_ENVELOPE),
    },
    'missing operation lock release',
  );
}

/** Dismiss only the failed-send banner while keeping the user's draft intact. */
export function dismissDraftFailedSend(id: string): void {
  const current = loadDraft(id);
  if (!current.failedSend) return;
  safeWriteComposerDraft(
    id,
    {
      ...current,
      failedSend: undefined,
    },
    'failedSend dismissal',
  );
}

/**
 * Reconcile a draft whose `failedSend.requestId` was actually observed in the
 * server transcript (e.g. transport dropped after reaching the daemon).
 */
export function clearDeliveredFailedDraft(
  id: string,
  requestId: string,
  expectedNamespace?: string,
): void {
  if (!matchesStorageNamespace(expectedNamespace)) return;
  const current = loadDraft(id);
  if (current.requestId || current.failedSend?.requestId !== requestId) return;
  if (current.images?.length) void discardImages(current.images);
  const remainingSettings = stripDeliveredSettings(current.settings, current.requestSettings);
  safeWriteComposerDraft(
    id,
    {
      text: '',
      ...(remainingSettings ? { settings: remainingSettings } : {}),
    },
    'delivered failed draft cleanup',
  );
}
