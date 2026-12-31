import type { Message, Presentation, TurnSummary } from '@ai-pier/core';
import type { Exchange } from '@ai-pier/core/timeline';

function noticeLinksEqual(
  a: Extract<Presentation, { kind: 'notice' }>['links'],
  b: Extract<Presentation, { kind: 'notice' }>['links'],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.url !== b[i]?.url || a[i]?.label !== b[i]?.label) return false;
  }
  return true;
}

function presentationsEqual(a: Presentation | undefined, b: Presentation | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'tool': {
      const bt = b as Extract<Presentation, { kind: 'tool' }>;
      return (
        a.name === bt.name &&
        a.status === bt.status &&
        a.callId === bt.callId &&
        a.durationMs === bt.durationMs &&
        a.exitCode === bt.exitCode &&
        a.readPath === bt.readPath &&
        a.actionKind === bt.actionKind &&
        a.command?.text === bt.command?.text &&
        a.bodyRef?.revision === bt.bodyRef?.revision &&
        a.bodyRef?.itemId === bt.bodyRef?.itemId &&
        a.bodyRef?.turnId === bt.bodyRef?.turnId &&
        a.input === bt.input &&
        a.output === bt.output &&
        a.changes === bt.changes
      );
    }
    case 'reasoning': {
      const br = b as Extract<Presentation, { kind: 'reasoning' }>;
      return a.redacted === br.redacted;
    }
    case 'notice': {
      const bn = b as Extract<Presentation, { kind: 'notice' }>;
      return (
        a.title === bn.title &&
        a.status === bn.status &&
        a.detail === bn.detail &&
        noticeLinksEqual(a.links, bn.links)
      );
    }
    case 'visualization': {
      const bv = b as Extract<Presentation, { kind: 'visualization' }>;
      return a.htmlKey === bv.htmlKey && a.mode === bv.mode && a.title === bv.title;
    }
    case 'attachment': {
      const ba = b as Extract<Presentation, { kind: 'attachment' }>;
      return a.imageKey === ba.imageKey && a.name === ba.name && a.mediaType === ba.mediaType;
    }
    default:
      return false;
  }
}

function messagesEqual(a: Message, b: Message): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.text === b.text &&
    a.at === b.at &&
    a.completedAt === b.completedAt &&
    a.phase === b.phase &&
    a.turnId === b.turnId &&
    a.sourceMessageId === b.sourceMessageId &&
    a.provisional === b.provisional &&
    a.provisionalFrom === b.provisionalFrom &&
    a.streamInterrupted === b.streamInterrupted &&
    presentationsEqual(a.presentation, b.presentation)
  );
}

function messageListsEqual(a: readonly Message[], b: readonly Message[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!messagesEqual(a[i]!, b[i]!)) return false;
  }
  return true;
}

function turnsEqual(a: TurnSummary | undefined, b: TurnSummary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.completedAt === b.completedAt &&
    a.durationMs === b.durationMs
  );
}

function exchangesEqual(prev: Exchange, next: Exchange): boolean {
  if (prev === next) return true;
  if (
    prev.id !== next.id ||
    prev.nativeTurnId !== next.nativeTurnId ||
    prev.live !== next.live ||
    prev.lastInput !== next.lastInput ||
    prev.showWork !== next.showWork ||
    prev.activeStepId !== next.activeStepId ||
    prev.startedAtMs !== next.startedAtMs ||
    prev.durationMs !== next.durationMs ||
    prev.content.length !== next.content.length ||
    !turnsEqual(prev.turn, next.turn)
  ) {
    return false;
  }
  if (
    !messageListsEqual(prev.prompt, next.prompt) ||
    !messageListsEqual(prev.answer, next.answer) ||
    !messageListsEqual(prev.steps, next.steps) ||
    !messageListsEqual(prev.images, next.images)
  ) {
    return false;
  }
  for (let i = 0; i < prev.content.length; i += 1) {
    const a = prev.content[i]!;
    const b = next.content[i]!;
    if (a.kind !== b.kind) return false;
    if (a.kind === 'work' && b.kind === 'work') {
      if (a.id !== b.id || !messageListsEqual(a.steps, b.steps)) return false;
    } else if (a.kind === 'answer' && b.kind === 'answer') {
      if (!messagesEqual(a.message, b.message)) return false;
    }
  }
  return true;
}

/**
 * Structurally share unchanged `Exchange` instances across renders so appending
 * or streaming into the active tail exchange never invalidates `React.memo` on
 * completed historical exchanges.
 */
export function stabilizeExchanges(cache: Map<string, Exchange>, nextList: Exchange[]): Exchange[] {
  const result = new Array<Exchange>(nextList.length);
  const activeIds = new Set<string>();
  for (let i = 0; i < nextList.length; i += 1) {
    const candidate = nextList[i]!;
    activeIds.add(candidate.id);
    const prev = cache.get(candidate.id);
    if (prev && exchangesEqual(prev, candidate)) {
      result[i] = prev;
    } else {
      cache.set(candidate.id, candidate);
      result[i] = candidate;
    }
  }
  if (cache.size > activeIds.size) {
    for (const id of cache.keys()) {
      if (!activeIds.has(id)) cache.delete(id);
    }
  }
  return result;
}
