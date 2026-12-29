import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionSuccessionDistillStatus } from '@ai-pier/core/plugin';
import {
  DEFAULT_SUCCESSION_THRESHOLDS,
  cloneDefaultProfiles,
  cloneGroupOverrides,
  defaultSuccessionPolicy,
  type SuccessionCalibrationStatus,
  type SuccessionPolicy,
  type SuccessionPolicyPatch,
  type SuccessionProfileMode,
  type SuccessionProposal,
  type SuccessionProposalStatus,
} from './model.ts';
import type {
  ClaimProposalOptions,
  CreateProposalInput,
  ListProposalsFilter,
  SuccessionStoreLike,
  UpdateProposalPatch,
} from './store-types.ts';

interface PolicyRow {
  id: number;
  policy_json: string;
  updated_at: string;
}

export type ProposalRow = {
  id: string;
  session_id: string;
  group_id: string;
  group_title: string;
  owner_id: string | null;
  status: string;
  reason: string;
  profile_id?: string | null;
  profile_mode?: string | null;
  calibration_status?: string | null;
  triggered_reasons_json: string;
  health_snapshot_json: string | null;
  reminded_at: string;
  auto_execute_at: string | null;
  snoozed_until: string | null;
  execution_request_id: string;
  to_session_id: string | null;
  distilled: number | null;
  distill_status?: string | null;
  degraded_reason?: string | null;
  fallback_summary_used?: number | boolean | null;
  transferred_work_count: number | null;
  rebound_directory_count: number | null;
  verification_receipt_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export function resolveSuccessionDataDir(stateDir: string): string {
  return join(stateDir, 'plugins', 'succession');
}

export function successionDatabaseFile(stateDir: string): string {
  return join(resolveSuccessionDataDir(stateDir), 'succession.sqlite');
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mergePolicyPatch(
  current: SuccessionPolicy,
  patch: SuccessionPolicyPatch,
  nowIso: string,
): SuccessionPolicy {
  return {
    autoEnabled: patch.autoEnabled ?? current.autoEnabled,
    graceMinutes: patch.graceMinutes ?? current.graceMinutes,
    quietWindowMinutes: patch.quietWindowMinutes ?? current.quietWindowMinutes,
    distillBeforeCutover: patch.distillBeforeCutover ?? current.distillBeforeCutover,
    distillTimeoutMs: patch.distillTimeoutMs ?? current.distillTimeoutMs,
    snoozeDefaultMinutes: patch.snoozeDefaultMinutes ?? current.snoozeDefaultMinutes,
    exemptGroupIds: patch.exemptGroupIds
      ? [...new Set(patch.exemptGroupIds.map((g) => g.trim()).filter(Boolean))]
      : [...current.exemptGroupIds],
    thresholds: {
      ...DEFAULT_SUCCESSION_THRESHOLDS,
      ...current.thresholds,
      ...(patch.thresholds ?? {}),
    },
    profiles: patch.profiles
      ? patch.profiles.map((p) => ({
          ...p,
          ...(p.thresholds && { thresholds: { ...p.thresholds } }),
        }))
      : current.profiles.length > 0
        ? current.profiles.map((p) => ({
            ...p,
            ...(p.thresholds && { thresholds: { ...p.thresholds } }),
          }))
        : cloneDefaultProfiles(),
    groupOverrides: patch.groupOverrides
      ? cloneGroupOverrides(patch.groupOverrides)
      : cloneGroupOverrides(current.groupOverrides),
    updatedAt: nowIso,
  };
}

export function mapProposalRow(row: ProposalRow): SuccessionProposal {
  return {
    id: row.id,
    sessionId: row.session_id,
    groupId: row.group_id,
    groupTitle: row.group_title,
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    status: row.status as SuccessionProposalStatus,
    reason: row.reason as SuccessionProposal['reason'],
    ...(row.profile_id ? { profileId: row.profile_id } : {}),
    ...(row.profile_mode ? { profileMode: row.profile_mode as SuccessionProfileMode } : {}),
    ...(row.calibration_status
      ? { calibrationStatus: row.calibration_status as SuccessionCalibrationStatus }
      : {}),
    triggeredReasons: parseJsonSafe<string[]>(row.triggered_reasons_json, []),
    ...(row.health_snapshot_json
      ? {
          healthSnapshot: parseJsonSafe<SuccessionProposal['healthSnapshot']>(
            row.health_snapshot_json,
            undefined,
          ),
        }
      : {}),
    remindedAt: row.reminded_at,
    autoExecuteAt: row.auto_execute_at ?? null,
    ...(row.snoozed_until ? { snoozedUntil: row.snoozed_until } : {}),
    executionRequestId: row.execution_request_id,
    ...(row.to_session_id ? { toSessionId: row.to_session_id } : {}),
    ...(row.distilled !== null && row.distilled !== undefined
      ? { distilled: Boolean(row.distilled) }
      : {}),
    ...(row.distill_status
      ? { distillStatus: row.distill_status as SessionSuccessionDistillStatus }
      : {}),
    ...(row.degraded_reason ? { degradedReason: row.degraded_reason } : {}),
    ...(row.fallback_summary_used !== null && row.fallback_summary_used !== undefined
      ? { fallbackSummaryUsed: Boolean(row.fallback_summary_used) }
      : {}),
    ...(row.transferred_work_count !== null && row.transferred_work_count !== undefined
      ? { transferredWorkCount: Number(row.transferred_work_count) }
      : {}),
    ...(row.rebound_directory_count !== null && row.rebound_directory_count !== undefined
      ? { reboundDirectoryCount: Number(row.rebound_directory_count) }
      : {}),
    ...(row.verification_receipt_json
      ? {
          verificationReceipt: parseJsonSafe<SuccessionProposal['verificationReceipt']>(
            row.verification_receipt_json,
            undefined,
          ),
        }
      : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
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
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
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
         ORDER BY updated_at DESC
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
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as ProposalRow[];
    return rows.map(mapProposalRow);
  }

  createProposal(input: CreateProposalInput): SuccessionProposal {
    const now = input.createdAt ?? new Date().toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO succession_proposals (
           id, session_id, group_id, group_title, owner_id, status, reason,
           profile_id, profile_mode, calibration_status,
           triggered_reasons_json, health_snapshot_json, reminded_at, auto_execute_at,
           execution_request_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'reminded', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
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
      ) as unknown as ProposalRow;
    return mapProposalRow(row);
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
    const row = options?.resetExecutionRequestId
      ? (this.db
          .prepare(
            `UPDATE succession_proposals
             SET status = 'executing', execution_request_id = ?, updated_at = ?
             WHERE id = ? AND status IN (${placeholders})
             RETURNING *`,
          )
          .get(options.resetExecutionRequestId, now, id, ...expectedStatuses) as unknown as
          | ProposalRow
          | undefined)
      : (this.db
          .prepare(
            `UPDATE succession_proposals
             SET status = 'executing', updated_at = ?
             WHERE id = ? AND status IN (${placeholders})
             RETURNING *`,
          )
          .get(now, id, ...expectedStatuses) as unknown as ProposalRow | undefined);
    return row ? mapProposalRow(row) : undefined;
  }
}
