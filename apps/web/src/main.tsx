import { PluginSlot, PluginWorkspaceViewMount, usePlugins, PluginProvider } from './plugin-host.ts';
import {
  Activity,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { SubmissionPreview, UserBubbleMarkdown, type FileLinkRef } from '@ai-pier/react';
import {
  historyLimits,
  type Agent,
  type Detail,
  type ParsedSessionMention,
  type Session,
  type SessionList,
  type ToolBodyRef,
  type TurnDelivery,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { createPierLifecycle, isPierAccessDenied, visiblePierData } from '@ai-pier/sdk/lifecycle';
import { usePierEvents } from './usePierEvents.ts';
import { useSubmissionPreviews } from './useSessionSend.ts';
import { useTranscriptHistory } from './useTranscriptHistory.ts';
import { pierCacheScope, pierKeys } from './pier-cache.ts';
import { Approvals } from './Approvals.tsx';
import { AccessGate } from './AccessGate.tsx';
import { SettingsPage } from './SettingsPage.tsx';
import { PluginManager } from './PluginManager.tsx';
import { CommandBar } from './CommandBar.tsx';
import { Composer } from './Composer.tsx';
import { NewSession, type CreatedSessionHandoff } from './NewSession.tsx';
import { SessionCards } from './SessionCards.tsx';
import { Sidebar } from './Sidebar.tsx';
import { Devices } from './Devices.tsx';
import { NodeRedirectView } from './NodeRedirectView.tsx';
import { ProvidersDialog } from './ProvidersDialog.tsx';
import { ProtocolDrawer } from './ProtocolDrawer.tsx';
import { SessionRenameDialog } from './SessionRenameDialog.tsx';
import { ShareDialog } from './ShareDialog.tsx';
import { SharedSessionPage } from './SharedSessionPage.tsx';
import { ShowcaseGuide } from './ShowcaseGuide.tsx';
import type { ShowcaseStepSpec } from './docs-site/showcase/showcase-scenarios.ts';
import { PluginSidePaneTriggers, SidePaneHost, type SidePaneEntry } from './SidePaneHost.tsx';
import { LocaleProvider, useLocale } from './i18n.tsx';
import { demoScenarioOptions, type DemoScenarioId } from './demo-scenarios.ts';
import { ThreadHeader, Transcript, userPrompts } from './Thread.tsx';
import {
  attentionEventStamp,
  isAttentionSession,
  isSessionAttentionDismissed,
  loadAttentionDismissals,
  saveAttentionDismissals,
  useEditorMarkdown,
  useSendMode,
  useTheme,
  type ThemeMode,
} from './orchestration.ts';
import {
  isStandaloneShowcase,
  navigate,
  onNavigate,
  problem,
  isDeviceOffline,
  readToken,
  redeemAccessLink,
  sessionInUrl,
  shareInUrl,
  storeToken,
  takeAccessLink,
  forgetPasswordSession,
} from './environment.ts';

function SubmissionHandoff({
  detail,
  children,
}: {
  detail: Detail;
  children(view: ReturnType<typeof useSubmissionPreviews>): ReactNode;
}) {
  return children(useSubmissionPreviews(detail));
}

type DemoSource = ReturnType<typeof import('./examples-source.ts').createExampleSource>;
type WorkspaceLifecycle = ReturnType<typeof createPierLifecycle<Detail, SessionList>>;

function SessionThreadPane({
  api,
  sendMode,
  editorMarkdown,
  theme,
  lifecycle,
  toolBodyLoader,
  selected,
  catalogSessions,
  catalogData,
  providerLabels,
  dismissals,
  onDismissAttention,
  disconnected,
  onRefresh,
  demo,
  onShare,
  onManageProviders,
  onSwitchRuntime,
  onPreviewSession,
  onOpenFile,
  sidePaneTriggers,
  paneActive = true,
  shortcutsActive = true,
  onActivatePane,
  ariaLabel,
  initialHandoff,
  onClearHandoff,
  onOpenSidebar,
}: {
  api: PierClient;
  sendMode: TurnDelivery['mode'];
  editorMarkdown: boolean;
  theme: ThemeMode;
  lifecycle: WorkspaceLifecycle;
  toolBodyLoader: { readToolBody(id: string, ref: ToolBodyRef): Promise<any> };
  selected: string;
  catalogSessions: readonly Session[];
  catalogData?: SessionList;
  providerLabels?: ReadonlyMap<string, string>;
  dismissals?: Readonly<Record<string, string>>;
  onDismissAttention?(sessions: readonly Session[]): void;
  disconnected: boolean;
  onRefresh(): void;
  demo?: DemoSource;
  onShare?(session: Session): void;
  onManageProviders?(): void;
  onSwitchRuntime?(seed: {
    deviceId?: string;
    agent: Agent;
    cwd?: string;
    text?: string;
    permissionMode?: string;
  }): void;
  onPreviewSession?(sessionId: string): void;
  onOpenFile?(sessionId: string, ref: FileLinkRef): void;
  sidePaneTriggers?: ReactNode;
  paneActive?: boolean;
  shortcutsActive?: boolean;
  onActivatePane?(): void;
  ariaLabel?: string;
  initialHandoff?: CreatedSessionHandoff;
  onClearHandoff?(): void;
  onOpenSidebar?(): void;
}) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const [jump, setJump] = useState<{ sessionId: string; messageId: string }>();
  const jumpTo = (messageId: string) => setJump({ sessionId: selected, messageId });

  const detail = useQuery({
    ...lifecycle.detailOptions(selected, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    }),
    enabled: !!selected,
  });
  const liveEnabled = !!selected && !!detail.data?.liveVersion;
  const live = useQuery({ ...lifecycle.liveOptions(selected), enabled: liveEnabled });

  const forbidden = isPierAccessDenied(detail.error) || isPierAccessDenied(live.error);
  const head = forbidden ? undefined : detail.data;
  const listed = !forbidden
    ? catalogSessions.find((session) => session.id === selected)
    : undefined;
  const catalogRevision = catalogData?.catalog?.revision;
  const syncedCatalogRef = useRef<number | undefined>(catalogRevision);
  useEffect(() => {
    if (catalogRevision === undefined || syncedCatalogRef.current === catalogRevision) return;
    syncedCatalogRef.current = catalogRevision;
    if (
      listed &&
      head &&
      (listed.title !== head.session.title || listed.customTitle !== head.session.customTitle)
    ) {
      void cache.invalidateQueries({ queryKey: lifecycle.keys.session(selected) });
    }
  }, [cache, catalogRevision, head, lifecycle.keys, listed, selected]);
  const offline = !!(
    listed?.device?.online === false ||
    isDeviceOffline(detail.error) ||
    isDeviceOffline(live.error)
  );
  const current = useMemo(
    () =>
      head?.session.device && offline
        ? {
            ...head,
            session: {
              ...head.session,
              device: { ...head.session.device, online: false },
              activity: { state: 'unknown' as const },
            },
          }
        : head,
    [head, offline],
  );
  const stale = !!detail.error || offline;
  const { page, earlier } = useTranscriptHistory(head, lifecycle.historyOptions);
  const transcript = useMemo(
    () =>
      current &&
      page &&
      applyLiveConversation(
        {
          ...current,
          messages: page.messages,
          turns: page.turns,
        },
        live.data,
      ),
    [current, page, live.data],
  );
  const plugins = usePlugins();
  const prompts = useMemo(
    () => (page ? userPrompts(page.messages, plugins.transform) : []),
    [page?.messages, plugins],
  );
  const activeHandoff = initialHandoff?.sessionId === selected ? initialHandoff : undefined;
  const handoffSession = useMemo<Session | undefined>(
    () =>
      !current && !listed && activeHandoff
        ? {
            id: selected,
            nativeId: activeHandoff.nativeId ?? '',
            agent: activeHandoff.agent,
            agentLabel: activeHandoff.agentLabel,
            cwd: activeHandoff.cwd,
            title: activeHandoff.text.trim().slice(0, 60) || (isEn ? 'New chat' : '新对话'),
            updatedAt: activeHandoff.at,
            activity: { state: 'running' },
          }
        : undefined,
    [current, listed, activeHandoff, selected, isEn],
  );
  useEffect(() => {
    if (activeHandoff && transcript?.messages.some((m) => m.role === 'user')) {
      onClearHandoff?.();
    }
  }, [activeHandoff, transcript, onClearHandoff]);
  const session = current?.session ?? listed ?? handoffSession;
  const canReply = Boolean(current && current.access.mode === 'reply' && !stale);
  const isThreadActive = Boolean(paneActive && current && transcript && !forbidden);
  const directSend = useMutation({
    mutationKey: ['reply', selected],
    mutationFn: async ({ text, requestId }: { text: string; requestId: string }) => {
      const receipt = await api.send(selected, text, requestId);
      return { receipt };
    },
    onSettled: () => {
      if (!selected) return;
      void Promise.all([
        cache.invalidateQueries({ queryKey: pierKeys.session(selected) }),
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
      ]);
    },
  });
  const sendDirectMessage = directSend.mutateAsync;
  const sendThreadMessage = useCallback(
    async (text: string) => {
      if (!selected || !canReply) {
        throw new Error(
          isEn ? 'This session cannot accept replies right now.' : '当前会话暂不可回复。',
        );
      }
      await sendDirectMessage({ requestId: crypto.randomUUID(), text });
    },
    [selected, canReply, isEn, sendDirectMessage],
  );

  return (
    <main
      className="thread"
      aria-label={ariaLabel || '当前会话'}
      onFocusCapture={onActivatePane}
      onPointerDownCapture={onActivatePane}
    >
      {disconnected && (
        <p role="status" className="connection-note">
          事件连接已断开，当前显示上次读取的状态。
        </p>
      )}
      {offline && current && (
        <p role="status" className="connection-note">
          原设备已离线，当前显示已读取的会话记录。
        </p>
      )}
      <ThreadHeader
        prompts={prompts}
        key={selected}
        session={session}
        detail={current}
        providerLabels={providerLabels}
        attentionDismissed={session ? isSessionAttentionDismissed(session, dismissals) : false}
        onDismissAttention={onDismissAttention ? (s) => onDismissAttention([s]) : undefined}
        onJump={jumpTo}
        showDevice={catalogSessions.some((item) => item.device)}
        onShare={onShare}
        sidePaneTriggers={sidePaneTriggers}
        onOpenSidebar={onOpenSidebar}
      />
      {(detail.error || live.error) && !offline && (
        <div role="alert" className="detail-error problem">
          {problem(detail.error ?? live.error)}{' '}
          <button type="button" className="text-button" onClick={onRefresh}>
            刷新
          </button>
        </div>
      )}
      {session && (
        <PluginSlot
          name="thread.top"
          context={{
            session,
            locale,
            isEn,
            theme,
            canReply,
            isActive: isThreadActive,
            sendMessage: sendThreadMessage,
          }}
        />
      )}
      {current && transcript ? (
        <SubmissionHandoff detail={transcript} key={'submission-' + selected}>
          {(submissionView) => (
            <>
              <SessionCards
                detail={transcript}
                client={api}
                catalog={catalogData as any}
                canReply={current.access.mode === 'reply' && !stale}
              >
                <Transcript
                  prompts={prompts}
                  detail={transcript}
                  submissionView={submissionView}
                  initialSubmission={activeHandoff}
                  earlier={offline ? undefined : earlier}
                  toolBodyLoader={toolBodyLoader}
                  client={api}
                  jump={jump?.sessionId === selected ? jump : undefined}
                  onJump={jumpTo}
                  onOpenMention={
                    onPreviewSession
                      ? (mention: ParsedSessionMention) => onPreviewSession(mention.sessionId)
                      : undefined
                  }
                  onOpenFile={onOpenFile ? (ref) => onOpenFile(selected, ref) : undefined}
                />
              </SessionCards>
              {current.canReview && !stale && <Approvals session={current.session} client={api} />}
              <Composer
                id={selected}
                sendMode={sendMode}
                editorMarkdown={editorMarkdown}
                detail={transcript}
                sessions={catalogSessions}
                photosInThread={submissionView.photosInThread}
                canReview={current.canReview}
                stale={stale}
                offline={offline}
                operationOptions={lifecycle.operationOptions}
                client={api}
                shortcutsActive={shortcutsActive}
                onManageProviders={onManageProviders}
                onSwitchRuntime={onSwitchRuntime}
                onPreviewSession={onPreviewSession}
                example={
                  demo && selected === demo.primarySessionId
                    ? { text: demo.scenario.task, label: demo.scenario.action }
                    : undefined
                }
              />
            </>
          )}
        </SubmissionHandoff>
      ) : activeHandoff ? (
        <div className="transcript-shell">
          <div className="transcript" data-testid="transcript">
            <div className="reading">
              <SubmissionPreview
                requestId={activeHandoff.requestId}
                text={activeHandoff.text}
                at={activeHandoff.at}
                accepted
                mentions={activeHandoff.mentions?.map((m) => ({
                  sessionId: m.sessionId,
                  title: m.title || m.sessionId,
                  agent: m.agent,
                  deviceName: m.deviceName,
                  cwd: m.cwd,
                }))}
                onOpenMention={
                  onPreviewSession
                    ? (mention: ParsedSessionMention) => onPreviewSession(mention.sessionId)
                    : undefined
                }
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="standby" role="status">
          {selected
            ? detail.isPending
              ? '正在读取会话…'
              : offline
                ? '原设备已离线，连接后可读取会话。'
                : '暂时无法打开这段会话。'
            : '选择一段会话，查看历史和最新进展。'}
        </div>
      )}
    </main>
  );
}

