import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_SUCCESSION_THRESHOLDS,
  cloneDefaultProfiles,
  cloneGroupOverrides,
  defaultSuccessionPolicy,
  type SuccessionPolicy,
  type SuccessionPolicyPatch,
  type SuccessionProposal,
  type SuccessionProposalStatus,
} from './model.ts';
import {
  isActiveProposalUniqueViolation,
  isResumableFailedProposal,
  latestProposalNotExistsSql,
  mapProposalRow,
  mergePolicyPatch,
  parseJsonSafe,
  resolveSuccessionDataDir,
  successionDatabaseFile,
  type ProposalRow,
} from './store-helpers.ts';
import type {
  ClaimProposalOptions,
  CreateAutoProposalOptions,
  CreateAutoProposalResult,
  CreateProposalInput,
  ListProposalsFilter,
  SuccessionStoreLike,
  UpdateProposalPatch,
} from './store-types.ts';

export {
  mapProposalRow,
  mergePolicyPatch,
  resolveSuccessionDataDir,
  successionDatabaseFile,
  type ProposalRow,
};

interface PolicyRow {
  id: number;
  policy_json: string;
  updated_at: string;
}

export class SqliteSuccessionStore implements SuccessionStoreLike {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(stateDir: string) {
    const dir = resolveSuccessionDataDir(stateDir);
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(successionDatabaseFile(stateDir));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS succession_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS succession_proposals (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        group_title TEXT NOT NULL,
        owner_id TEXT,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        profile_id TEXT,
        profile_mode TEXT,
        calibration_status TEXT,
        triggered_reasons_json TEXT NOT NULL,
        health_snapshot_json TEXT,
        reminded_at TEXT NOT NULL,
        auto_execute_at TEXT,
        snoozed_until TEXT,
        execution_request_id TEXT NOT NULL,
        to_session_id TEXT,
        distilled INTEGER,
        distill_status TEXT,
        degraded_reason TEXT,
        fallback_summary_used INTEGER,
        transferred_work_count INTEGER,
        rebound_directory_count INTEGER,
        verification_receipt_json TEXT,
        error_code TEXT,
        error_message TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_succession_proposals_session_status
        ON succession_proposals(session_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_succession_proposals_status_due
        ON succession_proposals(status, auto_execute_at ASC);
    `);
    const cols = this.db.prepare('PRAGMA table_info(succession_proposals)').all() as Array<{
      name: string;
    }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has('seq')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN seq INTEGER');
    }
    if (!names.has('profile_id')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN profile_id TEXT');
    }
    if (!names.has('profile_mode')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN profile_mode TEXT');
    }
    if (!names.has('calibration_status')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN calibration_status TEXT');
    }
    if (!names.has('distill_status')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN distill_status TEXT');
    }
    if (!names.has('degraded_reason')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN degraded_reason TEXT');
    }
    if (!names.has('fallback_summary_used')) {
      this.db.exec('ALTER TABLE succession_proposals ADD COLUMN fallback_summary_used INTEGER');
    }
    if (!names.has('failure_count')) {
      this.db.exec(
        'ALTER TABLE succession_proposals ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0',
      );
    }

    // Smoothly backfill monotonic seq (deterministic created_at ASC, id ASC matching Postgres)
    // and failure_count, and deduplicate any legacy duplicate active rows before enforcing
    // the session-level active uniqueness partial index.
    this.db.exec(`
      WITH ordered AS (
        SELECT id,
               COALESCE((SELECT MAX(seq) FROM succession_proposals WHERE seq IS NOT NULL AND seq > 0), 0)
                 + ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS next_seq
        FROM succession_proposals
        WHERE seq IS NULL OR seq <= 0
      )
      UPDATE succession_proposals
      SET seq = (SELECT next_seq FROM ordered WHERE ordered.id = succession_proposals.id)
      WHERE id IN (SELECT id FROM ordered);

      UPDATE succession_proposals
      SET failure_count = 1
      WHERE status = 'failed' AND COALESCE(failure_count, 0) = 0;

      UPDATE succession_proposals
      SET status = 'cancelled',
          completed_at = COALESCE(completed_at, updated_at)
      WHERE status IN ('reminded', 'snoozed', 'executing')
        AND id NOT IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY session_id
                     ORDER BY CASE status WHEN 'executing' THEN 0 WHEN 'reminded' THEN 1 ELSE 2 END,
                              updated_at DESC, seq DESC
                   ) AS rn
            FROM succession_proposals
            WHERE status IN ('reminded', 'snoozed', 'executing')
          )
          WHERE rn = 1
        );

