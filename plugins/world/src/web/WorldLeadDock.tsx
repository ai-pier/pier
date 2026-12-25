import { useMemo, useState } from 'react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import { resolveLeadDutyProfile, type LeadDutyProfile } from '../lead-duty.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

export interface LeadEntry {
  building: WorldBuilding;
  worker: WorldWorker;
  duty: LeadDutyProfile;
  priority: number;
}

interface WorldLeadDockProps {
  snapshot: WorldSnapshot;
  skin: WorldSkin;
  isEn: boolean;
  leadsOnly: boolean;
  activeSessionId: string | null;
  onToggleLeadsOnly(): void;
  onSelectLead(building: WorldBuilding, worker: WorldWorker): void;
  onMarkAllRead(sessionIds: string[]): void;
}

function leadPriority(worker: WorldWorker): number {
  if (worker.state === 'approval') return 0;
  if (worker.unread && worker.state !== 'working') return 1;
  if (worker.state === 'working') return 2;
  if (worker.state === 'cooldown') return 3;
  if (worker.state === 'failed') return 4;
  return 5;
}

export function extractLeadEntries(snapshot: WorldSnapshot, isEn: boolean): LeadEntry[] {
  const entries: LeadEntry[] = [];
  const seen = new Set<string>();
  for (const building of snapshot.buildings) {
    if (building.kind === 'overflow') continue;
    for (const worker of building.workers) {
      if (worker.role !== 'lead' || seen.has(worker.sessionId)) continue;
      seen.add(worker.sessionId);
      entries.push({
        building,
        worker,
        duty: resolveLeadDutyProfile({
          buildingTitle: building.title,
          workerTitle: worker.title,
          isEn,
        }),
        priority: leadPriority(worker),
      });
    }
  }
  entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return Date.parse(b.worker.updatedAt) - Date.parse(a.worker.updatedAt);
  });
  return entries;
}

export function applyOptimisticMarkRead(
  prev: WorldSnapshot | null,
  sessionIds: readonly string[],
): WorldSnapshot | null {
  if (!prev || sessionIds.length === 0) return prev;
  const idSet = new Set(sessionIds);
  let clearedLeads = 0;
  const buildings = prev.buildings.map((b) => ({
    ...b,
    leadWorker:
      b.leadWorker && idSet.has(b.leadWorker.sessionId)
        ? { ...b.leadWorker, unread: false }
        : b.leadWorker,
    workers: b.workers.map((w) => {
      if (idSet.has(w.sessionId) && w.unread) {
        if (w.role === 'lead') clearedLeads += 1;
        return { ...w, unread: false };
      }
      return w;
    }),
  }));
  return {
    ...prev,
    buildings,
    totals: {
      ...prev.totals,
      unreadLeads: Math.max(0, prev.totals.unreadLeads - clearedLeads),
    },
  };
}

