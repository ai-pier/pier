import type { Session } from '@ai-pier/core';
import type { MatterWorkspaceSnapshot } from '../model.ts';
import {
  COORDINATORS_SCOPE,
  STANDALONE_SCOPE,
  collectActiveSubtreeIds,
  findRootMatterId,
  model,
} from './sidebar-model.ts';

export interface PassiveRefreshSignalInput {
  sessions: readonly Session[];
  workspace: MatterWorkspaceSnapshot | undefined;
  effectiveScope: string;
  drillMatterId: string;
}

export interface PassiveRefreshSignalTracker {
  /**
   * Inspect a catalog snapshot and report whether a passive `catalogRevision`
   * change should bypass the 5s cooldown and refresh immediately.
   */
  observe(input: PassiveRefreshSignalInput): { bypassCooldown: boolean };
}

export function createPassiveRefreshSignalTracker(
  initialSessions: readonly Session[],
): PassiveRefreshSignalTracker {
  let knownSessionIds = new Set<string>(initialSessions.map((s) => s.id));
  let lastFocusedMatterKey = '';
  let lastFocusedVisibleCount: number | undefined;
  let lastMissingIds = new Set<string>();
  let lastMissingSignature = '';
  let lastEmptyMatterKey = '';

  return {
    observe({ sessions, workspace, effectiveScope, drillMatterId }) {
      const currentIds = new Set<string>();
      const newSessionIds: string[] = [];
      for (const s of sessions) {
        currentIds.add(s.id);
        if (!knownSessionIds.has(s.id)) {
          newSessionIds.push(s.id);
        }
      }
      knownSessionIds = currentIds;

      // A new ID missing from the previous workspace needs a membership check in every scope.
      const boundIds = newSessionIds.length
        ? new Set(workspace?.bindings.map((b) => b.sessionId))
        : undefined;
      let relevantNewSession = newSessionIds.some((id) => !boundIds?.has(id));
      let missingBindingNeedsRefresh = false;
      let missingBindingRecovered = false;
      let emptyMatterNeedsRefresh = false;
      let recoveredFromZeroVisible = false;

      if (
        workspace &&
        effectiveScope &&
        effectiveScope !== STANDALONE_SCOPE &&
        effectiveScope !== COORDINATORS_SCOPE
      ) {
        const m = model(workspace);
        if (m.matterById.has(effectiveScope)) {
          const targetMatterId =
            drillMatterId &&
            m.matterById.has(drillMatterId) &&
            findRootMatterId(m, drillMatterId) === effectiveScope
              ? drillMatterId
              : effectiveScope;
          const subtreeIds = collectActiveSubtreeIds(m, targetMatterId);

          // In focused-matter mode, only bypass cooldown for new sessions bound inside
          // the focused matter's subtree so bursts in unrelated matters stay throttled.
          for (const id of newSessionIds) {
            const binding = m.bindingBySession.get(id);
            if (binding && binding.workState !== 'archived' && subtreeIds.has(binding.matterId)) {
              relevantNewSession = true;
              break;
            }
          }

          const missingIds: string[] = [];
          let visibleCount = 0;
          for (const mid of subtreeIds) {
            for (const b of m.bindingsByMatter.get(mid) ?? []) {
              if (b.workState === 'archived') continue;
              if (currentIds.has(b.sessionId)) {
                visibleCount += 1;
              } else {
                missingIds.push(b.sessionId);
              }
            }
          }
          const sameMatter = lastFocusedMatterKey === targetMatterId;
          const prevVisible = sameMatter ? lastFocusedVisibleCount : undefined;
          if (prevVisible === 0 && visibleCount > 0) {
            recoveredFromZeroVisible = true;
          }
          if (sameMatter) {
            for (const prevMissingId of lastMissingIds) {
              if (currentIds.has(prevMissingId)) {
                missingBindingRecovered = true;
                break;
              }
            }
          }
          lastFocusedMatterKey = targetMatterId;
          lastFocusedVisibleCount = visibleCount;
          lastMissingIds = new Set(missingIds);

          // Deduplicate strictly by focused matter + exact sorted missing binding IDs so
          // unrelated matter updates bumping `workspace.revision` never reset the cooldown guard.
          if (missingIds.length > 0) {
            missingIds.sort();
            const sig = `${targetMatterId}:${missingIds.join(',')}`;
            if (sig !== lastMissingSignature) {
              lastMissingSignature = sig;
              missingBindingNeedsRefresh = true;
            }
          } else {
            lastMissingSignature = '';
          }

          if (visibleCount === 0) {
            if (targetMatterId !== lastEmptyMatterKey) {
              lastEmptyMatterKey = targetMatterId;
              emptyMatterNeedsRefresh = true;
            }
          } else {
            lastEmptyMatterKey = '';
          }
        }
      } else if (workspace && effectiveScope === COORDINATORS_SCOPE) {
        const m = model(workspace);
        for (const id of newSessionIds) {
          const binding = m.bindingBySession.get(id);
          if (binding?.role === 'coordinator' && binding.workState !== 'archived') {
            relevantNewSession = true;
            break;
          }
        }
      }

      return {
        bypassCooldown:
          relevantNewSession ||
          missingBindingNeedsRefresh ||
          missingBindingRecovered ||
          emptyMatterNeedsRefresh ||
          recoveredFromZeroVisible,
      };
    },
  };
}
