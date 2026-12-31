import type { LiveConversation, LiveMessage, LivePatchEvent } from '@ai-pier/core';

export type LivePatchApplyResult =
  | { status: 'applied'; conversation: LiveConversation }
  | { status: 'duplicate' }
  | { status: 'gap' };

/**
 * Apply a validated `live.patch` frame onto a cached `LiveConversation` in place,
 * preserving object references for untouched messages and detecting version gaps or
 * out-of-order frames without mutating cache state.
 */
export function applyLivePatchToConversation(
  current: LiveConversation | undefined,
  patch: LivePatchEvent,
): LivePatchApplyResult {
  if (!current || current.sessionId !== patch.sessionId) {
    return { status: 'gap' };
  }
  const currentSeq = current.version.sequence;
  if (patch.version <= currentSeq) {
    return { status: 'duplicate' };
  }
  if (patch.baseVersion !== currentSeq) {
    return { status: 'gap' };
  }

  const messages = current.messages;
  const existingIdx = messages.findIndex(
    (msg) =>
      msg.id === patch.itemId ||
      (patch.turnId && msg.turnId === patch.turnId && msg.id === patch.itemId),
  );

  let nextMessages: LiveMessage[];
  if (existingIdx >= 0) {
    const existing = messages[existingIdx]!;
    let nextText = existing.text;
    if (patch.op === 'append') {
      const expectedOffset = patch.offset ?? existing.text.length;
      if (expectedOffset !== existing.text.length) {
        return { status: 'gap' };
      }
      nextText = existing.text + (patch.delta ?? '');
    } else if (patch.op === 'replace') {
      nextText = patch.text ?? '';
    } else if (patch.op === 'complete' && patch.text !== undefined) {
      nextText = patch.text;
    }
    const updated: LiveMessage = {
      ...existing,
      text: nextText,
      ...(patch.observedAt ? { at: patch.observedAt } : {}),
    };
    nextMessages = messages.slice();
    nextMessages[existingIdx] = updated;
  } else {
    if (!patch.turnId || (patch.op === 'append' && (patch.offset ?? 0) > 0)) {
      return { status: 'gap' };
    }
    const initialText =
      patch.op === 'append'
        ? (patch.delta ?? '')
        : patch.op === 'replace'
          ? (patch.text ?? '')
          : (patch.text ?? '');
    const created: LiveMessage = {
      id: patch.itemId,
      turnId: patch.turnId,
      anchor: 'turn',
      text: initialText,
      at: patch.observedAt ?? new Date().toISOString(),
    };
    nextMessages = [...messages, created];
  }

  return {
    status: 'applied',
    conversation: {
      ...current,
      version: {
        ...current.version,
        sequence: patch.version,
      },
      messages: nextMessages,
    },
  };
}
