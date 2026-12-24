import { createHash, randomUUID } from 'node:crypto';
import type {
  Agent,
  Detail,
  EventKind,
  HistoryObservation,
  LiveMessage,
  Message,
  NativeLiveText,
  PierEvent,
  Session,
  SessionTurnFailure,
} from '@ai-pier/core';
import { liveHistory } from '@ai-pier/core/live';
import type { ObservationWork, PluginEventPublishInput, StoredEventRow } from './event-types.ts';

export type StoredObservedSession = {
  id: string;
  cwd: string;
  agent: Agent;
  summary: string;
  state: string;
  waitSignature?: string;
  seen: boolean;
  pending: boolean;
  fresh: boolean;
};

export type EventEmission = Omit<
  PierEvent,
  'cursor' | 'observedAt' | 'sessionId' | 'agent' | 'source'
>;

export type StoredLiveItem = {
  inputId?: string;
  turn: string;
  item: string;
  observer: string;
  fromStart: boolean;
  text: string;
  at: string;
  phase: Message['phase'] | null;
};

export type StoredLiveSubmission = {
  interrupted: boolean | number;
  request: string;
  message: string;
  source: string | null;
  text: string;
  at: string;
};

export type LiveRow = LiveMessage & { item: string };
export type LiveItemKey = Pick<StoredLiveItem, 'turn' | 'item' | 'at'>;

export function retiredLiveItems(detail: Detail, items: readonly LiveItemKey[]) {
  if (!items.length) return [];
  const history = liveHistory(detail);
  return items.filter(({ turn, item, at }) =>
    history.supersedes({ anchor: 'turn', turnId: turn, sourceMessageId: item, at }),
  );
}

export function reconciledLiveRows(detail: Detail, rows: readonly LiveRow[]) {
  if (!rows.length) return [];
  const history = liveHistory(detail);
  return rows.filter(history.supersedes);
}

export const EVENT_RETENTION_LIMIT = 20_000;
export const MAX_LIVE_MESSAGE_BYTES = 4_000_000;
export const EVENT_PAGE_LIMIT = 128;

export const PLUGIN_EVENT_TYPE_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/;

export const TOOL_STATUS_EVENTS: Readonly<Record<string, EventKind>> = {
  running: 'tool.started',
  completed: 'tool.completed',
  failed: 'tool.failed',
  interrupted: 'tool.interrupted',
};

export function eventHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function failureSignature(failure?: SessionTurnFailure): string {
  if (!failure) return '';
  return eventHash([
    failure.kind,
    failure.code ?? null,
    failure.detail,
    failure.resetsAt ?? null,
    failure.observedAt ?? null,
  ]);
}

export function detailFailedTurnId(detail: Detail): string | undefined {
  const latest = detail.turns?.at(-1);
  return latest?.status === 'failed' ? latest.id : undefined;
}

export function extractStoredSessionFailure(payload: unknown): SessionTurnFailure | undefined {
  if (typeof payload === 'string') {
    try {
      return (JSON.parse(payload) as Partial<Session>).lastFailure;
    } catch {
      return undefined;
    }
  }
  return payload && typeof payload === 'object'
    ? (payload as Partial<Session>).lastFailure
    : undefined;
}

export function sessionFailedEmission(
  detail: Detail,
  priorFailure: SessionTurnFailure | undefined,
): EventEmission | undefined {
  if (!detail.lastFailure) return undefined;
  if (failureSignature(detail.lastFailure) === failureSignature(priorFailure)) return undefined;
  const failedTurnId = detailFailedTurnId(detail);
  return {
    type: 'session.failed',
    activity: detail.session.activity,
    ...(failedTurnId && { turnId: failedTurnId }),
    lastFailure: detail.lastFailure,
    payload: { lastFailure: detail.lastFailure },
  };
}

export function sessionSummaryHash(session: Session): string {
  return eventHash([
    session.title,
    session.cwd,
    session.updatedAt,
    session.device?.id,
    session.device?.name,
    session.device?.online,
    session.device?.maintenance,
    ...(session.pierMcp ? [session.pierMcp] : []),
    ...(session.nativeGroups?.length ? [['nativeGroups', session.nativeGroups]] : []),
    ...(session.lastFailure ? [['lastFailure', failureSignature(session.lastFailure)]] : []),
  ]);
}

export function isWorkingActivityState(state?: string): boolean {
  return state === 'running' || state === 'waiting-input' || state === 'waiting-approval';
}

