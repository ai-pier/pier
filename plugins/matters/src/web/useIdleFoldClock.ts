import { useEffect, useState } from 'react';
import type { Session } from '@ai-pier/core';
import {
  IDLE_ARCHIVE_MS,
  isActiveBlockingAttention,
  isExplicitlySettledMember,
  isLiveDelegation,
  isLiveRunning,
  maxValidTimestampMs,
} from './session-visibility.ts';
import { getDelegationForBinding, type MatterModel } from './sidebar-model.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;
const TIMER_EPSILON_MS = 50;

/**
 * Pure helper computing the exact delay (in ms) until the next currently visible ordinary idle
 * member crosses the 24h auto-fold threshold, or `null` when no pending transition exists.
 */
export function computeNextIdleFoldDelayMs(
  matterModel: MatterModel,
  allById: ReadonlyMap<string, Session>,
  nowMs: number,
): number | null {
  let minDelay = Number.POSITIVE_INFINITY;
  for (const [sessionId, binding] of matterModel.bindingBySession) {
    if (binding.role === 'coordinator') continue;
    const session = allById.get(sessionId);
    if (!session) continue;
    if (session.activity.state !== 'idle' && session.activity.state !== 'unknown') continue;
    const del = getDelegationForBinding(matterModel, binding);
    if (
      isLiveRunning(session) ||
      isActiveBlockingAttention(session, matterModel.needsHumanMatterChildKeys, binding, del)
    ) {
      continue;
    }
    if (isLiveDelegation(del) || isExplicitlySettledMember(binding, del)) continue;
    const lastActivityMs = maxValidTimestampMs(session.updatedAt, binding.updatedAt);
    if (!Number.isFinite(lastActivityMs)) continue;
    const expiresAt = lastActivityMs + IDLE_ARCHIVE_MS;
    if (expiresAt <= nowMs) continue;
    const delay = expiresAt - nowMs;
    if (delay < minDelay) minDelay = delay;
  }
  if (!Number.isFinite(minDelay)) return null;
  return Math.min(MAX_TIMEOUT_MS, Math.max(TIMER_EPSILON_MS, minDelay + TIMER_EPSILON_MS));
}

/**
 * Reactive single-shot timer clock that provides one consistent `nowMs` across the sidebar tree,
 * subtree counters, filtered search view, and session menus, and re-renders automatically at the
 * exact moment the next ordinary idle member crosses the 24h auto-fold threshold.
 */
export function useIdleFoldClock(
  matterModel: MatterModel,
  allById: ReadonlyMap<string, Session>,
): number {
  const [tick, setTick] = useState(0);
  const nowMs = Date.now();
  const nextDelay = computeNextIdleFoldDelayMs(matterModel, allById, nowMs);

  useEffect(() => {
    if (nextDelay === null) return;
    const timer = setTimeout(() => {
      setTick((value) => value + 1);
    }, nextDelay);
    return () => clearTimeout(timer);
  }, [nextDelay, tick]);

  return nowMs;
}
