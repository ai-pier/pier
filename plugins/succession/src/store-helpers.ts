import { join } from 'node:path';
import type { SessionSuccessionDistillStatus } from '@ai-pier/core/plugin';
import {
  DEFAULT_SUCCESSION_THRESHOLDS,
  cloneDefaultProfiles,
  cloneGroupOverrides,
  type SuccessionCalibrationStatus,
  type SuccessionPolicy,
  type SuccessionPolicyPatch,
  type SuccessionProfileMode,
  type SuccessionProposal,
  type SuccessionProposalStatus,
} from './model.ts';

import type { UpdateProposalPatch } from './store-types.ts';

export type ProposalRow = {
  id: string;
  seq?: number | string | null;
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
  distilled: number | boolean | null;
  distill_status?: string | null;
  degraded_reason?: string | null;
  fallback_summary_used?: number | boolean | null;
  transferred_work_count: number | null;
  rebound_directory_count: number | null;
  verification_receipt_json: string | null;
  error_code: string | null;
  error_message: string | null;
  failure_count?: number | string | null;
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

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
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

/**
 * Single source of truth for whether a proposal carries an unsettled creation fact
 * that MUST preserve its `executionRequestId` (never create a sibling proposal or rotate ID):
 * - `toSessionId` is already persisted (successor was created; only handover remains), OR
 * - `errorCode === 'delivery_unknown'` (creation outcome is unconfirmed; retrying with
 *   a new requestId could create a duplicate successor).
 */
export function hasUnsettledCreationFact(
  proposal: Pick<SuccessionProposal, 'toSessionId' | 'errorCode'> | undefined,
): boolean {
  if (!proposal) return false;
  return Boolean(proposal.toSessionId) || proposal.errorCode === 'delivery_unknown';
}

/**
 * Automatic evaluation (after backoff expires) reopens only `failed` proposals carrying
 * an unsettled creation fact — respecting explicit user dismissal (`skipped`) on auto sweeps.
 */
export function isResumableFailedProposal(
  proposal: Pick<SuccessionProposal, 'status' | 'toSessionId' | 'errorCode'> | undefined,
): boolean {
  return Boolean(proposal && proposal.status === 'failed' && hasUnsettledCreationFact(proposal));
}

/**
 * Explicit manual trigger/retry (`triggerSessionSuccession`) MUST also resume `skipped`
 * (dismissed) proposals that still carry an unsettled creation fact, preventing dismiss ->
 * manual trigger from rotating `executionRequestId` and duplicating native session creation.
 */
export function isManuallyResumableProposal(
  proposal: Pick<SuccessionProposal, 'status' | 'toSessionId' | 'errorCode'> | undefined,
): boolean {
  if (!proposal) return false;
  if (proposal.status !== 'failed' && proposal.status !== 'skipped') return false;
  return hasUnsettledCreationFact(proposal);
}

/**
 * Detect unique-constraint collisions specifically on `idx_succession_proposals_one_active_per_session`
 * (SQLite errcode 2067 / PostgreSQL SQLSTATE 23505) so concurrent CAS/snooze racers convert cleanly
 * into CAS misses (`undefined`) instead of leaking raw database errors.
 */
export function isActiveProposalUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as {
    code?: unknown;
    errcode?: unknown;
    constraint?: unknown;
    message?: unknown;
  };
  const isPgUnique = rec.code === '23505';
  const isSqliteUnique = rec.errcode === 2067 || rec.code === 'ERR_SQLITE_CONSTRAINT_UNIQUE';
  if (!isPgUnique && !isSqliteUnique) return false;
  const constraint = typeof rec.constraint === 'string' ? rec.constraint : '';
  const message = typeof rec.message === 'string' ? rec.message : '';
  return (
    constraint.includes('idx_succession_proposals_one_active_per_session') ||
    message.includes('idx_succession_proposals_one_active_per_session') ||
    message.includes('succession_proposals.session_id')
  );
}

/**
 * Single source of truth for the correlated `NOT EXISTS` predicate asserting that
 * `targetAlias` is the latest proposal for its `session_id` by `(created_at, seq)`.
 */
