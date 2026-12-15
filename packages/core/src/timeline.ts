import type { Message, TranscriptPage, TurnSummary } from './index.ts';

/** A new latest window replaces the overlapping suffix. An exact source turn is the continuity proof. */
export function advanceTranscript(
  previous: TranscriptPage,
  latest: TranscriptPage,
): TranscriptPage {
  const first = latest.turns?.[0];
  if (!latest.history?.before || !previous.history || !first || !previous.turns) return latest;
  const boundary = previous.turns.findIndex(({ id }) => id === first.id);
  if (boundary <= 0 || previous.turns[boundary].previousRevision !== first.previousRevision)
    return latest;
  const prefix = previous.turns.slice(0, boundary);
  const ids = new Set(prefix.map(({ id }) => id));
  return {
    turns: [...prefix, ...latest.turns!],
    messages: [
      ...previous.messages.filter(
        ({ turnId, provisional }) => turnId && ids.has(turnId) && !provisional,
      ),
      ...latest.messages,
    ],
    history: previous.history,
  };
}

/** Only prepend a page requested at the current boundary. Late results from a replaced branch are ignored. */
export function prependTranscript(
  current: TranscriptPage,
  before: string,
  older: TranscriptPage,
): TranscriptPage {
  if (current.history?.before !== before) return current;
  const ids = new Set(current.turns?.map(({ id }) => id));
  if (older.turns?.some(({ id }) => ids.has(id)))
    throw new Error('The source returned overlapping history pages');
  return {
    messages: [...older.messages, ...current.messages],
    turns: [...(older.turns ?? []), ...(current.turns ?? [])],
    history: older.history,
  };
}

function isInput(m: Message) {
  return m.role === 'user' && (!m.presentation || m.presentation.kind === 'attachment');
}

/** A new user entry opens an exchange, including when it steers a running native turn.
 * Only adjacent blocks belonging to the same original message share the user's bubble. */
function startsExchange(messages: readonly Message[], index: number) {
  if (!index) return true;
  const previous = messages[index - 1],
    current = messages[index];
  if (previous.turnId !== current.turnId) return true;
  if (!isInput(current)) return false;
  if (!isInput(previous)) return true;
  if (current.sourceMessageId || previous.sourceMessageId)
    return current.sourceMessageId !== previous.sourceMessageId;
  // Pre-sourceMessageId data projected a user's text followed by that user's attachments.
  return current.presentation?.kind !== 'attachment';
}
export function exchangeStartAt(messages: readonly Message[], index: number) {
  let pos = Math.max(0, Math.min(index, messages.length - 1));
  while (pos > 0 && !startsExchange(messages, pos)) pos--;
  return pos;
}

function exchanges(messages: readonly Message[], start: number) {
  const groups: Message[][] = [];
  for (let i = start; i < messages.length; i++) {
    if (!groups.length || startsExchange(messages, i)) groups.push([]);
    groups[groups.length - 1].push(messages[i]);
  }
  return groups;
}

function assistantWords(m: Message) {
  return (
    m.role === 'assistant' &&
    (m.presentation?.kind === 'visualization' || (!m.presentation && !!m.text.trim()))
  );
}
export function visibleAnswer(items: readonly Message[]) {
  const words = items.filter(assistantWords);
  // An explicitly marked final answer takes precedence over progress narration even if a late event follows it.
  const newest = words.findLast((m) => m.phase === 'final_answer') ?? words.at(-1);
  // Cards remain independently visible even when an assistant posts a later answer.
  return items.filter(
    (m) =>
      m.presentation?.kind === 'card' ||
      (m.presentation?.kind === 'notice' && m.presentation.status === 'failed') ||
      (newest &&
        (m === newest ||
          (newest.sourceMessageId &&
            assistantWords(m) &&
            m.sourceMessageId === newest.sourceMessageId &&
            m.phase === newest.phase))),
  );
}

function time(iso?: string) {
  if (!iso) return;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : undefined;
}
/** Measures from the exchange's user input (or first work) to the latest
 * observed end of its items, including the answer and late tool completions. Whole-turn metadata
 * is valid only for unsplit legacy history without distinct item times. */
export function clock(items: readonly Message[], wholeTurn?: TurnSummary) {
  const first = items.find(isInput);
  const start = time(first?.at) ?? time(items.find((m) => m.at)?.at) ?? time(wholeTurn?.startedAt);
  let last: number | undefined;
  for (const m of items) {
    const at = time(m.at);
    const duration = m.presentation?.kind === 'tool' ? m.presentation.durationMs : undefined;
    const calculated =
      at !== undefined && duration !== undefined && duration >= 0 ? at + duration : at;
    const completed = time(m.completedAt);
    const end =
      completed !== undefined && calculated !== undefined
        ? Math.max(completed, calculated)
        : (completed ?? calculated);
    if (end !== undefined) last = Math.max(last ?? end, end);
  }
  if (start !== undefined && last !== undefined && last > start)
    return { start, duration: last - start };
  if (
    wholeTurn?.durationMs !== undefined &&
    Number.isFinite(wholeTurn.durationMs) &&
    wholeTurn.durationMs >= 0
  )
    return { start, duration: wholeTurn.durationMs };
  const end = time(wholeTurn?.completedAt);
  return {
    start,
    duration: start !== undefined && end !== undefined && end >= start ? end - start : undefined,
  };
}

