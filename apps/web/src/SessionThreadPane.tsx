import { PluginSlot, usePlugins } from './plugin-host.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  historyLimits,
  maintenanceLabel,
  mergeCatalogSessionMetadata,
  resolveReadableSessionWatermark,
  type ParsedSessionMention,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { isPierAccessDenied } from '@ai-pier/sdk/lifecycle';
import { SubmissionHandoff } from './SubmissionHandoff.tsx';
import { useDirectSessionSend } from './useSessionSend.ts';
import { useTranscriptHistory } from './useTranscriptHistory.ts';
import { Approvals } from './Approvals.tsx';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { Composer } from './Composer.tsx';
import { prewarmMarkdownEditor } from './MarkdownEditor.tsx';
import { SessionCards } from './SessionCards.tsx';
import { useLocale } from './i18n.tsx';
import { useSessionMessageJump } from './useSessionMessageJump.ts';
import { useMobileViewport } from './thread-header/useHeaderDensity.ts';
import { useSessionRenameDialog } from './thread-header/useSessionRenameDialog.tsx';
import { jumpToPending } from './thread-header/jumpToPending.ts';
import { ThreadHeader, Transcript, userPrompts } from './Thread.tsx';
import { useThreadVisibility } from './thread-window/visibility-context.ts';
import { SessionThreadFallback } from './thread-window/SessionThreadFallback.tsx';
import { useThreadMessageActions } from './workspace/useThreadMessageActions.tsx';
import { usePaneReadReporter } from './workspace/reading-coordinator.ts';
import { PluginSidePaneTriggers } from './PluginSidePaneTriggers.tsx';
import { isSessionAttentionDismissed } from './orchestration.ts';
import { problem, isStaleNetworkFailure, isDeviceOffline } from './environment.ts';
import {
  useCancelStaleSessionQueries,
  useDeferredSecondaryReady,
} from './session-switch-scheduler.ts';
import {
  applyOfflineDetailProjection,
  buildHandoffSession,
  buildMetadataDriftKey,
  countOtherAttentionSessions,
} from './session-thread-pane-helpers.ts';
import type {
  DemoSource,
  SessionThreadPaneProps,
  WorkspaceLifecycle,
} from './session-thread-pane-types.ts';

export type { DemoSource, SessionThreadPaneProps, WorkspaceLifecycle };

