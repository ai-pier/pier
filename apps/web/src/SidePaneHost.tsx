import { useState, type ReactNode } from 'react';
import type { Session, SessionArtifactKind } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import {
  PierArtifactPreview,
  PierSidePane,
  PierToolsMenuGrid,
  PierPluginSidePaneTab as PluginSidePaneTabMount,
  classifyFileLinkIcon,
  type ArtifactViewMode,
  type FileLinkRef,
  type PierSidePaneTabIcon,
  type PierSidePaneTabItem,
} from '@ai-pier/react';
export { PluginSidePaneTriggers } from './PluginSidePaneTriggers.tsx';
import { usePlugins } from './plugin-host.ts';
import { appBase } from './environment.ts';
import type { UiLocale } from './i18n.tsx';
import { ThreadVisibilityContext } from './thread-window/visibility-context.ts';

export type SidePaneEntry =
  | {
      id: string;
      kind: 'artifact';
      sessionId: string;
      path: string;
      /** Canonical resolved path returned by the server for subtitle display & Copy Path without triggering re-fetches. */
      resolvedPath?: string;
      /** Persisted sandbox directory roots so deep directory breadcrumbs survive tab switches. */
      knownRoots?: readonly string[];
      name: string;
      startLine?: number;
      endLine?: number;
      viewMode: ArtifactViewMode;
      artifactKind?: SessionArtifactKind;
      refreshKey: number;
    }
  | {
      id: string;
      kind: 'session';
      sessionId: string;
      title?: string;
    }
  | {
      id: string;
      kind: 'plugin';
      pluginTabKey: string;
    };

function supportsSourceToggle(name: string, kind?: SessionArtifactKind): boolean {
  if (kind === 'html' || kind === 'markdown') return true;
  if (kind !== undefined) return false;
  return /\.(?:html?|md|markdown|mdx)$/i.test(name);
}

function artifactTabIcon(name: string, kind?: SessionArtifactKind): PierSidePaneTabIcon {
  if (kind === 'directory') return 'directory';
  if (kind === 'html') return 'html';
  if (kind === 'markdown') return 'markdown';
  if (kind === 'image') return 'image';
  if (kind === 'pdf') return 'pdf';
  if (kind === 'code') return 'code';
  return classifyFileLinkIcon(name);
}

function formatLineRange(startLine?: number, endLine?: number): string {
  if (!startLine || startLine < 1) return '';
  if (endLine && endLine > startLine) return `:${startLine}-${endLine}`;
  return `:${startLine}`;
}

