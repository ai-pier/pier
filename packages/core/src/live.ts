import type { Detail, LiveConversation, LiveMessage, Message } from './index.ts';

/** Only the originating message can supersede a provisional item. */
export function canonicalMessage(messages: readonly Message[], preview: LiveMessage) {
  return (
    !!preview.sourceMessageId &&
    messages.some(
      (message) =>
        !message.provisional &&
        message.sourceMessageId === preview.sourceMessageId &&
        (preview.anchor === 'submission'
          ? message.role === 'assistant'
          : message.turnId === preview.turnId),
    )
  );
}

function anchorIndex(messages: readonly Message[], preview: LiveMessage) {
  if (preview.anchor === 'turn')
    return messages.findLastIndex((message) => message.turnId === preview.turnId);
  let index = messages.findIndex(
    (message) => message.role === 'user' && message.sourceMessageId === preview.turnId,
  );
  if (index < 0) return index;
  while (index + 1 < messages.length) {
    const next = messages[index + 1];
    if (next.role === 'user' && next.sourceMessageId !== preview.turnId) break;
    index++;
  }
  return index;
}

export function projectLiveMessages(messages: Message[], previews: readonly LiveMessage[]) {
  let projected = messages;
  for (const preview of previews) {
    if (!preview.text || canonicalMessage(messages, preview)) continue;
    const position = projected.findIndex(
      (message) => message.provisional && message.id === preview.id,
    );
    const index = position < 0 ? anchorIndex(projected, preview) : position;
    if (index < 0) continue;
    const { id, turnId, text, at, phase, provisionalFrom } = preview;
    if (projected === messages) projected = [...messages];
    const output: Message = {
      id,
      turnId,
      text,
      at,
      phase,
      provisionalFrom,
      role: 'assistant',
      provisional: true,
    };
    if (position < 0) projected.splice(index + 1, 0, output);
    else projected[index] = output;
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
  return messages === detail.messages ? detail : { ...detail, messages };
}
