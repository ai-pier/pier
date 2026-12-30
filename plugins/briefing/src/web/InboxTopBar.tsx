import { useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import { BriefingMenu } from './BriefingMenu.tsx';
import { pick, type BriefingCoordinatorSummary, type BriefingQueueSnapshot } from './types.ts';

export interface InboxTopBarProps {
  isEn: boolean;
  coordinators: readonly BriefingCoordinatorSummary[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  sessions: readonly Session[];
  queue: BriefingQueueSnapshot;
  flushing: boolean;
  assistOpen: boolean;
  onToggleAssist(): void;
  onOpenConfig(): void;
  onSelectCoordinator(id: string): void;
  onOpenCoordinatorSession(sessionId: string): void;
  onBindSession(sessionId: string): Promise<void>;
  onCreateCoordinator(): void;
  onFlushNow(): void;
}

function sessionDisplayName(session: Session): string {
  return session.customTitle?.trim() || session.title?.trim() || session.id;
}

export function InboxTopBar({
  isEn,
  coordinators,
  activeCoordinator,
  sessions,
  queue,
  flushing,
  assistOpen,
  onToggleAssist,
  onOpenConfig,
  onSelectCoordinator,
  onOpenCoordinatorSession,
  onBindSession,
  onCreateCoordinator,
  onFlushNow,
}: InboxTopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const [bindError, setBindError] = useState<string | null>(null);

  const boundId = activeCoordinator?.coordinatorSessionId;
  const boundSessionTitle = useMemo(() => {
    if (!boundId) return '';
    const fromCoord = activeCoordinator?.coordinatorSession?.title?.trim();
    if (fromCoord) return fromCoord;
    const match = sessions.find((s) => s.id === boundId);
    return match ? sessionDisplayName(match) : boundId;
  }, [boundId, activeCoordinator, sessions]);

  const candidateSessions = useMemo(
    () => sessions.filter((s) => !s.archived && s.visibility !== 'hidden').slice(0, 10),
    [sessions],
  );

  let dotTone: 'ready' | 'active' | 'unbound' | 'error' = 'ready';
  let statusText = boundSessionTitle || pick(isEn, '未绑定', 'Unbound');

  if (!boundId || queue.state === 'unbound') {
    dotTone = 'unbound';
    statusText = pick(isEn, '未绑定', 'Unbound');
  } else if (queue.state === 'error') {
    dotTone = 'error';
  } else if (queue.state === 'triaging' || queue.state === 'debouncing') {
    dotTone = 'active';
  }

  const handleCloseMenu = () => {
    setMenuOpen(false);
    setSwitchingSession(false);
    setBindError(null);
  };

  const handleBind = async (sessionId: string) => {
    if (bindingBusy) return;
    setBindingBusy(true);
    setBindError(null);
    try {
      await onBindSession(sessionId);
      handleCloseMenu();
    } catch (err) {
      setBindError(err instanceof Error ? err.message : String(err));
    } finally {
      setBindingBusy(false);
    }
  };

  return (
    <header className="pier-inbox-topbar" data-testid="briefing-inbox-topbar">
      <div className="pier-inbox-topbar-row">
        <div className="pier-inbox-topbar-left">
          <h1 className="pier-inbox-title">{pick(isEn, '总览', 'Overview')}</h1>

          <div className="pier-briefing-menu-anchor">
            <button
              type="button"
              className={`pier-inbox-status-trigger is-${dotTone}`}
              data-testid="briefing-status-trigger"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              title={queue.lastError || statusText}
              onClick={() => {
                setMenuOpen((v) => !v);
                setSwitchingSession(false);
                setBindError(null);
              }}
            >
              <span className={`pier-inbox-status-dot is-${dotTone}`} aria-hidden="true" />
              <span className="pier-inbox-status-label">{statusText}</span>
            </button>

            <BriefingMenu
              open={menuOpen}
              onClose={handleCloseMenu}
              align="left"
              testId="briefing-status-menu"
            >
              {!switchingSession ? (
                <>
                  {boundId && (
                    <button
                      type="button"
                      role="menuitem"
                      className="pier-briefing-popover-item"
                      data-testid="briefing-menu-open-session"
                      onClick={() => {
                        handleCloseMenu();
                        onOpenCoordinatorSession(boundId);
                      }}
                    >
                      <span>{pick(isEn, '查看该会话', 'Open Triage Session')}</span>
                    </button>
                  )}

                  {boundId && queue.queuedCount > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="pier-briefing-popover-item"
                      data-testid="briefing-flush-now-btn"
                      disabled={flushing}
                      onClick={() => {
                        handleCloseMenu();
                        onFlushNow();
                      }}
                    >
                      <span>
                        {flushing
                          ? pick(isEn, '分拣中…', 'Flushing…')
                          : pick(
                              isEn,
                              `立即分拣 (${queue.queuedCount})`,
                              `Flush Now (${queue.queuedCount})`,
                            )}
                      </span>
                    </button>
                  )}

                  {candidateSessions.length > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="pier-briefing-popover-item"
                      data-testid="briefing-menu-switch-session"
                      onClick={() => setSwitchingSession(true)}
                    >
                      <span>{pick(isEn, '切换绑定会话', 'Switch Bound Session')}</span>
                      <span className="pier-briefing-popover-hint" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    className="pier-briefing-popover-item"
                    data-testid="briefing-menu-new-session"
                    onClick={() => {
                      handleCloseMenu();
                      onCreateCoordinator();
                    }}
                  >
                    <span>{pick(isEn, '新建分拣会话', 'New Triage Session')}</span>
                  </button>

                  {coordinators.length > 1 && (
                    <>
                      <div className="pier-briefing-popover-divider" />
                      <div className="pier-briefing-popover-label">
                        {pick(isEn, '切换总控实例', 'Coordinators')}
                      </div>
                      {coordinators.map((coord) => {
                        const active = activeCoordinator?.id === coord.id;
                        return (
                          <button
                            key={coord.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            className={`pier-briefing-popover-item${active ? ' is-selected' : ''}`}
                            data-testid={`briefing-tab-coord-${coord.id}`}
                            onClick={() => {
                              handleCloseMenu();
                              onSelectCoordinator(coord.id);
                            }}
                          >
                            <span className="pier-briefing-popover-ellipsis">{coord.name}</span>
                            {active && <span className="pier-briefing-check-mark">✓</span>}
                          </button>
                        );
                      })}
                    </>
                  )}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="pier-briefing-popover-item is-back"
                    onClick={() => setSwitchingSession(false)}
                  >
                    <span>‹ {pick(isEn, '选择绑定会话', 'Select Session')}</span>
                  </button>
                  <div className="pier-briefing-popover-divider" />
                  {candidateSessions.map((s) => {
                    const isCurrent = s.id === boundId;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isCurrent}
                        className={`pier-briefing-popover-item${isCurrent ? ' is-selected' : ''}`}
                        data-testid={`briefing-bind-option-${s.id}`}
                        disabled={bindingBusy}
                        onClick={() => void handleBind(s.id)}
                      >
                        <span className="pier-briefing-popover-ellipsis">
                          {sessionDisplayName(s)}
                        </span>
                        {isCurrent && <span className="pier-briefing-check-mark">✓</span>}
                      </button>
                    );
                  })}
                  {bindError && <p className="pier-briefing-popover-error">{bindError}</p>}
                </>
              )}
            </BriefingMenu>
          </div>
        </div>

        <div className="pier-inbox-topbar-actions">
          <button
            type="button"
            className={`pier-inbox-top-btn is-ghost${assistOpen ? ' is-active' : ''}`}
            data-testid="briefing-assist-toggle-btn"
            aria-expanded={assistOpen}
            onClick={onToggleAssist}
          >
            <svg
              className="pier-briefing-sparkle-icon"
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M8 2.25 9.2 5.8 12.75 7 9.2 8.2 8 11.75 6.8 8.2 3.25 7 6.8 5.8 8 2.25Z" />
              <path d="M12.5 10.6 13 12l1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5.5-1.4Z" />
            </svg>
            <span>{pick(isEn, '让 Agent 配', 'Ask Agent')}</span>
          </button>
          <button
            type="button"
            className="pier-inbox-top-btn is-subtle"
            data-testid="briefing-config-btn"
            onClick={onOpenConfig}
          >
            {pick(isEn, '配置', 'Configure')}
          </button>
        </div>
      </div>

      {queue.state === 'error' && queue.lastError && (
        <div
          className="pier-inbox-inline-notice is-error"
          data-testid="briefing-digest-error-banner"
        >
          <span className="pier-inbox-inline-notice-text">
            {pick(isEn, '分拣异常：', 'Triage error: ')}
            {queue.lastError}
          </span>
          {boundId && (
            <button
              type="button"
              className="pier-inbox-text-action"
              disabled={flushing}
              onClick={onFlushNow}
            >
              {pick(isEn, '重试', 'Retry')}
            </button>
          )}
        </div>
      )}
    </header>
  );
}
