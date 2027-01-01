import { createHash, randomUUID } from 'node:crypto';
import {
  compareIsoTimestamps,
  isSameTransientNotice,
  normalizeActivityTransientNotice,
  transientNoticeSignature,
  type Agent,
  type Detail,
  type EventKind,
  type HistoryObservation,
  type LiveMessage,
  type Message,
  type NativeLiveText,
  type PierEvent,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';
import { liveHistory } from '@ai-pier/core/live';
import type {
  CoreBusEventPublishInput,
  CoreBusEventType,
  ObservationWork,
  PluginEventPublishInput,
  StoredEventRow,
} from './event-types.ts';

// Historical backfill and the initial snapshot cannot establish a new boundary.
export function compactionEvent(
  message: Message,
  detail: Detail,
  history?: HistoryObservation,
): EventEmission | undefined {
  if (!message.contextCompacted || !message.id || !message.turnId || message.provisional) return;
  const latest =
    history?.turns.at(-1)?.id ?? detail.turns?.at(-1)?.id ?? detail.messages.at(-1)?.turnId;
  if (message.turnId !== latest) return;
  return { type: 'context.compacted', messageId: message.id, turnId: message.turnId };
}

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
    failure.links ?? null,
    failure.resetsAt ?? null,
    failure.observedAt ?? null,
  ]);
}

export function detailFailedTurnId(detail: Detail): string | undefined {
  const latest = detail.turns?.at(-1);
  return latest?.status === 'failed' ? latest.id : undefined;
}

function parseStoredCatalogPayload(payload: unknown): Partial<Session> | undefined {
  if (typeof payload === 'string') {
    try {
      const parsed: unknown = JSON.parse(payload);
      return parsed && typeof parsed === 'object' ? (parsed as Partial<Session>) : undefined;
    } catch {
      return undefined;
    }
  }
  return payload && typeof payload === 'object' ? (payload as Partial<Session>) : undefined;
}

export function extractStoredSessionFailure(payload: unknown): SessionTurnFailure | undefined {
  return parseStoredCatalogPayload(payload)?.lastFailure;
}

export function extractStoredSessionRecency(payload: unknown): string | undefined {
  const value = parseStoredCatalogPayload(payload)?.recencyAt;
  return typeof value === 'string' && value ? value : undefined;
}

export function extractStoredTransientNoticeSignature(payload: unknown): string {
  const activity = parseStoredCatalogPayload(payload)?.activity;
  return transientNoticeSignature(normalizeActivityTransientNotice(activity));
}

/**
 * Return true when an incoming single-session catalog upsert carries a strictly
 * older `updatedAt` than the session already stored in `local_catalog`.
 */
export function isStaleCatalogUpsert(incoming: Session, priorPayload: unknown): boolean {
  const prior = parseStoredCatalogPayload(priorPayload);
  const priorUpdated = validIsoTimestamp(prior?.updatedAt);
  const incomingUpdated = validIsoTimestamp(incoming.updatedAt);
  if (!priorUpdated || !incomingUpdated) return false;
  return compareIsoTimestamps(incomingUpdated, priorUpdated) < 0;
}

function validIsoTimestamp(value?: string): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}

function maxValidIsoTimestamp(...values: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  for (const raw of values) {
    const ts = validIsoTimestamp(raw);
    if (!ts) continue;
    if (!best || compareIsoTimestamps(ts, best) > 0) best = ts;
  }
  return best;
}

export function extractDetailTurnRecency(
  detail: Pick<Detail, 'messages' | 'turns'>,
): string | undefined {
  let latestUserAt: string | undefined;
  for (const m of detail.messages) {
    if (m.role !== 'user') continue;
    const at = validIsoTimestamp(m.at);
    if (at && (!latestUserAt || compareIsoTimestamps(at, latestUserAt) > 0)) {
      latestUserAt = at;
    }
  }
  if (latestUserAt) return latestUserAt;
  let latestTurnStart: string | undefined;
  for (const t of detail.turns ?? []) {
    const started = validIsoTimestamp(t.startedAt);
    if (started && (!latestTurnStart || compareIsoTimestamps(started, latestTurnStart) > 0)) {
      latestTurnStart = started;
    }
  }
  return latestTurnStart;
}

/**
 * Resolves the stable turn-start `recencyAt` timestamp for a session summary:
 * - Preserves existing stored `recencyAt` across running tool ticks, replies, and completion
 * - Accepts native adapter-provided `session.recencyAt` (e.g. Codex `recency_at`)
 * - Advances from `detail` user messages / turn starts when observed
 * - Locks `activity.since` (or `updatedAt`) only on a fresh transition into `running`
 *   (not on `waiting-approval`/`waiting-input` -> `running` resumptions)
 */
