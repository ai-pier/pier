import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierEvent } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type {
  CaptainBootstrapDigest,
  CaptainChoiceRecord,
  CaptainDecisionCard,
  CaptainInstance,
  CaptainRunningMatterSummary,
  CaptainTriagePolicy,
  MattersDependency,
} from '../model.ts';
import {
  CaptainWebApi,
  generateClientUuid,
  type DecideInboxRequest,
  type HandoverCaptainApiResponse,
  type HandoverCaptainRequest,
  type StartCaptainRequest,
} from './api.ts';
import type { CaptainReceiptNote } from './CaptainComposerDock.tsx';

export interface UseCaptainStateOptions {
  client: PierSidePaneClient;
  visible: boolean;
  onEvent?: (listener: (event: PierEvent) => void) => () => void;
  onPluginEvent?: (pluginIdOrType: string, listener: (event: PierEvent) => void) => () => void;
  onPendingCountChange?: (count: number) => void;
}

export interface CaptainMattersStatus {
  dependency: MattersDependency;
  message?: string;
}

export interface CaptainStateResult {
  loading: boolean;
  error: string | null;
  revision: string | null;
  captain: CaptainInstance | null;
  captains: readonly CaptainInstance[];
  managedMatterCount: number;
  decisions: readonly CaptainDecisionCard[];
  runningMatters: readonly CaptainRunningMatterSummary[];
  digest: CaptainBootstrapDigest;
  policies: readonly CaptainTriagePolicy[];
  choices: readonly CaptainChoiceRecord[];
  mattersStatus: CaptainMattersStatus | null;
  receiptNotes: readonly CaptainReceiptNote[];
  toast: string | null;
  showToast: (msg: string) => void;
  pushReceiptNote: (icon: CaptainReceiptNote['icon'], text: string) => void;
  dismissReceiptNote: (id: string) => void;
  setActiveCaptainId: (id: string) => void;
  refreshBootstrap: (opts?: { includeChoices?: boolean; digestLimit?: number }) => Promise<void>;
  loadMoreDigest: () => void;
  startCaptain: (input: StartCaptainRequest) => Promise<CaptainInstance>;
  handoverCaptain: (input?: HandoverCaptainRequest) => Promise<HandoverCaptainApiResponse>;
  deleteCaptain: (id: string) => Promise<void>;
  decideDecision: (card: CaptainDecisionCard, input: DecideInboxRequest) => Promise<string>;
  dismissDecision: (card: CaptainDecisionCard, reason?: string) => Promise<void>;
  learnProgress: (card: CaptainDecisionCard, scope?: 'matter' | 'global') => Promise<void>;
  deleteTriagePolicy: (policyId: string) => Promise<void>;
  updateExclusion: (
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ) => Promise<void>;
  setStandaloneWatch: (enabled: boolean) => Promise<void>;
  updateSessionMute: (sessionId: string, mode: 'mute' | 'unmute') => Promise<void>;
  resolveChoice: (choice: CaptainChoiceRecord, optionId: string) => Promise<void>;
  manageMatters: (action: 'install' | 'enable') => Promise<void>;
}

const EMPTY_DIGEST: CaptainBootstrapDigest = {
  todayCount: 0,
  hasMore: false,
  needsLook: false,
  unseenCount: 0,
  entries: [],
  actionCount: 0,
  hasMoreActions: false,
  actionEntries: [],
};

const CAPTAIN_BOOTSTRAP_EVENTS = new Set([
  'plugin.captain.route.dispatched',
  'plugin.captain.choice.pending',
  'plugin.captain.choice.resolved',
  'plugin.captain.inbox.updated',
  'plugin.captain.digest.ready',
  'plugin.captain.digest.generated',
  'plugin.captain.handover.completed',
]);

const CAPTAIN_CHOICE_EVENTS = new Set([
  'plugin.captain.choice.pending',
  'plugin.captain.choice.resolved',
]);

