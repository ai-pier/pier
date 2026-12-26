import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import {
  formatCompactTokens,
  formatRelativeScheduleTime,
  getLandmarkTitle,
  type WorldLandmarkKind,
} from '../world-capability-types.ts';

interface WorldLandmarkDrawerProps {
  snapshot: WorldSnapshot;
  activeKind: WorldLandmarkKind;
  skin: WorldSkin;
  isEn: boolean;
  onChangeKind(kind: WorldLandmarkKind): void;
  onInspectSession(building: WorldBuilding, worker: WorldWorker): void;
  onOpenSessionFallback?(sessionId: string): void;
  onOpenPlugins?(): void;
  onClose(): void;
}

export function WorldLandmarkDrawer({
  snapshot,
  activeKind,
  skin,
  isEn,
  onChangeKind,
  onInspectSession,
  onOpenSessionFallback,
  onOpenPlugins,
  onClose,
}: WorldLandmarkDrawerProps) {
  const data = snapshot.capabilityData;
  const nowMs = Date.now();

  const availableTabs: WorldLandmarkKind[] = [];
  if (data?.schedules.hasProvider) availableTabs.push('schedules');
  if (data?.channels.hasProvider) availableTabs.push('channels');
  if (data?.usage.hasProvider) availableTabs.push('usage');

  const resolvedKind: WorldLandmarkKind = availableTabs.includes(activeKind)
    ? activeKind
    : (availableTabs[0] ?? activeKind);
  const title = getLandmarkTitle(resolvedKind, skin, isEn);

  const openTargetSession = (sessionId: string) => {
    for (const b of snapshot.buildings) {
      const w = b.workers.find((item) => item.sessionId === sessionId);
      if (w) {
        onInspectSession(b, w);
        return;
      }
    }
    onOpenSessionFallback?.(sessionId);
  };

  const maxAgentTokens = Math.max(1, ...(data?.usage.byAgent.map((a) => a.totalTokens) ?? [1]));

  return (
    <aside
      className="pw-drawer pw-inspector-drawer pw-landmark-drawer"
      data-testid="world-landmark-drawer"
      data-landmark-kind={resolvedKind}
      aria-label={title}
    >
      <div className="pw-drawer-head">
        <div className="pw-drawer-title-group">
          <span className="pw-level-chip">
            {resolvedKind === 'schedules' ? '◷' : resolvedKind === 'channels' ? '◈' : '◆'}
          </span>
          <h3 className="pw-drawer-title">{title}</h3>
        </div>
        <div className="pw-sp-actions">
          {onOpenPlugins ? (
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-landmark-open-plugins"
              onClick={onOpenPlugins}
            >
              {isEn ? 'Plugins' : '管理扩展'}
            </button>
          ) : null}
          <button
            type="button"
            className="pw-icon-btn"
            onClick={onClose}
            aria-label={isEn ? 'Close landmark panel' : '关闭地标面板'}
          >
            ×
          </button>
        </div>
      </div>

      {availableTabs.length > 1 ? (
        <div className="pw-inspector-controls">
          <div className="pw-inspector-tabs" role="tablist">
            {availableTabs.map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                className="pw-inspector-tab"
                data-testid={`world-landmark-tab-${kind}`}
                aria-selected={resolvedKind === kind}
                data-active={resolvedKind === kind ? 'true' : undefined}
                onClick={() => onChangeKind(kind)}
              >
                {kind === 'schedules'
                  ? isEn
                    ? `Schedules (${data?.schedules.enabledCount ?? 0})`
                    : `定时任务 (${data?.schedules.enabledCount ?? 0})`
                  : kind === 'channels'
                    ? isEn
                      ? `Channels (${data?.channels.connectedCount ?? 0})`
                      : `外部通道 (${data?.channels.connectedCount ?? 0})`
                    : isEn
                      ? 'Usage Vault'
                      : '产值金库'}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="pw-drawer-body">
        {resolvedKind === 'schedules' ? (
          !data?.schedules.hasProvider ? (
            <div className="pw-empty-note">
              {isEn ? 'No schedule extension is currently active.' : '当前未启用定时任务类扩展。'}
            </div>
          ) : data.schedules.items.length === 0 ? (
            <div className="pw-empty-note">
              {isEn
                ? 'Clock Tower is online, waiting for your first scheduled patrol job.'
                : '巡逻钟楼已就绪，添加任意定时任务后将在此实时显示下次触发倒计时。'}
            </div>
          ) : (
            <ul className="pw-landmark-list" data-testid="world-landmark-schedules-list">
              {data.schedules.items.map((job) => {
                const nextRel = formatRelativeScheduleTime(job.nextRunAt, nowMs, isEn);
                const lastRel = formatRelativeScheduleTime(job.lastRunAt, nowMs, isEn);
                return (
                  <li key={job.id} className="pw-landmark-card" data-status={job.status}>
                    <div className="pw-landmark-card-head">
                      <strong className="pw-landmark-card-title">{job.name}</strong>
                      <span
                        className="pw-state-chip"
                        data-state={
                          job.status === 'running'
                            ? 'working'
                            : job.status === 'failed'
                              ? 'failed'
                              : job.enabled
                                ? 'unread'
                                : 'idle'
                        }
                      >
                        {job.status === 'running'
                          ? isEn
                            ? 'Running'
                            : '运行中'
                          : job.status === 'failed'
                            ? isEn
                              ? 'Error'
                              : '异常'
                            : !job.enabled
                              ? isEn
                                ? 'Paused'
                                : '已暂停'
                              : isEn
                                ? 'Armed'
                                : '值守中'}
                      </span>
                    </div>
                    <div className="pw-landmark-meta">
                      <code>{job.scheduleExpr}</code>
                      {nextRel ? <span>{isEn ? `Next ${nextRel}` : `下次 ${nextRel}`}</span> : null}
                      {lastRel ? <span>{isEn ? `Last ${lastRel}` : `上次 ${lastRel}`}</span> : null}
                    </div>
                    {job.lastSummary ? (
                      <p className="pw-landmark-summary">{job.lastSummary}</p>
                    ) : null}
                    {job.targetSessionId ? (
                      <button
                        type="button"
                        className="pw-tool-btn pw-landmark-jump-btn"
                        data-testid={`world-schedule-jump-${job.id}`}
                        onClick={() => openTargetSession(job.targetSessionId!)}
                      >
                        {isEn ? 'Open target session →' : '直达关联会话 →'}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )
        ) : resolvedKind === 'channels' ? (
          !data?.channels.hasProvider ? (
            <div className="pw-empty-note">
              {isEn
                ? 'No external channel extension is currently active.'
                : '当前未启用外部消息通道类扩展。'}
            </div>
          ) : data.channels.items.length === 0 ? (
            <div className="pw-empty-note">
              {isEn
                ? 'Signal Relay is online, no connected bridges reported yet.'
                : '信号驿站已就绪，暂未发现已连接的外部消息通道。'}
            </div>
          ) : (
            <ul className="pw-landmark-list" data-testid="world-landmark-channels-list">
              {data.channels.items.map((ch) => (
                <li key={ch.id} className="pw-landmark-card">
                  <div className="pw-landmark-card-head">
                    <strong className="pw-landmark-card-title">{ch.label}</strong>
                    <span className="pw-state-chip" data-state={ch.connected ? 'unread' : 'idle'}>
                      {ch.connected ? (isEn ? 'Connected' : '已连接') : isEn ? 'Offline' : '未连接'}
                    </span>
                  </div>
                  <div className="pw-landmark-meta">
                    <span>{ch.kind}</span>
                    {ch.activeRulesCount !== undefined ? (
                      <span>
                        {isEn
                          ? `${ch.activeRulesCount} rules`
                          : `${ch.activeRulesCount} 条自动规则`}
                      </span>
                    ) : null}
                    {ch.recentInboundCount !== undefined ? (
                      <span>
                        {isEn
                          ? `${ch.recentInboundCount} recent msgs`
                          : `近期 ${ch.recentInboundCount} 条入站`}
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )
        ) : !data?.usage.hasProvider ? (
          <div className="pw-empty-note">
            {isEn
              ? 'No usage analytics extension is currently active.'
              : '当前未启用用量统计扩展。'}
          </div>
        ) : (
          <div className="pw-usage-vault" data-testid="world-landmark-usage-vault">
            <div className="pw-usage-kpi-grid">
              <div className="pw-usage-kpi-card">
                <span className="pw-usage-kpi-label">{isEn ? 'Today Tokens' : '今日总 Token'}</span>
                <strong className="pw-usage-kpi-val">
                  {formatCompactTokens(data.usage.today?.totalTokens ?? 0)}
                </strong>
              </div>
              <div className="pw-usage-kpi-card">
                <span className="pw-usage-kpi-label">{isEn ? '7-Day Total' : '近 7 日累计'}</span>
                <strong className="pw-usage-kpi-val">
                  {formatCompactTokens(data.usage.trailing7dTokens ?? 0)}
                </strong>
              </div>
              <div className="pw-usage-kpi-card">
                <span className="pw-usage-kpi-label">{isEn ? 'Today Turns' : '今日完成回合'}</span>
                <strong className="pw-usage-kpi-val">
                  {data.usage.today?.completedTurns ?? 0}
                </strong>
              </div>
              <div className="pw-usage-kpi-card">
                <span className="pw-usage-kpi-label">
                  {isEn ? 'Active Sessions' : '今日活跃会话'}
                </span>
                <strong className="pw-usage-kpi-val">
                  {data.usage.today?.activeSessions ?? 0}
                </strong>
              </div>
            </div>

            {data.usage.byAgent.length > 0 ? (
              <div className="pw-usage-agents">
                <h4 className="pw-inspector-sec-head">
                  {isEn ? 'Output by Runtime' : '各 Runtime 产出占比'}
                </h4>
                {data.usage.byAgent.map((row) => {
                  const pct = Math.max(4, Math.round((row.totalTokens / maxAgentTokens) * 100));
                  return (
                    <div key={row.agent} className="pw-usage-agent-row">
                      <div className="pw-usage-agent-head">
                        <span>{row.agent}</span>
                        <span>
                          {formatCompactTokens(row.totalTokens)} ·{' '}
                          {isEn ? `${row.turns} turns` : `${row.turns} 回合`}
                        </span>
                      </div>
                      <div className="pw-usage-bar-track">
                        <div className="pw-usage-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </aside>
  );
}
