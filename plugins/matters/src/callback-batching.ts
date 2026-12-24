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

function isUrgentDelegation(delegation: MatterDelegation): boolean {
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
 * - Immediate (`0` / `baseCoalesceMs`) when any pending item or same-matter sibling is urgent
 *   (`waiting-approval`, `needs-human`, or carries an escalation).
 * - Immediate (`baseCoalesceMs`) when any pending item's matter disables batching (`0` or unset).
 * - Immediate (`baseCoalesceMs`) when no other sibling delegation in the same matter(s) is
 *   currently `active` + `running` (so single tasks and the final parallel task never stall).
 * - Otherwise wait up to `windowMs` from the earliest pending item's durable `pendingSince`
 *   (falling back to `updatedAt` only for pre-migration rows) so the deadline stays fixed
 *   across edits, receipt syncs, handovers, and daemon restarts.
 */
export function computeCallbackBatchDelay(
  input: CallbackBatchDelayInput,
): CallbackBatchDelayResult {
  const { pending, openForSupervisor, mattersById, activityBySession, baseCoalesceMs } = input;
  if (pending.length === 0) {
    return { delayMs: baseCoalesceMs, reason: 'empty' };
  }
  const pendingMatterIds = new Set(pending.map((d) => d.matterId));
  if (pending.some(isUrgentDelegation) || openForSupervisor.some(isUrgentDelegation)) {
    return { delayMs: 0, reason: 'urgent' };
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
    const anchor = d.pendingSince ?? d.updatedAt;
    const parsed = Date.parse(anchor);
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
  prefetchedPending?: readonly MatterDelegation[],
): Promise<number | undefined> {
  const pending =
    prefetchedPending ??
    (await store.listDelegations({
      supervisorSessionId,
      onlyPendingCallbacks: true,
    }));
  if (stopped() || !pending.length) return undefined;
  if (pending.some(isUrgentDelegation)) return 0;
  if (pending.some((d) => callback(d).delivery?.phase === 'busy')) return baseCoalesceMs;

  const mattersById = new Map<string, Pick<Matter, 'id' | 'policy'>>();
  let minWindow = Number.POSITIVE_INFINITY;
  for (const d of pending) {
    let matter = mattersById.get(d.matterId);
    if (!matter) {
      const loaded = await store.getMatter(d.matterId);
      if (loaded) {
        matter = loaded;
        mattersById.set(loaded.id, loaded);
      }
    }
    const w = matter?.policy.callbackBatchWindowMs ?? 0;
    if (w < minWindow) minWindow = w;
  }
  if (stopped()) return undefined;
  // Fast path: when callbackBatchWindowMs is disabled (default 0), skip querying open siblings.
  if (!Number.isFinite(minWindow) || minWindow <= baseCoalesceMs) {
    return baseCoalesceMs;
  }

  const open = await store.listDelegations({ supervisorSessionId, onlyOpen: true });
  if (stopped()) return undefined;
  return computeCallbackBatchDelay({
    pending,
    openForSupervisor: open,
    mattersById,
    activityBySession,
    baseCoalesceMs,
  }).delayMs;
}

export function groupPendingBySupervisor(
  delegations: readonly MatterDelegation[],
): Map<string, MatterDelegation[]> {
  const bySupervisor = new Map<string, MatterDelegation[]>();
  for (const d of delegations) {
    if (!d.pendingCallback) continue;
    const list = bySupervisor.get(d.supervisorSessionId);
    if (list) list.push(d);
    else bySupervisor.set(d.supervisorSessionId, [d]);
  }
  return bySupervisor;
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

  cancel(supervisor: string): void {
    const existing = this.timers.get(supervisor);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.timers.delete(supervisor);
  }

  clear(): void {
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
  }
}
