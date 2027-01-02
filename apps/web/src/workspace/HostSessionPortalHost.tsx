import { Activity, Suspense, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type {
  HostSessionScrollToMessageOptions,
  HostSessionTranscriptScrollMetrics,
} from '@ai-pier/core/plugin';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import { usePlugins } from '../plugin-host.ts';
import type {
  HostSessionThreadBridge,
  SessionThreadPaneProps,
} from '../session-thread-pane-types.ts';
import { ThreadSkeleton } from '../ThreadSkeleton.tsx';
import {
  createHostSessionPortalRegistry,
  type HostSessionPortalEntry,
  type HostSessionPortalRegistry,
} from './host-session-portal-registry.ts';
import { SessionThreadPane } from './lazy-views.ts';

export {
  createHostSessionPortalRegistry,
  type HostSessionPortalEntry,
  type HostSessionPortalRegistry,
};

export function useHostSessionPortalRegistry(): HostSessionPortalRegistry {
  const registry = useMemo(() => createHostSessionPortalRegistry(), []);
  useEffect(() => () => registry.disposeAll(), [registry]);
  return registry;
}

function resolvePortalVisibility(
  container: HTMLElement,
  activeCanonicalViewKey: string | undefined,
): boolean {
  const viewRoot = container.closest<HTMLElement>('[data-workspace-view]');
  if (!viewRoot) return true;
  const ownerPlugin = viewRoot.dataset.plugin;
  const ownerViewId = viewRoot.dataset.workspaceView;
  if (!ownerPlugin || !ownerViewId) return true;
  return activeCanonicalViewKey === `${ownerPlugin}:${ownerViewId}`;
}

export type HostSessionSharedPaneProps = Omit<
  SessionThreadPaneProps,
  | 'selected'
  | 'deferRichEditor'
  | 'visible'
  | 'paneActive'
  | 'shortcutsActive'
  | 'readPaneId'
  | 'readPriority'
  | 'hostBridge'
>;

function HostSessionPortalItem({
  entry,
  portalVisible,
  paneActive,
  sharedPaneProps,
}: {
  entry: HostSessionPortalEntry;
  portalVisible: boolean;
  paneActive: boolean;
  sharedPaneProps: HostSessionSharedPaneProps;
}) {
  const handleTranscriptScroll = useCallback(
    (metrics: HostSessionTranscriptScrollMetrics) => {
      for (const listener of [...entry.scrollListeners]) {
        try {
          listener(metrics);
        } catch (err) {
          console.warn('[pier] host session onTranscriptScroll listener threw', err);
        }
      }
    },
    [entry],
  );

  const registerScrollToBottom = useCallback(
    (fn: ((behavior?: 'auto' | 'smooth') => void) | null) => {
      entry.scrollToBottomImpl = fn;
    },
    [entry],
  );

  const registerScrollToMessage = useCallback(
    (
      fn:
        | ((
            messageId: string,
            options?: HostSessionScrollToMessageOptions,
          ) => boolean | Promise<boolean>)
        | null,
    ) => {
      entry.scrollToMessageImpl = fn;
    },
    [entry],
  );

  const registerFocusComposer = useCallback(
    (fn: (() => void) | null) => {
      entry.focusComposerImpl = fn;
    },
    [entry],
  );

  const hostBridge = useMemo<HostSessionThreadBridge>(
    () => ({
      aboveComposerContainer: entry.aboveComposerContainer,
      headerExtraContainer: entry.headerExtraContainer,
      composerPlaceholder: entry.composerPlaceholder,
      titleOverride: entry.titleOverride,
      hideComposerCwd: entry.hideComposerCwd,
      onBeforeSend: entry.onBeforeSend,
      onTranscriptScroll: handleTranscriptScroll,
      registerScrollToBottom,
      registerScrollToMessage,
      registerFocusComposer,
    }),
    [
      entry.aboveComposerContainer,
      entry.headerExtraContainer,
      entry.composerPlaceholder,
      entry.titleOverride,
      entry.hideComposerCwd,
      entry.onBeforeSend,
      handleTranscriptScroll,
      registerScrollToBottom,
      registerScrollToMessage,
      registerFocusComposer,
    ],
  );

  const effectiveActive = portalVisible && paneActive;

  return createPortal(
    <Activity mode={portalVisible ? 'visible' : 'hidden'}>
      <div
        className="host-session-portal-root"
        data-testid="host-session-portal"
        data-host-session-id={entry.sessionId}
        style={{
          width: '100%',
          height: '100%',
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          flex: 1,
        }}
      >
        <AppErrorBoundary
          variant="view"
          section="host-session"
          resetKey={`${entry.id}:${entry.sessionId}`}
        >
          <Suspense fallback={<ThreadSkeleton withHeader />}>
            <SessionThreadPane
              {...sharedPaneProps}
              deferRichEditor={!portalVisible}
              selected={entry.sessionId}
              visible={portalVisible}
              paneActive={effectiveActive}
              shortcutsActive={effectiveActive}
              readPaneId={`host-session:${entry.id}`}
              readPriority={1}
              hostBridge={hostBridge}
            />
          </Suspense>
        </AppErrorBoundary>
      </div>
    </Activity>,
    entry.container,
    entry.id,
  );
}

/**
 * Renders plugin-requested native `<SessionThreadPane />` + `<Composer />` portals
 * inside the active Workspace provider tree so plugins share 100% of host session
 * capabilities (image paste, `@` mentions, model/effort controls, steer/queue, theme).
 */
export function HostSessionPortalHost({
  registry,
  activeView,
  sharedPaneProps,
  paneActive,
}: {
  registry: HostSessionPortalRegistry;
  activeView: string;
  sharedPaneProps: HostSessionSharedPaneProps;
  paneActive: boolean;
}) {
  const entries = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const plugins = usePlugins();
  if (entries.length === 0) return null;
  const activeCanonicalViewKey =
    activeView && activeView !== 'console' && activeView !== 'plugins' && activeView !== 'settings'
      ? plugins.getWorkspaceView(activeView)?.key
      : undefined;

  return (
    <>
      {entries.map((entry) => (
        <HostSessionPortalItem
          key={entry.id}
          entry={entry}
          portalVisible={resolvePortalVisibility(entry.container, activeCanonicalViewKey)}
          paneActive={paneActive}
          sharedPaneProps={sharedPaneProps}
        />
      ))}
    </>
  );
}
