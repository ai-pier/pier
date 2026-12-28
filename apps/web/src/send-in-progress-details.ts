import {
  SEND_IN_PROGRESS_CODE,
  isSameOperationInFlightDetails,
  isSameOperationInProgressDetails,
  parseSendInProgressDetails,
  type SendInProgressDetails,
} from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';
import type { Draft, FailedSendRecord } from './draft-schema.ts';

export {
  SEND_IN_PROGRESS_CODE,
  isSameOperationInFlightDetails,
  isSameOperationInProgressDetails,
  parseSendInProgressDetails,
};
export type { SendInProgressDetails };

/** Show a gentle explanation when a steer send waits longer than this threshold. */
export const LONG_STEER_WAIT_HINT_MS = 8_000;

/**
 * True when an error reports that THIS exact `requestId` is still live in-flight (`submitted`)
 * on the server:
 * - Current contract: `409 delivery_unknown` + `{ activeOperation: { sameOperation: true, inFlight: true } }`.
 * - Forward/backward defensive support: `409 send_in_progress` + `{ activeOperation: { sameOperation: true } }`.
 */
export function isSameOperationInProgressError(error: unknown): boolean {
  if (!(error instanceof PierClientError)) return false;
  if (error.code === 'delivery_unknown') {
    return isSameOperationInFlightDetails(error.details);
  }
  if (error.code === SEND_IN_PROGRESS_CODE) {
    return isSameOperationInProgressDetails(error.details);
  }
  return false;
}

export function isSameOperationInFlightRecord(failedSend: FailedSendRecord | undefined): boolean {
  if (!failedSend?.sendInProgress) return false;
  const active = failedSend.sendInProgress.activeOperation;
  if (!active.sameOperation) return false;
  if (failedSend.code === 'delivery_unknown') return active.inFlight === true;
  if (failedSend.code === SEND_IN_PROGRESS_CODE) return active.inFlight !== false;
  return false;
}

export function isSendInProgressBannerRecord(failedSend: FailedSendRecord | undefined): boolean {
  if (!failedSend) return false;
  return failedSend.code === SEND_IN_PROGRESS_CODE || isSameOperationInFlightRecord(failedSend);
}

/** Stable normalized signature of editable draft payload, used to protect user edits on settle. */
export function computeDraftContentSignature(
  draft: Pick<Draft, 'text' | 'images' | 'attachments' | 'mentions'>,
): string {
  return JSON.stringify([
    draft.text.replace(/\r\n?/g, '\n').trim(),
    (draft.images ?? []).map((item) => item.key),
    (draft.attachments ?? []).map((item) => item.key),
    (draft.mentions ?? []).map((item) => item.sessionId),
  ]);
}

export function resolveLiveElapsedMs(
  details: SendInProgressDetails | undefined,
  fallbackAt?: number,
  nowMs = Date.now(),
): number | undefined {
  const startedAt = details?.activeOperation.startedAt;
  if (startedAt) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.round(nowMs - parsed));
    }
  }
  const reported = details?.activeOperation.elapsedMs;
  if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) {
    const drift =
      typeof fallbackAt === 'number' && Number.isFinite(fallbackAt)
        ? Math.max(0, nowMs - fallbackAt)
        : 0;
    return Math.round(reported + drift);
  }
  return undefined;
}

export function formatWaitDuration(
  elapsedMs: number | undefined,
  isEn: boolean,
): string | undefined {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined;
  const totalSeconds = Math.max(1, Math.round(elapsedMs / 1000));
  if (totalSeconds < 60) {
    return isEn ? `${totalSeconds}s` : `${totalSeconds} 秒`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (seconds === 0) {
    return isEn ? `${minutes}m` : `${minutes} 分钟`;
  }
  return isEn ? `${minutes}m ${seconds}s` : `${minutes} 分 ${seconds} 秒`;
}

export function formatSendInProgressSummary(
  details: SendInProgressDetails | undefined,
  isEn: boolean,
  options?: { fromCancelledPending?: boolean; elapsedMs?: number },
): string {
  const sameOperation = details?.activeOperation.sameOperation === true;
  const waited = formatWaitDuration(options?.elapsedMs ?? details?.activeOperation.elapsedMs, isEn);
  if (sameOperation) {
    if (options?.fromCancelledPending) {
      return isEn
        ? waited
          ? `The original message is still waiting on the server to be accepted by the engine (waited ${waited}) and was not cancelled. It will take effect once the current step finishes.`
          : 'The original message is still waiting on the server to be accepted by the engine and was not cancelled. It will take effect once the current step finishes.'
        : waited
          ? `原消息已在服务端等待引擎接收（已等待 ${waited}），未撤销，完成当前步骤后将自动生效。`
          : '原消息已在服务端等待引擎接收，未撤销，完成当前步骤后将自动生效。';
    }
    return isEn
      ? waited
        ? `This message is waiting for the engine to accept it (waited ${waited}). It will take effect automatically once the current step or compaction finishes — no need to resend.`
        : 'This message is waiting for the engine to accept it. It will take effect automatically once the current step or compaction finishes — no need to resend.'
      : waited
        ? `这条消息正在等待引擎接收（已等待 ${waited}），引擎完成当前步骤或上下文压缩后会自动生效，无需重复发送。`
        : '这条消息正在等待引擎接收，引擎完成当前步骤或上下文压缩后会自动生效，无需重复发送。';
  }
  return isEn
    ? waited
      ? `The previous message is waiting for the engine to accept it (waited ${waited}).`
      : 'The previous message is waiting for the engine to accept it.'
    : waited
      ? `上一条消息正在等待引擎接收（已等待 ${waited}）。`
      : '上一条消息正在等待引擎接收。';
}

export function formatLongSteerPendingHint(isEn: boolean): string {
  return isEn
    ? 'Waiting for the engine to finish the current step before accepting your message…'
    : '正在等待引擎完成当前步骤后接收插入消息…';
}
