import type { MentionRank } from '../packages/core/src/plugin.ts';

interface Membership {
  sessionId: string;
  matterId: string;
  role: 'coordinator' | 'member';
  contextMode: 'organize' | 'collaborate';
}

/** Both web bundles use their own live workspace and the same role and ordering policy. */
export function matterMentionRanks({
  matters,
  bindings,
  delegated,
  currentId,
  related,
  excludeSessionId,
  isEn,
}: {
  matters: ReadonlyMap<string, { title: string }>;
  bindings: Iterable<Membership>;
  delegated: ReadonlyMap<string, string>;
  currentId?: string;
  related?: ReadonlySet<string>;
  excludeSessionId?: string;
  isEn: boolean;
}) {
  const ranks = new Map<string, MentionRank>();
  for (const { sessionId, matterId, role, contextMode } of bindings) {
    const matter = matters.get(matterId);
    if (!matter || sessionId === excludeSessionId) continue;
    const current = matterId === currentId;
    const lead = role === 'coordinator';
    const label = lead
      ? isEn
        ? 'Lead'
        : '主控'
      : delegated.get(sessionId) === matterId
        ? isEn
          ? 'Delegated'
          : '托管中'
        : contextMode === 'organize'
          ? isEn
            ? 'Filed'
            : '仅归类'
          : isEn
            ? 'Member'
            : '成员';
    ranks.set(sessionId, {
      score: (current ? 200 : related?.has(matterId) ? 75 : 0) + (lead ? 100 : 0),
      label,
      highlight: current,
      search: matter.title,
      group: {
        id: matterId,
        label: matter.title,
        order: current ? -2 : related?.has(matterId) ? -1 : 0,
        ...(current && { badge: isEn ? 'Current' : '当前事项' }),
      },
    });
  }
  return ranks;
}
