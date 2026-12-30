import type { FastifyInstance } from 'fastify';
import {
  collectMatterRoutingEvidence,
  type MatterRoutingEvidenceResponse,
} from '../routing-evidence.ts';
import type { MatterRouteContext } from './context.ts';

interface RoutingEvidenceQuerystring {
  query?: string;
  cwd?: string;
  matterIds?: string;
  scopeKind?: 'all' | 'groups';
  scopeGroupIds?: string;
  includeDescendants?: '0' | '1' | 'true' | 'false';
  isolatedGroupIds?: string;
  limit?: string;
}

function splitCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function registerRoutingEvidenceRoute(
  api: FastifyInstance,
  { host, store, canAccessMatter, assertNoMatterGrant }: MatterRouteContext,
) {
  api.get<{ Querystring: RoutingEvidenceQuerystring }>(
    '/matters/routing-evidence',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', maxLength: 256 },
            cwd: { type: 'string', maxLength: 4096 },
            matterIds: { type: 'string', maxLength: 4096 },
            scopeKind: { type: 'string', enum: ['all', 'groups'] },
            scopeGroupIds: { type: 'string', maxLength: 4096 },
            includeDescendants: { type: 'string', enum: ['0', '1', 'true', 'false'] },
            isolatedGroupIds: { type: 'string', maxLength: 4096 },
            limit: { type: 'string', pattern: '^[1-9][0-9]?$' },
          },
        },
      },
    },
    async (req): Promise<MatterRoutingEvidenceResponse> => {
      assertNoMatterGrant(req);
      const q = req.query;
      const includeDescendants =
        q.includeDescendants === undefined
          ? true
          : q.includeDescendants === '1' || q.includeDescendants === 'true';
      const targetMatterIds = splitCsvIds(q.matterIds);
      const limit = q.limit
        ? Number.parseInt(q.limit, 10)
        : targetMatterIds.length > 0
          ? Math.min(20, targetMatterIds.length)
          : 8;
      return collectMatterRoutingEvidence({
        host,
        store,
        req,
        canAccessMatter,
        query: {
          query: q.query,
          cwd: q.cwd,
          ...(targetMatterIds.length > 0 && { matterIds: targetMatterIds }),
          scopeKind: q.scopeKind ?? 'all',
          scopeGroupIds: splitCsvIds(q.scopeGroupIds),
          includeDescendants,
          isolatedGroupIds: splitCsvIds(q.isolatedGroupIds),
          limit,
        },
      });
    },
  );
}
