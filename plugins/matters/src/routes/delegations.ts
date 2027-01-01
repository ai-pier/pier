import { sep } from 'node:path';
import { z } from 'zod';
import { isTerminalActivityState, waitingOnActors } from '../child-round.ts';
import { cleanupWorktree } from '../worktree.ts';
import type { FastifyInstance } from 'fastify';
import { PierError, type Session } from '@ai-pier/core';
import {
  delegationStatuses,
  matterLimits,
  type DelegationStatus,
  type CreateDelegationInput,
  type MatterDelegation,
  type UpdateDelegationInput,
} from '../model.ts';
import { emitDispatched, emitTransition } from '../events.ts';
import { deliveryReceiptJsonSchema } from '../delivery-receipt.ts';
import { doneWhenInputJsonSchema, doneWhenUpdatesJsonSchema } from '../done-when.ts';
import { stallWatchdogLimits } from '../stall-watchdog.ts';
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam, flag, delegationIdParams } from './schemas.ts';
import { cleanupCancelledApprovalChild } from '../cancel-approval-cleanup.ts';

export function registerDelegationRoutes(
  api: FastifyInstance,
  {
    host,
    store,
    engine,
    matterGrants,
    pendingClaimSeqBeforeSend,
    canAccessMatter,
    assertMatterAccess,
    assertNoMatterGrant,
  }: MatterRouteContext,
) {
  api.get<{
    Querystring: {
      matterId?: string;
      status?: string;
      supervisorSessionId?: string;
      childSessionId?: string;
      onlyOpen?: string;
    };
  }>(
    '/matters/delegations',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            matterId: uuidParam,
            status: { type: 'string', maxLength: 256 },
            supervisorSessionId: sessionIdParam,
            childSessionId: sessionIdParam,
            onlyOpen: flag,
          },
        },
      },
    },
    async (req) => {
      const statuses = req.query.status
        ? req.query.status
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      if (statuses?.some((s) => !delegationStatuses.includes(s as DelegationStatus))) {
        throw new PierError('invalid_request', '托管任务状态筛选无效。', 400);
      }
      const onlyOpen = req.query.onlyOpen === '1' || req.query.onlyOpen === 'true';
      const grant = matterGrants.get(req);
      let matterId = req.query.matterId;
      if (grant) {
        if (matterId && matterId !== grant.matterId) {
          throw new PierError('matter_grant_denied', '当前事项授权令牌仅限访问指定事项。', 403);
        }
        matterId = grant.matterId;
      } else if (matterId) {
        const matter = await store.requireMatter(matterId);
        await assertMatterAccess(req, 'read', matter);
      }
      const listed = await store.listDelegations({
        ...(matterId && { matterId }),
        ...(statuses?.length && { statuses: statuses as DelegationStatus[] }),
        ...(req.query.supervisorSessionId && {
          supervisorSessionId: req.query.supervisorSessionId,
        }),
        ...(req.query.childSessionId && { childSessionId: req.query.childSessionId }),
        ...(onlyOpen && { onlyOpen: true }),
      });
      if (grant || matterId) return { delegations: listed };
      const principal = host.getRequestPrincipal(req);
      if (!principal || principal.role === 'admin') return { delegations: listed };
      const cache = new Map<string, boolean>();
      const visible: MatterDelegation[] = [];
      for (const delegation of listed) {
        let allowed = cache.get(delegation.matterId);
        if (allowed === undefined) {
          const matter = await store.getMatter(delegation.matterId);
          allowed = matter ? await canAccessMatter(req, 'read', matter) : false;
          cache.set(delegation.matterId, allowed);
        }
        if (allowed) visible.push(delegation);
      }
      return { delegations: visible };
    },
  );

  api.post<{ Body: CreateDelegationInput }>(
    '/matters/delegations',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['matterId', 'supervisorSessionId', 'childSessionId', 'goal'],
          properties: {
            matterId: uuidParam,
            supervisorSessionId: sessionIdParam,
            childSessionId: sessionIdParam,
            goal: { type: 'string', minLength: 1, maxLength: matterLimits.goalChars },
            acceptanceCriteria: {
              type: 'string',
              maxLength: matterLimits.acceptanceChars,
            },
            doneWhen: doneWhenInputJsonSchema,
            stallTimeoutMs: {
              type: 'integer',
              minimum: 0,
              maximum: stallWatchdogLimits.maxTimeoutMs,
            },
            maxAutoRounds: {
              type: 'integer',
              minimum: 0,
              maximum: matterLimits.maxAutoRounds,
            },
          },
        },
      },
    },
    async (req) => {
      const matter = await store.requireMatter(req.body.matterId);
      await assertMatterAccess(req, 'write', matter);
      const delegation = await store.createDelegation(req.body);
      emitDispatched(host, delegation);
      await engine.observeDelegationCreated(delegation);
      host.notifyWorkspaceChange();
      return await store.requireDelegation(delegation.id);
    },
  );

  for (const action of ['takeover', 'resume'] as const) {
    api.post<{ Params: { delegationId: string } }>(
      '/matters/delegations/:delegationId/' + action,
      { schema: { params: delegationIdParams } },
      async (req) => {
        assertNoMatterGrant(req);
        const previous = await store.requireDelegation(req.params.delegationId);
        await assertMatterAccess(req, 'write', await store.requireMatter(previous.matterId));
        const resume = action === 'resume';
        if (
          previous.status === 'completed' ||
          previous.status === 'cancelled' ||
          (resume && previous.status !== 'paused-by-human' && previous.status !== 'needs-human')
        )
          throw new PierError('delegation_conflict', '当前托管状态不支持此操作。', 409);
        const current = await store.transitionDelegation(previous.id, {
          expected: previous,
          status: resume ? 'active' : 'paused-by-human',
          pendingCallback: false,
          lastSummary: resume ? '用户已恢复自动托管。' : '用户已手动接管该子会话，已暂停自动回调。',
          ...(resume && { autoRounds: 0, escalation: null, clearSettledInputs: true, child: {} }),
        });
        if (!current)
          throw new PierError('delegation_changed', '托管任务已变化，请重新核对。', 409);
        if (!resume) engine.reevaluateBatchWait(current.supervisorSessionId);
        const result = resume ? await engine.observeDelegationResumed(previous, current) : current;
        engine.armStallWatchdog();
        host.notifyWorkspaceChange();
        return result;
      },
    );
  }

  async function clean(delegation: MatterDelegation, cancel: boolean, targetBranch?: string) {
    const { id, worktreePath: path } = delegation;
    const cleaned = await cleanupWorktree(
      {
        managed: !!delegation.worktreeManaged,
        path,
        branch: delegation.worktreeBranch,
        repoRoot: delegation.worktreeRepoRoot,
        baseCommit: delegation.worktreeBaseCommit,
        baseBranch: delegation.worktreeBaseBranch,
      },
      {
        cancel,
        targetBranch,
        authorizeDirectory: host.authorizeDirectory?.bind(host),
        async assertUnused() {
          const { sessions } = await (host.listLocalSessions?.() ?? host.listSessions());
          // A new or hidden child may not have appeared in the inventory yet.
          let child = sessions.find((s) => s.id === delegation.childSessionId);
          if (!child) {
            try {
              child = (await host.readSessionConfiguration(delegation.childSessionId)).session;
            } catch (error) {
              if (!(error instanceof PierError && error.status === 404))
                throw new PierError(
                  'worktree_in_use',
                  '无法确认子会话已停止，已保留工作副本。',
                  409,
                );
            }
          }
          const active = (s: Session) =>
            !isTerminalActivityState(s.activity.state) || waitingOnActors(s.activity);
          const busy =
            (child && active(child)) ||
            sessions.some(
              (s) => !s.device && (s.cwd === path || s.cwd.startsWith(path + sep)) && active(s),
            );
          if (busy) throw new PierError('worktree_in_use', '仍有活跃会话使用该工作副本。', 409);
          const current = await store.requireDelegation(id);
          if (
            !current.worktreeManaged ||
            current.status !== delegation.status ||
            (await store.listDelegations({ onlyOpen: true })).some(
              (d) =>
                d.worktreePath === path ||
                (!d.deviceId && (d.cwd === path || d.cwd?.startsWith(path + sep))),
            )
          )
            throw new PierError('worktree_in_use', '工作副本仍有开放托管任务或状态已变化。', 409);
        },
      },
    );
    if (!cleaned) return { ...delegation, worktreePreserved: true };
    await store.markWorktreeCleaned(id);
    return store.requireDelegation(id);
  }

  api.post<{ Params: { delegationId: string } }>(
    '/matters/delegations/:delegationId/worktree/cleanup',
    { schema: { params: delegationIdParams } },
    async (req) => {
      assertNoMatterGrant(req);
      const body = z
        .strictObject({ targetBranch: z.string().min(1).max(256).optional() })
        .safeParse(req.body ?? {});
      if (!body.success) throw new PierError('invalid_request', '请指定有效合入分支。');
      const delegation = await store.requireDelegation(req.params.delegationId);
      await assertMatterAccess(req, 'write', await store.requireMatter(delegation.matterId));
      if (delegation.status !== 'completed' && delegation.status !== 'cancelled')
        throw new PierError('delegation_conflict', '请先验收或取消托管任务。', 409);
      const result = await clean(delegation, false, body.data.targetBranch);
      host.notifyWorkspaceChange();
      return result;
    },
  );

  async function update(req: unknown, id: string, body: UpdateDelegationInput) {
    const previous = await store.requireDelegation(id);
    await assertMatterAccess(req, 'write', await store.requireMatter(previous.matterId));
    const sanitizedBody = body.escalation
      ? {
          ...body,
          escalation: (() => {
            const {
              escalationRevision: _ignoredRev,
              resolvedRequestId: _ignoredReqId,
              resolvedTarget: _ignoredTarget,
              resolvedOptionIndex: _ignoredOptIdx,
              ...clientEscalation
            } = body.escalation;
            return clientEscalation;
          })(),
        }
      : body;
    // Only an explicit drawer dismissal may retire a verified unknown delivery.
    const claim = previous.pendingEscalationClaim;
    let unknownClaim: MatterDelegation['pendingEscalationClaim'];
    if (claim && body.status === 'active' && body.escalation === null) {
      const operation = await host.readOperation(claim.requestId);
      const targetId =
        claim.target === 'child' ? previous.childSessionId : previous.supervisorSessionId;
      if (
        operation?.state === 'unknown' &&
        operation.sessionId === targetId &&
        operation.requestId === claim.requestId
      )
        unknownClaim = claim;
    }
    let delegation = await store.updateDelegation(id, sanitizedBody, unknownClaim);
    if (unknownClaim) pendingClaimSeqBeforeSend.delete(unknownClaim.requestId);
    if (previous.status !== 'active' && delegation.status === 'active') {
      delegation = await engine.observeDelegationResumed(previous, delegation);
    }
    if (
      delegation.pendingCallback &&
      delegation.supervisorSessionId !== previous.supervisorSessionId
    ) {
      engine.scheduleFlush(delegation.supervisorSessionId);
    }
    if (delegation.status === 'needs-human' || delegation.status === 'waiting-approval') {
      engine.scheduleCallbackFlush(delegation.supervisorSessionId, { urgent: true });
    } else if (previous.status === 'active' && delegation.status !== 'active') {
      engine.reevaluateBatchWait(delegation.supervisorSessionId);
    }
    const escalationRevisionChanged =
      delegation.status === 'needs-human' &&
      (delegation.escalation?.escalationRevision ?? 0) !==
        (previous.escalation?.escalationRevision ?? 0);
    if (delegation.status !== previous.status || escalationRevisionChanged) {
      if (delegation.status === 'needs-human') {
        await emitTransition(host, store, 'delegation.escalated', delegation);
        engine.observeParentEscalation(delegation);
      } else if (delegation.status === 'completed') {
        await emitTransition(host, store, 'delegation.completed', delegation);
      } else if (delegation.status === 'cancelled') {
        await emitTransition(host, store, 'delegation.cancelled', delegation);
      }
    }
    if (delegation.status === 'cancelled' && previous.status !== 'cancelled') {
      await cleanupCancelledApprovalChild(host, store, req, delegation);
    }
    const result =
      body.status === 'cancelled' && delegation.worktreeManaged
        ? await clean(delegation, true)
        : delegation;
    engine.armStallWatchdog();
    host.notifyWorkspaceChange();
    return result;
  }

  api.post<{ Params: { delegationId: string } }>(
    '/matters/delegations/:delegationId/cancel',
    { schema: { params: delegationIdParams } },
    async (req) => {
      assertNoMatterGrant(req);
      return update(req, req.params.delegationId, { status: 'cancelled' });
    },
  );

  api.patch<{ Params: { delegationId: string }; Body: UpdateDelegationInput }>(
    '/matters/delegations/:delegationId',
    {
      schema: {
        params: delegationIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            supervisorSessionId: sessionIdParam,
            goal: { type: 'string', minLength: 1, maxLength: matterLimits.goalChars },
            acceptanceCriteria: {
              type: 'string',
              maxLength: matterLimits.acceptanceChars,
            },
            doneWhen: { anyOf: [{ type: 'null' }, doneWhenInputJsonSchema] },
            doneWhenUpdates: doneWhenUpdatesJsonSchema,
            stallTimeoutMs: {
              anyOf: [
                { type: 'null' },
                { type: 'integer', minimum: 0, maximum: stallWatchdogLimits.maxTimeoutMs },
              ],
            },
            status: { type: 'string', enum: [...delegationStatuses] },
            maxAutoRounds: {
              type: 'integer',
              minimum: 0,
              maximum: matterLimits.maxAutoRounds,
            },
            lastSummary: { type: 'string', maxLength: 2000 },
            receipt: { anyOf: [{ type: 'null' }, deliveryReceiptJsonSchema] },
            resetAutoRounds: { type: 'boolean' },
            escalation: {
              anyOf: [
                { type: 'null' },
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['reason', 'raisedBy', 'raisedAt'],
                  properties: {
                    reason: {
                      type: 'string',
                      maxLength: matterLimits.escalationReasonChars,
                    },
                    options: {
                      type: 'array',
                      maxItems: matterLimits.maxEscalationOptions,
                      items: {
                        type: 'string',
                        maxLength: matterLimits.escalationOptionChars,
                      },
                    },
                    raisedBy: { type: 'string', maxLength: 200 },
                    raisedAt: { type: 'string', maxLength: 64 },
                    escalationRevision: { type: 'integer', minimum: 0 },
                    resolvedAt: { type: 'string', maxLength: 64 },
                    resolution: { type: 'string', maxLength: 1000 },
                    resolvedRequestId: { type: 'string', format: 'uuid' },
                    resolvedTarget: { type: 'string', enum: ['child', 'supervisor'] },
                    resolvedOptionIndex: {
                      type: 'integer',
                      minimum: 0,
                      maximum: matterLimits.maxEscalationOptions - 1,
                    },
                  },
                },
              ],
            },
          },
        },
      },
    },
    async (req) => update(req, req.params.delegationId, req.body),
  );

  api.post<{
    Params: { delegationId: string };
    Body: {
      reason: string;
      options?: string[];
      raisedBy?: string;
      toHuman?: boolean;
    };
  }>(
    '/matters/delegations/:delegationId/escalate',
    {
      schema: {
        params: delegationIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason'],
          properties: {
            reason: {
              type: 'string',
              minLength: 1,
              maxLength: matterLimits.escalationReasonChars,
            },
            options: {
              type: 'array',
              maxItems: matterLimits.maxEscalationOptions,
              items: { type: 'string', maxLength: matterLimits.escalationOptionChars },
            },
            raisedBy: { type: 'string', maxLength: 200 },
            toHuman: { type: 'boolean' },
          },
        },
      },
    },
    async (req) => {
      const existing = await store.requireDelegation(req.params.delegationId);
      await assertMatterAccess(req, 'write', await store.requireMatter(existing.matterId));
      return engine.escalate(req.params.delegationId, req.body);
    },
  );

  api.delete<{ Params: { delegationId: string } }>(
    '/matters/delegations/:delegationId',
    {
      schema: {
        params: delegationIdParams,
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const existing = await store.requireDelegation(req.params.delegationId);
      await assertMatterAccess(req, 'write', await store.requireMatter(existing.matterId));
      const deleted = await store.deleteDelegation(req.params.delegationId);
      if (!deleted) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      engine.armStallWatchdog();
      host.notifyWorkspaceChange();
      return { deleted: true, delegationId: req.params.delegationId };
    },
  );
}
