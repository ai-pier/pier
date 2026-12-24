import type { FastifyInstance } from 'fastify';
import {
  PierError,
  type Detail,
  type Operation,
  type Receipt,
  type TurnDelivery,
} from '@ai-pier/core';
import {
  matterLimits,
  normalizeCustomEscalationText,
  type DelegationInput,
  type ResolveDelegationEscalationInput,
} from '../model.ts';
import type { MatterRouteContext } from './context.ts';
import { delegationIdParams } from './schemas.ts';

type ResolveDecision = { optionIndex?: number; customText?: string };

function parseResolveDecision(body: ResolveDelegationEscalationInput): ResolveDecision {
  const hasOption = body.optionIndex !== undefined;
  const hasCustom = body.customText !== undefined;
  if (hasOption === hasCustom) {
    throw new PierError(
      'invalid_request',
      'optionIndex 与 customText 必须二选一：选择结构化方案或提交自定义拍板意见。',
      400,
    );
  }
  if (hasCustom) {
    return { customText: normalizeCustomEscalationText(body.customText) };
  }
  if (!Number.isInteger(body.optionIndex) || (body.optionIndex as number) < 0) {
    throw new PierError('invalid_request', '拍板选项索引无效。', 400);
  }
  return { optionIndex: body.optionIndex };
}

function resolveTargetDelivery(detail: Detail): {
  delivery?: TurnDelivery;
  queueIfBusy?: boolean;
} {
  if (detail.session.activity.state !== 'running') {
    return detail.queueable ? { queueIfBusy: true } : {};
  }
  const queueableTurnId = detail.queueableTurnId?.trim();
  if (queueableTurnId) {
    return { delivery: { mode: 'queue', turnId: queueableTurnId } };
  }
  const steerableTurnId = detail.steerableTurnId?.trim();
  if (steerableTurnId) {
    return { delivery: { mode: 'steer', turnId: steerableTurnId } };
  }
  if (detail.queueable) {
    return { delivery: { mode: 'queue' }, queueIfBusy: true };
  }
  throw new PierError(
    'send_in_progress',
    '目标会话当前正在运行，且该运行时暂不支持排队或运行中插话，请等待本轮结束或先点击中断后再拍板。',
    409,
  );
}

function isQueuedDelivery(
  receipt: Receipt | undefined,
  delivery: TurnDelivery | undefined,
): boolean {
  if (receipt?.turnStatus === 'failed' && !receipt?.queued && !receipt?.queuedId) return false;
  return Boolean(receipt?.queued || receipt?.queuedId || delivery?.mode === 'queue');
}

function buildResolvedChildInput(
  requestId: string,
  optionText: string,
  receipt: Receipt | undefined,
  delivery: TurnDelivery | undefined,
): DelegationInput | undefined {
  const queued = Boolean(receipt?.queued || receipt?.queuedId || delivery?.mode === 'queue');
  if (receipt?.turnStatus === 'failed' && !queued) {
    return undefined;
  }
  const mode: DelegationInput['delivery'] =
    delivery?.mode ?? (receipt?.queued || receipt?.queuedId ? 'queue' : 'start');
  const turnId = receipt?.turnId ?? (mode === 'steer' ? delivery?.turnId : undefined);
  return {
    requestId,
    state: 'delivered',
    delivery: mode,
    ...(turnId && { turnId }),
    ...(receipt?.queuedId && { queuedId: receipt.queuedId }),
    clientMessageId: receipt?.clientMessageId ?? requestId,
    textPreview: `人工拍板决定：${optionText}`.slice(0, 240),
  };
}

