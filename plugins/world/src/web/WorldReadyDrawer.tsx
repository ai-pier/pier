import { useMemo, useState } from 'react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import { formatRelativeTime, type WorldQuickDrawerTab } from '../inspector-helpers.ts';
import { resolveLeadDutyProfile } from '../lead-duty.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';
import { extractLeadEntries } from './WorldLeadDock.tsx';

export type WorldReadyDrawerTab = WorldQuickDrawerTab;

interface ReadySessionRow {
  building: WorldBuilding;
  worker: WorldWorker;
  isUnread: boolean;
}

interface WorldReadyDrawerProps {
  snapshot: WorldSnapshot;
  activeTab: WorldReadyDrawerTab;
  hasLeadRoles: boolean;
  skin: WorldSkin;
  isEn: boolean;
  leadsOnly: boolean;
  onChangeTab(tab: WorldReadyDrawerTab): void;
  onToggleLeadsOnly(): void;
  onSelectSession(building: WorldBuilding, worker: WorldWorker): void;
  onLocateBuilding(building: WorldBuilding): void;
  onMarkAllRead(sessionIds: string[]): void;
  onClose(): void;
}

function collectAllWorkers(snapshot: WorldSnapshot, leadsOnly: boolean): ReadySessionRow[] {
  const rows: ReadySessionRow[] = [];
  const seen = new Set<string>();
  for (const building of snapshot.buildings) {
    for (const worker of building.workers) {
      if (leadsOnly && worker.role !== 'lead') continue;
      if (building.kind === 'overflow' && worker.role !== 'lead') continue;
      if (seen.has(worker.sessionId)) continue;
      seen.add(worker.sessionId);
      rows.push({
        building,
        worker,
        isUnread: Boolean(worker.unread) && worker.state !== 'working',
      });
    }
  }
  return rows;
}

function ReadySessionCard({
  row,
  skin,
  isEn,
  nowMs,
  onSelect,
  onLocate,
}: {
  row: ReadySessionRow;
  skin: WorldSkin;
  isEn: boolean;
  nowMs: number;
  onSelect(): void;
  onLocate(): void;
}) {
  const { building, worker, isUnread } = row;
  const identity = resolveCharacterIdentity({
    agent: worker.agent,
    role: worker.role,
    model: worker.model,
    modelLabel: worker.modelLabel,
    effort: worker.effort,
    skin,
    isEn,
  });
  const duty =
    worker.role === 'lead'
      ? resolveLeadDutyProfile({
          buildingTitle: building.title,
          workerTitle: worker.title,
          isEn,
          topologyAccentColor: worker.topologyAccentColor,
          topologyBadge: worker.topologyBadge,
        })
      : null;
  const statusTone =
    worker.state === 'approval' || worker.hasAttention
      ? 'approval'
      : worker.state === 'working'
        ? 'working'
        : isUnread
          ? 'unread'
          : worker.state;
  const statusText =
    statusTone === 'approval'
      ? isEn
        ? 'Needs You'
        : '待拍板'
      : statusTone === 'working'
        ? (() => {
            const vis = getWorkPhaseVisual(worker.workPhase ?? 'build', skin);
            return isEn ? vis.actionEn : vis.actionZh;
          })()
        : statusTone === 'unread'
          ? isEn
            ? '✓ Ready'
            : '✓ 好了未读'
          : statusTone === 'cooldown'
            ? `${isEn ? 'CD' : '冷却'} ${formatCooldownRemaining(worker.cooldownResetsAt, nowMs)}`
            : isEn
              ? 'Idle'
              : '待命';
  const relTime = formatRelativeTime(worker.lastCompletedAt ?? worker.updatedAt, nowMs, isEn);
  const liveLine =
    worker.attentionSummary?.trim() ||
    worker.goalSummary?.trim() ||
    (worker.state === 'working' ? worker.focusText?.trim() : undefined);
  const subCount = Math.max(0, building.totalSessions - 1);

  return (
    <li className="pw-session-item" data-state={statusTone} data-role={worker.role}>
      <div className="pw-ready-card-row">
        <button
          type="button"
          className="pw-session-card-btn"
          data-testid={`world-ready-item-${worker.sessionId}`}
          data-tone={statusTone}
          onClick={onSelect}
        >
          <div className="pw-session-top">
            <div className="pw-worker-avatar-wrap pw-worker-avatar-compact">
              <WorldCharacterAvatar identity={identity} role={worker.role} skin={skin} size={24} />
            </div>
            <div className="pw-session-head-main">
              <div className="pw-session-title-row">
                <span className="pw-session-title">{worker.title}</span>
              </div>
              <div className="pw-session-meta">
                {duty ? (
                  <span
                    className="pw-session-lead-tag"
                    style={{ borderColor: duty.accentColor, color: duty.accentColor }}
                  >
                    {duty.icon} {isEn ? duty.labelEn : duty.labelZh}
                  </span>
                ) : null}
                <span className="pw-session-rt">{building.title}</span>
                {worker.role === 'lead' && subCount > 0 ? (
                  <span className="pw-session-subcount">
                    {isEn ? `+${subCount} sub` : `+${subCount} 子`}
                  </span>
                ) : null}
                <span>{worker.agentLabel}</span>
              </div>
            </div>
            <div className="pw-session-right">
              <span className="pw-state-chip" data-state={statusTone}>
                {statusText}
              </span>
              {relTime ? <span className="pw-session-time">{relTime}</span> : null}
            </div>
          </div>
          {liveLine ? (
            <div className={worker.attentionSummary ? 'pw-worker-alert' : 'pw-session-live-line'}>
              {liveLine}
            </div>
          ) : null}
        </button>
        {building.kind !== 'overflow' ? (
          <button
            type="button"
            className="pw-lead-locate-btn"
            data-testid={`world-locate-building-${building.id}`}
            onClick={onLocate}
            title={isEn ? 'Locate on map' : '在地图上定位该建筑'}
            aria-label={isEn ? `Locate ${building.title}` : `定位 ${building.title}`}
          >
            ◎
          </button>
        ) : null}
      </div>
    </li>
  );
}

