import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  SessionHealthSnapshot,
  SessionSuccessionDistillStatus,
  SessionSuccessionTargetOverride,
  SessionSuccessionVerificationReceipt,
} from '@ai-pier/core/plugin';
import type { SuccessionProposal, SuccessionProposalStatus } from './model.ts';
import { isManuallyResumableProposal } from './store-helpers.ts';
import type { SuccessionStoreLike } from './store-types.ts';

function extractCreatedSessionId(error: unknown): string | undefined {
  if (!(error instanceof PierError) || !error.details || typeof error.details !== 'object') {
    return undefined;
  }
  const raw = (error.details as Record<string, unknown>).createdSessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Strictly trust ONLY the authoritative `creationConfirmedFailed: true` fact attached
 * by the succession adapter after verifying SendJournal reconciled the create op as `failed`.
 * Never infer creation failure from non-authoritative 4xx/404 errors (e.g. archived matter).
 */
function isCreationConfirmedFailed(error: unknown, rawErrorCode: string): boolean {
  if (rawErrorCode === 'delivery_unknown') return false;
  return Boolean(
    error instanceof PierError &&
    error.details &&
    typeof error.details === 'object' &&
    (error.details as Record<string, unknown>).creationConfirmedFailed === true,
  );
}

export async function verifySuccessionSafe(
  host: PierPluginServerHost,
  fromSessionId: string,
  toSessionId: string,
  groupId: string,
  distillStatus?: SessionSuccessionDistillStatus,
  degradedReason?: string,
): Promise<SessionSuccessionVerificationReceipt | undefined> {
  try {
    const receipt = await host.verifySessionSuccession?.({
      fromSessionId,
      toSessionId,
      groupId,
      ...(distillStatus && { distillStatus }),
      ...(degradedReason && { degradedReason }),
    });
    if (!receipt) return undefined;
    return {
      ...receipt,
      ...(distillStatus && !receipt.distillStatus && { distillStatus }),
      ...(degradedReason && !receipt.degradedReason && { degradedReason }),
    };
  } catch (error) {
    host.log('warn', 'pier.succession.verify_failed', {
      fromSessionId,
      toSessionId,
      code: error instanceof PierError ? error.code : 'verify_failed',
    });
    return undefined;
  }
}

export interface ExecuteProposalDeps {
  store: SuccessionStoreLike;
  host: PierPluginServerHost;
  now: () => number;
  executingIds: Set<string>;
  armNextTimer: () => Promise<void>;
}

export interface ExecuteProposalOptions {
  note?: string;
  distillBeforeCutover: boolean;
  distillTimeoutMs: number;
  targetOverride?: SessionSuccessionTargetOverride;
  request?: unknown;
}

export async function executeSuccessionProposal(
  deps: ExecuteProposalDeps,
  proposal: SuccessionProposal,
  opts: ExecuteProposalOptions,
): Promise<SuccessionProposal> {
  const { store, host, now, executingIds, armNextTimer } = deps;
  if (executingIds.has(proposal.id)) {
    return (await store.getProposal(proposal.id)) ?? proposal;
  }
  if (proposal.status === 'skipped' || proposal.status === 'failed') {
    if (proposal.status === 'skipped' && !isManuallyResumableProposal(proposal)) {
      throw new PierError('invalid_proposal_state', '已跳过的普通换代提案无法直接执行。', 409);
    }
    const [latest] = await store.listProposals({ sessionId: proposal.sessionId, limit: 1 });
    if (
      latest &&
      latest.id !== proposal.id &&
      (proposal.status === 'skipped' ||
        latest.status === 'reminded' ||
        latest.status === 'snoozed' ||
        latest.status === 'executing' ||
        isManuallyResumableProposal(latest))
    ) {
      throw new PierError(
        'invalid_proposal_state',
        '存在更新的活跃或未核销提案，无法执行历史提案。',
        409,
      );
    }
  }
  // CAS claim against both live DB status and the snapshot's executionRequestId:
  // - Stale 'reminded'/'snoozed' snapshots can NEVER claim a row that already transitioned to 'failed'.
  // - Manual resume of a 'skipped' proposal carrying an unsettled creation fact claims strictly 'skipped'
  //   without rotating executionRequestId.
  // - Explicit retries of a 'failed' proposal rotate executionRequestId in SQL ONLY when to_session_id IS NULL
  //   and error_code <> 'delivery_unknown'.
  const expectedStatuses: readonly SuccessionProposalStatus[] =
    proposal.status === 'failed'
      ? ['failed']
      : proposal.status === 'skipped'
        ? ['skipped']
        : ['reminded', 'snoozed'];
  const claimed = await store.claimProposalForExecution(proposal.id, expectedStatuses, {
    nowIso: new Date(now()).toISOString(),
    expectedExecutionRequestId: proposal.executionRequestId,
    ...(proposal.status === 'failed' && { resetExecutionRequestId: randomUUID() }),
  });
  if (!claimed) {
    if (proposal.status === 'skipped' || proposal.status === 'failed') {
      const [latestAfterClaim] = await store.listProposals({
        sessionId: proposal.sessionId,
        limit: 1,
      });
      if (
        latestAfterClaim &&
        latestAfterClaim.id !== proposal.id &&
        (proposal.status === 'skipped' ||
          latestAfterClaim.status === 'reminded' ||
          latestAfterClaim.status === 'snoozed' ||
          latestAfterClaim.status === 'executing' ||
          isManuallyResumableProposal(latestAfterClaim))
      ) {
        throw new PierError(
          'invalid_proposal_state',
          '存在更新的活跃或未核销提案，无法执行历史提案。',
          409,
        );
      }
    }
    return (await store.getProposal(proposal.id)) ?? proposal;
  }

  executingIds.add(proposal.id);
  try {
    if (!host.executeSessionSuccession) {
      throw new PierError('succession_unavailable', '宿主未启用会话接班执行原语。', 501);
    }

    // Refresh health snapshot right before execution to capture latest externalInputObserved (logical OR).
    let freshHealth: SessionHealthSnapshot | undefined;
    try {
      freshHealth = await host.readSessionHealth?.(claimed.sessionId);
    } catch (error) {
      host.log('warn', 'pier.succession.pre_execute_health_failed', {
        proposalId: claimed.id,
        sessionId: claimed.sessionId,
        code: error instanceof PierError ? error.code : 'health_read_failed',
      });
    }
    const externalInputObserved =
      claimed.healthSnapshot?.externalInputObserved === true ||
      freshHealth?.externalInputObserved === true
        ? true
        : claimed.healthSnapshot?.externalInputObserved === false ||
            freshHealth?.externalInputObserved === false
          ? false
          : undefined;

    const result = await host.executeSessionSuccession({
      fromSessionId: claimed.sessionId,
      groupId: claimed.groupId,
      reason: claimed.reason,
      requestId: claimed.executionRequestId,
      distillBeforeCutover: opts.distillBeforeCutover,
      distillTimeoutMs: opts.distillTimeoutMs,
      ...(externalInputObserved !== undefined && { externalInputObserved }),
      ...(opts.note && { note: opts.note }),
      ...(opts.targetOverride && { targetOverride: opts.targetOverride }),
      ...(opts.request !== undefined && { request: opts.request }),
    });

    const receipt = await verifySuccessionSafe(
      host,
      result.fromSessionId,
      result.toSessionId,
      result.groupId,
      result.distillStatus,
      result.degradedReason,
    );

    const completedAt = new Date(now()).toISOString();
    const completed = await store.updateProposal(claimed.id, {
      status: 'completed',
      toSessionId: result.toSessionId,
      distilled: result.distilled,
      distillStatus: result.distillStatus ?? null,
      degradedReason: result.degradedReason ?? null,
      fallbackSummaryUsed:
        result.fallbackSummaryUsed !== undefined ? result.fallbackSummaryUsed : null,
      transferredWorkCount: result.transferredWorkCount,
      ...(result.reboundDirectoryCount !== undefined && {
        reboundDirectoryCount: result.reboundDirectoryCount,
      }),
      ...(receipt && { verificationReceipt: receipt }),
      errorCode: null,
      errorMessage: null,
      updatedAt: completedAt,
      completedAt,
    });

    host.emitPluginEvent({
      type: 'succession.completed',
      resourceId: claimed.id,
      sessionId: result.toSessionId,
      ...(claimed.ownerId && { ownerId: claimed.ownerId }),
      payload: {
        proposalId: claimed.id,
        fromSessionId: result.fromSessionId,
        toSessionId: result.toSessionId,
        groupId: result.groupId,
        distilled: result.distilled,
        ...(result.distillStatus && { distillStatus: result.distillStatus }),
        ...(result.degradedReason && { degradedReason: result.degradedReason }),
        ...(result.fallbackSummaryUsed !== undefined && {
          fallbackSummaryUsed: result.fallbackSummaryUsed,
        }),
        transferredWorkCount: result.transferredWorkCount,
        verifiedOk: receipt?.ok ?? true,
      },
    });
    host.notifyWorkspaceChange();
    await armNextTimer();
    return completed ?? claimed;
  } catch (error) {
    const rawErrorCode = error instanceof PierError ? error.code : 'succession_failed';
    const errorMessage = error instanceof Error ? error.message : String(error);
    const createdSessionId = extractCreatedSessionId(error) ?? claimed.toSessionId;
    // Keep `delivery_unknown` while creation outcome remains unconfirmed (e.g. transient 503/timeout),
    // but honor authoritative terminal creation failure (e.g. SendJournal reconciled `failed/create_unsupported`)
    // so subsequent retries can safely rotate executionRequestId and recover.
    const errorCode =
      !createdSessionId &&
      claimed.errorCode === 'delivery_unknown' &&
      !isCreationConfirmedFailed(error, rawErrorCode)
        ? 'delivery_unknown'
        : rawErrorCode;
    const prevCode = (claimed.errorCode ?? '').trim().toLowerCase();
    const nextCode = errorCode.trim().toLowerCase();
    const nextFailureCount =
      prevCode && prevCode === nextCode ? (claimed.failureCount ?? 0) + 1 : 1;
    const failedAt = new Date(now()).toISOString();
    const failed = await store.updateProposal(claimed.id, {
      status: 'failed',
      ...(createdSessionId && { toSessionId: createdSessionId }),
      errorCode,
      errorMessage,
      failureCount: nextFailureCount,
      updatedAt: failedAt,
      completedAt: failedAt,
    });
    host.log('warn', 'pier.succession.execute_failed', {
      proposalId: claimed.id,
      sessionId: claimed.sessionId,
      code: errorCode,
      failureCount: nextFailureCount,
    });
    host.notifyWorkspaceChange();
    return failed ?? claimed;
  } finally {
    executingIds.delete(proposal.id);
  }
}
