import type { PluginSessionTopologyProvider, SessionTopologyInfo } from '@ai-pier/core/plugin';
import type { Matter } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

const OPEN_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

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

/**
 * Exposes read-only generic session topology (group membership, ancestor group chain,
 * lead/member role, and active managed-child flags) to the Pier plugin host without
 * coupling Core or sibling plugins to Matters internals.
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
      topology.set(binding.sessionId, {
        groupId: matter.id,
        groupTitle: matter.title,
        ...(ancestorGroupIds.length > 0 ? { ancestorGroupIds } : {}),
        role: binding.role === 'coordinator' ? 'lead' : 'member',
        isManagedChild: false,
      });
    }

    for (const delegation of snapshot.delegations) {
      if (!OPEN_DELEGATION_STATUSES.has(delegation.status)) continue;
      const matter = matterById.get(delegation.matterId);
      const existing = topology.get(delegation.childSessionId);
      const ancestorGroupIds =
        matter && matter.status !== 'archived'
          ? collectAncestorGroupIds(matter, matterById)
          : undefined;
      topology.set(delegation.childSessionId, {
        ...(existing ?? {}),
        ...(matter && matter.status !== 'archived'
          ? {
              groupId: matter.id,
              groupTitle: matter.title,
              ...(ancestorGroupIds && ancestorGroupIds.length > 0 ? { ancestorGroupIds } : {}),
            }
          : {}),
        role: 'managed_child',
        isManagedChild: true,
      });
    }

    return topology;
  };
}
