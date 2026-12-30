import { hasCatalogSessionMetadataDrift, type Detail, type Session } from '@ai-pier/core';
import { isEffectiveAttentionSession } from './orchestration.ts';
import type { SessionThreadPaneProps } from './session-thread-pane-types.ts';

export function countOtherAttentionSessions(
  sessions: readonly Session[],
  selected: string,
  dismissals: Readonly<Record<string, string>> | undefined,
  partition: (sessions: readonly Session[]) => {
    attention: ReadonlySet<string>;
    suppressedFailureAttention: ReadonlySet<string>;
  },
): number {
  const { attention, suppressedFailureAttention } = partition(sessions);
  return sessions.reduce(
    (count, item) =>
      item.id !== selected &&
      isEffectiveAttentionSession(item, {
        dismissals,
        pluginAttentionIds: attention,
        suppressedFailureIds: suppressedFailureAttention,
      })
        ? count + 1
        : count,
    0,
  );
}

export function buildMetadataDriftKey(
  selected: string,
  catalogRevision: number | undefined,
  listed: Session | undefined,
  head: Detail | undefined,
): string | undefined {
  if (!listed || !head || !hasCatalogSessionMetadataDrift(head.session, listed)) {
    return undefined;
  }
  return `${selected}:${catalogRevision ?? 'none'}:${listed.title}:${listed.customTitle ?? ''}:${Boolean(listed.archived)}:${listed.maxPermissionMode ?? ''}:${listed.visibility ?? ''}`;
}

export function buildHandoffSession(
  selected: string,
  activeHandoff: SessionThreadPaneProps['initialHandoff'],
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

export function applyOfflineDetailProjection(
  head: Detail | undefined,
  offline: boolean,
): Detail | undefined {
  if (!head?.session.device || !offline) return head;
  return {
    ...head,
    session: {
      ...head.session,
      device: { ...head.session.device, online: false },
      activity: { state: 'unknown' as const },
    },
  };
}
