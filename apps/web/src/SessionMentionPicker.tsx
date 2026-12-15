import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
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
import {
  sessionMentionLimits,
  type MatterWorkspaceSnapshot,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import { AgentLogo } from './AgentLogo.tsx';
import { centerDeviceLabel, centerDeviceName } from './DeviceBadge.tsx';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { agentName } from './environment.ts';
import { isRunningSession, projectBasename } from './orchestration.ts';

export interface ActiveMentionRange {
  start: number;
  end: number;
  query: string;
}

const PRE_AT_ALLOWED = /^[\s，。！？、；：（）()【】[\]「」《》“”"'.,!?;:\-/]$/;

export function findActiveMentionQuery(text: string, caret: number): ActiveMentionRange | null {
  if (caret <= 0 || caret > text.length) return null;
  const maxLookback = 48;
  const floor = Math.max(0, caret - maxLookback);
  for (let i = caret - 1; i >= floor; i--) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r' || /\s/.test(ch)) return null;
    if (ch === '@') {
      if (i > 0 && !PRE_AT_ALLOWED.test(text[i - 1])) return null;
      const query = text.slice(i + 1, caret);
      return { start: i, end: caret, query };
    }
  }
  return null;
}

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

function sharedPrefixLength(a: string, b: string): number {
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  const limit = Math.min(la.length, lb.length);
  let n = 0;
  while (n < limit && la[n] === lb[n]) n++;
  return n;
}

function resolveMatterScope(
  workspace: MatterWorkspaceSnapshot | undefined,
  currentMatterId: string | undefined,
  excludeSessionId: string | undefined,
) {
  const matterById = new Map((workspace?.matters ?? []).map((m) => [m.id, m]));
  const bindingBySession = new Map((workspace?.bindings ?? []).map((b) => [b.sessionId, b]));
  const anchorMatterId =
    currentMatterId ||
    (excludeSessionId ? bindingBySession.get(excludeSessionId)?.matterId : undefined);
  const treeMatterIds = new Set<string>();
  if (anchorMatterId && matterById.has(anchorMatterId)) {
    // Walk up to root of this matter tree, then collect the whole tree.
    let rootId = anchorMatterId;
    const seen = new Set<string>([rootId]);
    while (true) {
      const parentId = matterById.get(rootId)?.parentId;
      if (!parentId || !matterById.has(parentId) || seen.has(parentId)) break;
      seen.add(parentId);
      rootId = parentId;
    }
    const childrenByParent = new Map<string, string[]>();
    for (const m of matterById.values()) {
      if (!m.parentId) continue;
      const list = childrenByParent.get(m.parentId) ?? [];
      list.push(m.id);
      childrenByParent.set(m.parentId, list);
    }
    const queue = [rootId];
    while (queue.length) {
      const cur = queue.shift()!;
      if (treeMatterIds.has(cur)) continue;
      treeMatterIds.add(cur);
      for (const child of childrenByParent.get(cur) ?? []) queue.push(child);
    }
  }
  return { matterById, bindingBySession, anchorMatterId, treeMatterIds };
}

export function rankMentionCandidates(
  sessions: readonly Session[],
  context: {
    query: string;
    excludeSessionId?: string;
    currentTitle?: string;
    currentCwd?: string;
    currentDeviceId?: string;
    selectedIds?: ReadonlySet<string>;
    mattersWorkspace?: MatterWorkspaceSnapshot;
    currentMatterId?: string;
  },
): Session[] {
  const needle = context.query.trim().toLowerCase();
  const scored: Array<{ session: Session; score: number }> = [];
  const { matterById, bindingBySession, anchorMatterId, treeMatterIds } = resolveMatterScope(
    context.mattersWorkspace,
    context.currentMatterId,
    context.excludeSessionId,
  );

  for (const s of sessions) {
    if (s.id === context.excludeSessionId) continue;
    const title = s.title || '未命名会话';
    const deviceLabel = s.device?.name ?? centerDeviceName;
    const runtimeLabel = agentName(s.agent, s.agentLabel);
    const binding = bindingBySession.get(s.id);
    const matterTitle = binding ? (matterById.get(binding.matterId)?.title ?? '') : '';

    if (needle) {
      const hit = [title, s.cwd, s.id, deviceLabel, runtimeLabel, matterTitle].some((f) =>
        f.toLowerCase().includes(needle),
      );
      if (!hit) continue;
    }

    let score = 0;
    if (needle) {
      const lowerTitle = title.toLowerCase();
      if (lowerTitle.startsWith(needle)) score += 90;
      else if (lowerTitle.includes(needle)) score += 60;
      else score += 20;
    }
    if (anchorMatterId && binding) {
      if (binding.matterId === anchorMatterId) score += 120;
      else if (treeMatterIds.has(binding.matterId)) score += 75;
    }
    if (context.currentTitle && sharedPrefixLength(context.currentTitle, title) >= 3) {
      score += 65;
    }
    if (context.currentCwd && s.cwd && s.cwd === context.currentCwd) {
      score += 35;
    }
    if (isRunningSession(s)) score += 22;
    if ((s.device?.id ?? '') === (context.currentDeviceId ?? '')) score += 12;
    if (s.pierMcp) score += 8;
    if (context.selectedIds?.has(s.id)) score -= 40;

    scored.push({ session: s, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.session.updatedAt.localeCompare(a.session.updatedAt);
  });

  return scored.slice(0, 12).map((item) => item.session);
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
  open,
  anchorRef,
  sessions,
  query,
  searchable = false,
  onQueryChange,
  excludeSessionId,
  currentTitle,
  currentCwd,
  receiverDeviceId,
  mattersWorkspace,
  currentMatterId,
  selectedIds,
  highlightedIndex,
  onHighlightChange,
  onPick,
  onClose,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  sessions: readonly Session[];
  query: string;
  searchable?: boolean;
  onQueryChange?(next: string): void;
  excludeSessionId?: string;
  currentTitle?: string;
  currentCwd?: string;
  receiverDeviceId?: string;
  mattersWorkspace?: MatterWorkspaceSnapshot;
  currentMatterId?: string;
  selectedIds: ReadonlySet<string>;
  highlightedIndex: number;
  onHighlightChange(next: number): void;
  onPick(session: Session): void;
  onClose(): void;
}) {
  const { locale, isEn } = useLocale();
  const centerLabel = centerDeviceLabel(locale);
  const searchRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [localSearch, setLocalSearch] = useState('');
  const effectiveQuery = searchable ? localSearch : query;

  useEffect(() => {
    if (!open) {
      setLocalSearch('');
      return;
    }
    if (searchable && matchMedia('(pointer:fine)').matches) {
      setTimeout(() => searchRef.current?.focus(), 0);
    }
  }, [open, searchable]);

  const matterScope = useMemo(
    () => resolveMatterScope(mattersWorkspace, currentMatterId, excludeSessionId),
    [mattersWorkspace, currentMatterId, excludeSessionId],
  );

  const candidates = useMemo(
    () =>
      rankMentionCandidates(sessions, {
        query: effectiveQuery,
        excludeSessionId,
        currentTitle,
        currentCwd,
        currentDeviceId: receiverDeviceId,
        selectedIds,
        mattersWorkspace,
        currentMatterId,
      }),
    [
      sessions,
      effectiveQuery,
      excludeSessionId,
      currentTitle,
      currentCwd,
      receiverDeviceId,
      selectedIds,
      mattersWorkspace,
      currentMatterId,
    ],
  );

  const clampedIndex = candidates.length
    ? Math.max(0, Math.min(highlightedIndex, candidates.length - 1))
    : 0;

  useEffect(() => {
    if (!open) return;
    itemRefs.current[clampedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, clampedIndex]);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange(next) {
      if (!next) onClose();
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
            onClick={onClose}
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
              value={localSearch}
              placeholder={
                isEn ? 'Search session title, project, or device…' : '搜索会话标题、项目或设备…'
              }
              aria-label={isEn ? 'Search sessions to mention' : '搜索要提及的会话'}
              onChange={(event) => {
                setLocalSearch(event.target.value);
                onQueryChange?.(event.target.value);
                onHighlightChange(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' && candidates.length) {
                  event.preventDefault();
                  onHighlightChange((clampedIndex + 1) % candidates.length);
                } else if (event.key === 'ArrowUp' && candidates.length) {
                  event.preventDefault();
                  onHighlightChange((clampedIndex - 1 + candidates.length) % candidates.length);
                } else if (event.key === 'Enter' && candidates[clampedIndex]) {
                  event.preventDefault();
                  onPick(candidates[clampedIndex]);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onClose();
                }
              }}
            />
          </div>
        )}

        <div className="mention-popover-list">
          {!candidates.length ? (
            <p className="mention-popover-empty">
              {effectiveQuery
                ? isEn
                  ? `No sessions matching "${effectiveQuery}"`
                  : `未找到匹配「${effectiveQuery}」的会话`
                : isEn
                  ? 'No other sessions available to mention'
                  : '暂无可提及的其他会话'}
            </p>
          ) : (
            candidates.map((session, index) => {
              const isSelected = selectedIds.has(session.id);
              const isHighlighted = index === clampedIndex;
              const binding = matterScope.bindingBySession.get(session.id);
              const matter = binding ? matterScope.matterById.get(binding.matterId) : undefined;
              const inSameMatter =
                !!matter &&
                !!matterScope.anchorMatterId &&
                matter.id === matterScope.anchorMatterId;
              return (
                <button
                  key={session.id}
                  ref={(el) => {
                    itemRefs.current[index] = el;
                  }}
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
                  onMouseEnter={() => onHighlightChange(index)}
                  onClick={() => onPick(session)}
                >
                  <AgentLogo
                    agent={session.agent}
                    label={session.agentLabel}
                    size="sm"
                    decorative
                  />
                  <span className="mention-option-copy">
                    <span className="mention-option-top">
                      <strong>{session.title || (isEn ? 'Untitled Session' : '未命名会话')}</strong>
                      {matter && (
                        <span
                          className={
                            'mention-matter-badge' + (inSameMatter ? ' is-same-matter' : '')
                          }
                        >
                          {inSameMatter ? (isEn ? 'Same Matter' : '同事项') : matter.title}
                          {binding?.role === 'coordinator' ? (isEn ? ' · Lead' : ' · 主控') : ''}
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
                    <span className="mention-option-check">
                      <Icon name="check" size={13} />
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </FloatingPortal>
  );
}
