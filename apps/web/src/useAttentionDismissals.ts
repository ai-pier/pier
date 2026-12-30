import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient, PrincipalStateStore } from '@ai-pier/sdk';
import type { AttentionDismissalsSnapshot, Session } from '@ai-pier/core';
import {
  attentionEventStamp,
  loadAttentionDismissals,
  saveAttentionDismissals,
} from './orchestration.ts';
import { problem } from './environment.ts';

async function fetchDismissalsSnapshot(
  api: PierClient,
  signal?: AbortSignal,
): Promise<AttentionDismissalsSnapshot> {
  if (typeof api.attentionDismissalsSnapshot === 'function') {
    return api.attentionDismissalsSnapshot({ signal });
  }
  return {
    dismissals: await api.attentionDismissals({ signal }),
    revision: 0,
  };
}

async function persistDismissSnapshot(
  api: PierClient,
  items: readonly { sessionId: string; updatedAt: string }[],
): Promise<AttentionDismissalsSnapshot> {
  if (typeof api.dismissAttentionSnapshot === 'function') {
    return api.dismissAttentionSnapshot(items);
  }
  return {
    dismissals: await api.dismissAttention(items),
    revision: 0,
  };
}

async function persistRestoreSnapshot(
  api: PierClient,
  sessionIds?: readonly string[],
): Promise<AttentionDismissalsSnapshot> {
  if (typeof api.restoreAttentionSnapshot === 'function') {
    return api.restoreAttentionSnapshot(sessionIds);
  }
  return {
    dismissals: await api.restoreAttention(sessionIds),
    revision: 0,
  };
}

export function useAttentionDismissals(
  api: PierClient,
  demo: boolean,
  principalStateStore?: PrincipalStateStore,
) {
  const cache = useQueryClient();
  const [localDismissals, setLocalDismissals] = useState<Record<string, string>>(() =>
    demo ? {} : loadAttentionDismissals(),
  );
  const [attentionError, setAttentionError] = useState('');
  const confirmedDismissalsRef = useRef<Record<string, string>>(localDismissals);
  const confirmedRevisionRef = useRef<number>(0);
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

  const applyConfirmedSnapshot = useCallback(
    (saved: Readonly<Record<string, string>>, revision?: number) => {
      if (revision !== undefined && revision > 0 && revision < confirmedRevisionRef.current) {
        return false;
      }
      if (revision !== undefined && revision > confirmedRevisionRef.current) {
        confirmedRevisionRef.current = revision;
      }
      confirmedDismissalsRef.current = { ...saved };
      return true;
    },
    [],
  );

  // Consume live cross-device `attention.changed` SSE events and reconnect/resume snapshots.
  useEffect(() => {
    if (!principalStateStore || demo) return;
    const applyFromStore = () => {
      const snap = principalStateStore.getSnapshot();
      if (!snap.hydrated && snap.attentionRevision === 0) return;
      if (applyConfirmedSnapshot(snap.attentionDismissals, snap.attentionRevision)) {
        syncDismissals();
      }
    };
    applyFromStore();
    return principalStateStore.subscribe(applyFromStore);
  }, [principalStateStore, demo, applyConfirmedSnapshot, syncDismissals]);

  const dismissalsQuery = useQuery({
    queryKey: ['attention-dismissals'],
    queryFn: async ({ signal }) => {
      const snapshot = await fetchDismissalsSnapshot(api, signal);
      applyConfirmedSnapshot(snapshot.dismissals, snapshot.revision);
      principalStateStore?.applyAttentionDismissals(snapshot.dismissals, snapshot.revision);
      const merged = applyPendingDismissals(confirmedDismissalsRef.current);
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
      void persistDismissSnapshot(api, items)
        .then((snapshot) => {
          applyConfirmedSnapshot(snapshot.dismissals, snapshot.revision);
          principalStateStore?.applyAttentionDismissals(snapshot.dismissals, snapshot.revision);
          settle();
        })
        .catch((err) => {
          settle();
          setAttentionError(`清理状态未能保存到服务端：${problem(err)}`);
        });
    },
    [api, applyConfirmedSnapshot, principalStateStore, syncDismissals],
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

      const settle = (snapshot?: AttentionDismissalsSnapshot) => {
        if (snapshot) {
          applyConfirmedSnapshot(snapshot.dismissals, snapshot.revision);
          principalStateStore?.applyAttentionDismissals(snapshot.dismissals, snapshot.revision);
        }
        if (!sessionIds?.length) {
          pendingRestoreRef.current.all = false;
          if (snapshot) pendingRestoreRef.current.ids.clear();
        } else {
          for (const id of sessionIds) pendingRestoreRef.current.ids.delete(id);
        }
        syncDismissals();
      };
      syncDismissals();
      void persistRestoreSnapshot(api, sessionIds)
        .then(settle)
        .catch((err) => {
          settle();
          setAttentionError(`恢复状态未能同步到服务端：${problem(err)}`);
        });
    },
    [api, applyConfirmedSnapshot, principalStateStore, syncDismissals],
  );

  return { dismissals, attentionError, dismissAttention, restoreAttention };
}
