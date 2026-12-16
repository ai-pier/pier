import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PendingQuestion, Question, QuestionResponse } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import {
  buildQuestionAnswers,
  isQuestionStepReady,
  type QuestionDraft,
} from '../composer/headless.ts';
import { formatError, makeUuid, type PierLocale } from './shared.ts';

export type PierQuestionCardClient = Pick<PierClient, 'answerQuestion'>;

export interface PierQuestionCardProps {
  /** Single pending question request to answer. */
  request?: PendingQuestion;
  /** Optional queue of pending question requests; blocking requests are prioritized. */
  requests?: readonly PendingQuestion[];
  /** Target session ID (required when submitting via `client`). */
  sessionId?: string;
  /** Pre-configured PierClient (or compatible object with `answerQuestion`). */
  client?: PierQuestionCardClient;
  /** Optional custom submit handler (takes precedence over `client.answerQuestion`). */
  onSubmit?: (response: QuestionResponse, request: PendingQuestion) => void | Promise<unknown>;
  /** Fired when a request with `skip: 'local'` is skipped locally. */
  onLocalSkip?: (request: PendingQuestion) => void;
  /** Fired after a response is successfully submitted or skipped. */
  onAnswered?: (response: QuestionResponse, request: PendingQuestion) => void;
  /** Fired when submission fails. */
  onError?: (error: Error) => void;
  /** Disable all interactions (e.g. while connection is stale). */
  disabled?: boolean;
  /** Allow collapsing the card into a compact reopen pill (default `true`). */
  collapsible?: boolean;
  /** Initial expanded state when collapsible (default `true`). */
  defaultExpanded?: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** When mounted inside another `[data-pier-ui]` surface (e.g. `PierSessionEmbed`), inherit its theme variables. */
  embedded?: boolean;
  className?: string;
}

