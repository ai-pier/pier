import type { Message } from '@ai-pier/core';
import type { MessageExcerpt } from './message-excerpt.ts';

/**
 * Stable selection key for a selectable user turn or assistant reply.
 */
export function messageExcerptKey(excerpt: Pick<MessageExcerpt, 'role' | 'messageIds'>): string {
  return `${excerpt.role}:${excerpt.messageIds[0] ?? ''}`;
}

/**
 * Sort selected excerpts strictly according to their natural timeline position
 * in `messages`, independent of the order in which the user checked them.
 */
export function sortExcerptsByTimeline(
  excerpts: readonly MessageExcerpt[],
  messages: readonly Message[],
): MessageExcerpt[] {
  if (excerpts.length <= 1) return [...excerpts];
  const indexById = new Map<string, number>();
  for (let i = 0; i < messages.length; i += 1) {
    const id = messages[i]?.id;
    if (id && !indexById.has(id)) {
      indexById.set(id, i);
    }
  }
  return excerpts
    .map((excerpt, originalIndex) => {
      let bestIndex = Number.MAX_SAFE_INTEGER;
      for (const id of excerpt.messageIds) {
        const idx = indexById.get(id);
        if (idx !== undefined && idx < bestIndex) {
          bestIndex = idx;
        }
      }
      return { excerpt, bestIndex, originalIndex };
    })
    .sort((a, b) => a.bestIndex - b.bestIndex || a.originalIndex - b.originalIndex)
    .map((entry) => entry.excerpt);
}
