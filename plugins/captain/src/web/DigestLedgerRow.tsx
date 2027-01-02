import type { KeyboardEvent } from 'react';
import { cleanMarkdownText } from '../markdown-text.ts';
import type { CaptainBootstrapDigestEntry } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';
import { LinkedText } from './LinkedText.tsx';

export interface DigestLedgerRowProps {
  entry: CaptainBootstrapDigestEntry;
  copy: CaptainCopy;
  expanded: boolean;
  onToggleExpand: (id: string) => void;
  onPreviewSession: (sessionId: string) => void;
}

export function formatDigestLocalTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '--:--';
  const dt = new Date(ms);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function DigestLedgerRow({
  entry,
  copy,
  expanded,
  onToggleExpand,
  onPreviewSession,
}: DigestLedgerRowProps) {
  const actor = entry.actor ?? 'auto';
  const action = entry.action ?? (entry.kind === 'completed' ? 'completed' : 'progress');
  const badgeText = copy.digestBadgeLabel(actor, action);
  const timeText = formatDigestLocalTime(entry.createdAt);
  const sourceTitle = entry.matterTitle || entry.title;
  const rawOutcome = entry.outcome?.trim() || entry.summary;
  const previewOutcome = cleanMarkdownText(rawOutcome) || rawOutcome;
  const rawBasis = entry.basis?.trim() || '';
  const previewBasis = rawBasis ? cleanMarkdownText(rawBasis) || rawBasis : '';

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onToggleExpand(entry.id);
    }
  };

  return (
    <div
      className={`pier-cap-ledger-row ${expanded ? 'is-expanded' : ''}`}
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      aria-label={`${timeText} ${badgeText} ${sourceTitle}`}
      data-testid="captain-digest-entry"
      data-entry-id={entry.id}
      data-entry-kind={entry.kind}
      data-entry-actor={actor}
      data-entry-action={action}
      onClick={() => onToggleExpand(entry.id)}
      onKeyDown={handleKeyDown}
    >
      <div className="pier-cap-ledger-top">
        <span className="pier-cap-ledger-time" data-testid="captain-digest-entry-time">
          {timeText}
        </span>
        <span
          className={`pier-cap-ledger-badge is-actor-${actor}`}
          data-testid="captain-digest-entry-badge"
          data-actor={actor}
          data-action={action}
        >
          {badgeText}
        </span>
        <span className="pier-cap-ledger-source" title={sourceTitle}>
          {sourceTitle}
        </span>
        <span
          className="pier-cap-ledger-chevron"
          aria-hidden="true"
          title={expanded ? copy.digestCollapseRow : copy.digestExpandRow}
        >
          {expanded ? '▾' : '▸'}
        </span>
      </div>

      {!expanded ? (
        <div className="pier-cap-ledger-collapsed" data-testid="captain-digest-collapsed">
          <div className="pier-cap-ledger-outcome-preview">{previewOutcome}</div>
          {previewBasis ? (
            <div className="pier-cap-ledger-basis-preview">
              <span className="pier-cap-ledger-basis-prefix">{copy.digestBasisInlinePrefix}</span>
              <span>{previewBasis}</span>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          className="pier-cap-ledger-detail"
          data-testid="captain-digest-detail"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="pier-cap-ledger-detail-block" data-testid="captain-digest-detail-outcome">
            <div className="pier-cap-ledger-detail-label">{copy.digestDetailOutcomeLabel}</div>
            <div className="pier-cap-ledger-detail-text">
              <LinkedText text={rawOutcome} />
            </div>
          </div>

          {rawBasis ? (
            <div className="pier-cap-ledger-detail-block" data-testid="captain-digest-detail-basis">
              <div className="pier-cap-ledger-detail-label">{copy.digestDetailBasisLabel}</div>
              <div className="pier-cap-ledger-detail-text is-secondary">
                <LinkedText text={rawBasis} />
              </div>
            </div>
          ) : null}

          {entry.sessionId ? (
            <div className="pier-cap-ledger-detail-foot">
              <button
                type="button"
                className="pier-cap-ledger-session-btn"
                data-testid={`captain-digest-preview-${entry.id}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onPreviewSession(entry.sessionId!);
                }}
              >
                {copy.digestViewOriginalSession}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
