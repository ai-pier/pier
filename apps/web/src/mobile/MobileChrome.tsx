import { Suspense, useMemo } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import { lazyWithChunkRecovery } from '../chunk-recovery.ts';
import {
  CommandPalette,
  usePaletteCommands,
  useSessionCommands,
  type WorkspacePalette,
} from '../CommandPalette.tsx';
import { useLocale } from '../i18n.tsx';
import { requestSessionMessageJump } from '../message-jump-bus.ts';
import type { ThemeMode } from '../orchestration.ts';
import { useWorkspaceViewPartition } from '../useWorkspaceViewPartition.ts';
import { MobileTabBar } from './MobileTabBar.tsx';
import { NewChatFab } from './NewChatFab.tsx';
import { useMobileNavStack } from './useMobileNavStack.ts';

const MobileMorePage = lazyWithChunkRecovery(() =>
  import('./MobileMorePage.tsx').then((mod) => ({ default: mod.MobileMorePage })),
);

export interface MobileChromeProps {
  palette: WorkspacePalette;
  view: string;
  sessions: readonly Session[];
  dismissals?: Readonly<Record<string, string>>;
  api: PierClient;
  demo?: boolean;
  theme: ThemeMode;
  onToggleTheme(): void;
  onViewTap(viewKey: string): void;
  onConsoleAttention(): void;
  onConsoleHome(): void;
  onMoreTap(): void;
  onOpenInstallGuide(target: 'local'): void;
  onNewChat(): void;
  onPrewarmNewSession?(): void;
  onOpenSession(sessionId: string): void;
  onOpenOverlay(overlay: 'devices' | 'providers'): void;
}

/**
 * All mobile-only navigation surfaces. It lives inside <PluginProvider> so it
 * can consume the same workspace-view partition and command registry as the
 * desktop Rail; Workspace itself stays free of plugin-context hooks.
 */
export function MobileChrome({
  palette,
  view,
  sessions,
  dismissals,
  api,
  demo,
  theme,
  onToggleTheme,
  onViewTap,
  onConsoleAttention,
  onConsoleHome,
  onMoreTap,
  onOpenInstallGuide,
  onNewChat,
  onPrewarmNewSession,
  onOpenSession,
  onOpenOverlay,
}: MobileChromeProps) {
  const { isEn } = useLocale();
  const { isMobile, mobileLayer: layer } = useMobileNavStack();
  const { primaryPluginViews, secondaryPluginViews } = useWorkspaceViewPartition(view);
  const viewCommands = usePaletteCommands(secondaryPluginViews, onViewTap);
  const sessionCommands = useSessionCommands(sessions, onOpenSession);
  const paletteCommands = useMemo(
    () => [...sessionCommands, ...viewCommands],
    [sessionCommands, viewCommands],
  );

  if (!isMobile) return null;

  const handleConsoleTap = () => {
    if (layer === 'list' && view === 'console') onConsoleAttention();
    else onConsoleHome();
  };

  return (
    <>
      {layer === 'more' && (
        <AppErrorBoundary variant="view" section="mobile-more" resetKey={`${layer}:${view}`}>
          <Suspense fallback={null}>
            <MobileMorePage
              view={view}
              primaryViews={primaryPluginViews}
              secondaryViews={secondaryPluginViews}
              api={api}
              demo={demo}
              theme={theme}
              onToggleTheme={onToggleTheme}
              onViewTap={onViewTap}
              onOpenDevices={() => onOpenOverlay('devices')}
              onOpenProviders={() => onOpenOverlay('providers')}
              onOpenPlugins={() => onViewTap('plugins')}
              onOpenInstallGuide={onOpenInstallGuide}
              onOpenSettings={() => onViewTap('settings')}
            />
          </Suspense>
        </AppErrorBoundary>
      )}

      <MobileTabBar
        layer={layer}
        view={view}
        primaryViews={primaryPluginViews}
        sessions={sessions}
        dismissals={dismissals}
        onConsoleTap={handleConsoleTap}
        onViewTap={onViewTap}
        onMoreTap={onMoreTap}
      />

      {layer === 'list' && <NewChatFab onClick={onNewChat} onPrewarm={onPrewarmNewSession} />}

      <CommandPalette
        ref={palette.register}
        commands={paletteCommands}
        client={api}
        onSelectContentMatch={(sessionId, messageId) => {
          requestSessionMessageJump(sessionId, messageId);
          onOpenSession(sessionId);
        }}
        allowEmpty
        placeholder={isEn ? 'Search sessions, messages, commands…' : '搜索会话、聊天内容或命令…'}
      />
    </>
  );
}
