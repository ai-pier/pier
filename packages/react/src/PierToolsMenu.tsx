import { resolveOpenPluginTabs } from './PluginSidePane.tsx';
import { SidePaneIcon } from './SidePaneIcon.tsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginRuntime, RegisteredSidePaneTab } from '@ai-pier/sdk';
import type { PierSidePaneVisibilityContext } from '@ai-pier/core/plugin';
import { PierPluginSlot, usePluginRuntime, usePluginTheme } from './PierPluginHost.tsx';

export interface PierToolsMenuProps extends Partial<PierSidePaneVisibilityContext> {
  host?: PierWebPluginRuntime;
  session?: Session;
  activeTabId?: string;
  openTabIds?: readonly string[];
  onOpenTab?(key: string): void;
  onToggleTab?(key: string): void;
  showHeaderActions?: boolean;
}

export function PierToolsMenu({
  host: override,
  session,
  sessionId = session?.id,
  cwd = session?.cwd,
  deviceId = session?.device?.id,
  locale = 'zh',
  theme: overrideTheme,
  activeTabId,
  openTabIds,
  onOpenTab,
  onToggleTab,
  showHeaderActions,
}: PierToolsMenuProps) {
  const host = usePluginRuntime(override);
  const theme = usePluginTheme(overrideTheme);
  const ctx = { sessionId, cwd, deviceId, locale, theme: theme ?? 'light' };
  useLayoutEffect(() => {
    if (!host) return;
    const detach = host.setSidePaneContext(ctx);
    const unwatch = host.watchVisibility(ctx);
    return () => {
      unwatch();
      detach();
    };
  }, [host, sessionId, cwd, deviceId, locale, theme]);
  if (!host) return null;
  const state = host.getSnapshot();
  const active = activeTabId ?? state.activeTabId;
  const opened = resolveOpenPluginTabs(host, { openTabIds, activeTabId });
  function open(key: string) {
    if (onToggleTab && (opened.has(key) || !onOpenTab)) onToggleTab(key);
    else if (onOpenTab) onOpenTab(key);
    else host?.openSidePaneTab(key);
  }
  return (
    <>
      {showHeaderActions && session && (
        <div className="pier-sp-header-actions" data-pier-theme={theme}>
          <PierPluginSlot
            host={host}
            theme={theme}
            name="session.header.actions"
            context={{ session, isEn: locale === 'en' }}
          />
        </div>
      )}
      <ToolTriggers
        visible={host.visibleSidePaneTabs(ctx)}
        sessionId={sessionId}
        activeTabId={active}
        openPluginTabs={opened}
        isEn={locale === 'en'}
        theme={theme}
        onOpenPluginTab={open}
      />
    </>
  );
}

function ToolTriggers({
  visible,
  sessionId,
  activeTabId,
  openPluginTabs,
  isEn,
  theme,
  onOpenPluginTab,
}: {
  visible: RegisteredSidePaneTab[];
  sessionId?: string;
  activeTabId?: string;
  openPluginTabs: ReadonlyMap<string, RegisteredSidePaneTab>;
  isEn: boolean;
  theme?: 'light' | 'dark';
  onOpenPluginTab(key: string): void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMenuOpen(false);
  }, [sessionId]);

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
    const isOpen = openPluginTabs.has(entry.key);
    return (
      <button
        key={entry.key}
        type="button"
        data-pier-ui=""
        data-pier-theme={theme}
        className={'pier-sp-plugin-launch' + (isOpen ? ' is-open' : '')}
        data-testid="plugin-sidepane-trigger"
        data-plugin={entry.pluginId}
        data-sidepane-tab={entry.tab.id}
        data-open={isOpen ? 'true' : undefined}
        title={entry.tab.title}
        onClick={() => onOpenPluginTab(entry.key)}
      >
        <SidePaneIcon tool icon={entry.tab.icon} />
        <span>{entry.tab.title}</span>
        {isOpen && <span className="pier-sp-open-dot" aria-hidden="true" />}
      </button>
    );
  }

  const openCount = openPluginTabs.size;

  return (
    <div className="pier-sp-tools-menu" data-pier-ui="" data-pier-theme={theme} ref={containerRef}>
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
              const sideEntryId = entry.key;
              const isOpen = openPluginTabs.has(entry.key);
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
                    <SidePaneIcon tool icon={entry.tab.icon} />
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
