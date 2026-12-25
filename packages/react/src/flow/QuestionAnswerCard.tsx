import type { Presentation } from '@ai-pier/core';

type QuestionsPresentation = Extract<Presentation, { kind: 'questions' }>;

export interface QuestionAnswerCardProps {
  presentation: QuestionsPresentation;
  isEn?: boolean;
}

function QuestionSquareIcon() {
  return (
    <svg
      aria-hidden="true"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="M9.4 9.5a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.2-2.6 3.6" />
      <circle cx="12" cy="17.2" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function QuestionAnswerCard({ presentation, isEn = false }: QuestionAnswerCardProps) {
  const { items, status } = presentation;
  const count = items.length;
  const skippedAll =
    status === 'skipped' ||
    (count > 0 && items.every((item) => item.skipped || item.answers.length === 0));
  const heading = isEn ? (count === 1 ? '1 question' : `${count} questions`) : `${count} 个问题`;

  return (
    <section
      className="flow-qa-card"
      data-testid="question-answer-card"
      data-status={skippedAll ? 'skipped' : 'answered'}
      aria-label={heading}
    >
      <header className="flow-qa-head">
        <span className="flow-qa-icon" aria-hidden="true">
          <QuestionSquareIcon />
        </span>
        <span className="flow-qa-heading">{heading}</span>
        {skippedAll && (
          <span className="flow-qa-status" data-status="skipped">
            {isEn ? 'Skipped' : '已跳过'}
          </span>
        )}
      </header>
      {count > 0 && (
        <ol className="flow-qa-list">
          {items.map((item, index) => {
            const isItemSkipped = item.skipped || item.answers.length === 0;
            const writeInLabel = isEn ? '(write-in)' : '（自填）';
            return (
              <li key={index} className="flow-qa-item">
                <div className="flow-qa-question">{item.question}</div>
                {isItemSkipped ? (
                  <p className="flow-qa-answer is-skipped">{isEn ? 'Skipped' : '已跳过'}</p>
                ) : item.answers.length === 1 ? (
                  <p className="flow-qa-answer">
                    <span>{item.answers[0]}</span>
                    {item.writeIn && <span className="flow-qa-writein"> {writeInLabel}</span>}
                  </p>
                ) : (
                  <ul className="flow-qa-answers-multi">
                    {item.answers.map((answer, answerIndex) => (
                      <li key={answerIndex}>
                        <span>{answer}</span>
                        {item.writeIn && answerIndex === item.answers.length - 1 && (
                          <span className="flow-qa-writein"> {writeInLabel}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
