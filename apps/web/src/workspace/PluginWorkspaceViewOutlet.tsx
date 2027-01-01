import {
  Activity,
  createRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { PierEvent } from '@ai-pier/core';
import type {
  PierComposerEditor,
  PierHostViewTarget,
  PierWorkspaceViewCleanup,
  PierWorkspaceViewContext,
  PierWorkspaceViewSelectSessionOptions,
} from '@ai-pier/core/plugin';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk';
import { UserBubbleMarkdown } from '@ai-pier/react/shell';
import { MarkdownEditor, type EditorHandle } from '../MarkdownEditor.tsx';
import { usePlugins } from '../plugin-host.ts';
import type { ThemeMode } from '../orchestration.ts';
import { createScopedOverlayStack } from './overlay-layer-stack.ts';
import {
  EMPTY_PLUGIN_VIEW_LRU,
  PLUGIN_VIEW_LRU_CAPACITY,
  touchPluginViewLru,
} from './plugin-view-lru.ts';
import {
  HostSessionPortalHost,
  type HostSessionPortalRegistry,
  type HostSessionSharedPaneProps,
} from './HostSessionPortalHost.tsx';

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

function disposeWorkspaceViewHandle(handle: PierWorkspaceViewCleanup): void {
  if (typeof handle === 'function') handle();
  else handle?.dispose?.();
}

function CachedPluginWorkspaceView({
  entry,
  active,
  baseContext,
  onEventBase,
  onPluginEventBase,
}: {
  entry: RegisteredWorkspaceView;
  active: boolean;
  baseContext: Omit<
    PierWorkspaceViewContext,
    'isActive' | 'pushOverlayLayer' | 'onEvent' | 'onPluginEvent'
  >;
  onEventBase(listener: (event: PierEvent) => void): () => void;
  onPluginEventBase(pluginIdOrType: string, listener: (event: PierEvent) => void): () => void;
}) {
  const overlayStack = useMemo(() => createScopedOverlayStack(), [entry.key]);
  const eventCleanups = useMemo(() => new Set<() => void>(), [entry.key]);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedMountFnRef = useRef<RegisteredWorkspaceView['view']['mount'] | null>(null);
  const handleRef = useRef<PierWorkspaceViewCleanup>(undefined);
  const scrollOffsetsRef = useRef<Map<HTMLElement, { top: number; left: number }>>(new Map());
  const wasActiveRef = useRef(active);
  const activeRef = useRef(active);
  activeRef.current = active;

  const pushOverlayLayer = useCallback(
    (onDismiss: () => void) => {
      if (!activeRef.current) return () => {};
      return overlayStack.push(onDismiss);
    },
    [overlayStack],
  );

  const onEvent = useCallback(
    (listener: (event: PierEvent) => void) => {
      const off = onEventBase(listener);
      const wrapped = () => {
        eventCleanups.delete(wrapped);
        off();
      };
      eventCleanups.add(wrapped);
      return wrapped;
    },
    [onEventBase, eventCleanups],
  );

  const onPluginEvent = useCallback(
    (pluginIdOrType: string, listener: (event: PierEvent) => void) => {
      const off = onPluginEventBase(pluginIdOrType, listener);
      const wrapped = () => {
        eventCleanups.delete(wrapped);
        off();
      };
      eventCleanups.add(wrapped);
      return wrapped;
    },
    [onPluginEventBase, eventCleanups],
  );

  const context = useMemo<PierWorkspaceViewContext>(
    () => ({
      ...baseContext,
      isActive: active,
      pushOverlayLayer,
      onEvent,
      onPluginEvent,
    }),
    [baseContext, active, pushOverlayLayer, onEvent, onPluginEvent],
  );

  const latestContextRef = useRef(context);
  latestContextRef.current = context;

  // Capture the real DOM node once; `<Activity mode="hidden">` detaches ref callbacks
  // without removing the underlying DOM node, so ignoring `null` preserves the mount.
  const attachContainer = useCallback((node: HTMLDivElement | null) => {
    if (node) containerRef.current = node;
  }, []);

  // Mount once per cached slot and dispose ONLY on LRU eviction, unload, or mount identity change.
  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const mountFn = entry.view.mount;
    mountedMountFnRef.current = mountFn;
    handleRef.current = mountFn(node, latestContextRef.current);
    return () => {
      const current = handleRef.current;
      handleRef.current = undefined;
      mountedMountFnRef.current = null;
      disposeWorkspaceViewHandle(current);
    };
  }, [entry.view.mount]);

  // Propagate context changes (including `isActive: true <-> false`) without remounting.
  useLayoutEffect(() => {
    const current = handleRef.current;
    if (mountedMountFnRef.current !== entry.view.mount) return;
    if (typeof current !== 'function') current?.update?.(context);
  }, [entry.view.mount, context]);

  // Record scroll positions while visible and synchronously restore them on `<Activity>` unhide.
  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node || !active) return;
    let listening = true;
    const onScrollCapture = (event: Event) => {
      if (!listening) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.matches('.transcript')) return;
      if (target.scrollTop === 0 && target.scrollLeft === 0) {
        scrollOffsetsRef.current.delete(target);
      } else {
        scrollOffsetsRef.current.set(target, { top: target.scrollTop, left: target.scrollLeft });
      }
    };
    node.addEventListener('scroll', onScrollCapture, { capture: true, passive: true });
    return () => {
      listening = false;
      node.removeEventListener('scroll', onScrollCapture, true);
    };
  }, [active]);

  useLayoutEffect(() => {
    const prev = wasActiveRef.current;
    wasActiveRef.current = active;
    if (prev && !active) {
      overlayStack.disposeAll();
      return;
    }
    if (!prev && active) {
      for (const [el, pos] of scrollOffsetsRef.current) {
        if (!el.isConnected) {
          scrollOffsetsRef.current.delete(el);
          continue;
        }
        el.scrollTop = pos.top;
        el.scrollLeft = pos.left;
      }
    }
  }, [active, overlayStack]);

  useEffect(() => {
    return () => {
      overlayStack.disposeAll();
      for (const off of [...eventCleanups]) {
        off();
      }
      eventCleanups.clear();
      scrollOffsetsRef.current.clear();
    };
  }, [overlayStack, eventCleanups]);

  return (
    <Activity mode={active ? 'visible' : 'hidden'}>
      <div
        ref={attachContainer}
        className="pier-plugin-workspace-view"
        data-plugin={entry.pluginId}
        data-workspace-view={entry.view.id}
        data-view-active={active ? 'true' : 'false'}
      />
    </Activity>
  );
}

