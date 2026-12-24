import { useEffect, useMemo, useState } from 'react';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import {
  compareMatterTimestamps,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { Icon } from './Icon.tsx';
import {
  STANDALONE_SCOPE,
  COORDINATORS_SCOPE,
  maxTimestamp,
  isCoordinatorUnread,
  isActiveCoordinatorSession,
  isLiveRunning,
  isLiveAttention,
  model,
  findRootMatterId,
  type SubtreeStats,
  computeSubtreeStats,
} from './sidebar-model.ts';
import {
  readMatterOrderMode,
  subscribeMatterOrderMode,
  type MatterOrderMode,
} from './matter-order.ts';
import { readParallelTreeEnabled, subscribeParallelTreeEnabled } from './sidebar-storage.ts';
import type { SidebarScope } from './sidebar-scope.ts';
import type { SessionActions } from './session-actions.ts';
import { createSessionRows } from './SidebarSessions.tsx';
import { CoordinatorsByMatterList } from './CoordinatorsByMatterList.tsx';
import { SidebarFilteredView, type ActiveCoordinatorEntry } from './SidebarFilteredView.tsx';
import { ParallelMatterTree } from './ParallelMatterTree.tsx';
import { StandaloneMatterHint, countActiveStandaloneSessions } from './StandaloneMatterHint.tsx';
import { useFocusedMatter } from './useFocusedMatter.tsx';
import { useMatterPicker } from './useMatterPicker.tsx';

type SidebarContext = PierWebSlotContexts['sidebar.top'];

export interface SidebarProps extends SidebarContext {
  workspace: MatterWorkspaceSnapshot;
  host: PierWebPluginHost;
  client: MattersClient;
  scope: SidebarScope;
  actions: SessionActions;
  open(id: string): void;
  create(): void;
  openImportGroups(): void;
  openDirectory(): void;
  openGlobalMemory(): void;
  createSession(matterId: string, role: MatterSessionRole): void;
  refreshWorkspaceNow(): Promise<void>;
  reorderMatters(orderedIds: readonly string[]): Promise<void>;
}

export function SidebarTree(props: SidebarProps) {
  const {
    workspace,
    host,
    client,
    actions,
    scope,
    open,
    create,
    refreshWorkspaceNow,
    reorderMatters,
    openImportGroups,
    openDirectory,
    openGlobalMemory,
    sessions: filtered,
    selectedSessionId,
    triage,
    isEn,
    hasActiveFilter,
    clearFilters,
    search,
    grouped,
    dismissals,
  } = props;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [restoringMatterId, setRestoringMatterId] = useState('');
  const [parallelTreeEnabled, setParallelTreeEnabled] = useState<boolean>(() =>
    readParallelTreeEnabled(),
  );
  const [orderMode, setOrderMode] = useState<MatterOrderMode>(() => readMatterOrderMode());
  const [revealRequest, setRevealRequest] = useState<{ matterId: string; nonce: number } | null>(
    null,
  );
  useEffect(
    () => subscribeParallelTreeEnabled(() => setParallelTreeEnabled(readParallelTreeEnabled())),
    [],
  );
  useEffect(() => subscribeMatterOrderMode(() => setOrderMode(readMatterOrderMode())), []);
  const archivedMatters = useMemo(
    () =>
      workspace.matters
        .filter((m) => m.status === 'archived')
        .sort((a, b) => compareMatterTimestamps(b.updatedAt, a.updatedAt)),
    [workspace.matters],
  );
  const {
    resolveEffectiveScope,
    resolveEffectiveFilterScope,
    syncFilterActive,
    setFilterScope,
    toggleFilterScope,
    clearFilterScope,
    drillMatterId,
    coordReadAt,
    coordReadVersion,
    markCoordinatorRead,
    setScope,
  } = scope;

  // Keep filter-mode state synchronized idempotently even if rendered standalone without partitioner.
  syncFilterActive(hasActiveFilter);

  const matterModel = model(workspace);
  const hostState = host.getState();
  const canAccessDirectory = hostState.principalRole !== 'user';
  const allSessions = hostState.sessions;
  const allById = useMemo(() => new Map(allSessions.map((s) => [s.id, s])), [allSessions]);
  const filteredById = useMemo(() => new Map(filtered.map((s) => [s.id, s])), [filtered]);

  const rootMatters = matterModel.childrenByParent.get('__root__') ?? [];
  const effectiveScope = resolveEffectiveScope(
    matterModel,
    allSessions,
    selectedSessionId,
    dismissals,
  );
  const effectiveDrill =
    effectiveScope !== STANDALONE_SCOPE &&
    effectiveScope !== COORDINATORS_SCOPE &&
    drillMatterId &&
    matterModel.matterById.has(drillMatterId) &&
    findRootMatterId(matterModel, drillMatterId) === effectiveScope
      ? drillMatterId
      : '';
  const activeFilter = hasActiveFilter
    ? resolveEffectiveFilterScope(matterModel)
    : { scope: '', drillId: '' };

  const rootStatsMap = useMemo(() => {
    const map = new Map<string, SubtreeStats>();
    for (const r of rootMatters) {
      map.set(r.id, computeSubtreeStats(matterModel, r.id, allById, dismissals));
    }
    return map;
  }, [rootMatters, matterModel, allById, dismissals]);

  const signalRootStatsMap = useMemo(() => {
    if (!hasActiveFilter) return rootStatsMap;
    const map = new Map<string, SubtreeStats>();
    for (const r of rootMatters) {
      map.set(r.id, computeSubtreeStats(matterModel, r.id, filteredById, dismissals));
    }
    return map;
  }, [hasActiveFilter, rootStatsMap, rootMatters, matterModel, filteredById, dismissals]);

  // Default fixed mode keeps root matters in stable custom/createdAt order; recent mode surfaces live/recent matters first.
  const orderedRoots = useMemo(() => {
    if (orderMode === 'fixed') return [...rootMatters];
    return [...rootMatters].sort((a, b) => {
      const sa = rootStatsMap.get(a.id);
      const sb = rootStatsMap.get(b.id);
      const aAlert = (sa?.needsHuman ?? 0) > 0 ? 1 : 0;
      const bAlert = (sb?.needsHuman ?? 0) > 0 ? 1 : 0;
      if (aAlert !== bAlert) return bAlert - aAlert;
      const aRun = (sa?.running ?? 0) > 0 ? 1 : 0;
      const bRun = (sb?.running ?? 0) > 0 ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return compareMatterTimestamps(b.updatedAt, a.updatedAt);
    });
  }, [rootMatters, rootStatsMap, orderMode]);

  const standaloneAll = useMemo(
    () => allSessions.filter((s) => !matterModel.bindingBySession.has(s.id)),
    [allSessions, matterModel],
  );
  const standaloneFiltered = useMemo(
    () => filtered.filter((s) => !matterModel.bindingBySession.has(s.id)),
    [filtered, matterModel],
  );
  const standaloneAllCount = standaloneAll.length;
  const activeStandaloneCount = useMemo(
    () => countActiveStandaloneSessions(allSessions, matterModel.bindingBySession),
    [allSessions, matterModel],
  );
  const standaloneFilteredCount = standaloneFiltered.length;
  const standaloneSignalSource = hasActiveFilter ? standaloneFiltered : standaloneAll;
  const standaloneAttentionCount = useMemo(
    () =>
      standaloneSignalSource.filter((s) =>
        isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals),
      ).length,
    [standaloneSignalSource, matterModel, dismissals],
  );
  const standaloneRunningCount = useMemo(
    () => standaloneSignalSource.filter(isLiveRunning).length,
    [standaloneSignalSource],
  );

  const { activeCoordinatorEntries, doneCoordinatorEntries } = useMemo(() => {
    const active: ActiveCoordinatorEntry[] = [];
    const done: ActiveCoordinatorEntry[] = [];
    for (const b of matterModel.bindingBySession.values()) {
      if (b.role !== 'coordinator' || b.workState === 'archived') continue;
      const matter = matterModel.matterById.get(b.matterId);
      const s = allById.get(b.sessionId);
      if (!matter || !s) continue;
      const del = matterModel.delegationByChild.get(b.sessionId);
      const supervisedDelegations = matterModel.delegationsBySupervisor.get(b.sessionId);
      const needsHumanSupervised = matterModel.needsHumanBySupervisor.get(b.sessionId);
      const hasSupervisedAttention = (needsHumanSupervised?.length ?? 0) > 0;
      const unread = isCoordinatorUnread(b, coordReadAt);
      const attention =
        isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals) || hasSupervisedAttention;
      const running = isLiveRunning(s);
      const isActive = isActiveCoordinatorSession(
        s,
        b,
        del,
        matterModel.needsHumanSessionIds,
        dismissals,
        {
          supervisedDelegations,
          needsHumanSupervised,
          unread,
        },
      );
      const entry: ActiveCoordinatorEntry = {
        session: s,
        binding: b,
        matter,
        attention,
        unread,
        running,
      };
      if (isActive) active.push(entry);
      else done.push(entry);
    }
    const compareEntry = (a: ActiveCoordinatorEntry, b: ActiveCoordinatorEntry) => {
      const tier = (entry: ActiveCoordinatorEntry) =>
        entry.attention ? 0 : entry.unread ? 1 : entry.running ? 2 : 3;
      const tierDiff = tier(a) - tier(b);
      if (tierDiff !== 0) return tierDiff;
      const timeA = maxTimestamp(a.binding.lastReplyAt, a.session.updatedAt);
      const timeB = maxTimestamp(b.binding.lastReplyAt, b.session.updatedAt);
      return compareMatterTimestamps(timeB, timeA) || a.session.id.localeCompare(b.session.id);
    };
    active.sort(compareEntry);
    done.sort(compareEntry);
    return { activeCoordinatorEntries: active, doneCoordinatorEntries: done };
  }, [matterModel, allById, dismissals, workspace, selectedSessionId, coordReadVersion]);

  const visibleCoordinatorEntries = useMemo(
    () => activeCoordinatorEntries.filter((e) => filteredById.has(e.session.id)),
    [activeCoordinatorEntries, filteredById],
  );
  const visibleDoneCoordinatorEntries = useMemo(
    () => doneCoordinatorEntries.filter((e) => filteredById.has(e.session.id)),
    [doneCoordinatorEntries, filteredById],
  );
  const coordSignalSource = hasActiveFilter ? visibleCoordinatorEntries : activeCoordinatorEntries;
  const coordinatorsAttentionCount = useMemo(
    () => coordSignalSource.filter((e) => e.attention).length,
    [coordSignalSource],
  );
  const coordinatorsUnreadCount = useMemo(
    () => coordSignalSource.filter((e) => e.unread).length,
    [coordSignalSource],
  );
  const coordinatorsRunningCount = useMemo(
    () => coordSignalSource.filter((e) => e.running).length,
    [coordSignalSource],
  );

  const selectedPickerScope = hasActiveFilter ? activeFilter.scope : effectiveScope;
  const selectedPickerDrill = hasActiveFilter ? activeFilter.drillId : effectiveDrill;

  const { scopeBarRef, openPicker, pickerOpen, renderPickerOverlay } = useMatterPicker(props, {
    matterModel,
    allById,
    orderedRoots,
    selectedScope: selectedPickerScope,
    selectedDrill: selectedPickerDrill,
    standaloneAllCount,
    onSelectScope: (rootId, drillId) => {
      if (hasActiveFilter) {
        setFilterScope(rootId, drillId);
      } else if (parallelTreeEnabled && rootId !== STANDALONE_SCOPE) {
        setRevealRequest((prev) => ({
          matterId: drillId || rootId,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        setScope(rootId, drillId, { autoSelect: true });
      } else {
        setScope(rootId, drillId, { autoSelect: true });
      }
    },
    create,
    openImportGroups,
    openDirectory,
    openGlobalMemory,
    globalMemoryCount: workspace.globalMemoryCount ?? 0,
    showDirectory: canAccessDirectory,
  });

  const { renderSessionItem, buildMatterSessionLists } = createSessionRows(
    matterModel,
    filteredById,
    props,
    actions,
  );
  const renderFocusedMatter = useFocusedMatter(
    props,
    matterModel,
    filteredById,
    effectiveScope,
    buildMatterSessionLists,
  );

  if (grouped) return null;
  const archivedFold = archivedMatters.length > 0 && !hasActiveFilter && (
    <div className="matter-archived-fold" data-testid="matter-archived-fold">
      <button
        type="button"
        className="matter-archived-fold-trigger"
        data-testid="matter-archived-fold-toggle"
        aria-expanded={archivedOpen}
        onClick={() => setArchivedOpen((v) => !v)}
      >
        <span>
          {isEn
            ? `Archived matters (${archivedMatters.length})`
            : `已归档事项（${archivedMatters.length}）`}
        </span>
        <Icon name={archivedOpen ? 'chevronDown' : 'chevronRight'} size={12} />
      </button>
      {archivedOpen && (
        <ul className="matter-archived-list" data-testid="matter-archived-list">
          {archivedMatters.map((m) => (
            <li key={m.id} className="matter-archived-item">
              <button
                type="button"
                className="matter-archived-title"
                title={m.title}
                onClick={() => open(m.id)}
              >
                {m.title}
              </button>
              <button
                type="button"
                className="matter-intake-btn"
                data-testid={`matter-restore-${m.id}`}
                disabled={restoringMatterId === m.id}
                onClick={async () => {
                  setRestoringMatterId(m.id);
                  try {
                    await client.updateMatter(m.id, { status: 'active' });
                    await refreshWorkspaceNow();
                  } finally {
                    setRestoringMatterId('');
                  }
                }}
              >
                {isEn ? 'Restore' : '恢复'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  // Zero active matters: render compact header + 1-line hint and separate flat standalone sessions below.
  if (rootMatters.length === 0) {
    return (
      <div className="matter-empty-onboarding" data-testid="matter-empty-onboarding">
        <div className="matter-section-bar">
          <span className="matter-section-label">
            <span>{isEn ? 'Matters' : '事项'}</span>
          </span>
          <div className="matter-empty-actions">
            <button
              type="button"
              className="matter-create-btn"
              data-testid="open-global-memory-btn"
              onClick={openGlobalMemory}
              aria-label={isEn ? 'Global Shared Memory' : '全局公共记忆'}
              title={
                isEn
                  ? 'Manage workspace-wide global shared memory'
                  : '管理跨所有事项生效的全局公共记忆'
              }
            >
              <Icon name="book" size={12} />
              <span>
                {isEn
                  ? `Global${workspace.globalMemoryCount ? ` (${workspace.globalMemoryCount})` : ''}`
                  : `全局记忆${workspace.globalMemoryCount ? ` (${workspace.globalMemoryCount})` : ''}`}
              </span>
            </button>
            {canAccessDirectory && (
              <button
                type="button"
                className="matter-create-btn"
                data-testid="open-directory-btn"
                onClick={openDirectory}
                aria-label={isEn ? 'External Coordinator Directory' : '对外主控名录'}
                title={
                  isEn ? 'External Coordinator Directory' : '查看与呼叫中心 Hub 对外应答主控名录'
                }
              >
                <Icon name="send" size={12} />
                <span>{isEn ? 'Directory' : '对外名录'}</span>
              </button>
            )}
            <button
              type="button"
              className="matter-create-btn"
              data-testid="open-import-groups-btn"
              onClick={openImportGroups}
              aria-label={isEn ? 'Import local groups' : '导入本地分组'}
              title={isEn ? 'Import local runtime groups' : '从 Codex 等本地分组导入预建事项'}
            >
              <Icon name="layers" size={12} />
              <span>{isEn ? 'Import' : '导入分组'}</span>
            </button>
            <button
              type="button"
              className="matter-create-btn"
              data-testid="create-matter-btn"
              onClick={() => create()}
              aria-label={isEn ? 'New Matter' : '新建事项'}
              title={
                isEn ? 'New Matter (recursive group)' : '新建事项分组（支持多级嵌套与主控托管）'
              }
            >
              <Icon name="plus" size={12} />
              <span>{isEn ? 'New Matter' : '新建事项'}</span>
            </button>
          </div>
        </div>
        <p className="matter-empty-hint">
          {isEn
            ? 'Group sessions by project with shared memory & a coordinator.'
            : '按项目归组会话，配独立共享记忆与专属主控。'}
        </p>
        <StandaloneMatterHint
          activeMattersCount={matterModel.activeMatters.length}
          activeStandaloneCount={activeStandaloneCount}
          hasActiveFilter={hasActiveFilter}
          isEn={isEn}
          onCreateMatter={() => create()}
        />
        {archivedFold}
        {!hasActiveFilter && standaloneAllCount > 0 && (
          <div className="session-section-divider">
            <span>{isEn ? 'Standalone' : '独立会话'}</span>
            <small>{standaloneAllCount}</small>
          </div>
        )}
      </div>
    );
  }

  function renderCoordinatorsView() {
    if (visibleCoordinatorEntries.length === 0 && visibleDoneCoordinatorEntries.length === 0) {
      return (
        <p className="matter-node-empty" data-testid="matter-coordinators-empty">
          {isEn ? 'No active coordinator sessions yet.' : '当前各活跃事项暂无主控会话'}
        </p>
      );
    }
    return (
      <CoordinatorsByMatterList
        entries={visibleCoordinatorEntries}
        doneEntries={visibleDoneCoordinatorEntries}
        rootMatters={rootMatters}
        matterModel={matterModel}
        isEn={isEn}
        onReorderMatters={reorderMatters}
        onMarkCoordinatorRead={markCoordinatorRead}
        onJumpToMatter={handleJumpToMatter}
        renderSessionItem={renderSessionItem}
      />
    );
  }

  function handleJumpToMatter(rootId: string, drillId: string) {
    if (clearFilters) {
      if (parallelTreeEnabled && rootId !== STANDALONE_SCOPE) {
        setRevealRequest((prev) => ({
          matterId: drillId || rootId,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        setScope(rootId, drillId, { autoSelect: true });
      } else {
        setScope(rootId, drillId, { autoSelect: true });
      }
      clearFilters();
    } else {
      setFilterScope(rootId, drillId);
    }
  }

  const activeScopeKey = hasActiveFilter ? activeFilter.scope : effectiveScope;
  const activeDrillKey = hasActiveFilter ? activeFilter.drillId : effectiveDrill;
  const activeMatterTarget =
    activeScopeKey && activeScopeKey !== STANDALONE_SCOPE && activeScopeKey !== COORDINATORS_SCOPE
      ? matterModel.matterById.get(activeDrillKey || activeScopeKey)
      : undefined;
  const isStandaloneActive = activeScopeKey === STANDALONE_SCOPE;
  const isCoordinatorsActive = activeScopeKey === COORDINATORS_SCOPE;
  const isMatterActive = Boolean(activeMatterTarget);

  let otherAttention = 0;
  let otherRunning = 0;
  let totalMatterAttention = 0;
  let totalMatterRunning = 0;
  for (const r of rootMatters) {
    const st = signalRootStatsMap.get(r.id);
    if (!st) continue;
    totalMatterAttention += st.needsHuman;
    totalMatterRunning += st.running;
    if (r.id !== activeScopeKey) {
      otherAttention += st.needsHuman;
      otherRunning += st.running;
    }
  }
  const badgeAttention = isMatterActive ? otherAttention : totalMatterAttention;
  const badgeRunning = isMatterActive ? otherRunning : totalMatterRunning;
  const isRunningTriage = hasActiveFilter && triage === 'running';
  const showRunningBadge = isRunningTriage
    ? badgeRunning > 0
    : badgeAttention === 0 && badgeRunning > 0;
  const showAttentionBadge = !isRunningTriage && badgeAttention > 0;

  const dropdownLabel = activeMatterTarget
    ? activeMatterTarget.title
    : isEn
      ? `Matters (${rootMatters.length})`
      : `事项 (${rootMatters.length})`;

  const standaloneDotTone = isStandaloneActive
    ? null
    : isRunningTriage
      ? standaloneRunningCount > 0
        ? 'live'
        : null
      : standaloneAttentionCount > 0
        ? 'alert'
        : standaloneRunningCount > 0
          ? 'live'
          : null;

  const coordDotTone = isRunningTriage
    ? coordinatorsRunningCount > 0
      ? 'live'
      : null
    : coordinatorsAttentionCount > 0
      ? 'alert'
      : (!hasActiveFilter || triage === 'all') && coordinatorsUnreadCount > 0
        ? 'unread'
        : coordinatorsRunningCount > 0
          ? 'live'
          : null;

  const coordBtnTitle =
    coordDotTone === 'alert'
      ? isEn
        ? `Coordinator sessions across matters (${coordinatorsAttentionCount} needing attention)`
        : `跨事项主控会话（${coordinatorsAttentionCount} 条待介入）`
      : coordDotTone === 'unread'
        ? isEn
          ? `Coordinator sessions across matters (${coordinatorsUnreadCount} new repl${coordinatorsUnreadCount > 1 ? 'ies' : 'y'})`
          : `跨事项主控会话（${coordinatorsUnreadCount} 条新回复）`
        : coordDotTone === 'live'
          ? isEn
            ? `Coordinator sessions across matters (${coordinatorsRunningCount} running)`
            : `跨事项主控会话（${coordinatorsRunningCount} 个运行中）`
          : isEn
            ? 'Coordinator sessions across active matters'
            : '跨全部活跃事项的主控会话';

  return (
    <div className="matter-tree" data-testid="matter-tree">
      <div
        ref={scopeBarRef}
        className={'matter-scope-bar' + (hasActiveFilter ? ' is-global-filter' : '')}
        data-testid="matter-scope-bar"
      >
        <button
          type="button"
          className={'matter-scope-standalone-btn' + (isStandaloneActive ? ' is-active' : '')}
          aria-pressed={isStandaloneActive}
          data-testid="matter-scope-standalone"
          title={
            hasActiveFilter && isStandaloneActive
              ? isEn
                ? 'Click again to show all scopes'
                : '再次点击返回全部范围'
              : isEn
                ? 'Standalone sessions'
                : '未归属任何事项的独立会话'
          }
          onClick={() =>
            hasActiveFilter
              ? toggleFilterScope(STANDALONE_SCOPE)
              : setScope(STANDALONE_SCOPE, '', { autoSelect: true })
          }
        >
          <span>{isEn ? 'Standalone' : '独立'}</span>
          {standaloneDotTone && (
            <span className={'matter-dot-only is-' + standaloneDotTone} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className={'matter-scope-coordinators-btn' + (isCoordinatorsActive ? ' is-active' : '')}
          aria-pressed={isCoordinatorsActive}
          data-testid="matter-scope-coordinators"
          title={
            hasActiveFilter && isCoordinatorsActive
              ? isEn
                ? 'Click again to show all scopes'
                : '再次点击返回全部范围'
              : coordBtnTitle
          }
          onClick={() =>
            hasActiveFilter
              ? toggleFilterScope(COORDINATORS_SCOPE)
              : setScope(COORDINATORS_SCOPE, '')
          }
        >
          <span>{isEn ? 'Leads' : '主控'}</span>
          {coordDotTone && (
            <span
              className={'matter-dot-only is-' + coordDotTone}
              data-testid="matter-coordinators-dot"
              data-tone={coordDotTone}
              aria-hidden="true"
            />
          )}
        </button>

        {parallelTreeEnabled ? (
          <>
            <button
              type="button"
              className={'matter-scope-matters-tab' + (isMatterActive ? ' is-active' : '')}
              aria-pressed={isMatterActive}
              data-testid="matter-scope-matters"
              title={
                hasActiveFilter && isMatterActive
                  ? isEn
                    ? 'Click again to show all scopes'
                    : '再次点击返回全部范围'
                  : isEn
                    ? 'Parallel matters tree'
                    : '并行事项层级树'
              }
              onClick={() => {
                if (hasActiveFilter) {
                  if (isMatterActive) clearFilterScope();
                  else openPicker();
                } else if (orderedRoots[0]) {
                  setScope(orderedRoots[0].id, '');
                }
              }}
            >
              <Icon name="folder" size={13} />
              <span>{isEn ? 'Matters' : '事项'}</span>
              <span className="matter-scope-matters-count">{rootMatters.length}</span>
              {!isMatterActive && totalMatterAttention > 0 ? (
                <span className="matter-dot-only is-alert" aria-hidden="true" />
              ) : !isMatterActive && totalMatterRunning > 0 ? (
                <span className="matter-dot-only is-live" aria-hidden="true" />
              ) : null}
            </button>
            <span className="matter-scope-spacer" aria-hidden="true" />
            <button
              type="button"
              className={'matter-scope-action-btn' + (pickerOpen ? ' is-open' : '')}
              data-testid="matter-picker-btn"
              data-active-matter-id={activeMatterTarget?.id ?? ''}
              aria-expanded={pickerOpen}
              aria-haspopup="dialog"
              aria-label={isEn ? 'Search or jump to matter (⌘J)' : '搜索或跳转事项（⌘J）'}
              title={isEn ? 'Search or jump to matter (⌘J)' : '搜索或跳转事项（⌘J）'}
              onClick={openPicker}
            >
              <Icon name="search" size={12} />
            </button>
          </>
        ) : (
          <button
            type="button"
            className={
              'matter-scope-dropdown' +
              (isMatterActive ? ' is-active' : '') +
              (pickerOpen ? ' is-open' : '')
            }
            data-testid="matter-picker-btn"
            data-active-matter-id={activeMatterTarget?.id ?? ''}
            aria-expanded={pickerOpen}
            aria-haspopup="dialog"
            title={
              activeMatterTarget
                ? `${activeMatterTarget.title} · ${isEn ? 'Switch matter (⌘J)' : '点击切换事项（⌘J）'}`
                : isEn
                  ? 'Switch or search all matters (⌘J)'
                  : '切换或搜索全部事项（⌘J）'
            }
            onClick={openPicker}
          >
            <Icon name="folder" size={13} />
            <span className="matter-scope-dropdown-label">{dropdownLabel}</span>
            {showAttentionBadge ? (
              <span
                className="matter-signal is-alert"
                data-testid="matter-other-signal"
                title={
                  isMatterActive
                    ? isEn
                      ? `${badgeAttention} alert${badgeAttention > 1 ? 's' : ''} in other matters`
                      : `其他事项有 ${badgeAttention} 条待介入`
                    : isEn
                      ? `${badgeAttention} alert${badgeAttention > 1 ? 's' : ''} in matters`
                      : `事项中共有 ${badgeAttention} 条待介入`
                }
              >
                <i aria-hidden="true" />
                {badgeAttention}
              </span>
            ) : showRunningBadge ? (
              <span
                className="matter-signal is-live"
                data-testid="matter-other-signal"
                title={
                  isMatterActive
                    ? isEn
                      ? `${badgeRunning} running in other matters`
                      : `其他事项有 ${badgeRunning} 条运行中`
                    : isEn
                      ? `${badgeRunning} running in matters`
                      : `事项中共有 ${badgeRunning} 条运行中`
                }
              >
                <i aria-hidden="true" />
                {badgeRunning}
              </span>
            ) : null}
            <span className="matter-scope-dropdown-chevron" aria-hidden="true">
              <Icon name="chevronDown" size={12} />
            </span>
          </button>
        )}

        <button
          type="button"
          className="matter-scope-action-btn"
          data-testid="sidebar-global-memory-btn"
          aria-label={isEn ? 'Global Shared Memory' : '全局公共记忆'}
          title={
            isEn
              ? `Global Shared Memory${workspace.globalMemoryCount ? ` (${workspace.globalMemoryCount})` : ''}`
              : `全局公共记忆${workspace.globalMemoryCount ? `（${workspace.globalMemoryCount} 条）` : ''}`
          }
          onClick={openGlobalMemory}
        >
          <Icon name="book" size={12} />
        </button>

        <button
          type="button"
          className="matter-scope-action-btn matter-create-compact"
          data-testid="create-matter-btn"
          aria-label={isEn ? 'New Matter' : '新建事项'}
          title={isEn ? 'New Matter' : '新建事项分组'}
          onClick={() => create()}
        >
          <Icon name="plus" size={12} />
        </button>
      </div>

      {hasActiveFilter ? (
        <SidebarFilteredView
          matterModel={matterModel}
          filtered={filtered}
          search={search}
          triage={triage}
          isEn={isEn}
          dismissals={dismissals}
          activeFilter={activeFilter}
          standaloneFilteredCount={standaloneFilteredCount}
          visibleCoordinatorEntries={visibleCoordinatorEntries}
          onClearFilterScope={clearFilterScope}
          onJumpToMatter={handleJumpToMatter}
          onMarkCoordinatorRead={markCoordinatorRead}
          renderSessionItem={renderSessionItem}
        />
      ) : effectiveScope === STANDALONE_SCOPE ? (
        standaloneFilteredCount === 0 ? (
          <p className="matter-node-empty">
            {isEn ? 'No standalone sessions.' : '当前没有未归属事项的独立会话'}
          </p>
        ) : null
      ) : effectiveScope === COORDINATORS_SCOPE ? (
        renderCoordinatorsView()
      ) : parallelTreeEnabled ? (
        <ParallelMatterTree
          matterModel={matterModel}
          rootMatters={rootMatters}
          orderMode={orderMode}
          allById={allById}
          filteredById={filteredById}
          selectedSessionId={selectedSessionId}
          dismissals={dismissals}
          coordReadAt={coordReadAt}
          isEn={isEn}
          revealRequest={revealRequest}
          onRevealConsumed={() => setRevealRequest(null)}
          open={open}
          createSession={props.createSession}
          archiveMatter={actions.archiveMatter}
          markCoordinatorRead={markCoordinatorRead}
          renderSessionItem={renderSessionItem}
        />
      ) : activeMatterTarget ? (
        renderFocusedMatter(activeMatterTarget)
      ) : null}

      {archivedFold}

      {renderPickerOverlay()}
    </div>
  );
}