export interface Exchange {
  id: string;
  nativeTurnId?: string;
  /** Last visible user input in the transcript keeps its timestamp on screen. */
  lastInput: boolean;
  prompt: Message[];
  steps: Message[];
  /** Grouped trace, retaining narration boundaries even when that message is shown in the answer slot. */
  workEntries: WorkEntry[];
  answer: Message[];
  images: Message[];
  live: boolean;
  turn?: TurnSummary;
  startedAtMs?: number;
  durationMs?: number;
  showWork: boolean;
}
/** Build the presentation of each visible exchange once, without changing the original message sequence. */
export function selectExchanges(
  messages: readonly Message[],
  opts: { start?: number; active?: boolean; turns?: readonly TurnSummary[] } = {},
): Exchange[] {
  let offset = exchangeStartAt(messages, opts.start ?? 0);
  const groups = exchanges(messages, offset);
  const byId = new Map(opts.turns?.map((t) => [t.id, t]));
  const latestUser = messages.findLast(isInput);
  return groups.map((items, i) => {
    const id = items[0].id,
      nativeTurnId = items[0].turnId;
    const nativeTurn = nativeTurnId ? byId.get(nativeTurnId) : undefined;
    const startsNativeTurn = messages[offset - 1]?.turnId !== nativeTurnId;
    offset += items.length;
    const endsNativeTurn = nativeTurnId !== undefined && messages[offset]?.turnId !== nativeTurnId;
    const wholeTurn = startsNativeTurn && endsNativeTurn ? nativeTurn : undefined;
    const turn = endsNativeTurn ? nativeTurn : undefined;
    const live =
      !!opts.active &&
      i === groups.length - 1 &&
      (!turn || turn.status === 'unknown' || turn.status === 'running');
    const firstStep = items.findIndex((m) => !isInput(m));
    const prompt = items.slice(0, firstStep < 0 ? items.length : firstStep);
    const rest = items.slice(prompt.length);
    const answer =
        turn?.status === 'incomplete'
          ? rest.filter(
              (message) =>
                message.presentation?.kind === 'card' || message.phase === 'final_answer',
            )
          : visibleAnswer(rest),
      outside = new Set(
        answer
          .filter((m) => m.presentation !== undefined || !live || m.phase === 'final_answer')
          .map((m) => m.id),
      );
    const uniqueImages = new Map<string, Message>();
    const history = rest.filter((m) => {
      const p = m.presentation;
      if (p?.kind === 'attachment' && m.role !== 'user' && p.imageKey) {
        if (!uniqueImages.has(p.imageKey)) uniqueImages.set(p.imageKey, m);
        return false;
      }
      return p?.kind !== 'reasoning' || (!p.redacted && !!m.text.trim());
    });
    const steps = history.filter((m) => !outside.has(m.id));
    const workEntries = groupWorkSteps(history, outside);
    const timing = clock(items, wholeTurn);
    const images = [...uniqueImages.values()];
    const showWork =
      live ||
      (rest.length > 0 &&
        (steps.length > 0 ||
          !!nativeTurnId ||
          (turn !== undefined && turn.status !== 'unknown') ||
          timing.duration !== undefined));
    return {
      id,
      nativeTurnId,
      lastInput: !!latestUser && prompt.some((m) => m.id === latestUser.id),
      prompt,
      steps,
      workEntries,
      images,
      answer,
      turn,
      live,
      showWork,
      startedAtMs: timing.start,
      durationMs: timing.duration,
    };
  });
}

export type WorkAction = {
  kind: 'command' | 'read' | 'edit' | 'tool';
  name: string;
  count: number;
};
export type WorkEntry =
  | { kind: 'step'; message: Message }
  | { kind: 'actions'; messages: Message[]; actions: WorkAction[] };
/** Narration delimits runs. Thoughts, notices and tools keep their
 * original positions inside the run; the header counts tool calls only. */
export function groupWorkSteps(
  steps: readonly Message[],
  outside: ReadonlySet<string> = new Set(),
): WorkEntry[] {
  const result: WorkEntry[] = [];
  const narration = (m: Message) => m.role === 'assistant' && !m.presentation && !!m.text.trim();
  const narrated = steps.some(
    (m, i) => narration(m) && (!outside.has(m.id) || i < steps.length - 1),
  );
  let run: Message[] = [];
  function flush() {
    const byKind = new Map<string, WorkAction>();
    const readPaths = new Set<string>(),
      editedPaths = new Set<string>();
    let toolCount = 0;
    for (const { presentation: p } of run) {
      if (p?.kind !== 'tool') continue;
      toolCount++;
      const kind = p.actionKind ?? (p.changes?.length ? 'edit' : 'tool');
      const key = kind === 'tool' ? 'tool:' + p.name : kind;
      let count = 1;
      if (kind === 'read' && p.readPath) {
        count = readPaths.has(p.readPath) ? 0 : 1;
        readPaths.add(p.readPath);
      } else if (kind === 'edit') {
        const before = editedPaths.size;
        for (const change of p.changes ?? []) editedPaths.add(change.path);
        count = editedPaths.size - before;
      }
      const entry = byKind.get(key);
      if (entry) entry.count += count;
      else byKind.set(key, { kind, name: kind === 'tool' ? p.name : '', count });
    }
    if (toolCount > 1 || (narrated && toolCount > 0)) {
      const actions = [...byKind.values()];
      const classified = actions.filter((a) => a.kind !== 'tool');
      // A provider's unclassified tool still has its own full row. Use its name in the heading
      // when none of the calls in this run has a user-facing action classification.
      result.push({
        kind: 'actions',
        messages: run,
        actions: classified.length ? classified : actions,
      });
    } else for (const message of run) result.push({ kind: 'step', message });
    run = [];
  }
  for (const m of steps) {
    if (narration(m) || m.role === 'user') {
      flush();
      if (!outside.has(m.id)) result.push({ kind: 'step', message: m });
    } else if (!outside.has(m.id)) run.push(m);
  }
  flush();
  return result;
}
