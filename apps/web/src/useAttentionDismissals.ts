import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import type { Session } from '@ai-pier/core';
import {
  attentionEventStamp,
  loadAttentionDismissals,
  saveAttentionDismissals,
} from './orchestration.ts';
import { problem } from './environment.ts';

export function useAttentionDismissals(api: PierClient, demo: boolean) {
  const cache = useQueryClient();
  const [localDismissals, setLocalDismissals] = useState<Record<string, string>>(() =>
    demo ? {} : loadAttentionDismissals(),
  );
  const [attentionError, setAttentionError] = useState('');
  const confirmedDismissalsRef = useRef<Record<string, string>>(localDismissals);
  const pendingDismissRef = useRef<Map<string, string>>(new Map());
  const pendingRestoreRef = useRef<{ all: boolean; ids: Set<string> }>({
    all: false,
    ids: new Set(),
  });
  const applyPendingDismissals = useCallback((base: Readonly<Record<string, string>>) => {
    const next: Record<string, string> = pendingRestoreRef.current.all ? {} : { ...base };
    for (const id of pendingRestoreRef.current.ids) delete next[id];
    for (const [id, stamp] of pendingDismissRef.current.entries()) {
      if (!next[id] || stamp > next[id]) next[id] = stamp;
    }
    return next;
  }, []);

  const syncDismissals = useCallback(() => {
    const next = applyPendingDismissals(confirmedDismissalsRef.current);
    cache.setQueryData(['attention-dismissals'], next);
    setLocalDismissals(next);
    if (!demo) saveAttentionDismissals(next);
  }, [applyPendingDismissals, cache, demo]);

  const dismissalsQuery = useQuery({
    queryKey: ['attention-dismissals'],
    queryFn: async ({ signal }) => {
      const saved = await api.attentionDismissals({ signal });
      confirmedDismissalsRef.current = saved;
      const merged = applyPendingDismissals(saved);
      setLocalDismissals(merged);
      if (!demo) saveAttentionDismissals(merged);
      return merged;
    },
    retry: false,
  });
  useEffect(() => {
    const serverData = dismissalsQuery.data;
    if (!serverData) return;
    if (
      pendingDismissRef.current.size > 0 ||
      pendingRestoreRef.current.all ||
      pendingRestoreRef.current.ids.size > 0
    ) {
      return;
    }
    confirmedDismissalsRef.current = serverData;
    setLocalDismissals(serverData);
    if (!demo) saveAttentionDismissals(serverData);
  }, [dismissalsQuery.data, demo]);
  const dismissals = dismissalsQuery.data ?? localDismissals;
  const dismissAttention = useCallback(
    (targets: readonly Session[]) => {
      const items = targets
        .map((s) => ({ sessionId: s.id, updatedAt: attentionEventStamp(s) }))
        .filter((item) => item.sessionId && item.updatedAt);
      if (!items.length) return;
      setAttentionError('');
      pendingRestoreRef.current.all = false;
      for (const item of items) {
        pendingRestoreRef.current.ids.delete(item.sessionId);
        const existing = pendingDismissRef.current.get(item.sessionId);
        if (!existing || item.updatedAt > existing) {
          pendingDismissRef.current.set(item.sessionId, item.updatedAt);
        }
      }

      const settle = () => {
        for (const item of items) {
          const pending = pendingDismissRef.current.get(item.sessionId);
          if (pending && pending <= item.updatedAt) {
            pendingDismissRef.current.delete(item.sessionId);
          }
        }

        syncDismissals();
      };
      syncDismissals();
      void api
        .dismissAttention(items)
        .then((saved) => {
          confirmedDismissalsRef.current = saved;
          settle();
        })
        .catch((err) => {
          settle();
          setAttentionError(`清理状态未能保存到服务端：${problem(err)}`);
        });
    },
    [api, syncDismissals],
  );
  const restoreAttention = useCallback(
    (sessionIds?: readonly string[]) => {
      setAttentionError('');
      if (!sessionIds?.length) {
        pendingDismissRef.current.clear();
        pendingRestoreRef.current.all = true;
        pendingRestoreRef.current.ids.clear();
      } else {
        for (const id of sessionIds) {
          pendingDismissRef.current.delete(id);
          pendingRestoreRef.current.ids.add(id);
        }
      }

      const settle = (saved?: Record<string, string>) => {
        if (saved) confirmedDismissalsRef.current = saved;
        if (!sessionIds?.length) {
          pendingRestoreRef.current.all = false;
          if (saved) pendingRestoreRef.current.ids.clear();
        } else {
          for (const id of sessionIds) pendingRestoreRef.current.ids.delete(id);
        }

        syncDismissals();
      };
      syncDismissals();
      void api
        .restoreAttention(sessionIds)
        .then(settle)
        .catch((err) => {
          settle();
          setAttentionError(`恢复状态未能同步到服务端：${problem(err)}`);
        });
    },
    [api, syncDismissals],
  );
  return { dismissals, attentionError, dismissAttention, restoreAttention };
}
