import type { DatabaseSync } from 'node:sqlite';
import {
  sanitizeTurnFailure,
  type Agent,
  type PierEvent,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type { PendingCatalogChange } from '../catalog-change-log.ts';
import { classifyDeviceCatalogSessionEvent, type EventEmission } from '../event-logic.ts';
import type { DeviceCatalogSync, StoredEventRow } from '../event-types.ts';
import {
  advanceSqliteCatalogLogFloor,
  recordSqliteCatalogChanges,
} from '../sqlite-catalog-changelog.ts';
import { buildSessionUpdatedPayload } from './summary-format.ts';

export function readSqliteDeviceCursor(db: DatabaseSync, device: string, epoch: string): number {
  return Number(
    db.prepare('SELECT cursor FROM remote_cursors WHERE device=? AND epoch=?').get(device, epoch)
      ?.cursor ?? 0,
  );
}

export function saveSqliteDeviceCursor(
  db: DatabaseSync,
  device: string,
  epoch: string,
  cursor: number,
): void {
  db.prepare(
    `INSERT INTO remote_cursors VALUES(?,?,?)
     ON CONFLICT(device,epoch) DO UPDATE SET cursor=excluded.cursor`,
  ).run(device, epoch, cursor);
}

function sanitizeEventPayloadFailure(rest: Record<string, unknown>): Record<string, unknown> {
  let out = rest;
  if (out.lastFailure && typeof out.lastFailure === 'object' && !Array.isArray(out.lastFailure)) {
    out = { ...out, lastFailure: sanitizeTurnFailure(out.lastFailure as SessionTurnFailure) };
  }
  if (out.payload && typeof out.payload === 'object' && !Array.isArray(out.payload)) {
    const inner = out.payload as Record<string, unknown>;
    if (
      inner.lastFailure &&
      typeof inner.lastFailure === 'object' &&
      !Array.isArray(inner.lastFailure)
    ) {
      out = {
        ...out,
        payload: {
          ...inner,
          lastFailure: sanitizeTurnFailure(inner.lastFailure as SessionTurnFailure),
        },
      };
    }
  }
  return out;
}

export function appendSqliteDeviceEventsInTx(
  db: DatabaseSync,
  enqueueNotification: (row: StoredEventRow) => void,
  device: string,
  epoch: string,
  rows: { cwd: string; event: PierEvent }[],
  ownerId?: string,
): number {
  let cursor = readSqliteDeviceCursor(db, device, epoch);
  const insert = db.prepare(
    'INSERT OR IGNORE INTO events(session,agent,cwd,at,payload) VALUES(?,?,?,?,?)',
  );
  for (const { cwd, event } of rows) {
    if (event.cursor <= cursor) continue;
    const { cursor: sourceCursor, sessionId, agent, observedAt, ...rawRest } = event;
    const rest = sanitizeEventPayloadFailure(rawRest as Record<string, unknown>);
    const resolvedOwnerId = ownerId ?? (rest.ownerId as string | undefined);
    const payload = resolvedOwnerId ? { ...rest, ownerId: resolvedOwnerId } : rest;
    const fullSessionId = 'device.' + device + '.' + sessionId;
    const result = insert.run(fullSessionId, agent, cwd, observedAt, JSON.stringify(payload));
    if (Number(result.changes) > 0) {
      enqueueNotification({
        cwd,
        event: {
          ...payload,
          cursor: Number(result.lastInsertRowid),
          sessionId: fullSessionId,
          agent,
          observedAt,
        } as PierEvent,
      });
    }
    cursor = sourceCursor;
  }
  saveSqliteDeviceCursor(db, device, epoch, cursor);
  return cursor;
}

export function reconcileSqliteDeviceCatalogInTx(
  db: DatabaseSync,
  emit: (session: Pick<Session, 'id' | 'agent' | 'cwd'>, event: EventEmission) => void,
  bumpDirectory: () => number,
  deviceId: string,
  previous: Session[],
  current: Session[],
  sync: DeviceCatalogSync = {},
): void {
  const { baseline } = sync;
  const expiredReplay =
    !!baseline && baseline.cursor > readSqliteDeviceCursor(db, deviceId, baseline.epoch);
  if (expiredReplay) saveSqliteDeviceCursor(db, deviceId, baseline.epoch, baseline.cursor);
  const force = Boolean(sync.force || expiredReplay);
  const directoryChanged = Boolean(sync.directoryChanged);
  const old = new Map(previous.map((session) => [session.id, session]));
  let changed = force || directoryChanged;
  const ownerField = sync.ownerId ? { ownerId: sync.ownerId } : {};
  const pendingChanges: PendingCatalogChange[] = [];

  for (const session of current) {
    const prior = old.get(session.id);
    old.delete(session.id);
    const eventType = classifyDeviceCatalogSessionEvent(prior, session, {
      force,
      directoryChanged,
    });
    if (eventType) {
      changed = true;
      const { device: _strippedDevice, ...localFields } = session;
      const sanitizedFailure = localFields.lastFailure
        ? sanitizeTurnFailure(localFields.lastFailure)
        : undefined;
      const remoteSession: Session = {
        ...localFields,
        ...(sanitizedFailure && { lastFailure: sanitizedFailure }),
        id: `device.${deviceId}.${session.id}`,
      };
      const updatedPayload =
        eventType === 'session.updated' ? buildSessionUpdatedPayload(remoteSession) : undefined;
      emit(remoteSession, {
        type: eventType,
        ...ownerField,
        ...(updatedPayload && { payload: updatedPayload }),
      });
      pendingChanges.push({
        op: 'upsert',
        sessionId: remoteSession.id,
        cwd: remoteSession.cwd,
        session: remoteSession,
      });
    }
  }
  for (const session of old.values()) {
    const remoteId = `device.${deviceId}.${session.id}`;
    emit({ ...session, id: remoteId }, { type: 'session.removed', ...ownerField });
    pendingChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
  }
  if (changed || old.size) {
    const rev = bumpDirectory();
    if (directoryChanged || force) advanceSqliteCatalogLogFloor(db, rev);
    else recordSqliteCatalogChanges(db, rev, pendingChanges);
  }
}

export function alignSqliteSourceAgentsInTx(
  db: DatabaseSync,
  bumpCatalog: (changes?: readonly PendingCatalogChange[]) => void,
  sources: ReadonlyArray<{ prefix: string; agent: Agent }>,
): number {
  const catalog = db.prepare('UPDATE observed SET agent=? WHERE id GLOB ? AND agent<>?');
  const replay = db.prepare('UPDATE events SET agent=? WHERE session GLOB ? AND agent<>?');
  const summaries = db.prepare(
    `UPDATE local_catalog SET payload=json_set(payload,'$.agent',?)
      WHERE id GLOB ? AND json_extract(payload,'$.agent')<>?
      RETURNING id, payload`,
  );
  let changed = 0;
  for (const { prefix, agent } of sources) {
    const pattern = prefix + '.*';
    changed += Number(catalog.run(agent, pattern, agent).changes);
    changed += Number(replay.run(agent, pattern, agent).changes);
    const updatedRows = summaries.all(agent, pattern, agent) as Array<{
      id: string;
      payload: string;
    }>;
    if (updatedRows.length > 0) {
      if (updatedRows.length <= 256) {
        const upserts: PendingCatalogChange[] = updatedRows.map((row) => {
          const session = JSON.parse(String(row.payload)) as Session;
          return { op: 'upsert', sessionId: String(row.id), cwd: session.cwd, session };
        });
        bumpCatalog(upserts);
      } else {
        bumpCatalog([]);
      }
    }
  }
  return changed;
}

export function readSqliteEventBounds(db: DatabaseSync): { first: number; last: number } {
  const row = db
    .prepare(
      "SELECT (SELECT min(id) FROM events) AS first,(SELECT seq FROM sqlite_sequence WHERE name='events') AS last",
    )
    .get()!;
  const last = Number(row.last ?? 0);
  return { first: Number(row.first ?? (last ? last + 1 : 0)), last };
}

export function readSqliteEventPage(
  db: DatabaseSync,
  after: number,
  sessionId?: string,
): StoredEventRow[] {
  const sql =
    'SELECT id,session,agent,cwd,at,payload FROM events WHERE id>?' +
    (sessionId ? ' AND session=?' : '') +
    ' ORDER BY id LIMIT 128';
  return db
    .prepare(sql)
    .all(after, ...(sessionId ? [sessionId] : []))
    .map((row) => ({
      cwd: String(row.cwd),
      event: {
        ...JSON.parse(String(row.payload)),
        cursor: Number(row.id),
        sessionId: String(row.session),
        agent: row.agent,
        observedAt: String(row.at),
      } as PierEvent,
    }));
}

export function readSqliteLastCompletedTimestamps(db: DatabaseSync): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT session, MAX(at) AS last_at
       FROM events
       WHERE json_extract(payload, '$.type') = 'turn.completed' AND session != ''
       GROUP BY session`,
    )
    .all() as Array<{ session?: string; last_at?: string }>;
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.session && row.last_at) map.set(String(row.session), String(row.last_at));
  }
  return map;
}

export function readSqliteCompletedTurnsSince(
  db: DatabaseSync,
  sinceIso: string,
  maxRows = 50_000,
): Array<{ session: string; at: string }> {
  const limit = Math.max(1, Math.min(50_000, Math.trunc(maxRows)));
  const rows = db
    .prepare(
      `SELECT session, at
       FROM events
       WHERE json_extract(payload, '$.type') = 'turn.completed' AND session != '' AND at >= ?
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(sinceIso, limit) as Array<{ session?: string; at?: string }>;
  const result: Array<{ session: string; at: string }> = [];
  for (const row of rows) {
    if (row.session && row.at) result.push({ session: String(row.session), at: String(row.at) });
  }
  return result;
}

