import { Fragment } from 'react';
import type { Session } from '@ai-pier/core';
import type { MentionRanks } from '@ai-pier/core/plugin';
import { AgentLogo } from '../AgentLogo.tsx';
import { Icon } from '../Icon.tsx';
import type { visibleMentions } from '../mention-candidates.ts';
import { projectBasename } from '../orchestration.ts';

type VisibleGroups = ReturnType<typeof visibleMentions>['groups'];

export interface ForwardSessionListProps {
  groups: VisibleGroups;
  query: string;
  searching: boolean;
  sending: boolean;
  selectedId: string | null;
  sourceSessionId?: string;
  ranks?: MentionRanks;
  centerLabel: string;
  isEn: boolean;
  onToggleGroup(id: string): void;
  onSelectSession(session: Session): void;
}

export function ForwardSessionList({
  groups,
  query,
  searching,
  sending,
  selectedId,
  sourceSessionId,
  ranks,
  centerLabel,
  isEn,
  onToggleGroup,
  onSelectSession,
}: ForwardSessionListProps) {
  return (
    <div
      className="fwd-session-list"
      role="listbox"
      aria-label={isEn ? 'Target sessions' : '目标会话列表'}
      data-testid="forward-session-list"
    >
      {!groups.length ? (
        <p className="fwd-empty">
          {query
            ? isEn
              ? `No sessions matching "${query}"`
              : `未找到匹配「${query}」的会话`
            : isEn
              ? 'No sessions available'
              : '暂无可转发的会话'}
        </p>
      ) : (
        groups.map(({ group, expanded, count, sessions: groupSessions }) => (
          <Fragment key={group?.id ?? 'default'}>
            {group && (
              <button
                type="button"
                className="mention-group-heading fwd-group-heading"
                data-testid="forward-group"
                aria-expanded={expanded}
                disabled={searching}
                onClick={() => onToggleGroup(group.id)}
              >
                {!searching && <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={13} />}
                <span className="mention-group-label">{group.label}</span>
                {group.badge && <span className="mention-group-badge">{group.badge}</span>}
                <span className="mention-group-count">{count}</span>
              </button>
            )}
            {groupSessions.map((session) => {
              const isSelected = session.id === selectedId;
              const isCurrent = session.id === sourceSessionId;
              const rank = ranks?.get(session.id);
              return (
                <button
                  key={session.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={sending}
                  data-testid="forward-session-option"
                  data-session-id={session.id}
                  className={'fwd-session-option' + (isSelected ? ' is-selected' : '')}
                  onClick={() => onSelectSession(session)}
                >
                  <AgentLogo
                    agent={session.agent}
                    label={session.agentLabel}
                    size="sm"
                    decorative
                  />
                  <span className="fwd-option-copy">
                    <span className="fwd-option-top">
                      <strong>{session.title || (isEn ? 'Untitled Session' : '未命名会话')}</strong>
                      {rank?.label && (
                        <span className="mention-plugin-badge" data-highlight={rank.highlight}>
                          {rank.label}
                        </span>
                      )}
                      {isCurrent && (
                        <span className="fwd-current-badge">
                          {isEn ? 'Current session' : '当前会话'}
                        </span>
                      )}
                    </span>
                    <small>
                      {session.device?.name ?? centerLabel}
                      {session.cwd ? ` · ${projectBasename(session.cwd)}` : ''}
                      {session.pierMcp ? (isEn ? ' · Collab' : ' · 可协作') : ''}
                    </small>
                  </span>
                  {isSelected && (
                    <span className="fwd-option-check" aria-hidden="true">
                      <Icon name="check" size={14} />
                    </span>
                  )}
                </button>
              );
            })}
          </Fragment>
        ))
      )}
    </div>
  );
}
