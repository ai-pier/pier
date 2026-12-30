import type { CatalogChangeEntry, Session } from '@ai-pier/core';
import {
  DEFAULT_CATALOG_CHANGE_LOG_LIMITS,
  collapseCatalogChanges,
  type CatalogChangeLogLimits,
  type CatalogChangeLogPage,
  type PendingCatalogChange,
} from './catalog-change-log.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import type { SqlExecutor } from './types.ts';

const SETTING_LOG_FLOOR = 'catalog_log_floor';
const SETTING_LOG_BYTES = 'catalog_log_bytes';

async function readSettingInt(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
  key: string,
): Promise<number> {
  const res = await exec.query<{ value: string }>(
    `SELECT value FROM ${tables.settings} WHERE key = $1`,
    [key],
  );
  return Number(res.rows[0]?.value ?? 0);
}

async function writeSettingInt(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
  key: string,
  value: number,
): Promise<void> {
  await exec.query(
    `INSERT INTO ${tables.settings} (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, String(Math.max(0, Math.trunc(value)))],
  );
}

export async function advancePostgresCatalogLogFloorInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  revision: number,
): Promise<void> {
  const currentFloor = await readSettingInt(tx, tables, SETTING_LOG_FLOOR);
  if (revision > currentFloor) {
    await writeSettingInt(tx, tables, SETTING_LOG_FLOOR, revision);
  }
}

export async function recordPostgresCatalogChangesInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  revision: number,
  changes: readonly PendingCatalogChange[],
  limits: CatalogChangeLogLimits = DEFAULT_CATALOG_CHANGE_LOG_LIMITS,
): Promise<void> {
  if (changes.length === 0) {
    await advancePostgresCatalogLogFloorInTx(tx, tables, revision);
    return;
  }
  const nowMs = Date.now();
  let addedBytes = 0;
  for (let i = 0; i < changes.length; i += 1) {
    const change = changes[i]!;
    const payload =
      change.op === 'upsert' && change.session ? JSON.stringify(change.session) : null;
    const byteSize = payload
      ? Buffer.byteLength(payload, 'utf8') + 64
      : 64 + change.sessionId.length;
    addedBytes += byteSize;
    await tx.query(
      `INSERT INTO ${tables.catalogChangeLog}
         (revision, seq, op, session_id, cwd, payload, byte_size, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [revision, i, change.op, change.sessionId, change.cwd, payload, byteSize, nowMs],
    );
  }
  const totalBytes = (await readSettingInt(tx, tables, SETTING_LOG_BYTES)) + addedBytes;
  await writeSettingInt(tx, tables, SETTING_LOG_BYTES, totalBytes);
  await prunePostgresCatalogChangeLogInTx(tx, tables, nowMs, limits);
}

export async function prunePostgresCatalogChangeLogInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
  nowMs: number,
  limits: CatalogChangeLogLimits = DEFAULT_CATALOG_CHANGE_LOG_LIMITS,
): Promise<void> {
  let newFloor = await readSettingInt(tx, tables, SETTING_LOG_FLOOR);
  const cutoffMs = nowMs - limits.ttlMs;
  const expiredRes = await tx.query<{ max_rev: string | number | null }>(
    `SELECT MAX(revision) AS max_rev FROM ${tables.catalogChangeLog} WHERE recorded_at < $1`,
    [cutoffMs],
  );
  const expiredMax = Number(expiredRes.rows[0]?.max_rev ?? 0);
  if (expiredMax > 0) {
    await tx.query(`DELETE FROM ${tables.catalogChangeLog} WHERE revision <= $1`, [expiredMax]);
    if (expiredMax > newFloor) newFloor = expiredMax;
  }

  const statsRes = await tx.query<{ cnt: string | number; total_bytes: string | number }>(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS total_bytes FROM ${tables.catalogChangeLog}`,
  );
  const cnt = Number(statsRes.rows[0]?.cnt ?? 0);
  const totalBytes = Number(statsRes.rows[0]?.total_bytes ?? 0);

  if (cnt > limits.maxRows || totalBytes > limits.maxBytes) {
    const rowsRes = await tx.query<{ revision: string | number; byte_size: string | number }>(
      `SELECT revision, byte_size FROM ${tables.catalogChangeLog} ORDER BY revision ASC, seq ASC`,
    );
    let remainingRows = cnt;
    let remainingBytes = totalBytes;
    let pruneUpToRevision = 0;
    for (const row of rowsRes.rows) {
      if (remainingRows <= limits.maxRows && remainingBytes <= limits.maxBytes) break;
      pruneUpToRevision = Number(row.revision);
      remainingRows -= 1;
      remainingBytes -= Number(row.byte_size);
    }
    if (pruneUpToRevision > 0) {
      await tx.query(`DELETE FROM ${tables.catalogChangeLog} WHERE revision <= $1`, [
        pruneUpToRevision,
      ]);
      if (pruneUpToRevision > newFloor) newFloor = pruneUpToRevision;
    }
  }

  const finalStatsRes = await tx.query<{ total_bytes: string | number }>(
    `SELECT COALESCE(SUM(byte_size), 0) AS total_bytes FROM ${tables.catalogChangeLog}`,
  );
  await writeSettingInt(
    tx,
    tables,
    SETTING_LOG_BYTES,
    Number(finalStatsRes.rows[0]?.total_bytes ?? 0),
  );
  if (newFloor > 0) await writeSettingInt(tx, tables, SETTING_LOG_FLOOR, newFloor);
}

export async function readPostgresCatalogChangesSince(
  runner: SqlExecutor,
  tables: PostgresEventTableNames,
  sinceRevision: number,
  currentRevision: number,
  limit = 1000,
): Promise<CatalogChangeLogPage> {
  const safeSince = Math.max(0, Math.trunc(sinceRevision));
  if (safeSince > currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'revision_reset',
    };
  }
  if (safeSince === currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: false,
    };
  }
  const floor = await readSettingInt(runner, tables, SETTING_LOG_FLOOR);
  if (safeSince < floor) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }

  const res = await runner.query<{
    revision: string | number;
    op: 'upsert' | 'remove';
    session_id: string;
    cwd: string;
    payload: unknown;
    recorded_at: string | number;
  }>(
    `SELECT revision, op, session_id, cwd, payload, recorded_at
       FROM ${tables.catalogChangeLog}
      WHERE revision > $1 AND revision <= $2
      ORDER BY revision ASC, seq ASC
      LIMIT $3`,
    [safeSince, currentRevision, limit + 1],
  );

  if (res.rows.length > limit || res.rows.length === 0) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }

  const entries: CatalogChangeEntry[] = [];
  for (const row of res.rows) {
    const rev = Number(row.revision);
    const recordedAt = new Date(Number(row.recorded_at)).toISOString();
    if (row.op === 'remove') {
      entries.push({
        revision: rev,
        op: 'remove',
        sessionId: row.session_id,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        recordedAt,
      });
    } else if (row.payload != null) {
      const session =
        typeof row.payload === 'string'
          ? (JSON.parse(row.payload) as Session)
          : (row.payload as Session);
      entries.push({
        revision: rev,
        op: 'upsert',
        sessionId: row.session_id,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        session,
        recordedAt,
      });
    }
  }

  return {
    baseRevision: safeSince,
    revision: currentRevision,
    changes: collapseCatalogChanges(entries),
    fullSyncRequired: false,
  };
}
