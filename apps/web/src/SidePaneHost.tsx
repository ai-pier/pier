import { useState, type ReactNode } from 'react';
import type { Session, SessionArtifactKind } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import {
  PierArtifactPreview,
  PierSidePane,
  classifyFileLinkIcon,
  type ArtifactViewMode,
  type FileLinkRef,
  type PierSidePaneTabIcon,
  type PierSidePaneTabItem,
} from '@ai-pier/react';
import { PluginSidePaneTabMount, usePlugins } from './plugin-host.ts';
import { appBase } from './environment.ts';
import type { UiLocale } from './i18n.tsx';

export type SidePaneEntry =
  | {
      id: string;
      kind: 'artifact';
      sessionId: string;
      path: string;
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
  if (kind === 'html') return 'html';
  if (kind === 'markdown') return 'markdown';
  if (kind === 'image') return 'image';
  if (kind === 'code') return 'code';
  return classifyFileLinkIcon(name);
}

function formatLineRange(startLine?: number, endLine?: number): string {
  if (!startLine || startLine < 1) return '';
  if (endLine && endLine > startLine) return `:${startLine}-${endLine}`;
  return `:${startLine}`;
}

export function PluginSidePaneTriggers({
  session,
  locale,
  theme,
  onOpenPluginTab,
}: {
  session?: Session;
  locale: UiLocale;
  theme: 'light' | 'dark';
  onOpenPluginTab(tabKey: string): void;
}) {
  const plugins = usePlugins();
  const visible = plugins.visibleSidePaneTabs({
    sessionId: session?.id,
    deviceId: session?.device?.id,
    cwd: session?.cwd,
    locale,
    theme,
  });
  if (!visible.length) return null;
  return (
    <>
      {visible.map((entry) => (
        <button
          key={entry.key}
          type="button"
          className="pier-sp-plugin-launch"
          data-testid="plugin-sidepane-trigger"
          data-plugin={entry.pluginId}
          data-sidepane-tab={entry.tab.id}
          title={entry.tab.title}
          onClick={() => onOpenPluginTab(entry.key)}
        >
          <span>{entry.tab.title}</span>
        </button>
      ))}
    </>
  );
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
  onClose,
  onUpdateArtifact,
  onOpenFile,
  onOpenInConsole,
  onActivatePane,
  renderSessionPane,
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
  onClose(): void;
  onUpdateArtifact(
    tabId: string,
    patch: Partial<
      Pick<
        Extract<SidePaneEntry, { kind: 'artifact' }>,
        'viewMode' | 'refreshKey' | 'artifactKind' | 'name'
      >
    >,
  ): void;
  onOpenFile(sessionId: string, ref: FileLinkRef): void;
  onOpenInConsole(sessionId: string): void;
  onActivatePane(): void;
  renderSessionPane(sessionId: string, isActive: boolean): ReactNode;
}) {
  const isEn = locale === 'en';
  const plugins = usePlugins();
  const [copiedId, setCopiedId] = useState<string>('');

  const tabs: PierSidePaneTabItem[] = [];
  for (const entry of entries) {
    if (entry.kind === 'artifact') {
      const canToggle = supportsSourceToggle(entry.name, entry.artifactKind);
      const fullPath = entry.path + formatLineRange(entry.startLine, entry.endLine);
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
                void navigator.clipboard?.writeText(entry.path).then(() => {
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
              if (artifact.kind !== entry.artifactKind || artifact.name !== entry.name) {
                onUpdateArtifact(entry.id, {
                  artifactKind: artifact.kind,
                  name: artifact.name,
                });
              }
            }}
            showToolbar={false}
            htmlSandboxUrl={appBase() + 'assets/pier-artifact-sandbox.html'}
            onOpenFile={(ref) => onOpenFile(entry.sessionId, ref)}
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
        content: ({ isActive }) => renderSessionPane(entry.sessionId, isActive),
      });
    } else if (entry.kind === 'plugin') {
      const registered = plugins.getSidePaneTab(entry.pluginTabKey);
      if (!registered) continue;
      tabs.push({
        id: entry.id,
        title: registered.tab.title,
        subtitle: currentSession?.cwd
          ? `${registered.tab.title} · ${currentSession.cwd}`
          : registered.tab.title,
        subtitleMono: false,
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

  return (
    <PierSidePane
      open={open && tabs.length > 0}
      tabs={tabs}
      activeTabId={activeTabId}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      onClose={onClose}
      locale={locale}
      theme={theme}
      ariaLabel={isEn ? 'Side Workbench' : '右侧工作台'}
      onFocusCapture={onActivatePane}
      onPointerDownCapture={onActivatePane}
    />
  );
}
