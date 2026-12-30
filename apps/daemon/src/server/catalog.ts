import { hostname } from 'node:os';
import { buildDiscoveryResponse, writeDiscovery } from '../agent-routes.ts';
import { AdminCatalogCache, writeCachedAdminDiscovery } from './admin-catalog-cache.ts';
import {
  PierError,
  canArchiveSession,
  historyLimits,
  isPermissionModeWithinCeiling,
  type SessionArchiveResult,
  type SessionRenameResult,
  type SessionStatusSummary,
  type ToolBodyRef,
  type TranscriptReadOptions,
} from '@ai-pier/core';
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import {
  params,
  historyTurnCounts,
  toolBodyMode,
  batchSessionStatusSchema,
  patchSessionSchema,
} from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerCatalogRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    events,
    directory,
    sessionSearch,
    sessionSummaryProjector,
    observer,
    quotaExhaustions,
    detailForRequest,
    archiveScopeForPrincipal,
    resolveSessionForRename,
    shareGrants,
    principals,
    requireAdmin,
    filterCatalogForPrincipal,
    authorizePrincipalSession,
  }: ServerContext,
) {
  const adminSessionsCache = new AdminCatalogCache({
    events,
    directory,
    journal,
    hub,
    sessionSummaryProjector,
    getOwnershipGeneration: () => service.ownershipGeneration,
    getBindingRevision: () => (service as { bindingRevision?: number }).bindingRevision,
  });
  api.get<{ Querystring: { includeHidden?: string } }>(
    '/sessions',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            includeHidden: { enum: ['true', 'false', '1', '0'] },
          },
        },
      },
    },
    async (req, reply) => {
      const principal = principals.get(req);
      const includeHidden = req.query.includeHidden === 'true' || req.query.includeHidden === '1';
      await service.initializeOwnership();
      reply.header('Cache-Control', 'private, no-store');
      const isDefaultAdmin = !principal || (principal.role === 'admin' && principal.id === 'admin');
      if (isDefaultAdmin) {
        const preState = await adminSessionsCache.captureVolatileState();
        const fastHit = adminSessionsCache.getPreRead(includeHidden, preState.preReadKey);
        if (fastHit) {
          req.log.debug(
            {
              sessions: fastHit.sessionCount,
              revision: preState.catalogRevision,
              includeHidden,
              cached: true,
            },
            'pier.catalog.read',
          );
          return writeCachedAdminDiscovery(req, reply, fastHit);
        }
        const entry = await adminSessionsCache.runSingleFlight(includeHidden, async () => {
          const buildPreState = await adminSessionsCache.captureVolatileState();
          const nestedHit = adminSessionsCache.getPreRead(includeHidden, buildPreState.preReadKey);
          if (nestedHit) return nestedHit;
          const rawResult = await directory.read();
          const postState = await adminSessionsCache.captureVolatileState();
          const stableRead = buildPreState.volatileKey === postState.volatileKey;
          const { cacheKey, expiresAtMs } = adminSessionsCache.buildKey(
            rawResult,
            postState.volatileKey,
          );
          if (stableRead) {
            const cached = adminSessionsCache.get(includeHidden, cacheKey);
            if (cached) {
              if (!cached.preReadKey && postState.preReadKey && !rawResult.catalog.refreshState) {
                cached.preReadKey = postState.preReadKey;
              }
              return cached;
            }
          }
          const result = await filterCatalogForPrincipal(rawResult, principal, {
            includeHidden,
            archivedIds: postState.archivedIds,
          });
          const discoveryKey = includeHidden ? 'sessions-v1/hidden' : 'sessions-v1';
          const serialized = buildDiscoveryResponse(discoveryKey, {
            ...result,
            machineId: hostname(),
          });
          const nextEntry = adminSessionsCache.createEntry({
            key: cacheKey,
            ...(stableRead && !rawResult.catalog.refreshState && postState.preReadKey
              ? { preReadKey: postState.preReadKey }
              : {}),
            serialized,
            sessionCount: result.sessions.length,
            expiresAtMs,
          });
          if (stableRead) {
            adminSessionsCache.set(includeHidden, nextEntry);
          }
          return nextEntry;
        });
        req.log.debug(
          {
            sessions: entry.sessionCount,
            includeHidden,
            cached: false,
          },
          'pier.catalog.read',
        );
        return writeCachedAdminDiscovery(req, reply, entry);
      }
      const rawResult = await directory.read();
      const result = await filterCatalogForPrincipal(rawResult, principal, { includeHidden });
      req.log.debug(
        { sessions: result.sessions.length, revision: result.catalog.revision, includeHidden },
        'pier.catalog.read',
      );
      const baseKey =
        principal.role === 'user' ? 'sessions-v1/user/' + principal.id : 'sessions-v1';
      const discoveryKey = includeHidden ? baseKey + '/hidden' : baseKey;
      return writeDiscovery(req, reply, discoveryKey, { ...result, machineId: hostname() });
    },
  );
  api.post<{ Querystring: { includeHidden?: string } }>(
    '/sessions/refresh',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            includeHidden: { enum: ['true', 'false', '1', '0'] },
          },
        },
      },
    },
    async (req) => {
      requireAdmin(req);
      const includeHidden = req.query.includeHidden === 'true' || req.query.includeHidden === '1';
      const request = await events.requestCatalog();
      observer.wake();
      const refreshed = await directory.read(request);
      return {
        ...(await filterCatalogForPrincipal(refreshed, principals.get(req), { includeHidden })),
        machineId: hostname(),
      };
    },
  );
  api.post<{ Body: { sessionIds: string[] } }>(
    '/sessions/status',
    {
      bodyLimit: 32 * 1024,
      schema: { body: batchSessionStatusSchema },
    },
    async (req): Promise<{ statuses: SessionStatusSummary[] }> => {
      const principal = principals.get(req);
      const [catalog, archivedIds] = await Promise.all([
        directory.read(),
        journal.archivedSessionIds(archiveScopeForPrincipal(principal)),
      ]);
      const byId = new Map(catalog.sessions.map((s) => [s.id, s]));
      const deviceCache = new Map<
        string,
        Awaited<ReturnType<NonNullable<typeof hub>['store']['get']>>
      >();
      const statuses: SessionStatusSummary[] = [];
      for (const id of req.body.sessionIds) {
        if (principal?.role === 'user') {
          try {
            await authorizePrincipalSession(principal, 'read', id, req);
          } catch {
            statuses.push({ sessionId: id, found: false });
            continue;
          }
        }
        const found = byId.get(id);
        if (!found) {
          statuses.push({ sessionId: id, found: false });
          continue;
        }
        let storedDevice: Awaited<ReturnType<NonNullable<typeof hub>['store']['get']>> | undefined;
        if (found.device && hub) {
          if (deviceCache.has(found.device.id)) {
            storedDevice = deviceCache.get(found.device.id);
          } else {
            storedDevice = await hub.store.get(found.device.id);
            deviceCache.set(found.device.id, storedDevice);
          }
        }
        statuses.push({
          sessionId: id,
          found: true,
          title: found.title,
          agent: found.agent,
          cwd: found.cwd,
          updatedAt: found.updatedAt,
          activity: found.activity,
          ...(found.lastFailure && { lastFailure: found.lastFailure }),
          ...(archivedIds.has(id) && { archived: true }),
          ...(found.visibility && { visibility: found.visibility }),
          ...(found.ephemeral && { ephemeral: true }),
          ...(found.maxPermissionMode && { maxPermissionMode: found.maxPermissionMode }),
          ...(found.device && {
            device: {
              id: found.device.id,
              name: found.device.name,
              online: found.device.online,
              maintenance: storedDevice?.maintenance,
              ...(storedDevice?.platform && { platform: storedDevice.platform }),
            },
          }),
        });
      }
      return { statuses };
    },
  );
  api.get<{ Params: { id: string }; Querystring: TranscriptReadOptions & { turns?: string } }>(
    '/sessions/:id',
    {
      schema: {
        params,
        querystring: {
          type: 'object',
          properties: { turns: historyTurnCounts, toolBodies: toolBodyMode },
        },
      },
    },
    async (req) => {
      const options = {
        recentTurns: req.query.turns ? Number(req.query.turns) : undefined,
        toolBodies: req.query.toolBodies,
      };
      const rawDetail = await events.read(req.params.id, () =>
        service.read(req.params.id, options),
      );
      if (!shareGrants.has(req)) {
        sessionSearch.observeDetail(rawDetail);
      }
      const detail = await detailForRequest(req, rawDetail);
      quotaExhaustions.observeDetail(detail);
      req.log.debug(
        {
          agent: detail.session.agent,
          access: detail.access.mode,
          messages: detail.messages.length,
          turns: detail.turns?.length,
          windowed: !!detail.history,
          activity: detail.session.activity?.state,
        },
        'pier.read',
      );
      return detail;
    },
  );
  api.patch<{ Params: { id: string }; Body: { title: string | null } | { archived: boolean } }>(
    '/sessions/:id',
    {
      bodyLimit: 8192,
      schema: { params, body: patchSessionSchema },
    },
    async (req): Promise<SessionRenameResult | SessionArchiveResult> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '当前分享权限仅限访问指定的单个会话。', 403);
      }
      if ('archived' in req.body) {
        const sessionId = req.params.id;
        const scope = archiveScopeForPrincipal(principals.get(req));
        if (req.body.archived) {
          const detail = await service.read(sessionId, {
            recentTurns: 1,
            toolBodies: 'on-demand',
          });
          if (!canArchiveSession(detail.session)) {
            throw new PierError(
              'session_active',
              '运行中、等待确认或状态未知的会话不能归档。',
              409,
            );
          }
        } else {
          await resolveSessionForRename(sessionId);
        }
        const archived = await journal.setSessionArchived(sessionId, req.body.archived, scope);
        await events.notifyDirectoryChange();
        return { sessionId, archived };
      }
      const target = await resolveSessionForRename(req.params.id);
      const customTitle = await journal.setSessionTitle(req.params.id, req.body.title);
      const title = customTitle ?? (await target.getOriginalTitle());
      await events.notifyDirectoryChange();
      req.log.info(
        { session: req.params.id, hasCustomTitle: customTitle !== null },
        'pier.session.renamed',
      );
      return {
        sessionId: req.params.id,
        title,
        customTitle,
      };
    },
  );
  api.get<{
    Params: { id: string };
    Querystring: TranscriptReadOptions & { before: string; turns: string };
  }>(
    '/sessions/:id/history',
    {
      schema: {
        params,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['before', 'turns'],
          properties: {
            turns: historyTurnCounts,
            toolBodies: toolBodyMode,
            before: { type: 'string', minLength: 1, maxLength: historyLimits.cursorLength },
          },
        },
      },
    },
    async (req) => {
      const page = await service.readHistory(req.params.id, {
        before: req.query.before,
        turns: Number(req.query.turns),
        toolBodies: req.query.toolBodies,
      });
      req.log.debug(
        {
          messages: page.messages.length,
          turns: page.turns?.length,
          hasEarlier: !!page.history?.before,
        },
        'pier.history.read',
      );
      return page;
    },
  );
  api.get<{ Params: { id: string }; Querystring: ToolBodyRef }>(
    '/sessions/:id/tool-body',
    {
      schema: {
        params,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['turnId', 'itemId', 'revision'],
          properties: {
            turnId: { type: 'string', minLength: 1, maxLength: 256 },
            itemId: { type: 'string', minLength: 1, maxLength: 256 },
            revision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          },
        },
      },
    },
    async (req) => {
      const body = await service.readToolBody(req.params.id, req.query);
      req.log.debug({ turn: req.query.turnId, item: req.query.itemId }, 'pier.tool_body.read');
      return body;
    },
  );
  api.get<{ Params: { id: string } }>('/sessions/:id/live', { schema: { params } }, async (req) => {
    const { id } = req.params;
    if (service instanceof FederatedService && parseRemote(id)) return service.remoteLive(id);
    await service.authorize(id);
    return await events.readLive(id);
  });
  api.get<{ Params: { id: string } }>(
    '/sessions/:id/permission-modes',
    { schema: { params } },
    async (req) => {
      const modes = await service.sessionPermissionModes(req.params.id);
      const lock = await journal.sessionPermissionLock(req.params.id);
      if (!lock) return modes;
      return modes.filter((mode) => isPermissionModeWithinCeiling(mode.id, lock.maxPermissionMode));
    },
  );
}