export function WorldReadyDrawer({
  snapshot,
  activeTab,
  hasLeadRoles,
  skin,
  isEn,
  leadsOnly,
  onChangeTab,
  onToggleLeadsOnly,
  onSelectSession,
  onLocateBuilding,
  onMarkAllRead,
  onClose,
}: WorldReadyDrawerProps) {
  const [query, setQuery] = useState('');
  const nowMs = Date.now();
  const allRows = useMemo(() => collectAllWorkers(snapshot, leadsOnly), [snapshot, leadsOnly]);
  const allUnfilteredRows = useMemo(() => collectAllWorkers(snapshot, false), [snapshot]);

  const readyRows = useMemo(() => {
    const finished = allRows.filter(
      (r) =>
        r.isUnread ||
        (r.worker.state === 'idle' &&
          Boolean(r.worker.lastCompletedAt || r.worker.role === 'lead')),
    );
    finished.sort((a, b) => {
      if (a.isUnread !== b.isUnread) return a.isUnread ? -1 : 1;
      if ((a.worker.role === 'lead') !== (b.worker.role === 'lead')) {
        return a.worker.role === 'lead' ? -1 : 1;
      }
      return Date.parse(b.worker.updatedAt) - Date.parse(a.worker.updatedAt);
    });
    return finished;
  }, [allRows]);

  // Pending approvals are always surfaced across leads + sub-workers so blocked child tasks are never missed.
  const attentionRows = useMemo(() => {
    const items = allUnfilteredRows.filter(
      (r) => r.worker.state === 'approval' || r.worker.hasAttention,
    );
    items.sort((a, b) => Date.parse(b.worker.updatedAt) - Date.parse(a.worker.updatedAt));
    return items;
  }, [allUnfilteredRows]);

  const leadRows = useMemo(
    () =>
      hasLeadRoles
        ? extractLeadEntries(snapshot, isEn).map((e) => ({
            building: e.building,
            worker: e.worker,
            isUnread: Boolean(e.worker.unread) && e.worker.state !== 'working',
          }))
        : [],
    [hasLeadRoles, snapshot, isEn],
  );

  const activeRows = useMemo(() => {
    const items = allRows.filter(
      (r) =>
        r.worker.state === 'working' ||
        r.worker.state === 'approval' ||
        r.worker.state === 'cooldown' ||
        r.worker.queuedCount > 0 ||
        r.isUnread,
    );
    items.sort((a, b) => Date.parse(b.worker.updatedAt) - Date.parse(a.worker.updatedAt));
    return items.length > 0 ? items : allRows.slice(0, 12);
  }, [allRows]);

  const unreadIds = useMemo(
    () => allRows.filter((r) => r.isUnread).map((r) => r.worker.sessionId),
    [allRows],
  );

  const rawRows =
    activeTab === 'attention'
      ? attentionRows
      : activeTab === 'leads'
        ? leadRows
        : activeTab === 'active'
          ? activeRows
          : readyRows;

  const normalizedQuery = query.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    if (!normalizedQuery) return rawRows;
    return rawRows.filter(({ building, worker }) => {
      const hay =
        `${building.title} ${worker.title} ${worker.agentLabel} ${worker.model ?? ''} ${worker.focusText ?? ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [rawRows, normalizedQuery]);

  // Group Lead tab clearly by real status so user sees who needs input, who finished, who is working, and who is idle!
  const groupedLeads = useMemo(() => {
    if (activeTab !== 'leads' || normalizedQuery) return null;
    const attention: ReadySessionRow[] = [];
    const unread: ReadySessionRow[] = [];
    const working: ReadySessionRow[] = [];
    const idle: ReadySessionRow[] = [];
    for (const row of visibleRows) {
      if (row.worker.state === 'approval' || row.worker.hasAttention) attention.push(row);
      else if (row.isUnread) unread.push(row);
      else if (row.worker.state === 'working' || row.worker.state === 'cooldown') working.push(row);
      else idle.push(row);
    }
    return { attention, unread, working, idle };
  }, [activeTab, normalizedQuery, visibleRows]);

  const drawerTitle =
    activeTab === 'attention'
      ? isEn
        ? 'Needs Your Decision'
        : '待拍板 / 需介入'
      : activeTab === 'leads'
        ? isEn
          ? 'Lead Coordinators'
          : '主控指挥台'
        : activeTab === 'active'
          ? isEn
            ? 'Active Workspace Sessions'
            : '活跃工作区会话'
          : isEn
            ? 'Ready & Finished Sessions'
            : '已完工 / 好了的会话';

  const renderRows = (rows: readonly ReadySessionRow[]) => (
    <ul className="pw-worker-list">
      {rows.map((row) => (
        <ReadySessionCard
          key={row.worker.sessionId}
          row={row}
          skin={skin}
          isEn={isEn}
          nowMs={nowMs}
          onSelect={() => onSelectSession(row.building, row.worker)}
          onLocate={() => onLocateBuilding(row.building)}
        />
      ))}
    </ul>
  );

  return (
    <aside
      className="pw-drawer pw-inspector-drawer"
      data-testid="world-ready-drawer"
      aria-label={drawerTitle}
    >
      <div className="pw-drawer-head">
        <div className="pw-drawer-title-group">
          <span className="pw-level-chip">
            {activeTab === 'attention'
              ? '!'
              : activeTab === 'leads'
                ? '★'
                : activeTab === 'active'
                  ? '●'
                  : '✓'}
          </span>
          <h3 className="pw-drawer-title">{drawerTitle}</h3>
        </div>
        <div className="pw-sp-actions">
          {unreadIds.length > 0 ? (
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-ready-mark-all-read"
              onClick={() => onMarkAllRead(unreadIds)}
            >
              {isEn ? 'Read all' : '全已读'}
            </button>
          ) : null}
          <button
            type="button"
            className="pw-icon-btn"
            onClick={onClose}
            aria-label={isEn ? 'Close drawer' : '关闭面板'}
          >
            ×
          </button>
        </div>
      </div>

      <div className="pw-inspector-controls">
        <div
          className="pw-inspector-tabs"
          role="tablist"
          aria-label={isEn ? 'Session triage tabs' : '快速查看分类'}
        >
          {hasLeadRoles ? (
            <button
              type="button"
              role="tab"
              className="pw-inspector-tab"
              data-testid="world-ready-tab-leads"
              aria-selected={activeTab === 'leads'}
              data-active={activeTab === 'leads' ? 'true' : undefined}
              onClick={() => onChangeTab('leads')}
            >
              ★ {isEn ? `Leads ${leadRows.length}` : `主控 ${leadRows.length}`}
            </button>
          ) : (
            <button
              type="button"
              role="tab"
              className="pw-inspector-tab"
              data-testid="world-ready-tab-active"
              aria-selected={activeTab === 'active'}
              data-active={activeTab === 'active' ? 'true' : undefined}
              onClick={() => onChangeTab('active')}
            >
              ● {isEn ? `Active ${activeRows.length}` : `活跃 ${activeRows.length}`}
            </button>
          )}
          <button
            type="button"
            role="tab"
            className="pw-inspector-tab"
            data-testid="world-ready-tab-ready"
            data-tone={unreadIds.length > 0 ? 'unread' : undefined}
            aria-selected={activeTab === 'ready'}
            data-active={activeTab === 'ready' ? 'true' : undefined}
            onClick={() => onChangeTab('ready')}
          >
            ✓ {isEn ? 'Ready' : '好了'} {unreadIds.length > 0 ? unreadIds.length : readyRows.length}
          </button>
          <button
            type="button"
            role="tab"
            className="pw-inspector-tab"
            data-testid="world-ready-tab-attention"
            data-tone={attentionRows.length > 0 ? 'attention' : undefined}
            aria-selected={activeTab === 'attention'}
            data-active={activeTab === 'attention' ? 'true' : undefined}
            onClick={() => onChangeTab('attention')}
          >
            ! {isEn ? 'Needs You' : '待拍板'} {attentionRows.length}
          </button>
          {hasLeadRoles && leadRows.length > 0 ? (
            <button
              type="button"
              className="pw-inspector-tab"
              data-testid="world-leads-only-toggle"
              aria-pressed={leadsOnly}
              data-active={leadsOnly ? 'true' : undefined}
              onClick={onToggleLeadsOnly}
            >
              {leadsOnly
                ? isEn
                  ? '✓ Leads only'
                  : '✓ 仅看主控'
                : isEn
                  ? 'All sessions'
                  : '全部会话'}
            </button>
          ) : null}
        </div>

        {rawRows.length > 4 ? (
          <input
            type="search"
            className="pw-inspector-search"
            data-testid="world-ready-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? 'Search Lead, matter, or model...' : '搜主控、事项名或模型…'}
            aria-label={isEn ? 'Search coordinators and sessions' : '搜索主控与会话'}
          />
        ) : null}
      </div>

      <div className="pw-drawer-body">
        {visibleRows.length === 0 ? (
          <div className="pw-empty-note">
            {normalizedQuery
              ? isEn
                ? 'No matching sessions.'
                : '没有匹配的主控或会话。'
              : activeTab === 'attention'
                ? isEn
                  ? 'No sessions waiting for approval right now.'
                  : '当前没有待拍板的会话。'
                : activeTab === 'leads'
                  ? isEn
                    ? 'No Lead coordinators detected in active view.'
                    : '当前暂无展示中的主控会话。'
                  : isEn
                    ? 'No finished or ready sessions yet.'
                    : '暂无已完工待查看的会话。'}
          </div>
        ) : groupedLeads ? (
          <div className="pw-inspector-sections">
            {groupedLeads.attention.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head" data-tone="attention">
                  {isEn
                    ? `Needs Your Decision (${groupedLeads.attention.length})`
                    : `待拍板 (${groupedLeads.attention.length})`}
                </h4>
                {renderRows(groupedLeads.attention)}
              </section>
            ) : null}
            {groupedLeads.unread.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head" data-tone="unread">
                  {isEn
                    ? `Finished · Unread (${groupedLeads.unread.length})`
                    : `好了未读 (${groupedLeads.unread.length})`}
                </h4>
                {renderRows(groupedLeads.unread)}
              </section>
            ) : null}
            {groupedLeads.working.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head">
                  {isEn
                    ? `Working Now (${groupedLeads.working.length})`
                    : `干活中 (${groupedLeads.working.length})`}
                </h4>
                {renderRows(groupedLeads.working)}
              </section>
            ) : null}
            {groupedLeads.idle.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head">
                  {isEn
                    ? `Standing By (${groupedLeads.idle.length})`
                    : `待命 (${groupedLeads.idle.length})`}
                </h4>
                {renderRows(groupedLeads.idle)}
              </section>
            ) : null}
          </div>
        ) : (
          renderRows(visibleRows)
        )}
      </div>
    </aside>
  );
}