function initialView(): string {
  const param = new URLSearchParams(location.search).get('view');
  if (param === 'settings' || param === 'plugins') return param;
  if (param === 'console') return 'console';
  if (param && /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9._-]{0,63}$/.test(param)) {
    return param;
  }
  return 'console';
}

function PluginWorkspaceViewOutlet({
  viewKey,
  locale,
  theme,
  onSelectSession,
  onOpenSidePaneTab,
  onNavigateView,
  sidePaneElement,
}: {
  viewKey: string;
  locale: 'zh' | 'en';
  theme: ThemeMode;
  onSelectSession(id: string): void;
  onOpenSidePaneTab(tabId: string): void;
  onNavigateView(next: string): void;
  sidePaneElement: ReactNode;
}) {
  const plugins = usePlugins();
  const entry = plugins.getWorkspaceView(viewKey);
  if (!entry) return null;
  return (
    <div className="shell-workspace">
      <PluginWorkspaceViewMount
        key={entry.key}
        entry={entry}
        context={{
          client: plugins.getSidePaneClient(),
          locale,
          isEn: locale === 'en',
          theme,
          isActive: true,
          selectSession: onSelectSession,
          openSidePaneTab: onOpenSidePaneTab,
          navigateView: onNavigateView,
        }}
      />
      {sidePaneElement}
    </div>
  );
}

