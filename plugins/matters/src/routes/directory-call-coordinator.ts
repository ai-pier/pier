import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type Operation, type PeerMessageReplyMode, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import {
  directoryLimits,
  formatDirectoryCallEnvelope,
  type CallExternalCoordinatorResult,
  type DirectoryCallAudit,
  type DirectoryCallClaim,
  type ExternalCoordinatorEntry,
} from '../directory-model.ts';
import type { MattersStoreLike } from '../store-types.ts';

export interface DirectoryCallExecutionContext {
  entry: ExternalCoordinatorEntry;
  rawText: string;
  fromSessionId?: string;
  callerKey: string;
  replyMode: PeerMessageReplyMode;
  requestedRound: number;
  explicitRelayRound?: number;
  requestId: string;
  messagePreview: string;
  mergedTools?: string[];
  requestFingerprint: string;
  subject: PluginSubject;
  withPairRelayLock: <T>(sessionA: string, sessionB: string, fn: () => Promise<T>) => Promise<T>;
}

interface DispatchedDirectoryCallPayload {
  text: string;
  requestId: string;
  replyMode: PeerMessageReplyMode;
  fromSessionId?: string;
  settings?: { disallowedTools: string[] };
}

function parseDispatchedPayload(
  raw: string | undefined,
): DispatchedDirectoryCallPayload | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<DispatchedDirectoryCallPayload> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.text !== 'string' ||
      typeof parsed.requestId !== 'string' ||
      typeof parsed.replyMode !== 'string'
    ) {
      return undefined;
    }
    return {
      text: parsed.text,
      requestId: parsed.requestId,
      replyMode: parsed.replyMode,
      ...(typeof parsed.fromSessionId === 'string' && { fromSessionId: parsed.fromSessionId }),
      ...(parsed.settings &&
        Array.isArray(parsed.settings.disallowedTools) && {
          settings: {
            disallowedTools: parsed.settings.disallowedTools.filter(
              (item): item is string => typeof item === 'string',
            ),
          },
        }),
    };
  } catch (error) {
    console.debug?.(
      '[matters] ignoring malformed dispatched_payload_json on directory call claim:',
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

/**
 * Coordinates external coordinator directory call idempotency, atomic database-level
 * claim/settlement, strict delivery vs audit error separation, and SIGKILL crash recovery
 * backed by persisted host operation facts (`GET /api/operations/:requestId`).
 */
export function createDirectoryCallCoordinator(
  store: MattersStoreLike,
  host: PierPluginServerHost,
) {
  const instanceId = randomUUID();
  const activeClaims = new Set<string>();

  async function queryHostOperation(
    subject: PluginSubject,
    requestId: string,
  ): Promise<Operation | null> {
    try {
      return await host.requestAs<Operation>(subject, {
        origin: 'automation',
        method: 'GET',
        url: '/api/operations/' + encodeURIComponent(requestId),
      });
    } catch (error) {
      if (error instanceof PierError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  function matchesExistingCall(
    existing: DirectoryCallAudit,
    ctx: DirectoryCallExecutionContext,
  ): boolean {
    if (existing.requestFingerprint) {
      return existing.requestFingerprint === ctx.requestFingerprint;
    }
    return (
      existing.directoryId === ctx.entry.id &&
      existing.targetSessionId === ctx.entry.sessionId &&
      (existing.fromSessionId ?? undefined) === ctx.callerKey &&
      existing.replyMode === ctx.replyMode &&
      existing.messagePreview === ctx.messagePreview &&
      (ctx.explicitRelayRound === undefined || ctx.explicitRelayRound === existing.relayRound)
    );
  }

  async function replaySentCall(
    existing: DirectoryCallAudit,
    ctx: DirectoryCallExecutionContext,
  ): Promise<CallExternalCoordinatorResult> {
    // Prefer the persisted host operation receipt so directory config edits
    // (maxRelayRounds / name / defaultDisallowedTools) never break idempotent replay.
    const op = await queryHostOperation(ctx.subject, ctx.requestId);
    if (op?.state === 'completed' && op.receipt) {
      return { entry: ctx.entry, call: existing, receipt: op.receipt };
    }
    const replayEnvelope = formatDirectoryCallEnvelope({
      directoryName: existing.directoryName,
      relayRound: existing.relayRound,
      maxRelayRounds: ctx.entry.maxRelayRounds,
      replyMode: ctx.replyMode,
      text: ctx.rawText,
    });
    const receipt = await host.requestAs<Receipt>(ctx.subject, {
      origin: 'automation',
      method: 'POST',
      url: '/api/sessions/' + encodeURIComponent(existing.targetSessionId) + '/messages',
      payload: {
        text: replayEnvelope,
        requestId: ctx.requestId,
        replyMode: ctx.replyMode,
        ...(ctx.fromSessionId && { fromSessionId: ctx.fromSessionId }),
        ...(ctx.mergedTools?.length && { settings: { disallowedTools: ctx.mergedTools } }),
      },
    });
    return { entry: ctx.entry, call: existing, receipt };
  }

  async function executeOwnedClaim(
    ctx: DirectoryCallExecutionContext,
  ): Promise<CallExternalCoordinatorResult> {
    const {
      entry,
      rawText,
      fromSessionId,
      callerKey,
      replyMode,
      requestedRound,
      requestId,
      messagePreview,
      mergedTools,
      requestFingerprint,
      subject,
      withPairRelayLock,
    } = ctx;

    const baseAudit = {
      directoryId: entry.id,
      directoryName: entry.name,
      fromSessionId: callerKey,
      targetSessionId: entry.sessionId,
      requestId,
      replyMode,
      messagePreview,
      requestFingerprint,
    };

    activeClaims.add(requestId);
    let dispatched = false;
    let settled = false;
    try {
      // 1. Disabled entry check (fail closed)
      if (!entry.enabled) {
        await store.recordDirectoryCallAndSettleClaim({
          ...baseAudit,
          relayRound: requestedRound,
          status: 'failed',
          errorCode: 'directory_entry_disabled',
        });
        settled = true;
        throw new PierError('directory_entry_disabled', '该对外应答主控已停用，禁止呼叫。', 403);
      }

      // 2. Self-call loop prevention
      if (fromSessionId && fromSessionId === entry.sessionId) {
        await store.recordDirectoryCallAndSettleClaim({
          ...baseAudit,
          relayRound: requestedRound,
          status: 'blocked_loop',
          errorCode: 'self_call_denied',
        });
        settled = true;
        throw new PierError(
          'self_call_denied',
          '来源会话与目标对外主控相同，已拦截自呼叫死循环。',
          400,
        );
      }

      // 3. Serialized anti-loop window accounting + server-derived relay round + dispatch
      return await withPairRelayLock(callerKey, entry.sessionId, async () => {
        const sinceIso = new Date(Date.now() - directoryLimits.relayWindowMs).toISOString();
        const recentPairCount = await store.countRecentPairSentCalls(
          callerKey,
          entry.sessionId,
          sinceIso,
        );
        const effectiveRelayRound = Math.max(requestedRound, recentPairCount + 1);
        if (effectiveRelayRound > entry.maxRelayRounds) {
          await store.recordDirectoryCallAndSettleClaim({
            ...baseAudit,
            relayRound: effectiveRelayRound,
            status: 'blocked_loop',
            errorCode: 'relay_loop_limit',
          });
          settled = true;
          throw new PierError(
            'relay_loop_limit',
            `跨主控呼叫已达到防环上限（maxRelayRounds=${entry.maxRelayRounds}），已阻断本次投递。`,
            429,
          );
        }

        const envelopedText = formatDirectoryCallEnvelope({
          directoryName: entry.name,
          relayRound: effectiveRelayRound,
          maxRelayRounds: entry.maxRelayRounds,
          replyMode,
          text: rawText,
        });
        const dispatchPayload: DispatchedDirectoryCallPayload = {
          text: envelopedText,
          requestId,
          replyMode,
          ...(fromSessionId && { fromSessionId }),
          ...(mergedTools?.length && { settings: { disallowedTools: mergedTools } }),
        };

        await store.updateDirectoryCallClaimProgress({
          requestId,
          ownerInstanceId: instanceId,
          state: 'dispatching',
          relayRound: effectiveRelayRound,
          dispatchedPayloadJson: JSON.stringify(dispatchPayload),
        });

        // Strictly isolate delivery errors from post-delivery audit persistence errors:
        // only a delivery failure from POST /api/sessions/:id/messages may record status='failed'.
        let receipt: Receipt;
        try {
          dispatched = true;
          receipt = await host.requestAs<Receipt>(subject, {
            origin: 'automation',
            method: 'POST',
            url: '/api/sessions/' + encodeURIComponent(entry.sessionId) + '/messages',
            payload: dispatchPayload,
          });
        } catch (error) {
          if (error instanceof PierError && error.code === 'request_conflict') {
            const existing = await store.getDirectoryCallByRequestId(requestId);
            if (existing && existing.status === 'sent' && matchesExistingCall(existing, ctx)) {
              await store.releaseDirectoryCallClaim(requestId, instanceId);
              settled = true;
              return replaySentCall(existing, ctx);
            }
            // Host already settled this requestId for a different operation: atomically settle
            // the claim as failed/request_conflict so no dangling dispatching claim remains.
            await store.recordDirectoryCallAndSettleClaim({
              ...baseAudit,
              relayRound: effectiveRelayRound,
              status: 'failed',
              errorCode: 'request_conflict',
            });
            settled = true;
            throw error;
          }
          const errorCode = error instanceof PierError ? error.code : 'call_failed';
          await store.recordDirectoryCallAndSettleClaim({
            ...baseAudit,
            relayRound: effectiveRelayRound,
            status: 'failed',
            errorCode,
          });
          settled = true;
          throw error;
        }

        // Delivery already succeeded on the host: never catch DB audit errors into status='failed'
        // and never release the claim in finally so replay settles cleanly via host operation facts.
        await store.updateDirectoryCallClaimProgress({
          requestId,
          ownerInstanceId: instanceId,
          state: 'delivered',
          relayRound: effectiveRelayRound,
        });
        const call = await store.recordDirectoryCallAndSettleClaim({
          ...baseAudit,
          relayRound: effectiveRelayRound,
          status: 'sent',
        });
        settled = true;
        return { entry, call, receipt };
      });
    } finally {
      activeClaims.delete(requestId);
      if (!settled && !dispatched) {
        await store.releaseDirectoryCallClaim(requestId, instanceId);
      }
    }
  }

  async function recoverClaim(
    claim: DirectoryCallClaim,
    ctx: DirectoryCallExecutionContext,
  ): Promise<CallExternalCoordinatorResult> {
    activeClaims.add(ctx.requestId);
    let handedOffToExecute = false;
    try {
      const existingAudit = await store.getDirectoryCallByRequestId(ctx.requestId);
      if (existingAudit) {
        await store.releaseDirectoryCallClaim(ctx.requestId, instanceId);
        if (existingAudit.status === 'sent' && matchesExistingCall(existingAudit, ctx)) {
          return replaySentCall(existingAudit, ctx);
        }
        throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
      }

      // Inspect persisted host operation journal to distinguish crash-before-delivery (404)
      // from crash-after-delivery / post-delivery audit write error (completed/submitted/failed).
      let op = await queryHostOperation(ctx.subject, ctx.requestId);
      if (op && op.state === 'submitted') {
        const deadline = Date.now() + 5000;
        while (op && op.state === 'submitted' && Date.now() < deadline) {
          await delay(40);
          op = await queryHostOperation(ctx.subject, ctx.requestId);
        }
      }

      const settledRound = claim.relayRound ?? ctx.requestedRound;
      const baseAudit = {
        directoryId: claim.directoryId || ctx.entry.id,
        directoryName: claim.directoryName || ctx.entry.name,
        fromSessionId: claim.fromSessionId ?? ctx.callerKey,
        targetSessionId: claim.targetSessionId || ctx.entry.sessionId,
        requestId: ctx.requestId,
        relayRound: settledRound,
        replyMode: claim.replyMode || ctx.replyMode,
        messagePreview: claim.messagePreview || ctx.messagePreview,
        requestFingerprint: claim.requestFingerprint,
      };

      if (op === null) {
        // Host has no operation record: previous process died before delivery reached the journal.
        // Safely execute the owned claim once from scratch.
        handedOffToExecute = true;
        return await executeOwnedClaim(ctx);
      }

      if (op.state === 'completed') {
        // Verify that the completed host operation truly belongs to THIS directory call
        // (same target session AND exact idempotent payload digest) before settling 'sent'.
        // Use the persisted immutable dispatch payload snapshot from the claim when available
        // so directory config edits (maxRelayRounds / name / defaultDisallowedTools) during a
        // crash window never produce a false digest mismatch. Because GET /api/operations/:id
        // already proved the operation is completed, POST will NEVER re-dispatch a second turn.
        const targetSessionId = baseAudit.targetSessionId;
        if (op.sessionId && op.sessionId !== targetSessionId) {
          await store.recordDirectoryCallAndSettleClaim({
            ...baseAudit,
            status: 'failed',
            errorCode: 'request_conflict',
          });
          throw new PierError('request_conflict', '该请求标识已用于其他会话的操作。', 409);
        }
        const savedPayload = parseDispatchedPayload(claim.dispatchedPayloadJson);
        const verifyPayload: DispatchedDirectoryCallPayload = savedPayload ?? {
          text: formatDirectoryCallEnvelope({
            directoryName: baseAudit.directoryName,
            relayRound: baseAudit.relayRound,
            maxRelayRounds: ctx.entry.maxRelayRounds,
            replyMode: baseAudit.replyMode,
            text: ctx.rawText,
          }),
          requestId: ctx.requestId,
          replyMode: baseAudit.replyMode,
          ...(ctx.fromSessionId && { fromSessionId: ctx.fromSessionId }),
          ...(ctx.mergedTools?.length && { settings: { disallowedTools: ctx.mergedTools } }),
        };
        let receipt: Receipt;
        try {
          receipt = await host.requestAs<Receipt>(ctx.subject, {
            origin: 'automation',
            method: 'POST',
            url: '/api/sessions/' + encodeURIComponent(targetSessionId) + '/messages',
            payload: verifyPayload,
          });
        } catch (error) {
          if (error instanceof PierError && error.code === 'request_conflict') {
            await store.recordDirectoryCallAndSettleClaim({
              ...baseAudit,
              status: 'failed',
              errorCode: 'request_conflict',
            });
            throw error;
          }
          throw error;
        }
        const call = await store.recordDirectoryCallAndSettleClaim({
          ...baseAudit,
          status: 'sent',
        });
        return { entry: ctx.entry, call, receipt };
      }

      if (op.state === 'failed') {
        await store.recordDirectoryCallAndSettleClaim({
          ...baseAudit,
          status: 'failed',
          errorCode: op.error?.code ?? 'call_failed',
        });
        throw new PierError('request_conflict', '该请求标识对应的历史呼叫已失败。', 409);
      }

      throw new PierError(
        'delivery_unknown',
        '该请求标识对应的投递状态尚未确认，请核对原会话后重试。',
        409,
      );
    } finally {
      if (!handedOffToExecute) {
        activeClaims.delete(ctx.requestId);
      }
    }
  }

  async function execute(
    ctx: DirectoryCallExecutionContext,
  ): Promise<CallExternalCoordinatorResult> {
    const preExistingCall = await store.getDirectoryCallByRequestId(ctx.requestId);
    if (preExistingCall) {
      if (preExistingCall.status === 'sent' && matchesExistingCall(preExistingCall, ctx)) {
        return replaySentCall(preExistingCall, ctx);
      }
      throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
    }

    const claimResult = await store.claimDirectoryCall({
      requestId: ctx.requestId,
      directoryId: ctx.entry.id,
      directoryName: ctx.entry.name,
      fromSessionId: ctx.callerKey,
      targetSessionId: ctx.entry.sessionId,
      replyMode: ctx.replyMode,
      messagePreview: ctx.messagePreview,
      requestFingerprint: ctx.requestFingerprint,
      ownerInstanceId: instanceId,
      relayRound: ctx.requestedRound,
    });

    if (claimResult.claimed) {
      return executeOwnedClaim(ctx);
    }

    if (claimResult.existing.requestFingerprint !== ctx.requestFingerprint) {
      throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
    }

    // Same-fingerprint existing claim: either live in-flight on this instance, or an orphaned
    // claim from a SIGKILL crash / post-delivery audit write failure.
    const deadline = Date.now() + 5000;
    let currentClaim: DirectoryCallClaim | undefined = claimResult.existing;
    while (Date.now() < deadline) {
      const settledCall = await store.getDirectoryCallByRequestId(ctx.requestId);
      if (settledCall) {
        if (settledCall.status === 'sent' && matchesExistingCall(settledCall, ctx)) {
          return replaySentCall(settledCall, ctx);
        }
        throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
      }
      if (!currentClaim) {
        // Claim vanished without settling an audit (released pre-delivery); retry fresh claim.
        const retryClaim = await store.claimDirectoryCall({
          requestId: ctx.requestId,
          directoryId: ctx.entry.id,
          directoryName: ctx.entry.name,
          fromSessionId: ctx.callerKey,
          targetSessionId: ctx.entry.sessionId,
          replyMode: ctx.replyMode,
          messagePreview: ctx.messagePreview,
          requestFingerprint: ctx.requestFingerprint,
          ownerInstanceId: instanceId,
          relayRound: ctx.requestedRound,
        });
        if (retryClaim.claimed) return executeOwnedClaim(ctx);
        currentClaim = retryClaim.existing;
        continue;
      }

      const isLiveLocally =
        currentClaim.ownerInstanceId === instanceId && activeClaims.has(ctx.requestId);
      if (!isLiveLocally) {
        const isSelfOrphan = currentClaim.ownerInstanceId === instanceId;
        const claimUpdatedMs = Date.parse(currentClaim.updatedAt);
        const ageMs = Number.isFinite(claimUpdatedMs) ? Date.now() - claimUpdatedMs : 1000;
        const hostOp =
          isSelfOrphan || ageMs >= 100
            ? undefined
            : await queryHostOperation(ctx.subject, ctx.requestId);
        // Take over immediately if:
        // - it's an orphan left on this same instance (e.g. post-delivery DB audit failure),
        // - host operation already reached a terminal state (completed/failed), or
        // - foreign claim stayed un-dispatched past the brief 100ms concurrent-startup grace.
        const readyToTakeover =
          isSelfOrphan ||
          ageMs >= 100 ||
          (hostOp != null && (hostOp.state === 'completed' || hostOp.state === 'failed'));
        if (readyToTakeover) {
          const takenOver = await store.takeoverDirectoryCallClaim({
            requestId: ctx.requestId,
            expectedOwnerInstanceId: currentClaim.ownerInstanceId,
            expectedUpdatedAt: currentClaim.updatedAt,
            newOwnerInstanceId: instanceId,
          });
          if (takenOver) {
            return recoverClaim(takenOver, ctx);
          }
        }
      }

      await delay(20);
      currentClaim = await store.getDirectoryCallClaim(ctx.requestId);
    }

    throw new PierError('request_conflict', '该请求标识正在处理中，请稍后重试。', 409);
  }

  return { execute, instanceId };
}
