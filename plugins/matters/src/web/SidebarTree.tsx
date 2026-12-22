import { useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import {
  compareMatterTimestamps,
  type Matter,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { Icon } from './Icon.tsx';
import {
  STANDALONE_SCOPE,
  COORDINATORS_SCOPE,
  maxTimestamp,
  isCoordinatorUnread,
  isLiveRunning,
  isLiveAttention,
  model,
  findRootMatterId,
  type SubtreeStats,
  computeSubtreeStats,
} from './sidebar-model.ts';
import type { SidebarScope } from './sidebar-scope.ts';
import type { SessionActions } from './session-actions.ts';
import { createSessionRows } from './SidebarSessions.tsx';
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
  createSession(matterId: string, role: MatterSessionRole): void;
  refreshWorkspaceNow(): Promise<void>;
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
    sessions: filtered,
    selectedSessionId,
    triage,
    isEn,
    hasActiveFilter,
    search,
    grouped,
    dismissals,
  } = props;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [restoringMatterId, setRestoringMatterId] = useState('');
  const archivedMatters = useMemo(
    () =>
      workspace.matters
        .filter((m) => m.status === 'archived')
        .sort((a, b) => compareMatterTimestamps(b.updatedAt, a.updatedAt)),
    [workspace.matters],
  );
  const {
    resolveEffectiveScope,
    drillMatterId,
    coordReadAt,
    coordReadVersion,
    markCoordinatorRead,
    setScope,
  } = scope;
  const matterModel = model(workspace);
  const allSessions = host.getState().sessions;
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

  const rootStatsMap = useMemo(() => {
    const map = new Map<string, SubtreeStats>();
    for (const r of rootMatters) {
      map.set(r.id, computeSubtreeStats(matterModel, r.id, allById, dismissals));
    }
    return map;
  }, [rootMatters, matterModel, allById, dismissals]);

  // Prioritize matters needing attention or actively running so live telemetry surfaces first in picker.
  const orderedRoots = useMemo(() => {
    return [...rootMatters].sort((a, b) => {
      const sa = rootStatsMap.get(a.id);
      const sb = rootStatsMap.get(b.id);
      const aAlert = (sa?.needsHuman ?? 0) > 0 ? 1 : 0;
      const bAlert = (sb?.needsHuman ?? 0) > 0 ? 1 : 0;
      if (aAlert !== bAlert) return bAlert - aAlert;
      const aRun = (sa?.running ?? 0) > 0 ? 1 : 0;
      const bRun = (sb?.running ?? 0) > 0 ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return 0;
    });
  }, [rootMatters, rootStatsMap]);

  const standaloneAll = useMemo(
    () => allSessions.filter((s) => !matterModel.bindingBySession.has(s.id)),
    [allSessions, matterModel],
  );
  const standaloneAllCount = standaloneAll.length;
  const standaloneAttentionCount = useMemo(
    () =>
      standaloneAll.filter((s) => isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals))
        .length,
    [standaloneAll, matterModel, dismissals],
  );
  const standaloneRunningCount = useMemo(
    () => standaloneAll.filter(isLiveRunning).length,
    [standaloneAll],
  );
  const standaloneFilteredCount = useMemo(
    () => filtered.filter((s) => !matterModel.bindingBySession.has(s.id)).length,
    [filtered, matterModel],
  );

  const activeCoordinatorEntries = useMemo(() => {
    const entries: Array<{
      session: Session;
      binding: MatterSessionBinding;
      matter: Matter;
      attention: boolean;
      unread: boolean;
      running: boolean;
    }> = [];
    for (const b of matterModel.bindingBySession.values()) {
      if (b.role !== 'coordinator' || b.workState === 'archived') continue;
      const matter = matterModel.matterById.get(b.matterId);
      const s = allById.get(b.sessionId);
      if (!matter || !s) continue;
      entries.push({
        session: s,
        binding: b,
        matter,
        attention: isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals),
        unread: isCoordinatorUnread(b, coordReadAt),
        running: isLiveRunning(s),
      });
    }
    entries.sort((a, b) => {
      const tier = (entry: (typeof entries)[number]) =>
        entry.attention ? 0 : entry.unread ? 1 : entry.running ? 2 : 3;
      const tierDiff = tier(a) - tier(b);
      if (tierDiff !== 0) return tierDiff;
      const timeA = maxTimestamp(a.binding.lastReplyAt, a.session.updatedAt);
      const timeB = maxTimestamp(b.binding.lastReplyAt, b.session.updatedAt);
      return compareMatterTimestamps(timeB, timeA) || a.session.id.localeCompare(b.session.id);
    });
    return entries;
  }, [matterModel, allById, dismissals, workspace, selectedSessionId, coordReadVersion]);

  const coordinatorsAttentionCount = useMemo(
    () => activeCoordinatorEntries.filter((e) => e.attention).length,
    [activeCoordinatorEntries],
  );
  const coordinatorsUnreadCount = useMemo(
    () => activeCoordinatorEntries.filter((e) => e.unread).length,
    [activeCoordinatorEntries],
  );
  const coordinatorsRunningCount = useMemo(
    () => activeCoordinatorEntries.filter((e) => e.running).length,
    [activeCoordinatorEntries],
  );
  const visibleCoordinatorEntries = useMemo(
    () => activeCoordinatorEntries.filter((e) => filteredById.has(e.session.id)),
    [activeCoordinatorEntries, filteredById],
  );

  const { scopeBarRef, openPicker, pickerOpen, renderPickerOverlay } = useMatterPicker(props, {
    matterModel,
    allById,
    orderedRoots,
    effectiveScope,
    effectiveDrill,
    standaloneAllCount,
    setScope,
    create,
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
  // Zero active matters: render compact header + 1-line hint and separate flat standalone sessions below.
  if (rootMatters.length === 0) {
    return (
      <div className="matter-empty-onboarding" data-testid="matter-empty-onboarding">
        <div className="matter-section-bar">
          <span className="matter-section-label">
            <span>{isEn ? 'Matters' : '事项'}</span>
          </span>
          <button
            type="button"
            className="matter-create-btn"
            data-testid="create-matter-btn"
            onClick={() => create()}
            aria-label={isEn ? 'New Matter' : '新建事项'}
            title={isEn ? 'New Matter (recursive group)' : '新建事项分组（支持多级嵌套与主控托管）'}
          >
            <Icon name="plus" size={12} />
            <span>{isEn ? 'New Matter' : '新建事项'}</span>
          </button>
        </div>
        <p className="matter-empty-hint">
          {isEn
            ? 'Group sessions by project with shared memory & a coordinator.'
            : '按项目归组会话，配独立共享记忆与专属主控。'}
        </p>
        {!hasActiveFilter && standaloneAllCount > 0 && (
          <div className="session-section-divider">
            <span>{isEn ? 'Standalone' : '独立会话'}</span>
            <small>{standaloneAllCount}</small>
          </div>
        )}
      </div>
    );
  }

  // Render Cross-Matter Global Search / Triage Breakout View
  function renderGlobalFilteredResults() {
    const needle = search.trim().toLowerCase();
    const matchedMatters =
      needle && triage === 'all'
        ? matterModel.activeMatters.filter((m) => m.title.toLowerCase().includes(needle))
        : [];
    const boundMatches = filtered
      .filter((s) => matterModel.bindingBySession.has(s.id))
      .sort((a, b) => {
        const aAlert = isLiveAttention(a, matterModel.needsHumanSessionIds, dismissals) ? 1 : 0;
        const bAlert = isLiveAttention(b, matterModel.needsHumanSessionIds, dismissals) ? 1 : 0;
        if (aAlert !== bAlert) return bAlert - aAlert;
        const aRun = isLiveRunning(a) ? 1 : 0;
        const bRun = isLiveRunning(b) ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
      });

    if (matchedMatters.length === 0 && boundMatches.length === 0) return null;

    return (
      <div className="matter-global-results" data-testid="matter-global-results">
        <div className="matter-global-banner">
          <span>
            {isEn
              ? `Across all matters · ${boundMatches.length} matched`
              : `跨全部事项 · 命中 ${boundMatches.length} 条`}
          </span>
        </div>
        {matchedMatters.length > 0 && (
          <div className="matter-quick-jump-list">
            {matchedMatters.slice(0, 4).map((m) => {
              const rootId = findRootMatterId(matterModel, m.id) ?? m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  className="matter-quick-jump-row"
                  onClick={() =>
                    setScope(rootId, m.id === rootId ? '' : m.id, { autoSelect: true })
                  }
                >
                  <Icon name="folder" size={12} />
                  <span>{m.title}</span>
                  <Icon name="arrowRight" size={11} />
                </button>
              );
            })}
          </div>
        )}
        {boundMatches.length > 0 && (
          <ul className="session-list">
            {boundMatches.map((s) => {
              const b = matterModel.bindingBySession.get(s.id);
              const m = b ? matterModel.matterById.get(b.matterId) : undefined;
              return renderSessionItem(s, {
                role: b?.role,
                matterTag: m?.title,
              });
            })}
          </ul>
        )}
      </div>
    );
  }

  function renderCoordinatorsView() {
    if (visibleCoordinatorEntries.length === 0) {
      return (
        <p className="matter-node-empty" data-testid="matter-coordinators-empty">
          {isEn ? 'No active coordinator sessions yet.' : '当前各活跃事项暂无主控会话'}
        </p>
      );
    }
    return (
      <div className="matter-coordinators-list" data-testid="matter-coordinators-list">
        <div className="session-section-divider">
          <span>{isEn ? 'Coordinators' : '主控会话'}</span>
          <small>{visibleCoordinatorEntries.length}</small>
        </div>
        <ul className="session-list">
          {visibleCoordinatorEntries.map(({ session, binding, matter, unread }) =>
            renderSessionItem(session, {
              matterTag: matter.title,
              replyPreview: binding.lastReplyPreview,
              unread,
              onRowClick: () => markCoordinatorRead(session.id),
            }),
          )}
        </ul>
      </div>
    );
  }

  const activeMatterTarget =
    effectiveScope !== STANDALONE_SCOPE && effectiveScope !== COORDINATORS_SCOPE
      ? matterModel.matterById.get(effectiveDrill || effectiveScope)
      : undefined;
  const isStandaloneActive = !hasActiveFilter && effectiveScope === STANDALONE_SCOPE;
  const isCoordinatorsActive = !hasActiveFilter && effectiveScope === COORDINATORS_SCOPE;
  const isMatterActive =
    !hasActiveFilter &&
    effectiveScope !== STANDALONE_SCOPE &&
    effectiveScope !== COORDINATORS_SCOPE &&
    !!activeMatterTarget;

  let otherAttention = 0;
  let otherRunning = 0;
  let totalMatterAttention = 0;
  let totalMatterRunning = 0;
  for (const r of rootMatters) {
    const st = rootStatsMap.get(r.id);
    if (!st) continue;
    totalMatterAttention += st.needsHuman;
    totalMatterRunning += st.running;
    if (r.id !== effectiveScope) {
      otherAttention += st.needsHuman;
      otherRunning += st.running;
    }
  }
  const badgeAttention = isMatterActive ? otherAttention : totalMatterAttention;
  const badgeRunning = isMatterActive ? otherRunning : totalMatterRunning;
  const dropdownLabel = activeMatterTarget
    ? activeMatterTarget.title
    : isEn
      ? `Matters (${rootMatters.length})`
      : `事项 (${rootMatters.length})`;

  const coordDotTone =
    coordinatorsAttentionCount > 0
      ? 'alert'
      : coordinatorsUnreadCount > 0
        ? 'unread'
        : coordinatorsRunningCount > 0
          ? 'live'
          : null;
  const coordBtnTitle =
    coordinatorsAttentionCount > 0
      ? isEn
        ? `Coordinator sessions across matters (${coordinatorsAttentionCount} needing attention)`
        : `跨事项主控会话（${coordinatorsAttentionCount} 条待介入）`
      : coordinatorsUnreadCount > 0
        ? isEn
          ? `Coordinator sessions across matters (${coordinatorsUnreadCount} new repl${coordinatorsUnreadCount > 1 ? 'ies' : 'y'})`
          : `跨事项主控会话（${coordinatorsUnreadCount} 条新回复）`
        : coordinatorsRunningCount > 0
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
          title={isEn ? 'Standalone sessions' : '未归属任何事项的独立会话'}
          onClick={() => setScope(STANDALONE_SCOPE, '', { autoSelect: true })}
        >
          <span>{isEn ? 'Standalone' : '独立'}</span>
          {!isStandaloneActive && standaloneAttentionCount > 0 ? (
            <span className="matter-dot-only is-alert" aria-hidden="true" />
          ) : !isStandaloneActive && standaloneRunningCount > 0 ? (
            <span className="matter-dot-only is-live" aria-hidden="true" />
          ) : null}
        </button>

        <button
          type="button"
          className={'matter-scope-coordinators-btn' + (isCoordinatorsActive ? ' is-active' : '')}
          aria-pressed={isCoordinatorsActive}
          data-testid="matter-scope-coordinators"
          title={coordBtnTitle}
          onClick={() => setScope(COORDINATORS_SCOPE, '')}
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
          {badgeAttention > 0 ? (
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
          ) : badgeRunning > 0 ? (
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
        renderGlobalFilteredResults()
      ) : effectiveScope === STANDALONE_SCOPE ? (
        standaloneFilteredCount === 0 ? (
          <p className="matter-node-empty">
            {isEn ? 'No standalone sessions.' : '当前没有未归属事项的独立会话'}
          </p>
        ) : null
      ) : effectiveScope === COORDINATORS_SCOPE ? (
        renderCoordinatorsView()
      ) : activeMatterTarget ? (
        renderFocusedMatter(activeMatterTarget)
      ) : null}

      {archivedMatters.length > 0 && !hasActiveFilter && (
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
      )}

      {renderPickerOverlay()}
    </div>
  );
}
