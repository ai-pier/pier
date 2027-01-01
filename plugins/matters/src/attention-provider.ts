import type { AttentionItem } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginAttentionContext,
  PluginAttentionFilter,
  PluginAttentionProvider,
} from '@ai-pier/core/plugin';
import { isExplicitlySettledMember, pickPreferredDelegation } from './delegation-precedence.ts';
import type { Matter, MatterDelegation } from './model.ts';
import {
  createParentCoordinatorLivenessChecker,
  resolveParentAlertHandling,
} from './parent-escalation-format.ts';
import type { MattersStoreLike } from './store-types.ts';

async function canReadMatter(
  host: Pick<PierPluginServerHost, 'authorizeResource'>,
  ctx: PluginAttentionContext,
  matter: Matter,
  accessCache: Map<string, boolean>,
): Promise<boolean> {
  const cached = accessCache.get(matter.id);
  if (cached !== undefined) return cached;
  let allowed = true;
  if (ctx.principal?.role === 'user') {
    allowed = ctx.request
      ? await host.authorizeResource(ctx.request, 'read', {
          type: 'matter',
          id: matter.id,
          ...(matter.ownerId !== undefined && { ownerId: matter.ownerId }),
          ...(matter.scopeKey !== undefined && { scopeKey: matter.scopeKey }),
        })
      : matter.ownerId === ctx.principal.id;
  }
  accessCache.set(matter.id, allowed);
  return allowed;
}

/**
 * Surfaces `needs-human` delegations into `GET /api/attention` while strictly
 * respecting multi-tenant Matter resource authorization.
 */
export function createMatterAttentionProvider(
  host: Pick<PierPluginServerHost, 'authorizeResource'> &
    Partial<Pick<PierPluginServerHost, 'listSessions' | 'log'>>,
  store: MattersStoreLike,
): PluginAttentionProvider {
  return async (ctx) => {
    const needingHuman = await store.listDelegations({ statuses: ['needs-human'] });
    const filterSet = ctx.sessionIds !== undefined ? new Set(ctx.sessionIds) : undefined;
    const matterCache = new Map<string, Matter | undefined>();
    const accessCache = new Map<string, boolean>();
    const isSessionLive = createParentCoordinatorLivenessChecker(host);
    const items: AttentionItem[] = [];
    for (const delegation of needingHuman) {
      if (filterSet && !filterSet.has(delegation.childSessionId)) {
        continue;
      }
      let matter: Matter | undefined;
      if (matterCache.has(delegation.matterId)) {
        matter = matterCache.get(delegation.matterId);
      } else {
        matter = await store.getMatter(delegation.matterId);
        matterCache.set(delegation.matterId, matter);
      }
      if (!matter) continue;
      if (!(await canReadMatter(host, ctx, matter, accessCache))) continue;
      const parentAlertFact = await resolveParentAlertHandling(store, delegation, {
        isSessionLive,
        host,
      });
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
          ...parentAlertFact,
        },
      });
    }
    return items;
  };
}

/**
 * Declares explicitly settled matter member sessions (`done`, `archived`, or terminal
 * `completed`/`cancelled` delegation without subsequent restoration) whose historical native
 * `failed` alerts should be suppressed from `GET /api/attention` and internal attention lists.
 */
export function createMatterAttentionFilter(
  host: Pick<PierPluginServerHost, 'authorizeResource'>,
  store: MattersStoreLike,
): PluginAttentionFilter {
  return async (ctx) => {
    if (ctx.sessionIds !== undefined && ctx.sessionIds.length === 0) {
      return { suppressedFailureSessionIds: new Set<string>() };
    }
    const source =
      ctx.sessionIds !== undefined
        ? await store.loadSettlementInputsForSessions(ctx.sessionIds)
        : await store.workspaceSnapshot();
    const filterSet = ctx.sessionIds !== undefined ? new Set(ctx.sessionIds) : undefined;
    const activeMatterById = new Map<string, Matter>(
      source.matters.filter((m) => m.status === 'active').map((m) => [m.id, m]),
    );
    if (activeMatterById.size === 0 || source.bindings.length === 0) {
      return { suppressedFailureSessionIds: new Set<string>() };
    }
    const accessCache = new Map<string, boolean>();
    const delegationByPair = new Map<string, MatterDelegation>();

    for (const delegation of source.delegations) {
      if (!activeMatterById.has(delegation.matterId)) continue;
      if (filterSet && !filterSet.has(delegation.childSessionId)) continue;
      const key = `${delegation.matterId}\0${delegation.childSessionId}`;
      delegationByPair.set(key, pickPreferredDelegation(delegationByPair.get(key), delegation));
    }

    const suppressedFailureSessionIds = new Set<string>();
    for (const binding of source.bindings) {
      if (binding.focused === false) continue;
      if (filterSet && !filterSet.has(binding.sessionId)) continue;
      const matter = activeMatterById.get(binding.matterId);
      if (!matter) continue;
      const canonicalDel = delegationByPair.get(`${binding.matterId}\0${binding.sessionId}`);
      if (!isExplicitlySettledMember(binding, canonicalDel)) continue;
      if (!(await canReadMatter(host, ctx, matter, accessCache))) continue;
      suppressedFailureSessionIds.add(binding.sessionId);
    }

    return { suppressedFailureSessionIds };
  };
}
