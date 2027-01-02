import { PluginSlot, usePlugins } from './plugin-host.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  maintenanceLabel,
  mergeCatalogSessionMetadata,
  resolveReadableSessionWatermark,
  type ParsedSessionMention,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { SubmissionHandoff } from './SubmissionHandoff.tsx';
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
import { useSessionGroupThreadControls } from './session-groups/useSessionGroupThreadControls.tsx';
import { jumpToPending } from './thread-header/jumpToPending.ts';
import { ThreadHeader, Transcript } from './Thread.tsx';
import { ConversationNavigatorDrawer } from './navigator/ConversationNavigatorDrawer.tsx';
import { useConversationNavigator } from './navigator/useConversationNavigator.ts';
import { useThreadVisibility } from './thread-window/visibility-context.ts';
import { SessionThreadFallback } from './thread-window/SessionThreadFallback.tsx';
import { useThreadMessageActions } from './workspace/useThreadMessageActions.tsx';
import { usePaneReadReporter } from './workspace/reading-coordinator.ts';
import { PluginSidePaneTriggers } from './PluginSidePaneTriggers.tsx';
import { isSessionAttentionDismissed } from './orchestration.ts';
import { problem } from './environment.ts';
import { useDeferredSecondaryReady } from './session-switch-scheduler.ts';
import {
  countOtherAttentionSessions,
  useThreadDirectSend,
  useThreadHandoff,
  useThreadSessionData,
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
  sessionGroupsBySession,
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
  onSelectSession,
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

  const {
    detail,
    live,
    forbidden,
    head,
    listed,
    offline,
    current,
    stale,
    transportError,
    suppressNetworkError,
  } = useThreadSessionData({
    selected,
    paneVisible,
    disconnected,
    catalogSessions,
    catalogRevision: catalogData?.catalog?.revision,
    lifecycle,
    cache,
  });
  const { page, earlier, detached, jumping, jumpAroundTurn, resetToLatest } = useTranscriptHistory(
    head,
    lifecycle.historyOptions,
  );
  const transcript = useMemo(
    () =>
      current &&
      page &&
      applyLiveConversation(
        { ...current, messages: page.messages, turns: page.turns, history: page.history },
        detached ? undefined : live.data,
      ),
    [current, page, detached, live.data],
  );
  const { jump, jumpTo } = useSessionMessageJump({
    selected,
    transcript,
    earlier,
    jumping,
    jumpAroundTurn: offline ? undefined : jumpAroundTurn,
    offline,
    registerScrollToMessage: hostBridge?.registerScrollToMessage,
  });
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
  const isThreadActive = Boolean(paneVisible && paneActive && current && transcript && !forbidden);
  const secondaryReady = useDeferredSecondaryReady(selected, Boolean(current && transcript));
  const navigator = useConversationNavigator({
    sessionId: selected,
    lifecycle,
    messages: page?.messages,
    hasEarlierHistory: Boolean(head?.history?.before),
    secondaryReady,
    paneVisible,
    paneActive,
    shortcutsActive,
    mobile,
    offline,
    demo: Boolean(demo),
    transform: plugins.transform,
    jumpTo,
  });
  const { activeHandoff, handoffSession } = useThreadHandoff({
    selected,
    initialHandoff,
    current,
    listed,
    transcript,
    isEn,
    onClearHandoff,
  });
  const session = useMemo(
    () =>
      current?.session
        ? mergeCatalogSessionMetadata(current.session, listed)
        : (listed ?? handoffSession),
    [current?.session, listed, handoffSession],
  );
  const renameDialog = useSessionRenameDialog(api, locale, theme, session);
  const groupControls = useSessionGroupThreadControls({
    client: api,
    session,
    catalogSessions,
    sessionGroupsBySession,
    disabled: Boolean(demo),
    onSelectSession,
  });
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
  useEffect(() => {
    if (secondaryReady && editorMarkdown && !deferRichEditor) prewarmMarkdownEditor();
  }, [secondaryReady, editorMarkdown, deferRichEditor]);
  usePaneReadReporter(readPaneId, {
    sessionId: selected,
    watermark:
      resolveReadableSessionWatermark(current?.session) ??
      resolveReadableSessionWatermark(listed) ??
      '',
    active: isThreadActive,
    priority: readPriority,
  });
  const sendThreadMessage = useThreadDirectSend(selected, api, canReply, isEn);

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
        key={selected}
        client={api}
        session={session}
        detail={current}
        providerLabels={providerLabels}
        {...navigator.headerProps}
        attentionDismissed={session ? isSessionAttentionDismissed(session, dismissals) : false}
        onDismissAttention={onDismissAttention ? (s) => onDismissAttention([s]) : undefined}
        attentionCount={attentionCount}
        onJumpToPending={() => jumpToPending(pane.current)}
        onManageProviders={onManageProviders}
        showDevice={catalogSessions.some((item) => item.device)}
        onShare={onShare}
        onRename={demo ? undefined : renameDialog.openRename}
        onAddGroupMember={groupControls.openAdd}
        sessionGroupControl={groupControls.switcher}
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
      <div className="thread-body-split">
        <div className="thread-body-main">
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
                      detail={transcript}
                      submissionView={submissionView}
                      initialSubmission={activeHandoff}
                      canInterrupt={!stale && Boolean(transcript.interruptibleTurnId)}
                      earlier={offline ? undefined : earlier}
                      detached={detached}
                      onResetToLatest={resetToLatest}
                      {...navigator.railProps}
                      toolBodyLoader={toolBodyLoader}
                      client={api}
                      jump={jump}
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
                    sessionGroup={groupControls.group}
                    onSelectSession={onSelectSession}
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
                    hideComposerCwd={hostBridge?.hideComposerCwd}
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
        </div>
        {session && (
          <ConversationNavigatorDrawer
            {...navigator.drawerProps}
            catalogSessions={catalogSessions}
            onSelectSession={onSelectSession}
          />
        )}
      </div>
      {renameDialog.dialog}
      {groupControls.dialog}
      {messageActions.overlay}
    </main>
  );
}
