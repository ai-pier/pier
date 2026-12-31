import {
  sanitizeTurnFailure,
  type PierEvent,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type { PendingCatalogChange } from '../catalog-change-log.ts';
import { classifyDeviceCatalogSessionEvent, type EventEmission } from '../event-logic.ts';
import type { DeviceCatalogSync, EventSessionScope } from '../event-types.ts';
import {
  advancePostgresCatalogLogFloorInTx,
  recordPostgresCatalogChangesInTx,
} from '../postgres-catalog-changelog.ts';
import type { TxNotificationBatch } from '../postgres-events-live.ts';
import type { PostgresEventTableNames } from '../postgres-events-schema.ts';
import type { SqlExecutor } from '../types.ts';
import { buildSessionUpdatedPayload } from './summary-format.ts';

export async function readPostgresDeviceCursorInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  device: string,
  epoch: string,
): Promise<number> {
  const res = await tx.query<{ cursor: number | string }>(
    `SELECT cursor FROM ${tables.remoteCursors} WHERE device = $1 AND epoch = $2`,
    [device, epoch],
  );
  return Number(res.rows[0]?.cursor ?? 0);
}

export async function savePostgresDeviceCursorInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  device: string,
  epoch: string,
  cursor: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO ${tables.remoteCursors} (device, epoch, cursor) VALUES ($1, $2, $3)
     ON CONFLICT (device, epoch) DO UPDATE SET cursor = EXCLUDED.cursor`,
    [device, epoch, cursor],
  );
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

export async function appendPostgresDeviceEventsInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  batch: TxNotificationBatch,
  lockEventSequenceInTx: (exec: SqlExecutor) => Promise<void>,
  recordLastEventCursor: (exec: SqlExecutor, cursor: number) => Promise<void>,
  device: string,
  epoch: string,
  rows: { cwd: string; event: PierEvent }[],
  ownerId?: string,
): Promise<number> {
  await lockEventSequenceInTx(tx);
  let cursor = await readPostgresDeviceCursorInTx(tx, tables, device, epoch);
  let maxInsertedId = 0;
  for (const { cwd, event } of rows) {
    if (event.cursor <= cursor) continue;
    const { cursor: sourceCursor, sessionId, agent, observedAt, ...rawRest } = event;
    const rest = sanitizeEventPayloadFailure(rawRest as Record<string, unknown>);
    const resolvedOwnerId = ownerId ?? (rest.ownerId as string | undefined);
    const payload = resolvedOwnerId ? { ...rest, ownerId: resolvedOwnerId } : rest;
    const fullSessionId = 'device.' + device + '.' + sessionId;
    const inserted = await tx.query<{ id: number | string }>(
      `INSERT INTO ${tables.events} (session, agent, cwd, at, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [fullSessionId, agent, cwd, observedAt, JSON.stringify(payload)],
    );
    if (inserted.rows[0]) {
      const newId = Number(inserted.rows[0].id);
      if (newId > maxInsertedId) maxInsertedId = newId;
      batch.rows.push({
        cwd,
        event: {
          ...payload,
          cursor: newId,
          sessionId: fullSessionId,
          agent,
          observedAt,
        } as PierEvent,
      });
    }
    cursor = sourceCursor;
  }
  if (maxInsertedId > 0) await recordLastEventCursor(tx, maxInsertedId);
  await savePostgresDeviceCursorInTx(tx, tables, device, epoch, cursor);
  return cursor;
}

export async function reconcilePostgresDeviceCatalogInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  batch: TxNotificationBatch,
  emitInTx: (
    exec: SqlExecutor,
    b: TxNotificationBatch,
    session: EventSessionScope,
    event: EventEmission,
  ) => Promise<unknown>,
  bumpDirectoryInTx: (exec: SqlExecutor, b: TxNotificationBatch) => Promise<number>,
  deviceId: string,
  previous: Session[],
  current: Session[],
  sync: DeviceCatalogSync = {},
): Promise<void> {
  const { baseline } = sync;
  const expiredReplay =
    !!baseline &&
    baseline.cursor > (await readPostgresDeviceCursorInTx(tx, tables, deviceId, baseline.epoch));
  if (expiredReplay) {
    await savePostgresDeviceCursorInTx(tx, tables, deviceId, baseline.epoch, baseline.cursor);
  }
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
      await emitInTx(tx, batch, remoteSession, {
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
    await emitInTx(
      tx,
      batch,
      { ...session, id: remoteId },
      {
        type: 'session.removed',
        ...ownerField,
      },
    );
    pendingChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
  }
  if (changed || old.size) {
    const rev = await bumpDirectoryInTx(tx, batch);
    if (directoryChanged || force) {
      await advancePostgresCatalogLogFloorInTx(tx, tables, rev);
    } else {
      await recordPostgresCatalogChangesInTx(tx, tables, rev, pendingChanges);
    }
  }
}

export async function removePostgresDeviceInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  batch: TxNotificationBatch,
  emitInTx: (
    exec: SqlExecutor,
    b: TxNotificationBatch,
    session: EventSessionScope,
    event: EventEmission,
  ) => Promise<unknown>,
  bumpDirectoryInTx: (exec: SqlExecutor, b: TxNotificationBatch) => Promise<number>,
  deviceId: string,
  sessions: Session[],
  ownerId?: string,
): Promise<void> {
  const prefix = 'device.' + deviceId + '.';
  const ownerField = ownerId ? { ownerId } : {};
  for (const table of [
    tables.events,
    tables.marks,
    tables.historyCheckpoints,
    tables.historyWork,
    tables.capabilities,
    tables.liveItems,
    tables.liveMessages,
    tables.streamEnds,
    tables.liveVersions,
    tables.nativeQueue,
  ]) {
    await tx.query(`DELETE FROM ${table} WHERE LEFT(session, $1) = $2`, [prefix.length, prefix]);
  }
  await tx.query(`DELETE FROM ${tables.observed} WHERE LEFT(id, $1) = $2`, [prefix.length, prefix]);
  await tx.query(`DELETE FROM ${tables.localCatalog} WHERE LEFT(id, $1) = $2`, [
    prefix.length,
    prefix,
  ]);
  await tx.query(`DELETE FROM ${tables.remoteCursors} WHERE device = $1`, [deviceId]);
  const removedChanges: PendingCatalogChange[] = [];
  for (const session of sessions) {
    const remoteId = prefix + session.id;
    await emitInTx(
      tx,
      batch,
      { ...session, id: remoteId },
      {
        type: 'session.removed',
        ...ownerField,
      },
    );
    removedChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
  }
  const rev = await bumpDirectoryInTx(tx, batch);
  await recordPostgresCatalogChangesInTx(tx, tables, rev, removedChanges);
}

