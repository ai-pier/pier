import { useEffect, useMemo, useState } from 'react';
import { cleanMarkdownPreservingLinks } from '../markdown-text.ts';
import type { CaptainDecisionCard, CaptainDecisionOption } from '../model.ts';
import { getDecisionSourceLabel, sortDecisionOptions } from './dock-state.ts';
import type { CaptainCopy } from './i18n.ts';
import { LinkedText } from './LinkedText.tsx';

export interface DecisionCardProps {
  card: CaptainDecisionCard;
  captainSessionId?: string;
  index: number;
  total: number;
  copy: CaptainCopy;
  onStep: (delta: -1 | 1) => void;
  onCollapse: () => void;
  onPreviewSession: (sessionId: string) => void;
  onLocateMessage?: (card: CaptainDecisionCard) => void;
  onChooseOption: (card: CaptainDecisionCard, option: CaptainDecisionOption) => Promise<void>;
  onDelegate: (card: CaptainDecisionCard) => Promise<void>;
  onLearnProgress: (card: CaptainDecisionCard) => Promise<void>;
  onDismiss?: (card: CaptainDecisionCard) => Promise<void>;
  onReplyInComposer: (card: CaptainDecisionCard) => void;
}

export function DecisionCard({
  card,
  captainSessionId,
  index,
  total,
  copy,
  onStep,
  onCollapse,
  onPreviewSession,
  onLocateMessage,
  onChooseOption,
  onDelegate,
  onLearnProgress,
  onDismiss,
  onReplyInComposer,
}: DecisionCardProps) {
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Reset evidence fold & transient error when switching decision pages.
  useEffect(() => {
    setEvidenceOpen(false);
    setError(null);
    setBusyKey(null);
  }, [card.id]);

  const orderedOptions = useMemo(() => sortDecisionOptions(card.options), [card.options]);
  const cleanQuestion = useMemo(() => cleanMarkdownPreservingLinks(card.question), [card.question]);
  const cleanReason = useMemo(
    () => (card.whyNeedsUser ? cleanMarkdownPreservingLinks(card.whyNeedsUser) : ''),
    [card.whyNeedsUser],
  );
  const cleanEvidence = useMemo(
    () => card.evidence.map((line) => cleanMarkdownPreservingLinks(line)).filter(Boolean),
    [card.evidence],
  );
  const sourceLabel = getDecisionSourceLabel(card);
  const isUrgent = card.severity === 'urgent';
  const severityLabel =
    card.severity === 'urgent'
      ? copy.severityUrgent
      : card.severity === 'attention'
        ? copy.severityAttention
        : copy.severityDecision;
  const isSelfCard = card.sourceKind === 'captain';
  const isL0 = card.sourceKind !== 'triage' && !isSelfCard;
  const canLocateMessage =
    isSelfCard &&
    Boolean(card.sourceMessageId || card.sourceTurnId) &&
    (!captainSessionId || card.sessionId === captainSessionId) &&
    typeof onLocateMessage === 'function';
  const showPreviewSession =
    !isSelfCard || (Boolean(captainSessionId) && card.sessionId !== captainSessionId);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyKey !== null) return;
    setBusyKey(key);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusyKey(null);
    }
  };

  return (
    <section
      className="pier-cap-dock-panel"
      aria-label={copy.capsuleDecisions}
      data-testid="captain-decision-panel"
      data-decision-id={card.id}
      data-source-kind={card.sourceKind}
    >
      <div className="pier-cap-panel-head">
        <div className="pier-cap-panel-head-left">
          <span
            className={`pier-cap-decision-tag ${isUrgent ? 'is-urgent' : ''}`}
            data-testid="captain-decision-severity"
          >
            {severityLabel}
          </span>
          <span
            className="pier-cap-panel-source"
            title={sourceLabel}
            data-testid="captain-decision-source"
          >
            {sourceLabel}
          </span>
        </div>

        <div className="pier-cap-panel-head-right">
          {canLocateMessage ? (
            <button
              type="button"
              className="pier-cap-link-quiet"
              data-testid="captain-decision-locate"
              onClick={() => onLocateMessage(card)}
            >
              {copy.locateMessage}
            </button>
          ) : showPreviewSession ? (
            <button
              type="button"
              className="pier-cap-link-quiet"
              data-testid="captain-decision-preview"
              onClick={() => onPreviewSession(card.sessionId)}
            >
              {copy.viewOriginalSession}
            </button>
          ) : null}

          {total > 1 ? (
            <span className="pier-cap-pager-pill" data-testid="captain-decision-pager">
              <button
                type="button"
                className="pier-cap-pager-btn"
                data-testid="captain-decision-prev"
                aria-label={copy.panelPrev}
                disabled={index <= 0}
                onClick={() => onStep(-1)}
              >
                ‹
              </button>
              <span data-testid="captain-decision-pager-text">
                {index + 1} / {total}
              </span>
              <button
                type="button"
                className="pier-cap-pager-btn"
                data-testid="captain-decision-next"
                aria-label={copy.panelNext}
                disabled={index >= total - 1}
                onClick={() => onStep(1)}
              >
                ›
              </button>
            </span>
          ) : null}

          <button
            type="button"
            className="pier-cap-pager-btn"
            data-testid="captain-decision-collapse"
            aria-label={copy.panelCollapse}
            title={copy.panelCollapse}
            onClick={onCollapse}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="pier-cap-decision-body">
        <div className="pier-cap-decision-question" data-testid="captain-decision-question">
          <LinkedText text={cleanQuestion} />
        </div>

        {cleanReason ? (
          <div className="pier-cap-decision-reason" data-testid="captain-decision-reason">
            <LinkedText text={cleanReason} />
          </div>
        ) : null}

        {cleanEvidence.length > 0 ? (
          <div
            className={`pier-cap-evidence-fold ${evidenceOpen ? 'is-open' : ''}`}
            data-testid="captain-evidence-fold"
          >
            <button
              type="button"
              className="pier-cap-evidence-toggle"
              data-testid="captain-evidence-toggle"
              aria-expanded={evidenceOpen}
              onClick={() => setEvidenceOpen((open) => !open)}
            >
              <span>{copy.evidenceTitle(cleanEvidence.length)}</span>
              <span aria-hidden="true">{evidenceOpen ? '▴' : '▾'}</span>
            </button>
            {evidenceOpen ? (
              <ul className="pier-cap-evidence-list" data-testid="captain-evidence-content">
                {cleanEvidence.map((line, idx) => (
                  <li key={`${card.id}-ev-${idx}`}>
                    <LinkedText text={line} />
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {orderedOptions.length > 0 ? (
          <div className="pier-cap-option-list" data-testid="captain-decision-options">
            {orderedOptions.map((opt) => {
              const actionKey = `opt:${opt.id}`;
              const isBusy = busyKey === actionKey;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`pier-cap-option-row ${opt.recommended ? 'is-recommended' : ''}`}
                  data-testid={`captain-decision-option-${opt.id}`}
                  data-recommended={opt.recommended ? 'true' : 'false'}
                  data-option-action={opt.action ?? 'reply'}
                  disabled={busyKey !== null}
                  onClick={() => void runAction(actionKey, () => onChooseOption(card, opt))}
                >
                  <span className="pier-cap-option-main">
                    <span className="pier-cap-option-title-line">
                      <span className="pier-cap-option-label">
                        {isBusy ? copy.submittingAction : opt.label}
                      </span>
                      {opt.recommended ? (
                        <span className="pier-cap-rec-tag" data-testid="captain-recommended-tag">
                          {copy.recommendedTag}
                        </span>
                      ) : null}
                    </span>
                    {opt.effect ? (
                      <span className="pier-cap-option-effect">{opt.effect}</span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {error ? (
          <div className="pier-cap-inline-error" role="alert" data-testid="captain-decision-error">
            {error}
          </div>
        ) : null}
      </div>

      <div className="pier-cap-decision-foot" data-testid="captain-decision-foot">
        <div className="pier-cap-foot-actions">
          <button
            type="button"
            className="pier-cap-mini-btn"
            data-testid="captain-reply-via-composer"
            disabled={busyKey !== null}
            onClick={() => onReplyInComposer(card)}
          >
            {isSelfCard ? copy.replyViaComposerCaptainBtn : copy.replyViaComposerBtn}
          </button>
          {isSelfCard ? (
            onDismiss ? (
              <button
                type="button"
                className="pier-cap-mini-btn"
                data-testid="captain-dismiss-btn"
                disabled={busyKey !== null}
                onClick={() => void runAction('dismiss', () => onDismiss(card))}
              >
                {busyKey === 'dismiss' ? copy.submittingAction : copy.dismissSelfCardBtn}
              </button>
            ) : null
          ) : (
            <>
              <button
                type="button"
                className="pier-cap-mini-btn"
                data-testid="captain-delegate-btn"
                disabled={busyKey !== null}
                onClick={() => void runAction('delegate', () => onDelegate(card))}
              >
                {busyKey === 'delegate' ? copy.submittingAction : copy.delegateToCaptainBtn}
              </button>
              <button
                type="button"
                className="pier-cap-mini-btn is-learn"
                data-testid="captain-learn-progress-btn"
                disabled={busyKey !== null}
                onClick={() => void runAction('learn', () => onLearnProgress(card))}
              >
                {busyKey === 'learn' ? copy.submittingAction : copy.learnProgressBtn}
              </button>
            </>
          )}
        </div>
        <span className="pier-cap-triage-note">
          {isSelfCard ? copy.triageNoteCaptain : isL0 ? copy.triageNoteL0 : copy.triageNoteL1}
        </span>
      </div>
    </section>
  );
}
