import { useCallback, useState } from 'react';
import type { Session } from '@ai-pier/core';
import { usePierPluginHost } from '@ai-pier/react/shell';
import { summarizeSessionTriage } from '../orchestration.ts';
import { getActivePluginHost } from '../plugin-host.ts';

export type ForcedTriage = 'attention' | 'running';

/**
 * Console triage state shared by the desktop Sidebar and the mobile Console
 * tab: re-tapping the active Console target forces the list to the attention
 * queue (or the running queue when nothing needs attention), using the exact
 * same effective attention predicate (including plugin attention and failure
 * suppression) as the tab badges and sidebar counters.
 */
export function useAttentionTriage(
  sessions: readonly Session[],
  dismissals: Readonly<Record<string, string>> | undefined,
  selectView: (view: string) => void,
) {
  const contextHost = usePierPluginHost(true);
  const [forcedTriage, setForcedTriage] = useState<ForcedTriage | undefined>();

  const jumpToAttention = useCallback(() => {
    const host = contextHost ?? getActivePluginHost();
    const partition = host?.partition(sessions);
    const { hasAttention } = summarizeSessionTriage(sessions, {
      dismissals,
      pluginAttentionIds: partition?.attention,
      suppressedFailureIds: partition?.suppressedFailureAttention,
    });
    setForcedTriage(hasAttention ? 'attention' : 'running');
    selectView('console');
  }, [contextHost, sessions, dismissals, selectView]);

  const clearForcedTriage = useCallback(() => setForcedTriage(undefined), []);

  return { forcedTriage, jumpToAttention, clearForcedTriage };
}
