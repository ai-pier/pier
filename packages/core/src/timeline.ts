import type { Message, TranscriptPage, TurnSummary } from './index.ts';
import { exchangeContent, type ExchangeContent } from './exchange-content.ts';
import { groupWorkSteps, type WorkEntry } from './work-steps.ts';
export { groupWorkSteps, type WorkAction, type WorkEntry } from './work-steps.ts';
import {
  isStepsPlan,
  normalizePlanStepStatus,
  supersededPlanIds,
  type ActivePlan,
} from './plan-steps.ts';
export * from './plan-steps.ts';

function provisionalOnlyTurnIds(messages: readonly Message[]): Set<string> {
  const provisional = new Set<string>();
  const committed = new Set<string>();
  for (const msg of messages) {
    if (!msg.turnId) continue;
    if (msg.provisional) provisional.add(msg.turnId);
    else committed.add(msg.turnId);
  }
  for (const id of committed) provisional.delete(id);
  return provisional;
}

/** A new latest window replaces the overlapping suffix. An exact source turn is the continuity proof. */
export function advanceTranscript(
  previous: TranscriptPage,
  latest: TranscriptPage,
): TranscriptPage {
  if (!latest.history?.before || !previous.history || !latest.turns?.length || !previous.turns)
    return latest;
  const latestProvisional = provisionalOnlyTurnIds(latest.messages);
  const first = latest.turns.find(({ id }) => !latestProvisional.has(id));
  if (!first) return latest;
  const boundary = previous.turns.findIndex(({ id }) => id === first.id);
  if (boundary <= 0 || previous.turns[boundary].previousRevision !== first.previousRevision)
    return latest;
  const prevProvisional = provisionalOnlyTurnIds(previous.messages);
  const prefix = previous.turns.slice(0, boundary).filter(({ id }) => !prevProvisional.has(id));
  const ids = new Set(prefix.map(({ id }) => id));
  return {
    ...(latest.latestPlan && { latestPlan: latest.latestPlan }),
    turns: [...prefix, ...latest.turns],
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
    ...(current.latestPlan && { latestPlan: current.latestPlan }),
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
function startsTurnOrInput(messages: readonly Message[], index: number) {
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

function assistantWords(m: Message) {
  return (
    m.role === 'assistant' &&
    (m.presentation?.kind === 'visualization' || (!m.presentation && !!m.text.trim()))
  );
}

function isFinalAnswer(m: Message) {
  return m.phase === 'final_answer' && assistantWords(m);
}

function isVisibleReasoning(m: Message) {
  return m.presentation?.kind === 'reasoning' && !m.presentation.redacted && !!m.text.trim();
}

function isDistinctFinalVisualization(m: Message, finalSourceIds: ReadonlySet<string>) {
  return (
    m.presentation?.kind === 'visualization' &&
    m.phase === 'final_answer' &&
    !!m.sourceMessageId &&
    finalSourceIds.size > 0 &&
    !finalSourceIds.has(m.sourceMessageId)
  );
}

function belongsToCurrentAnswer(m: Message, finalSourceIds: ReadonlySet<string>) {
  if (m.sourceMessageId && finalSourceIds.has(m.sourceMessageId)) return true;
  const kind = m.presentation?.kind;
  if (kind === 'visualization') return !isDistinctFinalVisualization(m, finalSourceIds);
  return kind === 'card' || (kind === 'attachment' && m.role === 'assistant');
}

function opensNewRound(m: Message, finalSourceIds: ReadonlySet<string>) {
  const kind = m.presentation?.kind;
  if (
    kind === 'tool' ||
    kind === 'plan' ||
    kind === 'notice' ||
    kind === 'questions' ||
    isVisibleReasoning(m)
  )
    return true;
  if (isDistinctFinalVisualization(m, finalSourceIds)) return true;
  if (m.role !== 'assistant' || kind !== undefined || !m.text.trim()) return false;
  if (m.sourceMessageId && finalSourceIds.has(m.sourceMessageId)) return false;
  // A distinct final_answer, untagged assistant reply, or live provisional text opens a new round.
  // Non-provisional commentary is deferred until a work step or new reply confirms a new round.
  return m.phase !== 'commentary' || !!m.provisional;
}

function isDeferrableOpener(m: Message) {
  const kind = m.presentation?.kind;
  if (kind === 'reasoning' || (kind === 'attachment' && m.role === 'tool')) return true;
  return m.role === 'assistant' && !kind && m.phase === 'commentary' && !!m.text.trim();
}

function segmentStartAt(messages: readonly Message[], pos: number) {
  let start = pos;
  while (start > 0 && !startsTurnOrInput(messages, start)) start--;
  return start;
}

function segmentEndAt(messages: readonly Message[], pos: number) {
  let end = pos + 1;
  while (end < messages.length && !startsTurnOrInput(messages, end)) end++;
  return end;
}

/** Within a single native turn / user-input segment, split into sub-exchanges whenever a new work
 * or reply cycle begins after a completed `final_answer` (e.g., background task / subagent wakeups).
 * Runs in O(end - start) so `exchangeStartAt` and `exchanges` always produce identical boundaries. */
function splitSegment(messages: readonly Message[], start: number, end: number): number[] {
  const boundaries = [start];
  let seenFinal = false;
  const finalSourceIds = new Set<string>();
  let pendingStart: number | undefined;

  for (let i = start; i < end; i++) {
    const m = messages[i];
    if (!seenFinal) {
      if (isFinalAnswer(m)) {
        seenFinal = true;
        if (m.sourceMessageId) finalSourceIds.add(m.sourceMessageId);
      }
      continue;
    }

    if (belongsToCurrentAnswer(m, finalSourceIds)) {
      pendingStart = undefined;
      if (isFinalAnswer(m) && m.sourceMessageId) finalSourceIds.add(m.sourceMessageId);
      continue;
    }

    if (opensNewRound(m, finalSourceIds)) {
      boundaries.push(pendingStart ?? i);
      seenFinal = false;
      finalSourceIds.clear();
      pendingStart = undefined;
      if (isFinalAnswer(m)) {
        seenFinal = true;
        if (m.sourceMessageId) finalSourceIds.add(m.sourceMessageId);
      }
      continue;
    }

    if (isDeferrableOpener(m)) {
      pendingStart ??= i;
    }
  }

  return boundaries;
}

export function exchangeStartAt(messages: readonly Message[], index: number) {
  if (!messages.length) return 0;
  const pos = Math.max(0, Math.min(index, messages.length - 1));
  const segStart = segmentStartAt(messages, pos);
  const segEnd = segmentEndAt(messages, pos);
  const boundaries = splitSegment(messages, segStart, segEnd);
  let start = boundaries[0];
  for (let i = 1; i < boundaries.length; i++) {
    if (boundaries[i] > pos) break;
    start = boundaries[i];
  }
  return start;
}

function exchanges(messages: readonly Message[], start: number) {
  const groups: Message[][] = [];
  if (start >= messages.length) return groups;
  let cursor = start;
  while (cursor < messages.length) {
    const segStart = segmentStartAt(messages, cursor);
    const segEnd = segmentEndAt(messages, cursor);
    const boundaries = splitSegment(messages, segStart, segEnd);
    for (let i = 0; i < boundaries.length; i++) {
      const from = boundaries[i];
      const to = boundaries[i + 1] ?? segEnd;
      if (to <= cursor) continue;
      groups.push(messages.slice(Math.max(from, cursor), to));
    }
    cursor = segEnd;
  }
  return groups;
}
export function visibleAnswer(items: readonly Message[]) {
  // Phase describes native turn completion, not whether text is disposable narration.
  // Every public assistant reply stays visible; only structured work belongs in a disclosure.
  return items.filter(
    (m) =>
      assistantWords(m) ||
      m.presentation?.kind === 'card' ||
      m.presentation?.kind === 'questions' ||
      (m.presentation?.kind === 'notice' && m.presentation.status === 'failed'),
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
  /** Grouped trace, retaining narration and document plan boundaries even when a message is shown in the answer slot. Structured steps checklists are omitted here (rendered in PlanDock). */
  workEntries: WorkEntry[];
  /** Structured steps-plan message IDs superseded by a newer steps snapshot in this exchange. */
  supersededPlanIds: ReadonlySet<string>;
  /** Latest structured steps-plan snapshot in this exchange, excluding pure document plans. */
  latestStepsPlan?: ActivePlan;
  /** ID of the newest visible work step when it is still the latest trace item (not followed by hidden steps snapshots). */
  activeStepId?: string;
  answer: Message[];
  /** Ordered public replies and the structured work between them; no duplicated assistant text. */
  content: ExchangeContent[];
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
    const answer = visibleAnswer(rest),
      outside = new Set(answer.map((m) => m.id));
    const uniqueImages = new Map<string, Message>();
    const trace = rest.filter((m) => {
      const p = m.presentation;
      if (p?.kind === 'attachment' && m.role !== 'user' && p.imageKey) {
        if (!uniqueImages.has(p.imageKey)) uniqueImages.set(p.imageKey, m);
        return false;
      }
      return p?.kind !== 'reasoning' || (!p.redacted && !!m.text.trim());
    });
    const latestTraceStepId = trace.findLast((m) => !outside.has(m.id))?.id;
    const history = trace.filter((m) => !isStepsPlan(m));
    const steps = history.filter((m) => !outside.has(m.id));
    const workEntries = groupWorkSteps(history, outside);
    const planMessages = rest.filter(isStepsPlan).filter((m) => !outside.has(m.id));
    const supersededPlans = supersededPlanIds(planMessages);
    const activeStepId =
      live && latestTraceStepId !== undefined && steps.at(-1)?.id === latestTraceStepId
        ? latestTraceStepId
        : undefined;
    const latestStepsPlan = selectLatestPlan(planMessages, id);
    const timing = clock(items, wholeTurn);
    const images = [...uniqueImages.values()];
    const hasTurnStatusBadge =
      turn !== undefined &&
      (turn.status === 'failed' || turn.status === 'interrupted' || turn.status === 'incomplete');
    const showWork =
      live ||
      (rest.length > 0 &&
        (steps.length > 0 || timing.duration !== undefined || hasTurnStatusBadge));
    return {
      id,
      nativeTurnId,
      lastInput: !!latestUser && prompt.some((m) => m.id === latestUser.id),
      prompt,
      steps,
      workEntries,
      supersededPlanIds: supersededPlans,
      ...(latestStepsPlan && { latestStepsPlan }),
      ...(activeStepId !== undefined && { activeStepId }),
      images,
      answer,
      content: exchangeContent(history, answer, id, showWork),
      turn,
      live,
      showWork,
      startedAtMs: timing.start,
      durationMs: timing.duration,
    };
  });
}

/** Project the last snapshot, including terminal plans which supersede earlier open steps. */
export function selectLatestPlan(
  messages: readonly Message[],
  exchangeId?: string,
): ActivePlan | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!isStepsPlan(message)) continue;
    return {
      messageId: message.id,
      exchangeId: exchangeId ?? messages[exchangeStartAt(messages, i)].id,
      ...(message.turnId !== undefined && { turnId: message.turnId }),
      text: message.text,
      steps: message.presentation.steps,
    };
  }
}

/** Open work spans exchanges. A settled list only belongs to its own live exchange. */
export function selectActivePlan(
  messages: readonly Message[],
  opts: { active?: boolean; turns?: readonly TurnSummary[]; latestPlan?: ActivePlan } = {},
): ActivePlan | undefined {
  const plan = opts.latestPlan ?? selectLatestPlan(messages);
  if (!plan?.steps.length) return;
  if (
    plan.steps.some(({ status }) => {
      const state = normalizePlanStepStatus(status);
      return state === 'pending' || state === 'in_progress';
    })
  )
    return plan;
  if (!opts.active || !messages.length) return;
  const current = messages[exchangeStartAt(messages, messages.length - 1)];
  if (current.id !== plan.exchangeId) return;
  const running = opts.turns?.findLast((turn) => turn.status === 'running');
  if (running && plan.turnId !== undefined && running.id !== plan.turnId) return;
  const turn = opts.turns?.find(({ id }) => id === plan.turnId);
  if (!turn || turn.status === 'unknown' || turn.status === 'running') return plan;
}
