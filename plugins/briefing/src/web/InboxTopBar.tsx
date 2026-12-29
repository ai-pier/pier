import { useEffect, useState } from 'react';
import { pick, type BriefingCoordinatorSummary, type BriefingQueueSnapshot } from './types.ts';

export interface InboxTopBarProps {
  isEn: boolean;
  coordinators: readonly BriefingCoordinatorSummary[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  queue: BriefingQueueSnapshot;
  flushing: boolean;
  refreshing: boolean;
  onSelectCoordinator(id: string): void;
  onFlushNow(): void;
  onOpenRules(): void;
  onOpenMemory(): void;
  onOpenSettings(): void;
  onOpenCoordinatorSession(sessionId: string): void;
  onCreateCoordinator(): void;
  onRefresh(): void;
}

function useCountdownSeconds(targetIso?: string): number | null {
  const [secs, setSecs] = useState<number | null>(() => {
    if (!targetIso) return null;
    const diff = Math.ceil((Date.parse(targetIso) - Date.now()) / 1000);
    return Number.isFinite(diff) && diff > 0 ? diff : 0;
  });

  useEffect(() => {
    if (!targetIso) {
      setSecs(null);
      return;
    }
    const update = () => {
      const diff = Math.ceil((Date.parse(targetIso) - Date.now()) / 1000);
      setSecs(Number.isFinite(diff) && diff > 0 ? diff : 0);
    };
    update();
    const id = setInterval(update, 1000);
    return () => clearInterval(id);
  }, [targetIso]);

  return secs;
}

export function InboxTopBar({
  isEn,
  coordinators,
  activeCoordinator,
  queue,
  flushing,
  refreshing,
  onSelectCoordinator,
  onFlushNow,
  onOpenRules,
  onOpenMemory,
  onOpenSettings,
  onOpenCoordinatorSession,
  onCreateCoordinator,
  onRefresh,
}: InboxTopBarProps) {
  const countdown = useCountdownSeconds(
    queue.state === 'debouncing' ? queue.nextFlushAt : undefined,
  );

  let statusLabel: string;
  let statusTone: 'ready' | 'debouncing' | 'triaging' | 'unbound' | 'error' = 'ready';

  if (queue.state === 'unbound') {
    statusTone = 'unbound';
    statusLabel = pick(isEn, '未绑定目标会话', 'Target Session Unbound');
  } else if (queue.state === 'triaging') {
    statusTone = 'triaging';
    statusLabel = pick(
      isEn,
      `队列分拣中 (${queue.processingCount}条)`,
      `Triaging (${queue.processingCount})`,
    );
  } else if (queue.state === 'debouncing') {
    statusTone = 'debouncing';
    const secText = countdown !== null && countdown > 0 ? `${countdown}s ` : '';
    statusLabel = pick(
      isEn,
      `节流合批中 ${secText}(${queue.queuedCount}条)`,
      `Batching ${secText}(${queue.queuedCount})`,
    );
  } else if (queue.state === 'error') {
    statusTone = 'error';
    statusLabel = pick(
      isEn,
      `分拣异常${queue.failedCount > 0 ? ` (${queue.failedCount})` : ''}`,
      `Triage Error${queue.failedCount > 0 ? ` (${queue.failedCount})` : ''}`,
    );
  } else {
    statusTone = 'ready';
    statusLabel = pick(isEn, '分拣已就绪', 'Triage Ready');
  }

  return (
    <header className="pier-inbox-topbar" data-testid="briefing-inbox-topbar">
      <div className="pier-inbox-topbar-main">
        <div className="pier-inbox-title-group">
          <h1 className="pier-briefing-title">{pick(isEn, '会话收件箱', 'Session Inbox')}</h1>
          <span
            className={`pier-inbox-queue-pill is-${statusTone}`}
            data-testid="briefing-queue-status-pill"
            title={queue.lastError || undefined}
          >
            <span className="pier-briefing-status-dot" aria-hidden="true" />
            {statusLabel}
          </span>
          {activeCoordinator?.coordinatorSessionId && queue.queuedCount > 0 && (
            <button
              type="button"
              className="pier-briefing-btn is-sm is-primary"
              data-testid="briefing-flush-now-btn"
              disabled={flushing}
              onClick={onFlushNow}
            >
              {flushing ? pick(isEn, '分拣中…', 'Flushing…') : pick(isEn, '立即分拣', 'Flush Now')}
            </button>
          )}
        </div>

        <div className="pier-inbox-topbar-actions">
          <button
            type="button"
            className="pier-briefing-btn is-sm"
            data-testid="briefing-rules-btn"
            onClick={onOpenRules}
          >
            {pick(isEn, '路由规则', 'Routing Rules')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn is-sm"
            data-testid="briefing-memory-btn"
            onClick={onOpenMemory}
          >
            {pick(isEn, '策略记忆', 'Memory')}
          </button>
          {activeCoordinator?.coordinatorSessionId && (
            <button
              type="button"
              className="pier-briefing-btn is-sm"
              data-testid="briefing-open-coord-session-btn"
              onClick={() => onOpenCoordinatorSession(activeCoordinator.coordinatorSessionId!)}
            >
              {pick(isEn, '打开目标会话', 'Open Target Session')}
            </button>
          )}
          {activeCoordinator && (
            <button
              type="button"
              className="pier-briefing-btn is-sm is-ghost"
              data-testid="briefing-coord-settings-btn"
              onClick={onOpenSettings}
            >
              {pick(isEn, '分拣设置', 'Settings')}
            </button>
          )}
          <button
            type="button"
            className="pier-briefing-btn is-sm is-ghost"
            disabled={refreshing}
            onClick={onRefresh}
            aria-label={pick(isEn, '刷新', 'Refresh')}
          >
            {pick(isEn, '刷新', 'Refresh')}
          </button>
        </div>
      </div>

      {coordinators.length > 1 && (
        <div className="pier-inbox-coord-switcher" data-testid="briefing-coord-switcher">
          {coordinators.map((coord) => {
            const active = activeCoordinator?.id === coord.id;
            return (
              <button
                key={coord.id}
                type="button"
                className={`pier-inbox-coord-chip${active ? ' is-active' : ''}`}
                data-testid={`briefing-tab-coord-${coord.id}`}
                onClick={() => onSelectCoordinator(coord.id)}
              >
                <span>{coord.name}</span>
                {coord.counts.actionNeeded > 0 && (
                  <span className="pier-inbox-tab-badge">{coord.counts.actionNeeded}</span>
                )}
              </button>
            );
          })}
          <button
            type="button"
            className="pier-inbox-coord-chip is-add"
            data-testid="briefing-new-coordinator-btn"
            onClick={onCreateCoordinator}
          >
            + {pick(isEn, '新增总控', 'New')}
          </button>
        </div>
      )}

      {queue.state === 'error' && queue.lastError && (
        <div className="pier-briefing-error-banner" data-testid="briefing-digest-error-banner">
          <div className="pier-briefing-error-copy">
            <strong>{pick(isEn, '总控分拣遇到异常', 'Coordinator triage failed')}</strong>
            <p>{queue.lastError}</p>
          </div>
          <div className="pier-briefing-error-actions">
            {activeCoordinator?.coordinatorSessionId && (
              <button
                type="button"
                className="pier-briefing-btn is-sm is-primary"
                disabled={flushing}
                onClick={onFlushNow}
              >
                {pick(isEn, '重试分拣', 'Retry')}
              </button>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
