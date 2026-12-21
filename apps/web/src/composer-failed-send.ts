import { PierClientError } from '@ai-pier/sdk';
import { discardImages } from './draft-images.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { loadDraft, problem, type Draft, type FailedSendRecord } from './environment.ts';
import { SETTINGS_CONFLICT_CODE } from './reply-submission.ts';
import type { SettingsConflictErrorFact } from './composer-conflict.ts';

export const DELIVERY_UNKNOWN_CODE = 'delivery_unknown';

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
): FailedSendRecord {
  const code = error instanceof PierClientError && error.code ? error.code : undefined;
  return {
    message: problem(error, locale),
    ...(code ? { code } : {}),
    at: Date.now(),
    ...(requestId ? { requestId } : {}),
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
export function recordDraftSendFailure(
  id: string,
  outgoingRequestId: string,
  error: unknown,
  locale: 'zh' | 'en',
): void {
  const current = loadDraft(id);
  if (current.requestId !== outgoingRequestId) return;
  const failedSend = buildFailedSendRecord(error, locale, outgoingRequestId);
  const keepRequestLock =
    failedSend.code === DELIVERY_UNKNOWN_CODE || failedSend.code === SETTINGS_CONFLICT_CODE;
  safeWriteComposerDraft(
    id,
    keepRequestLock
      ? { ...current, failedSend }
      : {
          ...current,
          requestId: undefined,
          requestSettings: undefined,
          requestDelivery: undefined,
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
): void {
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
      requestId: undefined,
      requestSettings: undefined,
      requestDelivery: undefined,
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
export function releaseMissingOperationLock(id: string, requestId: string): void {
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  if (!current.failedSend || current.failedSend.code === DELIVERY_UNKNOWN_CODE) return;
  safeWriteComposerDraft(
    id,
    {
      ...current,
      requestId: undefined,
      requestSettings: undefined,
      requestDelivery: undefined,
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
export function clearDeliveredFailedDraft(id: string, requestId: string): void {
  const current = loadDraft(id);
  if (current.requestId || current.failedSend?.requestId !== requestId) return;
  if (current.images?.length) void discardImages(current.images);
  safeWriteComposerDraft(
    id,
    {
      text: '',
      settings: current.settings,
    },
    'delivered failed draft cleanup',
  );
}
