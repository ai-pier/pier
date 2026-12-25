import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  WorldBuildingGrowthRecord,
  WorldBuildingLayout,
  WorldDeliveryDigestItem,
  WorldSessionReadRecord,
} from './model.ts';

export const WORLD_MAX_LAYOUTS_PER_OWNER = 256;
export const WORLD_MAX_BUILDING_GROWTH_PER_OWNER = 256;
export const WORLD_MAX_SESSION_READS_PER_OWNER = 1024;
const MAX_DELIVERIES_PER_OWNER = 24;

interface LayoutRow {
  group_key: string;
  grid_x: number;
  grid_y: number;
  updated_at: string;
}

interface BuildingGrowthRow {
  group_key: string;
  first_seen_at: string;
  growth_xp: number;
  completed_turns: number;
  resolved_approvals: number;
  max_level: number;
  updated_at: string;
}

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

export function listLayoutsSql(db: DatabaseSync, owner: string): WorldBuildingLayout[] {
  const rows = db
    .prepare('SELECT group_key, grid_x, grid_y, updated_at FROM world_layouts WHERE owner_id = ?')
    .all(owner) as unknown as LayoutRow[];
  return rows.map((row) => ({
    groupKey: row.group_key,
    gridX: row.grid_x,
    gridY: row.grid_y,
    updatedAt: row.updated_at,
  }));
}

export function setLayoutSql(
  db: DatabaseSync,
  owner: string,
  groupKey: string,
  gridX: number,
  gridY: number,
  nowIso: string,
): WorldBuildingLayout {
  db.prepare(
    `INSERT INTO world_layouts (owner_id, group_key, grid_x, grid_y, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, group_key) DO UPDATE SET
       grid_x = excluded.grid_x,
       grid_y = excluded.grid_y,
       updated_at = excluded.updated_at`,
  ).run(owner, groupKey, gridX, gridY, nowIso);
  db.prepare(
    `DELETE FROM world_layouts
     WHERE owner_id = ?
       AND rowid NOT IN (
         SELECT rowid FROM world_layouts
         WHERE owner_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(owner, owner, WORLD_MAX_LAYOUTS_PER_OWNER);
  return { groupKey, gridX, gridY, updatedAt: nowIso };
}

export function resetLayoutsSql(db: DatabaseSync, owner: string): void {
  db.prepare('DELETE FROM world_layouts WHERE owner_id = ?').run(owner);
}

export function listBuildingGrowthSql(
  db: DatabaseSync,
  owner: string,
): WorldBuildingGrowthRecord[] {
  const rows = db
    .prepare(
      `SELECT group_key, first_seen_at, growth_xp, completed_turns,
              resolved_approvals, max_level, updated_at
       FROM world_building_growth
       WHERE owner_id = ?`,
    )
    .all(owner) as unknown as BuildingGrowthRow[];
  return rows.map((row) => ({
    groupKey: row.group_key,
    firstSeenAt: row.first_seen_at,
    growthXp: row.growth_xp,
    completedTurns: row.completed_turns,
    resolvedApprovals: row.resolved_approvals,
    maxLevel: Math.max(1, Math.min(4, row.max_level)) as 1 | 2 | 3 | 4,
    updatedAt: row.updated_at,
  }));
}

export function recordBuildingGrowthSql(
  db: DatabaseSync,
  input: {
    owner: string;
    groupKey: string;
    xpDelta: number;
    turnsDelta: number;
    approvalsDelta: number;
    level: 1 | 2 | 3 | 4;
    nowIso: string;
  },
): void {
  db.prepare(
    `INSERT INTO world_building_growth (
      owner_id, group_key, first_seen_at, growth_xp,
      completed_turns, resolved_approvals, max_level, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id, group_key) DO UPDATE SET
      growth_xp = growth_xp + excluded.growth_xp,
      completed_turns = completed_turns + excluded.completed_turns,
      resolved_approvals = resolved_approvals + excluded.resolved_approvals,
      max_level = MAX(max_level, excluded.max_level),
      updated_at = excluded.updated_at`,
  ).run(
    input.owner,
    input.groupKey,
    input.nowIso,
    input.xpDelta,
    input.turnsDelta,
    input.approvalsDelta,
    input.level,
    input.nowIso,
  );
  db.prepare(
    `DELETE FROM world_building_growth
     WHERE owner_id = ?
       AND rowid NOT IN (
         SELECT rowid FROM world_building_growth
         WHERE owner_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(input.owner, input.owner, WORLD_MAX_BUILDING_GROWTH_PER_OWNER);
}

function pruneSessionReadsSql(db: DatabaseSync, owner: string): void {
  db.prepare(
    `DELETE FROM world_session_reads
     WHERE owner_id = ?
       AND rowid NOT IN (
         SELECT rowid FROM world_session_reads
         WHERE owner_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(owner, owner, WORLD_MAX_SESSION_READS_PER_OWNER);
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
  pruneSessionReadsSql(db, owner);
}

export function markSessionsReadSql(
  db: DatabaseSync,
  owner: string,
  sessionIds: readonly string[],
  nowIso: string,
): void {
  if (sessionIds.length === 0) return;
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
  pruneSessionReadsSql(db, owner);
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
