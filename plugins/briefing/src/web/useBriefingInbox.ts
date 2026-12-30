import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierSidePaneClient, PierWebPluginHost } from '@ai-pier/core/plugin';
import { getBriefingClientCache, itemsCacheKey } from './briefing-cache.ts';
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

const CATALOG_REFRESH_DEBOUNCE_MS = 500;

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
  auxiliaryOpen?: boolean;
  catalogRevision?: number;
  onEvent?: PierWebPluginHost['onEvent'];
  onBadgeCountChange(count: number): void;
  onStatusChange?(status: BriefingStatusSnapshot): void;
}) {
  const {
    client,
    isEn,
    activeTab,
    auxiliaryOpen = false,
    catalogRevision,
    onEvent,
    onBadgeCountChange,
    onStatusChange,
  } = input;

  const initialCache = getBriefingClientCache(client);
  const activeTabRef = useRef<InboxTab>(activeTab);
  activeTabRef.current = activeTab;
  const auxiliaryOpenRef = useRef<boolean>(auxiliaryOpen);
  auxiliaryOpenRef.current = auxiliaryOpen;

  const [status, setStatus] = useState<BriefingStatusSnapshot | null>(() => initialCache.status);
  const [selectedCoordId, setSelectedCoordId] = useState<string | null>(
    () => initialCache.selectedCoordId,
  );
  const selectedCoordIdRef = useRef<string | null>(initialCache.selectedCoordId);
  const initializedSelection = useRef(initialCache.initializedSelection);
  const refreshSeqRef = useRef(0);
  const auxSeqRef = useRef(0);
  const catalogDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastClientRef = useRef<PierSidePaneClient>(client);
  const prevCatalogRevisionRef = useRef<number | undefined>(catalogRevision);

  const selectCoord = useCallback(
    (nextId: string | null) => {
      selectedCoordIdRef.current = nextId;
      setSelectedCoordId(nextId);
      const cache = getBriefingClientCache(client);
      cache.selectedCoordId = nextId;
      const cachedItems = cache.itemsByKey.get(itemsCacheKey(activeTabRef.current, nextId));
      if (cachedItems) setItems(cachedItems);
      if (nextId) {
        const cachedMemories = cache.memoriesByCoord.get(nextId);
        const cachedAudits = cache.auditsByCoord.get(nextId);
        if (cachedMemories) setMemories(cachedMemories);
        if (cachedAudits) setAudits(cachedAudits);
      } else {
        setMemories([]);
        setAudits([]);
      }
    },
    [client],
  );

  const [items, setItems] = useState<BriefingItem[]>(
    () => initialCache.itemsByKey.get(itemsCacheKey(activeTab, initialCache.selectedCoordId)) ?? [],
  );
  const [rules, setRules] = useState<InboxFilterRule[]>(() => initialCache.rules ?? []);
  const [memories, setMemories] = useState<BriefingMemoryEntry[]>(() =>
    initialCache.selectedCoordId
      ? (initialCache.memoriesByCoord.get(initialCache.selectedCoordId) ?? [])
      : [],
  );
  const [audits, setAudits] = useState<BriefingAuditRecord[]>(() =>
    initialCache.selectedCoordId
      ? (initialCache.auditsByCoord.get(initialCache.selectedCoordId) ?? [])
      : [],
  );
  const [loading, setLoading] = useState(() => initialCache.status === null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  // Sync local state if the host swaps PierSidePaneClient instances (e.g., account switch).
  useEffect(() => {
    if (lastClientRef.current === client) return;
    lastClientRef.current = client;
    const cache = getBriefingClientCache(client);
    selectedCoordIdRef.current = cache.selectedCoordId;
    initializedSelection.current = cache.initializedSelection;
    setStatus(cache.status);
    setSelectedCoordId(cache.selectedCoordId);
    setItems(
      cache.itemsByKey.get(itemsCacheKey(activeTabRef.current, cache.selectedCoordId)) ?? [],
    );
    setRules(cache.rules ?? []);
    setMemories(
      cache.selectedCoordId ? (cache.memoriesByCoord.get(cache.selectedCoordId) ?? []) : [],
    );
    setAudits(cache.selectedCoordId ? (cache.auditsByCoord.get(cache.selectedCoordId) ?? []) : []);
    setLoading(cache.status === null);
    setLoadError(null);
  }, [client]);

  const refreshAuxiliary = useCallback(
    async (explicitCoordId?: string | null) => {
      const seq = ++auxSeqRef.current;
      const coordId = explicitCoordId !== undefined ? explicitCoordId : selectedCoordIdRef.current;
      try {
        const [nextRules, nextMemories, nextAudits] = await Promise.all([
          client.request<{ rules: InboxFilterRule[] }>('/api/plugins/briefing/rules'),
          coordId
            ? client.request<{ memories: BriefingMemoryEntry[] }>(
                `/api/plugins/briefing/memories?coordinatorId=${encodeURIComponent(coordId)}`,
              )
            : Promise.resolve({ memories: [] }),
          coordId
            ? client.request<{ audits: BriefingAuditRecord[] }>(
                `/api/plugins/briefing/audits?limit=30&coordinatorId=${encodeURIComponent(coordId)}`,
              )
            : Promise.resolve({ audits: [] }),
        ]);
        if (seq !== auxSeqRef.current) return;
        const cache = getBriefingClientCache(client);
        cache.rules = nextRules.rules;
        if (coordId) {
          cache.memoriesByCoord.set(coordId, nextMemories.memories);
          cache.auditsByCoord.set(coordId, nextAudits.audits);
        }
        setRules(nextRules.rules);
        setMemories(nextMemories.memories);
        setAudits(nextAudits.audits);
      } catch (err) {
        if (seq !== auxSeqRef.current) return;
        console.warn(
          '[pier.briefing] Auxiliary drawer refresh failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [client],
  );

  const refresh = useCallback(
    async (
      explicitCoordId?: string | null,
      options?: { fresh?: boolean; includeAuxiliary?: boolean },
    ) => {
      if (catalogDebounceRef.current !== undefined) {
        clearTimeout(catalogDebounceRef.current);
        catalogDebounceRef.current = undefined;
      }
      const seq = ++refreshSeqRef.current;
      const currentTab = activeTabRef.current;
      const guessedCoordId =
        explicitCoordId !== undefined ? explicitCoordId : selectedCoordIdRef.current;
      const statusUrl = options?.fresh
        ? '/api/plugins/briefing/status?fresh=1'
        : '/api/plugins/briefing/status';
      const guessedItemsUrl = buildItemsQueryForTab(currentTab, guessedCoordId);

      setRefreshing(true);
      try {
        const [nextStatus, guessedItems] = await Promise.all([
          client.request<BriefingStatusSnapshot>(statusUrl),
          client.request<{ items: BriefingItem[] }>(guessedItemsUrl),
        ]);
        if (seq !== refreshSeqRef.current) return;

        let activeId = explicitCoordId !== undefined ? explicitCoordId : selectedCoordIdRef.current;
        if (!initializedSelection.current && explicitCoordId === undefined) {
          initializedSelection.current = true;
          activeId = nextStatus.activeCoordinatorId ?? null;
        }
        if (activeId && !nextStatus.coordinators.some((c) => c.id === activeId)) {
          activeId = nextStatus.coordinators[0]?.id ?? null;
        }

        const nextItems =
          activeId === guessedCoordId
            ? guessedItems
            : await client.request<{ items: BriefingItem[] }>(
                buildItemsQueryForTab(currentTab, activeId),
              );
        if (seq !== refreshSeqRef.current) return;

        if (activeId !== selectedCoordIdRef.current) {
          selectedCoordIdRef.current = activeId;
          setSelectedCoordId(activeId);
        }

        const cache = getBriefingClientCache(client);
        cache.status = nextStatus;
        cache.selectedCoordId = activeId;
        cache.initializedSelection = initializedSelection.current;
        cache.itemsByKey.set(itemsCacheKey(currentTab, activeId), nextItems.items);

        setStatus(nextStatus);
        setItems(nextItems.items);
        setLoadError(null);
        onBadgeCountChange(nextStatus.counts.actionNeeded);
        onStatusChange?.(nextStatus);

        if (options?.includeAuxiliary || auxiliaryOpenRef.current) {
          void refreshAuxiliary(activeId);
        }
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
    [client, onBadgeCountChange, onStatusChange, refreshAuxiliary],
  );

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // Immediate refresh on mount, client change, or tab switch (with instant cached items swap).
  useEffect(() => {
    const cache = getBriefingClientCache(client);
    const cachedItems = cache.itemsByKey.get(itemsCacheKey(activeTab, selectedCoordIdRef.current));
    if (cachedItems) setItems(cachedItems);
    void refresh();
  }, [client, refresh, activeTab]);

  // Trailing debounce for background catalogRevision updates to prevent request storms.
  useEffect(() => {
    if (prevCatalogRevisionRef.current === catalogRevision) return;
    prevCatalogRevisionRef.current = catalogRevision;
    if (catalogDebounceRef.current !== undefined) clearTimeout(catalogDebounceRef.current);
    catalogDebounceRef.current = setTimeout(() => {
      catalogDebounceRef.current = undefined;
      void refreshRef.current();
    }, CATALOG_REFRESH_DEBOUNCE_MS);
    return () => {
      if (catalogDebounceRef.current !== undefined) {
        clearTimeout(catalogDebounceRef.current);
        catalogDebounceRef.current = undefined;
      }
    };
  }, [catalogRevision]);

  // Lazy-load rules, memories, and audits only when config drawer / command bar / teach modal is open.
  useEffect(() => {
    if (!auxiliaryOpen) return;
    const cache = getBriefingClientCache(client);
    if (cache.rules) setRules(cache.rules);
    if (selectedCoordId) {
      const cachedMemories = cache.memoriesByCoord.get(selectedCoordId);
      const cachedAudits = cache.auditsByCoord.get(selectedCoordId);
      if (cachedMemories) setMemories(cachedMemories);
      if (cachedAudits) setAudits(cachedAudits);
    }
    void refreshAuxiliary(selectedCoordId);
  }, [auxiliaryOpen, client, selectedCoordId, refreshAuxiliary]);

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
      await refresh(undefined, { includeAuxiliary: true });
    },
    async updateRule(id: string, patch: InboxFilterRulePatch) {
      await jsonReq(`/api/plugins/briefing/rules/${encodeURIComponent(id)}`, 'PATCH', patch);
      await refresh(undefined, { includeAuxiliary: true });
    },
    async deleteRule(id: string) {
      await client.request(`/api/plugins/briefing/rules/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      await refresh(undefined, { includeAuxiliary: true });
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
      await refresh(undefined, { includeAuxiliary: true });
    },
    async deleteMemory(key: string) {
      const qs = activeCoordinator
        ? `?coordinatorId=${encodeURIComponent(activeCoordinator.id)}`
        : '';
      await client.request(`/api/plugins/briefing/memories/${encodeURIComponent(key)}${qs}`, {
        method: 'DELETE',
      });
      await refresh(undefined, { includeAuxiliary: true });
    },
  };
}
