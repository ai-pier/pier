import type { SessionSuccessionDistillStatus } from '@ai-pier/core/plugin';
import type {
  SuccessionCalibrationStatus,
  SuccessionPolicy,
  SuccessionPolicyPatch,
  SuccessionProfileMode,
  SuccessionProposal,
  SuccessionProposalStatus,
} from './model.ts';

export type MaybePromise<T> = T | Promise<T>;

export interface ListProposalsFilter {
  sessionId?: string;
  groupId?: string;
  statuses?: readonly SuccessionProposalStatus[];
  limit?: number;
}

export interface CreateProposalInput {
  id: string;
  sessionId: string;
  groupId: string;
  groupTitle: string;
  ownerId?: string;
  reason: SuccessionProposal['reason'];
  profileId?: string;
  profileMode?: SuccessionProfileMode;
  calibrationStatus?: SuccessionCalibrationStatus;
  triggeredReasons: string[];
  healthSnapshot?: SuccessionProposal['healthSnapshot'];
  remindedAt: string;
  autoExecuteAt: string | null;
  executionRequestId: string;
  createdAt?: string;
}

export interface UpdateProposalPatch {
  status?: SuccessionProposalStatus;
  profileId?: string;
  profileMode?: SuccessionProfileMode;
  calibrationStatus?: SuccessionCalibrationStatus;
  autoExecuteAt?: string | null;
  snoozedUntil?: string | null;
  triggeredReasons?: string[];
  healthSnapshot?: SuccessionProposal['healthSnapshot'];
  toSessionId?: string;
  distilled?: boolean;
  distillStatus?: SessionSuccessionDistillStatus | null;
  degradedReason?: string | null;
  fallbackSummaryUsed?: boolean | null;
  transferredWorkCount?: number;
  reboundDirectoryCount?: number;
  verificationReceipt?: SuccessionProposal['verificationReceipt'];
  errorCode?: string | null;
  errorMessage?: string | null;
  failureCount?: number;
  updatedAt?: string;
  completedAt?: string | null;
}

export interface ClaimProposalOptions {
  nowIso?: string;
  /** CAS guard: only claim if the DB row's current execution_request_id matches. */
  expectedExecutionRequestId?: string;
  /** Rotates execution_request_id atomically ONLY when DB row is `failed` with `to_session_id IS NULL`. */
  resetExecutionRequestId?: string;
}

export interface CreateAutoProposalOptions {
  nowMs: number;
  lookbackLimit?: number;
  isBackoffActive: (recentProposals: readonly SuccessionProposal[], nowMs: number) => boolean;
  /** Optional clock callback evaluated inside the serialized store transaction. */
  resolveNowIso?: () => string;
}

export interface CreateManualProposalOptions {
  /** Optional clock callback evaluated inside the serialized store transaction. */
  resolveNowIso?: () => string;
}

export interface CreateManualProposalResult {
  proposal: SuccessionProposal;
  reused: boolean;
}

export interface ReopenExpiredSnoozedPatch {
  profileId?: string;
  profileMode?: SuccessionProfileMode;
  calibrationStatus?: SuccessionCalibrationStatus;
  autoExecuteAt?: string | null;
  triggeredReasons?: string[];
  healthSnapshot?: SuccessionProposal['healthSnapshot'];
}

export type CreateAutoProposalResult =
  | { status: 'created'; proposal: SuccessionProposal }
  | { status: 'active_exists'; proposal: SuccessionProposal }
  | { status: 'already_completed'; proposal: SuccessionProposal }
  | { status: 'skipped_recently' }
  | { status: 'backoff_active' }
  | { status: 'reopen_missed' };

export interface SuccessionStoreLike {
  init?(): MaybePromise<void>;
  close(): MaybePromise<void>;
  getPolicy(): MaybePromise<SuccessionPolicy>;
  updatePolicy(patch: SuccessionPolicyPatch): MaybePromise<SuccessionPolicy>;
  getProposal(id: string): MaybePromise<SuccessionProposal | undefined>;
  getActiveProposalForSession(sessionId: string): MaybePromise<SuccessionProposal | undefined>;
  listProposals(filter?: ListProposalsFilter): MaybePromise<SuccessionProposal[]>;
  createProposal(input: CreateProposalInput): MaybePromise<SuccessionProposal>;
  /**
   * Atomically enforce single active proposal per session, completed guard, skip guard,
   * failure backoff, unsettled-creation reuse, and monotonic createdAt clamping inside a
   * serialized transaction.
   */
  createAutoProposalIfEligible(
    input: CreateProposalInput,
    options: CreateAutoProposalOptions,
  ): MaybePromise<CreateAutoProposalResult>;
  /**
   * Atomically create or reuse a manual succession proposal inside a serialized per-session
   * transaction: reuses any completed proposal, the latest active proposal, or latest
   * unsettled creation fact (failed/skipped with toSessionId or delivery_unknown), heals
   * strictly older zombie reminded/snoozed rows, and clamps createdAt monotonically before
   * inserting.
   */
  createOrReuseManualProposal(
    input: CreateProposalInput,
    options?: CreateManualProposalOptions,
  ): MaybePromise<CreateManualProposalResult>;
  updateProposal(
    id: string,
    patch: UpdateProposalPatch,
  ): MaybePromise<SuccessionProposal | undefined>;
  /** Atomically transition a proposal from expected statuses into 'executing' with CAS safety. */
  claimProposalForExecution(
    id: string,
    expectedStatuses: readonly SuccessionProposalStatus[],
    options?: ClaimProposalOptions,
  ): MaybePromise<SuccessionProposal | undefined>;
  /**
   * Atomically snooze a proposal ONLY when it is currently in ('reminded', 'snoozed')
   * AND is the latest proposal by (created_at, seq) for its session.
   */
  snoozeProposal(
    id: string,
    input: { snoozedUntil: string; nowIso?: string },
  ): MaybePromise<SuccessionProposal | undefined>;
  /**
   * Atomically mark a proposal as 'skipped' ONLY when it is currently in
   * ('reminded', 'snoozed', 'failed', 'skipped') AND is the latest proposal for its session.
   */
  skipProposal(
    id: string,
    input?: { nowIso?: string },
  ): MaybePromise<SuccessionProposal | undefined>;
  /**
   * Atomically reopen an expired `snoozed` proposal back to `reminded` inside the
   * per-session serialized lock ONLY when it is still `snoozed`, `snoozed_until <= nowIso`,
   * AND is the latest proposal by `(created_at, seq)` for its session.
   */
  reopenExpiredSnoozedProposal(
    id: string,
    sessionId: string,
    nowIso: string,
    patch?: ReopenExpiredSnoozedPatch,
  ): MaybePromise<SuccessionProposal | undefined>;
}
