import type { DatabaseSync } from 'node:sqlite';
import {
  CURRENT_SUMMARY_FORMAT,
  SUMMARY_FORMAT_KEY,
  SUMMARY_FORMAT_V1,
  SUMMARY_MIGRATION_CURSOR_KEY,
  SUMMARY_MIGRATION_STATS_KEY,
  clampSummaryMigrationBatchSize,
  classifyStoredSummaryMigration,
  createInitialMigrationStats,
  parseSavedMigrationStats,
  parseSummaryFormatVersion,
  type SummaryMigrationOptions,
  type SummaryMigrationStats,
} from './summary-format.ts';

function readSetting(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM event_settings WHERE key=?').get(key) as
    | { value?: string }
    | undefined;
  return typeof row?.value === 'string' ? row.value : undefined;
}

function writeSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO event_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(key, value);
}

function deleteSetting(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM event_settings WHERE key=?').run(key);
}

function runShortWriteTx<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Verifies that summary format migration has completed and that the database is not
 * at an unsupported future version before allowing any catalog publication.
 */
export function assertSqliteSummaryFormatReady(db: DatabaseSync): void {
  const version = parseSummaryFormatVersion(readSetting(db, SUMMARY_FORMAT_KEY));
  const cursor = readSetting(db, SUMMARY_MIGRATION_CURSOR_KEY);
  if (version !== CURRENT_SUMMARY_FORMAT || cursor !== undefined) {
    throw new Error(
      `Catalog publication blocked: summary_format migration is incomplete (version=${version ?? 'unset'}, cursor=${cursor !== undefined ? 'active' : 'none'})`,
    );
  }
}

/**
 * Owner-exclusive, resumable, short-transaction (<= 128 rows/batch) migration of
 * persisted `observed.summary` hashes from v0.16.51 (format v1) to current (format v2).
 *
 * Guarantees:
 * - Compares each `observed.summary` strictly against persisted `local_catalog.payload`
 * - Uses CAS (`WHERE id=? AND summary=?`) and never mutates `seen`, `wait_signature`,
 *   `pending`, `fresh`, `marks_resync`, `events`, or `directory_revision`
 * - Persists progress cursor and stats atomically inside each batch transaction so crashes
 *   resume monotonically from the last committed batch
 * - Refuses to start on unknown future `summary_format` versions
 */
export function migrateSqliteSummaryFormat(
  db: DatabaseSync,
  options: SummaryMigrationOptions = {},
): SummaryMigrationStats {
  const batchSize = clampSummaryMigrationBatchSize(options.batchSize);
  const maxBatches =
    options.maxBatches !== undefined && Number.isFinite(options.maxBatches)
      ? Math.max(0, Math.trunc(options.maxBatches))
      : Number.POSITIVE_INFINITY;

  const initialCheck = runShortWriteTx(db, () => {
    const version = parseSummaryFormatVersion(readSetting(db, SUMMARY_FORMAT_KEY));
    const cursor = readSetting(db, SUMMARY_MIGRATION_CURSOR_KEY);
    if (version === CURRENT_SUMMARY_FORMAT && cursor === undefined) {
      return {
        done: true as const,
        stats: {
          ...createInitialMigrationStats(CURRENT_SUMMARY_FORMAT),
          completed: true,
          skippedAlreadyCurrent: true,
        },
      };
    }
    if (version === undefined && cursor === undefined) {
      const hasLocalRow = db
        .prepare("SELECT 1 FROM observed WHERE id NOT LIKE 'device.%' LIMIT 1")
        .get();
      if (!hasLocalRow) {
        const stats: SummaryMigrationStats = {
          ...createInitialMigrationStats(CURRENT_SUMMARY_FORMAT),
          completed: true,
          skippedAlreadyCurrent: true,
          completedAt: new Date().toISOString(),
        };
        writeSetting(db, SUMMARY_FORMAT_KEY, String(CURRENT_SUMMARY_FORMAT));
        writeSetting(db, SUMMARY_MIGRATION_STATS_KEY, JSON.stringify(stats));
        return { done: true as const, stats };
      }
    }
    return {
      done: false as const,
      fromFormat: version ?? SUMMARY_FORMAT_V1,
    };
  });

  if (initialCheck.done) {
    return initialCheck.stats;
  }

  const selectBatch = db.prepare(
    `SELECT o.id AS id, o.summary AS summary, c.payload AS payload
       FROM observed o
       LEFT JOIN local_catalog c ON c.id = o.id
      WHERE o.id NOT LIKE 'device.%'
        AND o.id > ?
      ORDER BY o.id ASC
      LIMIT ?`,
  );
  const updateSummaryCas = db.prepare(
    'UPDATE observed SET summary = ? WHERE id = ? AND summary = ?',
  );

  let batchesRun = 0;
  let lastStats = parseSavedMigrationStats(
    readSetting(db, SUMMARY_MIGRATION_STATS_KEY),
    initialCheck.fromFormat,
  );

  while (batchesRun < maxBatches) {
    const step = runShortWriteTx(db, () => {
      const version = parseSummaryFormatVersion(readSetting(db, SUMMARY_FORMAT_KEY));
      const cursor = readSetting(db, SUMMARY_MIGRATION_CURSOR_KEY);
      if (version === CURRENT_SUMMARY_FORMAT && cursor === undefined) {
        return {
          done: true,
          stats: parseSavedMigrationStats(
            readSetting(db, SUMMARY_MIGRATION_STATS_KEY),
            CURRENT_SUMMARY_FORMAT,
          ),
        };
      }
      const stats = parseSavedMigrationStats(
        readSetting(db, SUMMARY_MIGRATION_STATS_KEY),
        version ?? initialCheck.fromFormat,
      );
      const afterId = cursor ?? '';
      const rows = selectBatch.all(afterId, batchSize) as Array<{
        id: string;
        summary: string;
        payload: string | null;
      }>;

      for (const row of rows) {
        const classification = classifyStoredSummaryMigration(String(row.summary), row.payload);
        if (classification.action === 'already_current') {
          stats.alreadyCurrent += 1;
        } else if (classification.action === 'migrate') {
          const updated = Number(
            updateSummaryCas.run(classification.newHash, row.id, classification.oldHash).changes,
          );
          if (updated > 0) stats.migrated += 1;
          else stats.casSkipped += 1;
        } else if (classification.action === 'missing_payload') {
          stats.missingPayload += 1;
        } else if (classification.action === 'corrupt_payload') {
          stats.corruptPayload += 1;
        } else {
          stats.unmatched += 1;
        }
      }

      stats.batches += 1;
      if (rows.length < batchSize) {
        stats.completed = true;
        stats.completedAt = new Date().toISOString();
        writeSetting(db, SUMMARY_FORMAT_KEY, String(CURRENT_SUMMARY_FORMAT));
        deleteSetting(db, SUMMARY_MIGRATION_CURSOR_KEY);
        writeSetting(db, SUMMARY_MIGRATION_STATS_KEY, JSON.stringify(stats));
        return { done: true, stats };
      }

      const nextCursor = String(rows[rows.length - 1]!.id);
      writeSetting(db, SUMMARY_MIGRATION_CURSOR_KEY, nextCursor);
      writeSetting(db, SUMMARY_MIGRATION_STATS_KEY, JSON.stringify(stats));
      return { done: false, stats };
    });

    lastStats = step.stats;
    batchesRun += 1;
    if (step.done) return lastStats;
  }

  return lastStats;
}
