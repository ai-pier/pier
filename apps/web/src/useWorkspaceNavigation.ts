import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { historyLimits, type Agent, type Detail, type Session } from '@ai-pier/core';
import type { CreatedSessionHandoff } from './NewSession.tsx';
import { navigate, onNavigate, sessionInUrl } from './environment.ts';
import type { DemoSource, WorkspaceLifecycle } from './SessionThreadPane.tsx';
import {
  isMobileNavViewport,
  useMobileNavStack,
  workspaceViewOf,
} from './mobile/useMobileNavStack.ts';

const initialView = () => workspaceViewOf(location.search);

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
  const { isMobile: isMobileViewport, mobileLayer, pushOverlay, backToList } = useMobileNavStack();
  const openMobileMore = useCallback(() => navigate('', { more: true }), []);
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
      navigate('', { compose: isMobileNavViewport() });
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
      navigate(sessionId);
      selectView('console');
    },
    [closeSideTab, selectView],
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
    if (view !== 'console') selectView('console');
  }

  return {
    view,
    selectView,
    isMobileViewport,
    /** Visible mobile layer derived from the URL; undefined at desktop widths. */
    mobileLayer: isMobileViewport ? mobileLayer : undefined,
    pushOverlay,
    backToList,
    openMobileMore,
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
