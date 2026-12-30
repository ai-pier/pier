import { useState } from 'react';
import type { CaptainChoiceRecord } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';

export interface ChoicePillsProps {
  choice: CaptainChoiceRecord;
  copy: CaptainCopy;
  onResolve: (choice: CaptainChoiceRecord, optionId: string) => Promise<void>;
}

export function ChoicePills({ choice, copy, onResolve }: ChoicePillsProps) {
  const [busyOptionId, setBusyOptionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const heading =
    choice.reason === 'duplicate_in_progress'
      ? copy.choiceTitleDuplicate
      : copy.choiceTitleAmbiguous;

  const handleSelect = async (optionId: string) => {
    if (busyOptionId !== null) return;
    setBusyOptionId(optionId);
    setError(null);
    try {
      await onResolve(choice, optionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusyOptionId(null);
    }
  };

  return (
    <div
      className="pier-cap-choice-card"
      data-testid="captain-choice-card"
      data-choice-id={choice.id}
    >
      <div className="pier-cap-choice-title">{heading}</div>
      <div className="pier-cap-choice-pills">
        {choice.options.map((opt) => {
          const isBusy = busyOptionId === opt.optionId;
          return (
            <button
              key={opt.optionId}
              type="button"
              className={`pier-cap-choice-pill ${opt.kind === 'cancel' ? 'is-muted' : ''}`}
              data-testid={`captain-choice-option-${opt.optionId}`}
              disabled={busyOptionId !== null}
              onClick={() => void handleSelect(opt.optionId)}
            >
              {isBusy ? copy.choiceConfirming : opt.label}
            </button>
          );
        })}
      </div>
      {error ? (
        <div className="pier-cap-inline-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
