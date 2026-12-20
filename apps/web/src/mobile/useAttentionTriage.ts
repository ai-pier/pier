import { useCallback, useState } from 'react';
import type { Session } from '@ai-pier/core';
import { isAttentionSession } from '../orchestration.ts';

export type ForcedTriage = 'attention' | 'running';

/**
 * Console triage state shared by the desktop Sidebar and the mobile Console
 * tab: re-tapping the active Console target forces the list to the attention
 * queue (or the running queue when nothing needs attention).
 */
export function useAttentionTriage(
  sessions: readonly Session[],
  dismissals: Readonly<Record<string, string>> | undefined,
  selectView: (view: string) => void,
) {
  const [forcedTriage, setForcedTriage] = useState<ForcedTriage | undefined>();

  const jumpToAttention = useCallback(() => {
    const hasAttention = sessions.some((session) => isAttentionSession(session, dismissals));
    setForcedTriage(hasAttention ? 'attention' : 'running');
    selectView('console');
  }, [sessions, dismissals, selectView]);

  const clearForcedTriage = useCallback(() => setForcedTriage(undefined), []);

  return { forcedTriage, jumpToAttention, clearForcedTriage };
}
