import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { agentName, type Session, type SessionGroup } from '@ai-pier/core';
import type { PierClient, SharedEventStream } from '@ai-pier/sdk';

export const SESSION_GROUPS_QUERY_KEY = ['session-groups'] as const;

export interface SessionGroupsState {
  readonly groups: readonly SessionGroup[];
  readonly byGroupId: ReadonlyMap<string, SessionGroup>;
  readonly bySessionId: ReadonlyMap<string, SessionGroup>;
  readonly isLoading: boolean;
  invalidate(): void;
}

export function useSessionGroups(
  api: PierClient,
  eventStream?: Pick<SharedEventStream, 'subscribe'>,
  enabled = true,
): SessionGroupsState {
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: SESSION_GROUPS_QUERY_KEY,
    enabled,
    queryFn: ({ signal }) => api.listSessionGroups({ signal }),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const invalidate = useCallback(() => {
    void cache.invalidateQueries({ queryKey: SESSION_GROUPS_QUERY_KEY });
  }, [cache]);

  useEffect(() => {
    if (!enabled || !eventStream) return;
    return eventStream.subscribe(
      (event) => {
        if (event.type === 'session_group.updated' || event.type === 'session_group.deleted') {
          invalidate();
        }
      },
      {
        types: ['session_group.updated', 'session_group.deleted'],
        onReady: () => invalidate(),
      },
    );
  }, [enabled, eventStream, invalidate]);

  const groups = query.data?.groups ?? [];
  const { byGroupId, bySessionId } = useMemo(() => {
    const groupMap = new Map<string, SessionGroup>();
    const sessionMap = new Map<string, SessionGroup>();
    for (const group of groups) {
      groupMap.set(group.groupId, group);
      for (const sid of group.memberSessionIds) {
        sessionMap.set(sid, group);
      }
    }
    return { byGroupId: groupMap, bySessionId: sessionMap };
  }, [groups]);

  return {
    groups,
    byGroupId,
    bySessionId,
    isLoading: query.isPending,
    invalidate,
  };
}

/**
 * Consolidate sidebar/mobile session rows so each logical session group renders
 * strictly one representative row anchored at `group.activeSessionId`.
 */
export function consolidateSidebarSessions(
  sessions: readonly Session[],
  bySessionId: ReadonlyMap<string, SessionGroup>,
  selectedSessionId?: string,
): {
  sessions: Session[];
  selectedSessionId?: string;
} {
  if (bySessionId.size === 0) {
    return { sessions: sessions as Session[], selectedSessionId };
  }
  const presentIds = new Set(sessions.map((s) => s.id));
  const hiddenIds = new Set<string>();
  for (const session of sessions) {
    const group = bySessionId.get(session.id);
    if (!group || group.memberSessionIds.length < 2) continue;
    // Keep the active member visible; hide all other members when the active member is present.
    if (group.activeSessionId !== session.id && presentIds.has(group.activeSessionId)) {
      hiddenIds.add(session.id);
    }
  }
  const consolidated = hiddenIds.size
    ? sessions.filter((s) => !hiddenIds.has(s.id))
    : (sessions as Session[]);

  let effectiveSelected = selectedSessionId;
  if (selectedSessionId) {
    const group = bySessionId.get(selectedSessionId);
    if (group && group.memberSessionIds.length >= 2 && presentIds.has(group.activeSessionId)) {
      effectiveSelected = group.activeSessionId;
    }
  }
  return { sessions: consolidated, selectedSessionId: effectiveSelected };
}

/** Format a concise, neutral `<AgentLabel> · <ShortModel>` display label with zero role tags. */
export function formatMemberModelLabel(
  session: Pick<Session, 'agent' | 'agentLabel' | 'model' | 'title'> | undefined,
  fallbackId: string,
  compact = false,
): string {
  if (!session) return fallbackId.slice(-8);
  const agent = agentName(session.agent, session.agentLabel);
  const rawModel = session.model?.trim();
  if (!rawModel) return agent;
  const shortModel = compact && rawModel.length > 22 ? rawModel.slice(0, 21) + '…' : rawModel;
  return `${agent} · ${shortModel}`;
}
