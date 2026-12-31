import type { Activity } from './index.ts';
import { applyActivityTransientNotice } from './activity-transient-notice.ts';

export interface ApprovalLike {
  outcome?: unknown;
}

export interface ProjectSessionActivityInput {
  activity?: Activity;
  /** Optional raw approval cards; when provided, only unresolved approvals (`!outcome`) count. */
  approvals?: readonly ApprovalLike[];
  /** Explicit count of unresolved approvals when raw cards are unavailable. */
  approvalsCount?: number;
  pendingQuestionsCount?: number;
}

export interface SessionActivitySnapshot {
  sessionId: string;
  activity: Activity;
  approvals?: readonly ApprovalLike[];
  approvalsCount?: number;
  pendingQuestionsCount?: number;
  /** Monotonic SSE event cursor when available. */
  cursor?: number;
  /** Monotonic catalog/event revision when available. */
  revision?: number;
  /** ISO-8601 timestamp used as a secondary freshness boundary when cursor/revision is absent or equal. */
  updatedAt?: string;
}

/** Count only approvals that have not yet been resolved with an outcome. */
export function countUnresolvedApprovals(approvals?: readonly ApprovalLike[]): number {
  if (!approvals?.length) return 0;
  let count = 0;
  for (const approval of approvals) {
    if (!approval.outcome) count += 1;
  }
  return count;
}

/** True when the session itself is blocked on human approval or direct user input. */
export function isBlockingSessionActivity(activity?: Activity): boolean {
  return activity?.state === 'waiting-approval' || activity?.state === 'waiting-input';
}

/** True when the session has ended in a terminal error or manual interruption state. */
export function isTerminalSessionActivity(activity?: Activity): boolean {
  return activity?.state === 'failed' || activity?.state === 'interrupted';
}

/**
 * True when the session is actively running (including non-blocking background waits)
 * and neither human-blocked nor already in a terminal failure/interruption state.
 */
export function isLiveRunningActivity(activity?: Activity): boolean {
  if (isBlockingSessionActivity(activity) || isTerminalSessionActivity(activity)) return false;
  return activity?.state === 'running' || Boolean(activity?.waiting?.length);
}

/**
 * Single source of truth for projecting a session's effective native activity state.
 * Unresolved approvals and pending user questions take precedence over background running/idle
 * while preserving non-blocking `waiting[]`, `since`, `focus`, `activeTool`, and `queuedCount`.
 * When raw approval cards are supplied and all of them already have an `outcome`, a stale
 * `waiting-approval` base state is cleared rather than kept indefinitely.
 */
export function projectSessionActivity(input: ProjectSessionActivityInput): Activity {
  const base: Activity = applyActivityTransientNotice(input.activity ?? { state: 'unknown' });
  const unresolvedApprovals =
    input.approvals !== undefined
      ? countUnresolvedApprovals(input.approvals)
      : input.approvalsCount;
  if ((unresolvedApprovals ?? 0) > 0) {
    return base.state === 'waiting-approval'
      ? base
      : applyActivityTransientNotice({ ...base, state: 'waiting-approval' });
  }
  if ((input.pendingQuestionsCount ?? 0) > 0) {
    return base.state === 'waiting-input'
      ? base
      : applyActivityTransientNotice({ ...base, state: 'waiting-input' });
  }
  if (
    base.state === 'waiting-approval' &&
    input.approvals !== undefined &&
    input.approvals.length > 0 &&
    unresolvedApprovals === 0
  ) {
    return applyActivityTransientNotice({
      ...base,
      state: base.waiting?.length ? 'running' : 'idle',
    });
  }
  return base;
}

/**
 * Preserve daemon-projected auxiliary fields (such as `queuedCount`) when an incoming
 * native activity update omits them.
 */
export function mergeProjectedActivity(
  current: Activity | undefined,
  incoming: Activity,
): Activity {
  const normalizedIncoming = applyActivityTransientNotice(incoming);
  if (current?.queuedCount !== undefined && normalizedIncoming.queuedCount === undefined) {
    return { ...normalizedIncoming, queuedCount: current.queuedCount };
  }
  return normalizedIncoming;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isFiniteNumber(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Merges an incoming activity snapshot for the same session while rejecting stale snapshots
 * (lower cursor, lower revision, or older `updatedAt` timestamp) so late catalog polls or
 * out-of-order SSE events never roll back newer state.
 */
export function reconcileSessionActivitySnapshot(
  current: SessionActivitySnapshot | undefined,
  incoming: SessionActivitySnapshot,
): SessionActivitySnapshot {
  const projectedIncoming = projectSessionActivity(incoming);
  if (!current || current.sessionId !== incoming.sessionId) {
    return {
      ...incoming,
      activity: projectedIncoming,
    };
  }
  if (isFiniteNumber(current.cursor) && isFiniteNumber(incoming.cursor)) {
    if (incoming.cursor < current.cursor) return current;
    if (incoming.cursor > current.cursor) {
      return {
        ...incoming,
        revision: incoming.revision ?? current.revision,
        activity: mergeProjectedActivity(current.activity, projectedIncoming),
      };
    }
  }
  if (isFiniteNumber(current.revision) && isFiniteNumber(incoming.revision)) {
    if (incoming.revision < current.revision) return current;
    if (incoming.revision > current.revision) {
      return {
        ...incoming,
        cursor: incoming.cursor ?? current.cursor,
        activity: mergeProjectedActivity(current.activity, projectedIncoming),
      };
    }
  }
  const currentMs = parseTimestampMs(current.updatedAt);
  const incomingMs = parseTimestampMs(incoming.updatedAt);
  if (currentMs !== undefined && incomingMs !== undefined && incomingMs < currentMs) {
    return current;
  }
  return {
    ...incoming,
    cursor: incoming.cursor ?? current.cursor,
    revision: incoming.revision ?? current.revision,
    updatedAt: incoming.updatedAt ?? current.updatedAt,
    activity: mergeProjectedActivity(current.activity, projectedIncoming),
  };
}
