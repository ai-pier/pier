import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  matterGrantModes,
  matterLimits,
  matterStatuses,
  type IssueMatterGrantInput,
  type Matter,
  type CreateMatterInput,
  type UpdateMatterInput,
} from '../model.ts';
import {
  cleanContextPackContent,
  cleanContextPackRole,
  contextPackLimits,
  contextPackRolePattern,
  contextPacksPatchJsonSchema,
} from '../context-pack.ts';
import { MAX_REORDER_MATTERS } from '../store-order.ts';
import {
  matchesIfNoneMatch,
  WorkspaceSnapshotCache,
  type SerializedWorkspaceResponse,
} from '../workspace-snapshot-cache.ts';
import type { MatterRouteContext } from './context.ts';
import {
  uuidParam,
  rosterQuerySchema,
  rosterFilters,
  createMatterProperties,
  matterIdParams,
  type RosterQuery,
} from './schemas.ts';

export function registerMatterRoutes(
  api: FastifyInstance,
  {
    host,
    store,
    engine,
    starterTemplates,
    matterGrants,
    pendingDispatches,
    canAccessMatter,
    assertMatterAccess,
    assertNoMatterGrant,
    buildMatterContext,
    supportsServerEscalationResolve,
    resolveCreationOwner,
  }: MatterRouteContext,
) {
  const workspaceCache = new WorkspaceSnapshotCache(store, supportsServerEscalationResolve);

  api.get('/matters/templates', async (req) => {
    assertNoMatterGrant(req);
    return { templates: [...starterTemplates] };
  });

  api.get<{ Querystring: { compact?: string } }>(
    '/matters/workspace',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            compact: { type: 'string', enum: ['0', '1', 'true', 'false'] },
          },
        },
      },
    },
    async (req, reply) => {
      assertNoMatterGrant(req);
      const compact = req.query.compact === '1' || req.query.compact === 'true';
      const principal = host.getRequestPrincipal(req);
      let serialized: SerializedWorkspaceResponse;
      let pending = compact && principal ? [...pendingDispatches] : [];
      // A dispatch may finish while the snapshot is being read, including on failure.
      for (const dispatch of pending) dispatch.observed = true;

      if (principal?.role === 'admin') {
        serialized = await workspaceCache.getAdminResponse(compact);
      } else if (!principal) {
        serialized = await workspaceCache.getAnonymousResponse(compact);
      } else {
        const { revision, snapshot } = await workspaceCache.getBaseSnapshot(compact);
        const visibleMatters: Matter[] = [];
        for (const matter of snapshot.matters) {
          if (await canAccessMatter(req, 'read', matter)) visibleMatters.push(matter);
        }
        const visibleIds = new Set(visibleMatters.map((m) => m.id));
        pending = pending.filter((p) => visibleIds.has(p.matterId));
        const memoryCounts: Record<string, number> = {};
        for (const [id, count] of Object.entries(snapshot.memoryCounts)) {
          if (visibleIds.has(id)) memoryCounts[id] = count;
        }
        serialized = workspaceCache.serializeScopedUserResponse({
          revision,
          principalId: principal.id,
          principalRole: principal.role,
          compact,
          payload: {
            ...snapshot,
            matters: visibleMatters,
            bindings: snapshot.bindings.filter((b) => visibleIds.has(b.matterId)),
            delegations: snapshot.delegations.filter((d) => visibleIds.has(d.matterId)),
            memoryCounts,
          },
        });
      }

      // Pending IDs are request-scoped and transient, outside the revision/ETag cache.
      if (pending.length) {
        const { sessions } = await host.listSessionsForRequest(req);
        const pendingSessionIds = sessions
          .filter((s) => pending.some((p) => p.matches(s)))
          .map((s) => s.id);
        if (pendingSessionIds.length) {
          return reply.header('Cache-Control', 'private, no-store').send({
            ...JSON.parse(serialized.json),
            pendingSessionIds,
          });
        }
      }
      const matched = matchesIfNoneMatch(req.headers['if-none-match'], serialized.etag);
      reply.header('Cache-Control', 'private, no-cache');
      if (matched) {
        reply.header('ETag', matched === '*' ? serialized.etag : matched);
        return reply.code(304).send();
      }
      reply.header('ETag', serialized.etag);
      return reply.type('application/json; charset=utf-8').send(serialized.json);
    },
  );

  api.get<{ Querystring: { parentId?: string; includeArchived?: string } }>(
    '/matters',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            parentId: { type: 'string', maxLength: 128 },
            includeArchived: { type: 'string', enum: ['0', '1', 'true', 'false'] },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const parentId =
        req.query.parentId === undefined
          ? undefined
          : req.query.parentId === '' || req.query.parentId === 'root'
            ? null
            : req.query.parentId;
      const includeArchived =
        req.query.includeArchived === '1' || req.query.includeArchived === 'true';
      const listed = await store.listMatters({ parentId, includeArchived });
      const principal = host.getRequestPrincipal(req);
      if (!principal || principal.role === 'admin') return { matters: listed };
      const visible: Matter[] = [];
      for (const matter of listed) {
        if (await canAccessMatter(req, 'read', matter)) visible.push(matter);
      }
      return { matters: visible };
    },
  );

  api.post<{ Body: CreateMatterInput }>(
    '/matters',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            ...createMatterProperties,
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const { ownerId } = await resolveCreationOwner(req, req.body);
      const matter = await store.createMatter({ ...req.body, ownerId });
      host.notifyWorkspaceChange();
      return matter;
    },
  );

  api.put<{ Body: { matterIds: string[] } }>(
    '/matters/order',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['matterIds'],
          properties: {
            matterIds: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_REORDER_MATTERS,
              uniqueItems: true,
              items: uuidParam,
            },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      for (const id of req.body.matterIds) {
        const existing = await store.requireMatter(id);
        await assertMatterAccess(req, 'write', existing);
      }
      const matters = await store.reorderMatters(req.body.matterIds);
      host.notifyWorkspaceChange();
      return { matters };
    },
  );

  api.get<{ Params: { matterId: string }; Querystring: RosterQuery }>(
    '/matters/:matterId',
    {
      schema: {
        params: matterIdParams,
        querystring: rosterQuerySchema,
      },
    },
    async (req) => {
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'read', matter);
      return buildMatterContext(
        req.params.matterId,
        req.query.sessionId,
        rosterFilters(req.query),
        req,
      );
    },
  );

  api.patch<{ Params: { matterId: string }; Body: UpdateMatterInput }>(
    '/matters/:matterId',
    {
      schema: {
        params: matterIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: matterLimits.titleChars },
            parentId: { anyOf: [{ type: 'null' }, uuidParam] },
            summary: { type: 'string', maxLength: matterLimits.summaryChars },
            status: { type: 'string', enum: [...matterStatuses] },
            scopeKey: {
              anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 128 }],
            },
            policy: createMatterProperties.policy,
            contextPacks: contextPacksPatchJsonSchema,
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const existing = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', existing);
      if (req.body.parentId && req.body.parentId !== existing.parentId) {
        const parent = await store.requireMatter(req.body.parentId);
        await assertMatterAccess(req, 'write', parent);
      }
      const matter = await store.updateMatter(req.params.matterId, req.body);
      if (req.body.policy !== undefined) engine.armStallWatchdog();
      host.notifyWorkspaceChange();
      return matter;
    },
  );

  api.delete<{
    Params: { matterId: string };
    Querystring: { ifUnusedForSession?: string; expectedUpdatedAt?: string };
  }>(
    '/matters/:matterId',
    {
      schema: {
        params: matterIdParams,
        querystring: {
          type: 'object',
          properties: {
            ifUnusedForSession: { type: 'string', maxLength: 200 },
            expectedUpdatedAt: { type: 'string', maxLength: 80 },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const existing = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'manage', existing);
      const hasSessionGuardParam = req.query.ifUnusedForSession !== undefined;
      const hasUpdatedGuardParam = req.query.expectedUpdatedAt !== undefined;
      if (hasSessionGuardParam || hasUpdatedGuardParam) {
        const sessionGuard = req.query.ifUnusedForSession?.trim() ?? '';
        const updatedGuard = req.query.expectedUpdatedAt?.trim() ?? '';
        if (!sessionGuard || !updatedGuard) {
          throw new PierError(
            'invalid_request',
            '原子撤销删除必须同时提供非空的 ifUnusedForSession 与 expectedUpdatedAt。',
            400,
          );
        }
        const result = await store.deleteMatterIfUnused(req.params.matterId, {
          ifUnusedForSession: sessionGuard,
          expectedUpdatedAt: updatedGuard,
        });
        if (!result.deleted) {
          if (result.reason === 'not_found') {
            throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
          }
          throw new PierError(
            'matter_undo_not_empty',
            '该事项已产生新变更或数据，为避免误删未执行撤销。',
            409,
          );
        }
        host.notifyWorkspaceChange();
        return { deleted: true, matterId: req.params.matterId };
      }
      const deleted = await store.deleteMatter(req.params.matterId);
      if (!deleted) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      host.notifyWorkspaceChange();
      return { deleted: true, matterId: req.params.matterId };
    },
  );

  api.get<{ Params: { matterId: string } }>(
    '/matters/:matterId/grants',
    {
      schema: {
        params: matterIdParams,
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'manage', matter);
      return await store.listMatterGrants(req.params.matterId);
    },
  );

  api.post<{ Params: { matterId: string }; Body: IssueMatterGrantInput }>(
    '/matters/:matterId/grants',
    {
      schema: {
        params: matterIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: [...matterGrantModes] },
            ttlSeconds: { type: 'integer', minimum: 1, maximum: 2_592_000 },
            subject: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'manage', matter);
      const principal = host.getRequestPrincipal(req);
      return await store.issueMatterGrant(req.params.matterId, {
        ...(req.body ?? {}),
        issuedBy: principal?.id ?? 'admin',
      });
    },
  );

  api.delete<{ Params: { matterId: string; grantId: string } }>(
    '/matters/:matterId/grants/:grantId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['matterId', 'grantId'],
          properties: {
            matterId: uuidParam,
            grantId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'manage', matter);
      if (!(await store.revokeMatterGrant(req.params.matterId, req.params.grantId))) {
        throw new PierError('grant_not_found', '该事项授权凭证不存在。', 404);
      }
      return { ok: true };
    },
  );

  api.get<{ Params: { matterId: string } }>(
    '/matters/:matterId/context-packs',
    { schema: { params: matterIdParams } },
    async (req) => {
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'read', matter);
      const principal = host.getRequestPrincipal(req);
      const isGrant = Boolean(req && typeof req === 'object' && matterGrants.has(req));
      const ancestors = isGrant ? [] : await store.ancestorChain(matter.id);
      const inherited: Array<{
        matterId: string;
        matterTitle: string;
        contextPacks: Record<string, string>;
      }> = [];
      for (const ancestor of ancestors) {
        if (!ancestor.contextPacks || Object.keys(ancestor.contextPacks).length === 0) continue;
        if (
          !principal ||
          principal.role === 'admin' ||
          (await canAccessMatter(req, 'read', ancestor))
        ) {
          inherited.push({
            matterId: ancestor.id,
            matterTitle: ancestor.title,
            contextPacks: ancestor.contextPacks,
          });
        }
      }
      return {
        matterId: matter.id,
        contextPacks: matter.contextPacks ?? {},
        inherited,
      };
    },
  );

  api.put<{ Params: { matterId: string; role: string }; Body: { content: string } }>(
    '/matters/:matterId/context-packs/:role',
    {
      schema: {
        params: {
          type: 'object',
          required: ['matterId', 'role'],
          properties: {
            matterId: uuidParam,
            role: { type: 'string', pattern: contextPackRolePattern.source },
          },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['content'],
          properties: {
            content: { type: 'string', minLength: 1, maxLength: contextPackLimits.maxPackChars },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const role = cleanContextPackRole(req.params.role);
      const content = cleanContextPackContent(req.body.content);
      const updated = await store.upsertContextPack(matter.id, role, content);
      host.notifyWorkspaceChange();
      return {
        matterId: updated.id,
        role,
        content,
        contextPacks: updated.contextPacks ?? {},
      };
    },
  );

  api.delete<{ Params: { matterId: string; role: string } }>(
    '/matters/:matterId/context-packs/:role',
    {
      schema: {
        params: {
          type: 'object',
          required: ['matterId', 'role'],
          properties: {
            matterId: uuidParam,
            role: { type: 'string', pattern: contextPackRolePattern.source },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const role = cleanContextPackRole(req.params.role);
      const { matter: updated, deleted } = await store.deleteContextPack(matter.id, role);
      if (deleted) host.notifyWorkspaceChange();
      return {
        deleted,
        matterId: updated.id,
        role,
        contextPacks: updated.contextPacks ?? {},
      };
    },
  );
}
