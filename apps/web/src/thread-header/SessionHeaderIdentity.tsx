import type { Session } from '@ai-pier/core';
import type { ReactNode } from 'react';
import { AgentLogo } from '../AgentLogo.tsx';
import { CollaborationBadge } from '../CollaborationBadge.tsx';
import { DeviceBadge } from '../DeviceBadge.tsx';
import { Icon } from '../Icon.tsx';
import { useLocale } from '../i18n.tsx';
import { PluginSlot } from '../plugin-host.ts';
import type { HeaderDensity } from './useHeaderDensity.ts';

export function SessionHeaderIdentity({
  session,
  title,
  density,
  compactPlugins,
  attentionCount,
  showDevice,
  disconnected,
  status: activity,
  pending,
  alert,
  menuOpen,
  onBack,
  onMenu,
  onJumpToPending,
}: {
  session?: Session;
  title: string;
  density: HeaderDensity;
  compactPlugins: boolean;
  attentionCount: number;
  showDevice: boolean;
  disconnected: boolean;
  status: ReactNode;
  pending: boolean;
  alert: boolean;
  menuOpen: boolean;
  onBack?(): void;
  onMenu(anchor: HTMLElement): void;
  onJumpToPending(): void;
}) {
  const { isEn } = useLocale();
  const backLabel = isEn ? 'Session list' : '会话列表';
  const status = disconnected ? (
    <span
      className="activity activity-disconnected"
      data-activity="disconnected"
      data-testid="connection-status"
    >
      <i aria-hidden="true" />
      {isEn ? 'Disconnected' : '连接已断开'}
    </span>
  ) : (
    activity
  );
  return (
    <>
      <button
        className="back icon-button"
        type="button"
        aria-label={backLabel}
        title={backLabel}
        onClick={onBack}
      >
        <Icon name="chevronLeft" size={20} />
        {attentionCount > 0 && (
          <span
            className="thread-attention-count"
            aria-label={
              isEn
                ? `${attentionCount} other sessions need attention`
                : `其他会话待处理 ${attentionCount} 个`
            }
          >
            {attentionCount > 99 ? '99+' : attentionCount}
          </span>
        )}
      </button>
      {session && (
        <div className="thread-head-identity">
          <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" />
          <div className="thread-head-copy">
            <h2 data-testid="thread-title" title={title}>
              <span
                role="button"
                tabIndex={0}
                aria-haspopup="dialog"
                aria-expanded={menuOpen}
                onClick={(event) => onMenu(event.currentTarget)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onMenu(event.currentTarget);
                  }
                }}
              >
                {title}
              </span>
            </h2>
            <div className="thread-head-meta">
              {alert ? (
                <button
                  className="thread-alert"
                  type="button"
                  data-testid="thread-alert"
                  onClick={(event) => {
                    if (pending && !disconnected) onJumpToPending();
                    else onMenu(event.currentTarget);
                  }}
                >
                  {status}
                  <Icon name="chevronRight" size={11} />
                </button>
              ) : (
                status
              )}
              {compactPlugins && (
                <PluginSlot name="session.header.compact" context={{ session, isEn }} />
              )}
              {(showDevice || session.device) && <DeviceBadge device={session.device} />}
              {density === 'full' && session.pierMcp && (
                <CollaborationBadge access={session.pierMcp} />
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
