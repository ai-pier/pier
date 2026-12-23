import { useState } from 'react';
import { Icon } from '../../Icon.tsx';
import type { UiLocale } from '../../i18n.tsx';
import {
  applyOverviewSentence,
  decideOverviewCard,
  findOverviewOption,
  OVERVIEW_CARDS,
  OVERVIEW_COPY,
  overviewDecidedText,
  overviewDoneText,
  overviewHintText,
  overviewPendingLabel,
  pendingOverviewCount,
  type OverviewDecisions,
} from '../live-workbench-overview-data.ts';

export function OverviewHint({
  locale,
  pending,
  placement,
  onOpen,
}: {
  readonly locale: UiLocale;
  readonly pending: number;
  readonly placement: string;
  readonly onOpen: () => void;
}) {
  return (
    <div
      className={`ov-hint is-${placement}`}
      data-testid={`ov-hint-${placement}`}
      role="status"
      aria-live="polite"
    >
      <span className="ov-hint-dot" aria-hidden="true" />
      <span className="ov-hint-text">{overviewHintText(locale, pending)}</span>
      <button
        type="button"
        className="ov-hint-btn"
        data-testid={`ov-open-btn-${placement}`}
        onClick={onOpen}
      >
        {OVERVIEW_COPY.openButton[locale]}
      </button>
    </div>
  );
}

export interface OverviewDecisionBoardProps {
  readonly locale: UiLocale;
  readonly decisions: OverviewDecisions;
  readonly onDecisionsChange: (next: OverviewDecisions) => void;
  readonly onReplay: () => void;
  readonly onRestore: () => void;
}

export function OverviewDecisionBoard({
  locale,
  decisions,
  onDecisionsChange,
  onReplay,
  onRestore,
}: OverviewDecisionBoardProps) {
  const [draft, setDraft] = useState('');
  const [unmatched, setUnmatched] = useState(false);
  const pending = pendingOverviewCount(decisions);
  const allClear = pending === 0;

  const submitSentence = () => {
    const next = applyOverviewSentence(decisions, draft);
    if (!next) {
      setUnmatched(true);
      return;
    }
    setUnmatched(false);
    setDraft('');
    onDecisionsChange(next);
  };

  return (
    <section
      className="ov-board"
      data-testid="ov-board"
      data-pending={pending}
      aria-label={OVERVIEW_COPY.title[locale]}
    >
      <header className="ov-board-head">
        <div className="ov-board-title">
          <Icon name="layers" size={14} />
          <strong>{OVERVIEW_COPY.title[locale]}</strong>
          <span
            className={'ov-count-pill' + (allClear ? ' is-clear' : '')}
            data-testid="ov-pending-pill"
          >
            {allClear ? OVERVIEW_COPY.synced[locale] : overviewPendingLabel(locale, pending)}
          </span>
        </div>
        <button
          type="button"
          className="ov-ghost-btn"
          data-testid="ov-restore-btn"
          onClick={onRestore}
        >
          {OVERVIEW_COPY.restoreButton[locale]}
        </button>
      </header>

      {allClear ? (
        <div className="ov-done" role="status" data-testid="ov-done">
          <span className="ov-done-icon" aria-hidden="true">
            <Icon name="check" size={16} />
          </span>
          <strong>{overviewDoneText(locale)}</strong>
          <button
            type="button"
            className="ov-ghost-btn"
            data-testid="ov-replay-btn"
            onClick={() => {
              setDraft('');
              setUnmatched(false);
              onReplay();
            }}
          >
            <Icon name="refresh" size={12} />
            <span>{OVERVIEW_COPY.replay[locale]}</span>
          </button>
        </div>
      ) : (
        <div className="ov-cards">
          {OVERVIEW_CARDS.map((card) => {
            const decided = findOverviewOption(card.matterId, decisions[card.matterId]);
            return (
              <article
                key={card.matterId}
                className={'ov-card' + (decided ? ' is-decided' : '')}
                data-testid={`ov-card-${card.matterId}`}
                data-decided={decided ? decided.id : ''}
              >
                <span className="ov-card-matter">{card.matterTitle[locale]}</span>
                <strong className="ov-card-question">{card.question[locale]}</strong>
                {decided ? (
                  <span className="ov-card-decided" data-testid={`ov-decided-${card.matterId}`}>
                    <Icon name="check" size={12} />
                    <span>{overviewDecidedText(locale, decided.label[locale])}</span>
                  </span>
                ) : (
                  <>
                    <span className="ov-card-context">{card.context[locale]}</span>
                    <div className="ov-chip-row">
                      {card.options.map((option) => (
                        <button
                          key={option.id}
                          type="button"
                          className="ov-chip"
                          data-testid={`ov-chip-${card.matterId}-${option.id}`}
                          onClick={() =>
                            onDecisionsChange(
                              decideOverviewCard(decisions, card.matterId, option.id),
                            )
                          }
                        >
                          {option.label[locale]}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}

      {!allClear && (
        <form
          className="ov-batch"
          data-testid="ov-batch"
          onSubmit={(event) => {
            event.preventDefault();
            submitSentence();
          }}
        >
          <button
            type="button"
            className="ov-batch-prefill"
            data-testid="ov-batch-prefill"
            onClick={() => {
              setUnmatched(false);
              setDraft(OVERVIEW_COPY.prefillSentence[locale]);
            }}
          >
            <Icon name="sparkles" size={12} />
            <span>{OVERVIEW_COPY.prefillButton[locale]}</span>
          </button>
          <input
            type="text"
            className="ov-batch-input"
            data-testid="ov-batch-input"
            aria-label={OVERVIEW_COPY.batchPlaceholder[locale]}
            placeholder={OVERVIEW_COPY.batchPlaceholder[locale]}
            value={draft}
            onChange={(event) => {
              setUnmatched(false);
              setDraft(event.target.value);
            }}
          />
          <button
            type="submit"
            className="ov-batch-send"
            data-testid="ov-batch-send"
            disabled={!draft.trim()}
          >
            {OVERVIEW_COPY.batchSend[locale]}
          </button>
        </form>
      )}
      {unmatched && !allClear && (
        <p className="ov-batch-note" role="status" data-testid="ov-batch-unmatched">
          {OVERVIEW_COPY.batchUnmatched[locale]}
        </p>
      )}

      <p className="ov-quote" data-testid="ov-quote">
        {OVERVIEW_COPY.quote[locale]}
      </p>
    </section>
  );
}