export function resolveSessionRecencyAt(
  session: Session,
  priorPayload?: unknown,
  priorState?: string,
  detail?: Pick<Detail, 'messages' | 'turns'>,
): string | undefined {
  const prior = validIsoTimestamp(extractStoredSessionRecency(priorPayload));
  const native = validIsoTimestamp(session.recencyAt);
  const fromDetail = detail ? extractDetailTurnRecency(detail) : undefined;
  const fromLiveStart =
    session.activity.state === 'running' && (!prior || !isWorkingActivityState(priorState))
      ? validIsoTimestamp(session.activity.since) || validIsoTimestamp(session.updatedAt)
      : undefined;
  return maxValidIsoTimestamp(prior, native, fromDetail, fromLiveStart);
}

function hasSessionTimestampAdvanced(session: Session, prior?: Partial<Session>): boolean {
  const nextUpdatedAt = validIsoTimestamp(session.updatedAt);
  const priorUpdatedAt = validIsoTimestamp(prior?.updatedAt);
  if (!nextUpdatedAt || !priorUpdatedAt) return false;
  return compareIsoTimestamps(nextUpdatedAt, priorUpdatedAt) > 0;
}

export function withStoredSessionMetadata(
  session: Session,
  priorPayload?: unknown,
  priorState?: string,
  detail?: Pick<Detail, 'messages' | 'turns' | 'lastFailure'>,
): Session {
  const prior = parseStoredCatalogPayload(priorPayload);
  const recencyAt = resolveSessionRecencyAt(session, prior, priorState, detail);
  const needsRecency = recencyAt !== undefined && recencyAt !== session.recencyAt;

  if (detail) {
    // Authoritative detail observation: unify `detail.lastFailure` onto the stored
    // session summary, and clear any stale `lastFailure` when recovery succeeds.
    const authoritativeFailure = detail.lastFailure;
    const failureChanged =
      failureSignature(session.lastFailure) !== failureSignature(authoritativeFailure);
    if (!failureChanged && !needsRecency) return session;
    const { lastFailure: _dropped, ...rest } = session;
    return {
      ...rest,
      ...(authoritativeFailure && { lastFailure: authoritativeFailure }),
      ...(recencyAt !== undefined && { recencyAt }),
    };
  }

  // Catalog scan (no detail): preserve stored sub-second precision when an
  // integer-second indexed scan truncates `updatedAt` to `.000Z` within the
  // same second, preventing `.693Z <-> .000Z` summaryHash ping-pong loops.
  const priorUpdatedAt = validIsoTimestamp(prior?.updatedAt);
  const incomingUpdatedAt = validIsoTimestamp(session.updatedAt);
  const priorUpdatedMs = priorUpdatedAt ? Date.parse(priorUpdatedAt) : Number.NaN;
  const incomingUpdatedMs = incomingUpdatedAt ? Date.parse(incomingUpdatedAt) : Number.NaN;
  const preservedUpdatedAt =
    priorUpdatedAt &&
    incomingUpdatedAt &&
    incomingUpdatedMs % 1000 === 0 &&
    priorUpdatedMs > incomingUpdatedMs &&
    priorUpdatedMs - incomingUpdatedMs < 1000
      ? priorUpdatedAt
      : undefined;
  const effectiveSession = preservedUpdatedAt
    ? { ...session, updatedAt: preservedUpdatedAt }
    : session;

  // Catalog scan (no detail): preserve stored `lastFailure` while the session
  // remains failed, or while it is non-working (idle/unknown) and its `updatedAt`
  // has not advanced. Once work resumes or an idle session's `updatedAt` advances,
  // drop the stale failure so `detail()` establishes the authoritative outcome
  // without ping-ponging `local_catalog`.
  const preservedFailure =
    !effectiveSession.lastFailure &&
    (effectiveSession.activity.state === 'failed' ||
      (!isWorkingActivityState(effectiveSession.activity.state) &&
        !hasSessionTimestampAdvanced(effectiveSession, prior)))
      ? prior?.lastFailure
      : undefined;
  const needsFailure = Boolean(preservedFailure);
  if (!needsFailure && !needsRecency && !preservedUpdatedAt) return session;
  return {
    ...effectiveSession,
    ...(preservedFailure && { lastFailure: preservedFailure }),
    ...(recencyAt !== undefined && { recencyAt }),
  };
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
    ...(session.recencyAt ? [['recencyAt', session.recencyAt]] : []),
    ...(session.pierMcp ? [session.pierMcp] : []),
    ...(session.nativeGroups?.length ? [['nativeGroups', session.nativeGroups]] : []),
    ...(session.lastFailure ? [['lastFailure', failureSignature(session.lastFailure)]] : []),
  ]);
}