export function WorldLeadDock({
  snapshot,
  skin,
  isEn,
  leadsOnly,
  activeSessionId,
  onToggleLeadsOnly,
  onSelectLead,
  onMarkAllRead,
}: WorldLeadDockProps) {
  const [collapsed, setCollapsed] = useState(false);

  const leads = useMemo(() => extractLeadEntries(snapshot, isEn), [snapshot, isEn]);
  if (leads.length === 0) return null;

  const workingCount = leads.filter((l) => l.worker.state === 'working').length;
  const unreadLeads = leads.filter((l) => Boolean(l.worker.unread) && l.worker.state !== 'working');
  const attentionCount = leads.filter((l) => l.worker.state === 'approval').length;

  return (
    <section
      className="pw-lead-dock"
      data-testid="world-lead-dock"
      data-collapsed={collapsed ? 'true' : undefined}
      aria-label={isEn ? 'Lead Commanders Quick-Dock' : '主控指挥席'}
    >
      <div className="pw-lead-dock-bar">
        <button
          type="button"
          className="pw-lead-dock-summary"
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <span className="pw-lead-crown">★</span>
          <strong>{isEn ? `Leads (${leads.length})` : `主控 (${leads.length})`}</strong>
          {workingCount > 0 ? (
            <span className="pw-ld-pill" data-tone="working">
              ⚡ {workingCount} {isEn ? 'busy' : '干活'}
            </span>
          ) : null}
          {unreadLeads.length > 0 ? (
            <span className="pw-ld-pill" data-tone="unread">
              ✓ {unreadLeads.length} {isEn ? 'ready' : '好了未读'}
            </span>
          ) : null}
          {attentionCount > 0 ? (
            <span className="pw-ld-pill" data-tone="attention">
              ! {attentionCount}
            </span>
          ) : null}
          <span className="pw-ld-chevron">{collapsed ? '▴' : '▾'}</span>
        </button>

        <div className="pw-lead-dock-actions">
          {unreadLeads.length > 0 ? (
            <button
              type="button"
              className="pw-ld-action-btn"
              data-testid="world-leads-mark-read"
              onClick={() => onMarkAllRead(unreadLeads.map((l) => l.worker.sessionId))}
            >
              {isEn ? 'Mark read' : '全部已读'}
            </button>
          ) : null}
          <button
            type="button"
            className="pw-ld-action-btn"
            data-testid="world-leads-only-toggle"
            data-active={leadsOnly ? 'true' : undefined}
            onClick={onToggleLeadsOnly}
            title={
              isEn
                ? 'Hide sub-workers on map and highlight Lead Commanders only'
                : '地图仅突出显示各位主控（隐藏普通子会话小人）'
            }
          >
            {leadsOnly ? (isEn ? '✓ Leads Only' : '✓ 仅看主控') : isEn ? 'Leads Only' : '仅看主控'}
          </button>
        </div>
      </div>

      {!collapsed ? (
        <div className="pw-lead-strip" role="list">
          {leads.map((entry) => {
            const { building, worker, duty } = entry;
            const identity = resolveCharacterIdentity({
              agent: worker.agent,
              role: worker.role,
              model: worker.model,
              modelLabel: worker.modelLabel,
              effort: worker.effort,
              skin,
              isEn,
            });
            const isUnread = Boolean(worker.unread) && worker.state !== 'working';
            const statusTone =
              worker.state === 'approval'
                ? 'attention'
                : isUnread
                  ? 'unread'
                  : worker.state === 'working'
                    ? 'working'
                    : worker.state === 'cooldown'
                      ? 'cooldown'
                      : 'idle';
            const workVis =
              worker.state === 'working'
                ? getWorkPhaseVisual(worker.workPhase ?? 'build', skin)
                : null;
            const statusText =
              statusTone === 'attention'
                ? isEn
                  ? '! Act'
                  : '! 拍板'
                : statusTone === 'unread'
                  ? isEn
                    ? '✓ Ready'
                    : '✓ 好了未读'
                  : statusTone === 'working' && workVis
                    ? isEn
                      ? `⚡ ${workVis.shortTagEn}`
                      : `⚡ ${workVis.shortTagZh}`
                    : statusTone === 'cooldown'
                      ? 'CD'
                      : isEn
                        ? 'Idle'
                        : '待命';
            const dutyLabel = isEn ? duty.labelEn : duty.labelZh;
            const subHint =
              worker.state === 'working' && worker.focusText
                ? worker.focusText
                : isUnread
                  ? isEn
                    ? `${dutyLabel} · Reply ready`
                    : `${dutyLabel} · 已完工待看`
                  : `${dutyLabel} · ${identity.model.shortLabel || worker.agentLabel}`;

            return (
              <button
                key={worker.sessionId}
                type="button"
                role="listitem"
                className="pw-lead-chip"
                data-testid={`world-lead-chip-${worker.sessionId}`}
                data-tone={statusTone}
                data-selected={activeSessionId === worker.sessionId ? 'true' : undefined}
                style={{ borderLeftColor: duty.accentColor }}
                onClick={() => onSelectLead(building, worker)}
              >
                <div className="pw-lead-avatar">
                  <WorldCharacterAvatar
                    identity={identity}
                    role={worker.role}
                    skin={skin}
                    size={28}
                  />
                </div>
                <div className="pw-lead-meta">
                  <div className="pw-lead-row1">
                    <span className="pw-lead-duty-icon" style={{ color: duty.accentColor }}>
                      {duty.icon}
                    </span>
                    <strong className="pw-lead-name">{duty.shortName}</strong>
                    <span className="pw-lead-status" data-tone={statusTone}>
                      {statusText}
                    </span>
                  </div>
                  <div className="pw-lead-sub">{subHint}</div>
                </div>
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
