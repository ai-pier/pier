import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { PluginSidePaneTabMount, usePlugins, useVisibleSidePaneTabs } from './plugin-host.ts';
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

function PluginToolIcon({ icon }: { icon?: string }) {
  const kind = icon || 'puzzle';
  return (
    <svg
      className={`pier-sp-tool-icon is-${kind}`}
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === 'html' || kind === 'code' ? (
        <path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 5l-3 14" />
      ) : kind === 'image' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 16-5-5L6 20" />
        </>
      ) : kind === 'markdown' ? (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6M8 13h8M8 17h5" />
        </>
      ) : kind === 'session' ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
        </>
      ) : kind === 'terminal' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="m7 9 3 3-3 3M13 15h4" />
        </>
      ) : kind === 'preview' ? (
        <>
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M8 21h8M12 17v4" />
        </>
      ) : kind === 'browser' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
        </>
      ) : kind === 'activity' ? (
        <path d="M22 12h-4l-3 7-6-14-3 7H2" />
      ) : kind === 'file' ? (
        <>
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </>
      ) : (
        <path d="M4 7a2 2 0 0 1 2-2h3a2 2 0 1 1 4 0h3a2 2 0 0 1 2 2v3a2 2 0 1 1 0 4v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Z" />
      )}
    </svg>
  );
}

function ToolsTriggerIcon() {
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
    </svg>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function PluginSidePaneTriggers({
  session,
  locale,
  theme,
  openEntries,
  activeTabId,
  onOpenPluginTab,
}: {
  session?: Session;
  locale: UiLocale;
  theme: 'light' | 'dark';
  openEntries?: readonly SidePaneEntry[];
  activeTabId?: string;
  onOpenPluginTab(tabKey: string): void;
}) {
  const isEn = locale === 'en';
  const visible = useVisibleSidePaneTabs({
    sessionId: session?.id,
    deviceId: session?.device?.id,
    cwd: session?.cwd,
    locale,
    theme,
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const openPluginKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of openEntries ?? []) {
      if (entry.kind === 'plugin') keys.add(entry.pluginTabKey);
    }
    return keys;
  }, [openEntries]);

  useEffect(() => {
    setMenuOpen(false);
  }, [session?.id]);

  useEffect(() => {
    if (visible.length < 2 && menuOpen) {
      setMenuOpen(false);
    }
  }, [visible.length, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  useLayoutEffect(() => {
    if (!menuOpen || !triggerRef.current || typeof window === 'undefined') return;
    const rect = triggerRef.current.getBoundingClientRect();
    setAlignLeft(rect.right < 196 && window.innerWidth - rect.left >= 184);
  }, [menuOpen]);

  if (!visible.length) return null;

  if (visible.length === 1) {
    const entry = visible[0];
    const isOpen = openPluginKeys.has(entry.key);
    return (
      <button
        key={entry.key}
        type="button"
        className={'pier-sp-plugin-launch' + (isOpen ? ' is-open' : '')}
        data-testid="plugin-sidepane-trigger"
        data-plugin={entry.pluginId}
        data-sidepane-tab={entry.tab.id}
        data-open={isOpen ? 'true' : undefined}
        title={entry.tab.title}
        onClick={() => onOpenPluginTab(entry.key)}
      >
        <PluginToolIcon icon={entry.tab.icon} />
        <span>{entry.tab.title}</span>
        {isOpen && <span className="pier-sp-open-dot" aria-hidden="true" />}
      </button>
    );
  }

  const openCount = visible.filter((entry) => openPluginKeys.has(entry.key)).length;

  return (
    <div className="pier-sp-tools-menu" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className={
          'pier-sp-tools-trigger' +
          (menuOpen ? ' is-open' : '') +
          (openCount > 0 ? ' has-open' : '')
        }
        data-testid="plugin-sidepane-tools-trigger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={isEn ? 'Workbench tools' : '工作台工具'}
        title={
          openCount > 0
            ? isEn
              ? `Tools (${openCount} open)`
              : `工具（已打开 ${openCount} 项）`
            : isEn
              ? 'Open workbench tools'
              : '打开右侧工作台工具'
        }
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <ToolsTriggerIcon />
        <span className="pier-sp-tools-label">{isEn ? 'Tools' : '工具'}</span>
        {openCount > 0 && (
          <span className="pier-sp-tools-count" data-testid="plugin-sidepane-tools-count">
            {openCount}
          </span>
        )}
        <ChevronDownIcon className="pier-sp-tools-chevron" />
      </button>

      {menuOpen && (
        <div
          className={'pier-sp-tools-popover' + (alignLeft ? ' is-align-left' : '')}
          role="menu"
          aria-label={isEn ? 'Workbench tools' : '工作台工具'}
          data-testid="plugin-sidepane-tools-menu"
        >
          <div className="pier-sp-tools-header">
            <span>{isEn ? 'Workbench Tools' : '工作台工具'}</span>
            {openCount > 0 && (
              <span className="pier-sp-tools-header-meta">
                {isEn ? `${openCount} open` : `已开 ${openCount}`}
              </span>
            )}
          </div>
          <div className="pier-sp-tools-list">
            {visible.map((entry) => {
              const sideEntryId = `plugin:${entry.key}`;
              const isOpen = openPluginKeys.has(entry.key);
              const isActive = activeTabId === sideEntryId;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="menuitem"
                  className={
                    'pier-sp-tools-item' +
                    (isOpen ? ' is-open' : '') +
                    (isActive ? ' is-active' : '')
                  }
                  data-testid="plugin-sidepane-trigger"
                  data-plugin={entry.pluginId}
                  data-sidepane-tab={entry.tab.id}
                  data-open={isOpen ? 'true' : undefined}
                  title={entry.tab.title}
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenPluginTab(entry.key);
                  }}
                >
                  <span className="pier-sp-tools-item-icon">
                    <PluginToolIcon icon={entry.tab.icon} />
                  </span>
                  <span className="pier-sp-tools-item-title">{entry.tab.title}</span>
                  {isOpen && (
                    <span
                      className="pier-sp-open-dot"
                      aria-label={isEn ? 'Open' : '已打开'}
                      title={isEn ? 'Open in side workbench' : '已在右侧栏打开'}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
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
      defaultWidth={0.4}
      minWidth={340}
      minMainWidth={460}
      ariaLabel={isEn ? 'Side Workbench' : '右侧工作台'}
      onFocusCapture={onActivatePane}
      onPointerDownCapture={onActivatePane}
    />
  );
}
