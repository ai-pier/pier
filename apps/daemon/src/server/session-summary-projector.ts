import { compareIsoTimestamps, type ReplySettings, type Session } from '@ai-pier/core';
import type { EventStorage } from '../storage/event-types.ts';
import type { SessionQueueStore } from '../session-queue-types.ts';

const MAX_TRACKED_SELECTIONS = 10_000;
const MAX_TRACKED_COMPLETIONS = 20_000;

export interface SessionSelectionSummary {
  model?: string;
  effort?: string;
}

export interface SessionSummaryProjector {
  recordSelection(sessionId: string, selection?: Pick<ReplySettings, 'model' | 'effort'>): void;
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
): Session {
  const effectiveCompleted =
    lastCompletedAt &&
    (!session.lastCompletedAt || compareIsoTimestamps(lastCompletedAt, session.lastCompletedAt) > 0)
      ? lastCompletedAt
      : session.lastCompletedAt;
  const effectiveModel = session.model ?? selection?.model;
  const effectiveEffort = session.effort ?? selection?.effort;
  const effectiveQueued = queuedCount && queuedCount > 0 ? queuedCount : undefined;
  const currentQueued = session.activity.queuedCount;

  const activityChanged = currentQueued !== effectiveQueued;
  const fieldsChanged =
    effectiveCompleted !== session.lastCompletedAt ||
    effectiveModel !== session.model ||
    effectiveEffort !== session.effort;

  if (!activityChanged && !fieldsChanged) return session;

  const nextActivity = activityChanged
    ? effectiveQueued !== undefined
      ? { ...session.activity, queuedCount: effectiveQueued }
      : (() => {
          const { queuedCount: _omit, ...rest } = session.activity;
          return rest;
        })()
    : session.activity;

  return {
    ...session,
    activity: nextActivity,
    ...(effectiveCompleted !== undefined && { lastCompletedAt: effectiveCompleted }),
    ...(effectiveModel !== undefined && { model: effectiveModel }),
    ...(effectiveEffort !== undefined && { effort: effectiveEffort }),
  };
}

export function createSessionSummaryProjector(deps: {
  events: EventStorage;
  sessionQueue?: SessionQueueStore;
}): SessionSummaryProjector {
  const completedAtBySession = new Map<string, string>();
  const selectionBySession = new Map<string, SessionSelectionSummary>();
  let hydrated = false;
  let hydrating: Promise<void> | undefined;

  function recordCompleted(sessionId: string, observedAt: string): void {
    const id = sessionId.trim();
    const at = observedAt.trim();
    if (!id || !at) return;
    const prev = completedAtBySession.get(id);
    if (!prev || compareIsoTimestamps(at, prev) > 0) {
      setBounded(completedAtBySession, id, at, MAX_TRACKED_COMPLETIONS);
    }
  }

  function recordSelection(
    sessionId: string,
    selection?: Pick<ReplySettings, 'model' | 'effort'>,
  ): void {
    if (!selection) return;
    const id = sessionId.trim();
    if (!id) return;
    const model = normalizeOptionalToken(selection.model);
    const effort = normalizeOptionalToken(selection.effort);
    if (model === undefined && effort === undefined) return;
    const prev = selectionBySession.get(id);
    const merged: SessionSelectionSummary = {
      ...(prev?.model !== undefined && { model: prev.model }),
      ...(prev?.effort !== undefined && { effort: prev.effort }),
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
    };
    setBounded(selectionBySession, id, merged, MAX_TRACKED_SELECTIONS);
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
    if (event.type === 'turn.completed' && event.sessionId && event.observedAt) {
      recordCompleted(event.sessionId, event.observedAt);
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

  return {
    recordSelection,
    recordCompleted,
    async projectSessions(sessions) {
      await ensureHydrated();
      const queuedCounts = await readAllQueuedCounts();
      if (!completedAtBySession.size && !selectionBySession.size && !queuedCounts?.size) {
        return [...sessions];
      }
      let changed = false;
      const next = sessions.map((session) => {
        const projected = applySummaryFields(
          session,
          completedAtBySession.get(session.id),
          selectionBySession.get(session.id),
          queuedCounts?.get(session.id),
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
      );
    },
    close() {
      unsubscribe();
    },
  };
}
