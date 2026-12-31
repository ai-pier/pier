import type { Detail, LiveConversation, LiveMessage, Message, TurnSummary } from './index.ts';
import { deduplicateProjectedUserInputs } from './input-binding/projection.ts';
import { reconcileProjectedDetailMetadata } from './input-binding/provisional-detail.ts';

function nativeAssistantId(message: Message) {
  return !message.provisional && message.role === 'assistant' ? message.sourceMessageId : undefined;
}

/** Match the original assistant message by its source identity. */
export function canonicalMessage(messages: readonly Message[], preview: LiveMessage) {
  return (
    !!preview.sourceMessageId &&
    messages.some(
      (message) =>
        nativeAssistantId(message) === preview.sourceMessageId &&
        (preview.anchor === 'submission' || message.turnId === preview.turnId),
    )
  );
}

function isTerminalTurnStatus(status: TurnSummary['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

function isWorkingActivity(state: Detail['session']['activity']['state'] | undefined): boolean {
  return state === 'running' || state === 'waiting-input' || state === 'waiting-approval';
}

export type LiveHistoryInput = Pick<Detail, 'messages' | 'turns'> & {
  session?: { readonly activity?: Pick<Detail['session']['activity'], 'state'> };
};

export type LivePreviewKey = Pick<LiveMessage, 'anchor' | 'sourceMessageId' | 'turnId' | 'at'> &
  Partial<Pick<LiveMessage, 'text' | 'streamInterrupted'>>;

/** The same native snapshot decides what can be shown and what can be retired from storage. */
export function liveHistory({ messages, turns, session }: LiveHistoryInput) {
  const turnById = new Map(turns?.map((turn) => [turn.id, turn]));
  const assistantTurns = new Map<string, Set<string | undefined>>();
  const submissionTurnIds = new Map<string, Set<string | undefined>>();
  const turnsWithAssistant = new Set<string>();
  const turnStarts = new Map<string, number>();
  const firstNativeTimes = new Map<string, number>();
  let hasRunningTurn = false;
  for (const { id, startedAt, status } of turnById.values()) {
    if (status === 'running') hasRunningTurn = true;
    const time = Date.parse(startedAt ?? '');
    if (Number.isFinite(time)) turnStarts.set(id, time);
  }
  let latestMessageAt = -Infinity;
  let latestAssistantTurnId: string | undefined;
  let lastUserIndex = -1;
  for (const [index, message] of messages.entries()) {
    if (message.provisional) continue;
    const at = Date.parse(message.at ?? '');
    if (at > latestMessageAt) latestMessageAt = at;
    if (message.turnId && at < (firstNativeTimes.get(message.turnId) ?? Infinity))
      firstNativeTimes.set(message.turnId, at);
    if (message.role === 'user') {
      lastUserIndex = index;
      const userKey = message.sourceMessageId ?? message.operationId;
      if (userKey) {
        let ids = submissionTurnIds.get(userKey);
        if (!ids) submissionTurnIds.set(userKey, (ids = new Set()));
        ids.add(message.turnId);
      }
      if (message.operationId && message.operationId !== userKey) {
        let ids = submissionTurnIds.get(message.operationId);
        if (!ids) submissionTurnIds.set(message.operationId, (ids = new Set()));
        ids.add(message.turnId);
      }
      continue;
    }
    if (message.role === 'assistant') {
      if (message.turnId) {
        turnsWithAssistant.add(message.turnId);
        latestAssistantTurnId = message.turnId;
      }
      const sourceId = nativeAssistantId(message);
      if (sourceId) {
        let ids = assistantTurns.get(sourceId);
        if (!ids) assistantTurns.set(sourceId, (ids = new Set()));
        ids.add(message.turnId);
      }
    }
  }
  const isIdle = session?.activity?.state === 'idle' && !hasRunningTurn;
  const latestAssistantTexts = new Set<string>();
  if (isIdle) {
    for (const [index, message] of messages.entries()) {
      if (message.provisional || message.role !== 'assistant') continue;
      if (latestAssistantTurnId !== undefined) {
        if (message.turnId !== latestAssistantTurnId) continue;
      } else if (index <= lastUserIndex) {
        continue;
      }
      const normalized = message.text.trim();
      if (normalized) latestAssistantTexts.add(normalized);
    }
  }
  let latestTurn: string | undefined;
  let latestAt = -Infinity;
  let previousAt = -Infinity;
  for (const [turnId, at] of turnStarts) firstNativeTimes.set(turnId, at);
  // Compare turn starts when available. A delayed item in an earlier turn
  // can have a later timestamp than the first fragment of a new turn.
  for (const [turnId, at] of firstNativeTimes) {
    if (at > latestAt) {
      previousAt = latestAt;
      latestAt = at;
      latestTurn = turnId;
    } else if (at > previousAt) {
      previousAt = at;
    }
  }
  return {
    turnById,
    latestMessageAt,
    supersedes({ anchor, sourceMessageId, turnId, at, text, streamInterrupted }: LivePreviewKey) {
      const canonical = sourceMessageId ? assistantTurns.get(sourceMessageId) : undefined;
      if (anchor === 'submission') {
        if (canonical) return true;
        if (streamInterrupted) return false;
        const matchedTurns = submissionTurnIds.get(turnId);
        if (matchedTurns) {
          if (matchedTurns.size === 1) {
            const [nativeTurnId] = matchedTurns;
            if (
              nativeTurnId !== undefined &&
              isTerminalTurnStatus(turnById.get(nativeTurnId)?.status) &&
              turnsWithAssistant.has(nativeTurnId)
            ) {
              return true;
            }
          }
        } else {
          const previewAt = Date.parse(at);
          if (Number.isFinite(previewAt) && latestMessageAt > previewAt) return true;
        }
        if (isIdle && text) {
          const normalized = text.trim();
          if (normalized && latestAssistantTexts.has(normalized)) return true;
        }
        return false;
      }
      if (canonical?.has(turnId)) return true;
      const status = turnById.get(turnId)?.status;
      if (isTerminalTurnStatus(status)) return true;
      // A steer or another item in this turn can reach history before the
      // input boundary of the preview. Only another turn can advance past it.
      if (status === 'running') return false;
      return (latestTurn === turnId ? previousAt : latestAt) > Date.parse(at);
    },
  };
}

function previewPosition(messages: readonly Message[], preview: LiveMessage, turn?: TurnSummary) {
  const submission = preview.anchor === 'submission';
  let input = submission ? preview.turnId : preview.inputId;
  const links = !submission && turn?.liveInputs;
  if (links) {
    for (const { itemId, inputId } of links) {
      if (itemId !== preview.sourceMessageId) continue;
      if (input !== undefined && input !== inputId) return;
      input = inputId;
    }
    if (!input) return;
  }
  let start = -1;
  let end = -1;
  let turnId: Message['turnId'] = preview.turnId;
  if (input === undefined) {
    // Turn-scoped producers can identify a single exchange. A legacy turn
    // with several distinct prompts cannot identify which one was answered.
    let user: string | undefined;
    for (const [index, message] of messages.entries()) {
      if (message.turnId !== preview.turnId) continue;
      if (start < 0) start = index;
      end = index + 1;
      if (message.role !== 'user') continue;
      const id = message.sourceMessageId ?? message.id;
      if (user !== undefined && user !== id) return;
      user = id;
      start = index + 1;
    }
  } else {
    const sameInput = (message: Message) =>
      message.role === 'user' &&
      (message.sourceMessageId === input || message.operationId === input);
    const index = messages.findIndex(
      (message) => sameInput(message) && (submission || message.turnId === preview.turnId),
    );
    if (index < 0) return;
    turnId = messages[index].turnId;
    if (submission && messages.some((message) => sameInput(message) && message.turnId !== turnId))
      return;
    start = index + 1;
    while (
      start < messages.length &&
      messages[start].turnId === turnId &&
      sameInput(messages[start])
    )
      start++;
    for (end = start; end < messages.length; end++) {
      const next = messages[end];
      if (next.turnId !== turnId || (next.role === 'user' && !sameInput(next))) break;
    }
  }
  if (start < 0) return;
  // A native item list proves placement across previews. For submission and
  // legacy streams, the first later row bounds placement within the input.
  if (!links) {
    const at = Date.parse(preview.at);
    for (let index = start; index < end; index++) {
      const message = messages[index];
      if (message.turnId === turnId && Date.parse(message.at ?? '') > at) return { index, turnId };
    }
  }
  return { index: end, turnId };
}

export function projectLiveTranscript(
  { messages, turns, session }: LiveHistoryInput,
  previews: readonly LiveMessage[],
): Pick<Detail, 'messages' | 'pendingOutputs'> {
  const dedupedMessages = deduplicateProjectedUserInputs(messages);
  const pendingOutputs: LiveMessage[] = [];
  const updates = new Map(
    previews.filter((preview) => preview.text).map((preview) => [preview.id, preview]),
  );
  if (!updates.size) return { messages: dedupedMessages };
  const replaced = (message: Message) => message.provisional && updates.has(message.id);
  // A second ordered observer can supply an input boundary previously missing
  // from a partial observation. Recompute placement from the current facts.
  let projected = dedupedMessages.some(replaced)
    ? dedupedMessages.filter((message) => !replaced(message))
    : dedupedMessages;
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
  const history = liveHistory({ messages: dedupedMessages, turns, session });
  for (const preview of [...ordered, ...updates.values()]) {
    if (history.supersedes(preview)) continue;
    const position = previewPosition(projected, preview, history.turnById.get(preview.turnId));
    if (!position) {
      // An older submission with no input on this branch has no place in it.
      if (preview.anchor === 'submission' && history.latestMessageAt > Date.parse(preview.at))
        continue;
      pendingOutputs.push(preview);
      continue;
    }
    const { id, text, at, phase, provisionalFrom } = preview;
    if (projected === dedupedMessages) projected = [...dedupedMessages];
    const output: Message = {
      id,
      turnId: position.turnId,
      text,
      at,
      phase,
      provisionalFrom,
      ...(preview.streamInterrupted && { streamInterrupted: true }),
      role: 'assistant',
      provisional: true,
    };
    projected.splice(position.index, 0, output);
  }
  return { messages: projected, ...(pendingOutputs.length && { pendingOutputs }) };
}

export function projectLiveMessages(messages: Message[], previews: readonly LiveMessage[]) {
  return projectLiveTranscript({ messages }, previews).messages;
}

/** Keep history and its live query independent. A delayed older live response cannot replace history. */
export function applyLiveConversation(detail: Detail, live: LiveConversation | undefined): Detail {
  const dedupedMessages = deduplicateProjectedUserInputs(detail.messages);
  const baseDetail =
    dedupedMessages === detail.messages
      ? detail
      : reconcileProjectedDetailMetadata(detail, detail.messages, dedupedMessages);
  if (!live || live.sessionId !== baseDetail.session.id) return baseDetail;
  const version = baseDetail.liveVersion;
  if (!version || version.epoch !== live.version.epoch || version.sequence >= live.version.sequence)
    return baseDetail;
  // While a session is actively working, a live read can observe reconciliation
  // before the corresponding history arrives; keep unlinked facts until that
  // history replaces this snapshot. Once the session is no longer working,
  // trust the newer live revision so retired rows do not stick in pendingOutputs.
  const { pendingOutputs, ...history } = baseDetail;
  const keepPending = pendingOutputs && isWorkingActivity(baseDetail.session.activity.state);
  return {
    ...history,
    ...projectLiveTranscript(
      history,
      keepPending ? [...pendingOutputs, ...live.messages] : live.messages,
    ),
    liveVersion: live.version,
  };
}
