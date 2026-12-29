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
  updatedAt?: string;
  completedAt?: string | null;
}

export interface ClaimProposalOptions {
  nowIso?: string;
  resetExecutionRequestId?: string;
}

export interface SuccessionStoreLike {
  init?(): MaybePromise<void>;
  close(): MaybePromise<void>;
  getPolicy(): MaybePromise<SuccessionPolicy>;
  updatePolicy(patch: SuccessionPolicyPatch): MaybePromise<SuccessionPolicy>;
  getProposal(id: string): MaybePromise<SuccessionProposal | undefined>;
  getActiveProposalForSession(sessionId: string): MaybePromise<SuccessionProposal | undefined>;
  listProposals(filter?: ListProposalsFilter): MaybePromise<SuccessionProposal[]>;
  createProposal(input: CreateProposalInput): MaybePromise<SuccessionProposal>;
  updateProposal(
    id: string,
    patch: UpdateProposalPatch,
  ): MaybePromise<SuccessionProposal | undefined>;
  /** Atomically transition a proposal from expected statuses into 'executing' for single-flight safety. */
  claimProposalForExecution(
    id: string,
    expectedStatuses: readonly SuccessionProposalStatus[],
    options?: ClaimProposalOptions,
  ): MaybePromise<SuccessionProposal | undefined>;
}
