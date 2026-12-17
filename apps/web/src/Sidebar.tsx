import { PluginSlot, usePlugins } from './plugin-host.ts';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { type Agent, type Session } from '@ai-pier/core';
import type { SidebarSessionMenuItem, SidebarSessionRowOptions } from '@ai-pier/core/plugin';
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
  onRenameSession?(session: Session): void;
  demo?: string;
  demoControls?: ReactNode;
  forcedTriage?: TriageFilter;
  onClearForcedTriage?(): void;
  onCloseMobile?(): void;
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
  onRenameSession,
  demo,
  demoControls,
  forcedTriage,
  onClearForcedTriage,
  onCloseMobile,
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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [pluginRows, setPluginRows] = useState<
    Array<{ key: number; container: HTMLElement; options: SidebarSessionRowOptions }>
  >([]);
  const nextPluginRowKey = useRef(1);
  const mountSessionRow = useCallback(
    (container: HTMLElement, initial: SidebarSessionRowOptions) => {
      const key = nextPluginRowKey.current++;
      setPluginRows((prev) => [...prev, { key, container, options: initial }]);
      return {
        update(next: SidebarSessionRowOptions) {
          setPluginRows((prev) =>
            prev.map((row) => (row.key === key ? { ...row, options: next } : row)),
          );
        },
        dispose() {
          setPluginRows((prev) => prev.filter((row) => row.key !== key));
        },
      };
    },
    [],
  );
  const [shown, setShown] = useState(100);
  const searchRef = useRef<HTMLInputElement>(null);
  const [openRowMenu, setOpenRowMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
    items: readonly SidebarSessionMenuItem[];
    submenuPath: string[];
    filter: string;
  } | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openRowMenu) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpenRowMenu(null);
    }
    function onPointerDown(event: PointerEvent) {
      if (rowMenuRef.current && !rowMenuRef.current.contains(event.target as Node)) {
        setOpenRowMenu(null);
      }
    }
    function onResize() {
      setOpenRowMenu(null);
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [openRowMenu]);

  function openSessionMenuAt(
    sessionId: string,
    items: readonly SidebarSessionMenuItem[],
    x: number,
    y: number,
  ) {
    if (!items.length) return;
    const menuWidth = 224;
    const estHeight = Math.min(340, items.length * 36 + 24);
    const clampedX = Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8));
    const clampedY = Math.max(8, Math.min(y, window.innerHeight - estHeight - 8));
    setOpenRowMenu({
      sessionId,
      x: clampedX,
      y: clampedY,
      items,
      submenuPath: [],
      filter: '',
    });
  }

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
  const hasActiveFilter =
    !!search.trim() || triage !== 'all' || !!activeAgent || activeDevice !== 'all';

  const plugins = usePlugins();
  const partition = useMemo(
    () => plugins.partition(sessions, { hasActiveFilter }),
    [sessions, plugins, hasActiveFilter],
  );

  const isSessionAttention = (s: Session) =>
    isAttentionSession(s, dismissals) || partition.attention.has(s.id);

  const attentionCount = useMemo(
    () => sessions.filter((s) => isSessionAttention(s)).length,
    [sessions, dismissals, partition.attention],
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
      return [
        s.title,
        s.cwd,
        s.nativeId,
        agentName(s.agent, s.agentLabel),
        s.device?.name ?? centerLabel,
        partition.labels.get(s.id) ?? '',
      ].some((field) => field.toLowerCase().includes(needle));
    });
  }, [sessions, activeAgent, search, activeDevice, triage, dismissals, centerLabel, partition]);

  const dismissibleInAttention = useMemo(
    () =>
      triage === 'attention'
        ? filtered.filter(
            (s) =>
              isRecentFailedSession(s) &&
              isDismissibleAttention(s) &&
              !isSessionAttentionDismissed(s, dismissals),
          )
        : [],
    [triage, filtered, dismissals],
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
        const aLive = a.items.some((s) => isSessionAttention(s) || isRunningSession(s)) ? 1 : 0;
        const bLive = b.items.some((s) => isSessionAttention(s) || isRunningSession(s)) ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        return b.items.length - a.items.length;
      });
  }, [filtered, groupMode, dismissals, partition.attention]);

  const partitioned = groupMode === 'none' && partition.groups;
  const standaloneFiltered = filtered.filter((s) => !partition.hidden.has(s.id));
  const hasMore = partitioned
    ? !partition.suppressStandalone && standaloneFiltered.length > shown
    : groups.some((g) => g.items.length > shown);

  function attentionReasonTooltip(
    s: Session,
    rowOptions?: Pick<SidebarSessionRowOptions, 'pills' | 'subtitle' | 'subtitleTitle'>,
  ): string | undefined {
    const reasons: string[] = [];
    const pillReasons = (rowOptions?.pills ?? []).map((p) => p.title).filter(Boolean) as string[];
    if (pillReasons.length) reasons.push(...pillReasons);
    else if (rowOptions?.subtitleTitle || rowOptions?.subtitle) {
      reasons.push(rowOptions.subtitleTitle || rowOptions.subtitle || '');
    }
    const dismissed = isSessionAttentionDismissed(s, dismissals);
    if (s.activity.state === 'waiting-approval') {
      reasons.push(isEn ? 'Waiting for approval' : '等待审批');
    } else if (s.activity.state === 'waiting-input') {
      reasons.push(isEn ? 'Waiting for your answer' : '等待提问回复');
    } else if (s.activity.state === 'failed' && !dismissed && isRecentFailedSession(s)) {
      reasons.push(isEn ? 'Last turn failed' : '执行失败');
    }
    if (!reasons.length) return undefined;
    const prefix = isEn ? 'Needs Attention: ' : '待介入原因：';
    return prefix + [...new Set(reasons)].join(' · ');
  }

  function buildSessionMenuItems(
    s: Session,
    rawItems?: readonly SidebarSessionMenuItem[],
  ): readonly SidebarSessionMenuItem[] {
    const pluginItems = rawItems ?? plugins.sessionMenuItems(s, { isEn });
    if (!onRenameSession) return pluginItems;
    const renameItem: SidebarSessionMenuItem = {
      id: 'rename',
      label: isEn ? 'Rename' : '重命名',
      icon: 'pencil',
      onSelect: () => onRenameSession(s),
    };
    if (!pluginItems.length) return [renameItem];
    const [first, ...rest] = pluginItems;
    return [renameItem, { ...first, dividerBefore: true }, ...rest];
  }

  function renderSessionItemContent(
    s: Session,
    rowOptions?: Pick<
      SidebarSessionRowOptions,
      'pills' | 'subtitle' | 'subtitleTitle' | 'action' | 'quickAction' | 'menuItems'
    >,
  ) {
    const pills = rowOptions?.pills;
    const rowAction = rowOptions?.action;
    const quickAction = rowOptions?.quickAction;
    const menuItems = buildSessionMenuItems(s, rowOptions?.menuItems);
    const isDismissed = isSessionAttentionDismissed(s, dismissals);
    const canDismiss = !isDismissed && isDismissibleAttention(s) && !!onDismissAttention;
    const hasPrimaryDismiss = Boolean(rowAction || canDismiss);
    const showQuickAction = Boolean(!hasPrimaryDismiss && quickAction);
    const hasMenu = menuItems.length > 0;
    const isMenuOpenHere = openRowMenu?.sessionId === s.id;
    const hasActiveStatus =
      !isDismissed && s.activity.state !== 'idle' && s.activity.state !== 'unknown';
    const rowTooltip = attentionReasonTooltip(s, rowOptions);
    return (
      <>
        <button
          className="session-row"
          type="button"
          aria-current={s.id === selected ? 'true' : undefined}
          title={rowTooltip}
          data-testid="session-row"
          data-session-id={s.id}
          onClick={() => onPick(s.id)}
          onContextMenu={(event) => {
            if (!hasMenu) return;
            event.preventDefault();
            openSessionMenuAt(s.id, menuItems, event.clientX, event.clientY);
          }}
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
            {pills?.map((pill, index) => (
              <span
                key={`${pill.label}-${index}`}
                className={'sidebar-plugin-pill is-' + (pill.tone ?? 'neutral')}
                title={pill.title}
              >
                {pill.label}
              </span>
            ))}
            {hasActiveStatus && <ActivityBadge activity={s.activity} compact />}
            {s.pierMcp && <CollaborationBadge access={s.pierMcp} />}
            {s.provider && s.provider !== 'native' && (
              <span className="provider-pill">{providerLabels?.get(s.provider) ?? s.provider}</span>
            )}
            {s.device && (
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
          {rowOptions?.subtitle && (
            <span
              className={'row-subtitle' + (partition.attention.has(s.id) ? ' is-attention' : '')}
              title={rowOptions.subtitleTitle ?? rowOptions.subtitle}
            >
              {rowOptions.subtitle}
            </span>
          )}
        </button>
        {(hasPrimaryDismiss || showQuickAction || hasMenu) && (
          <div className={'session-row-actions' + (isMenuOpenHere ? ' is-open' : '')}>
            {rowAction ? (
              <button
                type="button"
                className="session-dismiss-btn"
                aria-label={rowAction.label}
                title={rowAction.title ?? rowAction.label}
                data-testid={rowAction.testId ?? 'session-dismiss-btn'}
                onClick={(event) => {
                  event.stopPropagation();
                  rowAction.onClick();
                }}
              >
                <Icon name={rowAction.icon ?? 'close'} size={12} />
              </button>
            ) : canDismiss ? (
              <button
                type="button"
                className="session-dismiss-btn"
                aria-label={isEn ? 'Dismiss failed alert' : '清理失败状态'}
                title={
                  isEn
                    ? 'Ignore this failed alert and remove from Attention'
                    : '清理该失败状态，从待介入移除'
                }
                data-testid="session-dismiss-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  onDismissAttention([s]);
                }}
              >
                <Icon name="close" size={12} />
              </button>
            ) : (
              showQuickAction &&
              quickAction && (
                <button
                  type="button"
                  className="session-action-btn session-quick-action-btn"
                  aria-label={quickAction.label}
                  title={quickAction.title ?? quickAction.label}
                  data-testid={quickAction.testId ?? 'session-quick-action-btn'}
                  onClick={(event) => {
                    event.stopPropagation();
                    quickAction.onClick();
                  }}
                >
                  <Icon name={quickAction.icon ?? 'archive'} size={12} />
                </button>
              )
            )}
            {hasMenu && (
              <button
                type="button"
                className={
                  'session-action-btn session-menu-btn' + (isMenuOpenHere ? ' is-open' : '')
                }
                aria-label={isEn ? 'Session actions' : '更多会话操作'}
                title={isEn ? 'More actions' : '更多操作'}
                aria-haspopup="menu"
                aria-expanded={isMenuOpenHere}
                data-testid="session-menu-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  if (isMenuOpenHere) {
                    setOpenRowMenu(null);
                    return;
                  }
                  const rect = event.currentTarget.getBoundingClientRect();
                  const itemRect =
                    event.currentTarget.closest('.session-item')?.getBoundingClientRect() ?? rect;
                  openSessionMenuAt(s.id, menuItems, rect.right - 224, itemRect.bottom + 4);
                }}
              >
                <Icon name="more" size={12} />
              </button>
            )}
          </div>
        )}
      </>
    );
  }

  function renderSessionItem(s: Session) {
    const isDismissed = isSessionAttentionDismissed(s, dismissals);
    const canDismiss = !isDismissed && isDismissibleAttention(s) && !!onDismissAttention;
    const hasMenu = Boolean(onRenameSession) || plugins.sessionMenuItems(s, { isEn }).length > 0;
    const isMenuOpenHere = openRowMenu?.sessionId === s.id;
    return (
      <li
        key={s.id}
        className={
          'session-item' +
          (canDismiss ? ' has-dismiss' : '') +
          (hasMenu ? ' has-row-menu' : '') +
          (isMenuOpenHere ? ' is-menu-open' : '') +
          (triage === 'attention' ? ' is-attention-mode' : '')
        }
      >
        {renderSessionItemContent(s)}
      </li>
    );
  }

  useLayoutEffect(() => {
    for (const row of pluginRows) {
      const s = row.options.session;
      const isDismissed = isSessionAttentionDismissed(s, dismissals);
      const canDismiss = !isDismissed && isDismissibleAttention(s) && !!onDismissAttention;
      const hasTrailingAction = Boolean(row.options.action || canDismiss);
      const hasMenu =
        Boolean(onRenameSession) ||
        (row.options.menuItems ?? plugins.sessionMenuItems(s, { isEn })).length > 0;
      const hasQuickAction = Boolean(!hasTrailingAction && row.options.quickAction);
      const isMenuOpenHere = openRowMenu?.sessionId === s.id;
      const indentPx = row.options.indent ? Math.min(row.options.indent, 4) * 12 : 0;
      row.container.className =
        'session-item' +
        (hasTrailingAction ? ' has-dismiss' : '') +
        (hasQuickAction ? ' has-quick-action' : '') +
        (hasMenu ? ' has-row-menu' : '') +
        (isMenuOpenHere ? ' is-menu-open' : '') +
        (triage === 'attention' ? ' is-attention-mode' : '') +
        (indentPx ? ' is-nested-session' : '') +
        (row.options.muted ? ' is-muted-session' : '');
      row.container.style.paddingLeft = indentPx ? `${indentPx}px` : '';
    }
  }, [
    pluginRows,
    dismissals,
    onDismissAttention,
    onRenameSession,
    triage,
    openRowMenu,
    plugins,
    isEn,
  ]);

  const secondaryFilterCount =
    (activeAgent ? 1 : 0) + (activeDevice !== 'all' ? 1 : 0) + (groupMode !== 'none' ? 1 : 0);
  const activeDeviceLabel =
    activeDevice === 'center' ? centerLabel : deviceEntries.get(activeDevice)?.name;
  const activeGroupLabel = groupOptions.find((opt) => opt.value === groupMode)?.label;

  return (
    <aside aria-label={isEn ? 'Session list' : '会话列表'} className="sidebar">
      <div className="side-tools">
        <button
          type="button"
          className={'sidebar-new-chat-btn' + (!selected ? ' is-home' : '')}
          data-testid="sidebar-new-chat"
          aria-current={!selected ? 'page' : undefined}
          onClick={create}
        >
          <span className="sidebar-new-chat-copy">
            <Icon name="plus" size={14} />
            <span>{isEn ? 'New chat' : '新对话'}</span>
          </span>
        </button>

        <div className="section-row">
          <h1>
            <span>{demo || (isEn ? 'Sessions' : '会话')}</span>
            {!demo && <span className="count">{sessions.length}</span>}
          </h1>
          <div className="sidebar-actions">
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
            {onCloseMobile && (
              <button
                type="button"
                className="icon-button sidebar-mobile-close"
                onClick={onCloseMobile}
                aria-label={isEn ? 'Close session list' : '收起会话列表'}
                title={isEn ? 'Close session list' : '收起会话列表'}
              >
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
        </div>

        <div className="search-row">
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
          <button
            type="button"
            className={
              'sidebar-filter-btn' +
              (filtersOpen ? ' is-open' : '') +
              (secondaryFilterCount > 0 ? ' has-active' : '')
            }
            data-testid="sidebar-filter-toggle"
            aria-expanded={filtersOpen}
            aria-label={isEn ? 'Filter & group sessions' : '筛选与分组'}
            title={isEn ? 'Filter by runtime, device, or grouping' : '按来源、设备或维度筛选分组'}
            onClick={() => setFiltersOpen((prev) => !prev)}
          >
            <Icon name="filter" size={13} />
            {secondaryFilterCount > 0 && (
              <span className="sidebar-filter-badge" aria-hidden="true">
                {secondaryFilterCount}
              </span>
            )}
          </button>
        </div>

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
        </div>

        {!filtersOpen && secondaryFilterCount > 0 && (
          <div className="active-filter-chips" data-testid="active-filter-chips">
            {activeAgent && (
              <button
                type="button"
                className="active-filter-chip"
                onClick={() => {
                  setAgent('');
                  setShown(100);
                }}
              >
                <span>{sourceNames.get(activeAgent)}</span>
                <Icon name="close" size={10} />
              </button>
            )}
            {activeDevice !== 'all' && activeDeviceLabel && (
              <button
                type="button"
                className="active-filter-chip"
                onClick={() => {
                  setDevice('all');
                  setShown(100);
                }}
              >
                <span>{activeDeviceLabel}</span>
                <Icon name="close" size={10} />
              </button>
            )}
            {groupMode !== 'none' && activeGroupLabel && (
              <button
                type="button"
                className="active-filter-chip"
                onClick={() => setGroupMode('none')}
              >
                <span>{activeGroupLabel}</span>
                <Icon name="close" size={10} />
              </button>
            )}
          </div>
        )}

        {filtersOpen && (
          <div className="side-filter-tray" data-testid="sidebar-filter-tray">
            <div className="side-filter-controls">
              <SelectMenu
                variant="quiet"
                align="start"
                ariaLabel={isEn ? 'Group by' : '分组维度'}
                testId="sidebar-group-select"
                value={groupMode}
                options={groupOptions}
                minMenuWidth={168}
                onChange={(next) => setGroupMode(next as GroupMode)}
              />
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
              {secondaryFilterCount > 0 && (
                <button
                  type="button"
                  className="side-filter-reset"
                  onClick={() => {
                    setAgent('');
                    setDevice('all');
                    setGroupMode('none');
                    setShown(100);
                  }}
                >
                  {isEn ? 'Reset' : '重置'}
                </button>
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
                    {key ? sourceNames.get(key) : isEn ? 'All Sources' : '全部来源'}
                  </button>
                ))}
              </div>
            )}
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
            <span>
              {isEn
                ? `${dismissibleInAttention.length} recent failed`
                : `${dismissibleInAttention.length} 条近期失败记录`}
            </span>
            <button
              type="button"
              className="triage-clear-btn"
              data-testid="attention-clear-all"
              onClick={() => onDismissAttention(dismissibleInAttention)}
            >
              {isEn ? 'Clear all' : '全部清理'}
            </button>
          </div>
        )}

        {!filtered.length && (!partitioned || hasActiveFilter) && (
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

        <PluginSlot
          name="sidebar.top"
          context={{
            sessions: filtered,
            selectedSessionId: selected,
            search,
            triage,
            hasActiveFilter,
            isEn,
            grouped: groupMode !== 'none',
            dismissals,
            dismissible: new Set(
              filtered
                .filter(
                  (s) =>
                    onDismissAttention &&
                    isDismissibleAttention(s) &&
                    !isSessionAttentionDismissed(s, dismissals),
                )
                .map((s) => s.id),
            ),
            dismiss: (s) => onDismissAttention?.([s]),
            mountSessionRow,
          }}
        />
        {pluginRows.map((row) =>
          row.container.isConnected
            ? createPortal(
                renderSessionItemContent(row.options.session, {
                  pills: row.options.pills,
                  subtitle: row.options.subtitle,
                  subtitleTitle: row.options.subtitleTitle,
                  action: row.options.action,
                  quickAction: row.options.quickAction,
                  menuItems: row.options.menuItems,
                }),
                row.container,
                String(row.key),
              )
            : null,
        )}
        {partitioned ? (
          <>
            {!partition.suppressStandalone && standaloneFiltered.length > 0 && (
              <section
                className="standalone-zone"
                aria-label={isEn ? 'Standalone sessions' : '独立会话'}
              >
                <div className="session-section-divider">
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
            <span>
              {isEn
                ? `${dismissedCount} dismissed failed alert${dismissedCount > 1 ? 's' : ''}`
                : `已清理 ${dismissedCount} 条历史失败状态`}
            </span>
            <button
              type="button"
              className="quiet-link-btn"
              data-testid="attention-restore-all"
              onClick={() => onRestoreAttention()}
            >
              {isEn ? 'Restore' : '恢复查看'}
            </button>
          </div>
        )}
      </div>

      {demoControls && <div className="side-footer">{demoControls}</div>}

      {openRowMenu &&
        (() => {
          let activeItems: readonly SidebarSessionMenuItem[] = openRowMenu.items;
          let activeParent: SidebarSessionMenuItem | undefined;
          for (const id of openRowMenu.submenuPath) {
            const found = activeItems.find((item) => item.id === id);
            if (found?.children) {
              activeParent = found;
              activeItems = found.children;
            } else {
              break;
            }
          }
          const q = openRowMenu.filter.trim().toLowerCase();
          const displayedItems = q
            ? activeItems.filter((item) =>
                (item.label + ' ' + (item.description ?? '')).toLowerCase().includes(q),
              )
            : activeItems;
          const showFilter = openRowMenu.submenuPath.length > 0 && activeItems.length > 6;
          return createPortal(
            <div
              ref={rowMenuRef}
              className="session-context-menu"
              role="menu"
              data-testid="session-context-menu"
              style={{ top: openRowMenu.y, left: openRowMenu.x }}
            >
              {activeParent && (
                <div className="session-context-menu-head">
                  <button
                    type="button"
                    className="session-context-menu-back"
                    onClick={() =>
                      setOpenRowMenu((prev) =>
                        prev
                          ? { ...prev, submenuPath: prev.submenuPath.slice(0, -1), filter: '' }
                          : null,
                      )
                    }
                  >
                    <Icon name="chevronLeft" size={12} />
                    <span>{activeParent.label}</span>
                  </button>
                </div>
              )}
              {showFilter && (
                <div className="session-context-menu-search">
                  <input
                    type="search"
                    autoFocus
                    placeholder={isEn ? 'Filter…' : '筛选…'}
                    value={openRowMenu.filter}
                    onChange={(event) => {
                      const next = event.target.value;
                      setOpenRowMenu((prev) => (prev ? { ...prev, filter: next } : null));
                    }}
                  />
                </div>
              )}
              <div className="session-context-menu-list">
                {displayedItems.length > 0 ? (
                  displayedItems.map((item) => (
                    <div key={item.id} className="session-context-menu-entry">
                      {item.dividerBefore && (
                        <div className="session-context-menu-sep" role="separator" />
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        disabled={item.disabled}
                        className={
                          'session-context-menu-item' + (item.tone === 'danger' ? ' is-danger' : '')
                        }
                        style={
                          item.indent
                            ? { paddingLeft: 10 + Math.min(item.indent, 4) * 14 }
                            : undefined
                        }
                        data-testid={`session-menu-item-${item.id}`}
                        onClick={() => {
                          if (item.children?.length) {
                            setOpenRowMenu((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    submenuPath: [...prev.submenuPath, item.id],
                                    filter: '',
                                  }
                                : null,
                            );
                            return;
                          }
                          setOpenRowMenu(null);
                          item.onSelect?.();
                        }}
                      >
                        {item.icon && (
                          <span className="session-context-menu-icon" aria-hidden="true">
                            <Icon name={item.icon} size={13} />
                          </span>
                        )}
                        <span className="session-context-menu-copy">
                          <span className="session-context-menu-label">{item.label}</span>
                          {item.description && (
                            <span className="session-context-menu-desc">{item.description}</span>
                          )}
                        </span>
                        {item.children && item.children.length > 0 && (
                          <span className="session-context-menu-arrow" aria-hidden="true">
                            <Icon name="chevronRight" size={12} />
                          </span>
                        )}
                      </button>
                    </div>
                  ))
                ) : (
                  <p className="session-context-menu-empty">{isEn ? 'No matches' : '无匹配项'}</p>
                )}
              </div>
            </div>,
            document.body,
          );
        })()}
    </aside>
  );
}
