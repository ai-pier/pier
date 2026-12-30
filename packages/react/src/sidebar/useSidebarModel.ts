import { useCallback, useDeferredValue, useMemo, useRef, useState, useEffect } from 'react';
import {
  agentName,
  isDismissibleAttention,
  isEffectiveAttentionSession,
  isEffectivelyArchivedSession,
  isLiveRunningActivity,
  isRecentFailedSession,
  isSessionAttentionDismissed,
  nextAttentionExpiryMs,
  summarizeSessionTriage,
  type Agent,
  type Session,
} from '@ai-pier/core';
import type { PierWebPluginRuntime } from '@ai-pier/sdk';
import { basenameOf } from '../primitives/shared.ts';
import { centerDeviceLabel } from './Badges.tsx';
import {
  filterSidebarSearchCommands,
  getSessionSearchText,
  matchesSessionSearch,
} from './search-index.ts';
import type { PierSessionSidebarProps, GroupMode, TriageFilter } from './types.ts';
import type { useSidebarData } from './useSidebarData.ts';

export { getSessionSearchText, matchesSessionSearch };

const MAX_TIMEOUT_MS = 2_147_483_647;

function isRunningSession(session: Session) {
  return isLiveRunningActivity(session.activity);
}

export function isEffectivelyArchived(session: Pick<Session, 'activity' | 'archived'>): boolean {
  return isEffectivelyArchivedSession(session);
}

const EMPTY_LABEL_MAP: ReadonlyMap<string, string> = new Map();

const unpartitioned = {
  hidden: new Set<string>(),
  attention: new Set<string>(),
  suppressedFailureAttention: new Set<string>(),
  labels: new Map<string, string>(),
  pills: undefined,
  groups: false,
  suppressStandalone: false,
  standaloneFocused: false,
  suppressEmptyState: false,
};

// Plugin partitions build fresh sets on every catalog pass. Return the
// previous set reference when membership is unchanged so memoized rows skip
// re-rendering on high-frequency activity patches that do not move attention.
function useStableIdSet(next: ReadonlySet<string>): ReadonlySet<string> {
  const ref = useRef<ReadonlySet<string>>(next);
  const previous = ref.current;
  if (previous !== next && previous.size === next.size) {
    let same = true;
    for (const id of next) {
      if (!previous.has(id)) {
        same = false;
        break;
      }
    }
    if (same) return previous;
  }
  ref.current = next;
  return next;
}

const EMPTY_PINNED_IDS: readonly string[] = [];

