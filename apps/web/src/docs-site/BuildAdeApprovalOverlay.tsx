import { useEffect, useRef } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { MorphSessionItem } from './build-ade-data.ts';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function BuildAdeApprovalOverlay({
  session,
  locale,
  isEn,
  outcome,
  onApprove,
  onFollowUp,
  onReset,
  onClose,
}: {
  session: MorphSessionItem;
  locale: UiLocale;
  isEn: boolean;
  outcome: 'pending' | 'approved' | 'followed-up';
  onApprove: () => void;
  onFollowUp: () => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const card = cardRef.current;
    const focusables = () =>
      Array.from(card?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? []);
    focusables()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !card?.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !card?.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const detail = session.approvalDetail;
  if (!detail) return null;

  return (
    <div
      className="ade-overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? 'PierSessionOverlay approval preview' : '原生审批浮层演示'}
      data-testid="ade-kb-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ade-overlay-card" ref={cardRef}>
        <div className="ade-overlay-head">
          <div>
            <span className="ade-overlay-tag">&lt;PierSessionOverlay /&gt;</span>
            <h4>{session.title[locale]}</h4>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={isEn ? 'Close overlay' : '关闭浮层'}
            data-testid="ade-kb-overlay-close"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        <p className="ade-overlay-diff">{detail.diffSummary[locale]}</p>
        <pre className="ade-overlay-cmd">
          <code>$ {detail.command}</code>
        </pre>
        {outcome !== 'pending' ? (
          <div className="ade-overlay-result" data-testid="ade-kb-overlay-result">
            <Icon name="check" size={14} />
            <span>
              {outcome === 'approved' ? detail.approvedReply[locale] : detail.followUpReply[locale]}
            </span>
          </div>
        ) : (
          <p className="ade-overlay-hint">
            {isEn ? 'Optional follow-up: ' : '可附带一句追问：'}“{detail.promptHint[locale]}”
          </p>
        )}
        <div className="ade-overlay-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="ade-kb-overlay-approve"
            onClick={onApprove}
          >
            {isEn ? 'Approve & Resume' : '批准并继续执行'}
          </button>
          <button
            type="button"
            className="btn"
            data-testid="ade-kb-overlay-followup"
            onClick={onFollowUp}
          >
            {isEn ? 'Approve with Follow-up' : '带追问一起放行'}
          </button>
          {outcome !== 'pending' && (
            <button
              type="button"
              className="quiet-link-btn"
              data-testid="ade-kb-overlay-reset"
              onClick={onReset}
            >
              {isEn ? 'Reset demo' : '重置演示'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
