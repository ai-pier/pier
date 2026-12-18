import type { Session } from '@ai-pier/core';
import type { MentionGroup, MentionRanks } from '@ai-pier/core/plugin';
import type { MentionRankContext } from './headless.ts';

export interface MentionCandidateGroup {
  group?: MentionGroup;
  sessions: Session[];
}

export interface VisibleMentionGroup {
  group?: MentionGroup;
  expanded: boolean;
  count: number;
  sessions: Session[];
}

function sharedPrefixLength(a: string, b: string): number {
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  const limit = Math.min(la.length, lb.length);
  let n = 0;
  while (n < limit && la[n] === lb[n]) n++;
  return n;
}

/**
 * Partition and rank candidate sessions for inline `@` autocomplete.
 * When plugin-provided `MentionRanks` assign `group` metadata (for example,
 * active plugin groups), grouped sections mirror the native Hub Web picker and
 * ungrouped sessions collect under `standaloneLabel`.
 */
export function groupMentionCandidates(
  sessions: readonly Session[],
  context: MentionRankContext & {
    ranks?: MentionRanks;
    standaloneLabel?: string;
    centerDeviceName?: string;
  },
): MentionCandidateGroup[] {
  const needle = context.query.trim().toLowerCase();
  const centerLabel = context.centerDeviceName ?? '本机';
  const groups = new Map<string, { group: MentionGroup; sessions: Session[]; updatedAt: string }>();
  const scored: Array<{ session: Session; score: number }> = [];

  for (const s of sessions) {
    if (s.id === context.excludeSessionId) continue;
    const title = s.title || s.id;
    const deviceName = s.device?.name ?? centerLabel;
    const runtimeLabel = s.agentLabel || s.agent;
    const rank = context.ranks?.get(s.id);
    const group = rank?.group;

    if (needle) {
      const hit = [title, s.cwd, s.id, deviceName, runtimeLabel, rank?.search, group?.label].some(
        (field) => field != null && String(field).toLowerCase().includes(needle),
      );
      if (!hit) continue;
    }

    if (group) {
      const section = groups.get(group.id);
      if (!section) groups.set(group.id, { group, sessions: [s], updatedAt: s.updatedAt || '' });
      else {
        section.sessions.push(s);
        if ((s.updatedAt || '') > section.updatedAt) section.updatedAt = s.updatedAt || '';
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
    if (
      s.activity?.state === 'running' ||
      s.activity?.state === 'waiting-approval' ||
      s.activity?.state === 'waiting-input'
    ) {
      score += 22;
    }
    if ((s.device?.id ?? '') === (context.currentDeviceId ?? '')) {
      score += 12;
    }
    if (s.pierMcp) score += 8;
    if (context.selectedIds?.has(s.id)) score -= 40;

    scored.push({ session: s, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.session.updatedAt || '').localeCompare(a.session.updatedAt || '');
  });

  if (!groups.size) {
    const flat = scored.slice(0, context.limit ?? 12).map((item) => item.session);
    return flat.length ? [{ sessions: flat }] : [];
  }

  const ordered: MentionCandidateGroup[] = [...groups.values()].sort(
    (a, b) => (a.group.order ?? 0) - (b.group.order ?? 0) || b.updatedAt.localeCompare(a.updatedAt),
  );
  for (const section of ordered) {
    section.sessions.sort(
      (a, b) =>
        (context.ranks?.get(b.id)?.score ?? 0) - (context.ranks?.get(a.id)?.score ?? 0) ||
        (b.updatedAt || '').localeCompare(a.updatedAt || ''),
    );
  }
  if (scored.length) {
    ordered.push({
      group: { id: '', label: context.standaloneLabel ?? '独立会话' },
      sessions: scored.map((item) => item.session),
    });
  }
  return ordered;
}

export function visibleMentionGroups(
  sections: readonly MentionCandidateGroup[],
  collapsed: ReadonlySet<string>,
  searching: boolean,
): { groups: VisibleMentionGroup[]; candidates: Session[] } {
  const candidates: Session[] = [];
  const groups = sections.map(({ group, sessions }) => {
    const expanded = !group || searching || !collapsed.has(group.id);
    if (expanded) for (const session of sessions) candidates.push(session);
    return { group, expanded, count: sessions.length, sessions: expanded ? sessions : [] };
  });
  return { groups, candidates };
}
