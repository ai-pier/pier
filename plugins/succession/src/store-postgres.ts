import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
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

function q(schema: string, name: string): string {
  return `"${schema.replaceAll('"', '""')}"."${name}"`;
}

export class PostgresSuccessionStore implements SuccessionStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly policyTable: string;
  private readonly proposalsTable: string;
  private readonly proposalsSeq: string;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.policyTable = q(db.schema, 'succession_policy');
    this.proposalsTable = q(db.schema, 'succession_proposals');
    this.proposalsSeq = q(db.schema, 'succession_proposals_seq');
  }

  async init(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(`CREATE SEQUENCE IF NOT EXISTS ${this.proposalsSeq}`);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.policyTable} (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          policy_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.proposalsTable} (
          id TEXT PRIMARY KEY,
          seq BIGINT NOT NULL DEFAULT nextval('${this.proposalsSeq}'),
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
          distilled BOOLEAN,
          distill_status TEXT,
          degraded_reason TEXT,
          fallback_summary_used BOOLEAN,
          transferred_work_count INTEGER,
          rebound_directory_count INTEGER,
          verification_receipt_json TEXT,
          error_code TEXT,
          error_message TEXT,
          failure_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        )
      `);
      await tx.query(`
        ALTER TABLE ${this.proposalsTable}
          ADD COLUMN IF NOT EXISTS seq BIGINT,
          ADD COLUMN IF NOT EXISTS profile_id TEXT,
          ADD COLUMN IF NOT EXISTS profile_mode TEXT,
          ADD COLUMN IF NOT EXISTS calibration_status TEXT,
          ADD COLUMN IF NOT EXISTS distill_status TEXT,
          ADD COLUMN IF NOT EXISTS degraded_reason TEXT,
          ADD COLUMN IF NOT EXISTS fallback_summary_used BOOLEAN,
          ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0
      `);
      await tx.query(`
        ALTER TABLE ${this.proposalsTable}
          ALTER COLUMN auto_execute_at DROP NOT NULL
      `);
      await tx.query(`
        WITH ordered AS (
          SELECT id, nextval('${this.proposalsSeq}') AS next_seq
          FROM (
            SELECT id FROM ${this.proposalsTable}
            WHERE seq IS NULL OR seq <= 0
            ORDER BY created_at ASC, id ASC
          ) s
        )
        UPDATE ${this.proposalsTable} t
        SET seq = ordered.next_seq
        FROM ordered
        WHERE t.id = ordered.id
      `);
      await tx.query(`
        ALTER TABLE ${this.proposalsTable}
          ALTER COLUMN seq SET DEFAULT nextval('${this.proposalsSeq}'),
          ALTER COLUMN seq SET NOT NULL
      `);
      await tx.query(`
        SELECT setval(
          '${this.proposalsSeq}',
          GREATEST(COALESCE((SELECT MAX(seq) FROM ${this.proposalsTable}), 0), 1),
          (SELECT COUNT(*) > 0 FROM ${this.proposalsTable})
        )
      `);
      await tx.query(`
        UPDATE ${this.proposalsTable}
        SET failure_count = 1
        WHERE status = 'failed' AND COALESCE(failure_count, 0) = 0
      `);
      await tx.query(`
        UPDATE ${this.proposalsTable}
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
              FROM ${this.proposalsTable}
              WHERE status IN ('reminded', 'snoozed', 'executing')
            ) ranked
            WHERE rn = 1
          )
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_succession_proposals_session_status
          ON ${this.proposalsTable}(session_id, status, updated_at DESC)
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_succession_proposals_status_due
          ON ${this.proposalsTable}(status, auto_execute_at ASC)
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_succession_proposals_order
          ON ${this.proposalsTable}(created_at DESC, seq DESC)
      `);
      await tx.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_succession_proposals_one_active_per_session
          ON ${this.proposalsTable}(session_id)
          WHERE status IN ('reminded', 'snoozed', 'executing')
      `);
    });
  }

  async close(): Promise<void> {
    // Pool lifecycle is owned by the Hub.
  }

  private async insertProposalWithExecutor(
    exec: PluginSqlExecutor,
    input: CreateProposalInput,
  ): Promise<SuccessionProposal> {
    const now = input.createdAt ?? new Date().toISOString();
    const res = await exec.query<ProposalRow>(
      `INSERT INTO ${this.proposalsTable} (
         id, session_id, group_id, group_title, owner_id, status, reason,
         profile_id, profile_mode, calibration_status,
         triggered_reasons_json, health_snapshot_json, reminded_at, auto_execute_at,
         execution_request_id, failure_count, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'reminded', $6, $7, $8, $9, $10, $11, $12, $13, $14, 0, $15, $16)
       RETURNING *`,
      [
        input.id,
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
      ],
    );
    return mapProposalRow(res.rows[0]!);
  }

  async getPolicy(): Promise<SuccessionPolicy> {
    const res = await this.db.query<{ id: number; policy_json: string; updated_at: string }>(
      `SELECT id, policy_json, updated_at FROM ${this.policyTable} WHERE id = 1`,
    );
    const row = res.rows[0];
    if (!row) return defaultSuccessionPolicy();
    let parsed: Partial<SuccessionPolicy> = {};
    try {
      parsed = JSON.parse(row.policy_json) as Partial<SuccessionPolicy>;
    } catch {
      parsed = {};
    }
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

  async updatePolicy(patch: SuccessionPolicyPatch): Promise<SuccessionPolicy> {
    const now = new Date().toISOString();
    const current = await this.getPolicy();
    const next = mergePolicyPatch(current, patch, now);
    await this.db.query(
      `INSERT INTO ${this.policyTable} (id, policy_json, updated_at)
       VALUES (1, $1, $2)
       ON CONFLICT(id) DO UPDATE SET
         policy_json = EXCLUDED.policy_json,
         updated_at = EXCLUDED.updated_at`,
      [JSON.stringify(next), now],
    );
    return next;
  }

  async getProposal(id: string): Promise<SuccessionProposal | undefined> {
    const res = await this.db.query<ProposalRow>(
      `SELECT * FROM ${this.proposalsTable} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
  }

  async getActiveProposalForSession(sessionId: string): Promise<SuccessionProposal | undefined> {
    const res = await this.db.query<ProposalRow>(
      `SELECT * FROM ${this.proposalsTable}
       WHERE session_id = $1 AND status IN ('reminded', 'snoozed', 'executing')
       ORDER BY updated_at DESC, seq DESC
       LIMIT 1`,
      [sessionId],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
  }

  async listProposals(filter: ListProposalsFilter = {}): Promise<SuccessionProposal[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.sessionId) {
      params.push(filter.sessionId);
      clauses.push(`session_id = $${params.length}`);
    }
    if (filter.groupId) {
      params.push(filter.groupId);
      clauses.push(`group_id = $${params.length}`);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      params.push([...filter.statuses]);
      clauses.push(`status = ANY($${params.length}::text[])`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const res = await this.db.query<ProposalRow>(
      `SELECT * FROM ${this.proposalsTable}
       ${where}
       ORDER BY created_at DESC, seq DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapProposalRow);
  }

  async createProposal(input: CreateProposalInput): Promise<SuccessionProposal> {
    return this.insertProposalWithExecutor(this.db, input);
  }

  async createAutoProposalIfEligible(
    input: CreateProposalInput,
    options: CreateAutoProposalOptions,
  ): Promise<CreateAutoProposalResult> {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.sessionId]);

      const activeRes = await tx.query<ProposalRow>(
        `SELECT * FROM ${this.proposalsTable}
         WHERE session_id = $1 AND status IN ('reminded', 'snoozed', 'executing')
         ORDER BY updated_at DESC, seq DESC
         LIMIT 1`,
        [input.sessionId],
      );
      if (activeRes.rows[0]) {
        return { status: 'active_exists', proposal: mapProposalRow(activeRes.rows[0]) };
      }

      const skippedRes = await tx.query<{ found: number }>(
        `SELECT 1 AS found FROM ${this.proposalsTable}
         WHERE session_id = $1 AND status = 'skipped'
         LIMIT 1`,
        [input.sessionId],
      );
      if (skippedRes.rows.length > 0) {
        return { status: 'skipped_recently' };
      }

      const lookback = Math.max(1, Math.min(200, options.lookbackLimit ?? 20));
      const recentRes = await tx.query<ProposalRow>(
        `SELECT * FROM ${this.proposalsTable}
         WHERE session_id = $1
         ORDER BY created_at DESC, seq DESC
         LIMIT $2`,
        [input.sessionId, lookback],
      );
      const recent = recentRes.rows.map(mapProposalRow);
      if (options.isBackoffActive(recent, options.nowMs)) {
        return { status: 'backoff_active' };
      }

      // P0-A: If the latest failed proposal already persisted a created successor (toSessionId),
      // reopen it in place (preserving id, executionRequestId, toSessionId, and failureCount)
      // instead of creating a new proposal that would trigger a second createSession!
      const latest = recent[0];
      if (latest && isResumableFailedProposal(latest)) {
        const now = input.createdAt ?? new Date().toISOString();
        const reopenedRes = await tx.query<ProposalRow>(
          `UPDATE ${this.proposalsTable}
           SET status = 'reminded',
               profile_id = $1,
               profile_mode = $2,
               calibration_status = $3,
               triggered_reasons_json = $4,
               health_snapshot_json = $5,
               reminded_at = $6,
               auto_execute_at = $7,
               snoozed_until = NULL,
               updated_at = $8,
               completed_at = NULL
           WHERE id = $9 AND status = 'failed'
           RETURNING *`,
          [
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
          ],
        );
        if (reopenedRes.rows[0]) {
          return { status: 'created', proposal: mapProposalRow(reopenedRes.rows[0]) };
        }
      }

      return { status: 'created', proposal: await this.insertProposalWithExecutor(tx, input) };
    });
  }

  async updateProposal(
    id: string,
    patch: UpdateProposalPatch,
  ): Promise<SuccessionProposal | undefined> {
    const existing = await this.getProposal(id);
    if (!existing) return undefined;
    const now = patch.updatedAt ?? new Date().toISOString();
    const res = await this.db.query<ProposalRow>(
      `UPDATE ${this.proposalsTable}
       SET status = $1,
           profile_id = $2,
           profile_mode = $3,
           calibration_status = $4,
           auto_execute_at = $5,
           snoozed_until = $6,
           triggered_reasons_json = $7,
           health_snapshot_json = $8,
           to_session_id = $9,
           distilled = $10,
           distill_status = $11,
           degraded_reason = $12,
           fallback_summary_used = $13,
           transferred_work_count = $14,
           rebound_directory_count = $15,
           verification_receipt_json = $16,
           error_code = $17,
           error_message = $18,
           failure_count = $19,
           updated_at = $20,
           completed_at = $21
       WHERE id = $22
       RETURNING *`,
      [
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
        patch.distilled !== undefined ? patch.distilled : (existing.distilled ?? null),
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
            : (existing.fallbackSummaryUsed ?? null),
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
      ],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
  }

  async claimProposalForExecution(
    id: string,
    expectedStatuses: readonly SuccessionProposalStatus[],
    options?: ClaimProposalOptions,
  ): Promise<SuccessionProposal | undefined> {
    if (expectedStatuses.length === 0) return undefined;
    const now = options?.nowIso ?? new Date().toISOString();
    const resetReqId = options?.resetExecutionRequestId ?? null;
    const expectedReqId = options?.expectedExecutionRequestId ?? null;
    try {
      const res = await this.db.query<ProposalRow>(
        `UPDATE ${this.proposalsTable} AS target
         SET status = 'executing',
             execution_request_id = CASE
               WHEN target.status = 'failed'
                 AND target.to_session_id IS NULL
                 AND COALESCE(target.error_code, '') <> 'delivery_unknown'
                 AND $1::text IS NOT NULL
               THEN $1::text
               ELSE target.execution_request_id
             END,
             updated_at = $2
         WHERE target.id = $3
           AND target.status = ANY($4::text[])
           AND (
             target.status <> 'skipped'
             OR target.to_session_id IS NOT NULL
             OR COALESCE(target.error_code, '') = 'delivery_unknown'
           )
           AND ${latestProposalNotExistsSql(this.proposalsTable, 'target')}
           AND ($5::text IS NULL OR target.execution_request_id = $5::text)
         RETURNING *`,
        [resetReqId, now, id, [...expectedStatuses], expectedReqId],
      );
      return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
    } catch (error) {
      if (isActiveProposalUniqueViolation(error)) return undefined;
      throw error;
    }
  }

  async snoozeProposal(
    id: string,
    input: { snoozedUntil: string; nowIso?: string },
  ): Promise<SuccessionProposal | undefined> {
    const now = input.nowIso ?? new Date().toISOString();
    try {
      const res = await this.db.query<ProposalRow>(
        `UPDATE ${this.proposalsTable} AS target
         SET status = 'snoozed',
             snoozed_until = $1,
             auto_execute_at = CASE WHEN target.auto_execute_at IS NOT NULL THEN $1 ELSE NULL END,
             updated_at = $2
         WHERE target.id = $3
           AND target.status IN ('reminded', 'snoozed')
           AND ${latestProposalNotExistsSql(this.proposalsTable, 'target')}
         RETURNING *`,
        [input.snoozedUntil, now, id],
      );
      return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
    } catch (error) {
      if (isActiveProposalUniqueViolation(error)) return undefined;
      throw error;
    }
  }

  async skipProposal(
    id: string,
    input?: { nowIso?: string },
  ): Promise<SuccessionProposal | undefined> {
    const now = input?.nowIso ?? new Date().toISOString();
    const res = await this.db.query<ProposalRow>(
      `UPDATE ${this.proposalsTable} AS target
       SET status = 'skipped',
           updated_at = $1,
           completed_at = COALESCE(target.completed_at, $1)
       WHERE target.id = $2
         AND target.status IN ('reminded', 'snoozed', 'failed', 'skipped')
         AND ${latestProposalNotExistsSql(this.proposalsTable, 'target')}
       RETURNING *`,
      [now, id],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
  }
}