export async function publishPostgresNativeInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  batch: TxNotificationBatch,
  isSessionVisible: (id: string, cwd: string) => boolean,
  lockEventSequenceInTx: (exec: SqlExecutor) => Promise<void>,
  recordLastEventCursor: (exec: SqlExecutor, cursor: number) => Promise<void>,
  formatRow: (row: {
    id: number | string;
    session: string;
    agent: string;
    cwd: string;
    at: string;
    payload: unknown;
  }) => { cwd: string; event: PierEvent },
): Promise<void> {
  const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const candidates = await tx.query<{ session: string; cwd: string }>(
    `SELECT s.id AS session, s.cwd
       FROM ${tables.observed} s
      WHERE EXISTS (SELECT 1 FROM ${tables.nativeQueue} q WHERE q.session = s.id)
      ORDER BY s.id ASC
      FOR SHARE OF s`,
  );
  await lockEventSequenceInTx(tx);
  const visibleIds: string[] = [];
  const visibleCwds: string[] = [];
  for (const candidate of candidates.rows) {
    if (isSessionVisible(candidate.session, candidate.cwd)) {
      visibleIds.push(candidate.session);
      visibleCwds.push(candidate.cwd);
    }
  }
  const inserted = await tx.query<{
    id: number | string;
    session: string;
    agent: string;
    cwd: string;
    at: string;
    payload: unknown;
  }>(
    `WITH expired AS (
       DELETE FROM ${tables.nativeQueue} q
        WHERE q.at < $1
     ),
     dequeued AS (
       DELETE FROM ${tables.nativeQueue} q
        USING ${tables.observed} s,
              unnest($2::text[], $3::text[]) AS allowed(id, cwd)
        WHERE q.session = s.id
          AND allowed.id = s.id
          AND allowed.cwd = s.cwd
       RETURNING q.seq, q.session, s.agent, s.cwd, q.at, q.payload
     )
     INSERT INTO ${tables.events} (session, agent, cwd, at, payload)
     SELECT q.session, q.agent, q.cwd, q.at, q.payload::jsonb
       FROM dequeued q
      ORDER BY q.seq ASC
     ON CONFLICT DO NOTHING
     RETURNING id, session, agent, cwd, at, payload`,
    [oneHourAgo, visibleIds, visibleCwds],
  );
  let maxId = 0;
  for (const row of inserted.rows) {
    const formatted = formatRow(row);
    if (formatted.event.cursor > maxId) maxId = formatted.event.cursor;
    batch.rows.push(formatted);
  }
  if (maxId > 0) await recordLastEventCursor(tx, maxId);
}

export async function alignPostgresSourceAgentsInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  bumpCatalogInTx: (changes?: readonly PendingCatalogChange[]) => Promise<void>,
  sources: ReadonlyArray<{ prefix: string; agent: string }>,
): Promise<number> {
  let changed = 0;
  for (const { prefix, agent } of sources) {
    const prefixDot = prefix + '.';
    const r1 = await tx.query(
      `UPDATE ${tables.observed} SET agent = $1 WHERE LEFT(id, $2) = $3 AND agent <> $1`,
      [agent, prefixDot.length, prefixDot],
    );
    const r2 = await tx.query(
      `UPDATE ${tables.events} SET agent = $1 WHERE LEFT(session, $2) = $3 AND agent <> $1`,
      [agent, prefixDot.length, prefixDot],
    );
    const r3 = await tx.query<{ id: string; payload: unknown }>(
      `UPDATE ${tables.localCatalog}
          SET payload = jsonb_set(payload, '{agent}', to_jsonb($1::text))
        WHERE LEFT(id, $2) = $3 AND COALESCE(payload->>'agent', '') <> $1
        RETURNING id, payload`,
      [agent, prefixDot.length, prefixDot],
    );
    changed += (r1.rowCount ?? 0) + (r2.rowCount ?? 0);
    if (r3.rows.length > 0) {
      if (r3.rows.length <= 256) {
        const upserts: PendingCatalogChange[] = r3.rows.map((row) => {
          const session =
            typeof row.payload === 'string'
              ? (JSON.parse(row.payload) as Session)
              : (row.payload as Session);
          return { op: 'upsert', sessionId: row.id, cwd: session.cwd, session };
        });
        await bumpCatalogInTx(upserts);
      } else {
        await bumpCatalogInTx();
      }
    }
  }
  return changed;
}
