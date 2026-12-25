import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  type BootstrapMatterResult,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import {
  STANDALONE_SCOPE,
  COORDINATORS_SCOPE,
  model,
  type MatterModel,
  findRootMatterId,
  getMatterAncestors,
  collectActiveSubtreeIds,
  computeSubtreeStats,
} from './sidebar-model.ts';
import {
  SCOPE_STORAGE_KEY,
  DRILL_STORAGE_KEY,
  COORD_READ_STORAGE_KEY,
  LAST_SESSION_BY_SCOPE_KEY,
  readParallelTreeEnabled,
  readStorageString,
  writeStorageString,
  readStorageMap,
  writeStorageMap,
  readStorageStringMap,
  writeStorageStringMap,
} from './sidebar-storage.ts';
import { isEffectivelyArchivedSession } from './standalone-hot.ts';
import { createCoordinatorResolver } from './sidebar-coordinator-resolver.ts';

export { readStorageMap, writeStorageMap };

export const PASSIVE_MATTER_REFRESH_COOLDOWN_MS = 5_000;

export interface SidebarScopeOptions {
  /** Minimum cooldown between passive `catalogRevision`-driven workspace refreshes. Default 5000 ms. */
  cooldownMs?: number;
  now?: () => number;
}

export interface EffectiveFilterScope {
  /** '' = across all scopes, STANDALONE_SCOPE, COORDINATORS_SCOPE, or root matter ID. */
  scope: string;
  /** Optional sub-matter ID inside the root matter when `scope` is a root matter ID. */
  drillId: string;
}

export type SidebarScope = ReturnType<typeof createSidebarScope>;

