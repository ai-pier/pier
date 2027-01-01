import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import {
  hasCatalogSessionMetadataDrift,
  historyLimits,
  type Detail,
  type Session,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { isPierAccessDenied } from '@ai-pier/sdk/lifecycle';
import { isDeviceOffline, isStaleNetworkFailure } from './environment.ts';
import { isEffectiveAttentionSession } from './orchestration.ts';
import { useCancelStaleSessionQueries } from './session-switch-scheduler.ts';
import type { SessionThreadPaneProps, WorkspaceLifecycle } from './session-thread-pane-types.ts';
import { useDirectSessionSend } from './useSessionSend.ts';

export function useThreadSessionData(params: {
  selected: string;
  paneVisible: boolean;
  disconnected: boolean;
  catalogSessions: readonly Session[];
  catalogRevision: number | undefined;
  lifecycle: WorkspaceLifecycle;
  cache: QueryClient;
}) {
  const {
    selected,
    paneVisible,
    disconnected,
    catalogSessions,
    catalogRevision,
    lifecycle,
    cache,
  } = params;
  const detail = useQuery({
    ...lifecycle.detailOptions(selected, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    }),
    staleTime: 5_000,
    enabled: !!selected && paneVisible,
  });
  // Strict session-id ownership guard prevents any stale cross-session bleed during rapid switches.
  const ownedDetailData =
    detail.data && detail.data.session.id === selected ? detail.data : undefined;
  const liveEnabled = !!selected && paneVisible && !!ownedDetailData?.liveVersion;
  const live = useQuery({ ...lifecycle.liveOptions(selected), enabled: liveEnabled });
  useCancelStaleSessionQueries(cache, lifecycle, selected);

  const forbidden = isPierAccessDenied(detail.error) || isPierAccessDenied(live.error);
  const head = forbidden ? undefined : ownedDetailData;
  const listed = !forbidden
    ? catalogSessions.find((session) => session.id === selected)
    : undefined;
  useMetadataDriftInvalidation({
    selected,
    catalogRevision,
    listed,
    head,
    paneVisible,
    cache,
    lifecycleKeys: lifecycle.keys,
  });
  const offline = !!(
    listed?.device?.online === false ||
    isDeviceOffline(detail.error) ||
    isDeviceOffline(live.error)
  );
  const current = useMemo(() => applyOfflineDetailProjection(head, offline), [head, offline]);
  const stale = !!detail.error || offline;
  const transportError = detail.error ?? live.error;
  const suppressNetworkError = isStaleNetworkFailure(disconnected, !!current, transportError);
  return {
    detail,
    live,
    forbidden,
    head,
    listed,
    offline,
    current,
    stale,
    transportError,
    suppressNetworkError,
  };
}

export function useThreadHandoff(params: {
  selected: string;
  initialHandoff: SessionThreadPaneProps['initialHandoff'];
  current: Detail | undefined;
  listed: Session | undefined;
  transcript: Detail | undefined;
  isEn: boolean;
  onClearHandoff?: () => void;
}) {
  const { selected, initialHandoff, current, listed, transcript, isEn, onClearHandoff } = params;
  const activeHandoff = initialHandoff?.sessionId === selected ? initialHandoff : undefined;
  const handoffSession = useMemo(
    () => (!current && !listed ? buildHandoffSession(selected, activeHandoff, isEn) : undefined),
    [current, listed, activeHandoff, selected, isEn],
  );
  useEffect(() => {
    if (activeHandoff && transcript?.messages.some((m) => m.role === 'user')) onClearHandoff?.();
  }, [activeHandoff, transcript, onClearHandoff]);
  return { activeHandoff, handoffSession };
}

export function useThreadDirectSend(
  selected: string,
  api: PierClient,
  canReply: boolean,
  isEn: boolean,
) {
  const directSend = useDirectSessionSend(selected, api);
  const sendDirectMessage = directSend.mutateAsync;
  return useCallback(
    async (text: string) => {
      if (!selected || !canReply) {
        throw new Error(
          isEn ? 'This session cannot accept replies right now.' : '当前会话暂不可回复。',
        );
      }
      await sendDirectMessage({ requestId: crypto.randomUUID(), text });
    },
    [selected, canReply, isEn, sendDirectMessage],
  );
}

export function useMetadataDriftInvalidation(params: {
  selected: string;
  catalogRevision: number | undefined;
  listed: Session | undefined;
  head: Detail | undefined;
  paneVisible: boolean;
  cache: QueryClient;
  lifecycleKeys: WorkspaceLifecycle['keys'];
}) {
  const { selected, catalogRevision, listed, head, paneVisible, cache, lifecycleKeys } = params;
  const driftKey = buildMetadataDriftKey(selected, catalogRevision, listed, head);
  const invalidatedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!paneVisible || !driftKey || invalidatedRef.current === driftKey) return;
    invalidatedRef.current = driftKey;
    void cache.invalidateQueries({ queryKey: lifecycleKeys.detail(selected) });
  }, [cache, lifecycleKeys, driftKey, paneVisible, selected]);
}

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
