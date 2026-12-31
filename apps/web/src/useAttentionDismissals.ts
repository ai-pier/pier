import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PierClient, PrincipalStateStore } from '@ai-pier/sdk';
import type { Session } from '@ai-pier/core';
import {
  attentionEventStamp,
  loadAttentionDismissals,
  saveAttentionDismissals,
} from './orchestration.ts';
import { problem } from './environment.ts';

export const ATTENTION_DISMISSALS_QUERY_KEY = ['attention-dismissals', 'snapshot'] as const;

export interface OptionalRevisionDismissalsSnapshot {
  dismissals: Record<string, string>;
  revision?: number;
}

export async function fetchAttentionDismissalsSnapshot(
  api: PierClient,
  signal?: AbortSignal,
): Promise<OptionalRevisionDismissalsSnapshot> {
  if (typeof api.attentionDismissalsSnapshot === 'function') {
    return api.attentionDismissalsSnapshot({ signal });
  }
  return {
    dismissals: await api.attentionDismissals({ signal }),
  };
}

async function persistDismissSnapshot(
  api: PierClient,
  items: readonly { sessionId: string; updatedAt: string }[],
): Promise<OptionalRevisionDismissalsSnapshot> {
  if (typeof api.dismissAttentionSnapshot === 'function') {
    return api.dismissAttentionSnapshot(items);
  }
  return {
    dismissals: await api.dismissAttention(items),
  };
}

async function persistRestoreSnapshot(
  api: PierClient,
  sessionIds?: readonly string[],
): Promise<OptionalRevisionDismissalsSnapshot> {
  if (typeof api.restoreAttentionSnapshot === 'function') {
    return api.restoreAttentionSnapshot(sessionIds);
  }
  return {
    dismissals: await api.restoreAttention(sessionIds),
  };
}

export function useAttentionDismissals(
  api: PierClient,
  demo: boolean,
  principalStateStore?: PrincipalStateStore,
) {
  const [localDismissals, setLocalDismissals] = useState<Record<string, string>>(() =>
    demo ? {} : loadAttentionDismissals(),
  );
  const [attentionError, setAttentionError] = useState('');
  const confirmedDismissalsRef = useRef<Record<string, string>>(localDismissals);
  const confirmedRevisionRef = useRef<number>(0);
  const confirmedPrincipalRef = useRef<string | undefined>(undefined);
  const lastAppliedQueryDataRef = useRef<OptionalRevisionDismissalsSnapshot | undefined>(undefined);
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
    setLocalDismissals(next);
    if (!demo) saveAttentionDismissals(next);
  }, [applyPendingDismissals, demo]);

  const applyConfirmedSnapshot = useCallback(
    (saved: Readonly<Record<string, string>>, revision?: number, principalId?: string) => {
      if (
        principalId &&
        confirmedPrincipalRef.current &&
        principalId !== confirmedPrincipalRef.current
      ) {
        confirmedPrincipalRef.current = principalId;
        confirmedRevisionRef.current = 0;
      } else if (principalId && !confirmedPrincipalRef.current) {
        confirmedPrincipalRef.current = principalId;
      }
      if (revision !== undefined && revision < confirmedRevisionRef.current) {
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
      if (
        applyConfirmedSnapshot(snap.attentionDismissals, snap.attentionRevision, snap.principalId)
      ) {
        syncDismissals();
      }
    };
    applyFromStore();
    return principalStateStore.subscribe(applyFromStore);
  }, [principalStateStore, demo, applyConfirmedSnapshot, syncDismissals]);

  const dismissalsQuery = useQuery({
    queryKey: ATTENTION_DISMISSALS_QUERY_KEY,
    queryFn: ({ signal }) => fetchAttentionDismissalsSnapshot(api, signal),
    retry: false,
  });

  useEffect(() => {
    const snapshot = dismissalsQuery.data;
    if (!snapshot || snapshot === lastAppliedQueryDataRef.current) return;
    lastAppliedQueryDataRef.current = snapshot;
    const accepted = applyConfirmedSnapshot(snapshot.dismissals, snapshot.revision);
    if (accepted) {
      principalStateStore?.applyAttentionDismissals(snapshot.dismissals, snapshot.revision);
    }
    syncDismissals();
  }, [dismissalsQuery.data, applyConfirmedSnapshot, principalStateStore, syncDismissals]);

  const dismissals = localDismissals;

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
          const accepted = applyConfirmedSnapshot(snapshot.dismissals, snapshot.revision);
          if (accepted) {
            principalStateStore?.applyAttentionDismissals(snapshot.dismissals, snapshot.revision);
          }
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

      const settle = (snapshot?: OptionalRevisionDismissalsSnapshot) => {
        if (snapshot) {
          const accepted = applyConfirmedSnapshot(snapshot.dismissals, snapshot.revision);
          if (accepted) {
            principalStateStore?.applyAttentionDismissals(snapshot.dismissals, snapshot.revision);
          }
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
