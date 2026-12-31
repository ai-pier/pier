import { cleanMarkdownText } from '../markdown-text.ts';
import type { CaptainBootstrapDigest, CaptainRunningMatterSummary } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';

export interface RunningTrayPanelProps {
  matters: readonly CaptainRunningMatterSummary[];
  copy: CaptainCopy;
  onCollapse: () => void;
  onPreviewSession: (sessionId: string) => void;
}

export function RunningTrayPanel({
  matters,
  copy,
  onCollapse,
  onPreviewSession,
}: RunningTrayPanelProps) {
  return (
    <section
      className="pier-cap-dock-panel"
      aria-label={copy.capsuleRunning}
      data-testid="captain-running-panel"
    >
      <div className="pier-cap-panel-head">
        <div className="pier-cap-panel-head-left">
          <span className={matters.length > 0 ? 'pier-cap-pulse-dot' : 'pier-cap-dot is-muted'} />
          <span className="pier-cap-panel-source">{copy.runningHeading(matters.length)}</span>
        </div>
        <div className="pier-cap-panel-head-right">
          <button
            type="button"
            className="pier-cap-pager-btn"
            data-testid="captain-running-collapse"
            aria-label={copy.panelCollapse}
            onClick={onCollapse}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="pier-cap-tray-list">
        {matters.length === 0 ? (
          <div className="pier-cap-tray-empty" data-testid="captain-running-empty">
            {copy.runningEmpty}
          </div>
        ) : (
          matters.map((matter) => {
            const dotClass =
              matter.state === 'running'
                ? 'is-green'
                : matter.state === 'waiting'
                  ? 'is-amber'
                  : 'is-muted';
            const stateLabel =
              matter.state === 'running'
                ? copy.stateRunning
                : matter.state === 'waiting'
                  ? copy.stateWaiting
                  : copy.stateIdle;

            return (
              <div
                key={matter.matterId}
                className="pier-cap-tray-row"
                data-testid={`captain-running-row-${matter.matterId}`}
              >
                <div className="pier-cap-tray-row-main">
                  <div className="pier-cap-tray-row-title">
                    <span className={`pier-cap-dot ${dotClass}`} />
                    <span className="pier-cap-tray-title-text">{matter.title}</span>
                    <span className="pier-cap-tray-pill">{stateLabel}</span>
                  </div>
                  {matter.summary ? (
                    <div className="pier-cap-tray-row-sub">{cleanMarkdownText(matter.summary)}</div>
                  ) : null}
                </div>
                {matter.coordinatorSessionId ? (
                  <button
                    type="button"
                    className="pier-cap-link-quiet"
                    data-testid={`captain-running-preview-${matter.matterId}`}
                    onClick={() => onPreviewSession(matter.coordinatorSessionId!)}
                  >
                    {copy.viewOriginalSession}
                  </button>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

export interface DigestTrayPanelProps {
  digest: CaptainBootstrapDigest;
  copy: CaptainCopy;
  onCollapse: () => void;
  onPreviewSession: (sessionId: string) => void;
}

export function DigestTrayPanel({
  digest,
  copy,
  onCollapse,
  onPreviewSession,
}: DigestTrayPanelProps) {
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
          <span className="pier-cap-panel-source">{copy.digestHeading(digest.entries.length)}</span>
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
      </div>
    </section>
  );
}
