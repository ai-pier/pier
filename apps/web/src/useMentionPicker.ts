import { useEffect, useMemo, useState } from 'react';
import { sessionMentionLimits, type Session, type SessionMention } from '@ai-pier/core';
import { centerDeviceName } from './DeviceBadge.tsx';
import { useLocale } from './i18n.tsx';
import { useMentionPlugins } from './plugin-host.ts';
import {
  findActiveMentionQuery,
  mentionSections,
  visibleMentions,
  type ActiveMentionRange,
  type MentionContext,
} from './mention-candidates.ts';

type PickerInput =
  | { range: ActiveMentionRange; search?: never }
  | { range?: never; search: string };
const emptySessions: readonly Session[] = [];

export function useMentionPicker({
  sessions = emptySessions,
  mentions,
  excludeSessionId,
  currentTitle,
  currentCwd,
  currentDeviceId,
  pluginData,
  onPick,
}: MentionContext & {
  sessions?: readonly Session[];
  mentions?: readonly SessionMention[];
  pluginData?: Record<string, unknown>;
  onPick(session: Session, range: ActiveMentionRange | null): void;
}) {
  const { isEn } = useLocale();
  const plugins = useMentionPlugins();
  const [input, setInput] = useState<PickerInput | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [highlight, setHighlight] = useState<string>();
  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const selectedIds = useMemo(() => new Set(mentions?.map((m) => m.sessionId)), [mentions]);
  const mentionTitles = useMemo(
    () =>
      (mentions ?? [])
        .map((m) => m.title || sessionsById.get(m.sessionId)?.title || '')
        .filter(Boolean),
    [mentions, sessionsById],
  );
  const supported = useMemo(
    () => sessions.some((s) => s.id !== excludeSessionId),
    [sessions, excludeSessionId],
  );
  const open = supported && !!input;
  const query = input?.range?.query ?? input?.search ?? '';
  const searching = !!query.trim();
  const ranks = useMemo(
    () => (open ? plugins?.ranks({ pluginData, excludeSessionId, isEn }) : undefined),
    [open, plugins, pluginData, excludeSessionId, isEn],
  );
  const sections = useMemo(
    () =>
      open
        ? mentionSections(sessions, {
            query,
            excludeSessionId,
            currentTitle,
            currentCwd,
            currentDeviceId,
            selectedIds,
            ranks,
            centerDeviceName,
            standaloneLabel: isEn ? 'Standalone' : '独立会话',
          })
        : [],
    [
      open,
      sessions,
      query,
      excludeSessionId,
      currentTitle,
      currentCwd,
      currentDeviceId,
      selectedIds,
      ranks,
      isEn,
    ],
  );
  const { groups, candidates } = useMemo(
    () => visibleMentions(sections, collapsed, searching),
    [sections, collapsed, searching],
  );
  const index = highlight
    ? Math.max(
        0,
        candidates.findIndex((s) => s.id === highlight),
      )
    : 0;
  const active = candidates[index];

  function close() {
    setInput(null);
    setHighlight(undefined);
    setCollapsed((prev) => (prev.size ? new Set() : prev));
  }
  useEffect(close, [excludeSessionId, supported]);

  function trackQuery(text: string, caret: number) {
    if (!supported) return;
    if (caret <= 0 || caret > text.length) {
      if (input?.range) close();
      return;
    }
    const floor = Math.max(0, caret - sessionMentionLimits.titleChars - 1);
    if (!text.slice(floor, caret).includes('@')) {
      if (input?.range) close();
      return;
    }
    const range = findActiveMentionQuery(text, caret, (phrase) => {
      const needle = phrase.toLowerCase();
      if (mentionTitles.some((title) => needle.startsWith(title.toLowerCase() + ' '))) return false;
      const current = ranks ?? plugins?.ranks({ pluginData, excludeSessionId, isEn });
      if (!current) return false;
      let grouped = false;
      for (const [id, rank] of current) {
        if (id === excludeSessionId || !rank.group || !sessionsById.has(id)) continue;
        grouped = true;
        if (rank.group.label.toLowerCase().includes(needle)) return true;
      }
      return (
        grouped &&
        sessions.some((s) => s.id !== excludeSessionId && s.title.toLowerCase().includes(needle))
      );
    });
    if (range) {
      setInput({ range });
      setHighlight(undefined);
    } else if (input?.range) close();
  }

  function pick(session: Session) {
    onPick(session, input?.range ?? null);
    close();
  }

  function handleKey(event: KeyboardEvent) {
    if (!open || event.isComposing || event.keyCode === 229) return false;
    switch (event.key) {
      case 'Escape':
        event.stopPropagation();
        close();
        break;
      case 'ArrowUp':
      case 'ArrowDown':
        if (!groups.length) return false;
        if (active) {
          const step = event.key === 'ArrowUp' ? -1 : 1;
          setHighlight(candidates[(index + step + candidates.length) % candidates.length].id);
        }
        break;
      case 'Enter':
      case 'Tab':
        if (active) pick(active);
        else if (!groups.length) return false;
        break;
      default:
        return false;
    }
    event.preventDefault();
    return true;
  }

  function toggleGroup(id: string) {
    const next = new Set(collapsed);
    if (next.delete(id)) {
      // Keep the newly opened section in view, even near the end of a long list.
      setHighlight(sections.find((section) => section.group?.id === id)?.sessions[0]?.id);
    } else {
      next.add(id);
      const position = groups.findIndex((section) => section.group?.id === id);
      if (active && groups[position].sessions.includes(active)) {
        const following = groups.slice(position + 1).find((section) => section.expanded);
        const preceding = groups.slice(0, position).findLast((section) => section.expanded);
        setHighlight(following?.sessions[0]?.id ?? preceding?.sessions.at(-1)?.id);
      }
    }
    setCollapsed(next);
  }

  function toggle() {
    if (input?.search !== undefined) close();
    else {
      setInput({ search: '' });
      setHighlight(undefined);
    }
  }
  function search(value: string) {
    setInput({ search: value });
    setHighlight(undefined);
  }

  return {
    supported,
    sessionsById,
    mentionTitles,
    open,
    close,
    toggle,
    trackQuery,
    onMentionKeyDown: (event: KeyboardEvent) => !!input?.range && handleKey(event),
    popover: {
      open,
      query,
      searching,
      searchable: input?.search !== undefined,
      search,
      groups,
      toggleGroup,
      selectedIds,
      ranks,
      activeId: active?.id,
      index,
      setHighlight,
      pick,
      close,
      handleKey,
    },
  };
}
