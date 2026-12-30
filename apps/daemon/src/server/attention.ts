import {
  PierError,
  computeSessionAttention,
  sortAttentionItems,
  type AttentionItem,
  type AttentionSnapshot,
} from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import { readJournalAttentionState } from './principal-state.ts';
import type { ServerContext } from '../server.ts';
export function registerAttentionRoutes(
  api: FastifyInstance,
  {
    policy,
    journal,
    directory,
    publishBusMessage,
    principals,
    archiveScopeForPrincipal,
    filterCatalogForPrincipal,
    authorizePrincipalSession,
    attentionProviders,
    attentionFilters,
  }: ServerContext,
) {
  api.get<{ Querystring: { sessionIds?: string } }>(
    '/attention',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionIds: { type: 'string', maxLength: 8192 },
          },
        },
      },
    },
    async (req): Promise<AttentionSnapshot> => {
      const principal = principals.get(req);
      const scope = principal?.id ?? 'admin';
      const [dismissals, archivedIds] = await Promise.all([
        journal.attentionDismissals(scope),
        journal.archivedSessionIds(archiveScopeForPrincipal(principal)),
      ]);
      const requestedIds =
        req.query.sessionIds !== undefined
          ? req.query.sessionIds
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean)
              .slice(0, 500)
          : undefined;
      const rawCatalog = await directory.read();
      const visible = await filterCatalogForPrincipal(rawCatalog, principal, { archivedIds });
      let visibleSessions = visible.sessions;
      if (principal?.role === 'user' && requestedIds?.length && policy?.authorizeSession) {
        const visibleSet = new Set(visibleSessions.map((s) => s.id));
        const byId = new Map(rawCatalog.sessions.map((s) => [s.id, s]));
        const extras = [];
        for (const id of requestedIds) {
          if (visibleSet.has(id)) continue;
          const candidate = byId.get(id);
          if (!candidate) continue;
          try {
            await authorizePrincipalSession(principal, 'read', id, req);
            extras.push(archivedIds.has(id) ? { ...candidate, archived: true } : candidate);
          } catch {
            /* Unauthorized session remains invisible. */
          }
        }
        if (extras.length) visibleSessions = [...visibleSessions, ...extras];
      }
      const coreItems = computeSessionAttention(visibleSessions, {
        dismissals,
        sessionIds: requestedIds,
      });
      const requestedSet = requestedIds !== undefined ? new Set(requestedIds) : undefined;
      const pluginItems: AttentionItem[] = [];
      for (const { pluginId, provider } of attentionProviders) {
        try {
          const supplied = await provider({
            principal,
            request: req,
            ...(requestedIds !== undefined && { sessionIds: requestedIds }),
          });
          for (const item of supplied ?? []) {
            if (requestedSet) {
              if (!item.sessionId || !requestedSet.has(item.sessionId)) continue;
            }
            pluginItems.push({
              ...item,
              source: item.source || pluginId,
            });
          }
        } catch (err) {
          req.log.warn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'attention_provider_failed',
            },
            'pier.plugin.attention_failed',
          );
        }
      }
      const candidateFailedSessionIds = [
        ...new Set(
          coreItems
            .filter(
              (item): item is AttentionItem & { sessionId: string } =>
                item.reason === 'failed' && Boolean(item.sessionId),
            )
            .map((item) => item.sessionId),
        ),
      ];
      const suppressedFailureIds = new Set<string>();
      if (candidateFailedSessionIds.length > 0 && attentionFilters.length > 0) {
        const candidateFailedSet = new Set(candidateFailedSessionIds);
        for (const { pluginId, filter } of attentionFilters) {
          try {
            const result = await filter({
              principal,
              request: req,
              sessionIds: candidateFailedSessionIds,
            });
            for (const sessionId of result?.suppressedFailureSessionIds ?? []) {
              if (candidateFailedSet.has(sessionId)) {
                suppressedFailureIds.add(sessionId);
              }
            }
          } catch (err) {
            req.log.warn(
              {
                plugin: pluginId,
                code: err instanceof PierError ? err.code : 'attention_filter_failed',
              },
              'pier.plugin.attention_filter_failed',
            );
          }
        }
      }
      const effectiveCoreItems = suppressedFailureIds.size
        ? coreItems.filter(
            (item) =>
              !(
                item.reason === 'failed' &&
                item.sessionId &&
                suppressedFailureIds.has(item.sessionId)
              ),
          )
        : coreItems;
      const items = sortAttentionItems([...effectiveCoreItems, ...pluginItems]);
      return {
        generatedAt: new Date().toISOString(),
        total: items.length,
        items,
        dismissals,
      };
    },
  );
  api.get('/attention/dismissals', async (req) => {
    const scope = principals.get(req)?.id ?? 'admin';
    return readJournalAttentionState(journal, scope);
  });
  api.post<{ Body: { items: Array<{ sessionId: string; updatedAt: string }> } }>(
    '/attention/dismiss',
    {
      bodyLimit: 64 * 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 500,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['sessionId', 'updatedAt'],
                properties: {
                  sessionId: { type: 'string', minLength: 1, maxLength: 512 },
                  updatedAt: { type: 'string', minLength: 1, maxLength: 64 },
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const scope = principals.get(req)?.id ?? 'admin';
      const state =
        typeof journal.dismissAttentionState === 'function'
          ? await journal.dismissAttentionState(req.body.items, scope)
          : { dismissals: await journal.dismissAttention(req.body.items, scope), revision: 0 };
      const sessionIds = req.body.items.map((item) => item.sessionId);
      publishBusMessage({
        type: 'attention.changed',
        scope,
        revision: state.revision,
        action: 'dismiss',
        ...(sessionIds.length <= 64 ? { sessionIds } : {}),
      });
      return state;
    },
  );
  api.post<{ Body: { sessionIds?: string[] } }>(
    '/attention/restore',
    {
      bodyLimit: 32 * 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionIds: {
              type: 'array',
              maxItems: 500,
              items: { type: 'string', minLength: 1, maxLength: 512 },
            },
          },
        },
      },
    },
    async (req) => {
      const scope = principals.get(req)?.id ?? 'admin';
      const state =
        typeof journal.restoreAttentionState === 'function'
          ? await journal.restoreAttentionState(req.body.sessionIds, scope)
          : { dismissals: await journal.restoreAttention(req.body.sessionIds, scope), revision: 0 };
      publishBusMessage({
        type: 'attention.changed',
        scope,
        revision: state.revision,
        action: 'restore',
        ...(req.body.sessionIds && req.body.sessionIds.length <= 64
          ? { sessionIds: req.body.sessionIds }
          : {}),
      });
      return state;
    },
  );
}
