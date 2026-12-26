import {
  computeSearchContentFingerprint,
  mergeWithPreservedHeadUsers,
  parseSearchTimestampMs,
  type SearchableMessageRow,
} from './session-search-text.ts';
import type { IndexedSessionMeta, SessionSearchCoverage } from './session-search-types.ts';

export interface ExistingIndexedMessage {
  messageId: string;
  role: 'user' | 'assistant';
  createdAt: string;
  createdAtMs: number;
  messageSeq: number;
  content: string;
}

export interface UpsertPlanOptions {
  preserveHeadUserCount: number;
  maxMessages: number;
  coverage: SessionSearchCoverage;
  expectedIndexVersion?: number;
}

export type SessionSearchUpsertPlan =
  | { action: 'reject' | 'noop' }
  | {
      action: 'apply';
      finalOrdered: SearchableMessageRow[];
      keepIds: Set<string>;
      finalFingerprint: string;
      effectiveSessionUpdatedAtMs: number;
      nextCoverage: SessionSearchCoverage;
      nextIndexVersion: number;
    };

function compareExistingOrder(a: ExistingIndexedMessage, b: ExistingIndexedMessage): number {
  return (
    a.createdAtMs - b.createdAtMs ||
    a.messageSeq - b.messageSeq ||
    (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0)
  );
}

/**
 * Shared SQLite + PostgreSQL planner for monotonic optimistic-version guards,
 * coverage preservation (`full` vs `tail`), and deterministic message ordering.
 */