function Workspace({
  api,
  onGranted,
  theme,
  onToggleTheme,
  demo,
}: {
  api: PierClient;
  onGranted(token: string): void;
  theme: ThemeMode;
  onToggleTheme(): void;
  demo?: DemoSource;
}) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const toggleTheme = onToggleTheme;
  const sendMode = useSendMode();
  const editorMarkdown = useEditorMarkdown();
  const lifecycle = useMemo(
    () => createPierLifecycle(api, cache, { scope: pierCacheScope }),
    [api, cache],
  );
  const toolBodyLoader = useMemo(
    () => ({
      readToolBody: (id: string, ref: ToolBodyRef) =>
        cache.fetchQuery(lifecycle.toolBodyOptions(id, ref)),
    }),
    [cache, lifecycle],
  );
  const disconnected = usePierEvents(lifecycle);
  const locationId = useSyncExternalStore(onNavigate, sessionInUrl);
  const catalog = useQuery(lifecycle.catalogOptions());
  const refreshCatalog = useMutation({
    mutationFn: () => api.refreshCatalog(),
    onSuccess: () => cache.invalidateQueries({ queryKey: lifecycle.keys.catalog }),
  });
  const catalogData = visiblePierData(catalog.data, catalog.error);
  const sessions = catalogData?.sessions ?? [];

  const catalogRevision = catalogData?.catalog?.revision;
  const prevCatalogRevisionRef = useRef(catalogRevision);
  useEffect(() => {
    if (catalogRevision === undefined || prevCatalogRevisionRef.current === catalogRevision) return;
    prevCatalogRevisionRef.current = catalogRevision;
    void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
    void cache.invalidateQueries({ queryKey: ['devices'] });
  }, [cache, catalogRevision]);

  const [view, setView] = useState<string>(() => initialView());
  useEffect(() => {
    const restore = () => setView(initialView());
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  const selectView = useCallback(
    (next: string) => {
      const target = next === 'mesh' ? 'console' : next;
      if (target === view) return;
      const url = new URL(location.href);
      if (target === 'console') url.searchParams.delete('view');
      else url.searchParams.set('view', target);
      history.pushState(target === 'settings' ? { fromWorkspace: true } : null, '', url);
      setView(target);
    },
    [view],
  );
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(max-width: 760px)').matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(max-width: 760px)');
    setIsMobileViewport(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsMobileViewport(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);
  const [demoDismissedPrimary, setDemoDismissedPrimary] = useState(false);
  const [creationSeedKey, setCreationSeedKey] = useState(0);
  const [creationPreset, setCreationPreset] = useState<'standard' | 'mesh'>('standard');
  const [creationSeed, setCreationSeed] = useState<
    | {
        deviceId?: string;
        agent?: Agent;
        preferredAgent?: Agent;
        preferredPermissionMode?: string;
        cwd?: string;
        text?: string;
        pluginData?: Record<string, unknown>;
        preserveForm?: boolean;
      }
    | undefined
  >();
  const [createdHandoff, setCreatedHandoff] = useState<CreatedSessionHandoff | undefined>();
  const [showDevices, setShowDevices] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [showProtocol, setShowProtocol] = useState(false);
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: ({ signal }) => api.providers({ signal }),
    retry: false,
  });
  const providerLabels = useMemo(
    () => new Map((providersQuery.data ?? []).map((p) => [p.id, p.label])),
    [providersQuery.data],
  );
  const [localDismissals, setLocalDismissals] = useState<Record<string, string>>(() =>
    demo ? {} : loadAttentionDismissals(),
  );
  const [attentionError, setAttentionError] = useState('');
  const confirmedDismissalsRef = useRef<Record<string, string>>(localDismissals);
  const pendingDismissRef = useRef<Map<string, string>>(new Map());
  const pendingRestoreRef = useRef<{ all: boolean; ids: Set<string> }>({
    all: false,
    ids: new Set(),
  });
  const applyPendingDismissals = useCallback((base: Readonly<Record<string, string>>) => {
    const next: Record<string, string> = pendingRestoreRef.current.all ? {} : { ...base };
    for (const id of pendingRestoreRef.current.ids) delete next[id];
    for (const [id, stamp] of pendingDismissRef.current.entries()) {
      if (!next[id] || stamp > next[id]) next[id] = stamp;
    }
    return next;
  }, []);
  const dismissalsQuery = useQuery({
    queryKey: ['attention-dismissals'],
    queryFn: async ({ signal }) => {
      const saved = await api.attentionDismissals({ signal });
      confirmedDismissalsRef.current = saved;
      const merged = applyPendingDismissals(saved);
      setLocalDismissals(merged);
      if (!demo) saveAttentionDismissals(merged);
      return merged;
    },
    retry: false,
  });
  const dismissals = dismissalsQuery.data ?? localDismissals;
  const dismissAttention = useCallback(
    (targets: readonly Session[]) => {
      const items = targets
        .map((s) => ({ sessionId: s.id, updatedAt: attentionEventStamp(s) }))
        .filter((item) => item.sessionId && item.updatedAt);
      if (!items.length) return;
      setAttentionError('');
      pendingRestoreRef.current.all = false;
      for (const item of items) {
        pendingRestoreRef.current.ids.delete(item.sessionId);
        const existing = pendingDismissRef.current.get(item.sessionId);
        if (!existing || item.updatedAt > existing) {
          pendingDismissRef.current.set(item.sessionId, item.updatedAt);
        }
      }
      const optimistic = applyPendingDismissals(confirmedDismissalsRef.current);
      setLocalDismissals(optimistic);
      if (!demo) saveAttentionDismissals(optimistic);
      cache.setQueryData<Record<string, string>>(['attention-dismissals'], optimistic);
      void api
        .dismissAttention(items)
        .then((saved) => {
          confirmedDismissalsRef.current = saved;
          for (const item of items) {
            const pending = pendingDismissRef.current.get(item.sessionId);
            if (pending && pending <= item.updatedAt) {
              pendingDismissRef.current.delete(item.sessionId);
            }
          }
          const merged = applyPendingDismissals(saved);
          cache.setQueryData(['attention-dismissals'], merged);
          setLocalDismissals(merged);
          if (!demo) saveAttentionDismissals(merged);
        })
        .catch((err) => {
          for (const item of items) {
            const pending = pendingDismissRef.current.get(item.sessionId);
            if (pending && pending <= item.updatedAt) {
              pendingDismissRef.current.delete(item.sessionId);
            }
          }
          const reverted = applyPendingDismissals(confirmedDismissalsRef.current);
          cache.setQueryData(['attention-dismissals'], reverted);
          setLocalDismissals(reverted);
          if (!demo) saveAttentionDismissals(reverted);
          setAttentionError(`清理状态未能保存到服务端：${problem(err)}`);
        });
    },
    [api, cache, demo, applyPendingDismissals],
  );
  const restoreAttention = useCallback(
    (sessionIds?: readonly string[]) => {
      setAttentionError('');
      if (!sessionIds?.length) {
        pendingDismissRef.current.clear();
        pendingRestoreRef.current.all = true;
        pendingRestoreRef.current.ids.clear();
      } else {
        for (const id of sessionIds) {
          pendingDismissRef.current.delete(id);
          pendingRestoreRef.current.ids.add(id);
        }
      }
      const optimistic = applyPendingDismissals(confirmedDismissalsRef.current);
      setLocalDismissals(optimistic);
      if (!demo) saveAttentionDismissals(optimistic);
      cache.setQueryData<Record<string, string>>(['attention-dismissals'], optimistic);
      void api
        .restoreAttention(sessionIds)
        .then((saved) => {
          confirmedDismissalsRef.current = saved;
          if (!sessionIds?.length) {
            pendingRestoreRef.current.all = false;
            pendingRestoreRef.current.ids.clear();
          } else {
            for (const id of sessionIds) pendingRestoreRef.current.ids.delete(id);
          }
          const merged = applyPendingDismissals(saved);
          cache.setQueryData(['attention-dismissals'], merged);
          setLocalDismissals(merged);
          if (!demo) saveAttentionDismissals(merged);
        })
        .catch((err) => {
          if (!sessionIds?.length) {
            pendingRestoreRef.current.all = false;
          } else {
            for (const id of sessionIds) pendingRestoreRef.current.ids.delete(id);
          }
          const reverted = applyPendingDismissals(confirmedDismissalsRef.current);
          cache.setQueryData(['attention-dismissals'], reverted);
          setLocalDismissals(reverted);
          if (!demo) saveAttentionDismissals(reverted);
          setAttentionError(`恢复状态未能同步到服务端：${problem(err)}`);
        });
    },
    [api, cache, demo, applyPendingDismissals],
  );
  const [shareTarget, setShareTarget] = useState<Session | null>(null);
  const [renameTarget, setRenameTarget] = useState<Session | null>(null);
  const activeRenameTarget = renameTarget
    ? (sessions.find((s) => s.id === renameTarget.id) ?? renameTarget)
    : null;
  const [sidePaneEntries, setSidePaneEntries] = useState<SidePaneEntry[]>([]);
  const [activeSideTabId, setActiveSideTabId] = useState<string>('');
  const [activePane, setActivePane] = useState<'main' | 'side-pane'>('main');
  const [forcedTriage, setForcedTriage] = useState<'attention' | 'running' | undefined>();
  const [demoResult, setDemoResult] = useState('');

  const openArtifactTab = useCallback((sourceSessionId: string, ref: FileLinkRef) => {
    const id = `artifact:${sourceSessionId}:${ref.path}`;
    setSidePaneEntries((prev) => {
      const existing = prev.find((item) => item.id === id);
      if (existing && existing.kind === 'artifact') {
        return prev.map((item) =>
          item.id === id && item.kind === 'artifact'
            ? { ...item, name: ref.name, startLine: ref.startLine, endLine: ref.endLine }
            : item,
        );
      }
      return [
        ...prev,
        {
          id,
          kind: 'artifact',
          sessionId: sourceSessionId,
          path: ref.path,
          name: ref.name,
          startLine: ref.startLine,
          endLine: ref.endLine,
          viewMode: 'preview',
          refreshKey: 0,
        },
      ];
    });
    setActiveSideTabId(id);
    setActivePane('side-pane');
  }, []);

  const openSessionSideTab = useCallback(
    (targetSessionId: string) => {
      if (!targetSessionId) return;
      const id = `session:${targetSessionId}`;
      const match = sessions.find((item) => item.id === targetSessionId);
      setSidePaneEntries((prev) => {
        if (prev.some((item) => item.id === id)) return prev;
        return [...prev, { id, kind: 'session', sessionId: targetSessionId, title: match?.title }];
      });
      setActiveSideTabId(id);
      setActivePane('side-pane');
    },
    [sessions],
  );

  const openPluginSideTab = useCallback((pluginTabKey: string) => {
    if (!pluginTabKey) return;
    const id = `plugin:${pluginTabKey}`;
    setSidePaneEntries((prev) => {
      if (prev.some((item) => item.id === id)) return prev;
      return [...prev, { id, kind: 'plugin', pluginTabKey }];
    });
    setActiveSideTabId(id);
    setActivePane('side-pane');
  }, []);

  const closeSideTab = useCallback((tabId: string) => {
    setSidePaneEntries((prev) => {
      const idx = prev.findIndex((item) => item.id === tabId);
      if (idx < 0) return prev;
      const next = prev.filter((item) => item.id !== tabId);
      setActiveSideTabId((current) => {
        if (current !== tabId) return current;
        if (!next.length) return '';
        return next[Math.min(idx, next.length - 1)].id;
      });
      if (!next.length) setActivePane('main');
      return next;
    });
  }, []);

  const closeSidePane = useCallback(() => {
    setSidePaneEntries([]);
    setActiveSideTabId('');
    setActivePane('main');
  }, []);

  const updateArtifactTab = useCallback(
    (
      tabId: string,
      patch: Partial<
        Pick<
          Extract<SidePaneEntry, { kind: 'artifact' }>,
          'viewMode' | 'refreshKey' | 'artifactKind' | 'name'
        >
      >,
    ) => {
      setSidePaneEntries((prev) =>
        prev.map((item) =>
          item.id === tabId && item.kind === 'artifact' ? { ...item, ...patch } : item,
        ),
      );
    },
    [],
  );

  const first = demo?.primarySessionId ?? sessions[0]?.id;
  const isDesktop =
    typeof window !== 'undefined' && window.matchMedia('(min-width: 761px)').matches;
  const selected = locationId || (demo && isDesktop && !demoDismissedPrimary && first ? first : '');

  useEffect(() => {
    if (createdHandoff && selected !== createdHandoff.sessionId) {
      setCreatedHandoff(undefined);
    }
  }, [createdHandoff, selected]);

  useEffect(() => {
    if (catalog.error instanceof PierClientError && catalog.error.status === 401) {
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [catalog.error]);

  const openNewSessionHome = useCallback(
    (seed?: {
      deviceId?: string;
      agent?: Agent;
      preferredAgent?: Agent;
      preferredPermissionMode?: string;
      cwd?: string;
      text?: string;
      pluginData?: Record<string, unknown>;
      enableMcp?: boolean;
      preserveForm?: boolean;
    }) => {
      closeSidePane();
      setMobileSidebarOpen(false);
      if (demo) setDemoDismissedPrimary(true);
      setCreationPreset(seed?.enableMcp ? 'mesh' : 'standard');
      setCreationSeed((prev) =>
        seed?.preserveForm
          ? {
              ...prev,
              pluginData: seed.pluginData,
              ...(seed.text !== undefined ? { text: seed.text } : {}),
              preserveForm: true,
            }
          : seed
            ? {
                deviceId: seed.deviceId,
                agent: seed.agent,
                preferredAgent: seed.preferredAgent,
                preferredPermissionMode: seed.preferredPermissionMode,
                cwd: seed.cwd,
                text: seed.text,
                pluginData: seed.pluginData,
                preserveForm: false,
              }
            : undefined,
      );
      setCreationSeedKey((prev) => prev + 1);
      navigate('');
      selectView('console');
    },
    [closeSidePane, demo, selectView],
  );

  const selectedSession = sessions.find((s) => s.id === selected);

  const sessionCreationContext = useCallback(
    (sourceSessionId?: string) => {
      const targetId = sourceSessionId ?? selected;
      if (!targetId) return undefined;
      const targetSession = sessions.find((s) => s.id === targetId);
      if (!targetSession) return undefined;
      const cachedDetail = cache.getQueryData<Detail>(
        lifecycle.detailOptions(targetId, {
          recentTurns: historyLimits.recentTurns,
          toolBodies: 'on-demand',
        }).queryKey,
      );
      return {
        preferredAgent: targetSession.agent,
        preferredPermissionMode: cachedDetail?.replySelection?.permissionMode,
        ...(targetSession.device ? {} : { cwd: targetSession.cwd }),
      };
    },
    [cache, lifecycle, selected, sessions],
  );

  const clearCreatedHandoff = useCallback(() => setCreatedHandoff(undefined), []);

  const openInConsole = useCallback(
    (sessionId: string) => {
      closeSideTab(`session:${sessionId}`);
      setMobileSidebarOpen(false);
      navigate(sessionId);
      selectView('console');
    },
    [closeSideTab, navigate, selectView],
  );

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; sessionId?: unknown } | null;
      if (
        data?.type === 'pier:open-session' &&
        typeof data.sessionId === 'string' &&
        data.sessionId
      ) {
        openInConsole(data.sessionId);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [openInConsole]);

  if (catalog.error instanceof PierClientError && catalog.error.status === 401)
    return <AccessGate message="当前标签页的授权已失效。" onGranted={onGranted} />;

  const refresh = () => {
    if (!refreshCatalog.isPending) refreshCatalog.mutate();
    if (selected) {
      void cache.invalidateQueries({ queryKey: lifecycle.keys.session(selected) });
    }
  };

  function handleSelectShowcaseStep(step: ShowcaseStepSpec) {
    if (step.targetView === 'console') {
      if (step.targetSessionId) navigate(step.targetSessionId);
      selectView('console');
    } else {
      selectView(step.targetView);
    }
  }

  function jumpToAttention() {
    const hasAttention = sessions.some((s) => isAttentionSession(s, dismissals));
    setForcedTriage(hasAttention ? 'attention' : 'running');
    selectView('console');
  }

  const demoControls = demo && (
    <details className="demo-controls">
      <summary>{isEn ? 'Demo Data · Stream & Cache' : '演示数据 · 连接与缓存'}</summary>
      <div className="demo-controls-buttons">
        <button
          type="button"
          className="text-button"
          onClick={disconnected ? () => demo.reconnect() : demo.disconnect}
        >
          {disconnected
            ? isEn
              ? 'Reconnect & Resync'
              : '重连并补读'
            : isEn
              ? 'Disconnect SSE'
              : '断开事件'}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!selected}
          onClick={async () => {
            const options = lifecycle.conversationOptions(selected, 2);
            const previous = cache.getQueryData(options.queryKey);
            const result = await cache.fetchQuery({ ...options, staleTime: 0 });
            setDemoResult(
              previous === result
                ? isEn
                  ? 'Revision unchanged — ETag cache reused.'
                  : '版本未变，已复用缓存。'
                : isEn
                  ? `Fetched last ${result.conversation.exchanges.length} turns.`
                  : `取到最近 ${result.conversation.exchanges.length} 轮。`,
            );
          }}
        >
          {isEn ? 'Read Last 2 Turns' : '读最近 2 轮'}
        </button>
      </div>
      {demoResult && <p role="status">{demoResult}</p>}
    </details>
  );

  const sidePaneOpen = sidePaneEntries.length > 0;
  const activeSideEntry =
    sidePaneEntries.find((item) => item.id === activeSideTabId) ?? sidePaneEntries[0];
  const sidePaneHasActiveSession = sidePaneOpen && activeSideEntry?.kind === 'session';
  const mainShortcutsActive = !sidePaneHasActiveSession || activePane === 'main';
  const workspaceVisible = view === 'console' && !(isMobileViewport && mobileSidebarOpen);

  const sidePaneElement = (
    <SidePaneHost
      open={sidePaneOpen}
      entries={sidePaneEntries}
      activeTabId={activeSideTabId}
      api={api}
      sessions={sessions}
      currentSession={selectedSession}
      locale={locale}
      theme={theme}
      onSelectTab={(tabId) => {
        setActiveSideTabId(tabId);
        setActivePane('side-pane');
      }}
      onCloseTab={closeSideTab}
      onClose={closeSidePane}
      onUpdateArtifact={updateArtifactTab}
      onOpenFile={openArtifactTab}
      onOpenInConsole={openInConsole}
      onActivatePane={() => setActivePane('side-pane')}
      renderSessionPane={(sessionId, isActive) => (
        <SessionThreadPane
          api={api}
          sendMode={sendMode.mode}
          editorMarkdown={editorMarkdown.enabled}
          theme={theme}
          lifecycle={lifecycle}
          toolBodyLoader={toolBodyLoader}
          selected={sessionId}
          catalogSessions={sessions}
          catalogData={catalogData}
          providerLabels={providerLabels}
          dismissals={dismissals}
          onDismissAttention={dismissAttention}
          disconnected={disconnected}
          onRefresh={refresh}
          demo={demo}
          onShare={demo ? undefined : setShareTarget}
          onManageProviders={() => setShowProviders(true)}
          onPreviewSession={openSessionSideTab}
          onOpenFile={openArtifactTab}
          paneActive={workspaceVisible && isActive && activePane === 'side-pane'}
          shortcutsActive={workspaceVisible && activePane === 'side-pane' && isActive}
          onActivatePane={() => setActivePane('side-pane')}
          ariaLabel={isEn ? 'Side Peer Session' : '旁路对照会话'}
          onSwitchRuntime={(seed) => {
            openNewSessionHome({
              deviceId: seed.deviceId,
              agent: seed.agent,
              cwd: seed.cwd,
              text: seed.text,
              preferredPermissionMode: seed.permissionMode,
            });
          }}
        />
      )}
    />
  );

  return (
    <UserBubbleMarkdown.Provider value={editorMarkdown.enabled}>
      <PluginProvider
        api={api}
        builtinPlugins={demo?.builtinPlugins}
        state={{
          sessions,
          selectedSessionId: selected,
          catalogRevision: catalogData?.catalog?.revision,
          dismissals,
        }}
        actions={{
          selectSession: openInConsole,
          refreshCatalog: refresh,
          openSidePaneTab: openPluginSideTab,
          openWorkspaceView: selectView,
          openNewSession(opts) {
            const sourceContext = sessionCreationContext(opts?.sourceSessionId);
            const preserveForm = !opts?.sourceSessionId && !selected;
            openNewSessionHome({
              ...(sourceContext ?? {}),
              pluginData: opts?.pluginData,
              text: opts?.titleHint,
              enableMcp: opts?.enableMcp,
              preserveForm,
            });
          },
        }}
      >
        <div className="app-frame">
          {view !== 'settings' && (
            <CommandBar
              view={view}
              onChangeView={selectView}
              sessions={sessions}
              dismissals={dismissals}
              demo={!!demo}
              theme={theme}
              onToggleTheme={toggleTheme}
              onOpenDevices={() => setShowDevices(true)}
              onOpenProviders={() => setShowProviders(true)}
              onJumpAttention={jumpToAttention}
            />
          )}

          <div className="app-main">
            {demo && view !== 'settings' && (
              <ShowcaseGuide
                view={view}
                selectedSessionId={selected}
                onSelectStep={handleSelectShowcaseStep}
                onOpenProtocol={() => setShowProtocol(true)}
              />
            )}

            {view === 'plugins' && (
              <main className="workspace-page" aria-label={isEn ? 'Plugins' : '插件管理'}>
                <div className="page-content">
                  <h1>{isEn ? 'Plugins' : '插件管理'}</h1>
                  <PluginManager api={api} />
                </div>
              </main>
            )}
            {view === 'settings' && (
              <SettingsPage
                sendMode={sendMode}
                editorMarkdown={editorMarkdown}
                theme={theme}
                onToggleTheme={toggleTheme}
                onBack={() =>
                  history.state?.fromWorkspace ? history.back() : selectView('console')
                }
                onOpenPlugins={() => selectView('plugins')}
              />
            )}

            <Activity mode={view === 'console' ? 'visible' : 'hidden'}>
              <div
                className={
                  'shell' +
                  (selected ? ' has-selection' : '') +
                  (mobileSidebarOpen ? ' is-mobile-sidebar-open' : '') +
                  (sidePaneOpen ? ' has-side-pane' : '')
                }
              >
                <Sidebar
                  sessions={sessions}
                  selected={selected}
                  onPick={(id) => {
                    setMobileSidebarOpen(false);
                    navigate(id);
                  }}
                  issues={catalogData?.issues ?? []}
                  loading={catalog.isPending}
                  failure={
                    catalog.error || refreshCatalog.error
                      ? problem(catalog.error ?? refreshCatalog.error)
                      : ''
                  }
                  refresh={refresh}
                  refreshing={refreshCatalog.isPending}
                  create={() => openNewSessionHome(sessionCreationContext())}
                  providerLabels={providerLabels}
                  dismissals={dismissals}
                  attentionError={attentionError}
                  onDismissAttention={dismissAttention}
                  onRestoreAttention={restoreAttention}
                  onRenameSession={demo ? undefined : setRenameTarget}
                  demo={demo ? (isEn ? 'Sessions' : '样板间会话') : undefined}
                  demoControls={demoControls}
                  forcedTriage={forcedTriage}
                  onClearForcedTriage={() => setForcedTriage(undefined)}
                  onCloseMobile={() => setMobileSidebarOpen(false)}
                />
                <div className="shell-workspace">
                  {selected ? (
                    <SessionThreadPane
                      api={api}
                      sendMode={sendMode.mode}
                      editorMarkdown={editorMarkdown.enabled}
                      theme={theme}
                      lifecycle={lifecycle}
                      toolBodyLoader={toolBodyLoader}
                      selected={selected}
                      catalogSessions={sessions}
                      catalogData={catalogData}
                      providerLabels={providerLabels}
                      dismissals={dismissals}
                      onDismissAttention={dismissAttention}
                      disconnected={disconnected}
                      onRefresh={refresh}
                      demo={demo}
                      onShare={demo ? undefined : setShareTarget}
                      onManageProviders={() => setShowProviders(true)}
                      onPreviewSession={openSessionSideTab}
                      onOpenFile={openArtifactTab}
                      paneActive={workspaceVisible && mainShortcutsActive}
                      shortcutsActive={workspaceVisible && mainShortcutsActive}
                      onActivatePane={() => setActivePane('main')}
                      initialHandoff={createdHandoff}
                      onClearHandoff={clearCreatedHandoff}
                      onOpenSidebar={() => setMobileSidebarOpen(true)}
                      sidePaneTriggers={
                        <PluginSidePaneTriggers
                          session={selectedSession}
                          locale={locale}
                          theme={theme}
                          openEntries={sidePaneEntries}
                          activeTabId={activeSideTabId}
                          onOpenPluginTab={openPluginSideTab}
                        />
                      }
                      onSwitchRuntime={(seed) =>
                        openNewSessionHome({
                          deviceId: seed.deviceId,
                          agent: seed.agent,
                          cwd: seed.cwd,
                          text: seed.text,
                          preferredPermissionMode: seed.permissionMode,
                        })
                      }
                    />
                  ) : (
                    <NewSession
                      mode="home"
                      seedNonce={creationSeedKey}
                      client={api}
                      sessions={sessions}
                      editorMarkdown={editorMarkdown.enabled}
                      demo={!!demo}
                      initialPreset={creationPreset}
                      initialDeviceId={creationSeed?.deviceId}
                      initialAgent={creationSeed?.agent}
                      preferredAgent={creationSeed?.preferredAgent}
                      preferredPermissionMode={creationSeed?.preferredPermissionMode}
                      initialText={creationSeed?.text}
                      initialPluginData={creationSeed?.pluginData}
                      initialCwd={creationSeed?.cwd}
                      preserveForm={creationSeed?.preserveForm}
                      onManageProviders={() => setShowProviders(true)}
                      onOpenSidebar={() => setMobileSidebarOpen(true)}
                      onCreated={(handoff) => {
                        setCreationPreset('standard');
                        setCreationSeed(undefined);
                        setCreatedHandoff(handoff);
                        setMobileSidebarOpen(false);
                        if (view !== 'console') selectView('console');
                      }}
                    />
                  )}
                  {sidePaneElement}
                </div>
              </div>
            </Activity>

            {view !== 'console' && view !== 'plugins' && view !== 'settings' && (
              <PluginWorkspaceViewOutlet
                viewKey={view}
                locale={locale}
                theme={theme}
                onSelectSession={openInConsole}
                onOpenSidePaneTab={openPluginSideTab}
                onNavigateView={selectView}
                sidePaneElement={sidePaneElement}
              />
            )}
          </div>

          {shareTarget && (
            <ShareDialog client={api} session={shareTarget} close={() => setShareTarget(null)} />
          )}

          {activeRenameTarget && (
            <SessionRenameDialog
              key={activeRenameTarget.id}
              client={api}
              session={activeRenameTarget}
              close={() => setRenameTarget(null)}
            />
          )}

          {showProtocol && <ProtocolDrawer onClose={() => setShowProtocol(false)} />}

          {showDevices && (
            <Devices
              client={api}
              close={() => {
                setShowDevices(false);
                void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
                void cache.invalidateQueries({ queryKey: ['devices'] });
              }}
            />
          )}

          {showProviders && <ProvidersDialog client={api} close={() => setShowProviders(false)} />}

          <PluginSlot name="overlay" context={{}} />
        </div>
      </PluginProvider>
    </UserBubbleMarkdown.Provider>
  );
}

