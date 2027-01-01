import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost, PierWebSlotContexts, PierWebSlot } from '@ai-pier/core/plugin';
import {
  type BootstrapMatterResult,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { transformMatterBubble } from './bubble-transformer.ts';
import { MattersClient } from '../client.ts';
import { HomeAttentionSlot, HomeContextPillSlot } from './HomeSlots.tsx';
import { ComposerIntakeDock } from './ComposerIntakeDock.tsx';
import { PresetDialog } from './DispatchPresets.tsx';
import { registerCollaborationRecipesQuickConfig } from './CollaborationRecipesSection.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';
import {
  getDelegationForBinding,
  isExplicitlySettledMember,
  isFocusVisibleSession,
  model,
  STANDALONE_SCOPE,
} from './sidebar-model.ts';
import { createMatterReorderController } from './matter-reorder-controller.ts';
import { subscribeParallelTreeEnabled } from './sidebar-storage.ts';
import { createQuickPromoteController } from './quick-promote-controller.ts';
import {
  type MatterErrorTitle,
  type MatterErrorState,
  sanitizeErrorReason,
  isAbortError,
  isNetworkError,
} from './web-errors.ts';

import { createSidebarScope } from './sidebar-scope.ts';
import { createSessionActions } from './session-actions.ts';
import { SidebarTree } from './SidebarTree.tsx';
import { Header } from './SessionFields.tsx';
import { ThreadTopEscalations } from './ThreadTopEscalations.tsx';
import { CoordinatorHandoverEscape } from './CoordinatorHandoverEscape.tsx';
import { MatterOverlayHost } from './MatterOverlayHost.tsx';
import { createSaveMemoryController } from './message-memory-action.ts';
import { registerMentionRanker } from './mentions.ts';
const leadPills = { en: [{ label: 'Lead' }], zh: [{ label: '主控' }] } as const;
const ACTION_ERROR_AUTO_DISMISS_MS = 8_000;
const TOAST_EXIT_MS = 220;
const QUERY_RETRY_BASE_MS = 2_000;
const QUERY_RETRY_MAX_MS = 15_000;
export function register(host: PierWebPluginHost) {
  const client = new MattersClient({ requestJson: host.request });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let checkedSessionIds = new Set<string>();
  let lastCatalog: readonly Session[] | undefined;
  let unchecked: string[] = [];
  const workspaceQuery = new QueryObserver(cache, {
    queryKey: ['matters-workspace'],
    queryFn: async ({ signal }) => {
      // A response can only confirm membership for sessions already known when the request began.
      const sessions = host.getState().sessions;
      const next = await client.mattersWorkspace({ signal, compact: true });
      if (!signal.aborted) {
        checkedSessionIds = new Set(sessions.map((s) => s.id));
        lastCatalog = sessions;
        unchecked = [];
      }
      return next;
    },
  });
  let workspace: MatterWorkspaceSnapshot | undefined;
  let active = '';
  let activeInitialTab: 'overview' | 'memory' | 'members' | undefined;
  let parent: string | null = null;
  let promoteTarget: Session | null = null;
  let importGroupsOpen = false;
  let directoryOpen = false;
  let globalMemoryOpen = false;
  let lastSlotIsEn: boolean | undefined;
  let presetsOpen = false;
  const unregisterPresets = host.registerCommand?.({
    id: 'dispatch-presets',
    title: resolveIsEn() ? 'Switch collaboration models' : '切换协作模型搭配',
    subtitle: 'Matters · Runtime & Model',
    group: 'Matters',
    when: () => host.getState().principalRole !== 'user',
    run: () => {
      presetsOpen = true;
      host.invalidate();
    },
  });
  let error: MatterErrorState | null = null;
  let errorClosing = false;
  let errorSeq = 0;
  let errorAutoDismissTimer: ReturnType<typeof setTimeout> | undefined;
  let errorExitTimer: ReturnType<typeof setTimeout> | undefined;
  let queryRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let consecutiveQueryFailures = 0;
  let lastHandledErrorUpdateCount = 0;
  let queryErrorDismissed = false;
  let pendingHiddenQueryRefresh = false;

  let disposed = false;

  function resolveIsEn(): boolean {
    if (typeof document !== 'undefined') {
      const lang = document.documentElement?.lang?.trim() ?? '';
      if (/^en\b/i.test(lang)) return true;
      if (/^zh\b/i.test(lang)) return lastSlotIsEn ?? false;
    }
    return lastSlotIsEn ?? false;
  }

  function clearErrorTimers() {
    if (errorAutoDismissTimer !== undefined) {
      clearTimeout(errorAutoDismissTimer);
      errorAutoDismissTimer = undefined;
    }
    if (errorExitTimer !== undefined) {
      clearTimeout(errorExitTimer);
      errorExitTimer = undefined;
    }
  }

  function clearQueryRetryTimer() {
    if (queryRetryTimer !== undefined) {
      clearTimeout(queryRetryTimer);
      queryRetryTimer = undefined;
    }
  }

  function clearErrorState() {
    clearErrorTimers();
    if (!error && !errorClosing) return;
    error = null;
    errorClosing = false;
    host.invalidate();
  }

  function dismissError() {
    if (error?.source === 'query') {
      queryErrorDismissed = true;
    }
    clearErrorState();
  }

  function clearActionError() {
    if (error?.source === 'action') {
      clearErrorState();
    }
  }

  function showActionError(err: unknown, title: MatterErrorTitle) {
    if (disposed) return;
    clearErrorTimers();
    const id = ++errorSeq;
    error = {
      id,
      source: 'action',
      title,
      message: sanitizeErrorReason(err, resolveIsEn()),
      rawError: err,
    };
    errorClosing = false;
    host.invalidate();
    errorAutoDismissTimer = setTimeout(() => {
      errorAutoDismissTimer = undefined;
      if (disposed || error?.id !== id) return;
      errorClosing = true;
      host.invalidate();
      errorExitTimer = setTimeout(() => {
        errorExitTimer = undefined;
        if (disposed || error?.id !== id) return;
        error = null;
        errorClosing = false;
        host.invalidate();
      }, TOAST_EXIT_MS);
    }, ACTION_ERROR_AUTO_DISMISS_MS);
  }

  function isConnectionOffline(): boolean {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    return host.getState().disconnected === true;
  }

  function clearQueryErrorToast() {
    if (error?.source !== 'query') return;
    clearErrorTimers();
    error = null;
    errorClosing = false;
    host.invalidate();
  }

  function showQueryError(err: unknown) {
    if (disposed || queryErrorDismissed || error?.source === 'action') return;
    // Connectivity loss is surfaced by the global banner; background queries
    // retry silently with backoff and must not pop a second red toast.
    if (isNetworkError(err) || isConnectionOffline()) {
      clearQueryErrorToast();
      return;
    }
    clearErrorTimers();
    const nextId = error?.source === 'query' ? error.id : ++errorSeq;
    error = {
      id: nextId,
      source: 'query',
      title: {
        zh: '同步事项列表失败，正在重试',
        en: 'Failed to sync matters — retrying…',
      },
      message: sanitizeErrorReason(err, resolveIsEn()),
      rawError: err,
    };
    errorClosing = false;
    host.invalidate();
  }

  function scheduleQueryRetry() {
    if (disposed || queryRetryTimer !== undefined) return;
    const exponent = Math.min(3, Math.max(0, consecutiveQueryFailures - 1));
    const delay = Math.min(QUERY_RETRY_MAX_MS, QUERY_RETRY_BASE_MS * 2 ** exponent);
    queryRetryTimer = setTimeout(() => {
      queryRetryTimer = undefined;
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        pendingHiddenQueryRefresh = true;
        return;
      }
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }, delay);
  }

  function open(id: string, initialTab?: 'overview' | 'memory' | 'members') {
    active = id;
    activeInitialTab = id ? initialTab : undefined;
    if (id) {
      promoteTarget = null;
      importGroupsOpen = false;
      directoryOpen = false;
      globalMemoryOpen = false;
    }
    host.invalidate();
  }
  function create(parentId: string | null = null) {
    parent = parentId;
    open('__create__');
  }
  function openImportGroups() {
    active = '';
    promoteTarget = null;
    directoryOpen = false;
    globalMemoryOpen = false;
    importGroupsOpen = true;
    host.invalidate();
  }
  function closeImportGroups() {
    if (!importGroupsOpen) return;
    importGroupsOpen = false;
    host.invalidate();
  }
  function openDirectory() {
    if (host.getState().principalRole === 'user') return;
    active = '';
    promoteTarget = null;
    importGroupsOpen = false;
    globalMemoryOpen = false;
    directoryOpen = true;
    host.invalidate();
  }
  function closeDirectory() {
    if (!directoryOpen) return;
    directoryOpen = false;
    host.invalidate();
  }
  function openGlobalMemory() {
    active = '';
    promoteTarget = null;
    importGroupsOpen = false;
    directoryOpen = false;
    globalMemoryOpen = true;
    host.invalidate();
  }
  function closeGlobalMemory() {
    if (!globalMemoryOpen) return;
    globalMemoryOpen = false;
    host.invalidate();
  }
  function openPromoteModal(session: Session) {
    active = '';
    importGroupsOpen = false;
    promoteTarget = session;
    host.invalidate();
  }
  function closePromoteModal() {
    if (!promoteTarget) return;
    promoteTarget = null;
    host.invalidate();
  }
  async function focusBootstrappedMatter(result: BootstrapMatterResult) {
    active = '';
    promoteTarget = null;
    await refreshWorkspaceNow();

    scope.focusCreated(result);
  }
  function createSession(matterId: string, role: MatterSessionRole) {
    scope.cancelPendingAutoSelect();
    open('');
    host.openNewSession({
      enableMcp: true,
      pluginData: { matters: { matterId, role, contextMode: 'collaborate' } },
    });
  }
  function refresh() {
    // TanStack joins an in-flight initial load even on invalidation. Supersede that stale read.
    if (!workspace && workspaceQuery.getCurrentResult().isFetching) {
      void cache.cancelQueries({ queryKey: ['matters-workspace'] }, { silent: true });
    }
    void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
    void cache.invalidateQueries({ queryKey: ['matters-global-memory'] });
  }
  async function refreshWorkspaceNow() {
    scope.markRefreshed();
    await cache.refetchQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
    host.refreshCatalog();
  }
  const reorderCtrl = createMatterReorderController({
    getWorkspace: () => workspace,
    setWorkspace: (next) => {
      cache.setQueryData(['matters-workspace'], next);
    },
    submit: (orderedIds) => client.reorderMatters(orderedIds),
    refetchWorkspace: () => refreshWorkspaceNow(),
    onBeforeSubmit: clearActionError,
    onError: (err) => {
      showActionError(err, {
        zh: '保存事项顺序失败',
        en: 'Failed to save matter order',
      });
    },
  });
  function reorderMatters(orderedIds: readonly string[]) {
    return reorderCtrl.reorder(orderedIds);
  }

  const getWorkspace = () => workspace;
  const saveMemoryCtrl = createSaveMemoryController({
    host,
    getWorkspace,
    onInvalidate: () => host.invalidate(),
  });
  function getSidebarWorkspace(sessions = host.getState().sessions) {
    if (!workspace) return;
    if (lastCatalog !== sessions) {
      lastCatalog = sessions;
      unchecked = sessions.filter((s) => !checkedSessionIds.has(s.id)).map((s) => s.id);
    }
    if (!unchecked.length) return workspace;
    return {
      ...workspace,
      pendingSessionIds: [...(workspace.pendingSessionIds ?? []), ...unchecked],
    };
  }
  const scope = createSidebarScope(host, getSidebarWorkspace, refresh);
  const { syncCoordReadCursors } = scope;
  const unregisterCoordinatorResolver =
    host.registerCoordinatorResolver?.((context) => scope.resolveActiveCoordinator(context)) ??
    (() => {});
  const unregisterCoordinatorCandidateFilter =
    host.registerCoordinatorCandidateFilter?.((session) =>
      scope.isCoordinatorCandidateAllowed(session),
    ) ?? (() => {});
  const quickPromoteCtrl = createQuickPromoteController({
    client,
    resolveIsEn,
    focusBootstrappedMatter,
    refreshWorkspaceNow,
    onUndoRestored: () => scope.setScope(STANDALONE_SCOPE, ''),
    clearActionError,
    showActionError,
    invalidate: () => host.invalidate(),
  });
  const actions = createSessionActions({
    client,
    getWorkspace,
    refreshWorkspaceNow,
    clearActionError,
    showActionError,
    openPromoteModal,
    quickPromote: quickPromoteCtrl.quickPromote,
    isQuickPromoting: quickPromoteCtrl.isPromoting,
    onStateChange: () => host.invalidate(),
  });
  const { buildSessionMenuItems, assign, setSessionRole, isRoleUpdating } = actions;
  host.registerBubbleTransformer(transformMatterBubble);

  registerMentionRanker(host, getWorkspace);
  host.registerSidebarPartitioner((allSessions, filterCtx) => {
    const current = getSidebarWorkspace(allSessions);
    if (!current) {
      const loading = !consecutiveQueryFailures;
      return {
        hiddenSessionIds: [],
        hasGroups: loading,
        suppressStandalone: loading,
        suppressEmptyState: loading,
      };
    }
    const m = model(current);
    const { suppressStandalone, standaloneFocused, suppressEmptyState } =
      scope.resolveSidebarPartition(m, allSessions, filterCtx);
    const suppressedFailureAttentionIds = new Set<string>();
    for (const [id, binding] of m.bindingBySession) {
      const scopedDel = getDelegationForBinding(m, binding);
      if (isExplicitlySettledMember(binding, scopedDel)) {
        suppressedFailureAttentionIds.add(id);
      }
    }
    return {
      hiddenSessionIds: m.nonStandaloneIds,
      attentionSessionIds: m.needsHumanSessionIds,
      suppressedFailureAttentionIds,
      sessionPills: m.coordinatorIds.size
        ? new Map([...m.coordinatorIds].map((id) => [id, leadPills[filterCtx?.isEn ? 'en' : 'zh']]))
        : undefined,
      hasGroups: m.activeMatters.length > 0,
      suppressStandalone,
      standaloneFocused,
      suppressEmptyState,
      searchLabels: new Map(
        [...m.bindingBySession].map(([id, b]) => [id, m.matterById.get(b.matterId)!.title]),
      ),
    };
  });

  host.registerSidebarSessionMenuProvider((session, { isEn }) => {
    if (!workspace) return [];
    const m = model(workspace);
    const binding = m.bindingBySession.get(session.id);
    const del = getDelegationForBinding(m, binding, session.id);
    const isMuted =
      !!binding &&
      !isFocusVisibleSession(
        session,
        binding,
        del,
        m.needsHumanMatterChildKeys,
        host.getState().dismissals,
      );
    return buildSessionMenuItems(m, session, { isEn, isMuted });
  });

  function mount<K extends PierWebSlot>(
    name: K,
    render: (context: PierWebSlotContexts[K]) => ReactNode,
  ) {
    return host.registerSlot(name, (container, context) => {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Plugin render failed', name),
      });
      function update(next: PierWebSlotContexts[K]) {
        root.render(<QueryClientProvider client={cache}>{render(next)}</QueryClientProvider>);
      }
      update(context);
      return {
        update,
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    });
  }

  const unregisterQuickConfig = registerCollaborationRecipesQuickConfig(host, {
    client,
    cache,
    refreshWorkspaceNow,
  });

  mount('home.attention', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? <HomeAttentionSlot workspace={workspace} host={host} context={ctx} /> : null;
  });
  mount('home.context-pills', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? <HomeContextPillSlot workspace={workspace} context={ctx} /> : null;
  });
  mount('composer.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? (
      <ComposerIntakeDock
        workspace={workspace}
        host={host}
        client={client}
        context={ctx}
        refreshWorkspaceNow={refreshWorkspaceNow}
      />
    ) : null;
  });
  mount('settings.plugin', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return (
      <SettingsPanel
        devices={host.getState().devices}
        client={client}
        context={ctx}
        refreshWorkspaceNow={refreshWorkspaceNow}
        onPreferenceChange={() => host.invalidate()}
      />
    );
  });
  mount('sidebar.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    const current = getSidebarWorkspace();
    return current ? (
      <SidebarTree
        {...ctx}
        {...{
          workspace: current,
          host,
          client,
          scope,
          actions,
          open,
          create,
          createSession,
          openImportGroups,
          openDirectory,
          openGlobalMemory,
          refreshWorkspaceNow,
          reorderMatters,
        }}
      />
    ) : null;
  });
  let unregisterCompactBadge: (() => void) | undefined;
  function compactBadge({ session, isEn }: PierWebSlotContexts['session.header.compact']) {
    if (!workspace) return null;
    const binding = workspace.bindings.find(
      (b) => b.sessionId === session.id && b.focused !== false,
    );
    const matter =
      binding?.role === 'coordinator'
        ? workspace.matters.find((m) => m.id === binding.matterId && m.status === 'active')
        : undefined;
    if (!matter && !workspace.unboundCoordinatorIds?.includes(session.id)) return null;
    return (
      <span className="matter-pilot-badge" data-testid="compact-lead-badge">
        {isEn ? 'Lead' : '主控'}
        {matter && <span title={matter.title}>{matter.title}</span>}
      </span>
    );
  }
  mount('session.header.actions', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? (
      <Header
        {...ctx}
        {...{
          workspace,
          open,
          create,
          assign,
          setSessionRole,
          isRoleUpdating,
          openPromoteModal,
          quickPromote: quickPromoteCtrl.quickPromote,
          isQuickPromoting: quickPromoteCtrl.isPromoting,
        }}
      />
    ) : null;
  });
  mount('thread.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? (
      <ThreadTopEscalations {...ctx} {...{ workspace, host, client, open, refreshWorkspaceNow }} />
    ) : null;
  });
  mount('session-escape-actions', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return (
      <CoordinatorHandoverEscape
        workspace={workspace}
        host={host}
        client={client}
        context={ctx}
        refreshWorkspaceNow={refreshWorkspaceNow}
      />
    );
  });
  mount('overlay', () => (
    <>
      {presetsOpen && (
        <PresetDialog
          client={client}
          devices={host.getState().devices}
          isEn={resolveIsEn()}
          onApplied={() => void refreshWorkspaceNow()}
          close={() => {
            presetsOpen = false;
            host.invalidate();
          }}
        />
      )}
      <MatterOverlayHost
        host={host}
        client={client}
        workspace={workspace}
        isEn={resolveIsEn()}
        error={error}
        errorClosing={errorClosing}
        isConnectionOffline={isConnectionOffline()}
        quickPromoteToast={quickPromoteCtrl.getToast()}
        savedMemoryToast={saveMemoryCtrl.getToast()}
        saveMemoryDraft={saveMemoryCtrl.getDraft()}
        active={active}
        activeInitialTab={activeInitialTab}
        parent={parent}
        promoteTarget={promoteTarget}
        importGroupsOpen={importGroupsOpen}
        directoryOpen={directoryOpen && host.getState().principalRole !== 'user'}
        globalMemoryOpen={globalMemoryOpen}
        dismissError={dismissError}
        dismissQuickPromoteToast={quickPromoteCtrl.dismissToast}
        dismissSavedMemoryToast={saveMemoryCtrl.dismissToast}
        undoQuickPromote={() => void quickPromoteCtrl.undoQuickPromote()}
        clearActionError={clearActionError}
        showActionError={showActionError}
        open={open}
        openImportGroups={openImportGroups}
        closeImportGroups={closeImportGroups}
        closeDirectory={closeDirectory}
        closeGlobalMemory={closeGlobalMemory}
        closePromoteModal={closePromoteModal}
        closeSaveMemoryModal={saveMemoryCtrl.closeModal}
        onMemorySaved={async (saved) => {
          saveMemoryCtrl.notifySaved(saved);
          await refreshWorkspaceNow();
        }}
        createSession={createSession}
        focusBootstrappedMatter={focusBootstrappedMatter}
        refreshWorkspaceNow={refreshWorkspaceNow}
        resolvePreferredCoordinator={() =>
          scope.resolveActiveCoordinator({ targetScope: 'any-online' })
        }
      />
    </>
  ));

  const onVisibilityChange = () => {
    if (disposed || typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }
    if (syncCoordReadCursors()) {
      host.invalidate();
    }
    if (pendingHiddenQueryRefresh || consecutiveQueryFailures > 0 || error?.source === 'query') {
      pendingHiddenQueryRefresh = false;
      clearQueryRetryTimer();
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }
  };
  const onOnline = () => {
    if (disposed) return;
    if (consecutiveQueryFailures > 0 || error?.source === 'query') {
      clearQueryRetryTimer();
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }
  };
  const onOffline = () => {
    if (disposed) return;
    clearQueryErrorToast();
  };
  let lastHostDisconnected = host.getState().disconnected === true;
  const unsubscribeHostState = host.subscribe(() => {
    const next = host.getState().disconnected === true;
    if (next === lastHostDisconnected) return;
    lastHostDisconnected = next;
    if (next) {
      clearQueryErrorToast();
      return;
    }
    if (consecutiveQueryFailures > 0 || error?.source === 'query') {
      clearQueryRetryTimer();
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
  }

  const unsubscribeDispatch = host.onPluginEvent?.('matters.delegation.dispatched', refresh);
  const unsubscribeParallelTree = subscribeParallelTreeEnabled(() => {
    if (!disposed) host.invalidate();
  });

  const unsubscribe = workspaceQuery.subscribe((result) => {
    if (result.data !== undefined) {
      workspace = result.data;
      if (workspace.settings?.autoGroupEnabled) {
        unregisterCompactBadge ??= mount('session.header.compact', compactBadge);
      } else if (unregisterCompactBadge) {
        unregisterCompactBadge();
        unregisterCompactBadge = undefined;
      }
      scope.syncSelection();
    }
    if (result.isSuccess) {
      consecutiveQueryFailures = 0;
      queryErrorDismissed = false;
      pendingHiddenQueryRefresh = false;
      clearQueryRetryTimer();
      if (error?.source === 'query') {
        clearErrorTimers();
        error = null;
        errorClosing = false;
      }
      host.invalidate();
      return;
    }
    if (result.isError && result.errorUpdateCount > lastHandledErrorUpdateCount) {
      lastHandledErrorUpdateCount = result.errorUpdateCount;
      const pageHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (pageHidden || isAbortError(result.error)) {
        if (pageHidden) {
          pendingHiddenQueryRefresh = true;
        } else {
          scheduleQueryRetry();
        }
        host.invalidate();
        return;
      }
      consecutiveQueryFailures += 1;
      if (!workspace || consecutiveQueryFailures >= 2) {
        showQueryError(result.error);
      }
      scheduleQueryRetry();
      return;
    }
    host.invalidate();
  });

  return () => {
    disposed = true;
    unregisterQuickConfig?.();
    unregisterPresets?.();
    saveMemoryCtrl.dispose();
    quickPromoteCtrl.dispose();
    clearErrorTimers();
    clearQueryRetryTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    }
    unregisterCoordinatorCandidateFilter();
    unregisterCoordinatorResolver();
    unregisterCompactBadge?.();
    unsubscribeDispatch?.();
    unsubscribeParallelTree();
    unsubscribeHostState();
    scope.dispose();
    unsubscribe();
    cache.clear();
  };
}