export function registerResolveRoute(
  api: FastifyInstance,
  {
    host,
    store,
    engine,
    assertMatterAccess,
    assertNoMatterGrant,
    supportsServerEscalationResolve,
    pendingClaimSeqBeforeSend,
  }: MatterRouteContext,
) {
  api.post<{
    Params: { delegationId: string };
    Body: ResolveDelegationEscalationInput;
  }>(
    '/matters/delegations/:delegationId/resolve',
    {
      schema: {
        params: delegationIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['requestId', 'escalationRevision', 'target'],
          properties: {
            requestId: { type: 'string', format: 'uuid' },
            escalationRevision: { type: 'integer', minimum: 0 },
            optionIndex: {
              type: 'integer',
              minimum: 0,
              maximum: matterLimits.maxEscalationOptions - 1,
            },
            customText: {
              type: 'string',
              maxLength: matterLimits.escalationCustomReplyChars,
            },
            target: { type: 'string', enum: ['child', 'supervisor'] },
          },
        },
      },
    },
    async (req, reply) => {
      assertNoMatterGrant(req);
      const existing = await store.requireDelegation(req.params.delegationId);
      await assertMatterAccess(req, 'write', await store.requireMatter(existing.matterId));
      if (!supportsServerEscalationResolve) {
        throw new PierError(
          'host_upgrade_required',
          '当前 Pier 宿主版本不支持服务端拍板，请升级 Pier 宿主后再试。',
          501,
        );
      }
      const subject = host.captureSubject(req);
      if (!subject) {
        throw new PierError('forbidden', '无权执行拍板操作。', 403);
      }
      const { requestId, escalationRevision, target } = req.body;
      const decision = parseResolveDecision(req.body);
      // Pre-fetch child title BEFORE acquiring the atomic claim so there is no async window
      // between claim acquisition and message delivery.
      let prefetchedChildTitle = '';
      if (
        target === 'supervisor' &&
        existing.status === 'needs-human' &&
        existing.escalationRevision === escalationRevision
      ) {
        try {
          const childDetail = await host.requestAs<Detail>(subject, {
            origin: 'automation',
            method: 'GET',
            url: '/api/sessions/' + encodeURIComponent(existing.childSessionId) + '?turns=1',
          });
          prefetchedChildTitle = childDetail.session.title?.trim() || '';
        } catch (error) {
          // Do not expose a child title when the caller cannot read that session.
          host.log('warn', 'pier.matters.child_title_unavailable', {
            requestId,
            code: error instanceof PierError ? error.code : 'session_unavailable',
          });
        }
      }
      const settle = async (
        decisionInput: ResolveDecision & {
          requestId: string;
          target: 'child' | 'supervisor';
          optionText: string;
        },
        receipt: Receipt | undefined,
        duplicate: boolean,
        delivery?: TurnDelivery,
      ) => {
        const savedSeq = pendingClaimSeqBeforeSend.get(decisionInput.requestId);
        const childInput =
          decisionInput.target === 'child'
            ? buildResolvedChildInput(
                decisionInput.requestId,
                decisionInput.optionText,
                receipt,
                delivery,
              )
            : undefined;
        const { delegation: resolved, settled } = await store.completeEscalationResolution(
          existing.id,
          {
            escalationRevision,
            requestId: decisionInput.requestId,
            target: decisionInput.target,
            optionIndex: decisionInput.optionIndex,
            customText: decisionInput.customText,
            optionText: decisionInput.optionText,
            ...(childInput && { childInput }),
          },
        );
        pendingClaimSeqBeforeSend.delete(decisionInput.requestId);
        if (settled) {
          if (decisionInput.target === 'child') {
            await engine.observeEscalationResolvedChild(
              resolved,
              receipt?.turnStatus,
              savedSeq ?? engine.sessionEventSequence(resolved.childSessionId),
              {
                queued: isQueuedDelivery(receipt, delivery),
                requestId: decisionInput.requestId,
                turnId: childInput?.turnId,
              },
            );
          }
          engine.armStallWatchdog();
          host.notifyWorkspaceChange();
        }
        return {
          delegation: await store.requireDelegation(resolved.id),
          receipt,
          ...(duplicate && { duplicate: true }),
        };
      };
      const replyUnknownClaim = (pendingClaim: {
        requestId: string;
        target: 'child' | 'supervisor';
        optionIndex?: number;
        customText?: string;
      }) =>
        reply.status(409).send({
          error: {
            code: 'delivery_unknown',
            message: `原拍板操作（${pendingClaim.requestId}）投递结果尚未确认，请先核对目标会话或稍后重试核对回执，系统不会自动重发。`,
          },
          requestId: pendingClaim.requestId,
          pendingClaim: {
            requestId: pendingClaim.requestId,
            escalationRevision,
            target: pendingClaim.target,
            ...(pendingClaim.optionIndex !== undefined && {
              optionIndex: pendingClaim.optionIndex,
            }),
            ...(pendingClaim.customText !== undefined && { customText: pendingClaim.customText }),
          },
        });
      const readOperation = (id: string) =>
        host.requestAs<Operation>(subject, {
          origin: 'automation',
          method: 'GET',
          url: '/api/operations/' + encodeURIComponent(id),
        });
      const inProgress = () =>
        new PierError(
          'escalation_resolve_in_progress',
          '已有拍板操作正在处理中，请勿重复提交。',
          409,
        );
      const claimDecision = () =>
        store.claimEscalationResolution(existing.id, {
          escalationRevision,
          requestId,
          target,
          ...decision,
        });
      let claim = await claimDecision();
      if (claim.kind === 'already_resolved') {
        return { delegation: claim.delegation, duplicate: true };
      }
      if (claim.kind === 'existing_claim') {
        const pending = claim.claim;
        let op: Operation | undefined;
        try {
          op = await readOperation(pending.requestId);
        } catch (err) {
          if (err instanceof PierError && err.code === 'operation_not_found') {
            throw inProgress();
          }
          if (err instanceof PierError && err.status === 403) {
            throw err;
          }
          throw new PierError(
            'escalation_resolve_in_progress',
            '已有拍板操作正在处理中，请稍后重试。',
            409,
          );
        }
        if (op.state === 'completed') {
          return settle(pending, op.receipt, true);
        }
        if (op.state === 'unknown') {
          return replyUnknownClaim(pending);
        }
        if (op.state === 'submitted') {
          throw inProgress();
        }
        // op.state === 'failed': confirmed failed -> release old claim and notify workspace.
        pendingClaimSeqBeforeSend.delete(pending.requestId);
        await store.releaseEscalationClaim(
          existing.id,
          escalationRevision,
          pending.requestId,
          pending.target,
          {
            optionIndex: pending.optionIndex,
            customText: pending.customText,
          },
        );
        host.notifyWorkspaceChange();
        if (requestId === pending.requestId) {
          throw new PierError(
            'escalation_resolve_failed',
            op.error?.message
              ? `原拍板操作已确认失败（${op.error.message}），已释放占位，请重新提交拍板意见。`
              : '原拍板操作已确认失败，已释放占位，请重新提交拍板意见。',
            409,
          );
        }
        claim = await claimDecision();
        if (claim.kind === 'already_resolved') {
          return { delegation: claim.delegation, duplicate: true };
        }
        if (claim.kind !== 'claimed') {
          throw inProgress();
        }
      }
      const targetSessionId =
        target === 'child' ? claim.delegation.childSessionId : claim.delegation.supervisorSessionId;
      const messageText =
        target === 'child'
          ? `人工拍板决定：${claim.optionText}`
          : `关于子任务「${prefetchedChildTitle || claim.delegation.childSessionId.slice(-12)}」的拍板决定：${claim.optionText}`;
      const seqBeforeSend =
        target === 'child' ? engine.sessionEventSequence(claim.delegation.childSessionId) : 0;
      if (target === 'child') {
        pendingClaimSeqBeforeSend.set(requestId, seqBeforeSend);
      }
      const releaseCurrentClaimSafely = async (phase: 'preflight' | 'delivery') => {
        pendingClaimSeqBeforeSend.delete(requestId);
        try {
          await store.releaseEscalationClaim(
            existing.id,
            escalationRevision,
            requestId,
            target,
            decision,
          );
          host.notifyWorkspaceChange();
        } catch (releaseError) {
          host.log('error', 'pier.matters.escalation_claim_release_failed', {
            requestId,
            delegationId: existing.id,
            phase,
            code: releaseError instanceof PierError ? releaseError.code : 'release_failed',
          });
        }
      };
      let delivery: TurnDelivery | undefined;
      let queueIfBusy = false;
      try {
        const targetDetail = await host.requestAs<Detail>(subject, {
          origin: 'automation',
          method: 'GET',
          url: '/api/sessions/' + encodeURIComponent(targetSessionId) + '?turns=1',
        });
        const resolvedDelivery = resolveTargetDelivery(targetDetail);
        delivery = resolvedDelivery.delivery;
        queueIfBusy = Boolean(resolvedDelivery.queueIfBusy);
      } catch (error) {
        await releaseCurrentClaimSafely('preflight');
        throw error;
      }
      let receipt: Receipt | undefined;
      try {
        receipt = await host.requestAs<Receipt>(subject, {
          origin: 'automation',
          senderKind: 'user',
          senderLabel: '人工拍板',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(targetSessionId) + '/messages',
          payload: {
            text: messageText,
            requestId,
            ...(delivery && { delivery }),
            ...(queueIfBusy && { queueIfBusy: true }),
          },
        });
      } catch (error) {
        if (error instanceof PierError && error.code === 'plugin_delivery_hook_failed') {
          // Native delivery already succeeded before a post-delivery hook threw; verify operation receipt and settle.
          let op: Operation | undefined;
          try {
            op = await readOperation(requestId);
          } catch {
            host.notifyWorkspaceChange();
            return replyUnknownClaim({ requestId, target, ...decision });
          }
          if (op.state === 'completed') {
            receipt = op.receipt;
          } else if (op.state === 'failed') {
            await releaseCurrentClaimSafely('delivery');
            throw error;
          } else {
            host.notifyWorkspaceChange();
            return replyUnknownClaim({ requestId, target, ...decision });
          }
        } else if (error instanceof PierError && error.code === 'delivery_unknown') {
          host.notifyWorkspaceChange();
          return replyUnknownClaim({ requestId, target, ...decision });
        } else {
          await releaseCurrentClaimSafely('delivery');
          if (error instanceof PierError && error.code === 'turn_changed') {
            throw new PierError(
              'turn_changed',
              '目标会话的当前轮次刚刚结束或已变更，本次拍板未发送，请重新点击提交。',
              409,
            );
          }
          if (
            error instanceof PierError &&
            (error.code === 'queue_unavailable' || error.code === 'delivery_unavailable')
          ) {
            throw new PierError(
              error.code,
              '目标会话当前不支持运行中排队或插话投递，本次拍板未发送，请等待本轮结束或先点击中断后再拍板。',
              409,
            );
          }
          throw error;
        }
      }
      return settle(
        { requestId, target, ...decision, optionText: claim.optionText },
        receipt,
        false,
        delivery,
      );
    },
  );
}