      CREATE INDEX IF NOT EXISTS idx_succession_proposals_order
        ON succession_proposals(created_at DESC, seq DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_succession_proposals_one_active_per_session
        ON succession_proposals(session_id)
        WHERE status IN ('reminded', 'snoozed', 'executing');
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private nextSeq(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM succession_proposals')
      .get() as { next_seq: number } | undefined;
    return Number(row?.next_seq ?? 1);
  }

  private insertProposalRow(input: CreateProposalInput): SuccessionProposal {
    const now = input.createdAt ?? new Date().toISOString();
    const seq = this.nextSeq();
    const row = this.db
      .prepare(
        `INSERT INTO succession_proposals (
           id, seq, session_id, group_id, group_title, owner_id, status, reason,
           profile_id, profile_mode, calibration_status,
           triggered_reasons_json, health_snapshot_json, reminded_at, auto_execute_at,
           execution_request_id, failure_count, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'reminded', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
         RETURNING *`,
      )
      .get(
        input.id,
        seq,
        input.sessionId,
        input.groupId,
        input.groupTitle,
        input.ownerId ?? null,
        input.reason,
        input.profileId ?? null,
        input.profileMode ?? null,
        input.calibrationStatus ?? null,
        JSON.stringify(input.triggeredReasons),
        input.healthSnapshot ? JSON.stringify(input.healthSnapshot) : null,
        input.remindedAt,
        input.autoExecuteAt,
        input.executionRequestId,
        now,
        now,
      ) as unknown as ProposalRow;
    return mapProposalRow(row);
  }

  getPolicy(): SuccessionPolicy {
    const row = this.db
      .prepare('SELECT id, policy_json, updated_at FROM succession_policy WHERE id = 1')
      .get() as PolicyRow | undefined;
    if (!row) return defaultSuccessionPolicy();
    const parsed = parseJsonSafe<Partial<SuccessionPolicy>>(row.policy_json, {});
    const base = defaultSuccessionPolicy(row.updated_at);
    return {
      ...base,
      ...parsed,
      exemptGroupIds: Array.isArray(parsed.exemptGroupIds) ? parsed.exemptGroupIds : [],
      thresholds: { ...DEFAULT_SUCCESSION_THRESHOLDS, ...(parsed.thresholds ?? {}) },
      profiles:
        Array.isArray(parsed.profiles) && parsed.profiles.length > 0
          ? parsed.profiles
          : cloneDefaultProfiles(),
      groupOverrides: cloneGroupOverrides(parsed.groupOverrides),
      updatedAt: row.updated_at,
    };
  }

  updatePolicy(patch: SuccessionPolicyPatch): SuccessionPolicy {
    const now = new Date().toISOString();
    const next = mergePolicyPatch(this.getPolicy(), patch, now);
    this.db
      .prepare(
        `INSERT INTO succession_policy (id, policy_json, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           policy_json = excluded.policy_json,
           updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next), now);
    return next;
  }

  getProposal(id: string): SuccessionProposal | undefined {
    const row = this.db.prepare('SELECT * FROM succession_proposals WHERE id = ?').get(id) as
      | ProposalRow
      | undefined;
    return row ? mapProposalRow(row) : undefined;
  }

  getActiveProposalForSession(sessionId: string): SuccessionProposal | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM succession_proposals
         WHERE session_id = ? AND status IN ('reminded', 'snoozed', 'executing')
         ORDER BY updated_at DESC, seq DESC
         LIMIT 1`,
      )
      .get(sessionId) as ProposalRow | undefined;
    return row ? mapProposalRow(row) : undefined;
  }

  listProposals(filter: ListProposalsFilter = {}): SuccessionProposal[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.groupId) {
      clauses.push('group_id = ?');
      params.push(filter.groupId);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM succession_proposals
         ${where}
         ORDER BY created_at DESC, seq DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as ProposalRow[];
    return rows.map(mapProposalRow);
  }

  createProposal(input: CreateProposalInput): SuccessionProposal {
    return this.runInTransaction(() => this.insertProposalRow(input));
  }

  createAutoProposalIfEligible(
    input: CreateProposalInput,
    options: CreateAutoProposalOptions,
  ): CreateAutoProposalResult {
    return this.runInTransaction(() => {
      const active = this.getActiveProposalForSession(input.sessionId);
      if (active) return { status: 'active_exists', proposal: active };

      const skipped = this.db
        .prepare(
          `SELECT 1 FROM succession_proposals
           WHERE session_id = ? AND status = 'skipped'
           LIMIT 1`,
        )
        .get(input.sessionId);
      if (skipped) return { status: 'skipped_recently' };

      const recent = this.listProposals({
        sessionId: input.sessionId,
        limit: options.lookbackLimit ?? 20,
      });
      if (options.isBackoffActive(recent, options.nowMs)) {
        return { status: 'backoff_active' };
      }

      // P0-A: If the latest failed proposal already persisted a created successor (toSessionId),
      // reopen it in place (preserving id, executionRequestId, toSessionId, and failureCount)
      // instead of creating a new proposal that would trigger a second createSession!
      const latest = recent[0];
      if (latest && isResumableFailedProposal(latest)) {
        const now = input.createdAt ?? new Date().toISOString();
        const reopened = this.db
          .prepare(
            `UPDATE succession_proposals
             SET status = 'reminded',
                 profile_id = ?,
                 profile_mode = ?,
                 calibration_status = ?,
                 triggered_reasons_json = ?,
                 health_snapshot_json = ?,
                 reminded_at = ?,
                 auto_execute_at = ?,
                 snoozed_until = NULL,
                 updated_at = ?,
                 completed_at = NULL
             WHERE id = ? AND status = 'failed'
             RETURNING *`,
          )
          .get(
            input.profileId ?? latest.profileId ?? null,
            input.profileMode ?? latest.profileMode ?? null,
            input.calibrationStatus ?? latest.calibrationStatus ?? null,
            JSON.stringify(input.triggeredReasons),
            input.healthSnapshot
              ? JSON.stringify(input.healthSnapshot)
              : latest.healthSnapshot
                ? JSON.stringify(latest.healthSnapshot)
                : null,
            input.remindedAt,
            input.autoExecuteAt,
            now,
            latest.id,
          ) as unknown as ProposalRow | undefined;
        if (reopened) {
          return { status: 'created', proposal: mapProposalRow(reopened) };
        }
      }

      return { status: 'created', proposal: this.insertProposalRow(input) };
    });
  }

  updateProposal(id: string, patch: UpdateProposalPatch): SuccessionProposal | undefined {
    const existing = this.getProposal(id);
    if (!existing) return undefined;
    const now = patch.updatedAt ?? new Date().toISOString();
    const row = this.db
      .prepare(
        `UPDATE succession_proposals
         SET status = ?,
             profile_id = ?,
             profile_mode = ?,
             calibration_status = ?,
             auto_execute_at = ?,
             snoozed_until = ?,
             triggered_reasons_json = ?,
             health_snapshot_json = ?,
             to_session_id = ?,
             distilled = ?,
             distill_status = ?,
             degraded_reason = ?,
             fallback_summary_used = ?,
             transferred_work_count = ?,
             rebound_directory_count = ?,
             verification_receipt_json = ?,
             error_code = ?,
             error_message = ?,
             failure_count = ?,
             updated_at = ?,
             completed_at = ?
         WHERE id = ?
         RETURNING *`,
      )
      .get(
        patch.status ?? existing.status,
        patch.profileId ?? existing.profileId ?? null,
        patch.profileMode ?? existing.profileMode ?? null,
        patch.calibrationStatus ?? existing.calibrationStatus ?? null,
        patch.autoExecuteAt === null ? null : (patch.autoExecuteAt ?? existing.autoExecuteAt),
        patch.snoozedUntil === null ? null : (patch.snoozedUntil ?? existing.snoozedUntil ?? null),
        JSON.stringify(patch.triggeredReasons ?? existing.triggeredReasons),
        patch.healthSnapshot !== undefined
          ? JSON.stringify(patch.healthSnapshot)
          : existing.healthSnapshot
            ? JSON.stringify(existing.healthSnapshot)
            : null,
        patch.toSessionId ?? existing.toSessionId ?? null,
        patch.distilled !== undefined
          ? patch.distilled
            ? 1
            : 0
          : existing.distilled !== undefined
            ? existing.distilled
              ? 1
              : 0
            : null,
        patch.distillStatus === null
          ? null
          : (patch.distillStatus ?? existing.distillStatus ?? null),
        patch.degradedReason === null
          ? null
          : (patch.degradedReason ?? existing.degradedReason ?? null),
        patch.fallbackSummaryUsed === null
          ? null
          : patch.fallbackSummaryUsed !== undefined
            ? patch.fallbackSummaryUsed
              ? 1
              : 0
            : existing.fallbackSummaryUsed !== undefined
              ? existing.fallbackSummaryUsed
                ? 1
                : 0
              : null,
        patch.transferredWorkCount ?? existing.transferredWorkCount ?? null,
        patch.reboundDirectoryCount ?? existing.reboundDirectoryCount ?? null,
        patch.verificationReceipt !== undefined
          ? JSON.stringify(patch.verificationReceipt)
          : existing.verificationReceipt
            ? JSON.stringify(existing.verificationReceipt)
            : null,
        patch.errorCode === null ? null : (patch.errorCode ?? existing.errorCode ?? null),
        patch.errorMessage === null ? null : (patch.errorMessage ?? existing.errorMessage ?? null),
        patch.failureCount ?? existing.failureCount ?? 0,
        now,
        patch.completedAt === null ? null : (patch.completedAt ?? existing.completedAt ?? null),
        id,
      ) as unknown as ProposalRow | undefined;
    return row ? mapProposalRow(row) : undefined;
  }

  claimProposalForExecution(
    id: string,
    expectedStatuses: readonly SuccessionProposalStatus[],
    options?: ClaimProposalOptions,
  ): SuccessionProposal | undefined {
    if (expectedStatuses.length === 0) return undefined;
    const now = options?.nowIso ?? new Date().toISOString();
    const placeholders = expectedStatuses.map(() => '?').join(', ');
    const resetReqId = options?.resetExecutionRequestId ?? null;
    const expectedReqId = options?.expectedExecutionRequestId ?? null;
    try {
      const row = this.db
        .prepare(
          `UPDATE succession_proposals
           SET status = 'executing',
               execution_request_id = CASE
                 WHEN status = 'failed'
                   AND to_session_id IS NULL
                   AND COALESCE(error_code, '') <> 'delivery_unknown'
                   AND ? IS NOT NULL
                 THEN ?
                 ELSE execution_request_id
               END,
               updated_at = ?
           WHERE id = ?
             AND status IN (${placeholders})
             AND (
               status <> 'skipped'
               OR to_session_id IS NOT NULL
               OR COALESCE(error_code, '') = 'delivery_unknown'
             )
             AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
             AND (? IS NULL OR execution_request_id = ?)
           RETURNING *`,
        )
        .get(
          resetReqId,
          resetReqId,
          now,
          id,
          ...expectedStatuses,
          expectedReqId,
          expectedReqId,
        ) as unknown as ProposalRow | undefined;
      return row ? mapProposalRow(row) : undefined;
    } catch (error) {
      if (isActiveProposalUniqueViolation(error)) return undefined;
      throw error;
    }
  }

  snoozeProposal(
    id: string,
    input: { snoozedUntil: string; nowIso?: string },
  ): SuccessionProposal | undefined {
    const now = input.nowIso ?? new Date().toISOString();
    try {
      const row = this.db
        .prepare(
          `UPDATE succession_proposals
           SET status = 'snoozed',
               snoozed_until = ?,
               auto_execute_at = CASE WHEN auto_execute_at IS NOT NULL THEN ? ELSE NULL END,
               updated_at = ?
           WHERE id = ?
             AND status IN ('reminded', 'snoozed')
             AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
           RETURNING *`,
        )
        .get(input.snoozedUntil, input.snoozedUntil, now, id) as unknown as ProposalRow | undefined;
      return row ? mapProposalRow(row) : undefined;
    } catch (error) {
      if (isActiveProposalUniqueViolation(error)) return undefined;
      throw error;
    }
  }

  skipProposal(id: string, input?: { nowIso?: string }): SuccessionProposal | undefined {
    const now = input?.nowIso ?? new Date().toISOString();
    const row = this.db
      .prepare(
        `UPDATE succession_proposals
         SET status = 'skipped',
             updated_at = ?,
             completed_at = COALESCE(completed_at, ?)
         WHERE id = ?
           AND status IN ('reminded', 'snoozed', 'failed', 'skipped')
           AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
         RETURNING *`,
      )
      .get(now, now, id) as unknown as ProposalRow | undefined;
    return row ? mapProposalRow(row) : undefined;
  }
}
