import type { Session } from '@ai-pier/core';
import type { PierCoordinatorResolverContext, PierWebPluginHost } from '@ai-pier/core/plugin';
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
  isLiveDelegation,
} from './sidebar-model.ts';
const SCOPE_STORAGE_KEY = 'pier.matters.sidebar.scope.v1';
const DRILL_STORAGE_KEY = 'pier.matters.sidebar.drill.v1';
const COORD_READ_STORAGE_KEY = 'pier.matters.coordReadAt.v1';
const LAST_SESSION_BY_SCOPE_KEY = 'pier.matters.lastSessionByScope.v1';
function readStorageString(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStorageString(key: string, value: string) {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function readStorageMap(key: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function writeStorageMap(key: string, value: Record<string, boolean>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function readStorageStringMap(key: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeStorageStringMap(key: string, value: Record<string, string>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export const PASSIVE_MATTER_REFRESH_COOLDOWN_MS = 5_000;

export interface SidebarScopeOptions {
  /** Minimum cooldown between passive `catalogRevision`-driven workspace refreshes. Default 5000 ms. */
  cooldownMs?: number;
  now?: () => number;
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
  // Persistent sidebar scope, coordinator read cursors, and per-scope last-opened session memory
  let focusedScope = readStorageString(SCOPE_STORAGE_KEY);
  let drillMatterId = readStorageString(DRILL_STORAGE_KEY);
  const coordReadAt: Record<string, string> = readStorageStringMap(COORD_READ_STORAGE_KEY);
  let coordReadVersion = 0;
  const lastSessionByScope: Record<string, string> =
    readStorageStringMap(LAST_SESSION_BY_SCOPE_KEY);
  let selectionInitialized = false;
  let lastSyncedSessionId = host.getState().selectedSessionId ?? '';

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
    // 2. Fallback to the most recently active unarchived coordinator (lastReplyAt || updatedAt desc).
    const coordinators = candidates
      .filter((c) => c.binding.role === 'coordinator')
      .sort(
        (a, b) =>
          compareMatterTimestamps(
            b.binding.lastReplyAt || b.session.updatedAt || '',
            a.binding.lastReplyAt || a.session.updatedAt || '',
          ) || a.session.id.localeCompare(b.session.id),
      );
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

  function setScope(nextScope: string, nextDrill = '', options?: { autoSelect?: boolean }) {
    focusedScope = nextScope;
    drillMatterId = nextDrill;
    writeStorageString(SCOPE_STORAGE_KEY, nextScope);
    writeStorageString(DRILL_STORAGE_KEY, nextDrill);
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
        if (syncCoordReadCursors()) host.invalidate();
      }
      return;
    }
    if (nextSelected !== lastSyncedSessionId && workspace) {
      lastSyncedSessionId = nextSelected;
      recordSessionForScope(nextSelected);
      const cursorChanged = syncCoordReadCursors(nextSelected);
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
      } else if (state.sessions.some((s) => s.id === nextSelected)) {
        if (focusedScope !== STANDALONE_SCOPE) {
          setScope(STANDALONE_SCOPE, '');
          return;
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
          if (session && !isLiveDelegation(m.delegationByChild.get(session.id))) {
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

    const targetMatterId =
      drillMatterId && m.matterById.has(drillMatterId) ? drillMatterId : effective;
    return pickForMatter(targetMatterId);
  }

  return {
    setScope,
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
    coordReadAt,
    get coordReadVersion() {
      return coordReadVersion;
    },
  };
}
