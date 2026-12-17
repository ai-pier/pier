import type { PierWebPluginHost, MentionRank } from '@ai-pier/core/plugin';
import { type CreateMatterContext, type MatterWorkspaceSnapshot } from '../model.ts';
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

export function registerMentionRanker(
  host: PierWebPluginHost,
  getWorkspace: () => MatterWorkspaceSnapshot | undefined,
) {
  host.registerMentionRanker(({ pluginData, excludeSessionId, isEn }) => {
    const scope = resolveMatterScope(
      getWorkspace(),
      (pluginData?.matters as CreateMatterContext | undefined)?.matterId,
      excludeSessionId,
    );
    const ranks = new Map<string, MentionRank>();
    for (const [id, binding] of scope.bindingBySession) {
      const title = scope.matterById.get(binding.matterId)?.title;
      if (!title) continue;
      const same = binding.matterId === scope.anchorMatterId;
      ranks.set(id, {
        score: same ? 120 : scope.treeMatterIds.has(binding.matterId) ? 75 : 0,
        highlight: same,
        search: title,
        label:
          (same ? (isEn ? 'Same Matter' : '同事项') : title) +
          (binding.role === 'coordinator' ? (isEn ? ' · Lead' : ' · 主控') : ''),
      });
    }
    return ranks;
  });
}
