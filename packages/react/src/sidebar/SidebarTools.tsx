import { maintenanceLabel } from '@ai-pier/core';
import { useMemo, useRef, useState, useEffect } from 'react';
import { Icon } from './Icon.tsx';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx';
import type { PierSessionSidebarProps, GroupMode } from './types.ts';
import type { useSidebarData } from './useSidebarData.ts';
import type { useSidebarModel } from './useSidebarModel.ts';

export function SidebarTools({
  props,
  model,
  data,
}: {
  props: PierSessionSidebarProps;
  model: ReturnType<typeof useSidebarModel>;
  data: ReturnType<typeof useSidebarData>;
}) {
  const {
    locale,
    selectedSessionId: selected,
    heading,
    onNewSession,
    searchCommands,
    onOpenCommandBar,
    handleSearchShortcut = true,
    onCloseMobile,
    headerExtra,
    showShortcut = true,
    theme,
  } = props;
  const { sessions, refresh, refreshing } = data;
  const isEn = locale === 'en';
  const {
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
    setSearch,
    setShown,
    sourceNames,
    attentionCount,
    runningCount,
  } = model;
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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!handleSearchShortcut) return;
    function key(event: KeyboardEvent) {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k' &&
        searchRef.current?.offsetParent
      ) {
        event.preventDefault();
        if (onOpenCommandBar) return onOpenCommandBar();
        searchRef.current.focus();
        searchRef.current.select();
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [handleSearchShortcut, onOpenCommandBar]);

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
        badge:
          maintenanceLabel(info.maintenance, isEn) ||
          (info.online ? undefined : isEn ? 'Offline' : '离线'),
      });
    }
    return opts;
  }, [deviceEntries, isEn, centerLabel]);

  const secondaryFilterCount =
    (activeAgent ? 1 : 0) + (activeDevice !== 'all' ? 1 : 0) + (groupMode !== 'none' ? 1 : 0);
  const activeDeviceLabel =
    activeDevice === 'center' ? centerLabel : deviceEntries.get(activeDevice)?.name;
  const activeGroupLabel = groupOptions.find((opt) => opt.value === groupMode)?.label;
  const hasUnifiedSearch = searchCommands !== undefined || Boolean(onOpenCommandBar);
  const searchPlaceholder = hasUnifiedSearch
    ? isEn
      ? 'Search sessions, views, or commands'
      : '搜索会话、视图或命令'
    : isEn
      ? 'Search sessions, projects, or ID'
      : '搜索会话、项目或 ID';
  const searchAriaLabel = hasUnifiedSearch
    ? isEn
      ? 'Search sessions, views, or commands'
      : '搜索会话、视图或命令'
    : isEn
      ? 'Search sessions'
      : '搜索会话';

  return (
    <div className="side-tools">
      {headerExtra}
      {onNewSession && (
        <button
          type="button"
          className={'sidebar-new-chat-btn' + (!selected ? ' is-home' : '')}
          data-testid="sidebar-new-chat"
          aria-current={!selected ? 'page' : undefined}
          onClick={() => onNewSession()}
        >
          <span className="sidebar-new-chat-copy">
            <Icon name="plus" size={14} />
            <span>{isEn ? 'New chat' : '新对话'}</span>
          </span>
        </button>
      )}

      <div className="section-row">
        <h1>
          <span>{heading || (isEn ? 'Sessions' : '会话')}</span>
        </h1>
        <div className="sidebar-actions">
          {refresh && (
            <button
              type="button"
              className="pier-icon-btn"
              disabled={refreshing}
              onClick={refresh}
              aria-label={
                refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'
              }
              title={refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'}
            >
              <Icon name="refresh" size={14} />
            </button>
          )}
          {onCloseMobile && (
            <button
              type="button"
              className="pier-icon-btn sidebar-mobile-close"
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
        <div className={'search' + (onOpenCommandBar ? ' has-command-trigger' : '')}>
          <span className="search-icon" aria-hidden="true">
            <Icon name="search" size={13} />
          </span>
          <input
            ref={searchRef}
            type="search"
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setShown(100);
            }}
          />
          {onOpenCommandBar ? (
            <button
              type="button"
              className="search-command-trigger"
              data-testid="command-palette-trigger"
              aria-label={isEn ? 'Open command palette' : '打开命令面板'}
              aria-haspopup="dialog"
              title={isEn ? 'Search & commands (⌘K)' : '搜索与命令（⌘K）'}
              onClick={onOpenCommandBar}
            >
              <span className="search-command-kbd" aria-hidden="true">
                ⌘K
              </span>
              <span className="search-command-icon" aria-hidden="true">
                <Icon name="command" size={15} />
              </span>
            </button>
          ) : (
            showShortcut && (
              <span className="search-kbd" aria-hidden="true">
                ⌘K
              </span>
            )
          )}
        </div>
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
        <div className="triage-tabs" role="group" aria-label={isEn ? 'Status filter' : '状态分流'}>
          <button
            type="button"
            className="triage-tab"
            aria-pressed={triage === 'all'}
            onClick={() => setTriage('all')}
          >
            <span>{isEn ? 'All' : '全部'}</span>
            <span>{sessions.length}</span>
          </button>
          {(attentionCount > 0 || triage === 'attention') && (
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
          )}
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
              sidebar
              theme={theme}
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
                sidebar
                theme={theme}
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
  );
}
