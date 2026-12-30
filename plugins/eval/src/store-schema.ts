import type { DatabaseSync } from 'node:sqlite';

export const EVAL_SCHEMA_VERSION = 1;

export function initEvalSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS eval_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      preset TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      subjects_json TEXT NOT NULL,
      baseline_subject_id TEXT,
      coordinator_scenarios_json TEXT NOT NULL,
      worker_tracks_json TEXT NOT NULL,
      pricing_catalog_json TEXT,
      safety_json TEXT NOT NULL,
      halt_reason TEXT,
      total_units INTEGER NOT NULL DEFAULT 0,
      completed_units INTEGER NOT NULL DEFAULT 0,
      passed_units INTEGER NOT NULL DEFAULT 0,
      failed_units INTEGER NOT NULL DEFAULT 0,
      blocked_units INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_eval_runs_owner_created
      ON eval_runs (owner_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS eval_units (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      code TEXT NOT NULL,
      status TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      first_pass_passed INTEGER,
      rework_converged INTEGER,
      regressed_checks_json TEXT NOT NULL DEFAULT '[]',
      failure_modes_json TEXT NOT NULL DEFAULT '[]',
      assertions_json TEXT NOT NULL DEFAULT '[]',
      hard_violations_json TEXT NOT NULL DEFAULT '[]',
      infrastructure_code TEXT,
      telemetry_json TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      FOREIGN KEY (run_id) REFERENCES eval_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_eval_units_run_status
      ON eval_units (run_id, status);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_units_unique_cell
      ON eval_units (run_id, subject_id, kind, code);

    CREATE TABLE IF NOT EXISTS eval_applied_profiles (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      preserve_existing INTEGER NOT NULL,
      applied_profiles_json TEXT NOT NULL,
      skipped_roles_json TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_eval_applied_owner_at
      ON eval_applied_profiles (owner_id, applied_at DESC);
  `);

  db.prepare('INSERT OR REPLACE INTO eval_meta (key, value) VALUES (?, ?)').run(
    'schema_version',
    String(EVAL_SCHEMA_VERSION),
  );
}
