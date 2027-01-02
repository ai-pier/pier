import { cleanMarkdownText } from '../markdown-text.ts';
import type { CaptainBootstrapDigest } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';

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
  const totalToday = digest.todayCount ?? digest.entries.length;
  const remaining = Math.max(0, totalToday - digest.entries.length);
  const kindLabel = (kind: CaptainBootstrapDigest['entries'][number]['kind']): string => {
    switch (kind) {
      case 'completed':
        return copy.digestKindCompleted;
      case 'filtered':
        return copy.digestKindFiltered;
      case 'daily':
        return copy.digestKindDaily;
      default:
        return copy.digestKindProgress;
    }
  };

  return (
    <section
      className="pier-cap-dock-panel"
      aria-label={copy.capsuleDigest}
      data-testid="captain-digest-panel"
    >
      <div className="pier-cap-panel-head">
        <div className="pier-cap-panel-head-left">
          <span className="pier-cap-dot is-blue" />
          <span className="pier-cap-panel-source">{copy.digestHeading(totalToday)}</span>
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

      <div className="pier-cap-tray-list">
        {digest.entries.length === 0 ? (
          <div className="pier-cap-tray-empty" data-testid="captain-digest-empty">
            {copy.digestEmpty}
          </div>
        ) : (
          digest.entries.map((entry) => (
            <div
              key={entry.id}
              className="pier-cap-tray-row"
              data-testid="captain-digest-entry"
              data-entry-kind={entry.kind}
            >
              <div className="pier-cap-tray-row-main">
                <div className="pier-cap-tray-row-title">
                  <span className="pier-cap-tray-title-text">
                    {entry.matterTitle || entry.title}
                  </span>
                  <span className="pier-cap-tray-pill">{kindLabel(entry.kind)}</span>
                </div>
                <div className="pier-cap-tray-row-sub">{cleanMarkdownText(entry.summary)}</div>
              </div>
              {entry.sessionId ? (
                <button
                  type="button"
                  className="pier-cap-link-quiet"
                  data-testid={`captain-digest-preview-${entry.id}`}
                  onClick={() => onPreviewSession(entry.sessionId!)}
                >
                  {copy.drawerPreviewAction}
                </button>
              ) : null}
            </div>
          ))
        )}
        {digest.hasMore && remaining > 0 ? (
          <div className="pier-cap-tray-more" data-testid="captain-digest-more-note">
            <span>{copy.digestTruncatedHint(digest.entries.length, totalToday)}</span>
            {onLoadMore && digest.entries.length < 200 ? (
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
