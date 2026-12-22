import { Fragment, memo, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { MentionRank } from '@ai-pier/core/plugin';
import type { ActiveMentionRange } from './mention-candidates.ts';
import type { useMentionPicker } from './useMentionPicker.ts';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  size,
  useDismiss,
  useFloating,
  useInteractions,
} from '@floating-ui/react';
import { sessionMentionLimits, type Session, type SessionMention } from '@ai-pier/core';
import { focusInputIfDesktop, shouldAutoFocusInput } from '@ai-pier/react';
import { AgentLogo } from './AgentLogo.tsx';
import { centerDeviceLabel, centerDeviceName } from './DeviceBadge.tsx';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { projectBasename } from './orchestration.ts';

export function cleanMentionTitle(raw: string): string {
  return (raw || '未命名会话')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, sessionMentionLimits.titleChars);
}

export function insertMentionIntoText(
  text: string,
  range: ActiveMentionRange | null,
  caret: number,
  title: string,
): { nextText: string; nextCaret: number } {
  const token = `@${cleanMentionTitle(title)} `;
  if (range) {
    const before = text.slice(0, range.start);
    const after = text.slice(range.end);
    return {
      nextText: before + token + after,
      nextCaret: before.length + token.length,
    };
  }
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const after = text.slice(safeCaret);
  const spacer = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  return {
    nextText: before + spacer + token + after,
    nextCaret: before.length + spacer.length + token.length,
  };
}

export function sessionToMention(session: Session): SessionMention {
  return {
    sessionId: session.id,
    title: cleanMentionTitle(session.title || session.id),
    agent: session.agent,
    deviceName: session.device?.name ?? centerDeviceName,
    ...(session.cwd && { cwd: session.cwd }),
    mode: 'auto',
  };
}

