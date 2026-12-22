import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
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
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam, flag, delegationIdParams } from './schemas.ts';

export function registerDelegationRoutes(
  api: FastifyInstance,
  {
    host,
    store,
    engine,
    matterGrants,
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
    async (req) => {
      const previous = await store.requireDelegation(req.params.delegationId);
      await assertMatterAccess(req, 'write', await store.requireMatter(previous.matterId));
      const sanitizedBody = req.body.escalation
        ? {
            ...req.body,
            escalation: (() => {
              const {
                escalationRevision: _ignoredRev,
                resolvedRequestId: _ignoredReqId,
                resolvedTarget: _ignoredTarget,
                resolvedOptionIndex: _ignoredOptIdx,
                ...clientEscalation
              } = req.body.escalation;
              return clientEscalation;
            })(),
          }
        : req.body;
      let delegation = await store.updateDelegation(req.params.delegationId, sanitizedBody);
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
        } else if (delegation.status === 'completed') {
          await emitTransition(host, store, 'delegation.completed', delegation);
        } else if (delegation.status === 'cancelled') {
          await emitTransition(host, store, 'delegation.cancelled', delegation);
        }
      }
      host.notifyWorkspaceChange();
      return delegation;
    },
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
      host.notifyWorkspaceChange();
      return { deleted: true, delegationId: req.params.delegationId };
    },
  );
}