export function latestProposalNotExistsSql(tableExpr: string, targetAlias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM ${tableExpr} AS newer
    WHERE newer.session_id = ${targetAlias}.session_id
      AND (
        newer.created_at > ${targetAlias}.created_at
        OR (newer.created_at = ${targetAlias}.created_at AND newer.seq > ${targetAlias}.seq)
      )
  )`;
}

/**
 * Clamp a new proposal timestamp monotonically against the latest persisted proposal
 * timestamp for the same session so `(created_at, seq)` is always strictly increasing
 * even under concurrent delayed callers or slight clock skew.
 */
export function clampMonotonicCreatedAt(
  candidateIso: string,
  latestCreatedAt: string | undefined,
): string {
  if (latestCreatedAt && candidateIso < latestCreatedAt) {
    return latestCreatedAt;
  }
  return candidateIso;
}

/**
 * Shared in-transaction pre-claim eligibility check used before healing strictly older
 * legacy zombie `reminded`/`snoozed` rows, guaranteeing SQLite and PostgreSQL evaluate
 * identical claim conditions.
 */
export function isClaimTargetEligible(
  row: Pick<ProposalRow, 'status' | 'to_session_id' | 'error_code' | 'execution_request_id'>,
  expectedStatuses: readonly SuccessionProposalStatus[],
  expectedExecutionRequestId: string | null,
): boolean {
  if (!expectedStatuses.includes(row.status as SuccessionProposalStatus)) return false;
  if (row.status === 'skipped' && !row.to_session_id && row.error_code !== 'delivery_unknown') {
    return false;
  }
  if (
    expectedExecutionRequestId !== null &&
    row.execution_request_id !== expectedExecutionRequestId
  ) {
    return false;
  }
  return true;
}

export interface ResolvedProposalUpdateFields {
  status: SuccessionProposalStatus;
  profileId: string | null;
  profileMode: SuccessionProfileMode | null;
  calibrationStatus: SuccessionCalibrationStatus | null;
  autoExecuteAt: string | null;
  snoozedUntil: string | null;
  triggeredReasonsJson: string;
  healthSnapshotJson: string | null;
  toSessionId: string | null;
  distilled: boolean | null;
  distillStatus: SessionSuccessionDistillStatus | null;
  degradedReason: string | null;
  fallbackSummaryUsed: boolean | null;
  transferredWorkCount: number | null;
  reboundDirectoryCount: number | null;
  verificationReceiptJson: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  failureCount: number;
  updatedAt: string;
  completedAt: string | null;
}

/**
 * Single source of truth for merging an `UpdateProposalPatch` onto a persisted
 * proposal row across SQLite and PostgreSQL stores.
 */
export function resolveProposalUpdateFields(
  existing: SuccessionProposal,
  patch: UpdateProposalPatch,
  fallbackNowIso: string,
): ResolvedProposalUpdateFields {
  return {
    status: patch.status ?? existing.status,
    profileId: patch.profileId ?? existing.profileId ?? null,
    profileMode: patch.profileMode ?? existing.profileMode ?? null,
    calibrationStatus: patch.calibrationStatus ?? existing.calibrationStatus ?? null,
    autoExecuteAt:
      patch.autoExecuteAt === null ? null : (patch.autoExecuteAt ?? existing.autoExecuteAt),
    snoozedUntil:
      patch.snoozedUntil === null ? null : (patch.snoozedUntil ?? existing.snoozedUntil ?? null),
    triggeredReasonsJson: JSON.stringify(patch.triggeredReasons ?? existing.triggeredReasons),
    healthSnapshotJson:
      patch.healthSnapshot !== undefined
        ? JSON.stringify(patch.healthSnapshot)
        : existing.healthSnapshot
          ? JSON.stringify(existing.healthSnapshot)
          : null,
    toSessionId: patch.toSessionId ?? existing.toSessionId ?? null,
    distilled: patch.distilled !== undefined ? patch.distilled : (existing.distilled ?? null),
    distillStatus:
      patch.distillStatus === null ? null : (patch.distillStatus ?? existing.distillStatus ?? null),
    degradedReason:
      patch.degradedReason === null
        ? null
        : (patch.degradedReason ?? existing.degradedReason ?? null),
    fallbackSummaryUsed:
      patch.fallbackSummaryUsed === null
        ? null
        : patch.fallbackSummaryUsed !== undefined
          ? patch.fallbackSummaryUsed
          : (existing.fallbackSummaryUsed ?? null),
    transferredWorkCount: patch.transferredWorkCount ?? existing.transferredWorkCount ?? null,
    reboundDirectoryCount: patch.reboundDirectoryCount ?? existing.reboundDirectoryCount ?? null,
    verificationReceiptJson:
      patch.verificationReceipt !== undefined
        ? JSON.stringify(patch.verificationReceipt)
        : existing.verificationReceipt
          ? JSON.stringify(existing.verificationReceipt)
          : null,
    errorCode: patch.errorCode === null ? null : (patch.errorCode ?? existing.errorCode ?? null),
    errorMessage:
      patch.errorMessage === null ? null : (patch.errorMessage ?? existing.errorMessage ?? null),
    failureCount: patch.failureCount ?? existing.failureCount ?? 0,
    updatedAt: patch.updatedAt ?? fallbackNowIso,
    completedAt:
      patch.completedAt === null ? null : (patch.completedAt ?? existing.completedAt ?? null),
  };
}

export function mapProposalRow(row: ProposalRow): SuccessionProposal {
  const failureCount =
    row.failure_count !== null && row.failure_count !== undefined
      ? Number(row.failure_count)
      : undefined;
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
    ...(failureCount !== undefined && failureCount > 0 ? { failureCount } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}