function QuestionIcon() {
  return (
    <svg
      className="pier-q-icon"
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M6.2 6.1a1.9 1.9 0 0 1 3.6.7c0 1.2-1.8 1.4-1.8 2.6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11.7" r="0.85" fill="currentColor" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      className="pier-q-check"
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.5 8.5 6.6 11.5 12.6 4.8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg
      className="pier-q-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M11.4 2.5a1.5 1.5 0 0 1 2.1 2.1l-7.7 7.7-2.8.7.7-2.8 7.7-7.7Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg
      className="pier-q-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M6 3.5 10.5 8 6 12.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface QuestionFormProps {
  request: PendingQuestion;
  remaining: number;
  sessionId?: string;
  client?: PierQuestionCardClient;
  onSubmit?: PierQuestionCardProps['onSubmit'];
  onLocalSkip?: PierQuestionCardProps['onLocalSkip'];
  onError?: PierQuestionCardProps['onError'];
  disabled: boolean;
  collapsible: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onFinish: (response: QuestionResponse, message: string) => void;
  locale: PierLocale;
  embedded: boolean;
  className?: string;
}

function QuestionCardForm({
  request,
  remaining,
  sessionId,
  client,
  onSubmit,
  onLocalSkip,
  onError,
  disabled,
  collapsible,
  expanded,
  onToggleExpand,
  onFinish,
  locale,
  embedded,
  className,
}: QuestionFormProps) {
  const isEn = locale === 'en';
  const { key, questions, skip } = request;
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() =>
    questions.map(() => ({ selected: [], text: '' })),
  );
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const requestIdRef = useRef<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const safeIndex = Math.min(index, Math.max(0, questions.length - 1));
  const question: Question | undefined = questions[safeIndex];
  const currentDraft: QuestionDraft = drafts[safeIndex] ?? { selected: [], text: '' };
  const last = safeIndex === questions.length - 1;
  const ready = isQuestionStepReady(questions, drafts, safeIndex);
  const locked = disabled || submitting;

  const updateCurrentDraft = useCallback(
    (selected: string[], text: string) => {
      requestIdRef.current = null;
      setFailure('');
      setDrafts((prev) => prev.map((draft, i) => (i === safeIndex ? { selected, text } : draft)));
    },
    [safeIndex],
  );

  const chooseOption = useCallback(
    (value: string) => {
      if (!question || locked) return;
      if (!question.multiple) {
        updateCurrentDraft([value], '');
        return;
      }
      const nextSelected = currentDraft.selected.includes(value)
        ? currentDraft.selected.filter((item) => item !== value)
        : [...currentDraft.selected, value];
      updateCurrentDraft(nextSelected, currentDraft.text);
    },
    [question, locked, currentDraft.selected, currentDraft.text, updateCurrentDraft],
  );

  const submitAction = useCallback(
    async (action: 'submit' | 'skip') => {
      if (locked || !question) return;
      if (action === 'skip' && skip === 'local') {
        const response: QuestionResponse = { key, action: 'skip' };
        onLocalSkip?.(request);
        onFinish(response, isEn ? 'Skipped in this view' : '已在当前视图跳过问题');
        return;
      }
      if (action === 'submit') {
        if (!ready) return;
        if (!last) {
          setIndex(safeIndex + 1);
          return;
        }
      }

      const response: QuestionResponse =
        action === 'skip'
          ? { key, action: 'skip' }
          : { key, action: 'submit', answers: buildQuestionAnswers(questions, drafts) };

      if (response.action === 'submit' && Object.keys(response.answers).length === 0) {
        return;
      }

      if (!onSubmit && !(client && sessionId)) {
        const err = new Error(
          isEn ? 'Question submission handler is not configured.' : '未配置提问提交接口。',
        );
        setFailure(err.message);
        onError?.(err);
        return;
      }

      const requestId = requestIdRef.current ?? makeUuid();
      requestIdRef.current = requestId;
      setSubmitting(true);
      setFailure('');
      try {
        if (onSubmit) {
          await onSubmit(response, request);
        } else if (client && sessionId) {
          await client.answerQuestion(sessionId, response, requestId);
        }
        requestIdRef.current = null;
        onFinish(
          response,
          action === 'skip'
            ? isEn
              ? 'Question skipped'
              : '已跳过问题'
            : isEn
              ? 'Answer submitted'
              : '已发送答复',
        );
      } catch (cause) {
        if (cause instanceof PierClientError && cause.code === 'question_stale') {
          requestIdRef.current = null;
          onFinish(
            response,
            cause.message || (isEn ? 'Question already answered' : '问题已在其他客户端回答'),
          );
          return;
        }
        if (
          cause instanceof PierClientError &&
          cause.code !== 'delivery_unknown' &&
          cause.code !== 'http_error'
        ) {
          requestIdRef.current = null;
        }
        const message = formatError(
          cause,
          isEn ? 'Failed to submit answer' : '提交答复失败，请重试',
        );
        const err = cause instanceof Error ? cause : new Error(message);
        setFailure(message);
        onError?.(err);
      } finally {
        setSubmitting(false);
      }
    },
    [
      locked,
      question,
      skip,
      key,
      request,
      onLocalSkip,
      onFinish,
      isEn,
      ready,
      last,
      safeIndex,
      questions,
      drafts,
      onSubmit,
      client,
      sessionId,
      onError,
    ],
  );

  if (!question) return null;

  const uiAttrs = embedded
    ? { 'data-pier-primitive': 'question-card' as const }
    : { 'data-pier-ui': '' as const, 'data-pier-primitive': 'question-card' as const };

  if (collapsible && !expanded) {
    return (
      <button
        {...uiAttrs}
        type="button"
        className={className ? `pier-question-reopen ${className}` : 'pier-question-reopen'}
        data-testid="pier-question-reopen"
        aria-label={isEn ? 'Expand question' : '展开问题'}
        onClick={onToggleExpand}
      >
        <QuestionIcon />
        <span className="pier-question-reopen-title">{question.title}</span>
        {remaining > 0 && (
          <span className="pier-pill">{isEn ? `+${remaining}` : `另有 ${remaining} 组`}</span>
        )}
        <ChevronRightIcon />
      </button>
    );
  }

  return (
    <form
      {...uiAttrs}
      ref={formRef}
      className={className ? `pier-question-card ${className}` : 'pier-question-card'}
      aria-label={isEn ? 'Question' : '原生提问'}
      data-testid="pier-question-card"
      data-question-key={key}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === 'Escape' && collapsible) {
          e.preventDefault();
          e.stopPropagation();
          onToggleExpand();
          return;
        }
        if (
          !locked &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !(e.target instanceof HTMLTextAreaElement) &&
          !(e.target instanceof HTMLInputElement) &&
          /^[1-9]$/.test(e.key)
        ) {
          const opt = question.options?.[Number(e.key) - 1];
          if (opt) {
            e.preventDefault();
            chooseOption(opt.value);
          }
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void submitAction('submit');
      }}
    >
      <div className="pier-question-head">
        <div className="pier-question-head-meta">
          <QuestionIcon />
          <span className="pier-question-head-label">
            {isEn ? 'Question' : '提问'}
            {questions.length > 1 ? ` ${safeIndex + 1} / ${questions.length}` : ''}
            {question.multiple ? (isEn ? ' · Multi-select' : ' · 可多选') : ''}
            {questions.length > 1 && question.required === false
              ? isEn
                ? ' · Optional'
                : ' · 选填'
              : ''}
            {remaining > 0 ? (isEn ? ` · ${remaining} more` : ` · 另有 ${remaining} 组待答`) : ''}
          </span>
          {request.blocking && (
            <span className="pier-tag is-warning">{isEn ? 'Action needed' : '需要答复'}</span>
          )}
        </div>
        {collapsible && (
          <button
            type="button"
            className="pier-icon-btn"
            data-testid="pier-question-collapse"
            aria-label={isEn ? 'Collapse question' : '收起问题'}
            title={isEn ? 'Collapse' : '收起'}
            onClick={onToggleExpand}
          >
            ×
          </button>
        )}
      </div>

      <div className="pier-question-body" key={question.id}>
        <strong className="pier-question-title" aria-live="polite">
          {question.title}
        </strong>
        {!!question.options?.length && (
          <div className="pier-question-options" role="group" aria-label={question.title}>
            {question.options.map((opt, i) => {
              const isSelected = currentDraft.selected.includes(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  className={'pier-question-option' + (isSelected ? ' is-selected' : '')}
                  data-testid="pier-question-option"
                  data-option-value={opt.value}
                  aria-pressed={isSelected}
                  aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                  disabled={locked}
                  onClick={() => chooseOption(opt.value)}
                >
                  <kbd className="pier-question-kbd" aria-hidden="true">
                    {i + 1}
                  </kbd>
                  <span className="pier-question-option-copy">
                    <span className="pier-question-option-label">{opt.label}</span>
                    {opt.description && (
                      <small className="pier-question-option-desc">{opt.description}</small>
                    )}
                  </span>
                  {isSelected && <CheckIcon />}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {failure && (
        <div role="alert" className="pier-alert is-danger" data-testid="pier-question-error">
          {failure}
        </div>
      )}

      <div className="pier-question-actions">
        {question.allowCustom && (
          <label className="pier-question-custom">
            <PencilIcon />
            <textarea
              className="pier-question-custom-input"
              data-testid="pier-question-custom-input"
              aria-label={isEn ? 'Custom answer' : '自行撰写回复'}
              placeholder={
                question.options?.length
                  ? isEn
                    ? 'Or write a custom answer…'
                    : '或自行输入答复…'
                  : isEn
                    ? 'Write your answer…'
                    : '输入答复内容…'
              }
              disabled={locked}
              value={currentDraft.text}
              rows={1}
              maxLength={64000}
              onChange={(e) =>
                updateCurrentDraft(question.multiple ? currentDraft.selected : [], e.target.value)
              }
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229 &&
                  (e.ctrlKey ||
                    e.metaKey ||
                    (typeof matchMedia === 'function' && matchMedia('(pointer:fine)').matches))
                ) {
                  e.preventDefault();
                  void submitAction('submit');
                }
              }}
            />
          </label>
        )}

        <div className="pier-question-buttons">
          {safeIndex > 0 && (
            <button
              type="button"
              className="pier-btn"
              data-testid="pier-question-prev"
              disabled={locked}
              onClick={() => setIndex(safeIndex - 1)}
            >
              {isEn ? 'Back' : '上一题'}
            </button>
          )}
          {skip !== 'none' && (
            <button
              type="button"
              className="pier-btn"
              data-testid="pier-question-skip"
              disabled={locked}
              onClick={() => void submitAction('skip')}
            >
              {questions.length > 1 ? (isEn ? 'Skip all' : '跳过全部') : isEn ? 'Skip' : '跳过'}
            </button>
          )}
          <button
            type="submit"
            className="pier-btn is-primary"
            data-testid="pier-question-submit"
            disabled={locked || !ready}
          >
            {last
              ? submitting
                ? isEn
                  ? 'Submitting…'
                  : '提交中…'
                : isEn
                  ? 'Submit'
                  : '提交答复'
              : isEn
                ? 'Next'
                : '下一题'}
          </button>
        </div>
      </div>
    </form>
  );
}

export function PierQuestionCard({
  request,
  requests,
  sessionId,
  client,
  onSubmit,
  onLocalSkip,
  onAnswered,
  onError,
  disabled = false,
  collapsible = true,
  defaultExpanded = true,
  locale = 'zh',
  embedded = false,
  className,
}: PierQuestionCardProps) {
  const [completedKeys, setCompletedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [foldedKey, setFoldedKey] = useState<string | undefined>(undefined);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<string>('');

  useEffect(() => {
    setCompletedKeys(new Set());
    setFoldedKey(undefined);
    setExpandedKeys(new Set());
    setNotice('');
  }, [sessionId]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const allRequests = useMemo(() => {
    if (requests) return requests;
    return request ? [request] : [];
  }, [requests, request]);

  useEffect(() => {
    setCompletedKeys((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(allRequests.map((item) => item.key));
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (present.has(k)) next.add(k);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [allRequests]);

  const queue = useMemo(
    () => allRequests.filter((item) => item.questions.length > 0 && !completedKeys.has(item.key)),
    [allRequests, completedKeys],
  );

  const activeRequest = useMemo(() => queue.find((item) => item.blocking) ?? queue[0], [queue]);

  const expanded = useMemo(() => {
    if (!activeRequest) return false;
    if (!collapsible) return true;
    if (defaultExpanded) return foldedKey !== activeRequest.key;
    return expandedKeys.has(activeRequest.key);
  }, [activeRequest, collapsible, defaultExpanded, foldedKey, expandedKeys]);

  const handleToggle = useCallback(() => {
    if (!activeRequest || !collapsible) return;
    if (defaultExpanded) {
      setFoldedKey((prev) => (prev === activeRequest.key ? undefined : activeRequest.key));
    } else {
      setExpandedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(activeRequest.key)) next.delete(activeRequest.key);
        else next.add(activeRequest.key);
        return next;
      });
    }
  }, [activeRequest, collapsible, defaultExpanded]);

  const handleFinish = useCallback(
    (response: QuestionResponse, message: string) => {
      if (!activeRequest) return;
      setCompletedKeys((prev) => {
        const next = new Set(prev);
        next.add(activeRequest.key);
        return next;
      });
      setNotice(message);
      onAnswered?.(response, activeRequest);
    },
    [activeRequest, onAnswered],
  );

  if (activeRequest) {
    return (
      <QuestionCardForm
        key={`${sessionId ?? ''}:${activeRequest.key}`}
        request={activeRequest}
        remaining={Math.max(0, queue.length - 1)}
        sessionId={sessionId}
        client={client}
        onSubmit={onSubmit}
        onLocalSkip={onLocalSkip}
        onError={onError}
        disabled={disabled}
        collapsible={collapsible}
        expanded={expanded}
        onToggleExpand={handleToggle}
        onFinish={handleFinish}
        locale={locale}
        embedded={embedded}
        className={className}
      />
    );
  }

  if (notice) {
    const uiAttrs = embedded
      ? { 'data-pier-primitive': 'question-card' as const }
      : { 'data-pier-ui': '' as const, 'data-pier-primitive': 'question-card' as const };
    return (
      <div
        {...uiAttrs}
        className={className ? `pier-question-notice ${className}` : 'pier-question-notice'}
        role="status"
        data-testid="pier-question-notice"
      >
        {notice}
      </div>
    );
  }

  return null;
}
