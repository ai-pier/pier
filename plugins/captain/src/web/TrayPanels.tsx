import { useState } from 'react';
import type { CaptainBootstrapDigest } from '../model.ts';
import { DigestLedgerRow } from './DigestLedgerRow.tsx';
import type { CaptainCopy } from './i18n.ts';

export type DigestTrayTab = 'actions' | 'all';

export interface DigestTrayPanelProps {
  digest: CaptainBootstrapDigest;
  copy: CaptainCopy;
  onCollapse: () => void;
  onPreviewSession: (sessionId: string) => void;
  onLoadMore?: () => void;
}

export function DigestTrayPanel({
  digest,
  copy,
  onCollapse,
  onPreviewSession,
  onLoadMore,
}: DigestTrayPanelProps) {
  const [activeTab, setActiveTab] = useState<DigestTrayTab>('actions');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

  const allEntries = digest.entries;
  const totalAll = digest.todayCount ?? allEntries.length;
  const actionEntries =
    digest.actionEntries ??
    allEntries.filter((entry) => entry.actor === 'user' || entry.actor === 'captain');
  const totalActions = digest.actionCount ?? actionEntries.length;

  const visibleEntries = activeTab === 'actions' ? actionEntries : allEntries;
  const visibleTotal = activeTab === 'actions' ? totalActions : totalAll;
  const hasMore = activeTab === 'actions' ? Boolean(digest.hasMoreActions) : digest.hasMore;
  const remaining = Math.max(0, visibleTotal - visibleEntries.length);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <section
      className="pier-cap-dock-panel"
      aria-label={copy.capsuleDigest}
      data-testid="captain-digest-panel"
      data-active-tab={activeTab}
    >
      <div className="pier-cap-panel-head pier-cap-digest-head">
        <div className="pier-cap-panel-head-left pier-cap-digest-head-left">
          <span className="pier-cap-dot is-blue" />
          <div className="pier-cap-digest-tabs" role="tablist" aria-label={copy.capsuleDigest}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'actions'}
              className={`pier-cap-digest-tab ${activeTab === 'actions' ? 'is-active' : ''}`}
              data-testid="captain-digest-tab-actions"
              data-count={totalActions}
              onClick={() => setActiveTab('actions')}
            >
              {copy.digestTabActions(totalActions)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'all'}
              className={`pier-cap-digest-tab ${activeTab === 'all' ? 'is-active' : ''}`}
              data-testid="captain-digest-tab-all"
              data-count={totalAll}
              onClick={() => setActiveTab('all')}
            >
              {copy.digestTabAll(totalAll)}
            </button>
          </div>
        </div>
        <div className="pier-cap-panel-head-right">
          <button
            type="button"
            className="pier-cap-pager-btn"
            data-testid="captain-digest-collapse"
            aria-label={copy.panelCollapse}
            onClick={onCollapse}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="pier-cap-tray-list" role="tabpanel">
        {visibleEntries.length === 0 ? (
          <div className="pier-cap-tray-empty" data-testid="captain-digest-empty">
            <div>{activeTab === 'actions' ? copy.digestActionsEmpty : copy.digestEmpty}</div>
            {activeTab === 'actions' && totalAll > 0 ? (
              <button
                type="button"
                className="pier-cap-digest-switch-btn"
                data-testid="captain-digest-switch-all"
                onClick={() => setActiveTab('all')}
              >
                {copy.digestSwitchToAll}
              </button>
            ) : null}
          </div>
        ) : (
          visibleEntries.map((entry) => (
            <DigestLedgerRow
              key={entry.id}
              entry={entry}
              copy={copy}
              expanded={expandedIds.has(entry.id)}
              onToggleExpand={toggleExpand}
              onPreviewSession={onPreviewSession}
            />
          ))
        )}
        {hasMore && remaining > 0 ? (
          <div className="pier-cap-tray-more" data-testid="captain-digest-more-note">
            <span>
              {activeTab === 'actions'
                ? copy.digestActionsTruncatedHint(visibleEntries.length, visibleTotal)
                : copy.digestTruncatedHint(visibleEntries.length, visibleTotal)}
            </span>
            {onLoadMore && visibleEntries.length < 200 ? (
              <button
                type="button"
                className="pier-cap-link-quiet"
                data-testid="captain-digest-load-more"
                onClick={onLoadMore}
              >
                {copy.digestLoadMore}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
