import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { historyLimits, type Detail } from '@ai-pier/core';
import { createPierHistoryView, type createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { problem } from './environment.ts';

export function useTranscriptHistory(
  head: Detail | undefined,
  historyOptions: ReturnType<typeof createPierLifecycle>['historyOptions'],
) {
  const cache = useQueryClient();
  const view = useMemo(
    () =>
      createPierHistoryView(
        (id, options) => cache.fetchQuery({ ...historyOptions(id, options), staleTime: 0 }),
        { turns: historyLimits.recentTurns, toolBodies: 'on-demand' },
      ),
    [cache, historyOptions],
  );
  const { sessionId, page, loadingEarlier, detached, jumping, error } = useSyncExternalStore(
    view.subscribe,
    view.getSnapshot,
  );
  useLayoutEffect(() => view.replaceHead(head), [view, head]);
  if (sessionId !== head?.session.id) {
    return {
      page: head,
      earlier: undefined,
      detached: false,
      jumping: false,
      jumpAroundTurn: view.jumpAroundTurn,
      resetToLatest: view.resetToLatest,
    };
  }
  return {
    page,
    detached: Boolean(detached),
    jumping: Boolean(jumping),
    jumpAroundTurn: view.jumpAroundTurn,
    resetToLatest: view.resetToLatest,
    earlier: page?.history?.before
      ? {
          load: view.loadEarlier,
          loading: loadingEarlier,
          error: error ? problem(error) : undefined,
        }
      : undefined,
  };
}
