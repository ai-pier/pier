import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  type Agent,
  type DelegationStatus,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
  type Session,
} from '@ai-pier/core';
import { ActivityBadge } from './ActivityBadge.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { centerDeviceLabel, DeviceBadge } from './DeviceBadge.tsx';
import { CollaborationBadge } from './CollaborationBadge.tsx';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx';
import { agentName, displayTime } from './environment.ts';
import {
  isAttentionSession,
  isDismissibleAttention,
  isRecentFailedSession,
  isRunningSession,
  isSessionAttentionDismissed,
  projectBasename,
} from './orchestration.ts';

type TriageFilter = 'all' | 'attention' | 'running';
type GroupMode = 'none' | 'space' | 'device';

const delegationShortLabel: Record<DelegationStatus, { zh: string; en: string }> = {
  active: { zh: '托管中', en: 'Active' },
  reviewing: { zh: '待验收', en: 'Review' },
  'waiting-approval': { zh: '待审批', en: 'Approval' },
  'needs-human': { zh: '待介入', en: 'Escalated' },
  'paused-by-human': { zh: '人工接管', en: 'Paused' },
  completed: { zh: '已完成', en: 'Done' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
};

interface Props {
  sessions: Session[];
  selected: string;
  onPick(id: string): void;
  issues: { agent: string; code: string; message: string }[];
  loading: boolean;
  failure: string;
  refresh(): void;
  refreshing: boolean;
  create(): void;
  providerLabels?: ReadonlyMap<string, string>;
  dismissals?: Readonly<Record<string, string>>;
  attentionError?: string;
  onDismissAttention?(sessions: readonly Session[]): void;
  onRestoreAttention?(sessionIds?: readonly string[]): void;
  demo?: string;
  demoControls?: ReactNode;
  forcedTriage?: TriageFilter;
  onClearForcedTriage?(): void;
  mattersWorkspace?: MatterWorkspaceSnapshot;
  onOpenMatter?(matterId: string): void;
  onCreateMatter?(parentId?: string | null): void;
  onCreateInMatter?(matterId: string, role: MatterSessionRole): void;
}

export function Sidebar({
  sessions,
  selected,
  onPick,
  issues,
  loading,
  failure,
  refresh,
  refreshing,
  create,
  providerLabels,
  dismissals,
  attentionError,
  onDismissAttention,
  onRestoreAttention,
  demo,
  demoControls,
  forcedTriage,
  onClearForcedTriage,
  mattersWorkspace,
  onOpenMatter,
  onCreateMatter,
  onCreateInMatter,
}: Props) {
  const { locale, isEn } = useLocale();
  const centerLabel = centerDeviceLabel(locale);
  const groupOptions = useMemo<readonly SelectMenuOption[]>(
    () =>
      isEn
        ? [
            { value: 'none', label: 'By Time', description: 'Unified chronological order' },
            { value: 'space', label: 'By Project', description: 'Group by working directory' },
            { value: 'device', label: 'By Device', description: 'Group by origin device' },
          ]
        : [
            { value: 'none', label: '按时间', description: '按最近活跃统一排序' },
            { value: 'space', label: '按项目', description: '按工作目录归组' },
            { value: 'device', label: '按设备', description: '按来源设备归组' },
          ],
    [isEn],
  );
  const [agent, setAgent] = useState<Agent>('');
  const [device, setDevice] = useState('all');
  const [search, setSearch] = useState('');
  const [triage, setTriage] = useState<TriageFilter>('all');
  const [groupMode, setGroupMode] = useState<GroupMode>('none');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedMatters, setCollapsedMatters] = useState<Record<string, boolean>>({});
  const [shown, setShown] = useState(100);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (forcedTriage) {
      setTriage(forcedTriage);
      onClearForcedTriage?.();
    }
  }, [forcedTriage, onClearForcedTriage]);

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 'k' &&
        searchRef.current?.offsetParent
      ) {
        event.preventDefault();
        searchRef.current.focus();
        searchRef.current.select();
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const deviceEntries = useMemo(() => {
    const map = new Map<string, { name: string; online: boolean }>();
    for (const { device: d } of sessions) {
      if (d) map.set(d.id, { name: d.name, online: d.online });
    }
    return map;
  }, [sessions]);

  const activeDevice = device === 'center' || deviceEntries.has(device) ? device : 'all';

  const deviceOptions = useMemo<SelectMenuOption[]>(() => {
    const opts: SelectMenuOption[] = [
      { value: 'all', label: isEn ? 'All Devices' : '全部设备' },
      { value: 'center', label: centerLabel, dot: 'online' },
    ];
    for (const [id, info] of deviceEntries) {
      opts.push({
        value: id,
        label: info.name,
        dot: info.online ? 'online' : 'offline',
        badge: info.online ? undefined : isEn ? 'Offline' : '离线',
      });
    }
    return opts;
  }, [deviceEntries, isEn, centerLabel]);

  const sourceNames = useMemo(() => {
    const labels = new Map<Agent, string>();
    for (const session of sessions)
      labels.set(session.agent, agentName(session.agent, session.agentLabel));
    for (const issue of issues)
      if (!labels.has(issue.agent)) labels.set(issue.agent, agentName(issue.agent));
    return labels;
  }, [sessions, issues]);

  const activeAgent = sourceNames.has(agent) ? agent : '';

  const matterModel = useMemo(() => {
    const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
    const matterById = new Map<string, Matter>(activeMatters.map((m) => [m.id, m]));
    const childrenByParent = new Map<string, Matter[]>();
    for (const m of activeMatters) {
      const parentKey = m.parentId && matterById.has(m.parentId) ? m.parentId : '__root__';
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(m);
      childrenByParent.set(parentKey, list);
    }
    const bindingBySession = new Map<string, MatterSessionBinding>();
    const bindingsByMatter = new Map<string, MatterSessionBinding[]>();
    for (const b of mattersWorkspace?.bindings ?? []) {
      if (!matterById.has(b.matterId)) continue;
      bindingBySession.set(b.sessionId, b);
      const list = bindingsByMatter.get(b.matterId) ?? [];
      list.push(b);
      bindingsByMatter.set(b.matterId, list);
    }
    const liveDelegations = (mattersWorkspace?.delegations ?? []).filter(
      (d) => d.status !== 'cancelled',
    );
    const needsHumanSessionIds = new Set<string>();
    const delegationsBySupervisor = new Map<string, MatterDelegation[]>();
    const delegationByChild = new Map<string, MatterDelegation>();
    for (const d of liveDelegations) {
      if (d.status === 'needs-human') {
        needsHumanSessionIds.add(d.childSessionId);
        needsHumanSessionIds.add(d.supervisorSessionId);
      }
      const list = delegationsBySupervisor.get(d.supervisorSessionId) ?? [];
      list.push(d);
      delegationsBySupervisor.set(d.supervisorSessionId, list);
      if (!delegationByChild.has(d.childSessionId) || d.status !== 'completed') {
        delegationByChild.set(d.childSessionId, d);
      }
    }
    return {
      activeMatters,
      matterById,
      childrenByParent,
      bindingBySession,
      bindingsByMatter,
      needsHumanSessionIds,
      delegationsBySupervisor,
      delegationByChild,
    };
  }, [mattersWorkspace]);

  const isSessionAttention = (s: Session) =>
    isAttentionSession(s, dismissals) || matterModel.needsHumanSessionIds.has(s.id);

  const attentionCount = useMemo(
    () => sessions.filter((s) => isSessionAttention(s)).length,
    [sessions, dismissals, matterModel.needsHumanSessionIds],
  );
  const dismissedCount = useMemo(
    () =>
      sessions.filter((s) => isRecentFailedSession(s) && isSessionAttentionDismissed(s, dismissals))
        .length,
    [sessions, dismissals],
  );
  const runningCount = useMemo(() => sessions.filter(isRunningSession).length, [sessions]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (activeAgent && s.agent !== activeAgent) return false;
      if (activeDevice !== 'all' && (s.device?.id ?? 'center') !== activeDevice) return false;
      if (triage === 'attention' && !isSessionAttention(s)) return false;
      if (triage === 'running' && !isRunningSession(s)) return false;
      if (!needle) return true;
      const binding = matterModel.bindingBySession.get(s.id);
      const matterTitle = binding
        ? (matterModel.matterById.get(binding.matterId)?.title ?? '')
        : '';
      return [
        s.title,
        s.cwd,
        s.nativeId,
        agentName(s.agent, s.agentLabel),
        s.device?.name ?? centerLabel,
        matterTitle,
      ].some((field) => field.toLowerCase().includes(needle));
    });
  }, [sessions, activeAgent, search, activeDevice, triage, dismissals, centerLabel, matterModel]);

  const dismissibleInAttention = useMemo(
    () => (triage === 'attention' ? filtered.filter(isDismissibleAttention) : []),
    [triage, filtered],
  );

  const groups = useMemo(() => {
    if (groupMode === 'none') {
      return filtered.length ? [{ key: 'all', title: '', items: filtered }] : [];
    }
    const buckets = new Map<string, { title: string; items: Session[] }>();
    for (const s of filtered) {
      const key =
        groupMode === 'space'
          ? s.cwd || (isEn ? 'No workspace' : '未指定工作区')
          : (s.device?.id ?? 'center');
      const title =
        groupMode === 'space' ? projectBasename(s.cwd) : (s.device?.name ?? centerLabel);
      const existing = buckets.get(key);
      if (existing) existing.items.push(s);
      else buckets.set(key, { title, items: [s] });
    }
    return [...buckets.entries()]
      .map(([key, value]) => ({ key, title: value.title, items: value.items }))
      .sort((a, b) => {
        const aLive = a.items.some((s) => isAttentionSession(s, dismissals) || isRunningSession(s))
          ? 1
          : 0;
        const bLive = b.items.some((s) => isAttentionSession(s, dismissals) || isRunningSession(s))
          ? 1
          : 0;
        if (aLive !== bLive) return bLive - aLive;
        return b.items.length - a.items.length;
      });
  }, [filtered, groupMode, dismissals]);

  const filteredById = useMemo(() => new Map(filtered.map((s) => [s.id, s])), [filtered]);
  const showMatterTree = groupMode === 'none' && matterModel.activeMatters.length > 0;
  const standaloneFiltered = useMemo(
    () =>
      showMatterTree ? filtered.filter((s) => !matterModel.bindingBySession.has(s.id)) : filtered,
    [showMatterTree, filtered, matterModel.bindingBySession],
  );
  const hasMore = showMatterTree
    ? standaloneFiltered.length > shown
    : groups.some((g) => g.items.length > shown);

  function renderSessionItem(
    s: Session,
    extra?: {
      role?: MatterSessionRole;
      delegation?: MatterDelegation;
      indent?: number;
    },
  ) {
    const isDismissed = isSessionAttentionDismissed(s, dismissals);
    const canDismiss = !isDismissed && isDismissibleAttention(s) && !!onDismissAttention;
    const hasActiveStatus =
      !isDismissed && s.activity.state !== 'idle' && s.activity.state !== 'unknown';
    const del = extra?.delegation ?? matterModel.delegationByChild.get(s.id);
    const delLabel = del ? delegationShortLabel[del.status][isEn ? 'en' : 'zh'] : undefined;
    const indentPx = extra?.indent ? Math.min(extra.indent, 4) * 14 : 0;
    return (
      <li
        key={s.id}
        style={indentPx ? { paddingLeft: indentPx } : undefined}
        className={
          'session-item' +
          (canDismiss ? ' has-dismiss' : '') +
          (triage === 'attention' ? ' is-attention-mode' : '') +
          (indentPx ? ' is-delegated-child' : '')
        }
      >
        <button
          className="session-row"
          type="button"
          aria-current={s.id === selected ? 'true' : undefined}
          data-testid="session-row"
          data-session-id={s.id}
          onClick={() => onPick(s.id)}
        >
          <span className="row-main">
            <AgentLogo agent={s.agent} label={s.agentLabel} size="sm" decorative />
            <span className="row-title">
              <strong>{s.title || (isEn ? 'Untitled Session' : '未命名会话')}</strong>
            </span>
            <time className="row-time" dateTime={s.updatedAt}>
              {displayTime(s.updatedAt)}
            </time>
          </span>
          <span className="row-meta">
            {extra?.role === 'coordinator' && (
              <span className="matter-role-pill">{isEn ? 'Lead' : '主控'}</span>
            )}
            {del && del.status !== 'completed' && delLabel && (
              <span className={'matter-status-pill is-' + del.status}>{delLabel}</span>
            )}
            {hasActiveStatus && <ActivityBadge activity={s.activity} compact />}
            {s.pierMcp && <CollaborationBadge access={s.pierMcp} />}
            {s.provider && s.provider !== 'native' && (
              <span className="provider-pill">{providerLabels?.get(s.provider) ?? s.provider}</span>
            )}
            {deviceEntries.size > 0 && (
              <>
                <DeviceBadge device={s.device} />
                <span className="meta-sep" aria-hidden="true">
                  ·
                </span>
              </>
            )}
            {s.cwd ? (
              <span className="row-project" title={s.cwd}>
                {projectBasename(s.cwd)}
              </span>
            ) : (
              <span>{agentName(s.agent, s.agentLabel)}</span>
            )}
          </span>
        </button>
        {canDismiss && (
          <button
            type="button"
            className="session-dismiss-btn"
            aria-label="清理失败状态"
            title="清理该失败状态，从待介入移除"
            data-testid="session-dismiss-btn"
            onClick={(event) => {
              event.stopPropagation();
              onDismissAttention([s]);
            }}
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </li>
    );
  }

  const hasActiveFilter =
    !!search.trim() || triage !== 'all' || !!activeAgent || activeDevice !== 'all';

  function countMatterSubtree(
    matterId: string,
    seen = new Set<string>(),
  ): {
    sessions: number;
    needsHuman: number;
    matchesSearch: boolean;
  } {
    if (seen.has(matterId)) return { sessions: 0, needsHuman: 0, matchesSearch: false };
    seen.add(matterId);
    const matter = matterModel.matterById.get(matterId);
    const needle = search.trim().toLowerCase();
    let matchesSearch = !needle || (matter?.title.toLowerCase().includes(needle) ?? false);
    let sessionCount = 0;
    let needsHuman = 0;
    for (const b of matterModel.bindingsByMatter.get(matterId) ?? []) {
      if (filteredById.has(b.sessionId)) {
        sessionCount += 1;
        if (matterModel.needsHumanSessionIds.has(b.sessionId)) needsHuman += 1;
      }
    }
    for (const child of matterModel.childrenByParent.get(matterId) ?? []) {
      const sub = countMatterSubtree(child.id, seen);
      sessionCount += sub.sessions;
      needsHuman += sub.needsHuman;
      if (sub.matchesSearch) matchesSearch = true;
    }
    return { sessions: sessionCount, needsHuman, matchesSearch };
  }

  function renderMatterNode(
    matter: Matter,
    depth: number,
    visitedMatters = new Set<string>(),
  ): ReactNode {
    if (visitedMatters.has(matter.id)) return null;
    const nextVisited = new Set(visitedMatters);
    nextVisited.add(matter.id);

    const stats = countMatterSubtree(matter.id);
    if (
      hasActiveFilter &&
      stats.sessions === 0 &&
      !(search.trim() && stats.matchesSearch && triage === 'all')
    ) {
      return null;
    }

    const collapsed = !!collapsedMatters[matter.id];
    const bindings = matterModel.bindingsByMatter.get(matter.id) ?? [];
    const visibleBindings = bindings.filter((b) => filteredById.has(b.sessionId));
    const visibleIds = new Set(visibleBindings.map((b) => b.sessionId));
    const bindingMap = new Map(visibleBindings.map((b) => [b.sessionId, b]));

    // Indent delegated children under their supervisor inside this Matter (cycle-guarded).
    const delegatedChildInMatter = new Set<string>();
    const childrenBySup = new Map<
      string,
      Array<{ session: Session; delegation: MatterDelegation }>
    >();
    for (const b of visibleBindings) {
      const children = matterModel.delegationsBySupervisor.get(b.sessionId) ?? [];
      for (const d of children) {
        if (visibleIds.has(d.childSessionId) && d.childSessionId !== b.sessionId) {
          delegatedChildInMatter.add(d.childSessionId);
          const list = childrenBySup.get(b.sessionId) ?? [];
          const childSession = filteredById.get(d.childSessionId);
          if (childSession && !list.some((x) => x.session.id === childSession.id)) {
            list.push({ session: childSession, delegation: d });
            childrenBySup.set(b.sessionId, list);
          }
        }
      }
    }

    const topBindings = visibleBindings
      .filter((b) => !delegatedChildInMatter.has(b.sessionId))
      .sort((a, b) => {
        if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1;
        const sa = filteredById.get(a.sessionId);
        const sb = filteredById.get(b.sessionId);
        return (sb?.updatedAt ?? '').localeCompare(sa?.updatedAt ?? '');
      });

    const renderedSessions = new Set<string>();
    const renderSessionBranch = (
      sessionId: string,
      indent: number,
      delegation?: MatterDelegation,
    ): ReactNode[] => {
      if (renderedSessions.has(sessionId)) return [];
      const s = filteredById.get(sessionId);
      if (!s) return [];
      renderedSessions.add(sessionId);
      const b = bindingMap.get(sessionId);
      const out: ReactNode[] = [renderSessionItem(s, { role: b?.role, delegation, indent })];
      for (const child of childrenBySup.get(sessionId) ?? []) {
        out.push(...renderSessionBranch(child.session.id, indent + 1, child.delegation));
      }
      return out;
    };

    const sessionNodes: ReactNode[] = [];
    for (const b of topBindings) {
      sessionNodes.push(...renderSessionBranch(b.sessionId, 0));
    }
    // Render any remaining sessions (e.g. if a mutual edge existed) cleanly without loss.
    for (const b of visibleBindings) {
      if (!renderedSessions.has(b.sessionId)) {
        sessionNodes.push(...renderSessionBranch(b.sessionId, 0));
      }
    }

    const childMatters = matterModel.childrenByParent.get(matter.id) ?? [];

    return (
      <section
        key={matter.id}
        className="matter-node"
        style={depth > 0 ? { marginLeft: Math.min(depth, 5) * 12 } : undefined}
        data-testid="matter-node"
        data-matter-id={matter.id}
      >
        <div className="matter-node-head">
          <button
            type="button"
            className="matter-node-toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? '展开事项' : '折叠事项'}
            onClick={() =>
              setCollapsedMatters((prev) => ({ ...prev, [matter.id]: !prev[matter.id] }))
            }
          >
            <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
          </button>
          <button
            type="button"
            className="matter-node-title"
            title={matter.summary || matter.title}
            onClick={() => onOpenMatter?.(matter.id)}
          >
            <Icon name="folder" size={13} />
            <span>{matter.title}</span>
            <span className="matter-node-count">{stats.sessions}</span>
            {stats.needsHuman > 0 && (
              <span className="matter-alert-pill">
                {isEn ? `Alert ${stats.needsHuman}` : `待介入 ${stats.needsHuman}`}
              </span>
            )}
          </button>
          {onCreateInMatter && (
            <button
              type="button"
              className="matter-node-add"
              title={isEn ? 'New coordinator session in matter' : '在事项中新建主控会话'}
              aria-label={isEn ? 'New coordinator session' : '在事项中新建主控会话'}
              onClick={() => onCreateInMatter(matter.id, 'coordinator')}
            >
              <Icon name="plus" size={12} />
            </button>
          )}
        </div>
        {!collapsed && (
          <div className="matter-node-body">
            {sessionNodes.length > 0 && <ul className="session-list">{sessionNodes}</ul>}
            {childMatters.map((child) => renderMatterNode(child, depth + 1, nextVisited))}
            {sessionNodes.length === 0 && childMatters.length === 0 && (
              <p className="matter-node-empty">
                {isEn
                  ? 'No sessions yet — click title to configure.'
                  : '暂无会话，点击事项名配置或新建'}
              </p>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <aside aria-label={isEn ? 'Session list' : '会话列表'} className="sidebar">
      <div className="side-tools">
        <div className="section-row">
          <h1>
            <span>{demo || (isEn ? 'Sessions' : '会话')}</span>
            {!demo && <span className="count">{sessions.length}</span>}
          </h1>
          <div className="sidebar-actions">
            <SelectMenu
              variant="quiet"
              align="end"
              ariaLabel={isEn ? 'Group by' : '分组维度'}
              testId="sidebar-group-select"
              value={groupMode}
              options={groupOptions}
              minMenuWidth={168}
              onChange={(next) => setGroupMode(next as GroupMode)}
            />
            <button
              type="button"
              className="icon-button"
              disabled={refreshing}
              onClick={refresh}
              aria-label={
                refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'
              }
              title={refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'}
            >
              <Icon name="refresh" size={14} />
            </button>
            {onCreateMatter && (
              <button
                type="button"
                className="icon-button"
                data-testid="create-matter-btn"
                onClick={() => onCreateMatter(null)}
                aria-label={isEn ? 'New Matter' : '新建事项分组'}
                title={
                  isEn ? 'New Matter (recursive group)' : '新建事项分组（支持多级嵌套与主控托管）'
                }
              >
                <Icon name="folder" size={14} />
              </button>
            )}
            <button type="button" className="btn btn-primary" onClick={create}>
              <Icon name="plus" size={13} />
              <span>{isEn ? 'New' : '新建'}</span>
            </button>
          </div>
        </div>

        <label className="search">
          <span className="search-icon" aria-hidden="true">
            <Icon name="search" size={13} />
          </span>
          <input
            ref={searchRef}
            type="search"
            placeholder={isEn ? 'Search sessions, projects, or ID' : '搜索会话、项目或 ID'}
            aria-label={isEn ? 'Search sessions' : '搜索会话'}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setShown(100);
            }}
          />
          <span className="search-kbd" aria-hidden="true">
            ⌘K
          </span>
        </label>

        <div className="triage-row">
          <div
            className="triage-tabs"
            role="group"
            aria-label={isEn ? 'Status filter' : '状态分流'}
          >
            <button
              type="button"
              className="triage-tab"
              aria-pressed={triage === 'all'}
              onClick={() => setTriage('all')}
            >
              {isEn ? 'All' : '全部'}
            </button>
            <button
              type="button"
              className="triage-tab"
              aria-pressed={triage === 'attention'}
              onClick={() => setTriage('attention')}
            >
              {attentionCount > 0 && <span className="triage-dot is-alert" />}
              <span>{isEn ? 'Attention' : '待介入'}</span>
              {attentionCount > 0 && <span>{attentionCount}</span>}
            </button>
            <button
              type="button"
              className="triage-tab"
              aria-pressed={triage === 'running'}
              onClick={() => setTriage('running')}
            >
              {runningCount > 0 && <span className="triage-dot is-live" />}
              <span>{isEn ? 'Running' : '运行中'}</span>
              {runningCount > 0 && <span>{runningCount}</span>}
            </button>
          </div>

          {deviceEntries.size > 0 && (
            <SelectMenu
              variant="quiet"
              align="end"
              ariaLabel={isEn ? 'Filter by device' : '筛选设备'}
              testId="sidebar-device-select"
              value={activeDevice}
              options={deviceOptions}
              minMenuWidth={168}
              onChange={(next) => {
                setDevice(next);
                setShown(100);
              }}
            />
          )}
        </div>

        {sourceNames.size > 0 && (
          <div
            className="filters"
            role="group"
            aria-label={isEn ? 'Filter by runtime' : '筛选来源'}
          >
            {['', ...sourceNames.keys()].map((key) => (
              <button
                type="button"
                key={key || 'all'}
                aria-pressed={key === activeAgent}
                onClick={() => {
                  setAgent(key);
                  setShown(100);
                }}
              >
                {key ? sourceNames.get(key) : isEn ? 'All' : '全部'}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="side-scroll">
        {failure && (
          <p role="alert" className="problem">
            {failure}
          </p>
        )}
        {issues.map((issue) => (
          <p className="problem" key={issue.agent + ':' + issue.code}>
            {agentName(issue.agent)} · {issue.message}
          </p>
        ))}

        {attentionError && (
          <p role="alert" className="problem" data-testid="attention-error">
            {attentionError}
          </p>
        )}
        {triage === 'attention' && dismissibleInAttention.length > 0 && onDismissAttention && (
          <div className="triage-clear-bar" data-testid="attention-clear-bar">
            <span>{dismissibleInAttention.length} 条近期失败记录</span>
            <button
              type="button"
              className="triage-clear-btn"
              data-testid="attention-clear-all"
              onClick={() => onDismissAttention(dismissibleInAttention)}
            >
              全部清理
            </button>
          </div>
        )}

        {!filtered.length && (!showMatterTree || hasActiveFilter) && (
          <p role="status" className="empty">
            {loading
              ? isEn
                ? 'Loading sessions…'
                : '正在读取会话…'
              : sessions.length
                ? triage === 'attention'
                  ? isEn
                    ? 'No sessions need attention.'
                    : '暂无待介入会话。'
                  : triage === 'running'
                    ? isEn
                      ? 'No running sessions.'
                      : '暂无运行中会话。'
                    : isEn
                      ? 'No matching sessions.'
                      : '没有匹配的会话。'
                : failure || issues.length
                  ? isEn
                    ? 'No sessions available.'
                    : '当前没有可展示的会话。'
                  : isEn
                    ? 'No native sessions discovered yet.'
                    : '尚未发现原生会话。'}
          </p>
        )}

        {showMatterTree ? (
          <>
            <div className="matter-tree" data-testid="matter-tree">
              {(matterModel.childrenByParent.get('__root__') ?? []).map((rootMatter) =>
                renderMatterNode(rootMatter, 0),
              )}
            </div>
            {standaloneFiltered.length > 0 && (
              <section
                className="standalone-zone"
                aria-label={isEn ? 'Standalone sessions' : '独立会话'}
              >
                <div className="matter-section-divider">
                  <span>{isEn ? 'Standalone Sessions' : '独立会话'}</span>
                  <small>{standaloneFiltered.length}</small>
                </div>
                <ul className="session-list">
                  {standaloneFiltered.slice(0, shown).map((s) => renderSessionItem(s))}
                </ul>
              </section>
            )}
          </>
        ) : groupMode === 'none' ? (
          groups[0] && (
            <ul className="session-list">
              {groups[0].items.slice(0, shown).map((s) => renderSessionItem(s))}
            </ul>
          )
        ) : (
          groups.map((group) => {
            const collapsed = !!collapsedGroups[group.key];
            return (
              <section className="session-group" key={group.key} aria-label={group.title}>
                <div className="session-group-head">
                  <h2 className="session-group-title" title={group.title}>
                    <span>{group.title}</span>
                    <span className="session-group-count">{group.items.length}</span>
                  </h2>
                  <button
                    type="button"
                    className="session-group-toggle"
                    onClick={() =>
                      setCollapsedGroups((prev) => ({
                        ...prev,
                        [group.key]: !prev[group.key],
                      }))
                    }
                  >
                    <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
                  </button>
                </div>
                {!collapsed && (
                  <ul className="session-list">
                    {group.items.slice(0, shown).map((s) => renderSessionItem(s))}
                  </ul>
                )}
              </section>
            );
          })
        )}

        {hasMore && (
          <button type="button" className="more" onClick={() => setShown(shown + 100)}>
            显示更多会话
          </button>
        )}

        {triage === 'attention' && dismissedCount > 0 && onRestoreAttention && (
          <div className="triage-restored-foot" data-testid="attention-dismissed-foot">
            <span>已清理 {dismissedCount} 条历史失败状态</span>
            <button
              type="button"
              className="quiet-link-btn"
              data-testid="attention-restore-all"
              onClick={() => onRestoreAttention()}
            >
              恢复查看
            </button>
          </div>
        )}
      </div>

      {demoControls && <div className="side-footer">{demoControls}</div>}
    </aside>
  );
}
