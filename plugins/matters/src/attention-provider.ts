import type { AttentionItem } from '@ai-pier/core';
import type { PierPluginServerHost, PluginAttentionProvider } from '@ai-pier/core/plugin';
import type { MattersStoreLike } from './store-types.ts';

/**
 * Surfaces `needs-human` delegations into `GET /api/attention` while strictly
 * respecting multi-tenant Matter resource authorization.
 */
export function createMatterAttentionProvider(
  host: Pick<PierPluginServerHost, 'authorizeResource'>,
  store: MattersStoreLike,
): PluginAttentionProvider {
  return async (ctx) => {
    const needingHuman = await store.listDelegations({ statuses: ['needs-human'] });
    const filterSet = ctx.sessionIds !== undefined ? new Set(ctx.sessionIds) : undefined;
    const items: AttentionItem[] = [];
    for (const delegation of needingHuman) {
      if (filterSet && !filterSet.has(delegation.childSessionId)) {
        continue;
      }
      const matter = await store.getMatter(delegation.matterId);
      if (!matter) continue;
      if (ctx.principal?.role === 'user') {
        const allowed = ctx.request
          ? await host.authorizeResource(ctx.request, 'read', {
              type: 'matter',
              id: matter.id,
              ...(matter.ownerId !== undefined && { ownerId: matter.ownerId }),
              ...(matter.scopeKey !== undefined && { scopeKey: matter.scopeKey }),
            })
          : matter.ownerId === ctx.principal.id;
        if (!allowed) continue;
      }
      items.push({
        id: `plugin:matters:delegation:${delegation.id}`,
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: `${matter.title}: ${delegation.goal}`,
        ...(delegation.escalation?.reason || delegation.lastSummary
          ? { summary: delegation.escalation?.reason ?? delegation.lastSummary }
          : {}),
        sessionId: delegation.childSessionId,
        resourceId: delegation.id,
        parentResourceId: matter.id,
        at: delegation.escalation?.raisedAt ?? delegation.updatedAt,
        dismissible: false,
        metadata: {
          matterId: matter.id,
          matterTitle: matter.title,
          delegationId: delegation.id,
          supervisorSessionId: delegation.supervisorSessionId,
          childSessionId: delegation.childSessionId,
          status: delegation.status,
          escalationRevision: delegation.escalationRevision,
          options: delegation.escalation?.options ?? [],
        },
      });
    }
    return items;
  };
}
