import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent, SessionContentMatch, SessionContentMatchRange } from '@ai-pier/core';
import { formatRelativeTime, type PierLocale } from '../primitives/shared.ts';
import { useSidebarContentSearch } from './useSidebarContentSearch.ts';
import type { PierSessionSidebarClient } from './types.ts';

const INITIAL_VISIBLE_MATCHES = 15;

/**
 * Pure React text highlighter that slices `snippet` by UTF-16 `matchRanges`
 * and wraps hits in `<mark>` elements using pure React text nodes.
 */
export function HighlightedSnippet({
  snippet,
  matchRanges,
}: {
  snippet: string;
  matchRanges: readonly SessionContentMatchRange[];
}) {
  if (!snippet) return null;
  if (!matchRanges.length) return <>{snippet}</>;

  const clamped = matchRanges
    .map((range) => ({
      start: Math.max(0, Math.min(snippet.length, range.start)),
      end: Math.max(0, Math.min(snippet.length, range.end)),
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (!clamped.length) return <>{snippet}</>;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let keyIdx = 0;
  for (const range of clamped) {
    const start = Math.max(cursor, range.start);
    if (start >= range.end) continue;
    if (start > cursor) {
      nodes.push(<Fragment key={`t-${keyIdx++}`}>{snippet.slice(cursor, start)}</Fragment>);
    }
    nodes.push(
      <mark key={`m-${keyIdx++}`} className="pier-search-mark">
        {snippet.slice(start, range.end)}
      </mark>,
    );
    cursor = range.end;
  }
  if (cursor < snippet.length) {
    nodes.push(<Fragment key={`t-${keyIdx++}`}>{snippet.slice(cursor)}</Fragment>);
  }
  return <>{nodes}</>;
}

const SidebarContentMatchRow = memo(function SidebarContentMatchRow({
  match,
  locale,
  onSelectMatch,
}: {
  match: SessionContentMatch;
  locale: PierLocale;
  onSelectMatch(match: SessionContentMatch): void;
}) {
  const isEn = locale === 'en';
  const roleLabel = match.role === 'user' ? (isEn ? 'You' : '输入') : isEn ? 'Reply' : '输出';
  const timeLabel = formatRelativeTime(match.matchedAt, locale);
  return (
    <button
      type="button"
      className="sidebar-content-match"
      data-testid="sidebar-content-match"
      data-match-session-id={match.sessionId}
      data-match-message-id={match.messageId}
      onClick={() => onSelectMatch(match)}
    >
      <span className="sidebar-content-match-top">
        <span className="sidebar-content-match-role" data-role={match.role}>
          {roleLabel}
        </span>
        <span className="sidebar-content-match-title">
          {match.sessionTitle || (isEn ? 'Untitled session' : '未命名会话')}
        </span>
        {timeLabel && <span className="sidebar-content-match-time">{timeLabel}</span>}
      </span>
      <span className="sidebar-content-match-snippet">
        <HighlightedSnippet snippet={match.snippet} matchRanges={match.matchRanges} />
      </span>
    </button>
  );
});

/**
 * Isolated full-text content search section. Owns its own async search hook so
 * loading/result transitions never re-render the outer `PierSessionSidebar` tree.
 */
export const SidebarContentMatches = memo(function SidebarContentMatches({
  client,
  query,
  agent,
  device,
  locale,
  onSelectMatch,
  onSuppressEmptyChange,
}: {
  client: PierSessionSidebarClient;
  query: string;
  agent: Agent;
  device: string;
  locale: PierLocale;
  onSelectMatch(match: SessionContentMatch): void;
  onSuppressEmptyChange?(suppress: boolean): void;
}) {
  const { matches, loading, indexStatus } = useSidebarContentSearch({
    client,
    query,
    agent,
    device,
  });
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [query, agent, device]);

  const shouldSuppressEmpty = loading || matches.length > 0;
  const prevSuppressRef = useRef(false);
  useEffect(() => {
    if (prevSuppressRef.current !== shouldSuppressEmpty) {
      prevSuppressRef.current = shouldSuppressEmpty;
      onSuppressEmptyChange?.(shouldSuppressEmpty);
    }
  }, [shouldSuppressEmpty, onSuppressEmptyChange]);

  useEffect(
    () => () => {
      if (prevSuppressRef.current) {
        prevSuppressRef.current = false;
        onSuppressEmptyChange?.(false);
      }
    },
    [onSuppressEmptyChange],
  );

  const showIndexing = Boolean(indexStatus?.indexing);
  if (!loading && matches.length === 0 && !showIndexing) return null;

  const isEn = locale === 'en';
  const heading = isEn ? 'Message Matches' : '聊天内容命中';
  const visibleMatches = expanded ? matches : matches.slice(0, INITIAL_VISIBLE_MATCHES);
  const hiddenCount = matches.length - visibleMatches.length;

  return (
    <section
      className="sidebar-content-matches"
      data-testid="sidebar-content-matches"
      aria-label={heading}
    >
      <div className="sidebar-content-matches-head">
        <span>{heading}</span>
        {matches.length > 0 && <small className="session-group-count">{matches.length}</small>}
      </div>
      {showIndexing && indexStatus && (
        <p className="sidebar-content-indexing" data-testid="sidebar-content-indexing">
          {isEn
            ? `Indexing history ${indexStatus.indexedSessions}/${indexStatus.totalSessions}…`
            : `正在索引历史对话 ${indexStatus.indexedSessions}/${indexStatus.totalSessions}…`}
        </p>
      )}
      {loading && matches.length === 0 ? (
        <p className="sidebar-content-loading" role="status">
          {isEn ? 'Searching messages…' : '正在检索对话内容…'}
        </p>
      ) : (
        <div className="sidebar-content-matches-list" role="list">
          {visibleMatches.map((match) => (
            <SidebarContentMatchRow
              key={`${match.sessionId}:${match.messageId}`}
              match={match}
              locale={locale}
              onSelectMatch={onSelectMatch}
            />
          ))}
          {hiddenCount > 0 && (
            <button
              type="button"
              className="sidebar-content-show-more"
              data-testid="sidebar-content-show-more"
              onClick={() => setExpanded(true)}
            >
              {isEn ? `Show ${hiddenCount} more matches` : `显示其余 ${hiddenCount} 条命中`}
            </button>
          )}
        </div>
      )}
    </section>
  );
});
