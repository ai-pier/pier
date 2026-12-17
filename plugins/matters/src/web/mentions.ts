import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { matterMentionRanks } from '../../../matter-mentions.ts';
import type { MatterWorkspaceSnapshot } from '../model.ts';
import {
  collectActiveSubtreeIds,
  findRootMatterId,
  isLiveDelegation,
  model,
} from './sidebar-model.ts';

export function registerMentionRanker(
  host: PierWebPluginHost,
  getWorkspace: () => MatterWorkspaceSnapshot | undefined,
) {
  host.registerMentionRanker(({ pluginData, excludeSessionId, isEn }) => {
    const workspace = getWorkspace();
    if (!workspace) return new Map();
    const active = model(workspace);
    const seed = pluginData?.matters;
    const currentId =
      seed && typeof seed === 'object' && 'matterId' in seed && typeof seed.matterId === 'string'
        ? seed.matterId
        : excludeSessionId && active.bindingBySession.get(excludeSessionId)?.matterId;
    const root = currentId && findRootMatterId(active, currentId);
    return matterMentionRanks({
      matters: active.matterById,
      bindings: active.bindingBySession.values(),
      delegated: new Map(
        [...active.delegationByChild.values()]
          .filter(isLiveDelegation)
          .map((d) => [d.childSessionId, d.matterId]),
      ),
      currentId,
      related: root ? collectActiveSubtreeIds(active, root) : undefined,
      excludeSessionId,
      isEn,
    });
  });
}
