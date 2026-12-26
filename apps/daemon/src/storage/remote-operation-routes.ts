import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { assertRemoteOperationMatches, computeRemoteOperationDigest } from './devices-logic.ts';
import type {
  RegisterOperationOptions,
  RemoteOperationRoute,
  RemoteOperationRouteOutcome,
  SqlExecutor,
} from './types.ts';

export function migrateSqliteRemoteOperationColumns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(remote_operations)').all();
  if (!columns.some((row) => row.name === 'active_claims')) {
    db.exec('ALTER TABLE remote_operations ADD COLUMN active_claims INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.some((row) => row.name === 'confirmed')) {
    db.exec('ALTER TABLE remote_operations ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1');
  }
}

export function sqliteRegisterOperationRoute(
  db: DatabaseSync,
  readRoute: (id: string) => RemoteOperationRoute | undefined,
  id: string,
  device: string,
  session: string,
  kind: string,
  payload: unknown,
  options?: RegisterOperationOptions,
): void {
  const value = computeRemoteOperationDigest(device, session, kind, payload);
  const provisional = options?.provisional === true;
  db.exec('BEGIN IMMEDIATE');
  try {
    const inserted = db
      .prepare(
        'INSERT OR IGNORE INTO remote_operations(id,device,session,digest,recorded_at,active_claims,confirmed) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        id,
        device,
        session,
        value,
        new Date().toISOString(),
        provisional ? 1 : 0,
        provisional ? 0 : 1,
      );
    if (!inserted.changes) {
      const saved = readRoute(id);
      if (!saved) throw new PierError('request_conflict', '这个请求标识已用于另一次操作。', 409);
      assertRemoteOperationMatches(saved, device, session, value);
      if (provisional) {
        db.prepare('UPDATE remote_operations SET active_claims=active_claims+1 WHERE id=?').run(id);
      } else {
        db.prepare('UPDATE remote_operations SET confirmed=1 WHERE id=?').run(id);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function sqliteSettleOperationRoute(
  db: DatabaseSync,
  id: string,
  device: string,
  session: string,
  outcome: RemoteOperationRouteOutcome,
): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare(
        'SELECT active_claims, confirmed FROM remote_operations WHERE id=? AND device=? AND session=?',
      )
      .get(id, device, session) as { active_claims?: number; confirmed?: number } | undefined;
    if (!row) {
      db.exec('COMMIT');
      return false;
    }
    const nextClaims = Math.max(0, Number(row.active_claims ?? 0) - 1);
    if (outcome === 'confirm') {
      db.prepare(
        'UPDATE remote_operations SET confirmed=1, active_claims=? WHERE id=? AND device=? AND session=?',
      ).run(nextClaims, id, device, session);
      db.exec('COMMIT');
      return true;
    }
    if (!Number(row.confirmed ?? 0) && nextClaims === 0) {
      const removed = db
        .prepare(
          'DELETE FROM remote_operations WHERE id=? AND device=? AND session=? AND confirmed=0',
        )
        .run(id, device, session);
      db.exec('COMMIT');
      return Number(removed.changes ?? 0) > 0;
    }
    db.prepare(
      'UPDATE remote_operations SET active_claims=? WHERE id=? AND device=? AND session=?',
    ).run(nextClaims, id, device, session);
    db.exec('COMMIT');
    return false;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function pgRegisterOperationRoute(
  runTransaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
  table: string,
  id: string,
  device: string,
  session: string,
  kind: string,
  payload: unknown,
  options?: RegisterOperationOptions,
): Promise<void> {
  const value = computeRemoteOperationDigest(device, session, kind, payload);
  const provisional = options?.provisional === true;
  await runTransaction(async (tx) => {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO ${table}
         (id, device, session, digest, recorded_at, active_claims, confirmed)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [id, device, session, value, new Date().toISOString(), provisional ? 1 : 0, !provisional],
    );
    if (inserted.rows.length > 0) return;
    const existing = await tx.query<{
      device: string;
      session: string;
      digest: string;
      recorded_at: string;
    }>(
      `SELECT device, session, digest, recorded_at
         FROM ${table}
        WHERE id = $1
        FOR UPDATE`,
      [id],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new PierError('request_conflict', '这个请求标识已用于另一次操作。', 409);
    }
    assertRemoteOperationMatches(
      {
        device: row.device,
        session: row.session,
        digest: row.digest,
        recordedAt: row.recorded_at,
      },
      device,
      session,
      value,
    );
    if (provisional) {
      await tx.query(`UPDATE ${table} SET active_claims = active_claims + 1 WHERE id = $1`, [id]);
    } else {
      await tx.query(`UPDATE ${table} SET confirmed = TRUE WHERE id = $1`, [id]);
    }
  });
}

export async function pgSettleOperationRoute(
  runTransaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
  table: string,
  id: string,
  device: string,
  session: string,
  outcome: RemoteOperationRouteOutcome,
): Promise<boolean> {
  return runTransaction(async (tx) => {
    const existing = await tx.query<{ active_claims: number; confirmed: boolean }>(
      `SELECT active_claims, confirmed
         FROM ${table}
        WHERE id = $1 AND device = $2 AND session = $3
        FOR UPDATE`,
      [id, device, session],
    );
    const row = existing.rows[0];
    if (!row) return false;
    const nextClaims = Math.max(0, Number(row.active_claims ?? 0) - 1);
    if (outcome === 'confirm') {
      await tx.query(
        `UPDATE ${table}
            SET confirmed = TRUE, active_claims = $1
          WHERE id = $2 AND device = $3 AND session = $4`,
        [nextClaims, id, device, session],
      );
      return true;
    }
    if (!row.confirmed && nextClaims === 0) {
      const removed = await tx.query<{ id: string }>(
        `DELETE FROM ${table}
          WHERE id = $1 AND device = $2 AND session = $3 AND confirmed = FALSE
          RETURNING id`,
        [id, device, session],
      );
      return removed.rows.length > 0;
    }
    await tx.query(
      `UPDATE ${table}
          SET active_claims = $1
        WHERE id = $2 AND device = $3 AND session = $4`,
      [nextClaims, id, device, session],
    );
    return false;
  });
}
