import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { getAgentColor, getSkinCopy } from './themes.ts';

interface WorldInspectorDrawerProps {
  building: WorldBuilding;
  highlightedSessionId: string | null;
  skin: WorldSkin;
  isEn: boolean;
  isDemo: boolean;
  onClose(): void;
  onSelectSession(sessionId: string): void;
}

export function WorldInspectorDrawer({
  building,
  highlightedSessionId,
  skin,
  isEn,
  isDemo,
  onClose,
  onSelectSession,
}: WorldInspectorDrawerProps) {
  const copy = getSkinCopy(skin, isEn);
  const nowMs = Date.now();

  const stateLabel = (worker: WorldWorker): string => {
    if (worker.state === 'working') return copy.statusWorking;
    if (worker.state === 'approval') return copy.statusApproval;
    if (worker.state === 'cooldown') return copy.statusCooldown;
    if (worker.state === 'failed') return copy.statusFailed;
    return copy.statusIdle;
  };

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
              const roleBadge = worker.role === 'lead' ? copy.leadTitle : copy.workerTitle;
              return (
                <li
                  key={worker.sessionId}
                  className="pw-worker-card"
                  data-selected={isSelected ? 'true' : undefined}
                  data-state={worker.state}
                >
                  <div className="pw-worker-row">
                    <span
                      className="pw-agent-dot"
                      style={{ backgroundColor: getAgentColor(worker.agent) }}
                    />
                    <div className="pw-worker-main">
                      <div className="pw-worker-name">{worker.title}</div>
                      <div className="pw-worker-meta">
                        <span>{roleBadge}</span>
                        <span>·</span>
                        <span>{worker.agentLabel}</span>
                        {worker.deviceName ? (
                          <>
                            <span>·</span>
                            <span>{worker.deviceName}</span>
                          </>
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
                    {isDemo ? (
                      <span className="pw-demo-lock">
                        {isEn ? 'Sandbox preview' : '演练预览角色'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="pw-jump-btn"
                        data-testid={`world-open-session-${worker.sessionId}`}
                        onClick={() => onSelectSession(worker.sessionId)}
                      >
                        {worker.state === 'approval'
                          ? isEn
                            ? 'Resolve Now →'
                            : '前往拍板 →'
                          : isEn
                            ? 'Open Session →'
                            : '直达会话 →'}
                      </button>
                    )}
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
