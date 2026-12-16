import { useMemo, useRef } from 'react';
import type { Session } from '@ai-pier/core';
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
  const settings = useRef<HTMLDialogElement>(null);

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

        {pluginViews.map((entry) => {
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

      <div className="nav-rail-group">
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
            href={demo ? '/' : '/examples/'}
            aria-label={
              demo
                ? isEn
                  ? 'Return to Live Workspace'
                  : '返回真实工作区'
                : isEn
                  ? 'Interactive Showcase'
                  : '能力样板间'
            }
            title={
              demo
                ? isEn
                  ? 'Switch back to your live multi-device workspace'
                  : '切回真实多设备工作区'
                : isEn
                  ? 'Open zero-dependency interactive showcase'
                  : '打开零依赖能力样板间'
            }
          >
            <Icon name={demo ? 'arrowRight' : 'sparkles'} size={16} />
            <span className="rail-label">
              {demo ? (isEn ? 'Live' : '真实台') : isEn ? 'Demo' : '样板间'}
            </span>
          </a>
        )}
      </div>
    </nav>
  );
}
