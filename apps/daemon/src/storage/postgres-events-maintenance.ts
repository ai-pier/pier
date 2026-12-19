import {
  MARK_RETENTION_MS,
  MARK_TOTAL_HARD_CAP,
  type MarkPruneOptions,
  type MarkPruneResult,
} from '../mark-baseline-cache.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import type { PgRunner } from './postgres.ts';

type SessionMarkCount = {
  session: string;
  n: number;
};

type SessionAgeRow = SessionMarkCount & {
  age: number | string | null;
};

/**
 * SQL fragment yielding the catalog activity time as `timestamptz`, or NULL
 * when the stored value is absent/unparseable. The regex guard prevents a single
 * malformed timestamp from aborting the whole maintenance transaction; NULL
 * mirrors SQLite's `julianday()` returning NULL and excluding the row from TTL
 * reaping.
 */
function catalogAgeExpr(catalogTable: string): string {
  const value = `l.payload->>'updatedAt'`;
  return `CASE WHEN ${value} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}'
              THEN (${value})::timestamptz
            END`;
}

/**
 * PostgreSQL counterpart of {@link pruneMarks}. Selection semantics match the
 * SQLite sweep: 14-day catalog age, orphan sessions with no observed row, and a
 * total-row hard cap reaping oldest activity first. Every reaped session that
 * still has an observed row is flagged `marks_resync` for one coarse reload.
 *
 * A transaction-scoped advisory lock serializes sweeps across daemon instances
 * sharing one schema. If another instance holds the lock this run is a no-op.
 */
export async function prunePostgresMarks(
  runner: PgRunner,
  tables: PostgresEventTableNames,
  options: MarkPruneOptions = {},
): Promise<MarkPruneResult> {
  const retentionMs = options.retentionMs ?? MARK_RETENTION_MS;
  const hardCap = options.hardCap ?? MARK_TOTAL_HARD_CAP;
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - retentionMs).toISOString();
  const lockKey = advisoryLockKey('ai-pier:marks-prune', tables.schema);
  const ageExpr = catalogAgeExpr(tables.localCatalog);
  const result: MarkPruneResult = { deletedMarks: 0, prunedSessions: [], orphanSessions: 0 };
  const sessions = new Set<string>();

  await runner.transaction(async (tx) => {
    const lock = await tx.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',
      [lockKey],
    );
    if (lock.rows[0]?.acquired !== true) return;

    const expired = await tx.query<SessionMarkCount>(
      `SELECT m.session AS session, COUNT(*)::int AS n
         FROM ${tables.marks} m
         JOIN ${tables.localCatalog} l ON l.id = m.session
        WHERE ${ageExpr} < $1::timestamptz
        GROUP BY m.session`,
      [cutoff],
    );
    let remaining = Number(
      (await tx.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${tables.marks}`)).rows[0]
        ?.c ?? 0,
    );
    for (const row of expired.rows) {
      sessions.add(row.session);
      remaining -= Number(row.n);
    }

    const orphans = await tx.query<SessionMarkCount>(
      `SELECT m.session AS session, COUNT(*)::int AS n
         FROM ${tables.marks} m
         LEFT JOIN ${tables.observed} o ON o.id = m.session
        WHERE o.id IS NULL
        GROUP BY m.session`,
    );
    for (const row of orphans.rows) {
      if (sessions.has(row.session)) continue;
      sessions.add(row.session);
      result.orphanSessions += 1;
      remaining -= Number(row.n);
    }

    if (remaining > hardCap) {
      const candidates = await tx.query<SessionAgeRow>(
        `SELECT m.session AS session, COUNT(*)::int AS n,
                COALESCE(EXTRACT(EPOCH FROM ${ageExpr}), 999999999999) AS age
           FROM ${tables.marks} m
           LEFT JOIN ${tables.localCatalog} l ON l.id = m.session
          GROUP BY m.session, l.id
          ORDER BY age ASC, n DESC`,
      );
      for (const row of candidates.rows) {
        if (remaining <= hardCap) break;
        if (sessions.has(row.session)) continue;
        sessions.add(row.session);
        remaining -= Number(row.n);
      }
    }

    for (const session of sessions) {
      const deleted = await tx.query(`DELETE FROM ${tables.marks} WHERE session = $1`, [session]);
      result.deletedMarks += deleted.rowCount ?? 0;
      await tx.query(
        `UPDATE ${tables.observed}
            SET marks_resync = 1
          WHERE id = $1 AND COALESCE(marks_resync, 0) = 0`,
        [session],
      );
      result.prunedSessions.push(session);
    }
  });

  return result;
}
