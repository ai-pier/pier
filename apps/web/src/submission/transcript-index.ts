import type { Message } from '@ai-pier/core';
import type { IndexedTranscriptInputs } from './types.ts';

/** Extract native attachment keys from committed or provisional user attachment messages. */
export function attachmentKeysOf(
  messages: readonly Message[],
  options?: { allowUnmaterializedFallback?: boolean },
): string[] {
  const keys: string[] = [];
  for (const message of messages) {
    if (message.presentation?.kind !== 'attachment') continue;
    const key = message.presentation.assetId ?? message.presentation.imageKey;
    if (key) {
      keys.push(key);
    } else if (
      options?.allowUnmaterializedFallback &&
      (message.presentation.imageSource === 'input' ||
        message.presentation.mediaType?.startsWith('image/'))
    ) {
      keys.push(message.id);
    }
  }
  return keys;
}

/** Single `O(M)` pass indexing committed and provisional user inputs by operation/source identity. */
export function indexTranscriptInputs(messages: readonly Message[]): IndexedTranscriptInputs {
  const committedByOpOrSourceId = new Map<string, Message[]>();
  const provisionalByOpOrSourceId = new Map<string, Message[]>();
  const committedUserMessages: Message[] = [];

  const pushUnique = (map: Map<string, Message[]>, key: string, message: Message) => {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    if (!list.includes(message)) list.push(message);
  };

  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (message.provisional) {
      if (message.operationId) pushUnique(provisionalByOpOrSourceId, message.operationId, message);
      if (message.sourceMessageId) {
        pushUnique(provisionalByOpOrSourceId, message.sourceMessageId, message);
      }
      continue;
    }
    committedUserMessages.push(message);
    if (message.operationId) pushUnique(committedByOpOrSourceId, message.operationId, message);
    if (message.sourceMessageId) {
      pushUnique(committedByOpOrSourceId, message.sourceMessageId, message);
    }
  }

  return { committedByOpOrSourceId, provisionalByOpOrSourceId, committedUserMessages };
}
