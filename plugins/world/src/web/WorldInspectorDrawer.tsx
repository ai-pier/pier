import { useEffect, useMemo, useState } from 'react';
import { formatRelativeTime, type WorldBuildingSessionsResponse } from '../inspector-helpers.ts';
import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldClient } from '../client.ts';
import { resolveLeadDutyProfile } from '../lead-duty.ts';
import {
  getBuildingTierDef,
  getBuildingTierName,
  type WorldBuilding,
  type WorldSkin,
  type WorldWorker,
} from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { formatDelegationStatusLabel } from '../world-capability-types.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { getSkinCopy } from './themes.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

type InspectorFilter = 'all' | 'attention' | 'leads' | 'working' | 'unread';

const DEFAULT_IDLE_VISIBLE = 4;
const LEAD_BUILDING_IDLE_VISIBLE = 2;

interface WorldInspectorDrawerProps {
  api: WorldClient;
  building: WorldBuilding;
  highlightedSessionId: string | null;
  skin: WorldSkin;
  isEn: boolean;
  onClose(): void;
  onInspectWorker(worker: WorldWorker): void;
  onMarkSessionsRead(sessionIds: string[]): void;
}

function SessionCard({
  building,
  worker,
  highlighted,
  skin,
  isEn,
  nowMs,
  onInspect,
}: {
  building: WorldBuilding;
  worker: WorldWorker;
  highlighted: boolean;
  skin: WorldSkin;
  isEn: boolean;
  nowMs: number;
  onInspect(): void;
}) {
  const copy = getSkinCopy(skin, isEn);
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
  const isUnread = Boolean(worker.unread) && worker.state !== 'working';
  const relTime = formatRelativeTime(worker.updatedAt, nowMs, isEn);

  const statusText = (() => {
    if (worker.state === 'approval' || worker.hasAttention) {
      return isEn ? 'Needs You' : '待拍板';
    }
    if (worker.state === 'working') {
      const vis = getWorkPhaseVisual(worker.workPhase ?? 'build', skin);
      return isEn ? vis.actionEn : vis.actionZh;
    }
    if (isUnread) return isEn ? '✓ Ready' : '✓ 好了未读';
    if (worker.state === 'cooldown') {
      return `${isEn ? 'CD' : '冷却'} ${formatCooldownRemaining(worker.cooldownResetsAt, nowMs)}`;
    }
    if (worker.state === 'failed') return copy.statusFailed;
    return isEn ? 'Idle' : '待命';
  })();

  const statusTone =
    worker.state === 'approval' || worker.hasAttention
      ? 'approval'
      : worker.state === 'working'
        ? 'working'
        : isUnread
          ? 'unread'
          : worker.state;

  const delegationTag = worker.delegationStatus
    ? formatDelegationStatusLabel(worker.delegationStatus, isEn)
    : null;

  const liveLine =
    worker.attentionSummary?.trim() ||
    worker.goalSummary?.trim() ||
    (worker.state === 'working' ? worker.focusText?.trim() : undefined) ||
    (worker.state === 'cooldown' ? worker.cooldownReason?.trim() : undefined);

  return (
    <li
      className="pw-session-item"
      data-selected={highlighted ? 'true' : undefined}
      data-state={statusTone}
      data-role={worker.role}
    >
      <button
        type="button"
        className="pw-session-card-btn"
        data-testid={`world-open-session-${worker.sessionId}`}
        onClick={onInspect}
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
                  {duty.icon} {isEn ? 'Lead' : '主控'}
                </span>
              ) : null}
              <span className="pw-session-rt">
                <span className="pw-quota-rt-dot" style={{ background: identity.runtimeColor }} />
                {worker.agentLabel}
              </span>
              {identity.model.shortLabel ? (
                <span className="pw-session-model">{identity.model.shortLabel}</span>
              ) : null}
              {worker.deviceName ? (
                <span className="pw-session-device">· {worker.deviceName}</span>
              ) : null}
              {worker.queuedCount > 0 ? (
                <span className="pw-session-queue">
                  {isEn ? `Q×${worker.queuedCount}` : `排队×${worker.queuedCount}`}
                </span>
              ) : null}
              {delegationTag ? (
                <span className="pw-delegation-pill" data-tone={delegationTag.tone}>
                  {delegationTag.label}
                </span>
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
          <div className={worker.attentionSummary ? 'pw-worker-alert' : 'pw-session-live-line'}>
            {liveLine}
          </div>
        ) : null}
      </button>
    </li>
  );
}

