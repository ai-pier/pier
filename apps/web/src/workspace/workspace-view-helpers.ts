import { useEffect, useRef, useState } from 'react';
import type { ManagerTab } from '../PluginManager.tsx';
import { forgetPasswordSession, readToken } from '../environment.ts';
import {
  consumeInstallUrlIntent,
  dismissTrustedCert,
  type PwaInstallTarget,
  usePwaInstall,
} from '../pwa-install.ts';

export interface WorkspaceViewNavigationTarget {
  readonly view: string;
  readonly managerTab?: ManagerTab;
}

/**
 * Pure navigation resolver shared by `Workspace.tsx`.
 * Navigating to `'plugins'` without an explicit tab resets `managerTab` to `'plugins'`
 * so jumping from `'runtimes'` or any plugin view always lands on the extensions tab.
 */
export function resolveWorkspaceViewNavigation(
  next: string,
  tab: ManagerTab = 'plugins',
): WorkspaceViewNavigationTarget {
  if (next === 'plugins') {
    return { view: next, managerTab: tab };
  }
  return { view: next };
}

export function useWorkspaceManagerNavigation(selectView: (next: string) => void) {
  const [managerTab, setManagerTab] = useState<ManagerTab>('plugins');
  const [focusedPluginId, setFocusedPluginId] = useState<string | undefined>(undefined);
  const navigateView = (next: string, tab: ManagerTab = 'plugins') => {
    const resolved = resolveWorkspaceViewNavigation(next, tab);
    if (resolved.managerTab) setManagerTab(resolved.managerTab);
    if (next === 'plugins') setFocusedPluginId(undefined);
    selectView(resolved.view);
  };
  const openPluginSettings = (pluginId: string) => {
    const normalized = pluginId.trim();
    setManagerTab('plugins');
    setFocusedPluginId(normalized || undefined);
    selectView('plugins');
  };
  const clearFocusedPluginId = () => setFocusedPluginId(undefined);
  const backToConsole = () =>
    history.state?.fromWorkspace || history.state?.pierBelow === 'list'
      ? history.back()
      : selectView('console');
  const openHostView = (target: 'sessions' | 'quick-config' | 'plugins' | 'settings') =>
    navigateView(target === 'sessions' ? 'console' : target);
  return {
    managerTab,
    focusedPluginId,
    navigateView,
    openPluginSettings,
    clearFocusedPluginId,
    backToConsole,
    openHostView,
  };
}

export function useWorkspaceDocumentTitle({
  demo,
  isEn,
  view,
  selectedTitle,
}: {
  demo: boolean;
  isEn: boolean;
  view: string;
  selectedTitle?: string;
}) {
  useEffect(() => {
    if (demo) return;
    if (view === 'quick-config') {
      document.title = isEn ? 'Quick Config · AI Pier' : '常用配置 · AI Pier';
      return;
    }
    if (view === 'settings') {
      document.title = isEn ? 'Settings · AI Pier' : '设置 · AI Pier';
      return;
    }
    if (view === 'plugins') {
      document.title = isEn ? 'Plugins · AI Pier' : '插件管理 · AI Pier';
      return;
    }
    const sessionTitle = selectedTitle?.trim();
    if (view === 'console' && sessionTitle) {
      const clamped = sessionTitle.length > 60 ? `${sessionTitle.slice(0, 59)}…` : sessionTitle;
      document.title = `${clamped} · AI Pier`;
      return;
    }
    document.title = isEn ? 'AI Pier' : 'Pier · Agent 指挥作战工作台';
  }, [demo, isEn, selectedTitle, view]);
}

export function useWorkspacePwaInstallDialog({
  demo,
  canPrompt,
}: {
  demo: boolean;
  canPrompt: boolean;
}) {
  const [installDialog, setInstallDialog] = useState<PwaInstallTarget | null>(null);
  const pwa = usePwaInstall({ disabled: demo });
  const autoPromptedInstallRef = useRef(false);
  useEffect(() => {
    if (!canPrompt || installDialog || autoPromptedInstallRef.current) return;
    const fromUrl = consumeInstallUrlIntent();
    if (pwa.status === 'installed' || pwa.status === 'unavailable') return;
    if (fromUrl || (pwa.justTrustedCert && pwa.status !== 'cert-untrusted')) {
      autoPromptedInstallRef.current = true;
      setInstallDialog('local');
    }
  }, [canPrompt, installDialog, pwa.status, pwa.justTrustedCert]);
  const openInstallDialog = (target: PwaInstallTarget = 'local') => setInstallDialog(target);
  const closeInstallDialog = () => {
    if (pwa.justTrustedCert) dismissTrustedCert();
    setInstallDialog(null);
  };
  return { installDialog, openInstallDialog, closeInstallDialog };
}

export function newSessionKey(
  homeResetKey: number,
  creationSeedKey: number,
  seededText: string | undefined,
): string {
  return seededText !== undefined
    ? `${homeResetKey}:seeded:${creationSeedKey}`
    : `${homeResetKey}:home`;
}

export function useWorkspaceComposeVisible(isMobileViewport: boolean, mobileLayer?: string) {
  const [composeMounted, setComposeMounted] = useState(
    () => !isMobileViewport || mobileLayer === 'compose',
  );
  const showCompose = composeMounted || !isMobileViewport || mobileLayer === 'compose';
  useEffect(() => {
    if (showCompose && !composeMounted) setComposeMounted(true);
  }, [showCompose, composeMounted]);
  return showCompose;
}

export function useWorkspaceAuthCleanup(unauthorized: boolean) {
  useEffect(() => {
    if (!unauthorized) return;
    const token = readToken();
    if (token) forgetPasswordSession(token);
  }, [unauthorized]);
}

export interface OpenNewSessionInput {
  pluginData?: Record<string, unknown>;
  titleHint?: string;
  initialText?: string;
  enableMcp?: boolean;
  sourceSessionId?: string;
  deviceId?: string;
  loadFromHomeDraft?: boolean;
  standalone?: boolean;
}

export function buildOpenNewSessionSeed(
  opts: OpenNewSessionInput | undefined,
  sourceContext: Record<string, unknown> | undefined,
  selectedSessionId: string,
) {
  const forceDevice = opts?.deviceId !== undefined;
  const preserveForm =
    !forceDevice &&
    !opts?.loadFromHomeDraft &&
    !opts?.standalone &&
    !opts?.sourceSessionId &&
    !selectedSessionId;
  return {
    ...(sourceContext ?? {}),
    ...(forceDevice ? { deviceId: opts?.deviceId } : {}),
    pluginData: opts?.pluginData,
    text: opts?.loadFromHomeDraft ? undefined : (opts?.initialText ?? opts?.titleHint),
    enableMcp: opts?.enableMcp,
    standalone: opts?.standalone,
    ...(opts?.sourceSessionId && { sourceSessionId: opts.sourceSessionId }),
    preserveForm,
  };
}
