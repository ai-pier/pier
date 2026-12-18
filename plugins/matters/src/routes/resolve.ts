import type { FastifyInstance } from 'fastify';
import { PierError, type Detail, type Operation, type Receipt } from '@ai-pier/core';
import {
  matterLimits,
  normalizeCustomEscalationText,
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
      ) => {
        const savedSeq = pendingClaimSeqBeforeSend.get(decisionInput.requestId);
        const { delegation: resolved, settled } = await store.completeEscalationResolution(
          existing.id,
          {
            escalationRevision,
            requestId: decisionInput.requestId,
            target: decisionInput.target,
            optionIndex: decisionInput.optionIndex,
            customText: decisionInput.customText,
            optionText: decisionInput.optionText,
          },
        );
        pendingClaimSeqBeforeSend.delete(decisionInput.requestId);
        if (settled) {
          if (decisionInput.target === 'child') {
            await engine.observeEscalationResolvedChild(
              resolved,
              receipt?.turnStatus,
              savedSeq ?? engine.sessionEventSequence(resolved.childSessionId),
            );
          }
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
      let receipt: Receipt | undefined;
      try {
        receipt = await host.requestAs<Receipt>(subject, {
          origin: 'automation',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(targetSessionId) + '/messages',
          payload: { text: messageText, requestId },
        });
      } catch (error) {
        if (error instanceof PierError && error.code === 'plugin_delivery_hook_failed') {
          // Native delivery already succeeded before a post-delivery hook threw; verify operation receipt and settle.
          let op: Operation | undefined;
          try {
            op = await readOperation(requestId);
          } catch {
            throw error;
          }
          if (op?.state === 'completed') {
            receipt = op.receipt;
          } else {
            throw error;
          }
        } else if (error instanceof PierError && error.code === 'delivery_unknown') {
          host.notifyWorkspaceChange();
          return replyUnknownClaim({ requestId, target, ...decision });
        } else {
          pendingClaimSeqBeforeSend.delete(requestId);
          await store.releaseEscalationClaim(
            existing.id,
            escalationRevision,
            requestId,
            target,
            decision,
          );
          throw error;
        }
      }
      return settle(
        { requestId, target, ...decision, optionText: claim.optionText },
        receipt,
        false,
      );
    },
  );
}
