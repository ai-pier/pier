import { sessionRecencyAt, type Session } from '@ai-pier/core';
import { compareMatterTimestamps } from '../model.ts';
import { isLiveAttention, isLiveRunning } from './sidebar-model.ts';

export const STANDALONE_HOT_MAX_COUNT = 5;
export const STANDALONE_HOT_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isEffectivelyArchivedSession(
  session: Pick<Session, 'activity' | 'archived'>,
): boolean {
  if (!session.archived) return false;
  const state = session.activity.state;
  return state !== 'running' && state !== 'waiting-approval' && state !== 'waiting-input';
}

export interface SelectHotStandaloneInput {
  standaloneSessions: readonly Session[];
  pinnedIds?: readonly string[];
  needsHumanSessionIds: ReadonlySet<string>;
  dismissals?: Readonly<Record<string, string>>;
  selectedSessionId?: string;
  nowMs?: number;
  maxCount?: number;
  windowMs?: number;
}

export interface HotStandaloneSelection {
  hotSessions: Session[];
  totalActiveCount: number;
  attentionCount: number;
  runningCount: number;
  containsSelected: boolean;
}

function compareByRecencyDesc(a: Session, b: Session): number {
  return (
    compareMatterTimestamps(sessionRecencyAt(b), sessionRecencyAt(a)) || a.id.localeCompare(b.id)
  );
}

function isWithinWindow(ts: string | undefined, nowMs: number, windowMs: number): boolean {
  if (!ts) return false;
  const parsed = Date.parse(ts);
  return !Number.isNaN(parsed) && nowMs - parsed <= windowMs;
}

/**
 * Selects the compact "hot" standalone sessions surfaced inside the Parallel Matters Tree:
 * 1. Pinned standalone sessions always appear first in explicit pin order.
 * 2. Live attention / running standalone sessions are always retained in the visible set
 *    (never truncated by `maxCount`), and recent (<24h) idle sessions fill remaining slots
 *    up to `maxCount`.
 * 3. All unpinned selected rows are ordered together strictly by stable turn-start `recencyAt`
 *    DESC so running/idle transitions never cause rows to jump under the cursor.
 * 4. If the currently selected active standalone session is not yet in the list, append it
 *    at the end without reshuffling visible rows.
 */
export function selectHotStandaloneSessions({
  standaloneSessions,
  pinnedIds = [],
  needsHumanSessionIds,
  dismissals,
  selectedSessionId,
  nowMs = Date.now(),
  maxCount = STANDALONE_HOT_MAX_COUNT,
  windowMs = STANDALONE_HOT_WINDOW_MS,
}: SelectHotStandaloneInput): HotStandaloneSelection {
  const pinnedOrder = new Map<string, number>();
  pinnedIds.forEach((id, idx) => {
    if (id && !pinnedOrder.has(id)) pinnedOrder.set(id, idx);
  });

  const pinned: Session[] = [];
  const liveUnpinned: Session[] = [];
  const recentIdle: Session[] = [];
  let selectedFallback: Session | undefined;
  let totalActiveCount = 0;
  let attentionCount = 0;
  let runningCount = 0;

  for (const s of standaloneSessions) {
    if (isEffectivelyArchivedSession(s)) continue;
    totalActiveCount += 1;

    const isAttn = isLiveAttention(s, needsHumanSessionIds, dismissals);
    const isRun = isLiveRunning(s);
    if (isAttn) attentionCount += 1;
    if (isRun) runningCount += 1;

    if (pinnedOrder.has(s.id)) {
      pinned.push(s);
    } else if (isAttn || isRun) {
      liveUnpinned.push(s);
    } else if (isWithinWindow(sessionRecencyAt(s), nowMs, windowMs)) {
      recentIdle.push(s);
    } else if (selectedSessionId && s.id === selectedSessionId) {
      selectedFallback = s;
    }
  }

  pinned.sort((a, b) => (pinnedOrder.get(a.id) ?? 0) - (pinnedOrder.get(b.id) ?? 0));
  recentIdle.sort(compareByRecencyDesc);

  const remainingSlots = Math.max(0, maxCount - pinned.length - liveUnpinned.length);
  const recentSlice = recentIdle.slice(0, remainingSlots);
  const unpinnedOrdered = [...liveUnpinned, ...recentSlice].sort(compareByRecencyDesc);
  const hotSessions = [...pinned, ...unpinnedOrdered];

  if (selectedSessionId && !hotSessions.some((s) => s.id === selectedSessionId)) {
    const selectedFromRecent = recentIdle
      .slice(remainingSlots)
      .find((s) => s.id === selectedSessionId);
    const extraSelected = selectedFromRecent ?? selectedFallback;
    if (extraSelected) hotSessions.push(extraSelected);
  }

  return {
    hotSessions,
    totalActiveCount,
    attentionCount,
    runningCount,
    containsSelected: Boolean(
      selectedSessionId && hotSessions.some((s) => s.id === selectedSessionId),
    ),
  };
}
