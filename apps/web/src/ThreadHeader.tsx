import { usePierPluginHost } from '@ai-pier/react';
import { PluginSlot } from './plugin-host.ts';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { type Detail, type Session } from '@ai-pier/core';
import { ActivityBadge, activityLabel } from './ActivityBadge.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { agentName, isStandaloneShowcase, navigate } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { DeviceBadge } from './DeviceBadge.tsx';
import { CollaborationBadge } from './CollaborationBadge.tsx';
import { isDismissibleAttention } from './orchestration.ts';

import type { userPrompts } from './Thread.tsx';
type Prompts = ReturnType<typeof userPrompts>;
export function ThreadHeader({
  session,
  detail,
  providerLabels,
  attentionDismissed = false,
  onDismissAttention,
  onJump,
  prompts,
  showDevice = false,
  onShare,
  sidePaneTriggers,
  onOpenSidebar,
  connectionDegraded = false,
}: {
  prompts: Prompts;
  session?: Session;
  detail?: Detail;
  providerLabels?: ReadonlyMap<string, string>;
  attentionDismissed?: boolean;
  onDismissAttention?(session: Session): void;
  onJump(id: string): void;
  showDevice?: boolean;
  onShare?(session: Session): void;
  sidePaneTriggers?: ReactNode;
  onOpenSidebar?(): void;
  connectionDegraded?: boolean;
}) {
  const { locale, isEn } = useLocale();
  const plugins = usePierPluginHost(true);
  const quotaBadgeInstalled = plugins?.getSnapshot().pluginIds.includes('usage') === true;
  const directory = useRef<HTMLDetailsElement>(null);
  const header = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);

  useLayoutEffect(() => {
    function close(event: Event) {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      for (const item of header.current?.querySelectorAll('details[open]') ?? []) {
        if (event instanceof KeyboardEvent || !item.contains(event.target as Node))
          item.removeAttribute('open');
      }
    }
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);

  const hasWaiting = !!session?.activity.waiting?.length;
  const hasStatus =
    !!session &&
    !attentionDismissed &&
    (hasWaiting || (session.activity.state !== 'idle' && session.activity.state !== 'unknown'));
  const canDismissStatus =
    !!session && !attentionDismissed && isDismissibleAttention(session) && !!onDismissAttention;
  const sessionProviderId = detail?.provider ?? session?.provider;
  const proxyProviderLabel =
    sessionProviderId && sessionProviderId !== 'native'
      ? (providerLabels?.get(sessionProviderId) ?? sessionProviderId)
      : undefined;

  return (
    <header className="thread-head" ref={header}>
      <button
        className="back icon-button"
        type="button"
        aria-label="‹ 会话列表"
        title="会话列表"
        onClick={() => (onOpenSidebar ? onOpenSidebar() : navigate(''))}
      >
        <Icon name="chevronLeft" />
      </button>
      {session && (
        <>
          <div className="thread-head-identity">
            <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" />
            <div className="thread-head-copy">
              <h2
                data-testid="thread-title"
                title={session.title || (isEn ? 'Untitled Session' : '未命名会话')}
              >
                {session.title || (isEn ? 'Untitled Session' : '未命名会话')}
              </h2>
              <span className="thread-head-meta">
                {connectionDegraded ? (
                  <span
                    className="activity activity-disconnected"
                    data-activity="disconnected"
                    data-testid="connection-status"
                    title={isEn ? 'Status sync paused' : '状态待同步'}
                  >
                    <i aria-hidden="true" />
                    {isEn ? 'Disconnected' : '连接已断开'}
                  </span>
                ) : (
                  hasStatus && <ActivityBadge activity={session.activity} compact />
                )}
                {canDismissStatus && (
                  <button
                    type="button"
                    className="thread-dismiss-btn"
                    data-testid="thread-dismiss-attention"
                    title="清理该失败状态，从待介入移除"
                    onClick={() => onDismissAttention(session)}
                  >
                    清理
                  </button>
                )}
                {session.pierMcp && <CollaborationBadge access={session.pierMcp} />}
                {proxyProviderLabel && !quotaBadgeInstalled && (
                  <span
                    className="provider-pill"
                    data-testid="thread-provider-badge"
                    title={`模型通道：${proxyProviderLabel}`}
                  >
                    {proxyProviderLabel}
                  </span>
                )}
                {(showDevice || session.device) && <DeviceBadge device={session.device} />}
              </span>
            </div>
          </div>

          <div className="thread-head-actions">
            {sidePaneTriggers}
            <PluginSlot name="session.header.actions" context={{ session, isEn }} />
            {onShare && (
              <button
                type="button"
                className="icon-button"
                onClick={() => onShare(session)}
                aria-label="分享会话"
                title="生成密码保护的单会话分享链接"
              >
                <Icon name="share" size={15} />
              </button>
            )}
            {prompts.length > 0 && (
              <details className="head-menu" ref={directory}>
                <summary
                  className="icon-button"
                  aria-label={isEn ? 'Turn outline' : '对话目录'}
                  title={isEn ? 'Turn outline' : '对话目录'}
                >
                  <Icon name="list" size={15} />
                </summary>
                <nav aria-label={isEn ? 'Turn outline' : '对话目录'}>
                  {prompts.map((m, i) => (
                    <button
                      type="button"
                      key={m.id}
                      onClick={() => {
                        directory.current!.open = false;
                        onJump(m.id);
                      }}
                    >
                      <small>{i + 1}</small>
                      <span>{m.text}</span>
                    </button>
                  ))}
                </nav>
              </details>
            )}
            <details className="head-menu">
              <summary
                className="icon-button"
                aria-label={isEn ? 'Session details' : '会话信息'}
                title={isEn ? 'Session details' : '会话信息'}
              >
                <Icon name="info" size={15} />
              </summary>
              <dl>
                <dt>{isEn ? 'Runtime' : '运行时'}</dt>
                <dd>
                  {agentName(session.agent, session.agentLabel)} ·{' '}
                  {activityLabel(session.activity.state, locale)}
                </dd>
                <dt>{isEn ? 'Provider' : '模型通道'}</dt>
                <dd>{proxyProviderLabel ?? (isEn ? 'Native (default)' : '原生（默认）')}</dd>
                {detail && (
                  <>
                    <dt>{isEn ? 'Access' : '续聊状态'}</dt>
                    <dd>
                      {detail.access.mode === 'reply'
                        ? isEn
                          ? 'Reply enabled'
                          : '可续聊'
                        : detail.access.reason}
                    </dd>
                  </>
                )}
                {!isStandaloneShowcase() && (
                  <>
                    <dt>{isEn ? 'Detail View' : '详情视图'}</dt>
                    <dd>
                      <a href={'/vue/#' + new URLSearchParams({ session: session.id })}>
                        {isEn ? 'Open Vue View' : '用 Vue 版查看'}
                      </a>
                    </dd>
                  </>
                )}
                <dt>{isEn ? 'Directory' : '工作目录'}</dt>
                <dd>{session.cwd || '—'}</dd>
                <dt>{isEn ? 'Session ID' : '会话 ID'}</dt>
                <dd>
                  <code>{session.id}</code>{' '}
                  <button
                    type="button"
                    className="quiet-link-btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(session.id).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      });
                    }}
                  >
                    {copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}
                  </button>
                </dd>
                <dt>{isEn ? 'Native ID' : '原生 ID'}</dt>
                <dd>
                  <code>{session.nativeId}</code>
                </dd>
              </dl>
            </details>
          </div>
        </>
      )}
    </header>
  );
}
