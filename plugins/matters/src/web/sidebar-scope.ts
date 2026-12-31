import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type { BootstrapMatterResult, MatterWorkspaceSnapshot } from '../model.ts';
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
import { createSidebarReadCursors } from './sidebar-read-cursors.ts';
import { resolveAutoSessionForTarget } from './sidebar-auto-select.ts';
import { createPassiveRefreshSignalTracker } from './sidebar-refresh-signal.ts';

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
  let newSessionEpoch = host.getState().newSessionEpoch ?? 0;
  let wasDisconnected = host.getState().disconnected === true;
  let lastRefreshAt = 0;
  let pendingRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let catalog = host.getState().sessions;
  const refreshSignals = createPassiveRefreshSignalTracker(catalog);

  const readCursors = createSidebarReadCursors(host, getWorkspace, { now });
  const { syncCoordReadCursors, markCoordinatorRead } = readCursors;

  function clearPendingRefresh() {
    if (pendingRefreshTimer !== undefined) {
      clearTimeout(pendingRefreshTimer);
      pendingRefreshTimer = undefined;
    }
  }

  function runRefreshNow(includeReadCursors = false) {
    clearPendingRefresh();
    lastRefreshAt = now();
    refresh();
    if (includeReadCursors) {
      readCursors.refreshFromServer();
    }
  }

  function schedulePassiveRefresh() {
    if (disposed) return;
    const elapsed = now() - lastRefreshAt;
    if (lastRefreshAt === 0 || elapsed >= cooldownMs) {
      runRefreshNow(false);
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

  const lastSessionByScope: Record<string, string> =
    readStorageStringMap(LAST_SESSION_BY_SCOPE_KEY);
  let selectionInitialized = false;
  let lastSyncedSessionId = host.getState().selectedSessionId ?? '';
  let pendingAutoSelectTarget = '';

  function persistNormalScope(nextScope: string, nextDrill: string) {
    focusedScope = nextScope;
    drillMatterId = nextDrill;
    writeStorageString(SCOPE_STORAGE_KEY, nextScope);
    writeStorageString(DRILL_STORAGE_KEY, nextDrill);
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
    } else if (
      !m.nonStandaloneIds.has(sessionId) &&
      host.getState().sessions.some((s) => s.id === sessionId)
    ) {
      if (lastSessionByScope[STANDALONE_SCOPE] !== sessionId) {
        lastSessionByScope[STANDALONE_SCOPE] = sessionId;
        changed = true;
      }
    }
    if (changed) {
      writeStorageStringMap(LAST_SESSION_BY_SCOPE_KEY, lastSessionByScope);
    }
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

  function applyAutoSelectForTarget(targetKey: string, workspace: MatterWorkspaceSnapshot) {
    const state = host.getState();
    const pickedId = resolveAutoSessionForTarget(
      model(workspace),
      targetKey,
      state.sessions,
      lastSessionByScope,
    );
    if (!pickedId) return false;
    selectionInitialized = true;
    lastSyncedSessionId = pickedId;
    recordSessionForScope(pickedId);
    syncCoordReadCursors(pickedId);
    if (pickedId !== state.selectedSessionId) host.selectSession(pickedId);
    return true;
  }

  function cancelPendingAutoSelect() {
    pendingAutoSelectTarget = '';
  }

  function flushPendingAutoSelect() {
    if (!pendingAutoSelectTarget || filterActive) return false;
    const state = host.getState();
    const currentNewSessionEpoch = state.newSessionEpoch ?? 0;
    if (
      state.selectedSessionId ||
      state.consoleActive === false ||
      currentNewSessionEpoch !== newSessionEpoch
    ) {
      newSessionEpoch = currentNewSessionEpoch;
      pendingAutoSelectTarget = '';
      return false;
    }
    const workspace = getWorkspace();
    if (!workspace || state.sessions.length === 0) return false;
    const targetKey = pendingAutoSelectTarget;
    pendingAutoSelectTarget = '';
    if (typeof window !== 'undefined' && window.innerWidth <= 760) return false;
    return applyAutoSelectForTarget(targetKey, workspace);
  }

  function setScope(nextScope: string, nextDrill = '', options?: { autoSelect?: boolean }) {
    pendingAutoSelectTarget = '';
    filterScope = '';
    filterDrillMatterId = '';
    persistNormalScope(nextScope, nextDrill);
    if (options?.autoSelect && nextScope !== COORDINATORS_SCOPE) {
      const isSplitPane = typeof window === 'undefined' || window.innerWidth > 760;
      if (isSplitPane) {
        const targetKey = nextDrill || nextScope;
        const workspace = getWorkspace();
        const state = host.getState();
        newSessionEpoch = state.newSessionEpoch ?? 0;
        if (workspace && state.sessions.length > 0) {
          applyAutoSelectForTarget(targetKey, workspace);
        } else if (state.consoleActive !== false) {
          pendingAutoSelectTarget = targetKey;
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
    const nextNewSessionEpoch = state.newSessionEpoch ?? 0;
    if (nextNewSessionEpoch !== newSessionEpoch) {
      newSessionEpoch = nextNewSessionEpoch;
      pendingAutoSelectTarget = '';
    }
    if (state.consoleActive === false) {
      pendingAutoSelectTarget = '';
    }
    const nextDisconnected = state.disconnected === true;
    if (wasDisconnected && !nextDisconnected) {
      readCursors.refreshFromServer();
    }
    wasDisconnected = nextDisconnected;
    const manual = (state.manualRefreshEpoch ?? 0) !== manualRefreshEpoch;
    const changed = state.catalogRevision !== revision;
    if (manual || changed || state.sessions !== catalog) {
      const workspace = getWorkspace();
      const hadRevision = revision !== undefined;
      manualRefreshEpoch = state.manualRefreshEpoch ?? 0;
      revision = state.catalogRevision;
      catalog = state.sessions;
      const { bypassCooldown } = refreshSignals.observe({
        sessions: catalog,
        workspace,
        effectiveScope: workspace
          ? resolveEffectiveScope(
              model(workspace),
              catalog,
              state.selectedSessionId,
              state.dismissals,
            )
          : focusedScope,
        drillMatterId,
      });
      if (manual) runRefreshNow(true);
      else if (bypassCooldown) runRefreshNow(false);
      else if (changed && hadRevision) schedulePassiveRefresh();
    }
    syncSelection();
  });

  function syncSelection() {
    const state = host.getState();
    const workspace = getWorkspace();
    const nextSelected = state.selectedSessionId ?? '';
    if (!nextSelected) {
      lastSyncedSessionId = '';
      if (flushPendingAutoSelect()) return;
      if (workspace && syncCoordReadCursors()) {
        host.invalidate();
      }
      return;
    }
    pendingAutoSelectTarget = '';
    // Revisit a newly selected session when its membership check completes.
    if (
      workspace?.pendingSessionIds?.includes(nextSelected) &&
      !workspace.bindings.some((b) => b.sessionId === nextSelected)
    )
      return;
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
      const cursorChanged = syncCoordReadCursors(
        state.consoleActive === false ? undefined : nextSelected,
      );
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
      } else if (!m.nonStandaloneIds.has(nextSelected)) {
        if (focusedScope === COORDINATORS_SCOPE && m.coordinatorIds.has(nextSelected)) {
          if (cursorChanged) host.invalidate();
          return;
        }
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
  }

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
    syncSelection,
    setScope,
    syncFilterActive,
    setFilterScope,
    toggleFilterScope,
    clearFilterScope,
    resolveEffectiveFilterScope,
    resolveSidebarPartition,
    focusCreated,
    cancelPendingAutoSelect,
    syncCoordReadCursors,
    markCoordinatorRead,
    resolveEffectiveScope,
    resolveActiveCoordinator,
    isCoordinatorCandidateAllowed,
    markRefreshed,
    dispose() {
      disposed = true;
      clearPendingRefresh();
      unsubscribeHost();
      readCursors.dispose();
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
    coordReadAt: readCursors.coordReadAt,
    get coordReadVersion() {
      return readCursors.coordReadVersion;
    },
  };
}
