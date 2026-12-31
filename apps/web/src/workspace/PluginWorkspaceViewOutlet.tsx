import {
  createRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { PierEvent } from '@ai-pier/core';
import type {
  PierComposerEditor,
  PierHostViewTarget,
  PierWorkspaceViewContext,
  PierWorkspaceViewSelectSessionOptions,
} from '@ai-pier/core/plugin';
import { UserBubbleMarkdown } from '@ai-pier/react/shell';
import { MarkdownEditor, type EditorHandle } from '../MarkdownEditor.tsx';
import { PluginWorkspaceViewMount, usePlugins } from '../plugin-host.ts';
import type { ThemeMode } from '../orchestration.ts';
import { createScopedOverlayStack } from './overlay-layer-stack.ts';

function createComposerEditor(markdown: boolean): PierComposerEditor {
  return {
    markdown,
    mount(container) {
      const root = createRoot(container);
      const ref = createRef<EditorHandle>();
      return {
        update(options) {
          root.render(
            <MarkdownEditor
              {...options}
              ref={ref}
              markdown={markdown}
              variant="composer"
              rows={2}
              acceptsFiles={options.acceptsImages}
              submitOnEnter
            />,
          );
        },
        getCaret: () => ref.current?.getCaret(),
        focusAt(caret) {
          ref.current?.focus();
          ref.current?.setCaret(caret);
        },
        dispose: () => queueMicrotask(() => root.unmount()),
      };
    },
  };
}

/** Mounts the active plugin workspace view next to the shared side pane. */
export function PluginWorkspaceViewOutlet({
  viewKey,
  locale,
  theme,
  onSelectSession,
  onPreviewSession,
  onOpenSidePaneTab,
  onNavigateView,
  sidePaneElement,
}: {
  viewKey: string;
  locale: 'zh' | 'en';
  theme: ThemeMode;
  onSelectSession(id: string, options?: PierWorkspaceViewSelectSessionOptions): void;
  onPreviewSession?(sessionId: string): void;
  onOpenSidePaneTab(tabId: string): void;
  onNavigateView(next: string): void;
  sidePaneElement: ReactNode;
}) {
  const plugins = usePlugins();
  const markdown = useContext(UserBubbleMarkdown);
  const composerEditor = useMemo(() => createComposerEditor(markdown), [markdown]);
  const entry = plugins.getWorkspaceView(viewKey);
  useEffect(() => {
    plugins.prioritizeView(viewKey);
  }, [plugins, viewKey]);
  const overlayStack = useMemo(() => createScopedOverlayStack(), [entry?.key]);
  const eventCleanups = useMemo(() => new Set<() => void>(), [entry?.key]);

  const actionsRef = useRef({
    onSelectSession,
    onPreviewSession,
    onOpenSidePaneTab,
    onNavigateView,
  });
  actionsRef.current = { onSelectSession, onPreviewSession, onOpenSidePaneTab, onNavigateView };

  useEffect(() => {
    return () => {
      overlayStack.disposeAll();
      for (const off of [...eventCleanups]) {
        off();
      }
      eventCleanups.clear();
    };
  }, [overlayStack, eventCleanups]);

  const createSdkClient = useCallback(() => {
    const sdkClient = plugins.createSdkClient();
    if (!sdkClient) {
      throw new Error('Host SDK client is unavailable in the current session state');
    }
    return sdkClient;
  }, [plugins]);

  const onEvent = useCallback(
    (listener: (event: PierEvent) => void) => {
      const off = plugins.onEvent(listener);
      const wrapped = () => {
        eventCleanups.delete(wrapped);
        off();
      };
      eventCleanups.add(wrapped);
      return wrapped;
    },
    [plugins, eventCleanups],
  );

  const onPluginEvent = useCallback(
    (pluginIdOrType: string, listener: (event: PierEvent) => void) => {
      const off = plugins.onPluginEvent(pluginIdOrType, listener);
      const wrapped = () => {
        eventCleanups.delete(wrapped);
        off();
      };
      eventCleanups.add(wrapped);
      return wrapped;
    },
    [plugins, eventCleanups],
  );

  const selectSession = useCallback(
    (id: string, options?: PierWorkspaceViewSelectSessionOptions) =>
      actionsRef.current.onSelectSession(id, options),
    [],
  );
  const previewSession = useCallback((sessionId: string) => {
    actionsRef.current.onPreviewSession?.(sessionId);
  }, []);
  const openSidePaneTab = useCallback(
    (tabId: string) => actionsRef.current.onOpenSidePaneTab(tabId),
    [],
  );
  const navigateView = useCallback((next: string) => actionsRef.current.onNavigateView(next), []);
  const openPlugins = useCallback(() => actionsRef.current.onNavigateView('plugins'), []);
  const openView = useCallback(
    (target: PierHostViewTarget) =>
      actionsRef.current.onNavigateView(target === 'sessions' ? 'console' : target),
    [],
  );

  const sidePaneClient = plugins.getSidePaneClient();
  const context = useMemo<PierWorkspaceViewContext>(
    () => ({
      client: sidePaneClient,
      composerEditor,
      locale,
      isEn: locale === 'en',
      theme,
      isActive: true,
      selectSession,
      ...(onPreviewSession && { previewSession }),
      openSidePaneTab,
      navigateView,
      openPlugins,
      openView,
      createSdkClient,
      pushOverlayLayer: overlayStack.push,
      onEvent,
      onPluginEvent,
    }),
    [
      sidePaneClient,
      composerEditor,
      locale,
      theme,
      selectSession,
      onPreviewSession,
      previewSession,
      openSidePaneTab,
      navigateView,
      openPlugins,
      openView,
      createSdkClient,
      overlayStack.push,
      onEvent,
      onPluginEvent,
    ],
  );

  if (!entry) {
    if (!plugins.isViewLoading(viewKey)) return null;
    return (
      <div className="shell-workspace">
        <div
          data-testid="plugin-view-loading"
          role="status"
          aria-live="polite"
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: '240px',
            padding: '24px 16px',
            color: 'var(--text-muted, #8a94a6)',
            background: 'var(--bg-canvas, transparent)',
            fontSize: '14px',
          }}
        >
          {locale === 'en' ? 'Loading view…' : '正在加载视图…'}
        </div>
        {sidePaneElement}
      </div>
    );
  }

  return (
    <div className="shell-workspace">
      <PluginWorkspaceViewMount key={entry.key} entry={entry} context={context} />
      {sidePaneElement}
    </div>
  );
}
