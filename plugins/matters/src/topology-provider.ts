import type { PluginSessionTopologyProvider, SessionTopologyInfo } from '@ai-pier/core/plugin';
import type { MattersStoreLike } from './store-types.ts';

const OPEN_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

/**
 * Exposes read-only generic session topology (group membership, lead/member role,
 * and active managed-child flags) to the Pier plugin host without coupling Core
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
      topology.set(binding.sessionId, {
        groupId: matter.id,
        groupTitle: matter.title,
        role: binding.role === 'coordinator' ? 'lead' : 'member',
        isManagedChild: false,
      });
    }

    for (const delegation of snapshot.delegations) {
      if (!OPEN_DELEGATION_STATUSES.has(delegation.status)) continue;
      const matter = matterById.get(delegation.matterId);
      const existing = topology.get(delegation.childSessionId);
      topology.set(delegation.childSessionId, {
        ...(existing ?? {}),
        ...(matter && matter.status !== 'archived'
          ? { groupId: matter.id, groupTitle: matter.title }
          : {}),
        role: 'managed_child',
        isManagedChild: true,
      });
    }

    return topology;
  };
}
