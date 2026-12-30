import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierEvent } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type {
  CaptainChoiceRecord,
  CaptainInboxItem,
  CaptainInstance,
  CaptainPolicyEntry,
  CaptainProjectionResponse,
  CaptainRouteRecord,
  CaptainStatusResponse,
} from '../model.ts';
import { CaptainWebApi, generateClientUuid, type StartCaptainRequest } from './api.ts';

export interface UseCaptainStateOptions {
  client: PierSidePaneClient;
  onEvent?: (listener: (event: PierEvent) => void) => () => void;
  onPluginEvent?: (pluginIdOrType: string, listener: (event: PierEvent) => void) => () => void;
  onPendingCountChange?: (count: number) => void;
}

export interface CaptainStateResult {
  loading: boolean;
  error: string | null;
  status: CaptainStatusResponse | null;
  captains: readonly CaptainInstance[];
  defaultCaptainId?: string;
  activeCaptain: CaptainInstance | null;
  setActiveCaptainId: (id: string) => void;
  inboxItems: readonly CaptainInboxItem[];
  pendingItems: readonly CaptainInboxItem[];
  historyItems: readonly CaptainInboxItem[];
  routes: readonly CaptainRouteRecord[];
  choices: readonly CaptainChoiceRecord[];
  policies: readonly CaptainPolicyEntry[];
  projection: CaptainProjectionResponse | null;
  toast: string | null;
  showToast: (msg: string) => void;
  refreshAll: () => Promise<void>;
  startCaptain: (input: StartCaptainRequest) => Promise<CaptainInstance>;
  deleteCaptain: (id: string) => Promise<void>;
  resolveChoice: (choice: CaptainChoiceRecord, optionId: string) => Promise<void>;
  replyInbox: (item: CaptainInboxItem, text: string) => Promise<void>;
  snoozeInbox: (item: CaptainInboxItem) => Promise<void>;
  dismissInbox: (item: CaptainInboxItem) => Promise<void>;
  updateExclusion: (
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ) => Promise<void>;
  upsertPolicy: (key: string, value: string) => Promise<void>;
  deletePolicy: (key: string) => Promise<void>;
  manageMatters: (action: 'install' | 'enable') => Promise<void>;
}

const CAPTAIN_EVENT_TYPES = new Set([
  'plugin.captain.route.dispatched',
  'plugin.captain.choice.pending',
  'plugin.captain.choice.resolved',
  'plugin.captain.inbox.updated',
  'plugin.captain.digest.ready',
  'plugin.captain.digest.generated',
]);

