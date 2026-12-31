import {
  compareIsoTimestamps,
  isSameTransientNotice,
  normalizeActivityTransientNotice,
  sanitizeActiveToolName,
  type ReplySettings,
  type Session,
} from '@ai-pier/core';
import type { EventStorage } from '../storage/event-types.ts';
import type { SessionQueueStore } from '../session-queue-types.ts';

const MAX_TRACKED_SELECTIONS = 10_000;
const MAX_TRACKED_COMPLETIONS = 20_000;
const MAX_TRACKED_ACTIVE_TOOLS = 10_000;

const projectorByEvents = new WeakMap<EventStorage, SessionSummaryProjector>();

/**
 * Look up the authoritative `SessionSummaryProjector` bound to `events` (if any).
 * Used by SSE `catalog.patch` to share the exact same summary projection state as HTTP catalog reads.
 */
export function lookupSessionSummaryProjector(
  events: EventStorage,
): SessionSummaryProjector | undefined {
  return projectorByEvents.get(events);
}

export interface SessionSelectionSummary {
  model?: string;
  effort?: string;
  serviceTier?: string;
}

export interface SessionSummaryProjector {
  readonly revision: number;
  recordSelection(
    sessionId: string,
    selection?: Pick<ReplySettings, 'model' | 'effort' | 'serviceTier'>,
  ): void;
  recordCompleted(sessionId: string, observedAt: string): void;
  projectSessions(sessions: readonly Session[]): Promise<Session[]>;
  projectSession(sessionId: string, session: Session): Promise<Session>;
  close(): void;
}

