import type { SessionTurnFailure } from '@ai-pier/core';
import type { MemberAnomalyKind } from './member-anomaly-format.ts';

export const MAX_PENDING_ENTRIES = 512;
export const MAX_DEDUPE_ENTRIES = 2048;
export const MAX_DEFERRED_ENTRIES = 256;
export const MAX_IDLE_SEQ_ENTRIES = 2048;

export interface PendingMemberAnomaly {
  matterId: string;
  sessionId: string;
  eventKind: MemberAnomalyKind;
  turnId?: string;
  requestId?: string;
  lastFailure?: SessionTurnFailure;
  observedAt: string;
  coalescedCount: number;
  /** Coalesced debounce flush deadline attached directly to the pending entry. */
  dueAt?: number;
}

export interface ReadyMemberAnomaly {
  entry: PendingMemberAnomaly;
  matterTitle: string;
  sessionTitle: string;
  digest: string;
  lastFailure?: SessionTurnFailure;
}

export interface TrustedIdleContext {
  sessionId: string;
  idleSeq: number;
}

export function makeDebounceKey(matterId: string, sessionId: string): string {
  return `${matterId}\0${sessionId}`;
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Bounded in-memory buffers for {@link MemberAnomalyNotifier}: pending debounce entries
 * (each owning its own `dueAt` deadline so LRU eviction can never orphan an entry without a
 * timer), single-flight delivery queue, deferred entries, dedupe keys, and monotonic
 * supervisor idle sequence counters. Every map enforces an explicit LRU cap.
 */
export class MemberAnomalyBuffers {
  readonly pending = new Map<string, PendingMemberAnomaly>();
  readonly queuedEntries = new Map<string, PendingMemberAnomaly>();
  readonly queuedTrustedIdle = new Map<string, number>();
  readonly deferred = new Map<string, PendingMemberAnomaly>();
  readonly idleSeqBySession = new Map<string, number>();
  readonly busyAfterIdleSeq = new Map<string, number>();
  readonly seenKeys = new Map<string, true>();
  readonly maxDedupeEntries: number;
  readonly maxPendingEntries: number;

  constructor(options: { maxDedupeEntries?: number; maxPendingEntries?: number }) {
    this.maxDedupeEntries = Math.max(16, options.maxDedupeEntries ?? MAX_DEDUPE_ENTRIES);
    this.maxPendingEntries = Math.max(16, options.maxPendingEntries ?? MAX_PENDING_ENTRIES);
  }

  clear(): void {
    this.pending.clear();
    this.queuedEntries.clear();
    this.queuedTrustedIdle.clear();
    this.deferred.clear();
    this.idleSeqBySession.clear();
    this.busyAfterIdleSeq.clear();
    this.seenKeys.clear();
  }

  getIdleSeq(sessionId: string): number {
    return this.idleSeqBySession.get(sessionId) ?? 0;
  }

  bumpIdleSeq(sessionId: string): number {
    const next = this.getIdleSeq(sessionId) + 1;
    setBoundedMap(this.idleSeqBySession, sessionId, next, MAX_IDLE_SEQ_ENTRIES);
    return next;
  }

  markSupervisorBusy(sessionId: string): void {
    setBoundedMap(
      this.busyAfterIdleSeq,
      sessionId,
      this.getIdleSeq(sessionId),
      MAX_IDLE_SEQ_ENTRIES,
    );
  }

  hasBusySinceIdle(sessionId: string, idleSeq: number): boolean {
    return (
      this.getIdleSeq(sessionId) === idleSeq && this.busyAfterIdleSeq.get(sessionId) === idleSeq
    );
  }

  rememberDedupeKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      this.seenKeys.delete(key);
      this.seenKeys.set(key, true);
      return false;
    }
    setBoundedMap(this.seenKeys, key, true, this.maxDedupeEntries);
    return true;
  }

  upsertPending(entry: PendingMemberAnomaly, now: number, debounceMs: number): void {
    const key = makeDebounceKey(entry.matterId, entry.sessionId);
    let matterDeadline: number | undefined;
    for (const existing of this.pending.values()) {
      if (existing.matterId === entry.matterId && existing.dueAt !== undefined) {
        if (matterDeadline === undefined || existing.dueAt < matterDeadline) {
          matterDeadline = existing.dueAt;
        }
      }
    }
    const dueAt = matterDeadline ?? now + debounceMs;
    setBoundedMap(this.pending, key, { ...entry, dueAt }, this.maxPendingEntries);
  }

  earliestPendingDueAt(): number | undefined {
    let earliest: number | undefined;
    for (const entry of this.pending.values()) {
      const dueAt = entry.dueAt ?? 0;
      if (earliest === undefined || dueAt < earliest) earliest = dueAt;
    }
    return earliest;
  }

  drainDuePending(now: number): PendingMemberAnomaly[] {
    const readyMatters = new Set<string>();
    for (const entry of this.pending.values()) {
      if ((entry.dueAt ?? 0) <= now) {
        readyMatters.add(entry.matterId);
      }
    }
    if (readyMatters.size === 0) return [];
    const batch: PendingMemberAnomaly[] = [];
    for (const [key, entry] of this.pending) {
      if (!readyMatters.has(entry.matterId)) continue;
      this.pending.delete(key);
      const priorDeferred = this.deferred.get(key);
      if (priorDeferred) {
        this.deferred.delete(key);
        batch.push({
          ...entry,
          dueAt: undefined,
          coalescedCount: priorDeferred.coalescedCount + entry.coalescedCount,
        });
      } else {
        batch.push({ ...entry, dueAt: undefined });
      }
    }
    return batch;
  }

  deferEntry(entry: PendingMemberAnomaly): void {
    const key = makeDebounceKey(entry.matterId, entry.sessionId);
    const existing = this.deferred.get(key);
    const merged: PendingMemberAnomaly = existing
      ? {
          ...entry,
          dueAt: undefined,
          coalescedCount: existing.coalescedCount + entry.coalescedCount,
        }
      : { ...entry, dueAt: undefined };
    setBoundedMap(this.deferred, key, merged, MAX_DEFERRED_ENTRIES);
  }

  enqueue(entries: readonly PendingMemberAnomaly[], trustedIdle?: TrustedIdleContext): void {
    for (const entry of entries) {
      const key = makeDebounceKey(entry.matterId, entry.sessionId);
      const existing = this.queuedEntries.get(key);
      const merged: PendingMemberAnomaly = existing
        ? {
            ...entry,
            dueAt: undefined,
            coalescedCount: existing.coalescedCount + entry.coalescedCount,
          }
        : { ...entry, dueAt: undefined };
      setBoundedMap(this.queuedEntries, key, merged, this.maxPendingEntries);
    }
    if (trustedIdle) {
      const prev = this.queuedTrustedIdle.get(trustedIdle.sessionId) ?? 0;
      setBoundedMap(
        this.queuedTrustedIdle,
        trustedIdle.sessionId,
        Math.max(prev, trustedIdle.idleSeq),
        MAX_IDLE_SEQ_ENTRIES,
      );
    }
  }
}
