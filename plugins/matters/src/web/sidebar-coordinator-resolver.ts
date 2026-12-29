import type { Session } from '@ai-pier/core';
import type { PierCoordinatorResolverContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import {
  STANDALONE_SCOPE,
  COORDINATORS_SCOPE,
  model,
  type MatterModel,
  getMatterAncestors,
  collectActiveSubtreeIds,
  getDelegationForBinding,
  isLiveDelegation,
} from './sidebar-model.ts';

export function createCoordinatorResolver(
  host: PierWebPluginHost,
  getWorkspace: () => MatterWorkspaceSnapshot | undefined,
  resolveEffectiveScope: (
    m: MatterModel,
    allSessions: readonly Session[],
    selectedSessionId?: string,
    dismissals?: Readonly<Record<string, string>>,
  ) => string,
  getDrillMatterId: () => string,
) {
  const excludedSessionCache = new WeakMap<MatterWorkspaceSnapshot, ReadonlySet<string>>();

  function getExcludedCandidateSessionIds(workspace: MatterWorkspaceSnapshot): ReadonlySet<string> {
    const cached = excludedSessionCache.get(workspace);
    if (cached) return cached;
    const excluded = new Set<string>();
    const inactiveMatterIds = new Set<string>();
    for (const matter of workspace.matters ?? []) {
      if (matter.status !== 'active') inactiveMatterIds.add(matter.id);
    }
    for (const binding of workspace.bindings ?? []) {
      if (binding.workState === 'archived' || inactiveMatterIds.has(binding.matterId)) {
        excluded.add(binding.sessionId);
      }
    }
    for (const delegation of workspace.delegations ?? []) {
      if (isLiveDelegation(delegation)) {
        excluded.add(delegation.childSessionId);
      }
    }
    excludedSessionCache.set(workspace, excluded);
    return excluded;
  }

  function isCoordinatorCandidateAllowed(session: Session): boolean {
    const workspace = getWorkspace();
    if (!workspace) return true;
    return !getExcludedCandidateSessionIds(workspace).has(session.id);
  }

  function resolveActiveCoordinator(context?: PierCoordinatorResolverContext): string | undefined {
    const workspace = getWorkspace();
    if (!workspace) return undefined;
    const state = host.getState();
    const requireHubLocal = context?.targetScope === 'hub-local';
    const onlineById = new Map<string, Session>();
    for (const s of state.sessions) {
      if (
        !s.archived &&
        s.visibility !== 'hidden' &&
        s.device?.online !== false &&
        (!requireHubLocal || !s.device)
      ) {
        onlineById.set(s.id, s);
      }
    }
    if (onlineById.size === 0) return undefined;

    const m = model(workspace);
    const pickBestCoordinator = (matterIds: Iterable<string>): string | undefined => {
      const candidates: Array<{ binding: MatterSessionBinding; session: Session }> = [];
      for (const mid of matterIds) {
        for (const binding of m.bindingsByMatter.get(mid) ?? []) {
          if (binding.role !== 'coordinator' || binding.workState === 'archived') continue;
          const session = onlineById.get(binding.sessionId);
          if (session && !isLiveDelegation(getDelegationForBinding(m, binding))) {
            candidates.push({ binding, session });
          }
        }
      }
      if (candidates.length === 0) return undefined;
      if (state.selectedSessionId) {
        const selectedCoord = candidates.find((c) => c.session.id === state.selectedSessionId);
        if (selectedCoord) return selectedCoord.session.id;
      }
      candidates.sort((a, b) => {
        const aActive = a.binding.workState === 'active' ? 1 : 0;
        const bActive = b.binding.workState === 'active' ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        return (
          compareMatterTimestamps(
            b.binding.lastReplyAt || b.session.updatedAt || '',
            a.binding.lastReplyAt || a.session.updatedAt || '',
          ) || a.session.id.localeCompare(b.session.id)
        );
      });
      return candidates[0]?.session.id;
    };

    const pickForMatter = (matterId: string): string | undefined => {
      if (!m.matterById.has(matterId)) return undefined;
      const inSubtree = pickBestCoordinator(collectActiveSubtreeIds(m, matterId));
      if (inSubtree) return inSubtree;
      const ancestors = getMatterAncestors(m, matterId).reverse();
      for (const anc of ancestors) {
        if (anc.id === matterId) continue;
        const inAnc = pickBestCoordinator([anc.id]);
        if (inAnc) return inAnc;
      }
      return undefined;
    };

    // Always lock resolution to the active matter of the currently selected session.
    // If that matter has no eligible coordinator, return undefined directly rather than
    // falling back to a stale localStorage scope belonging to a different matter.
    if (state.selectedSessionId) {
      const selectedBinding = m.bindingBySession.get(state.selectedSessionId);
      if (
        selectedBinding &&
        selectedBinding.workState !== 'archived' &&
        m.matterById.has(selectedBinding.matterId)
      ) {
        return pickForMatter(selectedBinding.matterId);
      }
    }

    const effective = resolveEffectiveScope(
      m,
      state.sessions,
      state.selectedSessionId,
      state.dismissals,
    );
    if (effective === STANDALONE_SCOPE) return undefined;
    if (effective === COORDINATORS_SCOPE) {
      return pickBestCoordinator(m.matterById.keys());
    }

    const drillMatterId = getDrillMatterId();
    const targetMatterId =
      drillMatterId && m.matterById.has(drillMatterId) ? drillMatterId : effective;
    return pickForMatter(targetMatterId);
  }

  return {
    isCoordinatorCandidateAllowed,
    resolveActiveCoordinator,
  };
}