function normalizeOptionalToken(value?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function applySummaryFields(
  session: Session,
  lastCompletedAt: string | undefined,
  selection: SessionSelectionSummary | undefined,
  queuedCount: number | undefined,
  trackedActiveTool: string | undefined,
): Session {
  const effectiveCompleted =
    lastCompletedAt &&
    (!session.lastCompletedAt || compareIsoTimestamps(lastCompletedAt, session.lastCompletedAt) > 0)
      ? lastCompletedAt
      : session.lastCompletedAt;
  const effectiveModel = session.model ?? selection?.model;
  const effectiveEffort = session.effort ?? selection?.effort;
  const effectiveServiceTier = session.serviceTier ?? selection?.serviceTier;
  const effectiveQueued = queuedCount && queuedCount > 0 ? queuedCount : undefined;
  const currentQueued = session.activity.queuedCount;

  const isRunning = session.activity.state === 'running';
  const sanitizedExistingTool = sanitizeActiveToolName(session.activity.activeTool);
  const effectiveActiveTool = isRunning ? (sanitizedExistingTool ?? trackedActiveTool) : undefined;
  const currentActiveTool = session.activity.activeTool;

  const effectiveTransientNotice = normalizeActivityTransientNotice(session.activity);
  const hasRawTransientNotice = Object.hasOwn(session.activity, 'transientNotice');
  const transientNoticeChanged =
    effectiveTransientNotice === undefined
      ? hasRawTransientNotice
      : !isSameTransientNotice(session.activity.transientNotice, effectiveTransientNotice);

  const activityChanged =
    currentQueued !== effectiveQueued ||
    currentActiveTool !== effectiveActiveTool ||
    transientNoticeChanged;
  const fieldsChanged =
    effectiveCompleted !== session.lastCompletedAt ||
    effectiveModel !== session.model ||
    effectiveEffort !== session.effort ||
    effectiveServiceTier !== session.serviceTier;

  if (!activityChanged && !fieldsChanged) return session;

  let nextActivity = session.activity;
  if (activityChanged) {
    const {
      queuedCount: _omitQ,
      activeTool: _omitT,
      transientNotice: _omitN,
      ...rest
    } = session.activity;
    nextActivity = {
      ...rest,
      ...(effectiveQueued !== undefined && { queuedCount: effectiveQueued }),
      ...(effectiveActiveTool !== undefined && { activeTool: effectiveActiveTool }),
      ...(effectiveTransientNotice !== undefined && { transientNotice: effectiveTransientNotice }),
    };
  }

  return {
    ...session,
    activity: nextActivity,
    ...(effectiveCompleted !== undefined && { lastCompletedAt: effectiveCompleted }),
    ...(effectiveModel !== undefined && { model: effectiveModel }),
    ...(effectiveEffort !== undefined && { effort: effectiveEffort }),
    ...(effectiveServiceTier !== undefined && { serviceTier: effectiveServiceTier }),
  };
}

export function createSessionSummaryProjector(deps: {
  events: EventStorage;
  sessionQueue?: SessionQueueStore;
}): SessionSummaryProjector {
  const completedAtBySession = new Map<string, string>();
  const selectionBySession = new Map<string, SessionSelectionSummary>();
  const activeToolBySession = new Map<string, string>();
  let revision = 0;
  let hydrated = false;
  let hydrating: Promise<void> | undefined;

  function deleteActiveTool(sid: string): void {
    if (activeToolBySession.delete(sid)) revision += 1;
  }

  function setActiveTool(sid: string, toolName: string): void {
    if (activeToolBySession.get(sid) === toolName) return;
    setBounded(activeToolBySession, sid, toolName, MAX_TRACKED_ACTIVE_TOOLS);
    revision += 1;
  }

  function recordCompleted(sessionId: string, observedAt: string): void {
    const id = sessionId.trim();
    const at = observedAt.trim();
    if (!id || !at) return;
    const prev = completedAtBySession.get(id);
    if (!prev || compareIsoTimestamps(at, prev) > 0) {
      setBounded(completedAtBySession, id, at, MAX_TRACKED_COMPLETIONS);
      revision += 1;
    }
  }

  function recordSelection(
    sessionId: string,
    selection?: Pick<ReplySettings, 'model' | 'effort' | 'serviceTier'>,
  ): void {
    if (!selection) return;
    const id = sessionId.trim();
    if (!id) return;
    const model = normalizeOptionalToken(selection.model);
    const effort = normalizeOptionalToken(selection.effort);
    const serviceTier = normalizeOptionalToken(selection.serviceTier);
    if (model === undefined && effort === undefined && serviceTier === undefined) return;
    const prev = selectionBySession.get(id);
    const modelChanged = model !== undefined && model !== prev?.model;
    const merged: SessionSelectionSummary = {
      ...(model !== undefined ? { model } : prev?.model !== undefined ? { model: prev.model } : {}),
      ...(effort !== undefined
        ? { effort }
        : !modelChanged && prev?.effort !== undefined
          ? { effort: prev.effort }
          : {}),
      ...(serviceTier !== undefined
        ? { serviceTier }
        : !modelChanged && prev?.serviceTier !== undefined
          ? { serviceTier: prev.serviceTier }
          : {}),
    };
    if (
      prev?.model === merged.model &&
      prev?.effort === merged.effort &&
      prev?.serviceTier === merged.serviceTier
    ) {
      return;
    }
    setBounded(selectionBySession, id, merged, MAX_TRACKED_SELECTIONS);
    revision += 1;
  }

  async function ensureHydrated(): Promise<void> {
    if (hydrated) return;
    if (!hydrating) {
      hydrating = (async () => {
        try {
          const persisted = await deps.events.lastCompletedTimestamps?.();
          if (persisted) {
            for (const [sessionId, at] of persisted.entries()) {
              recordCompleted(sessionId, at);
            }
          }
          hydrated = true;
        } finally {
          hydrating = undefined;
        }
      })();
    }
    await hydrating;
  }

  const unsubscribe = deps.events.subscribe(({ event }) => {
    const sid = event.sessionId?.trim();
    if (!sid) return;
    if (event.type === 'session.queue.changed') {
      revision += 1;
      return;
    }
    if (event.type === 'turn.completed') {
      deleteActiveTool(sid);
      if (event.observedAt) recordCompleted(sid, event.observedAt);
      return;
    }
    if (event.type === 'turn.failed' || event.type === 'turn.interrupted') {
      deleteActiveTool(sid);
      return;
    }
    if (event.type === 'session.activity') {
      if (!event.activity || event.activity.state !== 'running') {
        deleteActiveTool(sid);
      } else {
        const sanitized = sanitizeActiveToolName(event.activity.activeTool);
        if (sanitized) setActiveTool(sid, sanitized);
      }
      return;
    }
    if (event.type === 'tool.started' || event.type === 'tool.updated') {
      const tool = event.tool;
      if (tool?.status === 'running') {
        const sanitized = sanitizeActiveToolName(tool.name);
        if (sanitized) setActiveTool(sid, sanitized);
      } else if (
        tool?.status === 'completed' ||
        tool?.status === 'failed' ||
        tool?.status === 'interrupted'
      ) {
        deleteActiveTool(sid);
      }
      return;
    }
    if (
      event.type === 'tool.completed' ||
      event.type === 'tool.failed' ||
      event.type === 'tool.interrupted'
    ) {
      deleteActiveTool(sid);
    }
  });

  async function readAllQueuedCounts(): Promise<Map<string, number> | undefined> {
    if (!deps.sessionQueue) return undefined;
    if (deps.sessionQueue.activeCounts) {
      return deps.sessionQueue.activeCounts();
    }
    const ids = await deps.sessionQueue.listQueuedSessionIds();
    if (!ids.length) return undefined;
    const counts = new Map<string, number>();
    await Promise.all(
      ids.map(async (id) => {
        const rows = await deps.sessionQueue!.listActive(id);
        if (rows.length > 0) counts.set(id, rows.length);
      }),
    );
    return counts;
  }

  const projector: SessionSummaryProjector = {
    get revision() {
      return revision;
    },
    recordSelection,
    recordCompleted,
    async projectSessions(sessions) {
      await ensureHydrated();
      const queuedCounts = await readAllQueuedCounts();
      if (
        !completedAtBySession.size &&
        !selectionBySession.size &&
        !activeToolBySession.size &&
        !queuedCounts?.size
      ) {
        // Still sanitize any raw activeTool on incoming sessions.
        let sanitizedChanged = false;
        const sanitized = sessions.map((session) => {
          const projected = applySummaryFields(session, undefined, undefined, undefined, undefined);
          if (projected !== session) sanitizedChanged = true;
          return projected;
        });
        return sanitizedChanged ? sanitized : [...sessions];
      }
      let changed = false;
      const next = sessions.map((session) => {
        const projected = applySummaryFields(
          session,
          completedAtBySession.get(session.id),
          selectionBySession.get(session.id),
          queuedCounts?.get(session.id),
          activeToolBySession.get(session.id),
        );
        if (projected !== session) changed = true;
        return projected;
      });
      return changed ? next : [...sessions];
    },
    async projectSession(sessionId, session) {
      await ensureHydrated();
      let queuedCount: number | undefined;
      if (deps.sessionQueue) {
        const rows = await deps.sessionQueue.listActive(sessionId);
        if (rows.length > 0) queuedCount = rows.length;
      }
      return applySummaryFields(
        session,
        completedAtBySession.get(sessionId),
        selectionBySession.get(sessionId),
        queuedCount,
        activeToolBySession.get(sessionId),
      );
    },
    close() {
      unsubscribe();
      if (projectorByEvents.get(deps.events) === projector) {
        projectorByEvents.delete(deps.events);
      }
    },
  };
  projectorByEvents.set(deps.events, projector);
  return projector;
}