export function isWorkingActivityState(state?: string): boolean {
  return state === 'running' || state === 'waiting-input' || state === 'waiting-approval';
}

/**
 * Fast structural equality check for two remote session snapshots from the same
 * device, avoiding repeated full-object `JSON.stringify` allocations across
 * hundreds of unchanged historical sessions during catalog syncs.
 */
export function remoteSessionSnapshotEqual(a: Session, b: Session): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.nativeId !== b.nativeId ||
    a.agent !== b.agent ||
    a.agentLabel !== b.agentLabel ||
    a.cwd !== b.cwd ||
    a.title !== b.title ||
    a.customTitle !== b.customTitle ||
    a.updatedAt !== b.updatedAt ||
    a.recencyAt !== b.recencyAt ||
    a.lastCompletedAt !== b.lastCompletedAt ||
    a.pierMcp !== b.pierMcp ||
    a.provider !== b.provider ||
    a.model !== b.model ||
    a.effort !== b.effort ||
    a.serviceTier !== b.serviceTier ||
    a.archived !== b.archived ||
    a.visibility !== b.visibility ||
    a.ephemeral !== b.ephemeral ||
    a.maxPermissionMode !== b.maxPermissionMode ||
    a.activity.state !== b.activity.state ||
    a.activity.since !== b.activity.since ||
    a.activity.activeTool !== b.activity.activeTool ||
    a.activity.queuedCount !== b.activity.queuedCount ||
    !isSameTransientNotice(
      normalizeActivityTransientNotice(a.activity),
      normalizeActivityTransientNotice(b.activity),
    ) ||
    a.device?.id !== b.device?.id ||
    a.device?.name !== b.device?.name
  ) {
    return false;
  }
  // Transient device connectivity / maintenance flags belong to directory-level
  // state (`directoryChanged`), not individual session content.
  const hasComplexFields = Boolean(
    a.activity.waiting ||
    b.activity.waiting ||
    a.lastFailure ||
    b.lastFailure ||
    a.nativeGroups?.length ||
    b.nativeGroups?.length,
  );
  if (!hasComplexFields) return true;
  return (
    JSON.stringify(a.activity.waiting ?? null) === JSON.stringify(b.activity.waiting ?? null) &&
    JSON.stringify(a.lastFailure ?? null) === JSON.stringify(b.lastFailure ?? null) &&
    JSON.stringify(a.nativeGroups ?? null) === JSON.stringify(b.nativeGroups ?? null)
  );
}

/**
 * Decide whether a remote session entry in `deviceCatalog()` should emit an
 * individual session event. Device-level state transitions (`directoryChanged`,
 * e.g. link connect/disconnect, maintenance notice, rename, or source issues)
 * always bump the directory revision once without flooding hundreds of idle
 * historical sessions with synthetic `session.updated` events; only working
 * sessions, genuinely changed sessions, or explicit `force` / replay-gap
 * invalidations emit per-session events.
 */
export function classifyDeviceCatalogSessionEvent(
  prior: Session | undefined,
  current: Session,
  options: { force: boolean; directoryChanged: boolean },
): 'session.discovered' | 'session.updated' | undefined {
  if (!prior) return 'session.discovered';
  if (options.force) return 'session.updated';
  if (!remoteSessionSnapshotEqual(prior, current)) return 'session.updated';
  if (
    options.directoryChanged &&
    (isWorkingActivityState(current.activity.state) || isWorkingActivityState(prior.activity.state))
  ) {
    return 'session.updated';
  }
  return undefined;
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

const CORE_BUS_EVENT_TYPES: ReadonlySet<string> = new Set<CoreBusEventType>([
  'quota.channel_exhausted',
  'quota.channel_recovered',
]);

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

export function buildCoreBusEventBody(input: CoreBusEventPublishInput) {
  if (!CORE_BUS_EVENT_TYPES.has(input.type)) {
    throw new Error('Invalid core bus event type: ' + input.type);
  }
  return {
    eventId: randomUUID(),
    type: input.type as EventKind,
    source: 'plugin' as const,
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