function AuthenticatedWorkspace({
  api,
  onGranted,
  theme,
  onToggleTheme,
}: {
  api: PierClient;
  onGranted(token: string): void;
  theme: ThemeMode;
  onToggleTheme(): void;
}) {
  const cache = useQueryClient();
  const [roleSettled, setRoleSettled] = useState(false);
  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => api.devices({ signal }),
    refetchInterval: (query) => (query.state.data?.role === 'node' ? 3000 : false),
    retry: false,
  });

  if (!roleSettled && !devicesQuery.isPending) {
    setRoleSettled(true);
  }

  useEffect(() => {
    if (devicesQuery.error instanceof PierClientError && devicesQuery.error.status === 401) {
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [devicesQuery.error]);

  if (devicesQuery.error instanceof PierClientError && devicesQuery.error.status === 401) {
    return <AccessGate message="当前标签页的授权已失效。" onGranted={onGranted} />;
  }

  if (!roleSettled && devicesQuery.isPending) {
    return <div className="node-redirect-shell" aria-busy="true" />;
  }

  if (devicesQuery.data?.role === 'node') {
    return (
      <NodeRedirectView
        api={api}
        workspace={devicesQuery.data}
        theme={theme}
        onToggleTheme={onToggleTheme}
        onLeftWorkspace={() => {
          void Promise.all([
            cache.invalidateQueries({ queryKey: ['devices'] }),
            cache.invalidateQueries({ queryKey: ['new-session-devices'] }),
            cache.invalidateQueries({ queryKey: pierKeys.catalog }),
          ]);
        }}
      />
    );
  }

  return <Workspace api={api} onGranted={onGranted} theme={theme} onToggleTheme={onToggleTheme} />;
}

function App() {
  const { theme, toggle: toggleTheme } = useTheme();
  const shareId = useSyncExternalStore(onNavigate, shareInUrl);
  const [access, setAccess] = useState<{ token?: string; opening?: boolean; message?: string }>(
    () => ({
      token: readToken(),
      opening: new URLSearchParams(location.hash.slice(1)).has('invite'),
    }),
  );
  const grantAccess = useCallback((token: string) => {
    storeToken(token);
    setAccess({ token });
  }, []);
  useEffect(() => {
    if (shareId) return;
    let current: AbortController | undefined;
    function syncAccess() {
      if (shareInUrl()) return;
      const invite = takeAccessLink();
      if (invite === undefined) {
        if (!current) setAccess({ token: readToken() });
        return;
      }
      current?.abort();
      const request = new AbortController();
      current = request;
      setAccess({ opening: true });
      void redeemAccessLink(invite, request.signal)
        .then((token) => {
          if (request.signal.aborted) return;
          current = undefined;
          grantAccess(token);
        })
        .catch((error: unknown) => {
          if (request.signal.aborted) return;
          current = undefined;
          setAccess({ message: problem(error) });
        });
    }
    const unsubscribe = onNavigate(syncAccess);
    syncAccess();
    return () => {
      current?.abort();
      unsubscribe();
    };
  }, [grantAccess, shareId]);
  const { token } = access;
  const connection = useMemo(() => {
    if (shareId || !token) return null;
    return {
      api: new PierClient({ token }),
      queries: new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: 1500 },
          mutations: { retry: false, networkMode: 'always' },
        },
      }),
    };
  }, [shareId, token]);
  if (shareId) return <SharedSessionPage key={shareId} shareId={shareId} />;
  return connection ? (
    <QueryClientProvider key={token} client={connection.queries}>
      <AuthenticatedWorkspace
        api={connection.api}
        onGranted={grantAccess}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    </QueryClientProvider>
  ) : (
    <AccessGate message={access.message} opening={access.opening} onGranted={grantAccess} />
  );
}

