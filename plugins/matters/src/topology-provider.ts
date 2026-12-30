import {
  SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  compareIsoTimestamps,
  sanitizeCapabilityText,
  type SessionTopologyDelegationStatus,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginCapabilityReadContext,
  PluginSessionTopologyProvider,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import type { DelegationStatus } from './model.ts';
import type { TopologyDelegationSummary, TopologyMatterSummary } from './store-topology.ts';
import type { MattersStoreLike } from './store-types.ts';

const OPEN_DELEGATION_STATUSES = new Set<DelegationStatus>([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

function mapDelegationStatus(
  status: DelegationStatus,
): SessionTopologyDelegationStatus | undefined {
  switch (status) {
    case 'active':
      return 'active';
    case 'reviewing':
      return 'reviewing';
    case 'waiting-approval':
      return 'waiting_approval';
    case 'needs-human':
      return 'needs_human';
    case 'paused-by-human':
      return 'paused';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return undefined;
  }
}

async function collectAncestorGroupIds(
  matter: TopologyMatterSummary,
  matterById: ReadonlyMap<string, TopologyMatterSummary>,
  canReadMatter: (candidate: TopologyMatterSummary) => Promise<boolean>,
): Promise<string[]> {
  const ancestors: string[] = [];
  const visited = new Set<string>([matter.id]);
  let cursor = matter.parentId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = matterById.get(cursor);
    if (!parent || parent.status === 'archived') break;
    if (await canReadMatter(parent)) {
      ancestors.push(parent.id);
    }
    cursor = parent.parentId;
  }
  return ancestors;
}

function pickPrimaryDelegationPerChild(
  delegations: readonly TopologyDelegationSummary[],
): Map<string, TopologyDelegationSummary> {
  const chosen = new Map<string, TopologyDelegationSummary>();
  for (const delegation of delegations) {
    if (!mapDelegationStatus(delegation.status)) continue;
    const prev = chosen.get(delegation.childSessionId);
    if (!prev) {
      chosen.set(delegation.childSessionId, delegation);
      continue;
    }
    const currOpen = OPEN_DELEGATION_STATUSES.has(delegation.status);
    const prevOpen = OPEN_DELEGATION_STATUSES.has(prev.status);
    if (currOpen !== prevOpen) {
      if (currOpen) chosen.set(delegation.childSessionId, delegation);
      continue;
    }
    if (compareIsoTimestamps(delegation.updatedAt, prev.updatedAt) >= 0) {
      chosen.set(delegation.childSessionId, delegation);
    }
  }
  return chosen;
}

type TopologyAuthHost = Pick<PierPluginServerHost, 'authorizeResource' | 'getRequestPrincipal'>;

/**
 * Exposes read-only generic session topology (group membership, ancestor group chain,
 * lead/member role, active managed-child flags, parent supervision, delegation status,
 * and sanitized goal/group summaries) to the Pier plugin host while strictly enforcing
 * Matter-level multi-tenant resource authorization.
 */
export function createMatterTopologyProvider(
  host: TopologyAuthHost,
  store: MattersStoreLike,
): PluginSessionTopologyProvider {
  return async (ctx?: PluginCapabilityReadContext) => {
    const principal =
      ctx?.principal ??
      (ctx?.request !== undefined ? host.getRequestPrincipal(ctx.request) : undefined);
    if (ctx?.request !== undefined && !principal) {
      return new Map();
    }

    const accessCache = new Map<string, boolean>();
    const canReadMatter = async (matter: TopologyMatterSummary): Promise<boolean> => {
      const cached = accessCache.get(matter.id);
      if (cached !== undefined) return cached;
      let allowed: boolean;
      if (!principal || principal.role === 'admin') {
        allowed = true;
      } else if (ctx?.request !== undefined) {
        allowed = await host.authorizeResource(ctx.request, 'read', {
          type: 'matter',
          id: matter.id,
          ...(matter.ownerId !== undefined && { ownerId: matter.ownerId }),
          ...(matter.scopeKey !== undefined && { scopeKey: matter.scopeKey }),
        });
      } else {
        allowed = matter.ownerId === principal.id;
      }
      accessCache.set(matter.id, allowed);
      return allowed;
    };

    const snapshot = store.readTopologySnapshot
      ? await store.readTopologySnapshot()
      : await store.workspaceSnapshot();
    const matterById = new Map<string, TopologyMatterSummary>(
      snapshot.matters.map((matter) => [matter.id, matter]),
    );
    const topology = new Map<string, SessionTopologyInfo>();

    for (const binding of snapshot.bindings) {
      if (binding.focused === false) continue;
      const matter = matterById.get(binding.matterId);
      if (!matter || matter.status === 'archived') continue;
      if (!(await canReadMatter(matter))) continue;
      const ancestorGroupIds = await collectAncestorGroupIds(matter, matterById, canReadMatter);
      const groupSummary = sanitizeCapabilityText(
        matter.summary,
        SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
      );
      topology.set(binding.sessionId, {
        groupId: matter.id,
        groupTitle: matter.title,
        ...(groupSummary !== undefined ? { groupSummary } : {}),
        ...(ancestorGroupIds.length > 0 ? { ancestorGroupIds } : {}),
        role: binding.role === 'coordinator' ? 'lead' : 'member',
        isManagedChild: false,
      });
    }

    const authorizedDelegations: TopologyDelegationSummary[] = [];
    for (const delegation of snapshot.delegations) {
      const matter = matterById.get(delegation.matterId);
      if (!matter || matter.status === 'archived') continue;
      if (!(await canReadMatter(matter))) continue;
      authorizedDelegations.push(delegation);
    }

    const primaryDelegations = pickPrimaryDelegationPerChild(authorizedDelegations);
    for (const delegation of primaryDelegations.values()) {
      const delegationStatus = mapDelegationStatus(delegation.status);
      if (!delegationStatus) continue;
      const isOpen = OPEN_DELEGATION_STATUSES.has(delegation.status);
      const matter = matterById.get(delegation.matterId);
      const activeMatter = matter && matter.status !== 'archived' ? matter : undefined;
      const existing = topology.get(delegation.childSessionId);
      if (!isOpen && !existing && !activeMatter) continue;

      const ancestorGroupIds = activeMatter
        ? await collectAncestorGroupIds(activeMatter, matterById, canReadMatter)
        : undefined;
      const groupSummary = activeMatter
        ? sanitizeCapabilityText(activeMatter.summary, SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH)
        : existing?.groupSummary;
      const goalSummary = sanitizeCapabilityText(
        delegation.goal,
        SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
      );
      const parentSessionId = delegation.supervisorSessionId?.trim() || undefined;

      topology.set(delegation.childSessionId, {
        ...(existing ?? {}),
        ...(activeMatter
          ? {
              groupId: activeMatter.id,
              groupTitle: activeMatter.title,
              ...(ancestorGroupIds && ancestorGroupIds.length > 0 ? { ancestorGroupIds } : {}),
            }
          : {}),
        ...(groupSummary !== undefined ? { groupSummary } : {}),
        ...(isOpen ? { role: 'managed_child' as const, isManagedChild: true } : {}),
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        delegationStatus,
        ...(goalSummary !== undefined ? { goalSummary } : {}),
      });
    }

    return topology;
  };
}