/**
 * Mounts recently visited plugin workspace views inside a bounded LRU `<Activity>`
 * keep-alive pool (capacity 3) alongside the shared side pane.
 */
export function PluginWorkspaceViewOutlet({
  viewKey,
  activeView = viewKey ?? 'console',
  locale,
  theme,
  onSelectSession,
  onPreviewSession,
  onOpenSidePaneTab,
  onNavigateView,
  onOpenPluginSettings,
  sidePaneElement,
  hostSessionRegistry,
  sharedThreadProps,
  paneActive = true,
}: {
  viewKey?: string;
  activeView?: string;
  locale: 'zh' | 'en';
  theme: ThemeMode;
  onSelectSession(id: string, options?: PierWorkspaceViewSelectSessionOptions): void;
  onPreviewSession?(sessionId: string): void;
  onOpenSidePaneTab(tabId: string): void;
  onNavigateView(next: string): void;
  onOpenPluginSettings?(pluginId: string): void;
  sidePaneElement: ReactNode;
  hostSessionRegistry?: HostSessionPortalRegistry;
  sharedThreadProps?: HostSessionSharedPaneProps;
  paneActive?: boolean;
}) {
  const plugins = usePlugins();
  const markdown = useContext(UserBubbleMarkdown);
  const composerEditor = useMemo(() => createComposerEditor(markdown), [markdown]);
  const isPluginView = Boolean(viewKey);
  const activeEntry = viewKey ? plugins.getWorkspaceView(viewKey) : undefined;
  const availableKeyList = plugins.workspaceViews.map((item) => item.key);
  const availableKeySignature = availableKeyList.join('\0');
  const availableKeys = useMemo(() => new Set(availableKeyList), [availableKeySignature]);

  const [lru, setLru] = useState(() =>
    touchPluginViewLru(
      EMPTY_PLUGIN_VIEW_LRU,
      activeEntry?.key,
      availableKeys,
      PLUGIN_VIEW_LRU_CAPACITY,
    ),
  );
  const nextLru = useMemo(
    () => touchPluginViewLru(lru, activeEntry?.key, availableKeys, PLUGIN_VIEW_LRU_CAPACITY),
    [lru, activeEntry?.key, availableKeys],
  );
  useEffect(() => {
    if (nextLru !== lru) setLru(nextLru);
  }, [nextLru, lru]);

  useLayoutEffect(() => {
    if (viewKey) plugins.prioritizeView(viewKey);
  }, [plugins, viewKey]);

  const actionsRef = useRef({
    onSelectSession,
    onPreviewSession,
    onOpenSidePaneTab,
    onNavigateView,
    onOpenPluginSettings,
  });
  actionsRef.current = {
    onSelectSession,
    onPreviewSession,
    onOpenSidePaneTab,
    onNavigateView,
    onOpenPluginSettings,
  };

  const createSdkClient = useCallback(() => {
    const sdkClient = plugins.createSdkClient();
    if (!sdkClient) {
      throw new Error('Host SDK client is unavailable in the current session state');
    }
    return sdkClient;
  }, [plugins]);

  const onEvent = useCallback(
    (listener: (event: PierEvent) => void) => plugins.onEvent(listener),
    [plugins],
  );

  const onPluginEvent = useCallback(
    (pluginIdOrType: string, listener: (event: PierEvent) => void) =>
      plugins.onPluginEvent(pluginIdOrType, listener),
    [plugins],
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
  const openPluginSettings = useCallback((pluginId: string) => {
    if (actionsRef.current.onOpenPluginSettings) {
      actionsRef.current.onOpenPluginSettings(pluginId);
    } else {
      actionsRef.current.onNavigateView('plugins');
    }
  }, []);

  const sidePaneClient = plugins.getSidePaneClient();
  const baseContext = useMemo(
    () => ({
      client: sidePaneClient,
      composerEditor,
      locale,
      isEn: locale === 'en',
      theme,
      selectSession,
      ...(onPreviewSession && { previewSession }),
      openSidePaneTab,
      navigateView,
      openPlugins,
      openView,
      openPluginSettings,
      createSdkClient,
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
      openPluginSettings,
      createSdkClient,
    ],
  );

  const cachedEntries = useMemo(
    () =>
      nextLru.slots
        .map((key) => plugins.getWorkspaceView(key))
        .filter((item): item is RegisteredWorkspaceView => Boolean(item)),
    [nextLru.slots, plugins, availableKeySignature],
  );

  const showLoading = Boolean(
    isPluginView && !activeEntry && viewKey && plugins.isViewLoading(viewKey),
  );
  const portalHost =
    hostSessionRegistry && sharedThreadProps ? (
      <HostSessionPortalHost
        registry={hostSessionRegistry}
        activeView={activeView}
        sharedPaneProps={sharedThreadProps}
        paneActive={paneActive}
      />
    ) : null;
  if (!isPluginView && cachedEntries.length === 0) return portalHost;
  if (isPluginView && !activeEntry && !showLoading && cachedEntries.length === 0) return portalHost;

  return (
    <>
      <div
        className="shell-workspace"
        data-plugin-views-active={isPluginView ? 'true' : 'false'}
        style={isPluginView ? undefined : { display: 'none' }}
      >
        {cachedEntries.map((entry) => (
          <CachedPluginWorkspaceView
            key={entry.key}
            entry={entry}
            active={Boolean(isPluginView && activeEntry?.key === entry.key)}
            baseContext={baseContext}
            onEventBase={onEvent}
            onPluginEventBase={onPluginEvent}
          />
        ))}
        {showLoading && (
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
        )}
        {isPluginView ? sidePaneElement : null}
      </div>
      {portalHost}
    </>
  );
}
