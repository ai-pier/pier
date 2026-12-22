import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost, PierWebSlotContexts, PierWebSlot } from '@ai-pier/core/plugin';
import {
  parseMatterEnvelope,
  parseMatterCallbackEnvelope,
  type BootstrapMatterResult,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { parseIntakeEnvelope, parseIntakeWakeupEnvelope } from '../intake.ts';
import { MattersClient } from '../client.ts';
import { MatterDrawer } from './MatterDrawer.tsx';
import { HomeAttentionSlot, HomeContextPillSlot } from './HomeSlots.tsx';
import { ComposerIntakeDock } from './ComposerIntakeDock.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';
import { Icon } from './Icon.tsx';
import {
  STANDALONE_SCOPE,
  COORDINATORS_SCOPE,
  isFocusVisibleSession,
  model,
} from './sidebar-model.ts';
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
import { PromoteSessionModal } from './PromoteSessionModal.tsx';
import { registerMentionRanker } from './mentions.ts';
const ACTION_ERROR_AUTO_DISMISS_MS = 8_000;
const TOAST_EXIT_MS = 220;
const QUERY_RETRY_BASE_MS = 2_000;
const QUERY_RETRY_MAX_MS = 15_000;
export function register(host: PierWebPluginHost) {
  const client = new MattersClient({ requestJson: host.request });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const workspaceQuery = new QueryObserver(cache, {
    queryKey: ['matters-workspace'],
    queryFn: ({ signal }) => client.mattersWorkspace({ signal }),
  });
  let workspace: MatterWorkspaceSnapshot | undefined;
  let active = '';
  let parent: string | null = null;
  let promoteTarget: Session | null = null;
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
  let lastSlotIsEn: boolean | undefined;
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

  function open(id: string) {
    active = id;
    if (id) promoteTarget = null;
    host.invalidate();
  }
  function create(parentId: string | null = null) {
    parent = parentId;
    open('__create__');
  }
  function openPromoteModal(session: Session) {
    active = '';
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
    open('');
    host.openNewSession({
      enableMcp: true,
      pluginData: { matters: { matterId, role, contextMode: 'collaborate' } },
    });
  }
  function refresh() {
    void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
  }
  async function refreshWorkspaceNow() {
    scope.markRefreshed();
    await cache.refetchQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
    host.refreshCatalog();
  }

  const getWorkspace = () => workspace;
  const scope = createSidebarScope(host, getWorkspace, refresh);
  const { syncCoordReadCursors, recordSessionForScope, resolveEffectiveScope } = scope;
  const unregisterCoordinatorResolver =
    host.registerCoordinatorResolver?.((context) => scope.resolveActiveCoordinator(context)) ??
    (() => {});
  const unregisterCoordinatorCandidateFilter =
    host.registerCoordinatorCandidateFilter?.((session) =>
      scope.isCoordinatorCandidateAllowed(session),
    ) ?? (() => {});
  const actions = createSessionActions({
    client,
    getWorkspace,
    refreshWorkspaceNow,
    clearActionError,
    showActionError,
    openPromoteModal,
  });
  const { buildSessionMenuItems, assign } = actions;
  host.registerBubbleTransformer((text) => {
    const callback = parseMatterCallbackEnvelope(text);
    if (callback.isCallback)
      return {
        text: '',
        pills: [
          { label: '事项自动回调 · ' + callback.items.length + ' 条下级进展' },
          ...callback.items.map((item) => ({
            label:
              (item.childTitle || item.childSessionId) +
              ' · ' +
              item.status +
              (item.rounds ? ' (' + item.rounds + ')' : ''),
            title: item.matterTitle,
            sessionId: item.childSessionId,
          })),
        ],
      };
    const wakeup = parseIntakeWakeupEnvelope(text);
    if (wakeup.isWakeup && !wakeup.text) {
      const label =
        wakeup.kind === 'coordinator'
          ? '已确认归组 · 主控'
          : wakeup.kind === 'dismiss'
            ? '已忽略归组 · 独立继续'
            : '已确认继续';
      return { text: '', pills: [{ label }] };
    }
    const intakeStripped = parseIntakeEnvelope(wakeup.isWakeup ? wakeup.text : text);
    const parsed = parseMatterEnvelope(intakeStripped.text);
    const m = parsed.matter;
    return {
      text: parsed.text,
      pills: m
        ? [
            {
              label: '事项 · ' + m.matterTitle + (m.role === 'coordinator' ? ' · 主控' : ''),
              title: m.path ?? m.matterTitle,
            },
          ]
        : [],
    };
  });

  registerMentionRanker(host, getWorkspace);
  host.registerSidebarPartitioner((allSessions, filterCtx) => {
    if (!workspace) return { hiddenSessionIds: [] };
    const m = model(workspace);
    const hasRoots = (m.childrenByParent.get('__root__')?.length ?? 0) > 0;
    const hostState = host.getState();
    const effective = resolveEffectiveScope(
      m,
      allSessions,
      hostState.selectedSessionId,
      hostState.dismissals,
    );
    const suppressStandalone =
      hasRoots &&
      !filterCtx?.hasActiveFilter &&
      effective !== STANDALONE_SCOPE &&
      (effective === COORDINATORS_SCOPE || m.matterById.has(effective));
    return {
      hiddenSessionIds: m.bindingBySession.keys(),
      attentionSessionIds: m.needsHumanSessionIds,
      hasGroups: m.activeMatters.length > 0,
      suppressStandalone,
      searchLabels: new Map(
        [...m.bindingBySession].map(([id, b]) => [id, m.matterById.get(b.matterId)!.title]),
      ),
    };
  });

  host.registerSidebarSessionMenuProvider((session, { isEn }) => {
    if (!workspace) return [];
    const m = model(workspace);
    const binding = m.bindingBySession.get(session.id);
    const del = m.delegationByChild.get(session.id);
    const isMuted =
      !!binding &&
      !isFocusVisibleSession(
        session,
        binding,
        del,
        m.needsHumanSessionIds,
        host.getState().dismissals,
      );
    return buildSessionMenuItems(m, session, { isEn, isMuted });
  });

  function mount<K extends PierWebSlot>(
    name: K,
    render: (context: PierWebSlotContexts[K]) => ReactNode,
  ) {
    host.registerSlot(name, (container, context) => {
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
      <SettingsPanel client={client} context={ctx} refreshWorkspaceNow={refreshWorkspaceNow} />
    );
  });
  mount('sidebar.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? (
      <SidebarTree
        {...ctx}
        {...{
          workspace,
          host,
          client,
          scope,
          actions,
          open,
          create,
          createSession,
          refreshWorkspaceNow,
        }}
      />
    ) : null;
  });
  mount('session.header.actions', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? (
      <Header {...ctx} {...{ workspace, open, create, assign, openPromoteModal }} />
    ) : null;
  });
  mount('thread.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? (
      <ThreadTopEscalations {...ctx} {...{ workspace, host, client, open, refreshWorkspaceNow }} />
    ) : null;
  });
  mount('overlay', () => {
    const isEn = resolveIsEn();
    const queryToastHidden = error?.source === 'query' && isConnectionOffline();
    const errorTitle = error ? (isEn ? error.title.en : error.title.zh) : '';
    const resolvedDetail = error
      ? error.rawError !== undefined
        ? sanitizeErrorReason(error.rawError, isEn)
        : error.message
      : '';
    const errorDetail =
      error && resolvedDetail && resolvedDetail !== errorTitle
        ? resolvedDetail
        : error?.source === 'action' && !resolvedDetail
          ? isEn
            ? 'Please try again.'
            : '请稍后重试'
          : '';
    return (
      <>
        {error && !queryToastHidden && (
          <div
            key={error.id}
            className={
              'matter-error-toast' +
              (error.source === 'query' ? ' is-query' : ' is-action') +
              (errorClosing ? ' is-closing' : '')
            }
            role="alert"
            aria-live="assertive"
            data-testid="matter-error-toast"
            data-error-source={error.source}
          >
            <span className="matter-error-toast-icon" aria-hidden="true">
              <Icon name="alert" size={14} />
            </span>
            <div className="matter-error-toast-body">
              <p className="matter-error-toast-title" data-testid="matter-error-toast-title">
                {errorTitle}
              </p>
              {errorDetail && (
                <p className="matter-error-toast-detail" data-testid="matter-error-toast-detail">
                  {errorDetail}
                </p>
              )}
            </div>
            <button
              type="button"
              className="matter-error-toast-close"
              data-testid="matter-error-toast-close"
              aria-label={isEn ? 'Dismiss' : '关闭'}
              title={isEn ? 'Dismiss' : '关闭'}
              onClick={dismissError}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        )}
        {active && workspace && (
          <MatterDrawer
            key={active}
            client={client}
            workspace={workspace}
            sessions={host.getState().sessions}
            selectedSessionId={host.getState().selectedSessionId}
            runtimes={host.getState().runtimes}
            isEn={isEn}
            matterId={active}
            createParentId={parent}
            onClose={() => open('')}
            onSelectMatter={open}
            onPickSession={(id) => {
              open('');
              host.selectSession(id);
            }}
            onCreateSessionInMatter={createSession}
            onBootstrapped={focusBootstrappedMatter}
            onAssist={host.configureWithCoordinator}
          />
        )}
        {promoteTarget && workspace && (
          <PromoteSessionModal
            client={client}
            clearActionError={clearActionError}
            key={promoteTarget.id}
            session={promoteTarget}
            sessions={host.getState().sessions}
            workspace={workspace}
            isEn={isEn}
            onClose={closePromoteModal}
            onBootstrapped={focusBootstrappedMatter}
            onPartialFailure={(message) =>
              showActionError(new Error(message), {
                zh: '部分会话归入失败',
                en: 'Some sessions could not be added',
              })
            }
          />
        )}
      </>
    );
  });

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

  const unsubscribe = workspaceQuery.subscribe((result) => {
    if (result.data !== undefined) {
      workspace = result.data;
      const currentSelected = host.getState().selectedSessionId;
      if (currentSelected) {
        recordSessionForScope(currentSelected);
      }
      syncCoordReadCursors();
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
    unsubscribeHostState();
    scope.dispose();
    unsubscribe();
    cache.clear();
  };
}
