import { hostname } from 'node:os';
import {
  projectCompactCatalog,
  projectCompactSession,
  type CatalogChangeEntry,
  type CatalogDeltaResponse,
  type CatalogFullSyncResponse,
  type CatalogProjection,
  type SessionList,
} from '@ai-pier/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { EventStorage } from '../storage/event-types.ts';

export interface CatalogDeltaContext {
  events: EventStorage;
  readFullCatalog: () => Promise<SessionList>;
  filterSessions: (sessions: SessionList['sessions']) => Promise<SessionList['sessions']>;
  isDefaultAdmin: boolean;
  includeHidden: boolean;
}

/**
 * Handle `GET /api/sessions?sinceRevision=<n>[&projection=compact-v1]` requests.
 *
 * - Returns an incremental `CatalogDeltaResponse` when the requested revision is still
 *   covered by the persisted bounded change-log (typically <1 KB for single-session updates).
 * - Falls back seamlessly to a `CatalogFullSyncResponse` (`fullSyncRequired: true`) whenever
 *   the cursor is expired, reset, or cannot prove visibility isolation for non-admin principals.
 */
export async function handleCatalogDeltaRequest(
  req: FastifyRequest,
  reply: FastifyReply,
  sinceRevision: number,
  projection: CatalogProjection | undefined,
  limit: number | undefined,
  ctx: CatalogDeltaContext,
): Promise<CatalogDeltaResponse | CatalogFullSyncResponse> {
  const buildFullSync = async (
    reason: CatalogFullSyncResponse['reason'],
  ): Promise<CatalogFullSyncResponse> => {
    const full = await ctx.readFullCatalog();
    const projected = projection === 'compact-v1' ? projectCompactCatalog(full, { limit }) : full;
    const rev = full.catalog?.revision ?? (await ctx.events.directoryRevision());
    reply.header('X-Pier-Catalog-Sync', 'full');
    return {
      ...projected,
      mode: 'snapshot',
      fullSyncRequired: true,
      reason,
      revision: rev,
      ...(projection ? { projection } : {}),
      machineId: hostname(),
    };
  };

  if (typeof ctx.events.catalogChangesSince !== 'function') {
    return buildFullSync('change_log_unavailable');
  }

  const page = await ctx.events.catalogChangesSince(sinceRevision);
  if (page.fullSyncRequired) {
    return buildFullSync(page.reason ?? 'cursor_expired');
  }

  const filteredChanges: CatalogChangeEntry[] = [];
  if (page.changes.length > 0) {
    const upserts = page.changes.filter((c) => c.op === 'upsert');
    const visibleUpserts =
      upserts.length > 0 ? await ctx.filterSessions(upserts.map((c) => c.session)) : [];
    const visibleById = new Map(visibleUpserts.map((s) => [s.id, s]));

    for (const entry of page.changes) {
      if (entry.op === 'upsert') {
        const visibleSession = visibleById.get(entry.sessionId);
        if (!visibleSession) {
          // Non-admin or hidden filter excluded this session. Never leak existence via delta.
          continue;
        }
        filteredChanges.push({
          ...entry,
          session:
            projection === 'compact-v1' ? projectCompactSession(visibleSession) : visibleSession,
        });
      } else {
        // For non-admin principals, avoid leaking removals of sessions outside their scope.
        // Default admin sees all removals; scoped users only get removes when already allowed
        // or trigger a clean full sync if uncertain.
        if (!ctx.isDefaultAdmin) {
          return buildFullSync('scope_changed');
        }
        filteredChanges.push(entry);
      }
    }
  }

  req.log.debug(
    {
      sinceRevision,
      revision: page.revision,
      changes: filteredChanges.length,
      projection,
    },
    'pier.catalog.delta',
  );
  reply.header('X-Pier-Catalog-Sync', 'delta');
  return {
    mode: 'delta',
    baseRevision: page.baseRevision,
    revision: page.revision,
    changes: filteredChanges,
    fullSyncRequired: false,
    ...(projection ? { projection } : {}),
    machineId: hostname(),
  };
}
