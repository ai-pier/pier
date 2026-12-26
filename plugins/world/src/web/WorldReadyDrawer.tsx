import { useMemo } from 'react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import { formatRelativeTime } from '../inspector-helpers.ts';
import { resolveLeadDutyProfile } from '../lead-duty.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';
import { extractLeadEntries } from './WorldLeadDock.tsx';

export type WorldReadyDrawerTab = 'ready' | 'attention' | 'leads';

interface ReadySessionRow {
  building: WorldBuilding;
  worker: WorldWorker;
  isUnread: boolean;
}

interface WorldReadyDrawerProps {
  snapshot: WorldSnapshot;
  activeTab: WorldReadyDrawerTab;
  skin: WorldSkin;
  isEn: boolean;
  leadsOnly: boolean;
  onChangeTab(tab: WorldReadyDrawerTab): void;
  onToggleLeadsOnly(): void;
  onSelectSession(building: WorldBuilding, worker: WorldWorker): void;
  onMarkAllRead(sessionIds: string[]): void;
  onClose(): void;
}

function collectAllWorkers(snapshot: WorldSnapshot): ReadySessionRow[] {
  const rows: ReadySessionRow[] = [];
  const seen = new Set<string>();
  for (const building of snapshot.buildings) {
    if (building.kind === 'overflow') continue;
    for (const worker of building.workers) {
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

export function WorldReadyDrawer({
  snapshot,
  activeTab,
  skin,
  isEn,
  leadsOnly,
  onChangeTab,
  onToggleLeadsOnly,
  onSelectSession,
  onMarkAllRead,
  onClose,
}: WorldReadyDrawerProps) {
  const nowMs = Date.now();
  const allRows = useMemo(() => collectAllWorkers(snapshot), [snapshot]);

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

  const attentionRows = useMemo(() => {
    const items = allRows.filter((r) => r.worker.state === 'approval' || r.worker.hasAttention);
    items.sort((a, b) => Date.parse(b.worker.updatedAt) - Date.parse(a.worker.updatedAt));
    return items;
  }, [allRows]);

  const leadRows = useMemo(
    () =>
      extractLeadEntries(snapshot, isEn).map((e) => ({
        building: e.building,
        worker: e.worker,
        isUnread: Boolean(e.worker.unread) && e.worker.state !== 'working',
      })),
    [snapshot, isEn],
  );

  const unreadIds = useMemo(
    () => allRows.filter((r) => r.isUnread).map((r) => r.worker.sessionId),
    [allRows],
  );

  const visibleRows =
    activeTab === 'attention' ? attentionRows : activeTab === 'leads' ? leadRows : readyRows;

  const drawerTitle =
    activeTab === 'attention'
      ? isEn
        ? 'Needs Your Decision'
        : '待拍板 / 需介入'
      : activeTab === 'leads'
        ? isEn
          ? 'Lead Coordinators'
          : '全部主控会话'
        : isEn
          ? 'Ready & Finished Sessions'
          : '已完工 / 好了的会话';

  return (
    <aside
      className="pw-drawer pw-inspector-drawer"
      data-testid="world-ready-drawer"
      aria-label={drawerTitle}
    >
      <div className="pw-drawer-head">
        <div className="pw-drawer-title-group">
          <span className="pw-level-chip">
            {activeTab === 'attention' ? '!' : activeTab === 'leads' ? '👑' : '✓'}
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
          <button
            type="button"
            role="tab"
            className="pw-inspector-tab"
            data-testid="world-ready-tab-leads"
            aria-selected={activeTab === 'leads'}
            data-active={activeTab === 'leads' ? 'true' : undefined}
            onClick={() => onChangeTab('leads')}
          >
            {isEn ? `Leads ${leadRows.length}` : `主控 ${leadRows.length}`}
          </button>
          {leadRows.length > 0 ? (
            <button
              type="button"
              className="pw-inspector-tab"
              data-testid="world-leads-only-toggle"
              aria-pressed={leadsOnly}
              data-active={leadsOnly ? 'true' : undefined}
              onClick={onToggleLeadsOnly}
            >
              {isEn ? 'Map: Leads only' : '地图仅看主控'}
            </button>
          ) : null}
        </div>
      </div>

      <div className="pw-drawer-body">
        {visibleRows.length === 0 ? (
          <div className="pw-empty-note">
            {activeTab === 'attention'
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
        ) : (
          <ul className="pw-worker-list">
            {visibleRows.map(({ building, worker, isUnread }) => {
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
                          ? 'Done'
                          : '已完工';
              const relTime = formatRelativeTime(
                worker.lastCompletedAt ?? worker.updatedAt,
                nowMs,
                isEn,
              );
              const liveLine =
                worker.attentionSummary?.trim() ||
                (worker.state === 'working' ? worker.focusText?.trim() : undefined);

              return (
                <li
                  key={worker.sessionId}
                  className="pw-session-item"
                  data-state={statusTone}
                  data-role={worker.role}
                >
                  <button
                    type="button"
                    className="pw-session-card-btn"
                    data-testid={`world-ready-item-${worker.sessionId}`}
                    data-tone={statusTone}
                    onClick={() => onSelectSession(building, worker)}
                  >
                    <div className="pw-session-top">
                      <div className="pw-worker-avatar-wrap">
                        <WorldCharacterAvatar
                          identity={identity}
                          role={worker.role}
                          skin={skin}
                          size={28}
                        />
                      </div>
                      <div className="pw-session-head-main">
                        <div className="pw-session-title-row">
                          {duty ? (
                            <span
                              className="pw-session-lead-tag"
                              style={{ borderColor: duty.accentColor, color: duty.accentColor }}
                            >
                              {duty.icon} {isEn ? 'Lead' : '主控'}
                            </span>
                          ) : null}
                          <span className="pw-session-title">{worker.title}</span>
                        </div>
                        <div className="pw-session-meta">
                          <span className="pw-session-rt">
                            <span
                              className="pw-quota-rt-dot"
                              style={{ background: identity.runtimeColor }}
                            />
                            {building.title}
                          </span>
                          <span>· {worker.agentLabel}</span>
                          {identity.model.shortLabel ? (
                            <span className="pw-session-model">{identity.model.shortLabel}</span>
                          ) : null}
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
                      <div
                        className={
                          worker.attentionSummary ? 'pw-worker-alert' : 'pw-session-live-line'
                        }
                      >
                        {liveLine}
                      </div>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
