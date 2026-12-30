import type { QueuedMessage, Session } from '@ai-pier/core';

export interface QueueSnapshot {
  sessionId: string;
  nativeCount: number;
  daemonCount: number;
  totalCount: number;
  items: readonly QueuedMessage[];
}

export interface ProjectSessionQueueInput {
  sessionId: string;
  nativeItems?: readonly QueuedMessage[];
  daemonItems?: readonly QueuedMessage[];
}

/**
 * Single source of truth for merging native runtime queued messages and
 * Daemon-level durable FIFO queue items.
 *
 * Invariant I-C6: detail queue lists and summary `activity.queuedCount` are
 * always derived from the exact same deduplicated `QueueSnapshot` keyed by
 * `clientMessageId || id`.
 */
export function projectSessionQueue(input: ProjectSessionQueueInput): QueueSnapshot {
  const normalizedNative: QueuedMessage[] = (input.nativeItems ?? []).map((item) => ({
    ...item,
    source: item.source ?? 'native',
    cancellable: item.cancellable ?? false,
  }));
  const daemonItems = input.daemonItems ?? [];

  const seen = new Set<string>();
  const items: QueuedMessage[] = [];
  for (const item of [...normalizedNative, ...daemonItems]) {
    const key = item.clientMessageId || item.id;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }

  return {
    sessionId: input.sessionId,
    nativeCount: normalizedNative.length,
    daemonCount: daemonItems.length,
    totalCount: items.length,
    items,
  };
}

/**
 * Project a deduplicated queue count onto a `Session` summary's `activity`
 * without mutating or reallocating when the count is already aligned.
 */
export function applyQueueCountToSession(session: Session, totalCount: number): Session {
  const effectiveQueued = totalCount > 0 ? totalCount : undefined;
  if (session.activity.queuedCount === effectiveQueued) return session;
  const { queuedCount: _omit, ...rest } = session.activity;
  return {
    ...session,
    activity: {
      ...rest,
      ...(effectiveQueued !== undefined && { queuedCount: effectiveQueued }),
    },
  };
}