const HOST_RUNTIME_BOOTSTRAP_EVENTS = new Set([
  'session.activity',
  'session.discovered',
  'session.updated',
  'session.failed',
  'session.removed',
  'session.created',
  'session.deleted',
  'attention.changed',
  'turn.started',
  'turn.preparing',
  'turn.waiting',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'approval.requested',
  'approval.resolved',
  'workspace.changed',
]);

const CAPTAIN_EVENT_DEBOUNCE_MS = 120;
const HOST_EVENT_DEBOUNCE_MS = 260;

export function useCaptainState({
  client,
  visible,
  onEvent,
  onPluginEvent,
  onPendingCountChange,
}: UseCaptainStateOptions): CaptainStateResult {
  const api = useMemo(() => new CaptainWebApi(client), [client]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  const [captain, setCaptain] = useState<CaptainInstance | null>(null);
  const [captains, setCaptains] = useState<CaptainInstance[]>([]);
  const [selectedCaptainId, setSelectedCaptainId] = useState<string | undefined>(undefined);
  const [managedMatterCount, setManagedMatterCount] = useState(0);
  const [decisions, setDecisions] = useState<CaptainDecisionCard[]>([]);
  const [runningMatters, setRunningMatters] = useState<CaptainRunningMatterSummary[]>([]);
  const [digest, setDigest] = useState<CaptainBootstrapDigest>(EMPTY_DIGEST);
  const [policies, setPolicies] = useState<CaptainTriagePolicy[]>([]);
  const [choices, setChoices] = useState<CaptainChoiceRecord[]>([]);
  const [mattersStatus, setMattersStatus] = useState<CaptainMattersStatus | null>(null);
  const [receiptNotes, setReceiptNotes] = useState<CaptainReceiptNote[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const selectedIdRef = useRef<string | undefined>(selectedCaptainId);
  selectedIdRef.current = selectedCaptainId;
  const hasLoadedRef = useRef(false);
  const hasLoadedChoicesRef = useRef(false);
  const checkedMattersRef = useRef(false);
  const dirtyWhileHiddenRef = useRef(false);
  const choicesDirtyRef = useRef(false);
  const seqRef = useRef(0);
  const digestLimitRef = useRef(50);
  const debounceDueAtRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noteTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingDecisionReqRef = useRef<Map<string, { sig: string; requestId: string }>>(new Map());

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = undefined;
      setToast(null);
    }, 2600);
  }, []);

  const dismissReceiptNote = useCallback((id: string) => {
    const timer = noteTimersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      noteTimersRef.current.delete(id);
    }
    setReceiptNotes((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushReceiptNote = useCallback((icon: CaptainReceiptNote['icon'], text: string) => {
    const id = generateClientUuid();
    setReceiptNotes((prev) => [...prev.slice(-2), { id, icon, text }]);
    const timer = setTimeout(() => {
      noteTimersRef.current.delete(id);
      setReceiptNotes((prev) => prev.filter((item) => item.id !== id));
    }, 9000);
    noteTimersRef.current.set(id, timer);
  }, []);

  const checkMattersStatusOnce = useCallback(async () => {
    try {
      const status = await api.getStatus();
      setMattersStatus({
        dependency: status.mattersDependency,
        ...(status.mattersMessage && { message: status.mattersMessage }),
      });
    } catch (err) {
      console.warn(
        '[pier.captain] Matters dependency probe failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }, [api]);

  const refreshBootstrap = useCallback(
    async (opts?: { includeChoices?: boolean; captainId?: string; digestLimit?: number }) => {
      const seq = ++seqRef.current;
      const targetId = opts && 'captainId' in opts ? opts.captainId : selectedIdRef.current;
      if (opts?.digestLimit !== undefined) {
        digestLimitRef.current = opts.digestLimit;
      }
      try {
        const snap = await api.getBootstrap({
          ...(targetId && { captainId: targetId }),
          digestLimit: digestLimitRef.current,
        });
        if (seq !== seqRef.current) return;
        hasLoadedRef.current = true;
        dirtyWhileHiddenRef.current = false;
        setRevision(snap.revision);
        setCaptain(snap.captain);
        setCaptains(snap.captains);
        setManagedMatterCount(snap.managedMatterCount);
        setDecisions(snap.decisions);
        setRunningMatters(snap.runningMatters);
        setDigest(snap.digest);
        setPolicies(snap.policies);
        setError(null);
        setLoading(false);
        onPendingCountChange?.(snap.decisions.length);

        const prevResolvedId = selectedIdRef.current;
        const resolvedId = snap.captain?.id;
        const captainChanged = resolvedId !== prevResolvedId;
        if (captainChanged) {
          selectedIdRef.current = resolvedId;
          setSelectedCaptainId(resolvedId);
        }

        // Only probe Matters dependency once when onboarding or no matters are visible yet.
        if (!checkedMattersRef.current && (!snap.captain || snap.managedMatterCount === 0)) {
          checkedMattersRef.current = true;
          void checkMattersStatusOnce();
        }

        if (Array.isArray(snap.choices)) {
          choicesDirtyRef.current = false;
          hasLoadedChoicesRef.current = true;
          setChoices(snap.choices);
        } else if (!resolvedId) {
          choicesDirtyRef.current = false;
          hasLoadedChoicesRef.current = true;
          setChoices([]);
        } else if (
          !hasLoadedChoicesRef.current ||
          captainChanged ||
          opts?.includeChoices ||
          choicesDirtyRef.current
        ) {
          choicesDirtyRef.current = false;
          hasLoadedChoicesRef.current = true;
          const choiceRes = await api.listPendingChoices(resolvedId);
          if (seq === seqRef.current) {
            setChoices(choiceRes.choices);
          }
        }
      } catch (err) {
        if (seq !== seqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [api, checkMattersStatusOnce, onPendingCountChange],
  );

  const scheduleBootstrapRefresh = useCallback(
    (includeChoices = false, delayMs = CAPTAIN_EVENT_DEBOUNCE_MS) => {
      if (includeChoices) choicesDirtyRef.current = true;
      if (!visibleRef.current) {
        dirtyWhileHiddenRef.current = true;
        return;
      }
      const nextDueAt = Date.now() + delayMs;
      if (debounceTimerRef.current !== undefined) {
        if (debounceDueAtRef.current <= nextDueAt) return;
        clearTimeout(debounceTimerRef.current);
      }
      debounceDueAtRef.current = nextDueAt;
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = undefined;
        debounceDueAtRef.current = 0;
        void refreshBootstrap({ includeChoices: choicesDirtyRef.current });
      }, delayMs);
    },
    [refreshBootstrap],
  );

  const loadMoreDigest = useCallback(() => {
    const nextLimit = Math.min(200, digestLimitRef.current + 50);
    if (nextLimit === digestLimitRef.current) return;
    void refreshBootstrap({ digestLimit: nextLimit });
  }, [refreshBootstrap]);

  // Pause background refreshes while hidden; resume immediately on return if dirty or first mount.
  useEffect(() => {
    if (!visible) {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      return;
    }
    if (!hasLoadedRef.current || dirtyWhileHiddenRef.current) {
      void refreshBootstrap({
        includeChoices: !hasLoadedRef.current || choicesDirtyRef.current,
      });
    }
  }, [visible, refreshBootstrap]);

  // Cleanup timers on unmount only.
  useEffect(() => {
    const timers = noteTimersRef.current;
    const pendingDecisionReqs = pendingDecisionReqRef.current;
    return () => {
      if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
      if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      pendingDecisionReqs.clear();
    };
  }, []);

  // Real-time SSE delta subscription (zero setInterval polling).
  // Subscribe to BOTH plugin events and host runtime/workspace events so Captain UI
  // stays live-synced whenever any session or delegation changes state.
  useEffect(() => {
    const handlePluginEvent = (event: PierEvent) => {
      if (CAPTAIN_BOOTSTRAP_EVENTS.has(event.type)) {
        scheduleBootstrapRefresh(CAPTAIN_CHOICE_EVENTS.has(event.type), CAPTAIN_EVENT_DEBOUNCE_MS);
        return;
      }
      if (event.type.startsWith('plugin.matters.')) {
        scheduleBootstrapRefresh(false, HOST_EVENT_DEBOUNCE_MS);
      }
    };
    const unsubPlugin = onPluginEvent?.('*', handlePluginEvent);
    const handleHostEvent = (event: PierEvent) => {
      if (!unsubPlugin) {
        if (CAPTAIN_BOOTSTRAP_EVENTS.has(event.type)) {
          scheduleBootstrapRefresh(
            CAPTAIN_CHOICE_EVENTS.has(event.type),
            CAPTAIN_EVENT_DEBOUNCE_MS,
          );
          return;
        }
        if (event.type.startsWith('plugin.matters.')) {
          scheduleBootstrapRefresh(false, HOST_EVENT_DEBOUNCE_MS);
          return;
        }
      }
      if (HOST_RUNTIME_BOOTSTRAP_EVENTS.has(event.type)) {
        scheduleBootstrapRefresh(false, HOST_EVENT_DEBOUNCE_MS);
      }
    };
    const unsubHost = onEvent?.(handleHostEvent);
    return () => {
      unsubPlugin?.();
      unsubHost?.();
    };
  }, [onEvent, onPluginEvent, scheduleBootstrapRefresh]);

  const setActiveCaptainId = useCallback(
    (id: string) => {
      selectedIdRef.current = id;
      setSelectedCaptainId(id);
      void refreshBootstrap({ captainId: id, includeChoices: true });
    },
    [refreshBootstrap],
  );

  const startCaptain = useCallback(
    async (input: StartCaptainRequest) => {
      const res = await api.startCaptain({
        ...input,
        requestId: input.requestId ?? generateClientUuid(),
      });
      selectedIdRef.current = res.captain.id;
      setSelectedCaptainId(res.captain.id);
      await refreshBootstrap({ captainId: res.captain.id, includeChoices: true });
      return res.captain;
    },
    [api, refreshBootstrap],
  );

  const handoverCaptain = useCallback(
    async (input: HandoverCaptainRequest = {}): Promise<HandoverCaptainApiResponse> => {
      if (!captain) {
        throw new Error('No active captain instance available for handover.');
      }
      const res = await api.handoverCaptain(captain.id, {
        ...input,
        requestId: input.requestId ?? generateClientUuid(),
      });
      setCaptain(res.captain);
      await refreshBootstrap({ captainId: res.captain.id, includeChoices: true });
      return res;
    },
    [api, captain, refreshBootstrap],
  );

  const deleteCaptain = useCallback(
    async (id: string) => {
      await api.deleteCaptain(id);
      if (selectedIdRef.current === id) {
        selectedIdRef.current = undefined;
        setSelectedCaptainId(undefined);
      }
      await refreshBootstrap({ captainId: undefined, includeChoices: true });
    },
    [api, refreshBootstrap],
  );

  const decideDecision = useCallback(
    async (card: CaptainDecisionCard, input: DecideInboxRequest): Promise<string> => {
      const sig = JSON.stringify({
        o: input.optionId ?? '',
        r: input.replyText ?? '',
        d: Boolean(input.delegateToCaptain),
      });
      const existingPending = pendingDecisionReqRef.current.get(card.id);
      const requestId =
        input.requestId ??
        (existingPending?.sig === sig ? existingPending.requestId : generateClientUuid());
      if (!input.requestId) {
        pendingDecisionReqRef.current.set(card.id, { sig, requestId });
      }
      try {
        const res = await api.decideInbox(card.id, {
          ...input,
          requestId,
        });
        pendingDecisionReqRef.current.delete(card.id);
        setDecisions((prev) => {
          const next = prev.filter((d) => d.id !== card.id);
          onPendingCountChange?.(next.length);
          return next;
        });
        void refreshBootstrap();
        return res.receiptNote;
      } catch (err) {
        void refreshBootstrap();
        throw err;
      }
    },
    [api, onPendingCountChange, refreshBootstrap],
  );

  const dismissDecision = useCallback(
    async (card: CaptainDecisionCard, reason?: string) => {
      await api.dismissInbox(card.id, reason ? { reason } : {});
      setDecisions((prev) => {
        const next = prev.filter((d) => d.id !== card.id);
        onPendingCountChange?.(next.length);
        return next;
      });
      void refreshBootstrap();
    },
    [api, onPendingCountChange, refreshBootstrap],
  );

  const learnProgress = useCallback(
    async (card: CaptainDecisionCard, scope: 'matter' | 'global' = 'matter') => {
      const res = await api.learnProgress(card.id, { scope });
      setDecisions((prev) => {
        const next = prev.filter((d) => d.id !== card.id);
        onPendingCountChange?.(next.length);
        return next;
      });
      setPolicies((prev) => [res.policy, ...prev.filter((p) => p.id !== res.policy.id)]);
      void refreshBootstrap();
    },
    [api, onPendingCountChange, refreshBootstrap],
  );

  const deleteTriagePolicy = useCallback(
    async (policyId: string) => {
      await api.deleteTriagePolicy(policyId);
      setPolicies((prev) => prev.filter((p) => p.id !== policyId));
      void refreshBootstrap();
    },
    [api, refreshBootstrap],
  );

  const updateExclusion = useCallback(
    async (matterId: string, mode: 'mute' | 'unmute' | 'isolate' | 'unisolate') => {
      if (!captain) return;
      await api.updateExclusion(captain.id, matterId, mode);
      await refreshBootstrap();
    },
    [api, captain, refreshBootstrap],
  );

  const setStandaloneWatch = useCallback(
    async (enabled: boolean) => {
      if (!captain) return;
      await api.setStandaloneWatch(captain.id, enabled);
      await refreshBootstrap();
    },
    [api, captain, refreshBootstrap],
  );

  const updateSessionMute = useCallback(
    async (sessionId: string, mode: 'mute' | 'unmute') => {
      if (!captain) return;
      await api.updateSessionMute(captain.id, sessionId, mode);
      await refreshBootstrap();
    },
    [api, captain, refreshBootstrap],
  );

  const resolveChoice = useCallback(
    async (choice: CaptainChoiceRecord, optionId: string) => {
      await api.resolveChoice(choice.id, optionId, choice.version);
      setChoices((prev) => prev.filter((c) => c.id !== choice.id));
      await refreshBootstrap({ includeChoices: true });
    },
    [api, refreshBootstrap],
  );

  const manageMatters = useCallback(
    async (action: 'install' | 'enable') => {
      await api.manageMatters(action);
      checkedMattersRef.current = false;
      await checkMattersStatusOnce();
      await refreshBootstrap();
    },
    [api, checkMattersStatusOnce, refreshBootstrap],
  );

  return {
    loading,
    error,
    revision,
    captain,
    captains,
    managedMatterCount,
    decisions,
    runningMatters,
    digest,
    policies,
    choices,
    mattersStatus,
    receiptNotes,
    toast,
    showToast,
    pushReceiptNote,
    dismissReceiptNote,
    setActiveCaptainId,
    refreshBootstrap,
    loadMoreDigest,
    startCaptain,
    handoverCaptain,
    deleteCaptain,
    decideDecision,
    dismissDecision,
    learnProgress,
    deleteTriagePolicy,
    updateExclusion,
    setStandaloneWatch,
    updateSessionMute,
    resolveChoice,
    manageMatters,
  };
}
