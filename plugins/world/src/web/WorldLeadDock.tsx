import { useMemo, useState } from 'react';
import type { Agent, Session } from '@ai-pier/core';
import { PierLeadQuickDock } from '@ai-pier/react';
import type { HudSessionEntry, HudSessionStatus } from '@ai-pier/sdk';
import { describeTopologyFallbackNotice } from '../capabilities.ts';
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
  theme: 'light' | 'dark';
  isEn: boolean;
  leadsOnly: boolean;
  activeSessionId: string | null;
  onToggleLeadsOnly(): void;
  onSelectLead(building: WorldBuilding, worker: WorldWorker): void;
  onMarkAllRead(sessionIds: string[]): void;
  onOpenCapabilities?: () => void;
}

function leadPriority(worker: WorldWorker): number {
  if (worker.state === 'approval') return 0;
  if (worker.unread && worker.state !== 'working') return 1;
  if (worker.state === 'working') return 2;
  if (worker.state === 'cooldown') return 3;
  if (worker.state === 'failed') return 4;
  return 5;
}

function toHudStatus(worker: WorldWorker): HudSessionStatus {
  if (worker.state === 'approval') return 'waiting';
  if (worker.state === 'working') return 'working';
  if (worker.unread) return 'unread';
  if (worker.state === 'cooldown') return 'cooldown';
  return 'idle';
}