export function SessionThreadPane({
  api,
  sendMode,
  onChangeSendMode,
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
  visible,
  shortcutsActive = true,
  onActivatePane,
  readPaneId = 'main',
  readPriority = 1,
  ariaLabel,
  initialHandoff,
  onClearHandoff,
  onOpenSidebar,
  hostBridge,
}: SessionThreadPaneProps) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const hostVisible = useThreadVisibility();
  const paneVisible = visible ?? hostVisible;

  const detail = useQuery({
    ...lifecycle.detailOptions(selected, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    }),
    staleTime: 5_000,
    enabled: !!selected && paneVisible,
  });
  // Strict session-id ownership guard prevents any stale cross-session bleed during rapid switches.
  const ownedDetailData =
    detail.data && detail.data.session.id === selected ? detail.data : undefined;
  const liveEnabled = !!selected && paneVisible && !!ownedDetailData?.liveVersion;
  const live = useQuery({ ...lifecycle.liveOptions(selected), enabled: liveEnabled });
  useCancelStaleSessionQueries(cache, lifecycle, selected);

  const forbidden = isPierAccessDenied(detail.error) || isPierAccessDenied(live.error);
  const head = forbidden ? undefined : ownedDetailData;
  const listed = !forbidden
    ? catalogSessions.find((session) => session.id === selected)
    : undefined;
  const metadataDriftKey = buildMetadataDriftKey(
    selected,
    catalogData?.catalog?.revision,
    listed,
    head,
  );
  const invalidatedMetadataDriftRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !paneVisible ||
      !metadataDriftKey ||
      invalidatedMetadataDriftRef.current === metadataDriftKey
    )
      return;
    invalidatedMetadataDriftRef.current = metadataDriftKey;
    void cache.invalidateQueries({ queryKey: lifecycle.keys.detail(selected) });
  }, [cache, lifecycle.keys, metadataDriftKey, paneVisible, selected]);
  const offline = !!(
    listed?.device?.online === false ||
    isDeviceOffline(detail.error) ||
    isDeviceOffline(live.error)
  );
  const current = useMemo(() => applyOfflineDetailProjection(head, offline), [head, offline]);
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
          history: page.history,
        },
        live.data,
      ),
    [current, page, live.data],
  );
  const { jump, jumpTo } = useSessionMessageJump({ selected, transcript, earlier, offline });
  const plugins = usePlugins();
  const pane = useRef<HTMLElement>(null);
  const [forkRequestSeq, setForkRequestSeq] = useState(0);
  const mobile = useMobileViewport();
  const attentionCount = useMemo(
    () =>
      !mobile || !onOpenSidebar
        ? 0
        : countOtherAttentionSessions(catalogSessions, selected, dismissals, (items) =>
            plugins.partition(items),
          ),
    [catalogSessions, dismissals, selected, plugins, onOpenSidebar, mobile],
  );
  const prompts = useMemo(
    () => (page ? userPrompts(page.messages, plugins.transform) : []),
    [page?.messages, plugins],
  );
  const activeHandoff = initialHandoff?.sessionId === selected ? initialHandoff : undefined;
  const handoffSession = useMemo(
    () => (!current && !listed ? buildHandoffSession(selected, activeHandoff, isEn) : undefined),
    [current, listed, activeHandoff, selected, isEn],
  );
  useEffect(() => {
    if (activeHandoff && transcript?.messages.some((m) => m.role === 'user')) {
      onClearHandoff?.();
    }
  }, [activeHandoff, transcript, onClearHandoff]);
  const session = useMemo(
    () =>
      current?.session
        ? mergeCatalogSessionMetadata(current.session, listed)
        : (listed ?? handoffSession),
    [current?.session, listed, handoffSession],
  );
  const renameDialog = useSessionRenameDialog(api, locale, theme, session);
  const canReply = Boolean(current && current.access.mode === 'reply' && !stale);
  const messageActions = useThreadMessageActions({
    sessionId: selected,
    sourceSession: session,
    messages: transcript?.messages,
    sessions: catalogSessions,
    client: api,
    canReply,
    locale,
    isEn,
  });
  const isThreadActive = Boolean(paneVisible && paneActive && current && transcript && !forbidden);
  const secondaryReady = useDeferredSecondaryReady(selected, Boolean(current && transcript));
  useEffect(() => {
    if (secondaryReady && editorMarkdown && !deferRichEditor) prewarmMarkdownEditor();
  }, [secondaryReady, editorMarkdown, deferRichEditor]);
  const readableWatermark =
    resolveReadableSessionWatermark(current?.session) ??
    resolveReadableSessionWatermark(listed) ??
    '';
  usePaneReadReporter(readPaneId, {
    sessionId: selected,
    watermark: readableWatermark,
    active: isThreadActive,
    priority: readPriority,
  });
  const directSend = useDirectSessionSend(selected, api);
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
      data-thread-session-id={selected || undefined}
      data-multiselect={messageActions.multiSelectActive ? 'true' : undefined}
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
        client={api}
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
          (sidePanePluginMenu && (
            <PluginSidePaneTriggers
              session={session}
              locale={locale}
              theme={theme}
              {...sidePanePluginMenu}
            />
          ))
        }
        onOpenSidebar={onOpenSidebar}
        headerExtraContainer={hostBridge?.headerExtraContainer}
        titleOverride={hostBridge?.titleOverride}
        connectionDegraded={disconnected}
      />
      {transportError && !offline && !suppressNetworkError && (
        <div role="alert" className="detail-error problem problem-with-diagnostic">
          <span>
            {problem(transportError, isEn ? 'en' : 'zh')}{' '}
            <button type="button" className="text-button" onClick={onRefresh}>
              {isEn ? 'Refresh' : '刷新'}
            </button>
          </span>
          <DiagnosticCopyButton
            client={api}
            sessionId={selected || undefined}
            errorMessage={problem(transportError, isEn ? 'en' : 'zh')}
            variant="inline"
            showDownload={false}
            testId="thread-error-diagnostic-copy"
          />
        </div>
      )}
      {session && secondaryReady && (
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
        <SubmissionHandoff
          detail={transcript}
          detailUpdatedAt={detail.dataUpdatedAt}
          key={'submission-' + selected}
        >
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
                  canInterrupt={!stale && Boolean(transcript.interruptibleTurnId)}
                  earlier={offline ? undefined : earlier}
                  toolBodyLoader={toolBodyLoader}
                  client={api}
                  jump={jump}
                  onJump={jumpTo}
                  visible={paneVisible}
                  onOpenMention={
                    onPreviewSession
                      ? (mention: ParsedSessionMention) => onPreviewSession(mention.sessionId)
                      : undefined
                  }
                  onOpenFile={onOpenFile ? (ref) => onOpenFile(selected, ref) : undefined}
                  messageActions={messageActions.flowProps}
                  onTranscriptScroll={hostBridge?.onTranscriptScroll}
                  registerScrollToBottom={hostBridge?.registerScrollToBottom}
                />
              </SessionCards>
              {(current.canReview || !!current.approvals?.length) && !stale && (
                <Approvals
                  session={current.session}
                  client={api}
                  disabled={disconnected}
                  cards={current.approvals}
                  canFork={current.canFork === true && !(current.session.device && offline)}
                  onFork={() => setForkRequestSeq((seq) => seq + 1)}
                />
              )}
              <Composer
                id={selected}
                sendMode={sendMode}
                onChangeSendMode={onChangeSendMode}
                editorMarkdown={editorMarkdown}
                deferRichEditor={deferRichEditor}
                detail={transcript}
                sessions={catalogSessions}
                photosInThread={submissionView.photosInThread}
                canReview={current.canReview}
                stale={stale}
                offline={offline}
                connectionDisconnected={disconnected}
                externalForkRequestSeq={forkRequestSeq}
                operationOptions={lifecycle.operationOptions}
                client={api}
                shortcutsActive={shortcutsActive}
                onManageProviders={onManageProviders}
                onSwitchRuntime={onSwitchRuntime}
                onPreviewSession={onPreviewSession}
                onOpenFile={onOpenFile ? (ref) => onOpenFile(selected, ref) : undefined}
                aboveComposerContainer={hostBridge?.aboveComposerContainer}
                composerPlaceholder={hostBridge?.composerPlaceholder}
                onBeforeSend={hostBridge?.onBeforeSend}
                registerFocusComposer={hostBridge?.registerFocusComposer}
                example={
                  demo && selected === demo.primarySessionId
                    ? { text: demo.scenario.task, label: demo.scenario.action }
                    : undefined
                }
              />
              {messageActions.bottomBar}
            </>
          )}
        </SubmissionHandoff>
      ) : (
        <SessionThreadFallback
          activeHandoff={activeHandoff}
          selected={selected}
          isPending={detail.isPending}
          offline={offline}
          listed={listed}
          locale={locale}
          isEn={isEn}
          onPreviewSession={onPreviewSession}
          aboveComposerContainer={hostBridge?.aboveComposerContainer}
        />
      )}
      {renameDialog.dialog}
      {messageActions.overlay}
    </main>
  );
}
