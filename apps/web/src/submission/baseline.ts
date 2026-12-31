import type { Message } from '@ai-pier/core';
import type { SubmissionBaseline, SubmissionLifecycleStage } from './types.ts';

const MAX_RETAINED_BASELINES = 256;
const baselinesByKey = new Map<string, SubmissionBaseline>();

export function submissionScopeKey(
  scopeEpoch: number,
  sessionId: string,
  requestId: string,
): string {
  return `${scopeEpoch}\0${sessionId}\0${requestId}`;
}

function baselineKey(sessionId: string, requestId: string): string {
  return `${sessionId}\0${requestId}`;
}

/**
 * Snapshot the committed (`!provisional`) user messages already in the thread right
 * before a send starts, so post-baseline unproven native arrivals are detected exactly
 * without false positives on earlier identical messages.
 */
export function captureSubmissionBaseline(
  sessionId: string,
  requestId: string,
  messages: readonly Message[],
  capturedAt = Date.now(),
): SubmissionBaseline {
  const committedUserMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.provisional || message.role !== 'user') continue;
    committedUserMessageIds.add(message.id);
  }
  const entry: SubmissionBaseline = {
    sessionId,
    requestId,
    capturedAt,
    committedUserMessageIds,
    committedUserCount: committedUserMessageIds.size,
  };
  const key = baselineKey(sessionId, requestId);
  baselinesByKey.delete(key);
  baselinesByKey.set(key, entry);
  while (baselinesByKey.size > MAX_RETAINED_BASELINES) {
    const oldestKey = baselinesByKey.keys().next().value;
    if (oldestKey === undefined) break;
    baselinesByKey.delete(oldestKey);
  }
  return entry;
}

export function readSessionBaselines(sessionId: string): Map<string, SubmissionBaseline> {
  const out = new Map<string, SubmissionBaseline>();
  for (const baseline of baselinesByKey.values()) {
    if (baseline.sessionId === sessionId) {
      out.set(baseline.requestId, baseline);
    }
  }
  return out;
}

export function releaseSubmissionBaseline(sessionId: string, requestId: string): void {
  baselinesByKey.delete(baselineKey(sessionId, requestId));
}

const STAGE_ORDER: Readonly<Partial<Record<SubmissionLifecycleStage, number>>> = {
  draft: 0,
  submitting: 1,
  queued: 2,
  accepted: 3,
  bound: 4,
  nativeReady: 5,
};

/** Advance a submission stage monotonically; never regress `bound` or `nativeReady` on stale snapshots. */
export function advanceMonotonicStage(
  previous: SubmissionLifecycleStage | undefined,
  candidate: SubmissionLifecycleStage,
): SubmissionLifecycleStage {
  if (!previous || previous === candidate) return candidate;
  if (previous === 'nativeReady') return 'nativeReady';
  if (candidate === 'nativeReady' || candidate === 'bound') return candidate;
  if (previous === 'bound') return 'bound';
  if (candidate === 'unconfirmed' || candidate === 'failed' || candidate === 'cancelled') {
    return candidate;
  }
  if (previous === 'unconfirmed') return previous;
  const prevRank = STAGE_ORDER[previous];
  const nextRank = STAGE_ORDER[candidate];
  if (prevRank !== undefined && nextRank !== undefined) {
    return nextRank >= prevRank ? candidate : previous;
  }
  return candidate;
}
