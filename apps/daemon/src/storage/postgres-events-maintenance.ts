import {
  MARK_RETENTION_MS,
  MARK_TOTAL_HARD_CAP,
  MARK_TOTAL_HARD_CAP_BYTES,
  type MarkPruneOptions,
  type MarkPruneResult,
} from '../mark-baseline-cache.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import type { PgRunner } from './postgres.ts';
import type { SqlExecutor } from './types.ts';

type SessionMarkCount = {
  session: string;
  n: number;
  bytes: number | string;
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
function catalogAgeExpr(): string {
  const value = `l.payload->>'updatedAt'`;
  return `CASE WHEN ${value} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}'
              THEN (${value})::timestamptz
            END`;
}

async function resolveMarksByteExpr(tx: SqlExecutor, schema: string): Promise<string> {
  const colsRes = await tx.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'pier_event_marks'`,
    [schema],
  );
  const cols = new Set(colsRes.rows.map((row) => row.column_name));
  const terms = ['octet_length(m.session)', 'octet_length(m.id)', '64'];
  if (cols.has('digest')) terms.push('COALESCE(octet_length(m.digest), 0)');
  if (cols.has('status')) terms.push('COALESCE(octet_length(m.status), 0)');
  if (cols.has('turn_id')) terms.push('COALESCE(octet_length(m.turn_id), 0)');
  return `COALESCE(SUM(${terms.join(' + ')})::bigint, 0)`;
}

/**
 * PostgreSQL counterpart of {@link pruneMarksChunked}. Enforces 14-day catalog age,
 * orphan sessions with no observed row, and dual row-count + byte-size hard caps
 * reaping oldest activity first. Sets `marks_resync = 1` before deleting marks inside
 * the transaction, using bounded batch deletes per session for large transcripts.
 */
export async function prunePostgresMarks(
  runner: PgRunner,
  tables: PostgresEventTableNames,
  options: MarkPruneOptions & { batchRows?: number } = {},
): Promise<MarkPruneResult> {
  const retentionMs = options.retentionMs ?? MARK_RETENTION_MS;
  const hardCap = options.hardCap ?? MARK_TOTAL_HARD_CAP;
  const hardCapBytes = options.hardCapBytes ?? MARK_TOTAL_HARD_CAP_BYTES;
  const batchRows = Math.max(100, Math.trunc(options.batchRows ?? 4000));
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - retentionMs).toISOString();
  const lockKey = advisoryLockKey('ai-pier:marks-prune', tables.schema);
  const ageExpr = catalogAgeExpr();
  const result: MarkPruneResult = {
    deletedMarks: 0,
    deletedBytes: 0,
    prunedSessions: [],
    orphanSessions: 0,
  };
  const sessionBytes = new Map<string, number>();

  await runner.transaction(async (tx) => {
    const lock = await tx.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',
      [lockKey],
    );
    if (lock.rows[0]?.acquired !== true) return;

    const byteExpr = await resolveMarksByteExpr(tx, tables.schema);

    const expired = await tx.query<SessionMarkCount>(
      `SELECT m.session AS session, COUNT(*)::int AS n, ${byteExpr} AS bytes
         FROM ${tables.marks} m
         JOIN ${tables.localCatalog} l ON l.id = m.session
        WHERE ${ageExpr} < $1::timestamptz
        GROUP BY m.session`,
      [cutoff],
    );
    const totalRes = await tx.query<{ c: number; b: number | string }>(
      `SELECT COUNT(*)::int AS c, ${byteExpr} AS b FROM ${tables.marks} m`,
    );
    let remaining = Number(totalRes.rows[0]?.c ?? 0);
    let remainingBytes = Number(totalRes.rows[0]?.b ?? 0);
    for (const row of expired.rows) {
      const bytes = Number(row.bytes ?? 0);
      sessionBytes.set(row.session, bytes);
      remaining -= Number(row.n);
      remainingBytes -= bytes;
    }

    const orphans = await tx.query<SessionMarkCount>(
      `SELECT m.session AS session, COUNT(*)::int AS n, ${byteExpr} AS bytes
         FROM ${tables.marks} m
         LEFT JOIN ${tables.observed} o ON o.id = m.session
        WHERE o.id IS NULL
        GROUP BY m.session`,
    );
    for (const row of orphans.rows) {
      if (sessionBytes.has(row.session)) continue;
      const bytes = Number(row.bytes ?? 0);
      sessionBytes.set(row.session, bytes);
      result.orphanSessions += 1;
      remaining -= Number(row.n);
      remainingBytes -= bytes;
    }

    if (remaining > hardCap || remainingBytes > hardCapBytes) {
      const candidates = await tx.query<SessionAgeRow>(
        `SELECT m.session AS session, COUNT(*)::int AS n, ${byteExpr} AS bytes,
                COALESCE(EXTRACT(EPOCH FROM ${ageExpr}), 999999999999) AS age
           FROM ${tables.marks} m
           LEFT JOIN ${tables.localCatalog} l ON l.id = m.session
          GROUP BY m.session, l.id
          ORDER BY age ASC, bytes DESC, n DESC`,
      );
      for (const row of candidates.rows) {
        if (remaining <= hardCap && remainingBytes <= hardCapBytes) break;
        if (sessionBytes.has(row.session)) continue;
        const bytes = Number(row.bytes ?? 0);
        sessionBytes.set(row.session, bytes);
        remaining -= Number(row.n);
        remainingBytes -= bytes;
      }
    }

    for (const [session, bytes] of sessionBytes) {
      await tx.query(
        `UPDATE ${tables.observed}
            SET marks_resync = 1
          WHERE id = $1 AND COALESCE(marks_resync, 0) = 0`,
        [session],
      );
      let deletedForSession = 0;
      for (;;) {
        const deleted = await tx.query(
          `DELETE FROM ${tables.marks}
            WHERE ctid IN (
              SELECT ctid FROM ${tables.marks} WHERE session = $1 LIMIT $2
            )`,
          [session, batchRows],
        );
        const count = deleted.rowCount ?? 0;
        deletedForSession += count;
        if (count < batchRows) break;
      }
      result.deletedMarks += deletedForSession;
      if (deletedForSession > 0) {
        result.deletedBytes = (result.deletedBytes ?? 0) + bytes;
      }
      result.prunedSessions.push(session);
    }
  });

  return result;
}
