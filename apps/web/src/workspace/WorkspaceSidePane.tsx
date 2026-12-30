import { Suspense, useEffect, useRef, useState, type ComponentProps } from 'react';
import { AppErrorBoundary, type ErrorBoundaryKind } from '../AppErrorBoundary.tsx';
import { ThreadSkeleton } from '../ThreadSkeleton.tsx';
import { SessionThreadPane, SidePaneHost } from './lazy-views.ts';

type SidePaneHostProps = ComponentProps<typeof SidePaneHost>;
type SessionThreadPaneProps = ComponentProps<typeof SessionThreadPane>;

export function WorkspaceSidePane({
  open,
  entries,
  activeTabId,
  api,
  sessions,
  currentSession,
  locale,
  isEn,
  theme,
  sendMode,
  onChangeSendMode,
  editorMarkdown,
  lifecycle,
  toolBodyLoader,
  catalogData,
  providerLabels,
  dismissals,
  onDismissAttention,
  disconnected,
  onRefresh,
  demo,
  onShare,
  onCommands,
  onManageProviders,
  onPreviewSession,
  onOpenFile,
  onOpenInConsole,
  workspaceVisible,
  activePane,
  onSelectTab,
  onCloseTab,
  onBack,
  onClose,
  pushOverlayLayer,
  onUpdateArtifact,
  onActivateSidePane,
  onSwitchRuntime,
}: Pick<
  SidePaneHostProps,
  | 'open'
  | 'entries'
  | 'activeTabId'
  | 'api'
  | 'sessions'
  | 'currentSession'
  | 'locale'
  | 'theme'
  | 'onSelectTab'
  | 'onCloseTab'
  | 'onBack'
  | 'onClose'
  | 'pushOverlayLayer'
  | 'onUpdateArtifact'
  | 'onOpenFile'
  | 'onOpenInConsole'
> &
  Pick<
    SessionThreadPaneProps,
    | 'sendMode'
    | 'onChangeSendMode'
    | 'editorMarkdown'
    | 'lifecycle'
    | 'toolBodyLoader'
    | 'catalogData'
    | 'providerLabels'
    | 'dismissals'
    | 'onDismissAttention'
    | 'disconnected'
    | 'onRefresh'
    | 'demo'
    | 'onShare'
    | 'onCommands'
    | 'onManageProviders'
    | 'onPreviewSession'
    | 'onSwitchRuntime'
  > & {
    isEn: boolean;
    workspaceVisible: boolean;
    activePane: 'main' | 'side-pane';
    onActivateSidePane(): void;
  }) {
  const [moduleFailedSessionId, setModuleFailedSessionId] = useState<string | null>(null);
  const currentSessionId = currentSession?.id ?? '';
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // When SidePaneHost fails with a cached ESM/chunk error, switching to another
  // healthy session must dismiss the broken side pane instead of resetting and
  // re-throwing React.lazy's cached rejected promise.
  useEffect(() => {
    if (!open) {
      setModuleFailedSessionId(null);
      return;
    }
    if (moduleFailedSessionId !== null && currentSessionId !== moduleFailedSessionId) {
      setModuleFailedSessionId(null);
      onCloseRef.current();
    }
  }, [open, currentSessionId, moduleFailedSessionId]);

  if (!open || entries.length === 0) return null;
  const sidePaneResetKey = `${activeTabId ?? ''}:${entries.length}`;
  const handleSidePaneError = (_error: Error, kind: ErrorBoundaryKind) => {
    if (kind === 'chunk-load' || kind === 'stale-build') {
      setModuleFailedSessionId(currentSessionId);
    }
  };
  return (
    <AppErrorBoundary
      variant="side-pane"
      section="side-pane"
      resetKey={sidePaneResetKey}
      onError={handleSidePaneError}
      onDismiss={() => {
        setModuleFailedSessionId(null);
        onClose();
      }}
    >
      <Suspense fallback={null}>
        <SidePaneHost
          open={open}
          entries={entries}
          activeTabId={activeTabId}
          api={api}
          sessions={sessions}
          currentSession={currentSession}
          locale={locale}
          theme={theme}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
          onBack={onBack}
          onClose={onClose}
          pushOverlayLayer={pushOverlayLayer}
          onUpdateArtifact={onUpdateArtifact}
          onOpenFile={onOpenFile}
          onOpenInConsole={onOpenInConsole}
          onActivatePane={onActivateSidePane}
          renderSessionPane={(sessionId, isActive) => (
            <AppErrorBoundary
              variant="inline"
              section="side-pane-session"
              resetKey={`${activeTabId ?? ''}:${sessionId}`}
            >
              <Suspense fallback={<ThreadSkeleton withHeader />}>
                <SessionThreadPane
                  api={api}
                  sendMode={sendMode}
                  onChangeSendMode={onChangeSendMode}
                  editorMarkdown={editorMarkdown}
                  theme={theme}
                  lifecycle={lifecycle}
                  toolBodyLoader={toolBodyLoader}
                  selected={sessionId}
                  catalogSessions={sessions}
                  catalogData={catalogData}
                  providerLabels={providerLabels}
                  dismissals={dismissals}
                  onDismissAttention={onDismissAttention}
                  disconnected={disconnected}
                  onRefresh={onRefresh}
                  demo={demo}
                  onShare={onShare}
                  onCommands={onCommands}
                  onManageProviders={onManageProviders}
                  onPreviewSession={onPreviewSession}
                  onOpenFile={onOpenFile}
                  paneActive={workspaceVisible && isActive && activePane === 'side-pane'}
                  shortcutsActive={workspaceVisible && activePane === 'side-pane' && isActive}
                  onActivatePane={onActivateSidePane}
                  readPaneId={`side-pane:${sessionId}`}
                  readPriority={2}
                  ariaLabel={isEn ? 'Side Peer Session' : '旁路对照会话'}
                  onSwitchRuntime={onSwitchRuntime}
                />
              </Suspense>
            </AppErrorBoundary>
          )}
        />
      </Suspense>
    </AppErrorBoundary>
  );
}
