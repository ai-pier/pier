import { PluginSlot, usePlugins } from './plugin-host.ts';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { SubmissionPreview, type FileLinkRef, type PierToolBodyLoader } from '@ai-pier/react';
import {
  historyLimits,
  maintenanceLabel,
  type Agent,
  type Detail,
  type ParsedSessionMention,
  type Session,
  type SessionList,
  type TurnDelivery,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { type createPierLifecycle, isPierAccessDenied } from '@ai-pier/sdk/lifecycle';
import { SubmissionHandoff } from './SubmissionHandoff.tsx';
import { useTranscriptHistory } from './useTranscriptHistory.ts';
import { pierKeys } from './pier-cache.ts';
import { Approvals } from './Approvals.tsx';
import { Composer } from './Composer.tsx';
import { preloadMarkdownEditor } from './MarkdownEditor.tsx';
import type { CreatedSessionHandoff } from './NewSession.tsx';
import { SessionCards } from './SessionCards.tsx';
import { useLocale } from './i18n.tsx';
import { useMobileViewport } from './thread-header/useHeaderDensity.ts';
import { useSessionRenameDialog } from './thread-header/useSessionRenameDialog.tsx';
import { jumpToPending } from './thread-header/jumpToPending.ts';
import { ThreadHeader, Transcript, userPrompts } from './Thread.tsx';
import { ThreadSkeleton } from './ThreadSkeleton.tsx';
import { PluginSidePaneTriggers } from './PluginSidePaneTriggers.tsx';
import type { SidePaneEntry } from './SidePaneHost.tsx';
import {
  isAttentionSession,
  isSessionAttentionDismissed,
  type ThemeMode,
} from './orchestration.ts';
import { problem, isStaleNetworkFailure, isDeviceOffline } from './environment.ts';

export type DemoSource = ReturnType<typeof import('./examples-source.ts').createExampleSource>;
export type WorkspaceLifecycle = ReturnType<typeof createPierLifecycle<Detail, SessionList>>;

export function SessionThreadPane({
  api,
  sendMode,
  editorMarkdown,
  deferRichEditor = false,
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
  onCommands,
  onNewChat,
  onManageProviders,
  onSwitchRuntime,
  onPreviewSession,
  onOpenFile,
  sidePaneTriggers,
  sidePanePluginMenu,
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
  deferRichEditor?: boolean;
  theme: ThemeMode;
  lifecycle: WorkspaceLifecycle;
  toolBodyLoader: PierToolBodyLoader;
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
  onCommands?(): void;
  onNewChat?(): void;
  onManageProviders?(): void;
  onSwitchRuntime?(seed: {
    sourceSessionId?: string;
    deviceId?: string;
    agent: Agent;
    cwd?: string;
    text?: string;
    permissionMode?: string;
  }): void;
  onPreviewSession?(sessionId: string): void;
  onOpenFile?(sessionId: string, ref: FileLinkRef): void;
  sidePaneTriggers?: ReactNode;
  sidePanePluginMenu?: {
    openEntries?: readonly SidePaneEntry[];
    activeTabId?: string;
    onOpenPluginTab(tabKey: string): void;
  };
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
  useEffect(() => {
    if (editorMarkdown && !deferRichEditor) void preloadMarkdownEditor();
  }, [editorMarkdown, deferRichEditor]);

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
  const transportError = detail.error ?? live.error;
  const suppressNetworkError = isStaleNetworkFailure(disconnected, !!current, transportError);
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
  const pane = useRef<HTMLElement>(null);
  const mobile = useMobileViewport();
  const attentionCount = useMemo(() => {
    if (!mobile || !onOpenSidebar) return 0;
    const { attention } = plugins.partition(catalogSessions);
    return catalogSessions.reduce(
      (count, item) =>
        item.id !== selected && (isAttentionSession(item, dismissals) || attention.has(item.id))
          ? count + 1
          : count,
      0,
    );
  }, [catalogSessions, dismissals, selected, plugins, onOpenSidebar, mobile]);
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
  const renameDialog = useSessionRenameDialog(api, locale, theme, session);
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
      ref={pane}
      className="thread"
      aria-label={ariaLabel || '当前会话'}
      onFocusCapture={onActivatePane}
      onPointerDownCapture={onActivatePane}
    >
      {offline && current && !disconnected && (
        <p role="status" className="connection-note">
          {maintenanceLabel(listed?.device?.maintenance, isEn) || '原设备已离线'}
          ，当前显示已读取的会话记录。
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
        attentionCount={attentionCount}
        onJumpToPending={() => jumpToPending(pane.current)}
        onManageProviders={onManageProviders}
        onJump={jumpTo}
        showDevice={catalogSessions.some((item) => item.device)}
        onShare={onShare}
        onRename={demo ? undefined : renameDialog.openRename}
        onCommands={onCommands}
        onNewChat={onNewChat}
        sidePaneTriggers={
          sidePaneTriggers ??
          (sidePanePluginMenu ? (
            <PluginSidePaneTriggers
              session={session}
              locale={locale}
              theme={theme}
              openEntries={sidePanePluginMenu.openEntries}
              activeTabId={sidePanePluginMenu.activeTabId}
              onOpenPluginTab={sidePanePluginMenu.onOpenPluginTab}
            />
          ) : undefined)
        }
        onOpenSidebar={onOpenSidebar}
        connectionDegraded={disconnected}
      />
      {transportError && !offline && !suppressNetworkError && (
        <div role="alert" className="detail-error problem">
          {problem(transportError, isEn ? 'en' : 'zh')}{' '}
          <button type="button" className="text-button" onClick={onRefresh}>
            {isEn ? 'Refresh' : '刷新'}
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
                catalog={catalogData}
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
              {(current.canReview || !!current.approvals?.length) && !stale && (
                <Approvals
                  session={current.session}
                  client={api}
                  disabled={disconnected}
                  cards={current.approvals}
                />
              )}
              <Composer
                id={selected}
                sendMode={sendMode}
                editorMarkdown={editorMarkdown}
                deferRichEditor={deferRichEditor}
                detail={transcript}
                sessions={catalogSessions}
                photosInThread={submissionView.photosInThread}
                canReview={current.canReview}
                stale={stale}
                offline={offline}
                connectionDisconnected={disconnected}
                operationOptions={lifecycle.operationOptions}
                client={api}
                shortcutsActive={shortcutsActive}
                onManageProviders={onManageProviders}
                onSwitchRuntime={onSwitchRuntime}
                onPreviewSession={onPreviewSession}
                onOpenFile={onOpenFile ? (ref) => onOpenFile(selected, ref) : undefined}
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
      ) : selected && detail.isPending ? (
        <ThreadSkeleton />
      ) : (
        <div className="standby" role="status">
          {selected
            ? offline
              ? maintenanceLabel(listed?.device?.maintenance, isEn) ||
                '原设备已离线，连接后可读取会话。'
              : '暂时无法打开这段会话。'
            : '选择一段会话，查看历史和最新进展。'}
        </div>
      )}
      {renameDialog.dialog}
    </main>
  );
}
