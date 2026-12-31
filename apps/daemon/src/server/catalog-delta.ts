import { hostname } from 'node:os';
import {
  projectCompactCatalog,
  projectCompactSession,
  type CatalogChangeEntry,
  type CatalogDeltaResponse,
  type CatalogFullSyncResponse,
  type CatalogProjection,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isRemoteSessionId } from '../catalog-change-projector.ts';
import type { EventStorage } from '../storage/event-types.ts';

export interface CatalogDeltaContext {
  events: EventStorage;
  readFullCatalog: () => Promise<SessionList>;
  filterSessions: (sessions: SessionList['sessions']) => Promise<SessionList['sessions']>;
  projectSession?: (session: Session) => Promise<Session | undefined>;
  canDeliverRemove?: (sessionId: string, cwd: string) => Promise<boolean>;
  isDefaultAdmin: boolean;
  includeHidden: boolean;
}

/**
 * Handle `GET /api/sessions?sinceRevision=<n>[&projection=compact-v1]` requests.
 *
 * - Projects every incremental upsert through the same authoritative device/annotation/summary
 *   pipeline as the full catalog before principal filtering and compact projection.
 * - Returns an incremental `CatalogDeltaResponse` only when every entry in the revision window
 *   is proven complete and safely deliverable to the requesting principal.
 * - Falls back seamlessly to a `CatalogFullSyncResponse` (`fullSyncRequired: true`) whenever
 *   the cursor is expired, reset, remote device projection is incomplete, or any entry is
 *   filtered by ACL/visibility/hidden rules (preventing both unauthorized leaks and stale
 *   retention of revoked sessions).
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
    if (upserts.length > 0 && !ctx.projectSession) {
      return buildFullSync('scope_changed');
    }
    const projectedUpserts: Session[] = [];
    for (const entry of upserts) {
      const projected = await ctx.projectSession!(entry.session);
      if (!projected || (isRemoteSessionId(entry.sessionId) && !projected.device)) {
        return buildFullSync('scope_changed');
      }
      projectedUpserts.push(projected);
    }

    const visibleUpserts =
      projectedUpserts.length > 0 ? await ctx.filterSessions(projectedUpserts) : [];
    const visibleById = new Map(visibleUpserts.map((s) => [s.id, s]));

    for (const entry of page.changes) {
      if (entry.op === 'upsert') {
        const visibleSession = visibleById.get(entry.sessionId);
        if (!visibleSession) {
          // Do not advance client revision past an excluded/hidden/revoked session;
          // fall back to an authoritative full snapshot with zero leak.
          return buildFullSync('scope_changed');
        }
        filteredChanges.push({
          ...entry,
          session:
            projection === 'compact-v1' ? projectCompactSession(visibleSession) : visibleSession,
        });
      } else {
        if (!ctx.isDefaultAdmin) {
          return buildFullSync('scope_changed');
        }
        if (
          ctx.canDeliverRemove &&
          !(await ctx.canDeliverRemove(entry.sessionId, entry.cwd ?? ''))
        ) {
          return buildFullSync('scope_changed');
        }
        filteredChanges.push(entry);
      }
    }

    if (filteredChanges.length === 0) {
      return buildFullSync('scope_changed');
    }
  }

  const latestRevision = await ctx.events.directoryRevision();
  const hasMore = page.revision < latestRevision;
  req.log.debug(
    {
      sinceRevision,
      revision: page.revision,
      latestRevision,
      hasMore,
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
    ...(hasMore ? { hasMore: true, latestRevision } : {}),
    ...(projection ? { projection } : {}),
    machineId: hostname(),
  };
}
