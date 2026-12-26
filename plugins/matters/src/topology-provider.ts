import {
  SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  compareIsoTimestamps,
  sanitizeCapabilityText,
  type SessionTopologyDelegationStatus,
} from '@ai-pier/core';
import type { PluginSessionTopologyProvider, SessionTopologyInfo } from '@ai-pier/core/plugin';
import type { DelegationStatus, Matter, MatterDelegation } from './model.ts';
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

function collectAncestorGroupIds(
  matter: Matter,
  matterById: ReadonlyMap<string, Matter>,
): string[] {
  const ancestors: string[] = [];
  const visited = new Set<string>([matter.id]);
  let cursor = matter.parentId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = matterById.get(cursor);
    if (!parent || parent.status === 'archived') break;
    ancestors.push(parent.id);
    cursor = parent.parentId;
  }
  return ancestors;
}

function pickPrimaryDelegationPerChild(
  delegations: readonly MatterDelegation[],
): Map<string, MatterDelegation> {
  const chosen = new Map<string, MatterDelegation>();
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

/**
 * Exposes read-only generic session topology (group membership, ancestor group chain,
 * lead/member role, active managed-child flags, parent supervision, delegation status,
 * and sanitized goal/group summaries) to the Pier plugin host without coupling Core
 * or sibling plugins to Matters internals.
 */
export function createMatterTopologyProvider(
  store: MattersStoreLike,
): PluginSessionTopologyProvider {
  return async () => {
    const snapshot = await store.workspaceSnapshot();
    const matterById = new Map(snapshot.matters.map((matter) => [matter.id, matter]));
    const topology = new Map<string, SessionTopologyInfo>();

    for (const binding of snapshot.bindings) {
      const matter = matterById.get(binding.matterId);
      if (!matter || matter.status === 'archived') continue;
      const ancestorGroupIds = collectAncestorGroupIds(matter, matterById);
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

    const primaryDelegations = pickPrimaryDelegationPerChild(snapshot.delegations);
    for (const delegation of primaryDelegations.values()) {
      const delegationStatus = mapDelegationStatus(delegation.status);
      if (!delegationStatus) continue;
      const isOpen = OPEN_DELEGATION_STATUSES.has(delegation.status);
      const matter = matterById.get(delegation.matterId);
      const activeMatter = matter && matter.status !== 'archived' ? matter : undefined;
      const existing = topology.get(delegation.childSessionId);
      if (!isOpen && !existing && !activeMatter) continue;

      const ancestorGroupIds = activeMatter
        ? collectAncestorGroupIds(activeMatter, matterById)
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