export function SidePaneHost({
  open,
  entries,
  activeTabId,
  api,
  sessions,
  currentSession,
  locale,
  theme,
  onSelectTab,
  onCloseTab,
  onBack,
  onClose,
  pushOverlayLayer,
  onUpdateArtifact,
  onOpenFile,
  onOpenInConsole,
  onActivatePane,
  renderSessionPane,
  onDrawerOpenChange,
}: {
  open: boolean;
  entries: readonly SidePaneEntry[];
  activeTabId: string;
  api: PierClient;
  sessions: readonly Session[];
  currentSession?: Session;
  locale: UiLocale;
  theme: 'light' | 'dark';
  onSelectTab(tabId: string): void;
  onCloseTab(tabId: string): void;
  onBack?: () => void;
  onClose(): void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  onUpdateArtifact(
    tabId: string,
    patch: Partial<
      Pick<
        Extract<SidePaneEntry, { kind: 'artifact' }>,
        | 'path'
        | 'resolvedPath'
        | 'knownRoots'
        | 'startLine'
        | 'endLine'
        | 'viewMode'
        | 'refreshKey'
        | 'artifactKind'
        | 'name'
      >
    >,
  ): void;
  onOpenFile(sessionId: string, ref: FileLinkRef): void;
  onOpenInConsole(sessionId: string): void;
  onActivatePane(): void;
  renderSessionPane(sessionId: string, isActive: boolean): ReactNode;
  onDrawerOpenChange?: (open: boolean) => void;
}) {
  const isEn = locale === 'en';
  const plugins = usePlugins();
  const [copiedId, setCopiedId] = useState<string>('');

  const tabs: PierSidePaneTabItem[] = [];
  for (const entry of entries) {
    if (entry.kind === 'artifact') {
      const canToggle = supportsSourceToggle(entry.name, entry.artifactKind);
      const displayPath = entry.resolvedPath ?? entry.path;
      const fullPath = displayPath + formatLineRange(entry.startLine, entry.endLine);
      tabs.push({
        id: entry.id,
        title: entry.name,
        subtitle: fullPath,
        subtitleMono: true,
        icon: artifactTabIcon(entry.name, entry.artifactKind),
        keepMounted: false,
        actions: (
          <>
            {canToggle && (
              <div
                className="pier-sp-seg"
                role="group"
                aria-label={isEn ? 'View mode' : '视图模式'}
              >
                <button
                  type="button"
                  data-testid="artifact-mode-preview"
                  className={entry.viewMode === 'preview' ? 'is-active' : undefined}
                  aria-pressed={entry.viewMode === 'preview'}
                  onClick={() => onUpdateArtifact(entry.id, { viewMode: 'preview' })}
                >
                  {isEn ? 'Preview' : '预览'}
                </button>
                <button
                  type="button"
                  data-testid="artifact-mode-source"
                  className={entry.viewMode === 'source' ? 'is-active' : undefined}
                  aria-pressed={entry.viewMode === 'source'}
                  onClick={() => onUpdateArtifact(entry.id, { viewMode: 'source' })}
                >
                  {isEn ? 'Source' : '源码'}
                </button>
              </div>
            )}
            <button
              type="button"
              className="pier-sp-action-btn"
              data-testid="artifact-refresh"
              aria-label={isEn ? 'Refresh artifact' : '刷新产物'}
              title={isEn ? 'Refresh' : '刷新'}
              onClick={() => onUpdateArtifact(entry.id, { refreshKey: entry.refreshKey + 1 })}
            >
              ↻
            </button>
            <button
              type="button"
              className="pier-sp-action-btn"
              data-testid="artifact-copy-path"
              aria-label={isEn ? 'Copy file path' : '复制路径'}
              title={isEn ? 'Copy path' : '复制路径'}
              onClick={() => {
                void navigator.clipboard?.writeText(displayPath).then(() => {
                  setCopiedId(entry.id);
                  setTimeout(() => setCopiedId((cur) => (cur === entry.id ? '' : cur)), 1500);
                });
              }}
            >
              {copiedId === entry.id
                ? isEn
                  ? 'Copied'
                  : '已复制'
                : isEn
                  ? 'Copy path'
                  : '复制路径'}
            </button>
          </>
        ),
        content: (
          <PierArtifactPreview
            client={api}
            sessionId={entry.sessionId}
            path={entry.path}
            name={entry.name}
            startLine={entry.startLine}
            endLine={entry.endLine}
            locale={locale}
            theme={theme}
            refreshKey={entry.refreshKey}
            viewMode={entry.viewMode}
            onViewModeChange={(viewMode) => onUpdateArtifact(entry.id, { viewMode })}
            onArtifactLoaded={(artifact) => {
              const prevRoots = entry.knownRoots ?? [];
              const nextRoots =
                artifact.kind === 'directory' &&
                !artifact.parentPath &&
                !prevRoots.includes(artifact.path)
                  ? [...prevRoots, artifact.path]
                  : undefined;
              if (
                artifact.kind !== entry.artifactKind ||
                artifact.name !== entry.name ||
                artifact.path !== entry.resolvedPath ||
                nextRoots !== undefined
              ) {
                onUpdateArtifact(entry.id, {
                  artifactKind: artifact.kind,
                  name: artifact.name,
                  resolvedPath: artifact.path,
                  ...(nextRoots !== undefined && { knownRoots: nextRoots }),
                });
              }
            }}
            showToolbar={false}
            htmlSandboxUrl={appBase() + 'assets/pier-artifact-sandbox.html'}
            knownRoots={entry.knownRoots}
            onOpenFile={(ref) => onOpenFile(entry.sessionId, ref)}
            onNavigatePath={(nextPath, nextName) =>
              onUpdateArtifact(entry.id, {
                path: nextPath,
                resolvedPath: undefined,
                name: nextName,
                startLine: undefined,
                endLine: undefined,
                viewMode: 'preview',
                artifactKind: 'directory',
              })
            }
          />
        ),
      });
    } else if (entry.kind === 'session') {
      const target = sessions.find((item) => item.id === entry.sessionId);
      const title = target?.title || entry.title || entry.sessionId;
      const deviceSuffix = target?.device?.name ? ` · ${target.device.name}` : '';
      tabs.push({
        id: entry.id,
        title,
        subtitle: `${title}${deviceSuffix}`,
        subtitleMono: false,
        icon: 'session',
        keepMounted: true,
        actions: (
          <button
            type="button"
            className="pier-sp-action-btn"
            data-testid="side-pane-open-in-console"
            onClick={() => onOpenInConsole(entry.sessionId)}
          >
            {isEn ? 'Open in Console' : '在主工作台打开'}
          </button>
        ),
        content: ({ isActive }) => (
          <ThreadVisibilityContext.Provider value={open && isActive}>
            {renderSessionPane(entry.sessionId, isActive)}
          </ThreadVisibilityContext.Provider>
        ),
      });
    } else if (entry.kind === 'plugin') {
      const registered = plugins.getSidePaneTab(entry.pluginTabKey);
      if (!registered) continue;
      tabs.push({
        id: entry.id,
        title: registered.tab.title,
        icon: registered.tab.icon ?? 'puzzle',
        keepMounted: registered.tab.keepMounted,
        content: ({ isActive }) => (
          <PluginSidePaneTabMount
            entry={registered}
            context={{
              sessionId: currentSession?.id,
              deviceId: currentSession?.device?.id,
              cwd: currentSession?.cwd,
              client: plugins.getSidePaneClient(),
              locale,
              theme,
              isActive,
              close: () => onCloseTab(entry.id),
              appendComposerContext: (payload) =>
                plugins.appendComposerContext(payload, currentSession?.id),
            }}
          />
        ),
      });
    }
  }

  const pluginOpenTabIds = entries.flatMap((entry) =>
    entry.kind === 'plugin' ? [entry.pluginTabKey] : [],
  );
  const activePluginKey = activeTabId.replace(/^plugin:/, '');
  const drawerLauncher = (
    <PierToolsMenuGrid
      session={currentSession}
      locale={locale}
      theme={theme}
      activeTabId={activePluginKey || undefined}
      openTabIds={pluginOpenTabIds}
    />
  );

  return (
    <PierSidePane
      open={open && tabs.length > 0}
      tabs={tabs}
      activeTabId={activeTabId}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      onBack={onBack}
      onClose={onClose}
      pushOverlayLayer={pushOverlayLayer}
      locale={locale}
      theme={theme}
      defaultWidth={0.4}
      minWidth={340}
      minMainWidth={460}
      ariaLabel={isEn ? 'Side Workbench' : '右侧工作台'}
      drawerLauncher={drawerLauncher}
      onDrawerOpenChange={onDrawerOpenChange}
      onFocusCapture={onActivatePane}
      onPointerDownCapture={onActivatePane}
    />
  );
}