export function useSidebarModel(
  { locale = 'zh', forcedTriage, onClearForcedTriage, searchCommands }: PierSessionSidebarProps,
  { sessions, devices, issues, dismissals }: ReturnType<typeof useSidebarData>,
  host?: PierWebPluginRuntime,
  pinnedIds: readonly string[] = EMPTY_PINNED_IDS,
) {
  const isEn = locale === 'en';
  const centerLabel = centerDeviceLabel(locale);
  const [agent, setAgent] = useState<Agent>('');
  const [device, setDevice] = useState('all');
  const [search, setSearch] = useState('');
  const deferredSearchRaw = useDeferredValue(search);
  const deferredSearch = search.trim() ? deferredSearchRaw : '';
  const [triage, setTriage] = useState<TriageFilter>('all');
  const [groupMode, setGroupMode] = useState<GroupMode>('none');
  const [shown, setShown] = useState(100);
  const [expiryTick, setExpiryTick] = useState(0);
  useEffect(() => {
    const nextExpiry = nextAttentionExpiryMs(sessions);
    if (nextExpiry === undefined) return;
    const delay = Math.max(50, Math.min(MAX_TIMEOUT_MS, nextExpiry - Date.now() + 50));
    const timer = setTimeout(() => setExpiryTick((n) => n + 1), delay);
    return () => clearTimeout(timer);
  }, [sessions, expiryTick]);
  useEffect(() => {
    if (forcedTriage) {
      setTriage(forcedTriage);
      onClearForcedTriage?.();
    }
  }, [forcedTriage, onClearForcedTriage]);
  const deviceEntries = useMemo(() => {
    const map = new Map<string, NonNullable<Session['device']>>();
    for (const { device: d } of sessions) {
      if (d) map.set(d.id, d);
    }
    for (const d of devices) map.set(d.id, d);
    return map;
  }, [sessions, devices]);

  const activeDevice = device === 'center' || deviceEntries.has(device) ? device : 'all';

  const sourceNames = useMemo(() => {
    const labels = new Map<Agent, string>();
    for (const session of sessions)
      labels.set(session.agent, agentName(session.agent, session.agentLabel));
    for (const issue of issues)
      if (!labels.has(issue.agent)) labels.set(issue.agent, agentName(issue.agent));
    return labels;
  }, [sessions, issues]);

  const activeAgent = sourceNames.has(agent) ? agent : '';
  const hasActiveFilter =
    !!search.trim() || triage !== 'all' || !!activeAgent || activeDevice !== 'all';

  const version = host?.getSnapshot().version;
  const partition = useMemo(
    () =>
      host?.getSnapshot().pluginIds.length
        ? host.partition(sessions, { hasActiveFilter, isEn })
        : unpartitioned,
    [sessions, host, version, hasActiveFilter, isEn],
  );

  const attentionSet = useStableIdSet(partition.attention);
  const suppressedFailureSet = useStableIdSet(partition.suppressedFailureAttention);
  const hiddenSet = useStableIdSet(partition.hidden);

  const isSessionAttention = useCallback(
    (s: Session) =>
      isEffectiveAttentionSession(s, {
        dismissals,
        pluginAttentionIds: attentionSet,
        suppressedFailureIds: suppressedFailureSet,
      }),
    [dismissals, attentionSet, suppressedFailureSet],
  );

  // Single-source triage summary shared with MobileTabBar, CommandBar, and attention navigation.
  const counts = useMemo(
    () =>
      summarizeSessionTriage(sessions, {
        dismissals,
        pluginAttentionIds: attentionSet,
        suppressedFailureIds: suppressedFailureSet,
      }),
    [sessions, dismissals, attentionSet, suppressedFailureSet, expiryTick],
  );
  const { attentionCount, dismissedCount, runningCount } = counts;

  const lowerPartitionLabels = useMemo<ReadonlyMap<string, string>>(() => {
    if (!partition.labels.size) return EMPTY_LABEL_MAP;
    const map = new Map<string, string>();
    for (const [id, label] of partition.labels) {
      if (label) map.set(id, label.toLowerCase());
    }
    return map;
  }, [partition.labels]);

  const baseFiltered = useMemo(() => {
    const needle = deferredSearch.trim().toLowerCase();
    if (!activeAgent && activeDevice === 'all' && !needle) {
      return sessions;
    }
    return sessions.filter((s) => {
      if (activeAgent && s.agent !== activeAgent) return false;
      if (activeDevice !== 'all' && (s.device?.id ?? 'center') !== activeDevice) return false;
      if (!needle) return true;
      return matchesSessionSearch(s, needle, centerLabel, lowerPartitionLabels.get(s.id));
    });
  }, [sessions, activeAgent, deferredSearch, activeDevice, centerLabel, lowerPartitionLabels]);

  const filtered = useMemo(() => {
    if (triage === 'all') return baseFiltered;
    return baseFiltered.filter((s) => {
      if (triage === 'attention') return isSessionAttention(s);
      if (triage === 'running') return isRunningSession(s);
      return true;
    });
  }, [baseFiltered, triage, isSessionAttention, expiryTick]);

  const matchedCommands = useMemo(
    () => filterSidebarSearchCommands(searchCommands, deferredSearch),
    [searchCommands, deferredSearch],
  );

  const dismissibleInAttention = useMemo(
    () =>
      triage === 'attention'
        ? filtered.filter(
            (s) =>
              isRecentFailedSession(s) &&
              isDismissibleAttention(s) &&
              !suppressedFailureSet.has(s.id) &&
              !isSessionAttentionDismissed(s, dismissals),
          )
        : [],
    [triage, filtered, dismissals, suppressedFailureSet],
  );

  const pinnedOrder = useMemo(() => {
    const map = new Map<string, number>();
    pinnedIds.forEach((id, index) => map.set(id, index));
    return map;
  }, [pinnedIds]);

  const partitioned = groupMode === 'none' && partition.groups;
  // Hidden/active/archived split in a single pass over the filtered list; pinned active rows float first.
  const { standaloneActive, archivedItems } = useMemo(() => {
    const active: Session[] = [];
    const archived: Session[] = [];
    const suppressArchived = partitioned && partition.suppressStandalone;
    for (const s of filtered) {
      if (partitioned && hiddenSet.has(s.id)) continue;
      if (isEffectivelyArchived(s)) {
        if (!suppressArchived) archived.push(s);
      } else {
        active.push(s);
      }
    }
    if (pinnedOrder.size > 0 && active.length > 1) {
      const pinned: Session[] = [];
      const rest: Session[] = [];
      for (const s of active) {
        if (pinnedOrder.has(s.id)) pinned.push(s);
        else rest.push(s);
      }
      if (pinned.length > 0) {
        pinned.sort((a, b) => (pinnedOrder.get(a.id) ?? 0) - (pinnedOrder.get(b.id) ?? 0));
        return { standaloneActive: [...pinned, ...rest], archivedItems: archived };
      }
    }
    return { standaloneActive: active, archivedItems: archived };
  }, [filtered, partitioned, hiddenSet, partition.suppressStandalone, pinnedOrder]);

  const prevGroupsRef = useRef<Map<string, { key: string; title: string; items: Session[] }>>(
    new Map(),
  );

  const groups = useMemo(() => {
    if (groupMode === 'none') {
      const next = standaloneActive.length
        ? [{ key: 'all', title: '', items: standaloneActive }]
        : [];
      prevGroupsRef.current = new Map(next.map((g) => [g.key, g]));
      return next;
    }
    const buckets = new Map<string, { title: string; items: Session[]; live: boolean }>();
    for (const s of standaloneActive) {
      const key =
        groupMode === 'space'
          ? s.cwd || (isEn ? 'No workspace' : '未指定工作区')
          : (s.device?.id ?? 'center');
      const live = isSessionAttention(s) || isRunningSession(s);
      const existing = buckets.get(key);
      if (existing) {
        existing.items.push(s);
        if (live) existing.live = true;
      } else {
        const title =
          groupMode === 'space' ? basenameOf(s.cwd) || key : (s.device?.name ?? centerLabel);
        buckets.set(key, { title, items: [s], live });
      }
    }
    const prevMap = prevGroupsRef.current;
    const nextGroups = [...buckets.entries()]
      .sort(([, a], [, b]) => {
        if (a.live !== b.live) return a.live ? -1 : 1;
        return b.items.length - a.items.length;
      })
      .map(([key, value]) => {
        const prev = prevMap.get(key);
        if (
          prev &&
          prev.title === value.title &&
          prev.items.length === value.items.length &&
          prev.items.every((item, idx) => item === value.items[idx])
        ) {
          return prev;
        }
        return { key, title: value.title, items: value.items };
      });
    prevGroupsRef.current = new Map(nextGroups.map((g) => [g.key, g]));
    return nextGroups;
  }, [standaloneActive, groupMode, isSessionAttention, isEn, centerLabel]);

  const clearFilters = useCallback(() => {
    setSearch('');
    setTriage('all');
    setAgent('');
    setDevice('all');
    setShown(100);
  }, []);

  return {
    groupMode,
    setGroupMode,
    activeAgent,
    setAgent,
    activeDevice,
    setDevice,
    centerLabel,
    deviceEntries,
    triage,
    setTriage,
    search,
    deferredSearch,
    setSearch,
    clearFilters,
    shown,
    setShown,
    sourceNames,
    hasActiveFilter,
    partition,
    attentionSet,
    partitioned,
    standaloneActive,
    archivedItems,
    baseFiltered,
    filtered,
    matchedCommands,
    groups,
    attentionCount,
    dismissedCount,
    runningCount,
    dismissibleInAttention,
  };
}
