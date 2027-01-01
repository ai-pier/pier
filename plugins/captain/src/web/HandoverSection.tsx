import { useState } from 'react';
import type { CaptainInstance } from '../model.ts';
import type { HandoverCaptainApiResponse, HandoverCaptainRequest } from './api.ts';
import type { CaptainCopy } from './i18n.ts';

export interface HandoverSectionProps {
  copy: CaptainCopy;
  captain: CaptainInstance;
  busy: boolean;
  onHandoverCaptain: (input: HandoverCaptainRequest) => Promise<HandoverCaptainApiResponse>;
  onError: (message: string | null) => void;
  onBusyChange: (busy: boolean) => void;
  onComplete?: (result: HandoverCaptainApiResponse) => void;
}

export function HandoverSection({
  copy,
  captain,
  busy,
  onHandoverCaptain,
  onError,
  onBusyChange,
  onComplete,
}: HandoverSectionProps) {
  const [confirming, setConfirming] = useState(false);
  const [summary, setSummary] = useState('');
  const [force, setForce] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<string | null>(null);

  const handleConfirm = async () => {
    if (busy || submitting) return;
    setSubmitting(true);
    onBusyChange(true);
    onError(null);
    setLastResult(null);
    try {
      const trimmed = summary.trim();
      const result = await onHandoverCaptain({
        ...(trimmed && { summary: trimmed }),
        ...(force && { force: true }),
      });
      setSummary('');
      setForce(false);
      setConfirming(false);
      setLastResult(copy.toastCaptainHandedOver(result.toGeneration));
      onComplete?.(result);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
      onBusyChange(false);
    }
  };

  return (
    <section
      className="pier-cap-drawer-section pier-cap-handover-card"
      data-testid="captain-handover-section"
    >
      <div className="pier-cap-handover-head">
        <h4>{copy.drawerHandoverTitle}</h4>
        <span className="pier-cap-tray-pill" data-testid="captain-handover-gen-badge">
          {copy.drawerHandoverGenMeta(captain.generation, captain.agent, captain.model)}
        </span>
      </div>
      <p className="pier-cap-drawer-desc">{copy.drawerHandoverDesc}</p>

      {lastResult ? (
        <div
          className="pier-cap-handover-result"
          role="status"
          data-testid="captain-handover-result"
        >
          {lastResult}
        </div>
      ) : null}

      {!confirming ? (
        <div className="pier-cap-handover-actions">
          <button
            type="button"
            className="pier-cap-mini-btn"
            data-testid="captain-handover-trigger-btn"
            disabled={busy || submitting}
            onClick={() => {
              setLastResult(null);
              onError(null);
              setConfirming(true);
            }}
          >
            {copy.drawerHandoverBtn}
          </button>
        </div>
      ) : (
        <div className="pier-cap-handover-confirm" data-testid="captain-handover-confirm-box">
          <div className="pier-cap-handover-confirm-title">{copy.drawerHandoverConfirmTitle}</div>
          <p className="pier-cap-drawer-desc">{copy.drawerHandoverConfirmDesc}</p>
          <input
            type="text"
            className="pier-cap-handover-input"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            placeholder={copy.drawerHandoverSummaryPlaceholder}
            disabled={busy || submitting}
            data-testid="captain-handover-summary-input"
          />
          <label className="pier-cap-handover-force">
            <input
              type="checkbox"
              checked={force}
              onChange={(e) => setForce(e.target.checked)}
              disabled={busy || submitting}
              data-testid="captain-handover-force-checkbox"
            />
            <span>{copy.drawerHandoverForceLabel}</span>
          </label>
          <div className="pier-cap-handover-actions">
            <button
              type="button"
              className="pier-cap-primary-btn is-sm"
              data-testid="captain-handover-confirm-btn"
              disabled={busy || submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting ? copy.drawerHandoverRunning : copy.drawerHandoverConfirmBtn}
            </button>
            <button
              type="button"
              className="pier-cap-mini-btn"
              data-testid="captain-handover-cancel-btn"
              disabled={busy || submitting}
              onClick={() => {
                setConfirming(false);
                setForce(false);
              }}
            >
              {copy.drawerHandoverCancelBtn}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
