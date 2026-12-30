import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AppliedProfileRecord,
  CoordinatorScenarioCode,
  EvalAssertionResult,
  EvalHardViolation,
  EvalPresetId,
  EvalRunMode,
  EvalRunRecord,
  EvalRunStatus,
  EvalSubject,
  EvalUnitRecord,
  EvalUnitStatus,
  PricingCatalog,
  SafetyLimits,
  UnitTelemetry,
  WorkerTrackCode,
} from './model.ts';
import { initEvalSchema } from './store-schema.ts';

export const EVAL_MAX_RUNS_PER_OWNER = 100;
export const EVAL_MAX_APPLIED_PER_OWNER = 100;

export function resolveEvalDataDir(stateDir: string, explicitDataDir?: string): string {
  return explicitDataDir ?? join(stateDir, 'plugins', 'eval');
}

export function evalDatabaseFile(stateDir: string, explicitDataDir?: string): string {
  return join(resolveEvalDataDir(stateDir, explicitDataDir), 'eval.sqlite');
}

interface RunRow {
  id: string;
  owner_id: string;
  name: string;
  preset: string;
  mode: string;
  status: string;
  subjects_json: string;
  baseline_subject_id: string | null;
  coordinator_scenarios_json: string;
  worker_tracks_json: string;
  pricing_catalog_json: string | null;
  safety_json: string;
  halt_reason: string | null;
  total_units: number;
  completed_units: number;
  passed_units: number;
  failed_units: number;
  blocked_units: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface UnitRow {
  id: string;
  run_id: string;
  subject_id: string;
  kind: string;
  code: string;
  status: string;
  score: number;
  first_pass_passed: number | null;
  rework_converged: number | null;
  regressed_checks_json: string;
  failure_modes_json: string;
  assertions_json: string;
  hard_violations_json: string;
  infrastructure_code: string | null;
  telemetry_json: string;
  started_at: string | null;
  finished_at: string | null;
}

interface AppliedRow {
  id: string;
  owner_id: string;
  run_id: string;
  tier: string;
  preserve_existing: number;
  applied_profiles_json: string;
  skipped_roles_json: string;
  applied_at: string;
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function rowToRun(row: RunRow): EvalRunRecord {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    preset: row.preset as EvalPresetId,
    mode: row.mode as EvalRunMode,
    status: row.status as EvalRunStatus,
    subjects: parseJson<EvalSubject[]>(row.subjects_json),
    baselineSubjectId: row.baseline_subject_id,
    coordinatorScenarios: parseJson<CoordinatorScenarioCode[]>(row.coordinator_scenarios_json),
    workerTracks: parseJson<WorkerTrackCode[]>(row.worker_tracks_json),
    pricingCatalog: row.pricing_catalog_json
      ? parseJson<PricingCatalog>(row.pricing_catalog_json)
      : null,
    safety: parseJson<SafetyLimits>(row.safety_json),
    haltReason: row.halt_reason,
    totalUnits: row.total_units,
    completedUnits: row.completed_units,
    passedUnits: row.passed_units,
    failedUnits: row.failed_units,
    blockedUnits: row.blocked_units,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function rowToUnit(row: UnitRow): EvalUnitRecord {
  return {
    id: row.id,
    runId: row.run_id,
    subjectId: row.subject_id,
    kind: row.kind as 'coordinator' | 'worker',
    code: row.code as CoordinatorScenarioCode | WorkerTrackCode,
    status: row.status as EvalUnitStatus,
    score: row.score,
    firstPassPassed: row.first_pass_passed === null ? null : row.first_pass_passed === 1,
    reworkConverged: row.rework_converged === null ? null : row.rework_converged === 1,
    regressedChecks: parseJson<string[]>(row.regressed_checks_json),
    failureModes: parseJson<string[]>(row.failure_modes_json),
    assertions: parseJson<EvalAssertionResult[]>(row.assertions_json),
    hardViolations: parseJson<EvalHardViolation[]>(row.hard_violations_json),
    infrastructureCode: row.infrastructure_code,
    telemetry: parseJson<UnitTelemetry>(row.telemetry_json),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

interface StoredAppliedPayload {
  applyMode?: 'applied_live' | 'exported_only';
  cliCommand?: string;
  profiles?: AppliedProfileRecord['appliedProfiles'];
}

function rowToApplied(row: AppliedRow): AppliedProfileRecord {
  const raw = parseJson<StoredAppliedPayload & AppliedProfileRecord['appliedProfiles']>(
    row.applied_profiles_json,
  );
  const appliedProfiles = raw.profiles ?? {
    ...(raw.work ? { work: raw.work } : {}),
    ...(raw.plan ? { plan: raw.plan } : {}),
    ...(raw.review ? { review: raw.review } : {}),
  };
  return {
    id: row.id,
    ownerId: row.owner_id,
    runId: row.run_id,
    tier: row.tier as 'cost_efficient' | 'high_performance',
    applyMode: raw.applyMode ?? 'exported_only',
    preserveExisting: row.preserve_existing === 1,
    appliedProfiles,
    skippedRoles: parseJson<string[]>(row.skipped_roles_json),
    cliCommand:
      raw.cliCommand ??
      `pier matter settings --set '${JSON.stringify({ enabled: true, dispatchProfiles: appliedProfiles })}'`,
    appliedAt: row.applied_at,
  };
}

export class EvalStore {
  readonly filePath: string;
  private readonly db: DatabaseSync;

  constructor(stateDir: string, options: { dataDir?: string } = {}) {
    const dir = resolveEvalDataDir(stateDir, options.dataDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.filePath = join(dir, 'eval.sqlite');
    this.db = new DatabaseSync(this.filePath);
    initEvalSchema(this.db);
  }

  close(): void {
    this.db.close();
  }

  createRun(run: EvalRunRecord, units: readonly EvalUnitRecord[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO eval_runs (
            id, owner_id, name, preset, mode, status, subjects_json, baseline_subject_id,
            coordinator_scenarios_json, worker_tracks_json, pricing_catalog_json, safety_json,
            halt_reason, total_units, completed_units, passed_units, failed_units, blocked_units,
            created_at, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.ownerId,
          run.name,
          run.preset,
          run.mode,
          run.status,
          JSON.stringify(run.subjects),
          run.baselineSubjectId,
          JSON.stringify(run.coordinatorScenarios),
          JSON.stringify(run.workerTracks),
          run.pricingCatalog ? JSON.stringify(run.pricingCatalog) : null,
          JSON.stringify(run.safety),
          run.haltReason,
          run.totalUnits,
          run.completedUnits,
          run.passedUnits,
          run.failedUnits,
          run.blockedUnits,
          run.createdAt,
          run.startedAt,
          run.finishedAt,
        );

      const insertUnit = this.db.prepare(
        `INSERT INTO eval_units (
          id, run_id, subject_id, kind, code, status, score, first_pass_passed, rework_converged,
          regressed_checks_json, failure_modes_json, assertions_json, hard_violations_json,
          infrastructure_code, telemetry_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const unit of units) {
        insertUnit.run(
          unit.id,
          unit.runId,
          unit.subjectId,
          unit.kind,
          unit.code,
          unit.status,
          unit.score,
          unit.firstPassPassed === null ? null : unit.firstPassPassed ? 1 : 0,
          unit.reworkConverged === null ? null : unit.reworkConverged ? 1 : 0,
          JSON.stringify(unit.regressedChecks),
          JSON.stringify(unit.failureModes),
          JSON.stringify(unit.assertions),
          JSON.stringify(unit.hardViolations),
          unit.infrastructureCode,
          JSON.stringify(unit.telemetry),
          unit.startedAt,
          unit.finishedAt,
        );
      }
      this.db
        .prepare(
          `DELETE FROM eval_runs
           WHERE owner_id = ?
             AND id NOT IN (
               SELECT id FROM eval_runs WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?
             )`,
        )
        .run(run.ownerId, run.ownerId, EVAL_MAX_RUNS_PER_OWNER);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getRun(runId: string): EvalRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(runId) as
      | RunRow
      | undefined;
    return row ? rowToRun(row) : undefined;
  }

  listRuns(options: { ownerId?: string; limit?: number } = {}): EvalRunRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const rows = options.ownerId
      ? (this.db
          .prepare('SELECT * FROM eval_runs WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(options.ownerId, limit) as unknown as RunRow[])
      : (this.db
          .prepare('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT ?')
          .all(limit) as unknown as RunRow[]);
    return rows.map(rowToRun);
  }

  listUnits(runId: string): EvalUnitRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM eval_units WHERE run_id = ? ORDER BY kind ASC, code ASC, subject_id ASC',
      )
      .all(runId) as unknown as UnitRow[];
    return rows.map(rowToUnit);
  }

  updateRunState(
    runId: string,
    patch: Partial<
      Pick<
        EvalRunRecord,
        | 'status'
        | 'haltReason'
        | 'completedUnits'
        | 'passedUnits'
        | 'failedUnits'
        | 'blockedUnits'
        | 'startedAt'
        | 'finishedAt'
      >
    >,
  ): void {
    const current = this.getRun(runId);
    if (!current) return;
    // Never allow a late worker completion to overwrite an already cancelled run.
    if (current.status === 'cancelled' && patch.status && patch.status !== 'cancelled') {
      return;
    }
    this.db
      .prepare(
        `UPDATE eval_runs SET
          status = ?, halt_reason = ?, completed_units = ?, passed_units = ?,
          failed_units = ?, blocked_units = ?, started_at = ?, finished_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.haltReason !== undefined ? patch.haltReason : current.haltReason,
        patch.completedUnits ?? current.completedUnits,
        patch.passedUnits ?? current.passedUnits,
        patch.failedUnits ?? current.failedUnits,
        patch.blockedUnits ?? current.blockedUnits,
        patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
        patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt,
        runId,
      );
  }

  /**
   * Atomically cancel a queued or running eval run and converge all remaining
   * `pending` / `running` units to `cancelled` in a single transaction, leaving
   * already-settled units untouched and recomputing run counters consistently.
   */
  cancelRun(runId: string, haltReason: string, finishedAt: string): EvalRunRecord | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getRun(runId);
      if (!existing) {
        this.db.exec('COMMIT');
        return undefined;
      }
      if (
        existing.status === 'queued' ||
        existing.status === 'running' ||
        existing.status === 'cancelled'
      ) {
        this.db
          .prepare(
            `UPDATE eval_units
             SET status = 'cancelled',
                 infrastructure_code = COALESCE(infrastructure_code, ?),
                 finished_at = COALESCE(finished_at, ?)
             WHERE run_id = ? AND status IN ('pending', 'running')`,
          )
          .run(haltReason, finishedAt, runId);
        this.db
          .prepare(
            `UPDATE eval_runs
             SET status = 'cancelled',
                 halt_reason = COALESCE(halt_reason, ?),
                 finished_at = COALESCE(finished_at, ?)
             WHERE id = ? AND status IN ('queued', 'running', 'cancelled')`,
          )
          .run(haltReason, finishedAt, runId);
        this.recomputeRunCounters(runId);
      }
      const updated = this.getRun(runId);
      this.db.exec('COMMIT');
      return updated;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  saveUnit(unit: EvalUnitRecord): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `UPDATE eval_units SET
            status = ?, score = ?, first_pass_passed = ?, rework_converged = ?,
            regressed_checks_json = ?, failure_modes_json = ?, assertions_json = ?,
            hard_violations_json = ?, infrastructure_code = ?, telemetry_json = ?,
            started_at = ?, finished_at = ?
          WHERE id = ?
            AND (status != 'cancelled' OR ? = 'cancelled')`,
        )
        .run(
          unit.status,
          unit.score,
          unit.firstPassPassed === null ? null : unit.firstPassPassed ? 1 : 0,
          unit.reworkConverged === null ? null : unit.reworkConverged ? 1 : 0,
          JSON.stringify(unit.regressedChecks),
          JSON.stringify(unit.failureModes),
          JSON.stringify(unit.assertions),
          JSON.stringify(unit.hardViolations),
          unit.infrastructureCode,
          JSON.stringify(unit.telemetry),
          unit.startedAt,
          unit.finishedAt,
          unit.id,
          unit.status,
        );
      if (Number(res.changes) > 0) {
        this.recomputeRunCounters(unit.runId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recomputeRunCounters(runId: string): void {
    const counts = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN status IN ('passed','behavior_failed','infrastructure_blocked','cancelled') THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN status = 'passed' THEN 1 ELSE 0 END) AS passed,
          SUM(CASE WHEN status = 'behavior_failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN status = 'infrastructure_blocked' THEN 1 ELSE 0 END) AS blocked
        FROM eval_units WHERE run_id = ?`,
      )
      .get(runId) as
      | {
          completed: number | null;
          passed: number | null;
          failed: number | null;
          blocked: number | null;
        }
      | undefined;
    if (!counts) return;
    this.db
      .prepare(
        `UPDATE eval_runs SET
          completed_units = ?, passed_units = ?, failed_units = ?, blocked_units = ?
        WHERE id = ?`,
      )
      .run(
        counts.completed ?? 0,
        counts.passed ?? 0,
        counts.failed ?? 0,
        counts.blocked ?? 0,
        runId,
      );
  }

  markInterruptedRunsRecovered(nowIso: string): number {
    const active = this.db
      .prepare(
        `SELECT id FROM eval_runs
         WHERE status IN ('queued', 'running')
            OR (status = 'cancelled' AND EXISTS (
              SELECT 1 FROM eval_units u
              WHERE u.run_id = eval_runs.id AND u.status IN ('pending', 'running')
            ))`,
      )
      .all() as unknown as Array<{ id: string }>;
    if (active.length === 0) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of active) {
        this.db
          .prepare(
            "UPDATE eval_units SET status = 'cancelled', finished_at = COALESCE(finished_at, ?) WHERE run_id = ? AND status IN ('pending', 'running')",
          )
          .run(nowIso, row.id);
        this.db
          .prepare(
            "UPDATE eval_runs SET status = 'cancelled', halt_reason = COALESCE(halt_reason, 'daemon_restarted'), finished_at = COALESCE(finished_at, ?) WHERE id = ?",
          )
          .run(nowIso, row.id);
        this.recomputeRunCounters(row.id);
      }
      this.db.exec('COMMIT');
      return active.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordAppliedProfile(record: AppliedProfileRecord): void {
    this.db
      .prepare(
        `INSERT INTO eval_applied_profiles (
          id, owner_id, run_id, tier, preserve_existing,
          applied_profiles_json, skipped_roles_json, applied_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.ownerId,
        record.runId,
        record.tier,
        record.preserveExisting ? 1 : 0,
        JSON.stringify({
          applyMode: record.applyMode,
          cliCommand: record.cliCommand,
          profiles: record.appliedProfiles,
        }),
        JSON.stringify(record.skippedRoles),
        record.appliedAt,
      );
    this.db
      .prepare(
        `DELETE FROM eval_applied_profiles
         WHERE owner_id = ?
           AND id NOT IN (
             SELECT id FROM eval_applied_profiles WHERE owner_id = ? ORDER BY applied_at DESC LIMIT ?
           )`,
      )
      .run(record.ownerId, record.ownerId, EVAL_MAX_APPLIED_PER_OWNER);
  }

  listAppliedProfiles(ownerId?: string, limit = 20): AppliedProfileRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = ownerId
      ? (this.db
          .prepare(
            'SELECT * FROM eval_applied_profiles WHERE owner_id = ? ORDER BY applied_at DESC LIMIT ?',
          )
          .all(ownerId, safeLimit) as unknown as AppliedRow[])
      : (this.db
          .prepare('SELECT * FROM eval_applied_profiles ORDER BY applied_at DESC LIMIT ?')
          .all(safeLimit) as unknown as AppliedRow[]);
    return rows.map(rowToApplied);
  }
}
