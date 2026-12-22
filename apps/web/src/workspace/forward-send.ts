import { sessionMentionLimits, type SessionMention } from '@ai-pier/core';
import {
  buildFailedSendRecord,
  DELIVERY_UNKNOWN_CODE,
  isDeliveryUnknownError,
} from '../composer-failed-send.ts';
import { combineDraftText, MAX_CONTEXT_TEXT_LENGTH, writeComposerDraft } from '../draft-events.ts';
import { loadDraft } from '../environment.ts';
import { shouldRotateForkRequestId } from '../fork-request-id.ts';

export interface ForwardAttemptState {
  key: string;
  requestId: string;
}

export function buildForwardPayloadKey(
  targetId: string,
  formattedText: string,
  mentionSessionId?: string,
): string {
  return JSON.stringify([targetId, formattedText, mentionSessionId ?? '']);
}

/**
 * Maintain a stable `requestId` per logical `(target, formattedText, mention)` submission.
 * Only allocates a new UUID when the logical payload changes or after an explicit reset.
 */
export function resolveForwardRequestId(
  current: ForwardAttemptState | null,
  nextKey: string,
  createId: () => string = () => crypto.randomUUID(),
): ForwardAttemptState {
  if (current && current.key === nextKey) {
    return current;
  }
  return { key: nextKey, requestId: createId() };
}

/**
 * Only deterministic 4xx rejections (excluding `delivery_unknown`) guarantee the
 * previous attempt did not deliver and may safely rotate to a fresh `requestId`.
 */
export function shouldRotateForwardRequestId(error: unknown): boolean {
  return shouldRotateForkRequestId(error);
}

/**
 * True when send outcome is ambiguous (`delivery_unknown`, network drop, 502/504,
 * timeout, etc.) and must NEVER be blindly re-sent under a new UUID.
 */
export function isAmbiguousForwardError(error: unknown): boolean {
  return isDeliveryUnknownError(error);
}

export function validateForwardTextLength(
  formattedText: string,
  note: string,
  isEn: boolean,
): string | null {
  if (note.trim().length > MAX_CONTEXT_TEXT_LENGTH) {
    return isEn
      ? `Note exceeds the ${MAX_CONTEXT_TEXT_LENGTH.toLocaleString()}-character limit.`
      : `附言长度超过 ${MAX_CONTEXT_TEXT_LENGTH.toLocaleString()} 字上限，请精简后再试。`;
  }
  if (formattedText.length > MAX_CONTEXT_TEXT_LENGTH) {
    return isEn
      ? `Forwarded message exceeds the ${MAX_CONTEXT_TEXT_LENGTH.toLocaleString()}-character limit.`
      : `转发内容总长度超过 ${MAX_CONTEXT_TEXT_LENGTH.toLocaleString()} 字上限，请精简附言后再试。`;
  }
  return null;
}

/**
 * Persist a `delivery_unknown` verification anchor (`requestId` + `failedSend`)
 * into the target session draft without clobbering another unconfirmed send lock.
 */
export function persistForwardRecoveryLock(
  targetSessionId: string,
  input: {
    text: string;
    mention?: SessionMention;
    requestId: string;
    submittedAt: number;
    error: unknown;
    locale: 'zh' | 'en';
  },
): { locked: boolean; alreadyHadForeignLock: boolean } {
  const latest = loadDraft(targetSessionId);
  const foreignRequestLock = Boolean(latest.requestId && latest.requestId !== input.requestId);
  const foreignFailedLock = Boolean(
    latest.failedSend &&
    latest.failedSend.requestId &&
    latest.failedSend.requestId !== input.requestId,
  );
  if (foreignRequestLock || foreignFailedLock) {
    return { locked: false, alreadyHadForeignLock: true };
  }

  const sameAttemptAlreadyLocked = latest.requestId === input.requestId;
  const nextText = sameAttemptAlreadyLocked
    ? latest.text
    : combineDraftText(latest.text, input.text);
  const existingMentions = latest.mentions ?? [];
  const nextMentions =
    input.mention && !existingMentions.some((m) => m.sessionId === input.mention!.sessionId)
      ? [...existingMentions, input.mention].slice(0, sessionMentionLimits.count)
      : existingMentions;

  const failedSend = {
    ...buildFailedSendRecord(input.error, input.locale, input.requestId),
    code: DELIVERY_UNKNOWN_CODE,
    requestId: input.requestId,
  };

  writeComposerDraft(targetSessionId, {
    ...latest,
    text: nextText,
    ...(nextMentions.length ? { mentions: nextMentions } : {}),
    requestId: input.requestId,
    failedSend,
    submittedAt: latest.submittedAt ?? input.submittedAt,
  });
  return { locked: true, alreadyHadForeignLock: false };
}
