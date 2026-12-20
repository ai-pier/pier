import type { Detail, LiveConversation, LiveMessage, Message, TurnSummary } from './index.ts';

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

function anchorIndex(
  messages: readonly Message[],
  preview: LiveMessage,
  turns?: readonly TurnSummary[],
) {
  const submission = preview.anchor === 'submission';
  let input = submission ? preview.turnId : preview.inputId;
  const links = !submission && turns?.find((turn) => turn.id === preview.turnId)?.liveInputs;
  if (links) {
    for (const { itemId, inputId } of links) {
      if (itemId !== preview.sourceMessageId) continue;
      if (input !== undefined && input !== inputId) return -1;
      input = inputId;
    }
    if (!input) return -1;
  }
  if (input === undefined) {
    // Turn-scoped producers can identify a single exchange. A legacy turn
    // with several distinct prompts cannot identify which one was answered.
    let user: string | undefined;
    let end = -1;
    for (const [index, message] of messages.entries()) {
      if (message.turnId !== preview.turnId) continue;
      end = index;
      if (message.role !== 'user') continue;
      const id = message.sourceMessageId ?? message.id;
      if (user !== undefined && user !== id) return -1;
      user = id;
    }
    return end;
  }
  let index = messages.findIndex(
    (message) =>
      message.role === 'user' &&
      message.sourceMessageId === input &&
      (submission || message.turnId === preview.turnId),
  );
  if (index < 0) return index;
  if (
    submission &&
    messages.some(
      (message) =>
        message.role === 'user' &&
        message.sourceMessageId === input &&
        message.turnId !== messages[index].turnId,
    )
  )
    return -1;
  const turnId = messages[index].turnId;
  while (index + 1 < messages.length) {
    const next = messages[index + 1];
    if (next.turnId !== turnId || (next.role === 'user' && next.sourceMessageId !== input)) break;
    index++;
  }
  return index;
}

export function projectLiveTranscript(
  { messages, turns }: Pick<Detail, 'messages' | 'turns'>,
  previews: readonly LiveMessage[],
): Pick<Detail, 'messages' | 'pendingOutputs'> {
  const pendingOutputs: LiveMessage[] = [];
  const updates = new Map(
    previews.filter((preview) => preview.text).map((preview) => [preview.id, preview]),
  );
  if (!updates.size) return { messages };
  const replaced = (message: Message) => message.provisional && updates.has(message.id);
  // A second ordered observer can supply an input boundary previously missing
  // from a partial observation. Recompute placement from the current facts.
  let projected = messages.some(replaced)
    ? messages.filter((message) => !replaced(message))
    : messages;
  // Multiple partially observed outputs may share an input. Only their
  // ordered native item list, never arrival order, establishes precedence.
  const byTurn = new Map<string, Map<string, LiveMessage>>();
  for (const preview of updates.values()) {
    if (preview.anchor !== 'turn' || !preview.sourceMessageId) continue;
    let items = byTurn.get(preview.turnId);
    if (!items) {
      items = new Map<string, LiveMessage>();
      byTurn.set(preview.turnId, items);
    }
    items.set(preview.sourceMessageId, preview);
  }
  const ordered: LiveMessage[] = [];
  for (const { id, liveInputs } of turns ?? []) {
    const items = byTurn.get(id);
    if (!items || !liveInputs) continue;
    for (const { itemId } of liveInputs) {
      const preview = items.get(itemId);
      if (preview && updates.delete(preview.id)) ordered.push(preview);
    }
  }
  for (const preview of [...ordered, ...updates.values()]) {
    if (canonicalMessage(messages, preview)) continue;
    const index = anchorIndex(projected, preview, turns);
    if (index < 0) {
      pendingOutputs.push(preview);
      continue;
    }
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
  return { messages: projected, ...(pendingOutputs.length && { pendingOutputs }) };
}

export function projectLiveMessages(messages: Message[], previews: readonly LiveMessage[]) {
  return projectLiveTranscript({ messages }, previews).messages;
}

/** Keep history and its live query independent. A delayed older live response cannot replace history. */
export function applyLiveConversation(detail: Detail, live: LiveConversation | undefined): Detail {
  if (!live || live.sessionId !== detail.session.id) return detail;
  const version = detail.liveVersion;
  if (!version || version.epoch !== live.version.epoch || version.sequence >= live.version.sequence)
    return detail;
  // A live read can observe reconciliation before the corresponding history
  // arrives. Keep unlinked facts until that history replaces this snapshot.
  const { pendingOutputs, ...history } = detail;
  return {
    ...history,
    ...projectLiveTranscript(
      history,
      pendingOutputs ? [...pendingOutputs, ...live.messages] : live.messages,
    ),
    liveVersion: live.version,
  };
}
