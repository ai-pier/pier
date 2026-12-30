import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  formatCompactCoordinatorHint,
  matterContextModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  computeMatterSessionIndexStatus,
  matterSessionWorkStates,
  type UpdateMatterSessionIndexInput,
  type CreateMatterMemoryInput,
} from '../model.ts';
import { isPilotCoordinator } from '../coordinator.ts';
import { assertSessionGroupable } from '../session-protection.ts';
import { emitMemoryUpserted, emitTransition } from '../events.ts';
import { delegationCloseReason } from '../callback-state.ts';
import { deliveryReceiptJsonSchema } from '../delivery-receipt.ts';
import type { MatterRouteContext } from './context.ts';
import {
  uuidParam,
  sessionIdParam,
  flag,
  rosterQuerySchema,
  rosterFilters,
  matterIdParams,
  sessionIdParams,
  type RosterQuery,
} from './schemas.ts';

export function registerSessionRoutes(
  api: FastifyInstance,
  {
    host,
    store,
    engine,
    assertMatterAccess,
    assertNoMatterGrant,
    buildCoordinatorPromotionInstruction,
    buildMatterContext,
    buildEffectiveMemoryForRequest,
  }: MatterRouteContext,
) {
  api.patch<{ Params: { sessionId: string }; Body: UpdateMatterSessionIndexInput }>(
    '/matters/sessions/:sessionId/index',
    {
      schema: {
        params: sessionIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            matterId: uuidParam,
            summary: {
              anyOf: [
                { type: 'string', maxLength: matterLimits.sessionSummaryChars },
                { type: 'null' },
              ],
            },
            tags: {
              type: 'array',
              maxItems: matterLimits.maxSessionTags,
              items: {
                type: 'string',
                minLength: 1,
                maxLength: matterLimits.sessionTagChars,
              },
            },
            workState: { type: 'string', enum: [...matterSessionWorkStates] },
            receipt: { anyOf: [{ type: 'null' }, deliveryReceiptJsonSchema] },
            delegationId: uuidParam,
            indexedSessionUpdatedAt: { type: 'string', minLength: 1, maxLength: 100 },
            indexedBy: sessionIdParam,
          },
        },
      },
    },
    async (req) => {
      const { sessionId } = req.params;
      const requestedMatterId = req.body.matterId;
      const existingBinding = await store.getBinding(sessionId, requestedMatterId);
      if (!existingBinding) {
        assertNoMatterGrant(req);
        throw new PierError('matter_session_not_found', '会话尚未归入事项。', 404);
      }
      await assertMatterAccess(req, 'write', await store.requireMatter(existingBinding.matterId));
      const live = (await host.listSessions()).sessions.find((s) => s.id === sessionId);
      const input = { ...req.body };
      if (input.summary?.trim() && input.indexedSessionUpdatedAt === undefined) {
        if (!live?.updatedAt)
          throw new PierError(
            'session_unavailable',
            '当前目录中缺少会话更新时间，无法确认索引水位。',
            409,
          );
        input.indexedSessionUpdatedAt = live.updatedAt;
      }
      const binding = await store.updateSessionIndex(sessionId, {
        ...input,
        ...(requestedMatterId
          ? { matterId: existingBinding.matterId }
          : { expectedMatterId: existingBinding.matterId }),
      });
      if (input.summary?.trim() || input.receipt) {
        await engine.recordExternalProgress(sessionId, 'note', binding.matterId);
      }
      if (input.workState === 'done' || input.workState === 'archived') {
        const closeReason =
          input.workState === 'archived' ? 'session_archived' : 'session_marked_done';
        const reviewingDelegations = await store.listDelegations({
          matterId: binding.matterId,
          childSessionId: sessionId,
          statuses: ['reviewing'],
        });
        for (const del of reviewingDelegations) {
          const completed = await store.transitionDelegation(del.id, {
            expected: del,
            status: 'completed',
            pendingCallback: false,
            closeReason,
            rearmMeta: null,
            lastSummary:
              del.lastSummary ??
              (input.workState === 'archived'
                ? '会话已归档，同步收口待验收托管单。'
                : '会话已标为已完成，同步收口待验收托管单。'),
          });
          if (completed) {
            await emitTransition(host, store, 'delegation.completed', completed, closeReason);
          }
        }
        const autoIdleCompleted = await store.listDelegations({
          matterId: binding.matterId,
          childSessionId: sessionId,
          statuses: ['completed'],
        });
        for (const del of autoIdleCompleted) {
          if (delegationCloseReason(del) !== 'auto_idle') continue;
          await store.transitionDelegation(del.id, {
            expected: del,
            status: 'completed',
            pendingCallback: false,
            closeReason,
            rearmMeta: null,
          });
        }
      }
      host.notifyWorkspaceChange();
      return {
        binding,
        ...computeMatterSessionIndexStatus({
          ...binding,
          sessionUpdatedAt: live?.updatedAt,
        }),
      };
    },
  );

  async function readableBinding(req: unknown, sessionId: string) {
    const binding = await store.getBinding(sessionId);
    if (!binding) {
      assertNoMatterGrant(req);
      return;
    }
    await assertMatterAccess(req, 'read', await store.requireMatter(binding.matterId));
    return binding;
  }

  api.get<{ Params: { sessionId: string } }>(
    '/matters/sessions/:sessionId/role',
    { schema: { params: sessionIdParams } },
    async (req) => {
      const binding = await readableBinding(req, req.params.sessionId);
      const settings = await store.getExperimentalSettings();
      const state =
        settings.enabled &&
        settings.autoGroupEnabled &&
        host.getRequestPrincipal(req)?.role === 'admin'
          ? await store.getCoordinator(req.params.sessionId)
          : undefined;
      const info = isPilotCoordinator(state, binding)
        ? {
            autoCoordinator: true,
            focusMatterId: binding?.matterId,
            linkedCount: (await store.sessionBindings(req.params.sessionId)).length,
          }
        : {};
      if (!binding) return { role: 'standalone' as const, ...info };
      const delegated =
        (
          await store.listDelegations({
            childSessionId: req.params.sessionId,
            onlyOpen: true,
          })
        ).length > 0;
      return {
        role: binding.role === 'coordinator' ? 'coordinator' : 'member',
        ...info,
        ...(delegated && { delegated: true }),
      };
    },
  );

  api.get<{ Params: { sessionId: string }; Querystring: RosterQuery }>(
    '/matters/sessions/:sessionId/context',
    {
      schema: {
        querystring: rosterQuerySchema,
        params: sessionIdParams,
      },
    },
    async (req) => {
      const binding = await readableBinding(req, req.params.sessionId);
      if (!binding) return { bound: false, sessionId: req.params.sessionId };
      const context = await buildMatterContext(
        binding.matterId,
        req.params.sessionId,
        rosterFilters(req.query),
        req,
      );
      return { bound: true, ...context };
    },
  );

  api.post<{
    Params: { matterId: string };
    Body: {
      sessionId: string;
      role?: 'member' | 'coordinator';
      contextMode?: 'organize' | 'collaborate';
    };
  }>(
    '/matters/:matterId/sessions',
    {
      schema: {
        params: matterIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['sessionId'],
          properties: {
            sessionId: sessionIdParam,
            role: { type: 'string', enum: [...matterSessionRoles] },
            contextMode: { type: 'string', enum: [...matterContextModes] },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      await assertSessionGroupable(host, req.body.sessionId);
      const targetMatter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', targetMatter);
      if (host.getRequestPrincipal(req)?.role === 'user') {
        const allowed = await host.authorizeSession(req, 'reply', req.body.sessionId);
        if (!allowed) {
          throw new PierError('session_access_denied', '无权操作该会话。', 403);
        }
      }
      const existingBinding = await store.getBinding(req.body.sessionId);
      if (existingBinding && existingBinding.matterId !== req.params.matterId) {
        const previousMatter = await store.getMatter(existingBinding.matterId);
        if (previousMatter) await assertMatterAccess(req, 'write', previousMatter);
      }
      const binding = await store.assignSession(req.params.matterId, req.body);
      if (binding.role === 'coordinator' && binding.contextMode === 'collaborate') {
        const { instruction, markedIntroduced } = await buildCoordinatorPromotionInstruction(
          req,
          targetMatter,
          binding.sessionId,
        );
        const latestBinding = markedIntroduced
          ? ((await store.getBinding(binding.sessionId)) ?? binding)
          : binding;
        host.notifyWorkspaceChange();
        return {
          ...latestBinding,
          coordinatorHint: formatCompactCoordinatorHint(targetMatter.title),
          ...(instruction && { instruction }),
        };
      }
      host.notifyWorkspaceChange();
      return binding;
    },
  );

  api.delete<{
    Params: { sessionId: string };
    Querystring: { cancelDelegations?: string; matterId?: string };
  }>(
    '/matters/sessions/:sessionId',
    {
      schema: {
        params: sessionIdParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            cancelDelegations: flag,
            matterId: uuidParam,
          },
        },
      },
    },
    async (req) => {
      const existingBinding = await store.getBinding(req.params.sessionId, req.query.matterId);
      if (existingBinding) {
        await assertMatterAccess(req, 'write', await store.requireMatter(existingBinding.matterId));
      } else {
        assertNoMatterGrant(req);
      }
      const cancelDelegations =
        req.query.cancelDelegations === undefined
          ? true
          : !['0', 'false'].includes(req.query.cancelDelegations);
      const result = await store.unassignSessionWithDetails(req.params.sessionId, {
        cancelDelegations,
        matterId: req.query.matterId,
      });
      for (const cancelled of result.cancelledDelegations) {
        await emitTransition(host, store, 'delegation.cancelled', cancelled, 'session_unassigned');
      }
      const state = await store.getCoordinator(req.params.sessionId);
      if (state && result.unbound && !(await store.sessionBindings(req.params.sessionId)).length)
        await store.putCoordinator({ ...state, optedOut: true, claim: undefined });
      if (result.unbound) host.notifyWorkspaceChange();
      return {
        unbound: result.unbound,
        sessionId: req.params.sessionId,
        cancelledDelegationIds: result.cancelledDelegations.map((d) => d.id),
      };
    },
  );

  api.get<{ Params: { matterId: string } }>(
    '/matters/:matterId/memory',
    {
      schema: {
        params: matterIdParams,
      },
    },
    async (req) => {
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'read', matter);
      return buildEffectiveMemoryForRequest(req.params.matterId, req);
    },
  );

  const memoryBody = {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'content'],
    properties: {
      title: {
        type: 'string',
        minLength: 1,
        maxLength: matterLimits.memoryTitleChars,
      },
      content: {
        type: 'string',
        minLength: 1,
        maxLength: matterLimits.memoryContentChars,
      },
      updatedBy: { type: 'string', maxLength: 200 },
    },
  };
  api.post<{ Params: { matterId: string }; Body: CreateMatterMemoryInput }>(
    '/matters/:matterId/memory',
    { schema: { params: matterIdParams, body: memoryBody } },
    async (req) => {
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const entry = await store.createMemory(matter.id, req.body);
      emitMemoryUpserted(host, matter);
      host.notifyWorkspaceChange();
      return entry;
    },
  );

  api.put<{
    Params: { matterId: string; key: string };
    Body: CreateMatterMemoryInput;
  }>(
    '/matters/:matterId/memory/:key',
    {
      schema: {
        params: {
          type: 'object',
          required: ['matterId', 'key'],
          properties: {
            matterId: uuidParam,
            key: { type: 'string', pattern: matterMemoryKeyPattern.source },
          },
        },
        body: memoryBody,
      },
    },
    async (req) => {
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const entry = await store.upsertMemory(req.params.matterId, {
        key: req.params.key,
        ...req.body,
      });
      emitMemoryUpserted(host, matter);
      host.notifyWorkspaceChange();
      return entry;
    },
  );

  api.delete<{ Params: { matterId: string; key: string } }>(
    '/matters/:matterId/memory/:key',
    {
      schema: {
        params: {
          type: 'object',
          required: ['matterId', 'key'],
          properties: {
            matterId: uuidParam,
            key: { type: 'string', pattern: matterMemoryKeyPattern.source },
          },
        },
      },
    },
    async (req) => {
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const deleted = await store.removeMemory(req.params.matterId, req.params.key);
      if (!deleted) throw new PierError('memory_not_found', '未找到指定的分组记忆条目。', 404);
      host.notifyWorkspaceChange();
      return { deleted: true, matterId: req.params.matterId, key: req.params.key };
    },
  );
}