export function SessionMentionChips({
  mentions,
  sessionsById,
  disabled = false,
  onRemove,
  onPreview,
}: {
  mentions: readonly SessionMention[];
  sessionsById?: ReadonlyMap<string, Session>;
  disabled?: boolean;
  onRemove(sessionId: string): void;
  onPreview?(sessionId: string): void;
}) {
  if (!mentions.length) return null;
  return (
    <div
      className="mention-chips"
      role="list"
      aria-label="已提及的会话"
      data-testid="mention-chips"
    >
      {mentions.map((item) => {
        const live = sessionsById?.get(item.sessionId);
        const title = item.title || live?.title || item.sessionId;
        const agent = item.agent ?? live?.agent;

        return (
          <div
            key={item.sessionId}
            role="listitem"
            className="mention-chip"
            data-testid="draft-mention-chip"
            data-session-id={item.sessionId}
          >
            {onPreview ? (
              <button
                type="button"
                className="mention-chip-main"
                title={`预览「${title}」`}
                onClick={() => onPreview(item.sessionId)}
              >
                {agent ? (
                  <AgentLogo agent={agent} size="sm" decorative />
                ) : (
                  <Icon name="atSign" size={12} />
                )}
                <span className="mention-chip-title">@{title}</span>
              </button>
            ) : (
              <span className="mention-chip-main">
                {agent ? (
                  <AgentLogo agent={agent} size="sm" decorative />
                ) : (
                  <Icon name="atSign" size={12} />
                )}
                <span className="mention-chip-title">@{title}</span>
              </span>
            )}
            <button
              type="button"
              className="mention-chip-remove"
              disabled={disabled}
              aria-label={`移除提及 ${title}`}
              onClick={() => onRemove(item.sessionId)}
            >
              <Icon name="close" size={11} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function SessionMentionPopover({
  anchorRef,
  picker,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  picker: ReturnType<typeof useMentionPicker>['popover'];
}) {
  const {
    open,
    query,
    searching,
    searchable,
    search,
    groups,
    selectedIds,
    ranks,
    toggleGroup,
    activeId,
    index,
    setHighlight,
    pick,
    close,
    handleKey,
  } = picker;
  const { isEn } = useLocale();
  const searchRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || !searchable || !shouldAutoFocusInput()) return;
    const timer = setTimeout(() => focusInputIfDesktop(searchRef.current), 0);
    return () => clearTimeout(timer);
  }, [open, searchable]);

  useLayoutEffect(() => {
    if (!open) return;
    if (index === 0 && listRef.current) listRef.current.scrollTop = 0;
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open, activeId, index, query]);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange(next) {
      if (!next) close();
    },
    elements: { reference: anchorRef.current },
    strategy: 'fixed',
    placement: 'top-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ availableHeight, availableWidth, elements }) {
          elements.floating.style.width = `${Math.min(400, availableWidth)}px`;
          elements.floating.style.setProperty('--mention-max-h', `${availableHeight}px`);
        },
      }),
    ],
  });

  const dismiss = useDismiss(context);
  const { getFloatingProps } = useInteractions([dismiss]);

  if (!open) return null;

  return (
    <FloatingPortal root={anchorRef.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}>
      <div
        ref={refs.setFloating}
        style={floatingStyles}
        className="mention-popover"
        role="listbox"
        aria-label={isEn ? 'Mention session' : '提及会话'}
        data-testid="mention-popover"
        onMouseDown={(event) => {
          if (!searchable) event.preventDefault();
        }}
        {...getFloatingProps()}
      >
        <div className="mention-popover-head">
          <span className="mention-popover-title">
            <Icon name="atSign" size={12} />
            <span>{isEn ? 'Mention Session' : '提及会话'}</span>
          </span>
          <button
            type="button"
            className="dir-close-btn"
            aria-label={isEn ? 'Close mention list' : '关闭提及列表'}
            onClick={close}
          >
            <Icon name="close" size={12} />
          </button>
        </div>

        {searchable && (
          <div className="mention-popover-search">
            <Icon name="search" size={13} />
            <input
              ref={searchRef}
              type="search"
              value={query}
              placeholder={
                isEn ? 'Search session title, project, or device…' : '搜索会话标题、项目或设备…'
              }
              aria-label={isEn ? 'Search sessions to mention' : '搜索要提及的会话'}
              onChange={(event) => search(event.target.value)}
              onKeyDown={(event) => handleKey(event.nativeEvent)}
            />
          </div>
        )}

        <div className="mention-popover-list" ref={listRef}>
          {!groups.length ? (
            <p className="mention-popover-empty">
              {query
                ? isEn
                  ? `No sessions matching "${query}"`
                  : `未找到匹配「${query}」的会话`
                : isEn
                  ? 'No other sessions available to mention'
                  : '暂无可提及的其他会话'}
            </p>
          ) : (
            groups.map(({ group, expanded, count, sessions }) => (
              <Fragment key={group?.id ?? ''}>
                {group && (
                  <button
                    type="button"
                    className="mention-group-heading"
                    data-testid="mention-group"
                    title={group.label}
                    aria-expanded={expanded}
                    disabled={searching}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => toggleGroup(group.id)}
                  >
                    {!searching && (
                      <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={13} />
                    )}
                    <span className="mention-group-label">{group.label}</span>
                    {group.badge && <span className="mention-group-badge">{group.badge}</span>}
                    <span className="mention-group-count">{count}</span>
                  </button>
                )}
                {sessions.map((session) => {
                  const isSelected = selectedIds.has(session.id);
                  const isHighlighted = session.id === activeId;
                  const rank = ranks?.get(session.id);
                  return (
                    <button
                      key={session.id}
                      ref={isHighlighted ? activeRef : undefined}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-testid="mention-option"
                      data-session-id={session.id}
                      className={
                        'mention-option' +
                        (isHighlighted ? ' is-highlighted' : '') +
                        (isSelected ? ' is-selected' : '')
                      }
                      onMouseMove={() => {
                        if (!isHighlighted) setHighlight(session.id);
                      }}
                      onClick={() => pick(session)}
                    >
                      <MentionOptionContent session={session} rank={rank} />
                      {isSelected && (
                        <span className="mention-option-check">
                          <Icon name="check" size={13} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </Fragment>
            ))
          )}
        </div>
      </div>
    </FloatingPortal>
  );
}

// Moving the highlight does not change a session's logo, title or metadata.
const MentionOptionContent = memo(function MentionOptionContent({
  session,
  rank,
}: {
  session: Session;
  rank?: MentionRank;
}) {
  const { locale, isEn } = useLocale();
  const centerLabel = centerDeviceLabel(locale);
  return (
    <>
      <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" decorative />
      <span className="mention-option-copy">
        <span className="mention-option-top">
          <strong>{session.title || (isEn ? 'Untitled Session' : '未命名会话')}</strong>
          {rank?.label && (
            <span className="mention-plugin-badge" data-highlight={rank.highlight}>
              {rank.label}
            </span>
          )}
        </span>
        <small>
          {session.device?.name ?? centerLabel}
          {session.cwd ? ` · ${projectBasename(session.cwd)}` : ''}
          {session.pierMcp ? (isEn ? ' · Collab' : ' · 可协作') : ''}
        </small>
      </span>
    </>
  );
});
