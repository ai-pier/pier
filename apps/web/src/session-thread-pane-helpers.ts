import type { Session } from '@ai-pier/core';
import type { CreatedSessionHandoff } from './NewSession.tsx';
import { isEffectiveAttentionSession } from './orchestration.ts';

export function buildHandoffSession(
  selected: string,
  activeHandoff: CreatedSessionHandoff | undefined,
  isEn: boolean,
): Session | undefined {
  if (!activeHandoff) return undefined;
  return {
    id: selected,
    nativeId: activeHandoff.nativeId ?? '',
    agent: activeHandoff.agent,
    agentLabel: activeHandoff.agentLabel,
    cwd: activeHandoff.cwd,
    title: activeHandoff.text.trim().slice(0, 60) || (isEn ? 'New chat' : '新对话'),
    updatedAt: activeHandoff.at,
    activity: { state: 'running' },
  };
}

export function countOtherAttentionSessions(
  catalogSessions: readonly Session[],
  selected: string,
  dismissals: Readonly<Record<string, string>> | undefined,
  partition: {
    readonly attention: ReadonlySet<string>;
    readonly suppressedFailureAttention: ReadonlySet<string>;
  },
): number {
  let count = 0;
  for (const item of catalogSessions) {
    if (item.id === selected) continue;
    if (
      isEffectiveAttentionSession(item, {
        dismissals,
        pluginAttentionIds: partition.attention,
        suppressedFailureIds: partition.suppressedFailureAttention,
      })
    ) {
      count += 1;
    }
  }
  return count;
}
