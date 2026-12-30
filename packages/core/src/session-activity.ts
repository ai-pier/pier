import type { Activity } from './index.ts';

export interface ProjectSessionActivityInput {
  activity?: Activity;
  approvalsCount?: number;
  pendingQuestionsCount?: number;
}

export interface SessionActivitySnapshot {
  sessionId: string;
  activity: Activity;
  approvalsCount?: number;
  pendingQuestionsCount?: number;
  /** Monotonic catalog/event revision when available. */
  revision?: number;
  /** ISO-8601 timestamp used as a secondary freshness boundary when revision is absent or equal. */
  updatedAt?: string;
}

/** True when the session itself is blocked on human approval or direct user input. */
export function isBlockingSessionActivity(activity?: Activity): boolean {
  return activity?.state === 'waiting-approval' || activity?.state === 'waiting-input';
}

/** True when the session is actively running (including non-blocking background waits) and not human-blocked. */
export function isLiveRunningActivity(activity?: Activity): boolean {
  if (isBlockingSessionActivity(activity)) return false;
  return activity?.state === 'running' || Boolean(activity?.waiting?.length);
}

/**
 * Single source of truth for projecting a session's effective native activity state.
 * Blocking approvals and pending user questions take precedence over background running/idle
 * while preserving non-blocking `waiting[]`, `since`, `focus`, `activeTool`, and `queuedCount`.
 */
export function projectSessionActivity(input: ProjectSessionActivityInput): Activity {
  const base: Activity = input.activity ?? { state: 'unknown' };
  if ((input.approvalsCount ?? 0) > 0) {
    return base.state === 'waiting-approval' ? base : { ...base, state: 'waiting-approval' };
  }
  if ((input.pendingQuestionsCount ?? 0) > 0) {
    return base.state === 'waiting-input' ? base : { ...base, state: 'waiting-input' };
  }
  return base;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Merges an incoming activity snapshot for the same session while rejecting stale snapshots
 * (lower revision or older `updatedAt` timestamp) so late catalog polls never roll back newer events.
 */
export function reconcileSessionActivitySnapshot(
  current: SessionActivitySnapshot | undefined,
  incoming: SessionActivitySnapshot,
): SessionActivitySnapshot {
  if (!current || current.sessionId !== incoming.sessionId) {
    return {
      ...incoming,
      activity: projectSessionActivity(incoming),
    };
  }
  if (
    typeof current.revision === 'number' &&
    typeof incoming.revision === 'number' &&
    Number.isFinite(current.revision) &&
    Number.isFinite(incoming.revision)
  ) {
    if (incoming.revision < current.revision) return current;
    if (incoming.revision > current.revision) {
      return {
        ...incoming,
        activity: projectSessionActivity(incoming),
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
    activity: projectSessionActivity(incoming),
  };
}