function toHudSessionEntry(entry: LeadEntry): HudSessionEntry {
  const { worker } = entry;
  const status = toHudStatus(worker);
  const activityState: Session['activity']['state'] =
    worker.state === 'approval'
      ? 'waiting-approval'
      : worker.state === 'working'
        ? 'running'
        : worker.state === 'failed' || worker.state === 'cooldown'
          ? 'failed'
          : 'idle';
  const session: Session = {
    id: worker.sessionId,
    nativeId: worker.sessionId,
    agent: worker.agent as Agent,
    agentLabel: worker.agentLabel,
    title: worker.title,
    cwd: entry.building.title,
    updatedAt: worker.updatedAt,
    ...(worker.model && { model: worker.model }),
    ...(worker.effort && { effort: worker.effort }),
    ...(worker.provider && { provider: worker.provider }),
    ...(worker.lastCompletedAt && { lastCompletedAt: worker.lastCompletedAt }),
    activity: {
      state: activityState,
      ...(worker.queuedCount > 0 && { queuedCount: worker.queuedCount }),
    },
  };
  return {
    id: worker.sessionId,
    session,
    status,
    unread: Boolean(worker.unread) && worker.state !== 'working',
    ...(worker.cooldownResetsAt && {
      cooldown: { source: 'failure', until: worker.cooldownResetsAt },
    }),
  };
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
          topologyAccentColor: worker.topologyAccentColor,
          topologyBadge: worker.topologyBadge,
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

export function extractFallbackDockEntries(snapshot: WorldSnapshot, isEn: boolean): LeadEntry[] {
  const entries: LeadEntry[] = [];
  const seen = new Set<string>();
  for (const building of snapshot.buildings) {
    if (building.kind === 'overflow') continue;
    for (const worker of building.workers) {
      if (seen.has(worker.sessionId)) continue;
      seen.add(worker.sessionId);
      entries.push({
        building,
        worker,
        duty: resolveLeadDutyProfile({
          buildingTitle: building.title,
          workerTitle: worker.title,
          isEn,
          topologyAccentColor: worker.topologyAccentColor,
          topologyBadge: worker.topologyBadge,
        }),
        priority: leadPriority(worker),
      });
    }
  }
  entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return Date.parse(b.worker.updatedAt) - Date.parse(a.worker.updatedAt);
  });
  return entries.slice(0, 12);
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
  theme,
  isEn,
  leadsOnly,
  activeSessionId,
  onToggleLeadsOnly,
  onSelectLead,
  onMarkAllRead,
  onOpenCapabilities,
}: WorldLeadDockProps) {
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const leads = useMemo(() => extractLeadEntries(snapshot, isEn), [snapshot, isEn]);
  const isFallbackMode = leads.length === 0;
  const dockEntries = useMemo(
    () => (isFallbackMode ? extractFallbackDockEntries(snapshot, isEn) : leads),
    [isFallbackMode, leads, snapshot, isEn],
  );
  const leadById = useMemo(
    () => new Map(dockEntries.map((l) => [l.worker.sessionId, l])),
    [dockEntries],
  );
  const hudEntries = useMemo(() => dockEntries.map(toHudSessionEntry), [dockEntries]);
  const leadIds = useMemo(() => dockEntries.map((l) => l.worker.sessionId), [dockEntries]);
  const topologyNotice = isFallbackMode
    ? describeTopologyFallbackNotice(snapshot.capabilities, isEn)
    : null;

  if (dockEntries.length === 0) return null;

  return (
    <div
      className={isFallbackMode ? 'pw-lead-dock-host pw-lead-dock-fallback' : 'pw-lead-dock-host'}
      data-testid="world-lead-dock"
      data-mode={isFallbackMode ? 'workspace-fallback' : 'leads'}
    >
      {topologyNotice && !noticeDismissed ? (
        <div className="pw-cap-banner" data-testid="world-topology-notice" role="status">
          <span className="pw-cap-banner-text">{topologyNotice}</span>
          {onOpenCapabilities ? (
            <button type="button" className="pw-cap-link-btn" onClick={onOpenCapabilities}>
              {isEn ? 'Details' : '查看能力'}
            </button>
          ) : null}
          <button
            type="button"
            className="pw-cap-close-btn"
            aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
            onClick={() => setNoticeDismissed(true)}
          >
            ×
          </button>
        </div>
      ) : null}
      <PierLeadQuickDock
        entries={hudEntries}
        leadIds={isFallbackMode ? undefined : leadIds}
        onlyLeads={isFallbackMode ? false : leadsOnly}
        collapsible
        topologyHasProvider={
          !isFallbackMode && snapshot.capabilities?.topologyStatus !== 'no_provider'
        }
        topologyEmptyReason={
          snapshot.capabilities?.topologyStatus === 'no_provider' ? 'no_provider' : 'empty'
        }
        selectedSessionId={activeSessionId ?? undefined}
        theme={theme}
        locale={isEn ? 'en' : 'zh'}
        className="pw-lead-dock"
        onOnlyLeadsChange={() => {
          if (!isFallbackMode) onToggleLeadsOnly();
        }}
        onMarkAllRead={(ids) => onMarkAllRead([...ids])}
        onSelectSession={(sessionId) => {
          const found = leadById.get(sessionId);
          if (found) onSelectLead(found.building, found.worker);
        }}
        renderItem={({ entry, selected, select }) => {
          const lead = leadById.get(entry.id);
          if (!lead) return null;
          const { worker, duty } = lead;
          const identity = resolveCharacterIdentity({
            agent: worker.agent,
            role: worker.role,
            model: worker.model,
            modelLabel: worker.modelLabel,
            effort: worker.effort,
            skin,
            isEn,
          });
          const statusTone =
            entry.status === 'waiting'
              ? 'attention'
              : entry.status === 'unread'
                ? 'unread'
                : entry.status === 'working'
                  ? 'working'
                  : entry.status === 'cooldown'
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
              : statusTone === 'unread'
                ? isEn
                  ? `${dutyLabel} · Reply ready`
                  : `${dutyLabel} · 已完工待看`
                : `${dutyLabel} · ${identity.model.shortLabel || worker.agentLabel}`;

          return (
            <button
              type="button"
              className="pw-lead-chip"
              data-testid={`world-lead-chip-${worker.sessionId}`}
              data-tone={statusTone}
              data-selected={selected ? 'true' : undefined}
              style={{ borderLeftColor: duty.accentColor }}
              onClick={select}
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
        }}
      />
    </div>
  );
}
