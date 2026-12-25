import { agentName, sessionMentionLimits, type Session } from '@ai-pier/core';
import type { MentionGroup, MentionRanks } from '@ai-pier/core/plugin';
import { isRunningSession } from './orchestration.ts';

export interface ActiveMentionRange {
  start: number;
  end: number;
  query: string;
}

const PRE_AT_ALLOWED = /^[\s，。！？、；：（）()【】[\]「」《》“”"'.,!?;:\-/]$/;

export function findActiveMentionQuery(
  text: string,
  caret: number,
  acceptsPhrase?: (query: string) => boolean,
): ActiveMentionRange | null {
  if (caret <= 0 || caret > text.length) return null;
  const floor = Math.max(0, caret - sessionMentionLimits.titleChars - 1);
  if (text.lastIndexOf('@', caret - 1) < floor) return null;
  for (let i = caret - 1; i >= floor; i--) {
    const ch = text[i];
    if (ch !== ' ' && /\s/.test(ch)) return null;
    if (ch === '@') {
      if (i > 0 && !PRE_AT_ALLOWED.test(text[i - 1])) return null;
      const query = text.slice(i + 1, caret);
      // Extend the original 48-character token window only for a matching name.
      if (query.startsWith(' ')) return null;
      if ((query.includes(' ') || query.length >= 48) && !acceptsPhrase?.(query)) return null;
      return { start: i, end: caret, query };
    }
  }
  return null;
}

function sharedPrefixLength(a: string, b: string): number {
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  const limit = Math.min(la.length, lb.length);
  let n = 0;
  while (n < limit && la[n] === lb[n]) n++;
  return n;
}

export interface MentionContext {
  excludeSessionId?: string;
  currentTitle?: string;
  currentCwd?: string;
  currentDeviceId?: string;
}

interface Section {
  group?: MentionGroup;
  sessions: Session[];
}

export function mentionSections(
  sessions: readonly Session[],
  context: MentionContext & {
    query: string;
    centerDeviceName: string;
    selectedIds: ReadonlySet<string>;
    ranks?: MentionRanks;
    standaloneLabel: string;
  },
): Section[] {
  const needle = context.query.trim().toLowerCase();
  const groups = new Map<string, { group: MentionGroup; sessions: Session[]; updatedAt: string }>();
  const scored: Array<{ session: Session; score: number }> = [];
  for (const s of sessions) {
    if (s.id === context.excludeSessionId) continue;
    const title = s.title || '未命名会话';
    const rank = context.ranks?.get(s.id);
    const group = rank?.group;
    if (
      needle &&
      ![
        title,
        s.cwd,
        s.id,
        s.device?.name ?? context.centerDeviceName,
        agentName(s.agent, s.agentLabel),
        rank?.search,
        group?.label,
      ].some((field) => field?.toLowerCase().includes(needle))
    )
      continue;

    if (group) {
      const section = groups.get(group.id);
      if (!section) groups.set(group.id, { group, sessions: [s], updatedAt: s.updatedAt });
      else {
        section.sessions.push(s);
        if (s.updatedAt > section.updatedAt) section.updatedAt = s.updatedAt;
      }
      continue;
    }
    let score = 0;
    if (needle) {
      const lowerTitle = title.toLowerCase();
      if (lowerTitle.startsWith(needle)) score += 90;
      else if (lowerTitle.includes(needle)) score += 60;
      else score += 20;
    }
    score += rank?.score ?? 0;
    if (context.currentTitle && sharedPrefixLength(context.currentTitle, title) >= 3) {
      score += 65;
    }
    if (context.currentCwd && s.cwd && s.cwd === context.currentCwd) {
      score += 35;
    }
    if (isRunningSession(s)) score += 22;
    if ((s.device?.id ?? '') === (context.currentDeviceId ?? '')) score += 12;
    if (s.pierMcp) score += 8;
    if (context.selectedIds.has(s.id)) score -= 40;

    scored.push({ session: s, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.session.updatedAt.localeCompare(a.session.updatedAt);
  });

  if (!groups.size)
    return scored.length ? [{ sessions: scored.slice(0, 12).map((item) => item.session) }] : [];

  const ordered: Section[] = [...groups.values()].sort(
    (a, b) => (a.group.order ?? 0) - (b.group.order ?? 0) || b.updatedAt.localeCompare(a.updatedAt),
  );
  for (const section of ordered) {
    section.sessions.sort(
      (a, b) =>
        (context.ranks?.get(b.id)?.score ?? 0) - (context.ranks?.get(a.id)?.score ?? 0) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
  }
  // An empty ID is reserved for ungrouped results. Plugin group IDs must be non-empty.
  if (scored.length)
    ordered.push({
      group: { id: '', label: context.standaloneLabel },
      sessions: scored.map((item) => item.session),
    });
  return ordered;
}

export function visibleMentions(
  sections: readonly Section[],
  collapsed: ReadonlySet<string>,
  searching: boolean,
) {
  const candidates: Session[] = [];
  const groups = sections.map(({ group, sessions }) => {
    const expanded = !group || searching || !collapsed.has(group.id);
    if (expanded) for (const session of sessions) candidates.push(session);
    return { group, expanded, count: sessions.length, sessions: expanded ? sessions : [] };
  });
  return { groups, candidates };
}