export function publishSqliteHintsInTx(
  db: DatabaseSync,
  hints: ReadonlyMap<string, 'session' | 'messages'>,
  isVisible: (id: string, cwd: string) => boolean,
  enqueueNotification: (row: StoredEventRow) => void,
): void {
  const find = db.prepare('SELECT id,cwd,agent FROM observed WHERE id=?');
  const insert = db.prepare('INSERT INTO events(session,agent,cwd,at,payload) VALUES(?,?,?,?,?)');
  for (const [id, scope] of hints) {
    const session = find.get(id);
    if (!session || !isVisible(id, String(session.cwd))) continue;
    const at = new Date().toISOString();
    const payload = {
      type: scope === 'session' ? ('session.updated' as const) : ('transcript.changed' as const),
      source: 'native' as const,
    };
    const result = insert.run(id, session.agent, session.cwd, at, JSON.stringify(payload));
    enqueueNotification({
      cwd: String(session.cwd),
      event: {
        ...payload,
        cursor: Number(result.lastInsertRowid),
        sessionId: id,
        agent: session.agent as Agent,
        observedAt: at,
      } as PierEvent,
    });
  }
}

export function readSqliteHistoryWork(
  db: DatabaseSync,
  id: string,
  normalizeReason: (raw: unknown) => import('../event-types.ts').PendingObservationReason,
): import('../event-types.ts').ObservationWork {
  const checkpoint = db.prepare('SELECT turns FROM history_checkpoints WHERE session=?').get(id);
  const pending = db
    .prepare('SELECT turn_id AS turnId,revision FROM history_work WHERE session=?')
    .all(id) as import('../event-types.ts').ObservationWork['pending'];
  const obsRow = db
    .prepare('SELECT pending_generation, summary, pending_reason FROM observed WHERE id=?')
    .get(id) as
    | { pending_generation?: number; summary?: string; pending_reason?: string | null }
    | undefined;
  return {
    checkpoint: checkpoint
      ? (JSON.parse(String(checkpoint.turns)) as import('@ai-pier/core').ObservedTurn[])
      : undefined,
    changedTurns: pending.map(({ turnId }) => turnId).filter(Boolean),
    rewritten: pending.some(({ turnId }) => !turnId),
    pending,
    ...(obsRow && {
      observedGeneration: Number(obsRow.pending_generation ?? 0),
      observedContentRevision: obsRow.summary ? String(obsRow.summary) : undefined,
      pendingReason: normalizeReason(obsRow.pending_reason),
    }),
  };
}
