import type { Detail, LiveConversation, LiveMessage, Message } from './index.ts';

/** Only the originating message can supersede a provisional item. */
export function canonicalMessage(messages: readonly Message[], preview: LiveMessage) {
  return (
    !!preview.sourceMessageId &&
    messages.some(
      (message) =>
        !message.provisional &&
        message.sourceMessageId === preview.sourceMessageId &&
        message.role === 'assistant' &&
        (preview.anchor === 'submission' || message.turnId === preview.turnId),
    )
  );
}

function anchorIndex(messages: readonly Message[], preview: LiveMessage) {
  const submission = preview.anchor === 'submission';
  const input = submission ? preview.turnId : preview.inputId;
  if (input === undefined)
    return messages.findLastIndex((message) => message.turnId === preview.turnId);
  let index = messages.findIndex(
    (message) =>
      message.role === 'user' &&
      message.sourceMessageId === input &&
      (submission || message.turnId === preview.turnId),
  );
  if (index < 0) return index;
  const turnId = messages[index].turnId;
  while (index + 1 < messages.length) {
    const next = messages[index + 1];
    if (next.turnId !== turnId || (next.role === 'user' && next.sourceMessageId !== input)) break;
    index++;
  }
  return index;
}

export function projectLiveMessages(messages: Message[], previews: readonly LiveMessage[]) {
  const updates = new Map(
    previews.filter((preview) => preview.text).map((preview) => [preview.id, preview]),
  );
  if (!updates.size) return messages;
  const replaced = (message: Message) => message.provisional && updates.has(message.id);
  // A second ordered observer can supply an input boundary previously missing
  // from a partial observation. Recompute placement from the current facts.
  let projected = messages.some(replaced)
    ? messages.filter((message) => !replaced(message))
    : messages;
  for (const preview of updates.values()) {
    if (canonicalMessage(messages, preview)) continue;
    const index = anchorIndex(projected, preview);
    if (index < 0) continue;
    const { id, text, at, phase, provisionalFrom } = preview;
    if (projected === messages) projected = [...messages];
    const output: Message = {
      id,
      turnId: projected[index].turnId,
      text,
      at,
      phase,
      provisionalFrom,
      ...(preview.streamInterrupted && { streamInterrupted: true }),
      role: 'assistant',
      provisional: true,
    };
    projected.splice(index + 1, 0, output);
  }
  return projected;
}

/** Keep history and its live query independent. A delayed older live response cannot replace history. */
export function applyLiveConversation(detail: Detail, live: LiveConversation | undefined): Detail {
  if (!live || live.sessionId !== detail.session.id) return detail;
  const version = detail.liveVersion;
  if (!version || version.epoch !== live.version.epoch || version.sequence >= live.version.sequence)
    return detail;
  const messages = projectLiveMessages(detail.messages, live.messages);
  return { ...detail, messages, liveVersion: live.version };
}
