import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierRegisteredCommand } from '@ai-pier/core/plugin';
import { BrandMark } from './AgentLogo.tsx';
import { isStandaloneShowcase } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { hasIconName, Icon } from './Icon.tsx';
import { usePlugins } from './plugin-host.ts';
import {
  isAttentionSession,
  isRunningSession,
  type useSendMode,
  type ThemeMode,
} from './orchestration.ts';

const MAX_PRIMARY_PLUGIN_VIEWS = 3;

function localizedText(value: string | { zh: string; en: string }, isEn: boolean): string {
  return typeof value === 'string' ? value : isEn ? value.en : value.zh;
}

export function CommandBar({
  view,
  onChangeView,
  sessions,
  dismissals,
  demo,
  theme,
  sendMode,
  onToggleTheme,
  onOpenDevices,
  onOpenProviders,
  onOpenProtocol,
}: {
  view: string;
  onChangeView(view: string): void;
  sessions: readonly Session[];
  dismissals?: Readonly<Record<string, string>>;
  demo?: boolean;
  theme: ThemeMode;
  sendMode: ReturnType<typeof useSendMode>;
  onToggleTheme(): void;
  onOpenDevices(): void;
  onOpenProviders(): void;
  onOpenProtocol(): void;
  onJumpAttention(): void;
}) {
  const { isEn } = useLocale();
  const plugins = usePlugins();
  const partition = useMemo(() => plugins.partition(sessions), [plugins, sessions]);
  const hasAttention = sessions.some(
    (s) => isAttentionSession(s, dismissals) || partition.attention.has(s.id),
  );
  const hasRunning = sessions.some(isRunningSession);
  const pluginViews = plugins.listWorkspaceViews();
  const { primaryPluginViews, secondaryPluginViews } = useMemo(() => {
    const primaryCandidates = pluginViews.filter((entry) => entry.view.placement !== 'secondary');
    return {
      primaryPluginViews: primaryCandidates.slice(0, MAX_PRIMARY_PLUGIN_VIEWS),
      secondaryPluginViews: [
        ...primaryCandidates.slice(MAX_PRIMARY_PLUGIN_VIEWS),
        ...pluginViews.filter((entry) => entry.view.placement === 'secondary'),
      ],
    };
  }, [pluginViews]);
  const isSecondaryViewActive = secondaryPluginViews.some((entry) => entry.key === view);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreStyle, setMoreStyle] = useState<CSSProperties | undefined>(undefined);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const settings = useRef<HTMLDialogElement>(null);
  const palette = useRef<HTMLDialogElement>(null);
  const paletteInput = useRef<HTMLInputElement>(null);
  const registeredCommands = plugins.getRegisteredCommands();
  const paletteCommands = useMemo<readonly PierRegisteredCommand[]>(() => {
    if (!secondaryPluginViews.length) return registeredCommands;
    const existingKeys = new Set(registeredCommands.map((cmd) => cmd.key));
    const viewCommands: PierRegisteredCommand[] = [];
    for (const entry of secondaryPluginViews) {
      const key = `${entry.pluginId}:open-workspace-view:${entry.view.id}`;
      if (existingKeys.has(key)) continue;
      const title = localizedText(entry.view.title, isEn);
      const desc = entry.view.description ? localizedText(entry.view.description, isEn) : undefined;
      viewCommands.push({
        id: `open-workspace-view:${entry.view.id}`,
        key,
        pluginId: entry.pluginId,
        title,
        subtitle: desc && desc !== title ? desc : undefined,
        group: isEn ? 'Views' : '工作区',
        run: () => onChangeView(entry.key),
      });
    }
    return [...registeredCommands, ...viewCommands];
  }, [registeredCommands, secondaryPluginViews, isEn, onChangeView]);
  const hasCommands = paletteCommands.length > 0;
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);

  const filteredCommands = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    if (!q) return paletteCommands;
    return paletteCommands.filter(
      (cmd) =>
        cmd.title.toLowerCase().includes(q) ||
        (cmd.subtitle?.toLowerCase().includes(q) ?? false) ||
        (cmd.group?.toLowerCase().includes(q) ?? false) ||
        cmd.id.toLowerCase().includes(q) ||
        cmd.pluginId.toLowerCase().includes(q),
    );
  }, [paletteCommands, paletteQuery]);

  useEffect(() => {
    if (!secondaryPluginViews.length && moreOpen) setMoreOpen(false);
  }, [secondaryPluginViews.length, moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!moreBtnRef.current?.contains(target) && !moreMenuRef.current?.contains(target)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMoreOpen(false);
        moreBtnRef.current?.focus();
      }
    };
    const onResize = () => setMoreOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }, [moreOpen]);

  useLayoutEffect(() => {
    if (!moreOpen || !moreBtnRef.current || typeof window === 'undefined') return;
    const rect = moreBtnRef.current.getBoundingClientRect();
    const isMobile = window.innerWidth <= 760;
    if (isMobile) {
      const menuWidth = Math.min(220, window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
      setMoreStyle({ top: `${Math.round(rect.bottom + 6)}px`, left: `${Math.round(left)}px` });
    } else {
      const bottom = Math.max(12, window.innerHeight - rect.bottom);
      setMoreStyle({ left: `${Math.round(rect.right + 8)}px`, bottom: `${Math.round(bottom)}px` });
    }
  }, [moreOpen]);

  const openPalette = () => {
    setMoreOpen(false);
    setPaletteQuery('');
    setPaletteIndex(0);
    if (palette.current && !palette.current.open) {
      palette.current.showModal();
    }
    requestAnimationFrame(() => paletteInput.current?.focus());
  };

  const runCommand = (cmd: PierRegisteredCommand) => {
    palette.current?.close();
    setPaletteQuery('');
    void cmd.run();
  };

  useEffect(() => {
    if (!hasCommands) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const isPaletteShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        ((event.shiftKey && event.key.toLowerCase() === 'p') ||
          (!event.shiftKey && event.key.toLowerCase() === 'k'));
      if (isPaletteShortcut) {
        event.preventDefault();
        if (palette.current?.open) {
          palette.current.close();
        } else {
          openPalette();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasCommands]);

  return (
    <nav className="nav-rail" aria-label={isEn ? 'Primary navigation' : '主导航'}>
      <div
        className="nav-rail-brand"
        title={demo ? (isEn ? 'AI Pier Showcase' : 'AI Pier 能力样板间') : 'AI Pier'}
      >
        <BrandMark size={28} />
      </div>

      <div
        className="nav-rail-group"
        role="tablist"
        aria-label={isEn ? 'Workspace views' : '工作台视图'}
      >
        <button
          type="button"
          role="tab"
          className="rail-btn"
          aria-selected={view === 'console'}
          aria-label={isEn ? 'Session Console' : '会话工作台'}
          title={isEn ? `Session Console (${sessions.length})` : `会话工作台（${sessions.length}）`}
          onClick={() => onChangeView('console')}
        >
          <Icon name="terminal" size={16} />
          <span className="rail-label">{isEn ? 'Console' : '会话'}</span>
          {(hasAttention || hasRunning) && (
            <span className={'rail-btn-dot' + (!hasAttention && hasRunning ? ' is-live' : '')} />
          )}
        </button>

        {demo && (
          <button
            type="button"
            role="tab"
            className="rail-btn"
            aria-selected={view === 'mesh'}
            aria-label={isEn ? 'Mesh Collaboration' : '网状协作'}
            title={isEn ? 'All-to-All Mesh Collaboration' : '全会话网状协作（Mesh）'}
            onClick={() => onChangeView('mesh')}
          >
            <Icon name="network" size={16} />
            <span className="rail-label">{isEn ? 'Mesh' : '协作网'}</span>
          </button>
        )}

        {primaryPluginViews.map((entry) => {
          const title = localizedText(entry.view.title, isEn);
          const desc = entry.view.description ? localizedText(entry.view.description, isEn) : title;
          const iconName = hasIconName(entry.view.icon) ? entry.view.icon : 'layers';
          return (
            <button
              key={entry.key}
              type="button"
              role="tab"
              className="rail-btn"
              aria-selected={view === entry.key}
              aria-label={desc}
              title={desc}
              data-plugin={entry.pluginId}
              data-workspace-view-tab={entry.view.id}
              onClick={() => onChangeView(entry.key)}
            >
              <Icon name={iconName} size={16} />
              <span className="rail-label">{title}</span>
            </button>
          );
        })}
      </div>

      <div className="nav-rail-spacer" />

      <dialog className="modal-card workspace-settings" aria-label="设置" ref={settings}>
        <header>
          <h2>设置</h2>
          <button type="button" aria-label="关闭设置" onClick={() => settings.current?.close()}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <fieldset>
          <legend>任务运行时发送消息</legend>
          <label>
            <input
              type="radio"
              name="send-mode"
              checked={sendMode.mode === 'steer'}
              onChange={() => sendMode.change('steer')}
            />
            <span>
              引导<small>立即补充到当前任务。</small>
            </span>
          </label>
          <label>
            <input
              type="radio"
              name="send-mode"
              checked={sendMode.mode === 'queue'}
              onChange={() => sendMode.change('queue')}
            />
            <span>
              排队<small>等当前任务结束后再发送。</small>
            </span>
          </label>
        </fieldset>
        <p>保存在当前浏览器。仅支持一种方式时，自动使用该方式。</p>
      </dialog>

      {hasCommands && (
        <dialog
          className="modal-card command-palette-dialog"
          aria-label={isEn ? 'Workspace Commands' : '工作区命令面板'}
          data-testid="command-palette-dialog"
          ref={palette}
          onClick={(e) => {
            if (e.target === palette.current) palette.current.close();
          }}
        >
          <header>
            <h2>{isEn ? 'Commands' : '命令面板'}</h2>
            <button
              type="button"
              aria-label={isEn ? 'Close commands' : '关闭命令面板'}
              onClick={() => palette.current?.close()}
            >
              <Icon name="close" size={16} />
            </button>
          </header>
          <div className="command-palette-search">
            <Icon name="search" size={14} />
            <input
              ref={paletteInput}
              type="search"
              data-testid="command-palette-search"
              value={paletteQuery}
              placeholder={isEn ? 'Filter commands…' : '筛选已注册命令…'}
              onChange={(e) => {
                setPaletteQuery(e.target.value);
                setPaletteIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && filteredCommands.length) {
                  e.preventDefault();
                  setPaletteIndex((prev) => (prev + 1) % filteredCommands.length);
                } else if (e.key === 'ArrowUp' && filteredCommands.length) {
                  e.preventDefault();
                  setPaletteIndex(
                    (prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length,
                  );
                } else if (e.key === 'Enter' && filteredCommands.length) {
                  e.preventDefault();
                  const picked =
                    filteredCommands[Math.min(paletteIndex, filteredCommands.length - 1)];
                  if (picked) runCommand(picked);
                }
              }}
            />
          </div>
          <div className="command-palette-list" role="listbox">
            {filteredCommands.length === 0 ? (
              <p className="command-palette-empty">
                {isEn ? 'No matching commands' : '没有匹配的命令'}
              </p>
            ) : (
              filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.key}
                  type="button"
                  role="option"
                  aria-selected={idx === paletteIndex}
                  className={
                    'command-palette-item' + (idx === paletteIndex ? ' is-highlighted' : '')
                  }
                  data-testid="plugin-command-item"
                  data-command-id={cmd.id}
                  data-plugin={cmd.pluginId}
                  onMouseEnter={() => setPaletteIndex(idx)}
                  onClick={() => runCommand(cmd)}
                >
                  <span className="command-palette-copy">
                    <span className="command-palette-title">
                      {cmd.group && <span className="command-palette-group">{cmd.group}</span>}
                      <span>{cmd.title}</span>
                    </span>
                    {cmd.subtitle && (
                      <span className="command-palette-subtitle">{cmd.subtitle}</span>
                    )}
                  </span>
                  {cmd.shortcut && <kbd className="command-palette-kbd">{cmd.shortcut}</kbd>}
                </button>
              ))
            )}
          </div>
        </dialog>
      )}

      <div className="nav-rail-group nav-rail-utilities">
        {hasCommands && (
          <button
            type="button"
            className="rail-btn"
            onClick={openPalette}
            aria-label={isEn ? 'Command Palette' : '命令面板'}
            aria-haspopup="dialog"
            title={isEn ? 'Commands (⌘K / Mod+Shift+P)' : '命令面板（⌘K / Mod+Shift+P）'}
            data-testid="command-palette-trigger"
          >
            <Icon name="search" size={16} />
            <span className="rail-label">{isEn ? 'Cmds' : '命令'}</span>
          </button>
        )}

        <button
          type="button"
          className="rail-btn"
          onClick={onOpenProviders}
          aria-label={isEn ? 'Model Providers' : '模型通道'}
          title={isEn ? 'Manage native & proxy API gateways' : '管理原生与代理 API 网关通道'}
          data-testid="nav-providers-btn"
        >
          <Icon name="gateway" size={16} />
          <span className="rail-label">{isEn ? 'Gateways' : '通道'}</span>
        </button>

        <button
          type="button"
          className="rail-btn"
          onClick={onOpenDevices}
          aria-label={isEn ? 'Devices' : '设备'}
          title={isEn ? 'Devices & workspace pairing' : '设备与工作区配对'}
        >
          <Icon name="device" size={16} />
          <span className="rail-label">{isEn ? 'Devices' : '设备'}</span>
        </button>

        {demo && (
          <button
            type="button"
            className="rail-btn"
            onClick={onOpenProtocol}
            aria-label={isEn ? 'Open Substrate' : '开放底座'}
            title={
              isEn
                ? 'Inspect open HTTP/SSE, SDK, and MCP primitives'
                : '查看底层开放协议、SDK 与 MCP 原语'
            }
          >
            <Icon name="code" size={16} />
            <span className="rail-label">{isEn ? 'API' : '底座'}</span>
          </button>
        )}

        <span className="rail-divider" aria-hidden="true" />

        <button
          type="button"
          className="rail-btn"
          onClick={() => settings.current?.showModal()}
          aria-label="设置"
          aria-haspopup="dialog"
          title="设置"
        >
          <Icon name="settings" size={16} />
          <span className="rail-label">设置</span>
        </button>

        <button
          type="button"
          className="rail-btn"
          onClick={onToggleTheme}
          aria-label={
            theme === 'dark'
              ? isEn
                ? 'Switch to light mode'
                : '切换到浅色模式'
              : isEn
                ? 'Switch to dark mode'
                : '切换到深色模式'
          }
          title={
            theme === 'dark'
              ? isEn
                ? 'Switch to light mode'
                : '切换到浅色模式'
              : isEn
                ? 'Switch to dark mode'
                : '切换到深色模式'
          }
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
          <span className="rail-label">
            {theme === 'dark' ? (isEn ? 'Light' : '浅色') : isEn ? 'Dark' : '深色'}
          </span>
        </button>

        {secondaryPluginViews.length > 0 && (
          <button
            ref={moreBtnRef}
            type="button"
            className={'rail-btn' + (isSecondaryViewActive || moreOpen ? ' is-active' : '')}
            onClick={() => setMoreOpen((prev) => !prev)}
            aria-label={isEn ? 'More views' : '更多视图'}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            title={isEn ? 'More workspace views' : '更多工作区视图'}
            data-testid="nav-more-views-trigger"
            data-active={isSecondaryViewActive ? 'true' : undefined}
          >
            <Icon name="more" size={16} />
            <span className="rail-label">{isEn ? 'More' : '更多'}</span>
            {isSecondaryViewActive && <span className="rail-btn-dot is-live" />}
          </button>
        )}

        {demo && (
          <>
            <span className="rail-divider" aria-hidden="true" />

            {isStandaloneShowcase() ? (
              <a
                className="rail-btn"
                href="https://github.com/ai-pier/pier"
                target="_blank"
                rel="noopener noreferrer"
                aria-label={isEn ? 'GitHub Repository' : 'GitHub 仓库'}
                title={isEn ? 'View source code & docs on GitHub' : '前往 GitHub 查看源码与文档'}
              >
                <Icon name="arrowRight" size={16} />
                <span className="rail-label">GitHub</span>
              </a>
            ) : (
              <a
                className="rail-btn"
                href="/"
                aria-label={isEn ? 'Return to Live Workspace' : '返回真实工作区'}
                title={
                  isEn ? 'Switch back to your live multi-device workspace' : '切回真实多设备工作区'
                }
              >
                <Icon name="arrowRight" size={16} />
                <span className="rail-label">{isEn ? 'Live' : '真实台'}</span>
              </a>
            )}
          </>
        )}
      </div>

      {moreOpen && secondaryPluginViews.length > 0 && (
        <div
          ref={moreMenuRef}
          className="nav-more-popover"
          role="menu"
          aria-label={isEn ? 'More workspace views' : '更多工作区视图'}
          data-testid="nav-more-views-menu"
          style={moreStyle}
        >
          <div className="nav-more-header">
            <span>{isEn ? 'More Views' : '更多视图'}</span>
            <kbd className="nav-more-kbd">⌘K</kbd>
          </div>
          <div className="nav-more-list">
            {secondaryPluginViews.map((entry) => {
              const title = localizedText(entry.view.title, isEn);
              const desc = entry.view.description
                ? localizedText(entry.view.description, isEn)
                : title;
              const iconName = hasIconName(entry.view.icon) ? entry.view.icon : 'layers';
              const active = view === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={'nav-more-item' + (active ? ' is-active' : '')}
                  data-plugin={entry.pluginId}
                  data-workspace-view-tab={entry.view.id}
                  title={desc}
                  onClick={() => {
                    setMoreOpen(false);
                    onChangeView(entry.key);
                  }}
                >
                  <span className="nav-more-item-icon">
                    <Icon name={iconName} size={15} />
                  </span>
                  <span className="nav-more-item-copy">
                    <span className="nav-more-item-title">{title}</span>
                    {desc && desc !== title && <span className="nav-more-item-desc">{desc}</span>}
                  </span>
                  {active && <span className="nav-more-item-dot" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </nav>
  );
}
