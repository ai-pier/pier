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
  let lastMissingSignature = '';
  let lastEmptyMatterKey = '';

  return {
    observe({ sessions, workspace, effectiveScope, drillMatterId }) {
      const currentIds = new Set<string>();
      let hasNewSessionId = false;
      for (const s of sessions) {
        currentIds.add(s.id);
        if (!knownSessionIds.has(s.id)) {
          hasNewSessionId = true;
        }
      }
      knownSessionIds = currentIds;

      let missingBindingNeedsRefresh = false;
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
          const prevVisible =
            lastFocusedMatterKey === targetMatterId ? lastFocusedVisibleCount : undefined;
          if (prevVisible === 0 && visibleCount > 0) {
            recoveredFromZeroVisible = true;
          }
          lastFocusedMatterKey = targetMatterId;
          lastFocusedVisibleCount = visibleCount;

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
      }

      return {
        bypassCooldown:
          hasNewSessionId ||
          missingBindingNeedsRefresh ||
          emptyMatterNeedsRefresh ||
          recoveredFromZeroVisible,
      };
    },
  };
}
