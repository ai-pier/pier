import { useMemo, useState } from 'react';
import { projectSessionActivity, type Session } from '@ai-pier/core';
import { AgentLogo } from '../AgentLogo.tsx';
import { Icon } from '../Icon.tsx';
import { useLocale } from '../i18n.tsx';
import { formatRelativeActivity } from './formatPromptTime.ts';

export interface RecentSessionsListProps {
  sessions: readonly Session[];
  currentSessionId: string;
  onSelectSession(sessionId: string): void;
}

function sessionActivityRankTime(session: Session): number {
  const candidates = [session.updatedAt, session.activity?.since];
  for (const iso of candidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function activityDotTone(session: Session): 'running' | 'attention' | 'danger' | 'idle' {
  const state = projectSessionActivity({ activity: session.activity }).state;
  if (state === 'running') return 'running';
  if (state === 'waiting-approval' || state === 'waiting-input') return 'attention';
  if (state === 'failed' || state === 'interrupted') return 'danger';
  return 'idle';
}

function activityShortLabel(session: Session, isEn: boolean): string {
  const state = projectSessionActivity({ activity: session.activity }).state;
  switch (state) {
    case 'running':
      return isEn ? 'Running' : '执行中';
    case 'waiting-approval':
    case 'waiting-input':
      return isEn ? 'Needs input' : '待确认';
    case 'failed':
      return isEn ? 'Failed' : '已失败';
    case 'interrupted':
      return isEn ? 'Stopped' : '已中断';
    default:
      return isEn ? 'Idle' : '空闲';
  }
}

export function RecentSessionsList({
  sessions,
  currentSessionId,
  onSelectSession,
}: RecentSessionsListProps) {
  const { isEn } = useLocale();
  const [query, setQuery] = useState('');

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    const visible = sessions.filter((s) => {
      if (s.archived) return false;
      if (!q) return true;
      const haystack = [s.title, s.cwd, s.device?.name, s.agentLabel, s.agent]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
    return [...visible].sort((a, b) => {
      if (a.id === currentSessionId && b.id !== currentSessionId) return -1;
      if (b.id === currentSessionId && a.id !== currentSessionId) return 1;
      return sessionActivityRankTime(b) - sessionActivityRankTime(a);
    });
  }, [sessions, currentSessionId, query]);

  return (
    <div className="cnav-sessions-panel" data-testid="navigator-recent-sessions">
      <div className="cnav-toolbar">
        <div className="cnav-search-box">
          <Icon name="search" size={14} />
          <input
            type="search"
            className="cnav-search-input"
            data-testid="navigator-session-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? 'Search recent sessions...' : '搜索会话名或工作目录...'}
            aria-label={isEn ? 'Search recent sessions' : '搜索最近会话'}
          />
          {query && (
            <button
              type="button"
              className="cnav-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => setQuery('')}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div className="cnav-submeta">
        <span className="cnav-submeta-hint">
          {isEn ? 'Sorted by recent activity · Switch directly' : '按最近活跃排序 · 无需退回侧边栏'}
        </span>
      </div>

      <nav className="cnav-session-list" aria-label={isEn ? 'Recent sessions' : '最近会话'}>
        {!sorted.length ? (
          <p className="cnav-empty">{isEn ? 'No matching sessions.' : '没有找到匹配的会话。'}</p>
        ) : (
          sorted.slice(0, 60).map((session) => {
            const isCurrent = session.id === currentSessionId;
            const tone = activityDotTone(session);
            const relTime = formatRelativeActivity(session.updatedAt, isEn);
            const shortCwd = session.cwd
              ? session.cwd.split('/').filter(Boolean).slice(-2).join('/')
              : '';
            return (
              <button
                type="button"
                key={session.id}
                className="cnav-session-card"
                data-session-id={session.id}
                data-current={isCurrent || undefined}
                onClick={() => onSelectSession(session.id)}
              >
                <div className="cnav-session-head">
                  <div className="cnav-session-title-row">
                    <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" />
                    <strong className="cnav-session-title">
                      {session.title || (isEn ? 'Untitled session' : '未命名会话')}
                    </strong>
                    {isCurrent && (
                      <em className="cnav-current-pill">{isEn ? 'Current' : '当前'}</em>
                    )}
                  </div>
                  {relTime && <time className="cnav-prompt-time">{relTime}</time>}
                </div>
                <div className="cnav-session-meta">
                  <span className="cnav-status-pill" data-tone={tone}>
                    <i aria-hidden="true" />
                    {activityShortLabel(session, isEn)}
                  </span>
                  {session.device?.name && (
                    <span className="cnav-session-sub">{session.device.name}</span>
                  )}
                  {shortCwd && <span className="cnav-session-sub">{shortCwd}</span>}
                </div>
              </button>
            );
          })
        )}
      </nav>
    </div>
  );
}
