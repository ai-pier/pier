import type { DatabaseSync } from 'node:sqlite';

export const SQLITE_AUTO_VACUUM_INCREMENTAL = 2;
export const LEGACY_VACUUM_FREELIST_THRESHOLD = 4096;
export const INCREMENTAL_VACUUM_FREELIST_THRESHOLD = 512;
export const INCREMENTAL_VACUUM_MAX_PAGES = 2000;

export interface SqliteVacuumMetrics {
  autoVacuum: number;
  freelistCount: number;
  pageCount: number;
}

export interface LegacyVacuumMigrationResult {
  migrated: boolean;
  autoVacuum: number;
  freelistBefore: number;
  freelistAfter: number;
}

export interface IncrementalVacuumResult {
  ran: boolean;
  autoVacuum: number;
  freelistBefore: number;
  freelistAfter: number;
}

function readPragmaNumber(db: DatabaseSync, pragma: string, column: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
  return Number(row?.[column] ?? 0);
}

export function readSqliteVacuumMetrics(db: DatabaseSync): SqliteVacuumMetrics {
  return {
    autoVacuum: readPragmaNumber(db, 'auto_vacuum', 'auto_vacuum'),
    freelistCount: readPragmaNumber(db, 'freelist_count', 'freelist_count'),
    pageCount: readPragmaNumber(db, 'page_count', 'page_count'),
  };
}

/**
 * One-time startup migration for pre-existing `events.sqlite` databases created with
 * `auto_vacuum = NONE (0)` that have accumulated a large freelist. Failures (such as
 * read-only mounts or lock contention) degrade with a structured warning instead of
 * crashing daemon startup.
 */
export function migrateLegacyEventAutoVacuum(
  db: DatabaseSync,
  options?: { freelistThreshold?: number },
): LegacyVacuumMigrationResult {
  const threshold = options?.freelistThreshold ?? LEGACY_VACUUM_FREELIST_THRESHOLD;
  let before: SqliteVacuumMetrics | undefined;
  try {
    before = readSqliteVacuumMetrics(db);
    if (before.autoVacuum !== 0 || before.freelistCount < threshold) {
      return {
        migrated: false,
        autoVacuum: before.autoVacuum,
        freelistBefore: before.freelistCount,
        freelistAfter: before.freelistCount,
      };
    }
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    const after = readSqliteVacuumMetrics(db);
    console.warn(
      'pier.events.vacuum_migration.completed',
      JSON.stringify({
        autoVacuum: after.autoVacuum,
        freelistBefore: before.freelistCount,
        freelistAfter: after.freelistCount,
        pageCountBefore: before.pageCount,
        pageCountAfter: after.pageCount,
      }),
    );
    return {
      migrated: after.autoVacuum === SQLITE_AUTO_VACUUM_INCREMENTAL,
      autoVacuum: after.autoVacuum,
      freelistBefore: before.freelistCount,
      freelistAfter: after.freelistCount,
    };
  } catch (error) {
    console.warn(
      'pier.events.vacuum_migration.skipped',
      JSON.stringify({
        reason: error instanceof Error ? error.name : 'unknown',
        freelistCount: before?.freelistCount ?? 0,
      }),
    );
    return {
      migrated: false,
      autoVacuum: before?.autoVacuum ?? 0,
      freelistBefore: before?.freelistCount ?? 0,
      freelistAfter: before?.freelistCount ?? 0,
    };
  }
}

/**
 * Bounded incremental space reclamation for `events.sqlite` run in background maintenance.
 * Reclaims at most `maxPages` per pass so hot catalog/event writes stay unblocked.
 */
export function runIncrementalEventVacuum(
  db: DatabaseSync,
  options?: { freelistThreshold?: number; maxPages?: number },
): IncrementalVacuumResult {
  const threshold = options?.freelistThreshold ?? INCREMENTAL_VACUUM_FREELIST_THRESHOLD;
  const maxPages = Math.max(1, Math.trunc(options?.maxPages ?? INCREMENTAL_VACUUM_MAX_PAGES));
  let before: SqliteVacuumMetrics | undefined;
  try {
    before = readSqliteVacuumMetrics(db);
    if (before.autoVacuum !== SQLITE_AUTO_VACUUM_INCREMENTAL || before.freelistCount <= threshold) {
      return {
        ran: false,
        autoVacuum: before.autoVacuum,
        freelistBefore: before.freelistCount,
        freelistAfter: before.freelistCount,
      };
    }
    db.exec(`PRAGMA incremental_vacuum(${maxPages})`);
    const after = readSqliteVacuumMetrics(db);
    if (after.freelistCount < before.freelistCount) {
      console.warn(
        'pier.events.incremental_vacuum',
        JSON.stringify({
          reclaimedPages: before.freelistCount - after.freelistCount,
          freelistAfter: after.freelistCount,
          pageCountAfter: after.pageCount,
        }),
      );
    }
    return {
      ran: true,
      autoVacuum: after.autoVacuum,
      freelistBefore: before.freelistCount,
      freelistAfter: after.freelistCount,
    };
  } catch (error) {
    console.warn(
      'pier.events.incremental_vacuum.failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return {
      ran: false,
      autoVacuum: before?.autoVacuum ?? 0,
      freelistBefore: before?.freelistCount ?? 0,
      freelistAfter: before?.freelistCount ?? 0,
    };
  }
}
