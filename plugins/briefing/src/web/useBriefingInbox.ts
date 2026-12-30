import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierSidePaneClient, PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  makeRequestId,
  pick,
  type BriefingAuditRecord,
  type BriefingBucket,
  type BriefingCoordinator,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingItem,
  type BriefingMemoryEntry,
  type BriefingStatusSnapshot,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
  type InboxTab,
} from './types.ts';

function buildItemsQueryForTab(tab: InboxTab, coordId: string | null): string {
  const params = new URLSearchParams();
  params.set('limit', '100');
  if (tab === 'pending') {
    params.set('bucket', 'action_needed,review');
    params.set('status', 'active');
  } else if (tab === 'filtered') {
    params.set('bucket', 'filtered,auto_handled');
    params.set('status', 'active');
  } else {
    params.set('status', 'resolved,dismissed');
  }
  if (coordId) params.set('coordinatorId', coordId);
  return `/api/plugins/briefing/items?${params.toString()}`;
}

export function useBriefingInbox(input: {
  client: PierSidePaneClient;
  isEn: boolean;
  activeTab: InboxTab;
  catalogRevision?: number;
  onEvent?: PierWebPluginHost['onEvent'];
  onBadgeCountChange(count: number): void;
  onStatusChange?(status: BriefingStatusSnapshot): void;
}) {
  const { client, isEn, activeTab, catalogRevision, onEvent, onBadgeCountChange, onStatusChange } =
    input;
  const activeTabRef = useRef<InboxTab>(activeTab);
  activeTabRef.current = activeTab;
  const [status, setStatus] = useState<BriefingStatusSnapshot | null>(null);
  const [selectedCoordId, setSelectedCoordId] = useState<string | null>(null);
  const selectedCoordIdRef = useRef<string | null>(null);
  const initializedSelection = useRef(false);
  const refreshSeqRef = useRef(0);

  const selectCoord = useCallback((nextId: string | null) => {
    selectedCoordIdRef.current = nextId;
    setSelectedCoordId(nextId);
  }, []);

  const [items, setItems] = useState<BriefingItem[]>([]);
  const [rules, setRules] = useState<InboxFilterRule[]>([]);
  const [memories, setMemories] = useState<BriefingMemoryEntry[]>([]);
  const [audits, setAudits] = useState<BriefingAuditRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const refresh = useCallback(
    async (explicitCoordId?: string | null, options?: { fresh?: boolean }) => {
      const seq = ++refreshSeqRef.current;
      setRefreshing(true);
      try {
        const statusUrl = options?.fresh
          ? '/api/plugins/briefing/status?fresh=1'
          : '/api/plugins/briefing/status';
        const nextStatus = await client.request<BriefingStatusSnapshot>(statusUrl);
        if (seq !== refreshSeqRef.current) return;
        let activeId = explicitCoordId !== undefined ? explicitCoordId : selectedCoordIdRef.current;
        if (!initializedSelection.current && explicitCoordId === undefined) {
          initializedSelection.current = true;
          activeId = nextStatus.activeCoordinatorId ?? null;
        }
        if (activeId && !nextStatus.coordinators.some((c) => c.id === activeId)) {
          activeId = nextStatus.coordinators[0]?.id ?? null;
        }
        if (activeId !== selectedCoordIdRef.current) selectCoord(activeId);

        const itemsUrl = buildItemsQueryForTab(activeTabRef.current, activeId);
        const [nextItems, nextRules, nextMemories, nextAudits] = await Promise.all([
          client.request<{ items: BriefingItem[] }>(itemsUrl),
          client.request<{ rules: InboxFilterRule[] }>('/api/plugins/briefing/rules'),
          activeId
            ? client.request<{ memories: BriefingMemoryEntry[] }>(
                `/api/plugins/briefing/memories?coordinatorId=${encodeURIComponent(activeId)}`,
              )
            : Promise.resolve({ memories: [] }),
          activeId
            ? client.request<{ audits: BriefingAuditRecord[] }>(
                `/api/plugins/briefing/audits?limit=30&coordinatorId=${encodeURIComponent(activeId)}`,
              )
            : Promise.resolve({ audits: [] }),
        ]);
        if (seq !== refreshSeqRef.current) return;

        setStatus(nextStatus);
        setItems(nextItems.items);
        setRules(nextRules.rules);
        setMemories(nextMemories.memories);
        setAudits(nextAudits.audits);
        setLoadError(null);
        onBadgeCountChange(nextStatus.counts.actionNeeded);
        onStatusChange?.(nextStatus);
      } catch (err) {
        if (seq !== refreshSeqRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === refreshSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, onBadgeCountChange, onStatusChange, selectCoord],
  );

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    void refresh();
  }, [refresh, catalogRevision, activeTab]);

  useEffect(() => {
    if (!onEvent) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = onEvent((event) => {
      if (event.type !== 'session.read_cursors.updated') return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void refreshRef.current(undefined, { fresh: true });
      }, 120);
    });
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    };
  }, [onEvent]);

  const activeCoordinator = useMemo(
    () => status?.coordinators.find((c) => c.id === selectedCoordId) ?? null,
    [status, selectedCoordId],
  );

  const jsonReq = (url: string, method: 'POST' | 'PATCH' | 'PUT', body: unknown) =>
    client.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const withBusyItem = async (id: string, fn: () => Promise<void>) => {
    setBusyItemId(id);
    try {
      await fn();
      await refresh();
    } finally {
      setBusyItemId(null);
    }
  };

  return {
    status,
    activeCoordinator,
    items,
    rules,
    memories,
    audits,
    loading,
    refreshing,
    loadError,
    flushing,
    busyItemId,
    selectCoord,
    refresh,
    async flushNow() {
      setFlushing(true);
      try {
        await jsonReq(
          '/api/plugins/briefing/triage/flush',
          'POST',
          activeCoordinator ? { coordinatorId: activeCoordinator.id } : {},
        );
        await refresh();
      } finally {
        setFlushing(false);
      }
    },
    async createCoordinator(data: BriefingCoordinatorCreateInput) {
      const res = (await jsonReq('/api/plugins/briefing/coordinators', 'POST', data)) as {
        coordinator: BriefingCoordinator;
      };
      selectCoord(res.coordinator.id);
      await refresh(res.coordinator.id);
    },
    async updateCoordinator(id: string, patch: BriefingCoordinatorPatch) {
      await jsonReq(`/api/plugins/briefing/coordinators/${encodeURIComponent(id)}`, 'PATCH', patch);
      await refresh(id);
    },
    async createSession(data: {
      coordinatorId?: string;
      agent: string;
      cwd?: string;
      deviceId?: string;
    }) {
      const res = (await jsonReq('/api/plugins/briefing/coordinator/create', 'POST', {
        ...data,
        ...(activeCoordinator && !data.coordinatorId && { coordinatorId: activeCoordinator.id }),
      })) as { coordinator: BriefingCoordinator };
      selectCoord(res.coordinator.id);
      await refresh(res.coordinator.id);
    },
    async quickBindSession(sessionId: string) {
      if (activeCoordinator) {
        await jsonReq(
          `/api/plugins/briefing/coordinators/${encodeURIComponent(activeCoordinator.id)}`,
          'PATCH',
          { coordinatorSessionId: sessionId },
        );
        await refresh(activeCoordinator.id);
      } else {
        const res = (await jsonReq('/api/plugins/briefing/coordinators', 'POST', {
          name: pick(isEn, '全局总控', 'Global Coordinator'),
          scope: { kind: 'all' },
          enabled: true,
          coordinatorSessionId: sessionId,
          setAsDefault: true,
        })) as { coordinator: BriefingCoordinator };
        selectCoord(res.coordinator.id);
        await refresh(res.coordinator.id);
      }
    },
    replyItem: (item: BriefingItem, text: string) =>
      withBusyItem(item.id, async () => {
        await jsonReq(`/api/plugins/briefing/items/${encodeURIComponent(item.id)}/reply`, 'POST', {
          text,
          requestId: makeRequestId(),
        });
      }),
    resolveItem: (item: BriefingItem) =>
      withBusyItem(item.id, async () => {
        await jsonReq(
          `/api/plugins/briefing/items/${encodeURIComponent(item.id)}/resolve`,
          'POST',
          {},
        );
      }),
    changeBucket: (item: BriefingItem, bucket: BriefingBucket) =>
      withBusyItem(item.id, async () => {
        await jsonReq(
          `/api/plugins/briefing/items/${encodeURIComponent(item.id)}/bucket`,
          'PATCH',
          {
            bucket,
          },
        );
      }),
    retryTriage: (item: BriefingItem) =>
      withBusyItem(item.id, async () => {
        await jsonReq(
          `/api/plugins/briefing/triage/retry/${encodeURIComponent(item.id)}`,
          'POST',
          {},
        );
      }),
    async markReviewDone() {
      await jsonReq(
        '/api/plugins/briefing/items/mark-review-done',
        'POST',
        activeCoordinator ? { coordinatorId: activeCoordinator.id } : {},
      );
      await refresh();
    },
    async createRule(data: InboxFilterRuleCreateInput) {
      await jsonReq('/api/plugins/briefing/rules', 'POST', data);
      await refresh();
    },
    async updateRule(id: string, patch: InboxFilterRulePatch) {
      await jsonReq(`/api/plugins/briefing/rules/${encodeURIComponent(id)}`, 'PATCH', patch);
      await refresh();
    },
    async deleteRule(id: string) {
      await client.request(`/api/plugins/briefing/rules/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      await refresh();
    },
    async upsertMemory(
      key: string,
      title: string,
      content: string,
      options?: { createOnly?: boolean },
    ) {
      if (options?.createOnly) {
        await jsonReq('/api/plugins/briefing/memories', 'POST', {
          ...(activeCoordinator && { coordinatorId: activeCoordinator.id }),
          key,
          title,
          content,
          createOnly: true,
        });
      } else {
        await jsonReq(`/api/plugins/briefing/memories/${encodeURIComponent(key)}`, 'PUT', {
          ...(activeCoordinator && { coordinatorId: activeCoordinator.id }),
          title,
          content,
          createOnly: false,
        });
      }
      await refresh();
    },
    async deleteMemory(key: string) {
      const qs = activeCoordinator
        ? `?coordinatorId=${encodeURIComponent(activeCoordinator.id)}`
        : '';
      await client.request(`/api/plugins/briefing/memories/${encodeURIComponent(key)}${qs}`, {
        method: 'DELETE',
      });
      await refresh();
    },
  };
}