export function planSessionSearchUpsert(input: {
  existingSession: IndexedSessionMeta | undefined;
  existingMessageCount: number;
  existingRows: readonly ExistingIndexedMessage[];
  incomingUpdatedAt: string;
  incomingMessages: readonly SearchableMessageRow[];
  options: UpsertPlanOptions;
}): SessionSearchUpsertPlan {
  const {
    existingSession,
    existingMessageCount,
    existingRows,
    incomingUpdatedAt,
    incomingMessages,
    options,
  } = input;
  const incomingUpdatedAtMs = parseSearchTimestampMs(incomingUpdatedAt);
  const existingUpdatedAtMs = existingSession
    ? existingSession.sessionUpdatedAtMs || parseSearchTimestampMs(existingSession.sessionUpdatedAt)
    : 0;

  if (existingSession) {
    // Never let an untimestamped partial window clobber an indexed session with a real timestamp.
    if (existingSession.sessionUpdatedAt !== '' && incomingUpdatedAt === '') {
      return { action: 'reject' };
    }
    // Never let a strictly older snapshot overwrite a newer indexed timestamp.
    if (
      incomingUpdatedAtMs > 0 &&
      existingUpdatedAtMs > 0 &&
      incomingUpdatedAtMs < existingUpdatedAtMs
    ) {
      return { action: 'reject' };
    }
    // Cross-instance optimistic lock: if index_version moved since this reader started,
    // reject same-timestamp/stale writes and allow only strictly newer timestamps.
    if (
      options.expectedIndexVersion !== undefined &&
      existingSession.indexVersion !== options.expectedIndexVersion &&
      !(incomingUpdatedAtMs > existingUpdatedAtMs)
    ) {
      return { action: 'reject' };
    }
  }

  const sameOrOlderVersion = Boolean(
    existingSession &&
    (incomingUpdatedAt === existingSession.sessionUpdatedAt ||
      (incomingUpdatedAtMs > 0 &&
        existingUpdatedAtMs > 0 &&
        incomingUpdatedAtMs <= existingUpdatedAtMs)),
  );

  let finalOrdered: SearchableMessageRow[];
  let keepIds: Set<string>;
  let nextCoverage: SessionSearchCoverage;

  if (existingSession?.coverage === 'full' && options.coverage === 'tail' && sameOrOlderVersion) {
    // P1-5: Same-version windowed tail refresh over an already-complete (`full`) index must
    // overlay updates/additions inside the tail window WITHOUT deleting older historical messages
    // (including earlier assistant replies) and WITHOUT downgrading `coverage` to `'tail'`.
    const incomingById = new Map<string, SearchableMessageRow>();
    for (const msg of incomingMessages) {
      incomingById.set(msg.messageId, msg);
    }
    const existingIds = new Set<string>();
    const merged: SearchableMessageRow[] = [];
    const sortedExisting = [...existingRows].sort(compareExistingOrder);
    for (const row of sortedExisting) {
      existingIds.add(row.messageId);
      const updated = incomingById.get(row.messageId);
      if (updated) {
        merged.push(updated);
      } else {
        merged.push({
          messageId: row.messageId,
          role: row.role,
          createdAt: row.createdAt,
          content: row.content,
        });
      }
    }
    for (const msg of incomingMessages) {
      if (!existingIds.has(msg.messageId)) {
        merged.push(msg);
      }
    }
    const effectiveCap = Math.max(options.maxMessages, existingRows.length);
    if (merged.length > effectiveCap) {
      const selected = new Set<number>();
      for (let i = 0; i < merged.length && selected.size < options.preserveHeadUserCount; i += 1) {
        if (merged[i]!.role === 'user') selected.add(i);
      }
      for (let i = merged.length - 1; i >= 0 && selected.size < effectiveCap; i -= 1) {
        selected.add(i);
      }
      finalOrdered = [...selected].sort((a, b) => a - b).map((idx) => merged[idx]!);
    } else {
      finalOrdered = merged;
    }
    keepIds = new Set(finalOrdered.map((m) => m.messageId));
    nextCoverage = 'full';
  } else if (options.coverage === 'tail') {
    const {
      preservedExisting,
      keptIncoming,
      keepIds: mergedKeepIds,
    } = mergeWithPreservedHeadUsers(
      existingRows.map((row) => ({
        messageId: row.messageId,
        role: row.role,
        createdAt: row.createdAt,
        order: row.messageSeq,
        raw: row,
      })),
      incomingMessages,
      options.preserveHeadUserCount,
      options.maxMessages,
    );
    finalOrdered = [
      ...preservedExisting.map((entry) => ({
        messageId: entry.raw.messageId,
        role: entry.raw.role,
        createdAt: entry.raw.createdAt,
        content: entry.raw.content,
      })),
      ...keptIncoming,
    ];
    keepIds = mergedKeepIds;
    const retainedAllExisting =
      existingSession?.coverage === 'full' &&
      existingRows.every((row) => keepIds.has(row.messageId));
    nextCoverage = retainedAllExisting ? 'full' : 'tail';
  } else {
    finalOrdered =
      incomingMessages.length <= options.maxMessages
        ? [...incomingMessages]
        : incomingMessages.slice(-options.maxMessages);
    keepIds = new Set(finalOrdered.map((m) => m.messageId));
    nextCoverage = 'full';
  }

  const finalFingerprint = computeSearchContentFingerprint(finalOrdered);
  const metadataComplete =
    existingSession !== undefined &&
    (incomingUpdatedAt === '' || existingSession.sessionUpdatedAtMs > 0);

  if (
    metadataComplete &&
    existingSession.sessionUpdatedAt === incomingUpdatedAt &&
    existingSession.contentFingerprint !== '' &&
    existingSession.contentFingerprint === finalFingerprint &&
    existingMessageCount === keepIds.size &&
    existingSession.coverage === nextCoverage
  ) {
    return { action: 'noop' };
  }

  let effectiveSessionUpdatedAtMs = incomingUpdatedAtMs;
  if (effectiveSessionUpdatedAtMs === 0) {
    for (const msg of finalOrdered) {
      const ts = parseSearchTimestampMs(msg.createdAt);
      if (ts > effectiveSessionUpdatedAtMs) effectiveSessionUpdatedAtMs = ts;
    }
  }

  return {
    action: 'apply',
    finalOrdered,
    keepIds,
    finalFingerprint,
    effectiveSessionUpdatedAtMs,
    nextCoverage,
    nextIndexVersion: (existingSession?.indexVersion ?? 0) + 1,
  };
}
