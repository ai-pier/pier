import type { PgRunner } from '../postgres.ts';
import type { PostgresEventTableNames } from '../postgres-events-schema.ts';
import { advisoryLockKey } from '../postgres-schema.ts';
import type { SqlExecutor } from '../types.ts';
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

async function readSetting(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
  key: string,
): Promise<string | undefined> {
  const res = await exec.query<{ value: string }>(
    `SELECT value FROM ${tables.settings} WHERE key = $1`,
    [key],
  );
  return res.rows[0]?.value;
}

async function writeSetting(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
  key: string,
  value: string,
): Promise<void> {
  await exec.query(
    `INSERT INTO ${tables.settings} (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value],
  );
}

async function deleteSetting(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
  key: string,
): Promise<void> {
  await exec.query(`DELETE FROM ${tables.settings} WHERE key = $1`, [key]);
}

/**
 * Verifies inside a write transaction that summary format migration has completed and
 * the schema is not at an unsupported future version before allowing publication.
 */
export async function assertPostgresSummaryFormatReadyInTx(
  tx: SqlExecutor,
  tables: PostgresEventTableNames,
): Promise<void> {
  const version = parseSummaryFormatVersion(await readSetting(tx, tables, SUMMARY_FORMAT_KEY));
  const cursor = await readSetting(tx, tables, SUMMARY_MIGRATION_CURSOR_KEY);
  if (version !== CURRENT_SUMMARY_FORMAT || cursor !== undefined) {
    throw new Error(
      `Catalog publication blocked: PostgreSQL summary_format migration is incomplete (version=${version ?? 'unset'}, cursor=${cursor !== undefined ? 'active' : 'none'})`,
    );
  }
}

/**
 * PostgreSQL counterpart of {@link migrateSqliteSummaryFormat}.
 * Uses a schema-scoped advisory lock per short batch transaction (<= 128 rows/batch)
 * and CAS `WHERE id = $2 AND summary = $3` updates for full crash-resumable parity.
 */
export async function migratePostgresSummaryFormat(
  runner: PgRunner,
  tables: PostgresEventTableNames,
  options: SummaryMigrationOptions = {},
): Promise<SummaryMigrationStats> {
  const batchSize = clampSummaryMigrationBatchSize(options.batchSize);
  const maxBatches =
    options.maxBatches !== undefined && Number.isFinite(options.maxBatches)
      ? Math.max(0, Math.trunc(options.maxBatches))
      : Number.POSITIVE_INFINITY;
  const lockKey = advisoryLockKey('ai-pier:summary-format-migration', tables.schema);

  const initialCheck = await runner.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    const version = parseSummaryFormatVersion(await readSetting(tx, tables, SUMMARY_FORMAT_KEY));
    const cursor = await readSetting(tx, tables, SUMMARY_MIGRATION_CURSOR_KEY);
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
      const anyRow = await tx.query<{ ok: number }>(
        `SELECT 1 AS ok FROM ${tables.observed} WHERE LEFT(id, 7) <> 'device.' LIMIT 1`,
      );
      if (anyRow.rows.length === 0) {
        const stats: SummaryMigrationStats = {
          ...createInitialMigrationStats(CURRENT_SUMMARY_FORMAT),
          completed: true,
          skippedAlreadyCurrent: true,
          completedAt: new Date().toISOString(),
        };
        await writeSetting(tx, tables, SUMMARY_FORMAT_KEY, String(CURRENT_SUMMARY_FORMAT));
        await writeSetting(tx, tables, SUMMARY_MIGRATION_STATS_KEY, JSON.stringify(stats));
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

  let batchesRun = 0;
  let lastStats = createInitialMigrationStats(initialCheck.fromFormat);

  while (batchesRun < maxBatches) {
    const step = await runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      const version = parseSummaryFormatVersion(await readSetting(tx, tables, SUMMARY_FORMAT_KEY));
      const cursor = await readSetting(tx, tables, SUMMARY_MIGRATION_CURSOR_KEY);
      if (version === CURRENT_SUMMARY_FORMAT && cursor === undefined) {
        const saved = await readSetting(tx, tables, SUMMARY_MIGRATION_STATS_KEY);
        return {
          done: true,
          stats: parseSavedMigrationStats(saved, CURRENT_SUMMARY_FORMAT),
        };
      }
      const saved = await readSetting(tx, tables, SUMMARY_MIGRATION_STATS_KEY);
      const stats = parseSavedMigrationStats(saved, version ?? initialCheck.fromFormat);
      const afterId = cursor ?? '';
      const batchRes = await tx.query<{ id: string; summary: string; payload: unknown }>(
        `SELECT o.id AS id, o.summary AS summary, c.payload AS payload
           FROM ${tables.observed} o
           LEFT JOIN ${tables.localCatalog} c ON c.id = o.id
          WHERE LEFT(o.id, 7) <> 'device.'
            AND o.id > $1
          ORDER BY o.id ASC
          LIMIT $2`,
        [afterId, batchSize],
      );

      for (const row of batchRes.rows) {
        const classification = classifyStoredSummaryMigration(row.summary, row.payload);
        if (classification.action === 'already_current') {
          stats.alreadyCurrent += 1;
        } else if (classification.action === 'migrate') {
          const updated = await tx.query(
            `UPDATE ${tables.observed} SET summary = $1 WHERE id = $2 AND summary = $3`,
            [classification.newHash, row.id, classification.oldHash],
          );
          if ((updated.rowCount ?? 0) > 0) stats.migrated += 1;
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
      if (batchRes.rows.length < batchSize) {
        stats.completed = true;
        stats.completedAt = new Date().toISOString();
        await writeSetting(tx, tables, SUMMARY_FORMAT_KEY, String(CURRENT_SUMMARY_FORMAT));
        await deleteSetting(tx, tables, SUMMARY_MIGRATION_CURSOR_KEY);
        await writeSetting(tx, tables, SUMMARY_MIGRATION_STATS_KEY, JSON.stringify(stats));
        return { done: true, stats };
      }

      const nextCursor = batchRes.rows[batchRes.rows.length - 1]!.id;
      await writeSetting(tx, tables, SUMMARY_MIGRATION_CURSOR_KEY, nextCursor);
      await writeSetting(tx, tables, SUMMARY_MIGRATION_STATS_KEY, JSON.stringify(stats));
      return { done: false, stats };
    });

    lastStats = step.stats;
    batchesRun += 1;
    if (step.done) return lastStats;
  }

  return lastStats;
}
