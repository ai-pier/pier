import { PierError, type Activity } from '@ai-pier/core';
import { callback } from './callback-state.ts';
import type { Matter, MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export const maxCallbackBatchWindowMs = 60_000;

export function clampCallbackBatchWindowMs(value: number | null | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  if (value === null) return 0;
  if (!Number.isInteger(value) || value < 0 || value > maxCallbackBatchWindowMs) {
    throw new PierError(
      'invalid_request',
      `回调合批窗口（callbackBatchWindowMs）必须是 0 到 ${maxCallbackBatchWindowMs} 的整数毫秒值。`,
      400,
    );
  }
  return value;
}

export interface CallbackBatchDelayInput {
  pending: readonly MatterDelegation[];
  openForSupervisor: readonly MatterDelegation[];
  mattersById: ReadonlyMap<string, Pick<Matter, 'id' | 'policy'>>;
  activityBySession: ReadonlyMap<string, Activity>;
  baseCoalesceMs: number;
  nowMs?: number;
}

export interface CallbackBatchDelayResult {
  delayMs: number;
  reason:
    | 'empty'
    | 'urgent'
    | 'busy_retry'
    | 'disabled'
    | 'no_running_siblings'
    | 'window_expired'
    | 'batching';
}

function isUrgentPending(delegation: MatterDelegation): boolean {
  return (
    delegation.status === 'waiting-approval' ||
    delegation.status === 'needs-human' ||
    Boolean(delegation.escalation)
  );
}

function isRunningSibling(
  delegation: MatterDelegation,
  activityBySession: ReadonlyMap<string, Activity>,
): boolean {
  if (delegation.status !== 'active') return false;
  const observed = activityBySession.get(delegation.childSessionId)?.state;
  if (observed !== undefined) return observed === 'running';
  return delegation.lastChildActivity === 'running';
}

/**
 * Decide how long to defer a supervisor callback flush for coalescing parallel child completions.
 *
 * Rules:
 * - Immediate (`baseCoalesceMs`) when any pending item is urgent (`waiting-approval`,
 *   `needs-human`, or carries an escalation).
 * - Immediate (`baseCoalesceMs`) when any pending item's matter disables batching (`0` or unset).
 * - Immediate (`baseCoalesceMs`) when no other sibling delegation in the same matter(s) is
 *   currently `active` + `running` (so single tasks and the final parallel task never stall).
 * - Otherwise wait up to `windowMs` from the earliest pending item's `updatedAt` so the
 *   batch window is strictly bounded and never starves under trickling completions.
 */
export function computeCallbackBatchDelay(
  input: CallbackBatchDelayInput,
): CallbackBatchDelayResult {
  const { pending, openForSupervisor, mattersById, activityBySession, baseCoalesceMs } = input;
  if (pending.length === 0) {
    return { delayMs: baseCoalesceMs, reason: 'empty' };
  }
  if (pending.some(isUrgentPending)) {
    return { delayMs: baseCoalesceMs, reason: 'urgent' };
  }
  if (pending.some((d) => callback(d).delivery?.phase === 'busy')) {
    return { delayMs: baseCoalesceMs, reason: 'busy_retry' };
  }

  let windowMs = Number.POSITIVE_INFINITY;
  for (const d of pending) {
    const matterWindow = mattersById.get(d.matterId)?.policy.callbackBatchWindowMs ?? 0;
    if (matterWindow < windowMs) windowMs = matterWindow;
  }
  if (!Number.isFinite(windowMs) || windowMs <= baseCoalesceMs) {
    return { delayMs: baseCoalesceMs, reason: 'disabled' };
  }

  const pendingIds = new Set(pending.map((d) => d.id));
  const pendingMatterIds = new Set(pending.map((d) => d.matterId));
  const hasRunningSibling = openForSupervisor.some(
    (other) =>
      !pendingIds.has(other.id) &&
      pendingMatterIds.has(other.matterId) &&
      isRunningSibling(other, activityBySession),
  );
  if (!hasRunningSibling) {
    return { delayMs: baseCoalesceMs, reason: 'no_running_siblings' };
  }

  const nowMs = input.nowMs ?? Date.now();
  let earliestReadyMs = nowMs;
  for (const d of pending) {
    const parsed = Date.parse(d.updatedAt);
    if (!Number.isNaN(parsed) && parsed < earliestReadyMs) {
      earliestReadyMs = parsed;
    }
  }
  const remainingMs = earliestReadyMs + windowMs - nowMs;
  if (remainingMs <= baseCoalesceMs) {
    return { delayMs: Math.max(0, remainingMs), reason: 'window_expired' };
  }
  return { delayMs: remainingMs, reason: 'batching' };
}

export async function resolveSupervisorBatchDelayMs(
  store: MattersStoreLike,
  supervisorSessionId: string,
  activityBySession: ReadonlyMap<string, Activity>,
  baseCoalesceMs: number,
  stopped: () => boolean,
): Promise<number | undefined> {
  const open = await store.listDelegations({ supervisorSessionId, onlyOpen: true });
  if (stopped()) return undefined;
  const pending = open.filter((d) => d.pendingCallback);
  if (!pending.length) return undefined;
  const mattersById = new Map<string, Pick<Matter, 'id' | 'policy'>>();
  for (const d of pending) {
    if (!mattersById.has(d.matterId)) {
      const matter = await store.getMatter(d.matterId);
      if (matter) mattersById.set(matter.id, matter);
    }
  }
  if (stopped()) return undefined;
  return computeCallbackBatchDelay({
    pending,
    openForSupervisor: open,
    mattersById,
    activityBySession,
    baseCoalesceMs,
  }).delayMs;
}

export class CallbackFlushScheduler {
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; dueAt: number }>();
  private readonly onTrigger: (supervisor: string) => void;

  constructor(onTrigger: (supervisor: string) => void) {
    this.onTrigger = onTrigger;
  }

  has(supervisor: string): boolean {
    return this.timers.has(supervisor);
  }

  schedule(supervisor: string, delayMs: number): void {
    const normalizedDelay = Math.max(0, delayMs);
    const dueAt = Date.now() + normalizedDelay;
    const existing = this.timers.get(supervisor);
    if (existing) {
      if (existing.dueAt <= dueAt) return;
      clearTimeout(existing.timer);
      this.timers.delete(supervisor);
    }
    const timer = setTimeout(() => {
      this.timers.delete(supervisor);
      this.onTrigger(supervisor);
    }, normalizedDelay);
    timer.unref();
    this.timers.set(supervisor, { timer, dueAt });
  }

  clear(): void {
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
  }
}