export function WorldInspectorDrawer({
  api,
  building,
  highlightedSessionId,
  skin,
  isEn,
  onClose,
  onInspectWorker,
  onMarkSessionsRead,
}: WorldInspectorDrawerProps) {
  const [filter, setFilter] = useState<InspectorFilter>('all');
  const [query, setQuery] = useState('');
  const [showAllIdle, setShowAllIdle] = useState(false);
  const [detail, setDetail] = useState<WorldBuildingSessionsResponse | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  const nowMs = Date.now();
  const tierDef = getBuildingTierDef(building.level);
  const tierName = getBuildingTierName(tierDef, skin, isEn);

  useEffect(() => {
    setFilter('all');
    setQuery('');
    setShowAllIdle(false);
    setDetail(null);
    if (building.kind === 'overflow') return;
    const abort = new AbortController();
    setLoadingFull(true);
    void api
      .getBuildingSessions(building.groupKey, abort.signal)
      .then((res) => {
        if (!abort.signal.aborted) setDetail(res);
      })
      .catch((err) => {
        if (!abort.signal.aborted) {
          console.debug('[pier-world] getBuildingSessions fallback to snapshot workers', err);
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoadingFull(false);
      });
    return () => abort.abort();
  }, [api, building.groupKey, building.kind, building.updatedAt]);

  // Merge live snapshot read status into hydrated full building sessions.
  const allWorkers = useMemo(() => {
    const base =
      detail && detail.groupKey === building.groupKey ? detail.workers : building.workers;
    if (!detail) return base;
    const snapById = new Map(building.workers.map((w) => [w.sessionId, w]));
    return base.map((w) => {
      const snap = snapById.get(w.sessionId);
      if (snap && !snap.unread && w.unread) return { ...w, unread: false };
      return w;
    });
  }, [detail, building.groupKey, building.workers]);

  const counts = useMemo(() => {
    if (detail && detail.groupKey === building.groupKey) {
      const unread = allWorkers.filter((w) => w.unread && w.state !== 'working').length;
      return { ...detail.counts, total: detail.totalSessions, unread };
    }
    return {
      total: Math.max(building.totalSessions, allWorkers.length),
      leads: allWorkers.filter((w) => w.role === 'lead').length,
      attention: Math.max(
        building.attentionCount,
        allWorkers.filter((w) => w.state === 'approval' || w.hasAttention).length,
      ),
      working: Math.max(
        building.activeCount,
        allWorkers.filter((w) => w.state === 'working').length,
      ),
      unread: allWorkers.filter((w) => w.unread && w.state !== 'working').length,
      cooldown: building.cooldownCount,
      queued: building.queuedCount,
    };
  }, [detail, building, allWorkers]);

  const unreadIds = useMemo(
    () => allWorkers.filter((w) => w.unread && w.state !== 'working').map((w) => w.sessionId),
    [allWorkers],
  );

  const normalizedQuery = query.trim().toLowerCase();
  const filteredWorkers = useMemo(() => {
    return allWorkers.filter((w) => {
      if (filter === 'attention' && w.state !== 'approval' && !w.hasAttention) return false;
      if (filter === 'leads' && w.role !== 'lead') return false;
      if (filter === 'working' && w.state !== 'working' && w.queuedCount === 0) return false;
      if (filter === 'unread' && (!w.unread || w.state === 'working')) return false;
      if (!normalizedQuery) return true;
      const haystack =
        `${w.title} ${w.agentLabel} ${w.model ?? ''} ${w.deviceName ?? ''} ${w.focusText ?? ''} ${w.attentionSummary ?? ''}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [allWorkers, filter, normalizedQuery]);

  // Structured sections matching non-gamified Pier mental model (only when viewing All without search).
  const grouped = useMemo(() => {
    if (filter !== 'all' || normalizedQuery) return null;
    const attention: WorldWorker[] = [];
    const leads: WorldWorker[] = [];
    const active: WorldWorker[] = [];
    const idle: WorldWorker[] = [];
    for (const w of filteredWorkers) {
      if (w.state === 'approval' || w.hasAttention) attention.push(w);
      else if (w.role === 'lead') leads.push(w);
      else if (w.state === 'working' || w.state === 'cooldown' || w.queuedCount > 0 || w.unread) {
        active.push(w);
      } else {
        idle.push(w);
      }
    }
    return { attention, leads, active, idle };
  }, [filteredWorkers, filter, normalizedQuery]);

  const idleVisibleLimit =
    grouped && grouped.leads.length > 0 ? LEAD_BUILDING_IDLE_VISIBLE : DEFAULT_IDLE_VISIBLE;
  const primaryLead = useMemo(
    () => allWorkers.find((w) => w.role === 'lead') ?? null,
    [allWorkers],
  );

  const renderList = (items: readonly WorldWorker[]) => (
    <ul className="pw-worker-list">
      {items.map((worker) => (
        <SessionCard
          key={worker.sessionId}
          building={building}
          worker={worker}
          highlighted={highlightedSessionId === worker.sessionId}
          skin={skin}
          isEn={isEn}
          nowMs={nowMs}
          onInspect={() => onInspectWorker(worker)}
        />
      ))}
    </ul>
  );

  return (
    <aside
      className="pw-drawer pw-inspector-drawer"
      data-testid="world-inspector-drawer"
      aria-label={building.title}
    >
      <div className="pw-drawer-head pw-inspector-head">
        <div className="pw-inspector-title-col">
          <div className="pw-drawer-title-group">
            <span className="pw-level-chip">Lv.{building.level}</span>
            <h3 className="pw-drawer-title">{building.title}</h3>
          </div>
          <div className="pw-inspector-subline">
            <span>
              {tierName} · {isEn ? `${building.ageDays}d` : `${building.ageDays}天`} ·{' '}
              {isEn ? `${counts.total} sessions` : `共 ${counts.total} 个会话`}
            </span>
            {counts.cooldown > 0 ? (
              <span className="pw-inspector-cd-pill">
                {isEn ? 'CD' : '冷却'}{' '}
                {formatCooldownRemaining(building.earliestCooldownResetAt, nowMs)}
              </span>
            ) : null}
          </div>
          {building.groupSummary ? (
            <p className="pw-inspector-group-summary" data-testid="world-inspector-group-summary">
              {building.groupSummary}
            </p>
          ) : null}
        </div>
        <div className="pw-sp-actions">
          {primaryLead ? (
            <button
              type="button"
              className="pw-primary-btn"
              data-testid="world-inspector-chat-lead"
              onClick={() => onInspectWorker(primaryLead)}
            >
              ★ {isEn ? 'Chat Lead' : '对话主控'}
            </button>
          ) : null}
          {unreadIds.length > 0 ? (
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-inspector-mark-all-read"
              onClick={() => onMarkSessionsRead(unreadIds)}
            >
              {isEn ? 'Read all' : '全已读'}
            </button>
          ) : null}
          <button
            type="button"
            className="pw-icon-btn"
            onClick={onClose}
            aria-label={isEn ? 'Close drawer' : '关闭详情'}
          >
            ×
          </button>
        </div>
      </div>

      <div className="pw-inspector-progress-track" aria-hidden="true">
        <div
          className="pw-inspector-progress-fill"
          style={{ width: `${Math.max(4, Math.round(building.growthProgress * 100))}%` }}
        />
      </div>

      <div className="pw-inspector-controls">
        <div
          className="pw-inspector-tabs"
          role="tablist"
          aria-label={isEn ? 'Filter matter sessions' : '筛选事项会话'}
        >
          <button
            type="button"
            role="tab"
            className="pw-inspector-tab"
            data-testid="world-inspector-tab-all"
            aria-selected={filter === 'all'}
            data-active={filter === 'all' ? 'true' : undefined}
            onClick={() => setFilter('all')}
          >
            {isEn ? `All ${counts.total}` : `全部 ${counts.total}`}
          </button>
          {counts.attention > 0 ? (
            <button
              type="button"
              role="tab"
              className="pw-inspector-tab"
              data-testid="world-inspector-tab-attention"
              data-tone="attention"
              aria-selected={filter === 'attention'}
              data-active={filter === 'attention' ? 'true' : undefined}
              onClick={() => setFilter('attention')}
            >
              ! {isEn ? 'Needs You' : '待拍板'} {counts.attention}
            </button>
          ) : null}
          {counts.leads > 0 ? (
            <button
              type="button"
              role="tab"
              className="pw-inspector-tab"
              data-testid="world-inspector-tab-leads"
              aria-selected={filter === 'leads'}
              data-active={filter === 'leads' ? 'true' : undefined}
              onClick={() => setFilter('leads')}
            >
              {isEn ? `Leads ${counts.leads}` : `主控 ${counts.leads}`}
            </button>
          ) : null}
          {counts.working > 0 ? (
            <button
              type="button"
              role="tab"
              className="pw-inspector-tab"
              data-testid="world-inspector-tab-working"
              aria-selected={filter === 'working'}
              data-active={filter === 'working' ? 'true' : undefined}
              onClick={() => setFilter('working')}
            >
              ● {isEn ? 'Active' : '干活中'} {counts.working}
            </button>
          ) : null}
          {counts.unread > 0 ? (
            <button
              type="button"
              role="tab"
              className="pw-inspector-tab"
              data-testid="world-inspector-tab-unread"
              data-tone="unread"
              aria-selected={filter === 'unread'}
              data-active={filter === 'unread' ? 'true' : undefined}
              onClick={() => setFilter('unread')}
            >
              ✓ {isEn ? 'Unread' : '好了未读'} {counts.unread}
            </button>
          ) : null}
        </div>

        {counts.total > 5 ? (
          <input
            type="search"
            className="pw-inspector-search"
            data-testid="world-inspector-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? 'Search title, runtime, model...' : '搜会话标题、Runtime 或模型…'}
            aria-label={isEn ? 'Search sessions in this matter' : '搜索事项内会话'}
          />
        ) : null}
      </div>

      <div className="pw-drawer-body">
        {filteredWorkers.length === 0 ? (
          <div className="pw-empty-note">
            {loadingFull
              ? isEn
                ? 'Loading matter sessions…'
                : '正在同步该事项全部会话…'
              : normalizedQuery
                ? isEn
                  ? 'No sessions match your search.'
                  : '没有匹配的会话。'
                : isEn
                  ? 'No sessions in this filter.'
                  : '当前筛选下暂无会话。'}
          </div>
        ) : grouped ? (
          <div className="pw-inspector-sections">
            {grouped.leads.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head" data-tone="lead">
                  ★{' '}
                  {isEn
                    ? `Coordinators (${grouped.leads.length})`
                    : `主控 (${grouped.leads.length})`}
                </h4>
                {renderList(grouped.leads)}
              </section>
            ) : null}
            {grouped.attention.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head" data-tone="attention">
                  {isEn
                    ? `Needs Your Decision (${grouped.attention.length})`
                    : `待拍板 / 需介入 (${grouped.attention.length})`}
                </h4>
                {renderList(grouped.attention)}
              </section>
            ) : null}
            {grouped.active.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head">
                  {isEn
                    ? `Active Helpers (${grouped.active.length})`
                    : `活跃子会话 (${grouped.active.length})`}
                </h4>
                {renderList(grouped.active)}
              </section>
            ) : null}
            {grouped.idle.length > 0 ? (
              <section className="pw-inspector-section">
                <h4 className="pw-inspector-sec-head">
                  {isEn
                    ? `Secondary / Idle (${grouped.idle.length})`
                    : `次要 / 近期空闲 (${grouped.idle.length})`}
                </h4>
                {renderList(showAllIdle ? grouped.idle : grouped.idle.slice(0, idleVisibleLimit))}
                {grouped.idle.length > idleVisibleLimit ? (
                  <button
                    type="button"
                    className="pw-inspector-expand-btn"
                    onClick={() => setShowAllIdle((prev) => !prev)}
                  >
                    {showAllIdle
                      ? isEn
                        ? 'Collapse secondary sessions'
                        : '收起其余次要会话'
                      : isEn
                        ? `Show ${grouped.idle.length - idleVisibleLimit} more secondary sessions`
                        : `展开其余 ${grouped.idle.length - idleVisibleLimit} 个次要会话`}
                  </button>
                ) : null}
              </section>
            ) : null}
          </div>
        ) : (
          renderList(filteredWorkers)
        )}

        {detail?.truncated ? (
          <p className="pw-inspector-trunc-note">
            {isEn
              ? `Showing top ${detail.workers.length} of ${detail.totalSessions} sessions by priority.`
              : `已按优先级展示最近 ${detail.workers.length} / ${detail.totalSessions} 个会话。`}
          </p>
        ) : null}
      </div>
    </aside>
  );
}