const root = createRoot(document.getElementById('root')!);
if (
  isStandaloneShowcase() ||
  location.pathname === '/examples/' ||
  location.pathname === '/examples/index.html'
) {
  const { createExampleSource } = await import('./examples-source.ts');
  function DemoWorkspaceInner() {
    const { locale } = useLocale();
    const { theme, toggle: toggleTheme } = useTheme();
    const [scenario] = useState<DemoScenarioId>(() => {
      const params = new URLSearchParams(location.search);
      const id = params.get('scenario') ?? params.get('view');
      return demoScenarioOptions.find((item) => item.id === id)?.id ?? 'context';
    });
    const demo = useMemo(() => createExampleSource(scenario, locale), [scenario, locale]);
    const queries = useMemo(
      () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1500 } } }),
      [demo],
    );
    useEffect(() => demo.close, [demo]);
    return (
      <QueryClientProvider key={`${scenario}:${locale}`} client={queries}>
        <Workspace
          api={demo.client}
          onGranted={() => {}}
          theme={theme}
          onToggleTheme={toggleTheme}
          demo={demo}
        />
      </QueryClientProvider>
    );
  }
  function DemoWorkspace() {
    return (
      <LocaleProvider>
        <DemoWorkspaceInner />
      </LocaleProvider>
    );
  }
  root.render(<DemoWorkspace />);
} else {
  root.render(
    <LocaleProvider syncTitle={false}>
      <App />
    </LocaleProvider>,
  );
}
