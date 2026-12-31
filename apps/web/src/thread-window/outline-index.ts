import type { Detail } from '@ai-pier/core';
import { exchangeStartAt } from '@ai-pier/core/timeline';

const messageIndexCache = new WeakMap<readonly Detail['messages'][number][], Map<string, number>>();

/** O(1) amortized lookup of a message index inside `messages` via WeakMap cache. */
export function findMessageIndexCached(
  messages: Detail['messages'],
  messageId: string | undefined,
): number {
  if (!messageId) return -1;
  let indexMap = messageIndexCache.get(messages);
  if (!indexMap) {
    indexMap = new Map<string, number>();
    for (let i = 0; i < messages.length; i += 1) {
      indexMap.set(messages[i]!.id, i);
    }
    messageIndexCache.set(messages, indexMap);
  }
  return indexMap.get(messageId) ?? -1;
}

/** Resolve the exchange index within `messages.slice(start)` containing `messageId`. */
export function findExchangeOrderIndex(
  messages: Detail['messages'],
  start: number,
  messageId: string,
): number {
  const targetIndex = findMessageIndexCached(messages, messageId);
  if (targetIndex < start || targetIndex < 0) return -1;
  const targetExchangeStart = exchangeStartAt(messages, targetIndex);
  let exchangeIdx = 0;
  let cursor = start;
  while (cursor < targetExchangeStart) {
    const nextStart = exchangeStartAt(messages, cursor);
    if (nextStart === cursor) {
      // Advance to the start of the next exchange.
      cursor += 1;
      while (cursor < targetExchangeStart && exchangeStartAt(messages, cursor) === nextStart) {
        cursor += 1;
      }
      exchangeIdx += 1;
    } else {
      cursor += 1;
    }
  }
  return exchangeIdx;
}
