import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { historyLimits, type Agent, type Detail, type Session } from '@ai-pier/core';
import type { CreatedSessionHandoff } from './NewSession.tsx';
import { navigate, onNavigate, sessionInUrl } from './environment.ts';
import type { DemoSource, WorkspaceLifecycle } from './SessionThreadPane.tsx';

function initialView(): string {
  const param = new URLSearchParams(location.search).get('view');
  if (param === 'settings' || param === 'plugins') return param;
  if (param === 'console') return 'console';
  if (param && /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9._-]{0,63}$/.test(param)) {
    return param;
  }
  return 'console';
}

type CreationSeed = {
  deviceId?: string;
  agent?: Agent;
  preferredAgent?: Agent;
  preferredPermissionMode?: string;
  cwd?: string;
  text?: string;
  pluginData?: Record<string, unknown>;
  preserveForm?: boolean;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime';
};

export function useWorkspaceNavigation({
  demo,
  sessions,
  lifecycle,
  closeSidePane,
  closeSideTab,
}: {
  demo?: DemoSource;
  sessions: readonly Session[];
  lifecycle: WorkspaceLifecycle;
  closeSidePane(): void;
  closeSideTab(tabId: string): void;
}) {
  const cache = useQueryClient();
  const locationId = useSyncExternalStore(onNavigate, sessionInUrl);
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
  const [creationSeed, setCreationSeed] = useState<CreationSeed>();
  const [createdHandoff, setCreatedHandoff] = useState<CreatedSessionHandoff | undefined>();
  const first = demo?.primarySessionId ?? sessions[0]?.id;
  const isDesktop =
    typeof window !== 'undefined' && window.matchMedia('(min-width: 761px)').matches;
  const selected = locationId || (demo && isDesktop && !demoDismissedPrimary && first ? first : '');

  useEffect(() => {
    if (createdHandoff && selected !== createdHandoff.sessionId) {
      setCreatedHandoff(undefined);
    }
  }, [createdHandoff, selected]);

  const openNewSessionHome = useCallback(
    (seed?: CreationSeed & { enableMcp?: boolean }) => {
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
              ...(seed.sourceSessionId !== undefined
                ? { sourceSessionId: seed.sourceSessionId }
                : {}),
              ...(seed.lineageKind !== undefined ? { lineageKind: seed.lineageKind } : {}),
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
                sourceSessionId: seed.sourceSessionId,
                lineageKind: seed.lineageKind,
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

  function onSessionCreated(handoff: CreatedSessionHandoff) {
    setCreationPreset('standard');
    setCreationSeed(undefined);
    setCreatedHandoff(handoff);
    setMobileSidebarOpen(false);
    if (view !== 'console') selectView('console');
  }

  return {
    view,
    selectView,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    isMobileViewport,
    selected,
    selectedSession,
    creationSeed,
    creationSeedKey,
    creationPreset,
    createdHandoff,
    clearCreatedHandoff,
    openNewSessionHome,
    sessionCreationContext,
    openInConsole,
    onSessionCreated,
  };
}