export function detailCapabilitiesHash(detail: Detail): string {
  return eventHash([
    detail.access,
    Boolean(detail.canReview),
    ...(detail.pendingQuestions?.length ? [['questions', detail.pendingQuestions]] : []),
    ...(detail.steerableTurnId ||
    detail.queueableTurnId ||
    detail.queueable ||
    detail.queuedMessages?.length
      ? [
          [
            'delivery',
            detail.steerableTurnId,
            detail.queueableTurnId,
            Boolean(detail.queueable),
            detail.queuedMessages,
          ],
        ]
      : []),
    ...(detail.interruptibleTurnId ? [detail.interruptibleTurnId] : []),
    ...(detail.acceptsImages ? [true] : []),
    ...(detail.canConfigureReply ? ['configure-reply'] : []),
    ...(detail.replySelection
      ? [detail.replySelection.model ?? null, detail.replySelection.effort ?? null]
      : []),
    ...(detail.lastReplyModel ? [['last-reply-model', detail.lastReplyModel]] : []),
    ...(detail.resumesOnSend ? ['resume-on-send'] : []),
  ]);
}

export function buildPluginEventBody(pluginId: string, input: PluginEventPublishInput) {
  if (!PLUGIN_EVENT_TYPE_PATTERN.test(input.type)) {
    throw new Error('Invalid plugin event type: ' + input.type);
  }
  const eventId = randomUUID();
  const fullType = `plugin.${pluginId}.${input.type}` as EventKind;
  return {
    eventId,
    type: fullType,
    source: 'plugin' as const,
    pluginId,
    ...(input.resourceId && { resourceId: input.resourceId }),
    ...(input.ownerId && { ownerId: input.ownerId }),
    ...(input.payload && { payload: input.payload }),
  };
}

export function evaluateNativeTextUpdate(
  previous: StoredLiveItem | undefined,
  sample: NativeLiveText,
): string | undefined {
  if (!previous) return sample.text;
  if (previous.inputId && sample.inputId && previous.inputId !== sample.inputId)
    throw new Error('Conflicting input identities for one native item');
  const upgradeToFullPrefix = sample.fromStart && !previous.fromStart;
  // Two mid-item subscriptions have no common offset. Keep the selected
  // observation unless a connection can prove the prefix from the start.
  const sameOrigin =
    previous.observer === sample.observerId || (sample.fromStart && previous.fromStart);
  if (!upgradeToFullPrefix && !sameOrigin) return;
  if (!upgradeToFullPrefix && previous.text.startsWith(sample.text)) {
    // The durable item key identifies this output. An older prefix can still
    // carry a newly observed input link, without replacing newer text.
    return !previous.inputId && sample.inputId ? previous.text : undefined;
  }
  if (!upgradeToFullPrefix && !sample.text.startsWith(previous.text)) {
    throw new Error('Native text prefix diverged for the same turn and item');
  }
  return sample.text;
}

export function buildLiveRows(
  items: readonly StoredLiveItem[],
  submissions: readonly StoredLiveSubmission[],
): LiveRow[] {
  return [
    ...items.map(
      (row): LiveRow => ({
        id: `live:${row.turn}:${row.item}`,
        turnId: row.turn,
        item: row.item,
        anchor: 'turn',
        sourceMessageId: row.item,
        ...(row.inputId && { inputId: row.inputId }),
        at: row.at,
        text: row.text,
        phase: row.phase ?? undefined,
        ...(row.fromStart ? {} : { provisionalFrom: 'mid-message' }),
      }),
    ),
    ...submissions.map(
      (row): LiveRow => ({
        id: `live:${row.request}:${row.message}`,
        turnId: row.request,
        item: row.message,
        anchor: 'submission',
        sourceMessageId: row.source ?? undefined,
        ...(row.interrupted && !row.source ? { streamInterrupted: true } : {}),
        at: row.at,
        text: row.text,
      }),
    ),
  ];
}

export function validateHistoryCoverage(
  messages: readonly Message[],
  history: HistoryObservation,
  work?: ObservationWork,
): string[] {
  const ids = history.turns.map(({ id }) => id);
  const inventory = new Set(ids);
  const read = new Set(history.readTurns);
  if (
    inventory.size !== ids.length ||
    read.size !== history.readTurns.length ||
    history.readTurns.some((id) => !inventory.has(id)) ||
    work?.changedTurns.some((id) => inventory.has(id) && !read.has(id)) ||
    messages.some(({ turnId }) => !turnId || !read.has(turnId)) ||
    ((!work?.checkpoint || work.rewritten) && read.size !== inventory.size)
  ) {
    throw new Error('Inconsistent native transcript coverage');
  }
  return ids;
}

export function parseStoredEventPayload(payload: unknown): Record<string, unknown> {
  if (typeof payload === 'string') {
    return JSON.parse(payload) as Record<string, unknown>;
  }
  if (payload && typeof payload === 'object') {
    return payload as Record<string, unknown>;
  }
  return {};
}

export function formatStoredEventRow(row: {
  id: number | string;
  session: string;
  agent: string;
  cwd: string;
  at: string;
  payload: unknown;
}): StoredEventRow {
  return {
    cwd: String(row.cwd),
    event: {
      ...parseStoredEventPayload(row.payload),
      cursor: Number(row.id),
      sessionId: String(row.session),
      agent: row.agent,
      observedAt: String(row.at),
    } as PierEvent,
  };
}
