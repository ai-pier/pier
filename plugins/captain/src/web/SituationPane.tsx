import { useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { CaptainInboxItem, CaptainProjectionResponse, CaptainRouteRecord } from '../model.ts';
import { formatRelativeWait, type CaptainCopy, type CaptainLocale } from './i18n.ts';
import { PendingCard } from './PendingCard.tsx';
import { RouteReceiptCard } from './RouteReceiptCard.tsx';

export type SituationTab = 'pending' | 'running' | 'digest';

export interface SituationPaneProps {
  activeTab: SituationTab;
  onTabChange: (tab: SituationTab) => void;
  locale: CaptainLocale;
  copy: CaptainCopy;
  pendingItems: readonly CaptainInboxItem[];
  historyItems: readonly CaptainInboxItem[];
  routes: readonly CaptainRouteRecord[];
  sessions: readonly Session[];
  captainSessionIds: ReadonlySet<string>;
  projection: CaptainProjectionResponse | null;
  onReplyInbox: (item: CaptainInboxItem, text: string) => Promise<void>;
  onSnoozeInbox: (item: CaptainInboxItem) => Promise<void>;
  onDismissInbox: (item: CaptainInboxItem) => Promise<void>;
  onMuteMatter: (matterId: string) => Promise<void>;
  onPreviewSession: (sessionId: string) => void;
  onRefreshDigest: () => Promise<void>;
  headerExtra?: React.ReactNode;
}

export function SituationPane({
  activeTab,
  onTabChange,
  locale,
  copy,
  pendingItems,
  historyItems,
  routes,
  sessions,
  captainSessionIds,
  projection,
  onReplyInbox,
  onSnoozeInbox,
  onDismissInbox,
  onMuteMatter,
  onPreviewSession,
  onRefreshDigest,
  headerExtra,
}: SituationPaneProps) {
  const [digestRefreshing, setDigestRefreshing] = useState(false);

  const runningSessions = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !captainSessionIds.has(s.id) &&
          (s.activity.state === 'running' ||
            s.activity.state === 'waiting-approval' ||
            s.activity.state === 'waiting-input'),
      ),
    [captainSessionIds, sessions],
  );

  const deliveredRoutes = useMemo(
    () => routes.filter((r) => r.state === 'delivered' || r.state === 'dispatching'),
    [routes],
  );

  const runningCount = runningSessions.length + deliveredRoutes.length;
  const latestDigest = projection?.latestDigest ?? null;

  const handleRefreshDigest = async () => {
    if (digestRefreshing) return;
    setDigestRefreshing(true);
    try {
      await onRefreshDigest();
    } finally {
      setDigestRefreshing(false);
    }
  };

  return (
    <div className="pier-cap-situation-inner" data-testid="captain-situation-pane">
      <div className="pier-cap-pane-tabs" role="tablist">
        <div className="pier-cap-pane-tabs-list">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'pending'}
            className={`pier-cap-pane-tab ${activeTab === 'pending' ? 'is-active' : ''}`}
            data-testid="captain-tab-pending"
            onClick={() => onTabChange('pending')}
          >
            <span>{copy.tabPending}</span>
            <span
              className={`pier-cap-tab-count ${pendingItems.length > 0 ? 'is-urgent' : ''}`}
              data-testid="captain-tab-pending-count"
            >
              {pendingItems.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'running'}
            className={`pier-cap-pane-tab ${activeTab === 'running' ? 'is-active' : ''}`}
            data-testid="captain-tab-running"
            onClick={() => onTabChange('running')}
          >
            <span>{copy.tabRunning}</span>
            <span className="pier-cap-tab-count">{runningCount}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'digest'}
            className={`pier-cap-pane-tab ${activeTab === 'digest' ? 'is-active' : ''}`}
            data-testid="captain-tab-digest"
            onClick={() => onTabChange('digest')}
          >
            <span>{copy.tabDigest}</span>
          </button>
        </div>

        {headerExtra}
      </div>

      <div className="pier-cap-pane-body">
        {activeTab === 'pending' ? (
          pendingItems.length > 0 ? (
            pendingItems.map((item) => (
              <PendingCard
                key={item.id}
                item={item}
                locale={locale}
                copy={copy}
                onReply={onReplyInbox}
                onSnooze={onSnoozeInbox}
                onDismiss={onDismissInbox}
                onMuteMatter={onMuteMatter}
                onPreviewSession={onPreviewSession}
              />
            ))
          ) : (
            <div className="pier-cap-empty-pane-note" data-testid="captain-empty-pending">
              {copy.emptyPending}
            </div>
          )
        ) : null}

        {activeTab === 'running' ? (
          runningCount > 0 ? (
            <div className="pier-cap-running-stack" data-testid="captain-running-list">
              {runningSessions.map((sess) => {
                const dotTone =
                  sess.activity.state === 'running'
                    ? 'is-green'
                    : sess.activity.state === 'waiting-approval'
                      ? 'is-amber'
                      : 'is-blue';
                return (
                  <div
                    key={sess.id}
                    className="pier-cap-running-row"
                    data-testid="captain-running-row"
                  >
                    <div className="pier-cap-running-info">
                      <div className="pier-cap-running-title-line">
                        <span className={`pier-cap-dot ${dotTone}`} />
                        <span className="pier-cap-running-title">{sess.title || sess.id}</span>
                      </div>
                      <div className="pier-cap-running-sub">
                        {sess.agent} · {sess.activity.state}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="pier-cap-mini-watch-btn"
                      data-testid={`captain-running-watch-${sess.id}`}
                      onClick={() => onPreviewSession(sess.id)}
                    >
                      {copy.watchAction}
                    </button>
                  </div>
                );
              })}

              {deliveredRoutes.map((route) => (
                <RouteReceiptCard
                  key={route.id}
                  route={route}
                  copy={copy}
                  onPreviewSession={onPreviewSession}
                />
              ))}
            </div>
          ) : (
            <div className="pier-cap-empty-pane-note" data-testid="captain-empty-running">
              {copy.emptyRunning}
            </div>
          )
        ) : null}

        {activeTab === 'digest' ? (
          <div className="pier-cap-digest-stack" data-testid="captain-digest-pane">
            <div className="pier-cap-digest-card">
              <div className="pier-cap-digest-head">
                <div className="pier-cap-digest-title">
                  {latestDigest
                    ? latestDigest.kind === 'morning'
                      ? copy.digestMorning
                      : copy.digestEvening
                    : copy.digestHeading}
                </div>
                <button
                  type="button"
                  className="pier-cap-secondary-btn is-sm"
                  data-testid="captain-digest-refresh-btn"
                  disabled={digestRefreshing}
                  onClick={() => void handleRefreshDigest()}
                >
                  {copy.digestRefreshBtn}
                </button>
              </div>

              <div className="pier-cap-digest-metrics">
                <div className="pier-cap-metric-box">
                  <span className="pier-cap-metric-val">
                    {latestDigest ? latestDigest.completedCount : historyItems.length}
                  </span>
                  <span className="pier-cap-metric-label">{copy.digestCompleted}</span>
                </div>
                <div className="pier-cap-metric-box">
                  <span className="pier-cap-metric-val">
                    {latestDigest ? latestDigest.carryOverCount : pendingItems.length}
                  </span>
                  <span className="pier-cap-metric-label">{copy.digestCarryOver}</span>
                </div>
              </div>

              {latestDigest && latestDigest.highlights.length > 0 ? (
                <ul className="pier-cap-digest-highlights">
                  {latestDigest.highlights.map((hl) => (
                    <li key={hl}>{hl}</li>
                  ))}
                </ul>
              ) : null}
            </div>

            {historyItems.length > 0 ? (
              <div className="pier-cap-history-section">
                <div className="pier-cap-section-label">{copy.digestRecentHistory}</div>
                {historyItems.map((item) => {
                  const stateLabel =
                    item.state === 'replied'
                      ? copy.digestStateReplied
                      : item.state === 'snoozed'
                        ? copy.digestStateSnoozed
                        : copy.digestStateDismissed;
                  return (
                    <div
                      key={item.id}
                      className="pier-cap-history-item"
                      data-testid="captain-history-item"
                    >
                      <div className="pier-cap-history-top">
                        <span
                          className={`pier-cap-history-badge ${item.state === 'replied' ? 'is-done' : ''}`}
                        >
                          {stateLabel}
                        </span>
                        <span>{formatRelativeWait(item.updatedAt, locale)}</span>
                      </div>
                      <div className="pier-cap-history-title">{item.matterTitle}</div>
                      <div className="pier-cap-history-summary">{item.summary}</div>
                    </div>
                  );
                })}
              </div>
            ) : !latestDigest ? (
              <div className="pier-cap-empty-pane-note">{copy.emptyDigest}</div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
