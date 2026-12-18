import { Fragment, useEffect, useRef } from 'react';
import type { Session } from '@ai-pier/core';
import type { MentionRanks } from '@ai-pier/core/plugin';
import { formatRuntimeLabel, shortPath, type PierLocale } from '../primitives/shared.ts';
import type { VisibleMentionGroup } from './mention-groups.ts';

export function ComposerMentionPopover({
  open,
  candidates,
  groups,
  ranks,
  searching = false,
  selectedIds,
  highlightedIndex,
  loading,
  query,
  locale = 'zh',
  onToggleGroup,
  onHighlight,
  onPick,
  onClose,
}: {
  open: boolean;
  candidates: readonly Session[];
  groups?: readonly VisibleMentionGroup[];
  ranks?: MentionRanks;
  searching?: boolean;
  selectedIds: ReadonlySet<string>;
  highlightedIndex: number;
  loading: boolean;
  query: string;
  locale?: PierLocale;
  onToggleGroup?: (groupId: string) => void;
  onHighlight: (index: number) => void;
  onPick: (session: Session) => void;
  onClose: () => void;
}) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isEn = locale === 'en';
  const clamped = candidates.length
    ? Math.max(0, Math.min(highlightedIndex, candidates.length - 1))
    : 0;

  useEffect(() => {
    if (!open) return;
    itemRefs.current[clamped]?.scrollIntoView({ block: 'nearest' });
  }, [open, clamped]);

  if (!open) return null;

  const activeGroups: readonly VisibleMentionGroup[] =
    groups && groups.length > 0
      ? groups
      : candidates.length > 0
        ? [{ expanded: true, count: candidates.length, sessions: [...candidates] }]
        : [];
  const hasEmptyState = activeGroups.length === 0;

  let optionCursor = 0;

  return (
    <div
      className="pier-mention-popover"
      role="listbox"
      aria-label={isEn ? 'Mention session' : '引用同工作区会话'}
      data-testid="pier-embed-mention-popover"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="pier-mention-popover-head">
        <span>{isEn ? 'Mention Session (@)' : '提及会话（@）'}</span>
        <button
          type="button"
          className="pier-icon-btn"
          aria-label={isEn ? 'Close' : '关闭'}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="pier-mention-popover-list">
        {loading && hasEmptyState ? (
          <div className="pier-empty-note">{isEn ? 'Loading sessions…' : '正在读取会话列表…'}</div>
        ) : hasEmptyState ? (
          <div className="pier-empty-note">
            {query
              ? isEn
                ? `No sessions matching "${query}"`
                : `未找到匹配「${query}」的会话`
              : isEn
                ? 'No other sessions available'
                : '暂无可引用的其他会话'}
          </div>
        ) : (
          activeGroups.map(({ group, expanded, count, sessions }) => (
            <Fragment key={group?.id ?? '__flat__'}>
              {group && (
                <button
                  type="button"
                  className="mention-group-heading"
                  data-testid="pier-embed-mention-group"
                  data-group-id={group.id}
                  title={group.label}
                  aria-expanded={expanded}
                  disabled={searching || !onToggleGroup}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onToggleGroup?.(group.id)}
                >
                  {!searching && onToggleGroup && (
                    <span className="mention-group-chevron" aria-hidden="true">
                      {expanded ? '▾' : '▸'}
                    </span>
                  )}
                  <span className="mention-group-label">{group.label}</span>
                  {group.badge && <span className="mention-group-badge">{group.badge}</span>}
                  <span className="mention-group-count">{count}</span>
                </button>
              )}
              {sessions.map((session) => {
                const idx = optionCursor++;
                const selected = selectedIds.has(session.id);
                const active = idx === clamped;
                const rank = ranks?.get(session.id);
                return (
                  <button
                    key={session.id}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-testid="pier-embed-mention-option"
                    data-session-id={session.id}
                    className={
                      'pier-mention-option' +
                      (active ? ' is-highlighted' : '') +
                      (selected ? ' is-selected' : '')
                    }
                    onMouseEnter={() => onHighlight(idx)}
                    onClick={() => onPick(session)}
                  >
                    <span className="pier-mention-option-top">
                      <strong>{session.title || session.id}</strong>
                      <span className="pier-mention-option-badges">
                        {rank?.label && (
                          <span className="mention-plugin-badge" data-highlight={rank.highlight}>
                            {rank.label}
                          </span>
                        )}
                        <span className="pier-pill">
                          {formatRuntimeLabel(session.agent, session.agentLabel)}
                        </span>
                      </span>
                    </span>
                    <span className="pier-mention-option-meta">
                      <span>{session.device?.name || (isEn ? 'Local' : '本机')}</span>
                      {session.cwd && <span>{shortPath(session.cwd)}</span>}
                      {selected && <span>{isEn ? 'Selected' : '已选'}</span>}
                    </span>
                  </button>
                );
              })}
            </Fragment>
          ))
        )}
      </div>
    </div>
  );
}
