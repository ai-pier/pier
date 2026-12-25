import { resolveCharacterIdentity } from '../character-identity.ts';
import { resolveLeadDutyProfile } from '../lead-duty.ts';
import {
  getBuildingTierDef,
  getBuildingTierName,
  type WorldBuilding,
  type WorldDeliveryDigestItem,
  type WorldSkin,
  type WorldWorker,
} from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { getSkinCopy } from './themes.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

interface WorldInspectorDrawerProps {
  building: WorldBuilding;
  deliveries: readonly WorldDeliveryDigestItem[];
  highlightedSessionId: string | null;
  skin: WorldSkin;
  isEn: boolean;
  onClose(): void;
  onInspectWorker(worker: WorldWorker): void;
}

export function WorldInspectorDrawer({
  building,
  deliveries,
  highlightedSessionId,
  skin,
  isEn,
  onClose,
  onInspectWorker,
}: WorldInspectorDrawerProps) {
  const copy = getSkinCopy(skin, isEn);
  const nowMs = Date.now();
  const tierDef = getBuildingTierDef(building.level);
  const nextTierDef =
    building.level < 4 ? getBuildingTierDef((building.level + 1) as 2 | 3 | 4) : null;
  const tierName = getBuildingTierName(tierDef, skin, isEn);
  const nextTierName = nextTierDef ? getBuildingTierName(nextTierDef, skin, isEn) : null;

  const stateLabel = (worker: WorldWorker): string => {
    if (worker.state === 'working') {
      const vis = getWorkPhaseVisual(worker.workPhase ?? 'build', skin);
      return isEn ? vis.actionEn : vis.actionZh;
    }
    if (worker.state === 'approval') return copy.statusApproval;
    if (worker.state === 'cooldown') return copy.statusCooldown;
    if (worker.state === 'failed') return copy.statusFailed;
    return copy.statusIdle;
  };
  const buildingDeliveries = deliveries
    .filter((d) => d.buildingKey === building.groupKey)
    .slice(0, 3);

  return (
    <aside className="pw-drawer" data-testid="world-inspector-drawer" aria-label={building.title}>
      <div className="pw-drawer-head">
        <div className="pw-drawer-title-group">
          <span className="pw-level-chip">Lv.{building.level}</span>
          <h3 className="pw-drawer-title">{building.title}</h3>
        </div>
        <button
          type="button"
          className="pw-icon-btn"
          onClick={onClose}
          aria-label={isEn ? 'Close drawer' : '关闭详情'}
        >
          ×
        </button>
      </div>

      <div className="pw-growth-card">
        <div className="pw-growth-head">
          <strong className="pw-growth-tier">
            Lv.{building.level} · {tierName}
          </strong>
          <span className="pw-growth-meta">
            {isEn
              ? `${building.ageDays}d · ${building.growthXp} pts`
              : `已成长 ${building.ageDays} 天 · ${building.growthXp} 成长值`}
          </span>
        </div>
        <div className="pw-growth-bar">
          <div
            className="pw-growth-fill"
            style={{ width: `${Math.max(4, Math.round(building.growthProgress * 100))}%` }}
          />
        </div>
        <div className="pw-growth-sub">
          {nextTierName && building.nextLevelXp !== null
            ? isEn
              ? `Next: Lv.${building.level + 1} ${nextTierName} (${building.growthXp}/${building.nextLevelXp})`
              : `下一阶演进：Lv.${building.level + 1} ${nextTierName}（还差 ${Math.max(0, building.nextLevelXp - building.growthXp)} 成长值）`
            : isEn
              ? 'Max Evolution Tier Reached ★'
              : '已达成最高旗舰形态 ★'}
        </div>
      </div>

      {buildingDeliveries.length > 0 ? (
        <div className="pw-digest-strip" data-testid="world-building-digest">
          <div className="pw-digest-title">
            {isEn ? 'Recent Real Deliveries' : '近期真实交付摘要'}
          </div>
          <ul className="pw-digest-list">
            {buildingDeliveries.map((item) => (
              <li key={item.id} className="pw-digest-row">
                <span className="pw-digest-dot" data-kind={item.kind} />
                <span className="pw-digest-text">
                  <strong>{item.workerTitle}</strong> · {item.summary}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="pw-drawer-metrics">
        <div className="pw-metric-pill">
          <span className="pw-metric-label">{isEn ? 'Crew' : '角色'}</span>
          <strong>
            {building.activeCount}/{building.totalSessions}
          </strong>
        </div>
        <div
          className="pw-metric-pill"
          data-tone={building.attentionCount > 0 ? 'warning' : undefined}
        >
          <span className="pw-metric-label">{copy.attentionLabel}</span>
          <strong>{building.attentionCount}</strong>
        </div>
        <div className="pw-metric-pill" data-tone={building.queuedCount > 0 ? 'info' : undefined}>
          <span className="pw-metric-label">{copy.queueLabel}</span>
          <strong>{building.queuedCount}</strong>
        </div>
        <div
          className="pw-metric-pill"
          data-tone={building.cooldownCount > 0 ? 'cooldown' : undefined}
        >
          <span className="pw-metric-label">{copy.cooldownLabel}</span>
          <strong>
            {building.cooldownCount > 0
              ? formatCooldownRemaining(building.earliestCooldownResetAt, nowMs)
              : 'OK'}
          </strong>
        </div>
      </div>

      <div className="pw-drawer-body">
        {building.workers.length === 0 ? (
          <div className="pw-empty-note">
            {isEn ? 'No visible workers in this sector.' : '该建筑当前暂无展示角色。'}
          </div>
        ) : (
          <ul className="pw-worker-list">
            {building.workers.map((worker) => {
              const isSelected = highlightedSessionId === worker.sessionId;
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
              const roleBadge = duty
                ? `${duty.icon} ${isEn ? duty.labelEn : duty.labelZh} · ${identity.runtimeRoleTitle}`
                : identity.runtimeRoleTitle;
              const isUnread = Boolean(worker.unread) && worker.state !== 'working';
              return (
                <li
                  key={worker.sessionId}
                  className="pw-worker-card"
                  data-selected={isSelected ? 'true' : undefined}
                  data-state={worker.state}
                >
                  <div className="pw-worker-row">
                    <div className="pw-worker-avatar-wrap">
                      <WorldCharacterAvatar
                        identity={identity}
                        role={worker.role}
                        skin={skin}
                        size={34}
                      />
                    </div>
                    <div className="pw-worker-main">
                      <div className="pw-worker-name">{worker.title}</div>
                      <div className="pw-worker-meta">
                        <span>{roleBadge}</span>
                        {worker.deviceName ? (
                          <>
                            <span>·</span>
                            <span>{worker.deviceName}</span>
                          </>
                        ) : null}
                      </div>
                      <div className="pw-worker-badges">
                        <span
                          className="pw-runtime-pill"
                          style={{ borderColor: identity.runtimeColor }}
                        >
                          {worker.agentLabel}
                        </span>
                        {identity.model.shortLabel ? (
                          <span
                            className="pw-model-pill"
                            style={{
                              borderColor: identity.model.accentColor,
                              color: identity.model.accentColor,
                            }}
                          >
                            {identity.model.tierStars > 0
                              ? `${'★'.repeat(identity.model.tierStars)} `
                              : ''}
                            {identity.model.shortLabel}
                          </span>
                        ) : null}
                        {isUnread ? (
                          <span className="pw-unread-chip">
                            {isEn ? '✓ Ready · Unread' : '✓ 好了未读'}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <span className="pw-state-chip" data-state={worker.state}>
                      {stateLabel(worker)}
                    </span>
                  </div>

                  {worker.attentionSummary ? (
                    <div className="pw-worker-alert">{worker.attentionSummary}</div>
                  ) : null}

                  {worker.focusText ? (
                    <div className="pw-worker-focus">{worker.focusText}</div>
                  ) : null}

                  {worker.state === 'cooldown' ? (
                    <div className="pw-worker-cooldown">
                      {copy.cooldownLabel}:{' '}
                      {formatCooldownRemaining(worker.cooldownResetsAt, nowMs)}
                      {worker.cooldownReason ? ` · ${worker.cooldownReason}` : ''}
                    </div>
                  ) : null}

                  <div className="pw-worker-actions">
                    {worker.queuedCount > 0 ? (
                      <span className="pw-queue-tag">
                        {copy.queueLabel} ×{worker.queuedCount}
                      </span>
                    ) : (
                      <span className="pw-grid-tag">
                        ({building.gridX}, {building.gridY})
                      </span>
                    )}
                    <button
                      type="button"
                      className="pw-jump-btn"
                      data-testid={`world-open-session-${worker.sessionId}`}
                      onClick={() => onInspectWorker(worker)}
                    >
                      {worker.state === 'approval'
                        ? isEn
                          ? 'Approve In-World'
                          : '就地拍板'
                        : isEn
                          ? 'Chat In-World'
                          : '对话 / 指挥'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