export function useCaptainState({
  client,
  onEvent,
  onPluginEvent,
  onPendingCountChange,
}: UseCaptainStateOptions): CaptainStateResult {
  const api = useMemo(() => new CaptainWebApi(client), [client]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<CaptainStatusResponse | null>(null);
  const [captains, setCaptains] = useState<CaptainInstance[]>([]);
  const [defaultCaptainId, setDefaultCaptainId] = useState<string | undefined>(undefined);
  const [selectedCaptainId, setSelectedCaptainId] = useState<string | undefined>(undefined);
  const [inboxItems, setInboxItems] = useState<CaptainInboxItem[]>([]);
  const [routes, setRoutes] = useState<CaptainRouteRecord[]>([]);
  const [choices, setChoices] = useState<CaptainChoiceRecord[]>([]);
  const [policies, setPolicies] = useState<CaptainPolicyEntry[]>([]);
  const [projection, setProjection] = useState<CaptainProjectionResponse | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seqRef = useRef(0);
  const selectedIdRef = useRef<string | undefined>(undefined);
  selectedIdRef.current = selectedCaptainId;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = undefined;
      setToast(null);
    }, 2800);
  }, []);

  const loadForCaptain = useCallback(
    async (captainId: string | undefined, seq: number) => {
      const [inboxRes, routesRes, choicesRes, projRes, policyRes] = await Promise.all([
        api.listInbox(captainId),
        api.listRoutes(captainId),
        api.listPendingChoices(captainId),
        api.getProjection(captainId),
        captainId ? api.listPolicies(captainId) : Promise.resolve({ policies: [] }),
      ]);
      if (seq !== seqRef.current) return;
      setInboxItems(inboxRes.items);
      setRoutes(routesRes.routes);
      setChoices(choicesRes.choices);
      setProjection(projRes);
      setPolicies(policyRes.policies);
    },
    [api],
  );

  const refreshAll = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const [nextStatus, capRes] = await Promise.all([api.getStatus(), api.listCaptains()]);
      if (seq !== seqRef.current) return;
      setStatus(nextStatus);
      setCaptains(capRes.captains);
      setDefaultCaptainId(capRes.defaultCaptainId);
      onPendingCountChange?.(nextStatus.pendingCount);

      const currentSelected = selectedIdRef.current;
      const resolvedId =
        capRes.captains.find((c) => c.id === currentSelected)?.id ??
        capRes.captains.find((c) => c.id === capRes.defaultCaptainId)?.id ??
        capRes.captains[0]?.id;

      if (resolvedId !== currentSelected) {
        setSelectedCaptainId(resolvedId);
      }
      await loadForCaptain(resolvedId, seq);
      if (seq === seqRef.current) {
        setError(null);
        setLoading(false);
      }
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  }, [api, loadForCaptain, onPendingCountChange]);

  const scheduleRefresh = useCallback(() => {
    if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      void refreshAll();
    }, 120);
  }, [refreshAll]);

  useEffect(() => {
    void refreshAll();
    return () => {
      if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
      if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current);
    };
  }, [refreshAll]);

  // Subscribe to real-time SSE events (zero polling).
  useEffect(() => {
    const handleEvent = (event: PierEvent) => {
      if (CAPTAIN_EVENT_TYPES.has(event.type)) {
        scheduleRefresh();
      }
    };
    const unsubPlugin = onPluginEvent?.('*', handleEvent);
    const unsubHost = !unsubPlugin ? onEvent?.(handleEvent) : undefined;
    return () => {
      unsubPlugin?.();
      unsubHost?.();
    };
  }, [onEvent, onPluginEvent, scheduleRefresh]);

  const setActiveCaptainId = useCallback(
    (id: string) => {
      setSelectedCaptainId(id);
      const seq = ++seqRef.current;
      void loadForCaptain(id, seq).catch((err) => {
        if (seq === seqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    },
    [loadForCaptain],
  );

  const activeCaptain = useMemo(
    () => captains.find((c) => c.id === selectedCaptainId) ?? captains[0] ?? null,
    [captains, selectedCaptainId],
  );

  const pendingItems = useMemo(
    () => inboxItems.filter((item) => item.state === 'open'),
    [inboxItems],
  );

  const historyItems = useMemo(
    () => inboxItems.filter((item) => item.state !== 'open'),
    [inboxItems],
  );

  const startCaptain = useCallback(
    async (input: StartCaptainRequest) => {
      const res = await api.startCaptain({
        ...input,
        requestId: input.requestId ?? generateClientUuid(),
      });
      setSelectedCaptainId(res.captain.id);
      await refreshAll();
      return res.captain;
    },
    [api, refreshAll],
  );

  const deleteCaptain = useCallback(
    async (id: string) => {
      await api.deleteCaptain(id);
      await refreshAll();
    },
    [api, refreshAll],
  );

  const resolveChoice = useCallback(
    async (choice: CaptainChoiceRecord, optionId: string) => {
      await api.resolveChoice(choice.id, optionId, choice.version);
      await refreshAll();
    },
    [api, refreshAll],
  );

  const replyInbox = useCallback(
    async (item: CaptainInboxItem, text: string) => {
      await api.replyInbox(item.id, text, item.version, generateClientUuid());
      await refreshAll();
    },
    [api, refreshAll],
  );

  const snoozeInbox = useCallback(
    async (item: CaptainInboxItem) => {
      await api.snoozeInbox(item.id, item.version, 30);
      await refreshAll();
    },
    [api, refreshAll],
  );

  const dismissInbox = useCallback(
    async (item: CaptainInboxItem) => {
      await api.dismissInbox(item.id, item.version);
      await refreshAll();
    },
    [api, refreshAll],
  );

  const updateExclusion = useCallback(
    async (matterId: string, mode: 'mute' | 'unmute' | 'isolate' | 'unisolate') => {
      if (!activeCaptain) return;
      await api.updateExclusion(activeCaptain.id, matterId, mode);
      await refreshAll();
    },
    [activeCaptain, api, refreshAll],
  );

  const upsertPolicy = useCallback(
    async (key: string, value: string) => {
      if (!activeCaptain) return;
      await api.upsertPolicy(activeCaptain.id, key, value);
      await refreshAll();
    },
    [activeCaptain, api, refreshAll],
  );

  const deletePolicy = useCallback(
    async (key: string) => {
      if (!activeCaptain) return;
      await api.deletePolicy(activeCaptain.id, key);
      await refreshAll();
    },
    [activeCaptain, api, refreshAll],
  );

  const manageMatters = useCallback(
    async (action: 'install' | 'enable') => {
      await api.manageMatters(action);
      await refreshAll();
    },
    [api, refreshAll],
  );

  return {
    loading,
    error,
    status,
    captains,
    defaultCaptainId,
    activeCaptain,
    setActiveCaptainId,
    inboxItems,
    pendingItems,
    historyItems,
    routes,
    choices,
    policies,
    projection,
    toast,
    showToast,
    refreshAll,
    startCaptain,
    deleteCaptain,
    resolveChoice,
    replyInbox,
    snoozeInbox,
    dismissInbox,
    updateExclusion,
    upsertPolicy,
    deletePolicy,
    manageMatters,
  };
}
