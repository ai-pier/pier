import {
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
import {
  historyLimits,
  type Agent,
  type Detail,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
  type ParsedSessionMention,
  type Session,
  type SessionList,
  type SessionMention,
  type ToolBodyRef,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { createPierLifecycle, isPierAccessDenied, visiblePierData } from '@ai-pier/sdk/lifecycle';
import { usePierEvents } from './usePierEvents.ts';
import { useSubmissionPreviews } from './useSessionSend.ts';
import { useTranscriptHistory } from './useTranscriptHistory.ts';
import { pierCacheScope } from './pier-cache.ts';
import { Approvals } from './Approvals.tsx';
import { AccessGate } from './AccessGate.tsx';
import { CommandBar } from './CommandBar.tsx';
import { Composer } from './Composer.tsx';
import { NewSession, hasPendingCreation } from './NewSession.tsx';
import { SessionCards } from './SessionCards.tsx';
import { Sidebar } from './Sidebar.tsx';
import { Devices } from './Devices.tsx';
import { ProvidersDialog } from './ProvidersDialog.tsx';
import { MeshView } from './MeshView.tsx';
import { MatterDrawer } from './MatterDrawer.tsx';
import { ProtocolDrawer } from './ProtocolDrawer.tsx';
import { ShareDialog } from './ShareDialog.tsx';
import { SharedSessionPage } from './SharedSessionPage.tsx';
import { ShowcaseGuide } from './ShowcaseGuide.tsx';
import { Icon } from './Icon.tsx';
import { LocaleProvider, useLocale } from './i18n.tsx';
import { demoScenarioOptions, type DemoScenarioId } from './demo-scenarios.ts';
import { ThreadHeader, Transcript, userPrompts } from './Thread.tsx';
import {
  attentionEventStamp,
  isAttentionSession,
  isSessionAttentionDismissed,
  loadAttentionDismissals,
  loadMeshEdges,
  saveAttentionDismissals,
  saveMeshEdges,
  useTheme,
  type MeshEdge,
  type WorkspaceView,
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
  onOpenMesh,
  onShare,
  onManageProviders,
  onSwitchRuntime,
  onPreviewSession,
  onMentionSent,
  mattersWorkspace,
  onOpenMatter,
  onAssignMatter,
  onCreateMatter,
}: {
  api: PierClient;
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
  onOpenMesh?(sessionId: string): void;
  onShare?(session: Session): void;
  onManageProviders?(): void;
  onSwitchRuntime?(seed: { deviceId?: string; agent: Agent; cwd?: string; text?: string }): void;
  onPreviewSession?(sessionId: string): void;
  onMentionSent?(fromSessionId: string, mentions: readonly SessionMention[]): void;
  mattersWorkspace?: MatterWorkspaceSnapshot;
  onOpenMatter?(matterId: string): void;
  onAssignMatter?(sessionId: string, matterId: string | null): void;
  onCreateMatter?(): void;
}) {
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
  const prompts = useMemo(() => (page ? userPrompts(page.messages) : []), [page?.messages]);
  const session = current?.session ?? listed;

  return (
    <main className="thread" aria-label="当前会话">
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
        onOpenMesh={onOpenMesh}
        onShare={onShare}
        mattersWorkspace={mattersWorkspace}
        onOpenMatter={onOpenMatter}
        onAssignMatter={onAssignMatter}
        onCreateMatter={onCreateMatter}
      />
      {(detail.error || live.error) && !offline && (
        <div role="alert" className="detail-error problem">
          {problem(detail.error ?? live.error)}{' '}
          <button type="button" className="text-button" onClick={onRefresh}>
            刷新
          </button>
        </div>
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
                />
              </SessionCards>
              {current.canReview && !stale && <Approvals session={current.session} client={api} />}
              <Composer
                id={selected}
                detail={transcript}
                sessions={catalogSessions}
                photosInThread={submissionView.photosInThread}
                canReview={current.canReview}
                stale={stale}
                offline={offline}
                operationOptions={lifecycle.operationOptions}
                client={api}
                onManageProviders={onManageProviders}
                onSwitchRuntime={onSwitchRuntime}
                onPreviewSession={onPreviewSession}
                onMentionSent={onMentionSent}
                mattersWorkspace={mattersWorkspace}
                example={
                  demo && selected === demo.primarySessionId
                    ? { text: demo.scenario.task, label: demo.scenario.action }
                    : undefined
                }
              />
            </>
          )}
        </SubmissionHandoff>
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

function initialView(demo?: DemoSource): WorkspaceView {
  const param = new URLSearchParams(location.search).get('view');
  if (param === 'console' || param === 'mesh') return param;
  if (demo) return demo.scenarioId === 'mesh' ? 'mesh' : 'console';
  return 'console';
}

function Workspace({
  api,
  onGranted,
  demo,
}: {
  api: PierClient;
  onGranted(token: string): void;
  demo?: DemoSource;
}) {
  const { isEn } = useLocale();
  const cache = useQueryClient();
  const { theme, toggle: toggleTheme } = useTheme();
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

  const [view, setView] = useState<WorkspaceView>(() => initialView(demo));
  const [creating, setCreating] = useState(() => hasPendingCreation(!!demo));
  const [creationPreset, setCreationPreset] = useState<'standard' | 'mesh'>('standard');
  const [creationSeed, setCreationSeed] = useState<
    | {
        deviceId?: string;
        agent?: Agent;
        cwd?: string;
        text?: string;
        matterContext?: { matterId: string; role: MatterSessionRole };
      }
    | undefined
  >();
  const [activeMatterId, setActiveMatterId] = useState<string>('');
  const [createMatterParentId, setCreateMatterParentId] = useState<string | null>(null);
  const mattersQuery = useQuery({
    queryKey: ['matters-workspace'],
    queryFn: async ({ signal }) => {
      try {
        return await api.mattersWorkspace({ signal });
      } catch (err) {
        if (err instanceof PierClientError && err.status === 404) return null;
        throw err;
      }
    },
    enabled: !demo,
    retry: false,
  });
  const mattersWorkspace: MatterWorkspaceSnapshot | undefined = mattersQuery.data ?? undefined;
  const catalogRevision = catalogData?.catalog?.revision;
  useEffect(() => {
    if (!demo && catalogRevision !== undefined) {
      void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    }
  }, [demo, catalogRevision, cache]);
  const assignSessionMatter = useCallback(
    (sessionId: string, matterId: string | null) => {
      const task =
        matterId === null
          ? api.unassignSessionMatter(sessionId)
          : api.assignSessionMatter(matterId, {
              sessionId,
              role: 'member',
              contextMode: 'organize',
            });
      void task.then(() => {
        void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
        void cache.invalidateQueries({ queryKey: ['matter-detail'] });
      });
    },
    [api, cache],
  );
  const openCreateMatter = useCallback((parentId?: string | null) => {
    setCreateMatterParentId(parentId ?? null);
    setActiveMatterId('__create__');
  }, []);
  const openCreateSessionInMatter = useCallback((matterId: string, role: MatterSessionRole) => {
    setActiveMatterId('');
    setCreationSeed({ matterContext: { matterId, role } });
    setCreationPreset('mesh');
    setCreating(true);
  }, []);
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
  const [drawerSessionId, setDrawerSessionId] = useState<string>('');
  const [meshFocusId, setMeshFocusId] = useState<string>('');
  const [forcedTriage, setForcedTriage] = useState<'attention' | 'running' | undefined>();
  const [demoResult, setDemoResult] = useState('');

  // Mesh edges (in-memory for demo, localStorage persisted for real workspace)
  const [meshEdges, setMeshEdges] = useState<MeshEdge[]>(() =>
    demo ? demo.initialMeshEdges : loadMeshEdges(),
  );
  const addMeshEdge = useCallback(
    (edge: MeshEdge) => {
      setMeshEdges((prev) => {
        const next = [edge, ...prev].slice(0, 80);
        if (!demo) saveMeshEdges(next);
        return next;
      });
    },
    [demo],
  );

  const selected = locationId;
  const first = demo?.primarySessionId ?? sessions[0]?.id;

  useEffect(() => {
    if (!locationId && first && window.matchMedia('(min-width: 761px)').matches) {
      history.replaceState(null, '', '#' + new URLSearchParams({ session: first }).toString());
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  }, [locationId, first]);

  useEffect(() => {
    if (catalog.error instanceof PierClientError && catalog.error.status === 401) {
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [catalog.error]);

  useEffect(() => {
    if (!drawerSessionId) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setDrawerSessionId('');
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerSessionId]);

  if (catalog.error instanceof PierClientError && catalog.error.status === 401)
    return <AccessGate message="当前标签页的授权已失效。" onGranted={onGranted} />;

  const refresh = () => {
    if (!refreshCatalog.isPending) refreshCatalog.mutate();
    if (!demo) void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    if (selected) {
      void cache.invalidateQueries({ queryKey: lifecycle.keys.session(selected) });
    }
  };

  const selectedSession = sessions.find((s) => s.id === selected);

  function openInConsole(sessionId: string) {
    setDrawerSessionId('');
    navigate(sessionId);
    setView('console');
  }

  function openInMesh(sessionId: string) {
    setDrawerSessionId('');
    setMeshFocusId(sessionId);
    setView('mesh');
  }

  function jumpToAttention() {
    const hasAttention = sessions.some((s) => isAttentionSession(s, dismissals));
    setForcedTriage(hasAttention ? 'attention' : 'running');
    setView('console');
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

  const selectView = useCallback(
    (next: WorkspaceView) => {
      setView(next);
      if (demo) {
        const url = new URL(location.href);
        url.searchParams.set('view', next);
        history.replaceState(null, '', url);
      }
    },
    [demo],
  );

  return (
    <div className="app-frame">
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
        onOpenProtocol={() => setShowProtocol(true)}
        onJumpAttention={jumpToAttention}
      />

      <div className="app-main">
        {demo && (
          <ShowcaseGuide
            view={view}
            onSelectView={selectView}
            onOpenProtocol={() => setShowProtocol(true)}
          />
        )}

        {view === 'console' && (
          <div className={'shell' + (locationId ? ' has-selection' : '')}>
            <Sidebar
              sessions={sessions}
              selected={selected}
              onPick={navigate}
              issues={catalogData?.issues ?? []}
              loading={catalog.isPending}
              failure={
                catalog.error || refreshCatalog.error
                  ? problem(catalog.error ?? refreshCatalog.error)
                  : ''
              }
              refresh={refresh}
              refreshing={refreshCatalog.isPending}
              create={() => {
                setCreationSeed(undefined);
                setCreationPreset('standard');
                setCreating(true);
              }}
              providerLabels={providerLabels}
              dismissals={dismissals}
              attentionError={attentionError}
              onDismissAttention={dismissAttention}
              onRestoreAttention={restoreAttention}
              demo={demo ? (isEn ? 'Sessions' : '样板间会话') : undefined}
              demoControls={demoControls}
              forcedTriage={forcedTriage}
              onClearForcedTriage={() => setForcedTriage(undefined)}
              mattersWorkspace={mattersWorkspace}
              onOpenMatter={mattersWorkspace ? (id) => setActiveMatterId(id) : undefined}
              onCreateMatter={mattersWorkspace ? openCreateMatter : undefined}
              onCreateInMatter={mattersWorkspace ? openCreateSessionInMatter : undefined}
            />
            <SessionThreadPane
              api={api}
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
              onOpenMesh={openInMesh}
              onShare={demo ? undefined : setShareTarget}
              onManageProviders={() => setShowProviders(true)}
              onPreviewSession={(sessionId) => setDrawerSessionId(sessionId)}
              mattersWorkspace={mattersWorkspace}
              onOpenMatter={mattersWorkspace ? (id) => setActiveMatterId(id) : undefined}
              onAssignMatter={mattersWorkspace ? assignSessionMatter : undefined}
              onCreateMatter={mattersWorkspace ? () => openCreateMatter(null) : undefined}
              onMentionSent={(fromSessionId, sentMentions) => {
                for (const item of sentMentions) {
                  addMeshEdge({
                    id: crypto.randomUUID(),
                    from: fromSessionId,
                    to: item.sessionId,
                    kind: 'query',
                    label: isEn
                      ? `Mentioned @${item.title || item.sessionId} in message`
                      : `在消息中提及 @${item.title || item.sessionId}`,
                    at: new Date().toISOString(),
                    status: 'done',
                  });
                }
              }}
              onSwitchRuntime={(seed) => {
                setCreationSeed(seed);
                setCreationPreset('standard');
                setCreating(true);
              }}
            />
          </div>
        )}

        {view === 'mesh' && (
          <MeshView
            client={api}
            sessions={sessions}
            edges={meshEdges}
            onAddEdge={addMeshEdge}
            initialFocusId={meshFocusId}
            onInspectThread={(id) => setDrawerSessionId(id)}
            onOpenInConsole={openInConsole}
            onCreateSession={() => {
              setCreationSeed(undefined);
              setCreationPreset('mesh');
              setCreating(true);
            }}
            demo={!!demo}
          />
        )}
      </div>

      {drawerSessionId && (
        <div
          className="drawer-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDrawerSessionId('');
          }}
        >
          <div
            className="slide-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={isEn ? 'Live Peer Session Inspector' : '穿透会话检查器'}
          >
            <div className="slide-drawer-bar">
              <span>{isEn ? 'Live Peer Session · Slide-Over' : '穿透下钻 · 实时原位会话'}</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 26, fontSize: 12 }}
                  onClick={() => openInConsole(drawerSessionId)}
                >
                  {isEn ? 'Open in Console' : '在主工作台打开'}
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={isEn ? 'Close drawer' : '关闭抽屉'}
                  onClick={() => setDrawerSessionId('')}
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
            </div>
            <SessionThreadPane
              api={api}
              lifecycle={lifecycle}
              toolBodyLoader={toolBodyLoader}
              selected={drawerSessionId}
              catalogSessions={sessions}
              catalogData={catalogData}
              providerLabels={providerLabels}
              dismissals={dismissals}
              onDismissAttention={dismissAttention}
              disconnected={disconnected}
              onRefresh={refresh}
              demo={demo}
              onOpenMesh={openInMesh}
              onShare={demo ? undefined : setShareTarget}
              onManageProviders={() => setShowProviders(true)}
              onPreviewSession={(sessionId) => setDrawerSessionId(sessionId)}
              mattersWorkspace={mattersWorkspace}
              onOpenMatter={
                mattersWorkspace
                  ? (id) => {
                      setDrawerSessionId('');
                      setActiveMatterId(id);
                    }
                  : undefined
              }
              onAssignMatter={mattersWorkspace ? assignSessionMatter : undefined}
              onCreateMatter={
                mattersWorkspace
                  ? () => {
                      setDrawerSessionId('');
                      openCreateMatter(null);
                    }
                  : undefined
              }
              onMentionSent={(fromSessionId, sentMentions) => {
                for (const item of sentMentions) {
                  addMeshEdge({
                    id: crypto.randomUUID(),
                    from: fromSessionId,
                    to: item.sessionId,
                    kind: 'query',
                    label: isEn
                      ? `Mentioned @${item.title || item.sessionId} in message`
                      : `在消息中提及 @${item.title || item.sessionId}`,
                    at: new Date().toISOString(),
                    status: 'done',
                  });
                }
              }}
              onSwitchRuntime={(seed) => {
                setDrawerSessionId('');
                setCreationSeed(seed);
                setCreationPreset('standard');
                setCreating(true);
              }}
            />
          </div>
        </div>
      )}

      {shareTarget && (
        <ShareDialog client={api} session={shareTarget} close={() => setShareTarget(null)} />
      )}

      {showProtocol && <ProtocolDrawer view={view} onClose={() => setShowProtocol(false)} />}

      {showDevices && <Devices client={api} close={() => setShowDevices(false)} />}

      {showProviders && <ProvidersDialog client={api} close={() => setShowProviders(false)} />}

      {activeMatterId && mattersWorkspace && (
        <MatterDrawer
          client={api}
          workspace={mattersWorkspace}
          sessions={sessions}
          matterId={activeMatterId}
          createParentId={createMatterParentId}
          onClose={() => setActiveMatterId('')}
          onSelectMatter={(nextId) => setActiveMatterId(nextId)}
          onPickSession={openInConsole}
          onCreateSessionInMatter={openCreateSessionInMatter}
        />
      )}

      {creating && (
        <NewSession
          client={api}
          sessions={sessions}
          demo={!!demo}
          initialPreset={creationPreset}
          initialDeviceId={creationSeed?.deviceId}
          initialAgent={creationSeed?.agent}
          initialText={creationSeed?.text}
          mattersWorkspace={mattersWorkspace}
          initialMatterContext={creationSeed?.matterContext}
          initialCwd={
            creationSeed?.cwd ??
            (selectedSession?.device ? undefined : selectedSession?.cwd) ??
            sessions.find((item) => !item.device && item.cwd)?.cwd ??
            ''
          }
          close={() => {
            setCreationSeed(undefined);
            setCreating(false);
          }}
          onManageProviders={() => setShowProviders(true)}
          onCreated={() => {
            setCreationSeed(undefined);
            if (view !== 'console') setView('console');
          }}
        />
      )}
    </div>
  );
}

function App() {
  const shareId = useSyncExternalStore(onNavigate, shareInUrl);
  const [access, setAccess] = useState<{ token?: string; opening?: boolean; message?: string }>(
    () => ({ token: readToken() }),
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
      <Workspace api={connection.api} onGranted={grantAccess} />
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
        <Workspace api={demo.client} onGranted={() => {}} demo={demo} />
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
} else root.render(<App />);