export function createSidebarScope(
  host: PierWebPluginHost,
  getWorkspace: () => MatterWorkspaceSnapshot | undefined,
  refresh: () => void,
  options?: SidebarScopeOptions,
) {
  const cooldownMs = options?.cooldownMs ?? PASSIVE_MATTER_REFRESH_COOLDOWN_MS;
  const now = options?.now ?? Date.now;
  let revision = host.getState().catalogRevision;
  let manualRefreshEpoch = host.getState().manualRefreshEpoch ?? 0;
  let lastRefreshAt = 0;
  let pendingRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function clearPendingRefresh() {
    if (pendingRefreshTimer !== undefined) {
      clearTimeout(pendingRefreshTimer);
      pendingRefreshTimer = undefined;
    }
  }

  function runRefreshNow() {
    clearPendingRefresh();
    lastRefreshAt = now();
    refresh();
  }

  function schedulePassiveRefresh() {
    if (disposed) return;
    const elapsed = now() - lastRefreshAt;
    if (lastRefreshAt === 0 || elapsed >= cooldownMs) {
      runRefreshNow();
      return;
    }
    if (pendingRefreshTimer === undefined) {
      const waitMs = Math.max(0, cooldownMs - elapsed);
      pendingRefreshTimer = setTimeout(() => {
        pendingRefreshTimer = undefined;
        if (disposed) return;
        lastRefreshAt = now();
        refresh();
      }, waitMs);
    }
  }

  function markRefreshed() {
    clearPendingRefresh();
    lastRefreshAt = now();
  }

  // Layer 1: Persistent normal-mode sidebar scope (when hasActiveFilter === false).
  let focusedScope = readStorageString(SCOPE_STORAGE_KEY);
  let drillMatterId = readStorageString(DRILL_STORAGE_KEY);

  // Layer 2: Orthogonal filter-mode scope overlay (when hasActiveFilter === true).
  // Empty string means "across all scopes" so entering Running / Attention / Search
  // surfaces every matching session across matters + standalone until narrowed.
  let filterActive = false;
  let filterScope = '';
  let filterDrillMatterId = '';

  const coordReadAt: Record<string, string> = readStorageStringMap(COORD_READ_STORAGE_KEY);
  let coordReadVersion = 0;
  const lastSessionByScope: Record<string, string> =
    readStorageStringMap(LAST_SESSION_BY_SCOPE_KEY);
  let selectionInitialized = false;
  let lastSyncedSessionId = host.getState().selectedSessionId ?? '';

  function persistNormalScope(nextScope: string, nextDrill: string) {
    focusedScope = nextScope;
    drillMatterId = nextDrill;
    writeStorageString(SCOPE_STORAGE_KEY, nextScope);
    writeStorageString(DRILL_STORAGE_KEY, nextDrill);
  }

  function syncCoordReadCursors(explicitReadSessionId?: string): boolean {
    const workspace = getWorkspace();
    if (!workspace) return false;
    const m = model(workspace);
    const state = host.getState();
    const sessionById = new Map(state.sessions.map((s) => [s.id, s]));
    const visibleNow = typeof document === 'undefined' || document.visibilityState === 'visible';
    const activeSelected = visibleNow ? (state.selectedSessionId ?? '') : '';
    let changed = false;
    for (const b of m.bindingBySession.values()) {
      if (b.role !== 'coordinator') continue;
      const session = sessionById.get(b.sessionId);
      const existing = coordReadAt[b.sessionId];
      // Initialize baseline on first sight so pre-existing coordinators do not flash blue dots on upgrade.
      if (!existing) {
        const baseline = b.lastReplyAt || session?.updatedAt || b.updatedAt;
        if (baseline) {
          coordReadAt[b.sessionId] = baseline;
          changed = true;
        }
        continue;
      }
      if (
        (b.sessionId === activeSelected || b.sessionId === explicitReadSessionId) &&
        b.lastReplyAt &&
        compareMatterTimestamps(b.lastReplyAt, existing) > 0
      ) {
        coordReadAt[b.sessionId] = b.lastReplyAt;
        changed = true;
      }
    }
    if (changed) {
      coordReadVersion += 1;
      writeStorageStringMap(COORD_READ_STORAGE_KEY, coordReadAt);
    }
    return changed;
  }

  function markCoordinatorRead(sessionId: string) {
    if (syncCoordReadCursors(sessionId)) {
      host.invalidate();
    }
  }

  function recordSessionForScope(sessionId: string) {
    const workspace = getWorkspace();
    if (!sessionId || !workspace) return;
    const m = model(workspace);
    const binding = m.bindingBySession.get(sessionId);
    let changed = false;
    if (binding) {
      for (const anc of getMatterAncestors(m, binding.matterId)) {
        if (lastSessionByScope[anc.id] !== sessionId) {
          lastSessionByScope[anc.id] = sessionId;
          changed = true;
        }
      }
    } else if (host.getState().sessions.some((s) => s.id === sessionId)) {
      if (lastSessionByScope[STANDALONE_SCOPE] !== sessionId) {
        lastSessionByScope[STANDALONE_SCOPE] = sessionId;
        changed = true;
      }
    }
    if (changed) {
      writeStorageStringMap(LAST_SESSION_BY_SCOPE_KEY, lastSessionByScope);
    }
  }

  function resolveAutoSessionForTarget(
    m: MatterModel,
    targetScope: string,
    sessions: readonly Session[],
  ): string | undefined {
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    if (targetScope === STANDALONE_SCOPE) {
      const rememberedId = lastSessionByScope[STANDALONE_SCOPE];
      if (rememberedId && sessionById.has(rememberedId) && !m.bindingBySession.has(rememberedId)) {
        return rememberedId;
      }
      const standalones = sessions
        .filter((s) => !m.bindingBySession.has(s.id))
        .sort(
          (a, b) =>
            compareMatterTimestamps(b.updatedAt ?? '', a.updatedAt ?? '') ||
            a.id.localeCompare(b.id),
        );
      return standalones[0]?.id;
    }
    if (!m.matterById.has(targetScope)) return undefined;
    const subtree = collectActiveSubtreeIds(m, targetScope);
    // 1. Restore last opened session if still in this matter's active subtree and not archived.
    const rememberedId = lastSessionByScope[targetScope];
    if (rememberedId) {
      const rememberedBinding = m.bindingBySession.get(rememberedId);
      if (
        rememberedBinding &&
        subtree.has(rememberedBinding.matterId) &&
        rememberedBinding.workState !== 'archived' &&
        sessionById.has(rememberedId)
      ) {
        return rememberedId;
      }
    }
    const candidates: Array<{ binding: MatterSessionBinding; session: Session }> = [];
    for (const mid of subtree) {
      for (const b of m.bindingsByMatter.get(mid) ?? []) {
        if (b.workState === 'archived') continue;
        const s = sessionById.get(b.sessionId);
        if (s) candidates.push({ binding: b, session: s });
      }
    }
    if (candidates.length === 0) return undefined;
    // 2. Fallback to the most recently active unarchived coordinator (prefer workState === 'active' over 'done').
    const coordinators = candidates
      .filter((c) => c.binding.role === 'coordinator')
      .sort((a, b) => {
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
    if (coordinators.length > 0) return coordinators[0].session.id;
    // 3. Fallback to the most recently active unarchived member session.
    const members = [...candidates].sort((a, b) => {
      const aActive = a.binding.workState === 'active' ? 1 : 0;
      const bActive = b.binding.workState === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (
        compareMatterTimestamps(b.session.updatedAt ?? '', a.session.updatedAt ?? '') ||
        a.session.id.localeCompare(b.session.id)
      );
    });
    return members[0]?.session.id;
  }

  /**
   * Synchronize the filter-mode boundary from the sidebar host (idempotent & render-safe:
   * never calls `host.invalidate()` because callers invoke it synchronously inside partition/render).
   * - Entering filter mode resets `filterScope` to '' (across all scopes).
   * - Exiting filter mode promotes an explicit `filterScope` into persistent `focusedScope`
   *   so returning to "All" stays smoothly on the narrowed scope, or restores the previous
   *   `focusedScope` untouched when the user stayed on "across all scopes".
   */
  function syncFilterActive(nextActive: boolean) {
    if (nextActive === filterActive) return;
    filterActive = nextActive;
    if (nextActive) {
      filterScope = '';
      filterDrillMatterId = '';
      return;
    }
    if (filterScope) {
      persistNormalScope(filterScope, filterDrillMatterId);
    }
    filterScope = '';
    filterDrillMatterId = '';
  }

  function setFilterScope(nextScope: string, nextDrill = '') {
    filterActive = true;
    filterScope = nextScope;
    filterDrillMatterId =
      nextScope === STANDALONE_SCOPE || nextScope === COORDINATORS_SCOPE ? '' : nextDrill;
    host.invalidate();
  }

  function toggleFilterScope(targetScope: typeof STANDALONE_SCOPE | typeof COORDINATORS_SCOPE) {
    filterActive = true;
    if (filterScope === targetScope && !filterDrillMatterId) {
      filterScope = '';
      filterDrillMatterId = '';
    } else {
      filterScope = targetScope;
      filterDrillMatterId = '';
    }
    host.invalidate();
  }

  function clearFilterScope() {
    if (!filterScope && !filterDrillMatterId) return;
    filterScope = '';
    filterDrillMatterId = '';
    host.invalidate();
  }

  function resolveEffectiveFilterScope(m: MatterModel): EffectiveFilterScope {
    if (!filterActive || !filterScope) return { scope: '', drillId: '' };
    if (filterScope === STANDALONE_SCOPE || filterScope === COORDINATORS_SCOPE) {
      return { scope: filterScope, drillId: '' };
    }
    if (!m.matterById.has(filterScope)) {
      return { scope: '', drillId: '' };
    }
    const rootId = findRootMatterId(m, filterScope) ?? filterScope;
    const validDrill =
      filterDrillMatterId &&
      m.matterById.has(filterDrillMatterId) &&
      findRootMatterId(m, filterDrillMatterId) === rootId
        ? filterDrillMatterId
        : filterScope !== rootId
          ? filterScope
          : '';
    return { scope: rootId, drillId: validDrill };
  }

  function setScope(nextScope: string, nextDrill = '', options?: { autoSelect?: boolean }) {
    filterScope = '';
    filterDrillMatterId = '';
    persistNormalScope(nextScope, nextDrill);
    const workspace = getWorkspace();
    if (options?.autoSelect && workspace && nextScope !== COORDINATORS_SCOPE) {
      const isSplitPane = typeof window === 'undefined' || window.innerWidth > 760;
      if (isSplitPane) {
        const targetKey = nextDrill || nextScope;
        const m = model(workspace);
        const state = host.getState();
        const pickedId = resolveAutoSessionForTarget(m, targetKey, state.sessions);
        if (pickedId) {
          selectionInitialized = true;
          lastSyncedSessionId = pickedId;
          recordSessionForScope(pickedId);
          syncCoordReadCursors(pickedId);
          if (pickedId !== state.selectedSessionId) {
            host.selectSession(pickedId);
          }
        }
      }
    }
    host.invalidate();
  }

  function resolveEffectiveScope(
    m: MatterModel,
    allSessions: readonly Session[],
    selectedSessionId?: string,
    dismissals?: Readonly<Record<string, string>>,
  ): string {
    const roots = m.childrenByParent.get('__root__') ?? [];
    if (roots.length === 0) return STANDALONE_SCOPE;
    if (focusedScope === STANDALONE_SCOPE) return STANDALONE_SCOPE;
    if (focusedScope === COORDINATORS_SCOPE) return COORDINATORS_SCOPE;
    if (focusedScope && m.matterById.has(focusedScope)) {
      return findRootMatterId(m, focusedScope) ?? roots[0].id;
    }
    const sessionMap = new Map(allSessions.map((s) => [s.id, s]));
    const attentionRoot = roots.find(
      (r) => computeSubtreeStats(m, r.id, sessionMap, dismissals).needsHuman > 0,
    );
    if (attentionRoot) return attentionRoot.id;
    if (selectedSessionId) {
      const b = m.bindingBySession.get(selectedSessionId);
      if (b) {
        const rootId = findRootMatterId(m, b.matterId);
        if (rootId) return rootId;
      }
    }
    return roots[0].id;
  }

  function focusCreated(result: BootstrapMatterResult) {
    const latestWorkspace = getWorkspace();
    let rootId = result.matter.id;
    let drill = '';
    if (latestWorkspace) {
      const m = model(latestWorkspace);
      const resolvedRoot = findRootMatterId(m, result.matter.id);
      if (resolvedRoot) {
        rootId = resolvedRoot;
        drill = result.matter.id === resolvedRoot ? '' : result.matter.id;
      }
    }
    setScope(rootId, drill);
    if (result.coordinatorSessionId) {
      selectionInitialized = true;
      lastSyncedSessionId = result.coordinatorSessionId;
      recordSessionForScope(result.coordinatorSessionId);
      syncCoordReadCursors(result.coordinatorSessionId);
      host.selectSession(result.coordinatorSessionId);
    }
    host.invalidate();
  }

  const unsubscribeHost = host.subscribe(() => {
    const state = host.getState();
    const nextManualEpoch = state.manualRefreshEpoch ?? 0;
    if (nextManualEpoch !== manualRefreshEpoch) {
      manualRefreshEpoch = nextManualEpoch;
      revision = state.catalogRevision;
      runRefreshNow();
    } else if (state.catalogRevision !== revision) {
      const hadRevision = revision !== undefined;
      revision = state.catalogRevision;
      if (hadRevision) {
        schedulePassiveRefresh();
      }
    }
    const workspace = getWorkspace();
    const nextSelected = state.selectedSessionId ?? '';
    if (!nextSelected) {
      lastSyncedSessionId = '';
      if (workspace && syncCoordReadCursors()) {
        host.invalidate();
      }
      return;
    }
    if (!selectionInitialized) {
      selectionInitialized = true;
      lastSyncedSessionId = nextSelected;
      if (workspace) {
        recordSessionForScope(nextSelected);
        if (!filterActive) {
          const m = model(workspace);
          const initialBinding = m.bindingBySession.get(nextSelected);
          if (initialBinding) {
            const rootId = findRootMatterId(m, initialBinding.matterId);
            const insideDrillSubtree =
              !!drillMatterId &&
              collectActiveSubtreeIds(m, drillMatterId).has(initialBinding.matterId);
            if (
              rootId &&
              focusedScope !== COORDINATORS_SCOPE &&
              (focusedScope !== rootId || (drillMatterId && !insideDrillSubtree))
            ) {
              setScope(rootId, '');
              return;
            }
          }
        }
        if (syncCoordReadCursors()) host.invalidate();
      }
      return;
    }
    if (nextSelected !== lastSyncedSessionId && workspace) {
      lastSyncedSessionId = nextSelected;
      recordSessionForScope(nextSelected);
      const cursorChanged = syncCoordReadCursors(nextSelected);
      // Never hijack the user's normal-mode focusedScope while inspecting sessions inside a filter view.
      if (filterActive) {
        if (cursorChanged) host.invalidate();
        return;
      }
      const m = model(workspace);
      if ((m.childrenByParent.get('__root__')?.length ?? 0) === 0) {
        if (cursorChanged) host.invalidate();
        return;
      }
      const binding = m.bindingBySession.get(nextSelected);
      if (binding) {
        if (
          focusedScope === COORDINATORS_SCOPE &&
          binding.role === 'coordinator' &&
          binding.workState !== 'archived'
        ) {
          if (cursorChanged) host.invalidate();
          return;
        }
        const rootId = findRootMatterId(m, binding.matterId);
        const insideDrillSubtree =
          !!drillMatterId && collectActiveSubtreeIds(m, drillMatterId).has(binding.matterId);
        if (rootId && (focusedScope !== rootId || (drillMatterId && !insideDrillSubtree))) {
          setScope(rootId, '');
          return;
        }
      } else {
        const selectedStandalone = state.sessions.find((s) => s.id === nextSelected);
        if (selectedStandalone) {
          const stayInParallelTree =
            readParallelTreeEnabled() &&
            focusedScope !== STANDALONE_SCOPE &&
            focusedScope !== COORDINATORS_SCOPE &&
            !isEffectivelyArchivedSession(selectedStandalone);
          if (!stayInParallelTree && focusedScope !== STANDALONE_SCOPE) {
            setScope(STANDALONE_SCOPE, '');
            return;
          }
        }
      }
      if (cursorChanged) host.invalidate();
      return;
    }
    if (workspace) {
      recordSessionForScope(nextSelected);
      if (syncCoordReadCursors()) host.invalidate();
    }
  });

  const { resolveActiveCoordinator, isCoordinatorCandidateAllowed } = createCoordinatorResolver(
    host,
    getWorkspace,
    resolveEffectiveScope,
    () => drillMatterId,
  );

  function resolveSidebarPartition(
    m: MatterModel,
    allSessions: readonly Session[],
    filterCtx?: { hasActiveFilter: boolean },
  ): {
    suppressStandalone: boolean;
    standaloneFocused: boolean;
    suppressEmptyState: boolean;
  } {
    if (filterCtx !== undefined) {
      syncFilterActive(filterCtx.hasActiveFilter);
    }
    const isFiltered = filterCtx !== undefined ? filterCtx.hasActiveFilter : filterActive;
    const hasRoots = (m.childrenByParent.get('__root__')?.length ?? 0) > 0;
    if (!hasRoots) {
      return { suppressStandalone: false, standaloneFocused: false, suppressEmptyState: false };
    }
    if (isFiltered) {
      const activeFilter = resolveEffectiveFilterScope(m);
      if (activeFilter.scope === STANDALONE_SCOPE) {
        return { suppressStandalone: false, standaloneFocused: true, suppressEmptyState: true };
      }
      if (
        activeFilter.scope === COORDINATORS_SCOPE ||
        (activeFilter.scope && m.matterById.has(activeFilter.scope))
      ) {
        return { suppressStandalone: true, standaloneFocused: false, suppressEmptyState: true };
      }
      return { suppressStandalone: false, standaloneFocused: false, suppressEmptyState: false };
    }
    const hostState = host.getState();
    const effective = resolveEffectiveScope(
      m,
      allSessions,
      hostState.selectedSessionId,
      hostState.dismissals,
    );
    if (effective === STANDALONE_SCOPE) {
      return { suppressStandalone: false, standaloneFocused: true, suppressEmptyState: false };
    }
    if (effective === COORDINATORS_SCOPE || m.matterById.has(effective)) {
      return { suppressStandalone: true, standaloneFocused: false, suppressEmptyState: false };
    }
    return { suppressStandalone: false, standaloneFocused: false, suppressEmptyState: false };
  }

  return {
    setScope,
    syncFilterActive,
    setFilterScope,
    toggleFilterScope,
    clearFilterScope,
    resolveEffectiveFilterScope,
    resolveSidebarPartition,
    focusCreated,
    syncCoordReadCursors,
    markCoordinatorRead,
    recordSessionForScope,
    resolveEffectiveScope,
    resolveActiveCoordinator,
    isCoordinatorCandidateAllowed,
    markRefreshed,
    dispose() {
      disposed = true;
      clearPendingRefresh();
      unsubscribeHost();
    },
    get drillMatterId() {
      return drillMatterId;
    },
    get filterScope() {
      return filterScope;
    },
    get filterDrillMatterId() {
      return filterDrillMatterId;
    },
    coordReadAt,
    get coordReadVersion() {
      return coordReadVersion;
    },
  };
}
