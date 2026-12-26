import type { FastifyInstance } from 'fastify';
import { PierError, type SessionTopologyInfo, type SessionTopologyResponse } from '@ai-pier/core';
import {
  READ_CURSOR_MAX_BATCH,
  READ_CURSOR_MAX_SESSION_ID_LENGTH,
  isForbiddenReadCursorKey,
} from '../storage/read-cursors.ts';
import { sanitizeSessionTopologyInfo } from './topology-sanitize.ts';
import type { ServerContext } from '../server.ts';

function createSafeTopologyMap(): Record<string, SessionTopologyInfo> {
  return Object.create(null) as Record<string, SessionTopologyInfo>;
}

function parseRequestedSessionIds(raw?: string): Set<string> | undefined {
  if (raw === undefined) return undefined;
  const parsed = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (parsed.length > READ_CURSOR_MAX_BATCH) {
    throw new PierError(
      'invalid_request',
      `单次最多查询 ${READ_CURSOR_MAX_BATCH} 个会话的拓扑信息。`,
      400,
    );
  }
  const result = new Set<string>();
  for (const id of parsed) {
    if (id.length > READ_CURSOR_MAX_SESSION_ID_LENGTH || isForbiddenReadCursorKey(id)) {
      throw new PierError('invalid_request', 'sessionIds 包含非法会话标识。', 400);
    }
    result.add(id);
  }
  return result;
}

export function registerSessionTopologyRoutes(
  api: FastifyInstance,
  { shareGrants, principals, directory, filterCatalogForPrincipal, pluginBindings }: ServerContext,
) {
  api.get<{ Querystring: { sessionIds?: string } }>(
    '/sessions/topology',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionIds: { type: 'string', maxLength: 16_384 },
          },
        },
      },
    },
    async (req): Promise<SessionTopologyResponse> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权访问会话拓扑信息。', 403);
      }
      const requestedIds = parseRequestedSessionIds(req.query.sessionIds);
      const principal = principals.get(req);
      const availability = pluginBindings.readCapabilityAvailability(principal).topology;
      if (!availability.hasProvider) {
        return {
          available: false,
          hasProvider: false,
          providerCount: 0,
          reason: 'no_provider',
          items: createSafeTopologyMap(),
        };
      }
      if (requestedIds && requestedIds.size === 0) {
        return {
          available: true,
          hasProvider: true,
          providerCount: availability.providerCount,
          reason: 'empty',
          items: createSafeTopologyMap(),
        };
      }

      const [overview, rawCatalog] = await Promise.all([
        pluginBindings.readSessionTopologyOverview({
          ...(principal && { principal }),
          request: req,
        }),
        directory.read(),
      ]);
      const visibleCatalog = principal
        ? await filterCatalogForPrincipal(rawCatalog, principal)
        : rawCatalog;
      const visibleSessionIds = new Set(visibleCatalog.sessions.map((s) => s.id));

      const items = createSafeTopologyMap();
      let count = 0;
      for (const [sessionId, info] of overview.items.entries()) {
        if (!sessionId || isForbiddenReadCursorKey(sessionId)) continue;
        if (!visibleSessionIds.has(sessionId)) continue;
        if (requestedIds && !requestedIds.has(sessionId)) continue;
        const sanitized = sanitizeSessionTopologyInfo(info);
        if (sanitized.parentSessionId && !visibleSessionIds.has(sanitized.parentSessionId)) {
          delete sanitized.parentSessionId;
        }
        items[sessionId] = sanitized;
        count += 1;
      }

      return {
        available: overview.available,
        hasProvider: overview.hasProvider,
        providerCount: overview.providerCount,
        ...(count === 0 && { reason: 'empty' as const }),
        items,
      };
    },
  );
}
