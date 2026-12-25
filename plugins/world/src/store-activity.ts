import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorldDeliveryDigestItem, WorldSessionReadRecord } from './model.ts';

const MAX_DELIVERIES_PER_OWNER = 24;

interface SessionReadRow {
  session_id: string;
  last_completed_at: string | null;
  last_read_at: string | null;
  updated_at: string;
}

interface DeliveryRow {
  id: string;
  building_key: string;
  building_title: string;
  session_id: string | null;
  worker_title: string;
  kind: string;
  summary: string;
  at: string;
}

export interface AppendDeliveryInput {
  ownerId: string;
  buildingKey: string;
  buildingTitle: string;
  sessionId?: string;
  workerTitle: string;
  kind: 'turn_completed' | 'approval_resolved';
  summary: string;
  at?: string;
}

export function listSessionReadsSql(db: DatabaseSync, owner: string): WorldSessionReadRecord[] {
  const rows = db
    .prepare(
      `SELECT session_id, last_completed_at, last_read_at, updated_at
       FROM world_session_reads
       WHERE owner_id = ?`,
    )
    .all(owner) as unknown as SessionReadRow[];
  return rows.map((row) => ({
    sessionId: row.session_id,
    lastCompletedAt: row.last_completed_at,
    lastReadAt: row.last_read_at,
    updatedAt: row.updated_at,
  }));
}

export function markSessionCompletedSql(
  db: DatabaseSync,
  owner: string,
  sessionId: string,
  nowIso: string,
): void {
  db.prepare(
    `INSERT INTO world_session_reads (owner_id, session_id, last_completed_at, last_read_at, updated_at)
     VALUES (?, ?, ?, NULL, ?)
     ON CONFLICT(owner_id, session_id) DO UPDATE SET
       last_completed_at = excluded.last_completed_at,
       updated_at = excluded.updated_at`,
  ).run(owner, sessionId, nowIso, nowIso);
}

export function markSessionsReadSql(
  db: DatabaseSync,
  owner: string,
  sessionIds: readonly string[],
  nowIso: string,
): void {
  const stmt = db.prepare(
    `INSERT INTO world_session_reads (owner_id, session_id, last_completed_at, last_read_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)
     ON CONFLICT(owner_id, session_id) DO UPDATE SET
       last_read_at = excluded.last_read_at,
       updated_at = excluded.updated_at`,
  );
  for (const sid of sessionIds) {
    stmt.run(owner, sid, nowIso, nowIso);
  }
}

export function appendDeliverySql(
  db: DatabaseSync,
  input: AppendDeliveryInput,
): WorldDeliveryDigestItem {
  const id = randomUUID();
  const at = input.at ?? new Date().toISOString();
  const cleanSummary = input.summary.trim().slice(0, 140);
  db.prepare(
    `INSERT INTO world_deliveries (
      id, owner_id, building_key, building_title, session_id, worker_title, kind, summary, at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.ownerId,
    input.buildingKey,
    input.buildingTitle.slice(0, 80),
    input.sessionId ?? null,
    input.workerTitle.slice(0, 80),
    input.kind,
    cleanSummary,
    at,
  );
  db.prepare(
    `DELETE FROM world_deliveries
     WHERE owner_id = ?
       AND seq NOT IN (
         SELECT seq FROM world_deliveries WHERE owner_id = ? ORDER BY seq DESC LIMIT ?
       )`,
  ).run(input.ownerId, input.ownerId, MAX_DELIVERIES_PER_OWNER);
  return {
    id,
    buildingKey: input.buildingKey,
    buildingTitle: input.buildingTitle.slice(0, 80),
    ...(input.sessionId && { sessionId: input.sessionId }),
    workerTitle: input.workerTitle.slice(0, 80),
    kind: input.kind,
    summary: cleanSummary,
    at,
  };
}

export function listDeliveriesSql(
  db: DatabaseSync,
  owner: string,
  limit = 16,
): WorldDeliveryDigestItem[] {
  const safe = Math.max(1, Math.min(MAX_DELIVERIES_PER_OWNER, Math.floor(limit)));
  const rows = db
    .prepare(
      `SELECT id, building_key, building_title, session_id, worker_title, kind, summary, at
       FROM world_deliveries
       WHERE owner_id = ?
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(owner, safe) as unknown as DeliveryRow[];
  return rows.map((row) => ({
    id: row.id,
    buildingKey: row.building_key,
    buildingTitle: row.building_title,
    ...(row.session_id && { sessionId: row.session_id }),
    workerTitle: row.worker_title,
    kind: row.kind === 'approval_resolved' ? 'approval_resolved' : 'turn_completed',
    summary: row.summary,
    at: row.at,
  }));
}
