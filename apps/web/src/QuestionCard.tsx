import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PendingQuestion, QuestionResponse } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { problem } from './environment.ts';
import { Icon } from './Icon.tsx';
import { usePierKeys } from './pier-cache.ts';

function storageKey(id: string, request: PendingQuestion) {
  return 'ai-pier.question.' + JSON.stringify([id, request.key]);
}

interface Props {
  id: string;
  client: PierClient;
  stale: boolean;
  operationOptions: ReturnType<typeof createPierLifecycle>['operationOptions'];
  shortcutsActive?: boolean;
}

export function useQuestionCard(requests: PendingQuestion[] = [], props: Props) {
  const [folded, setFolded] = useState<string>();
  const [notice, setNotice] = useState<{ message: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  const queue = requests.filter(
    (r) => r.questions.length && sessionStorage.getItem(storageKey(props.id, r)) !== 'done',
  );
  const request = queue.find((r) => r.blocking) ?? queue[0];
  const expanded = !!request && folded !== request.key;
  return {
    expanded,
    panel: request ? (
      <QuestionCard
        {...props}
        key={storageKey(props.id, request)}
        request={request}
        remaining={queue.length - 1}
        expanded={expanded}
        toggle={() => setFolded(expanded ? request.key : undefined)}
        finish={(message) => {
          sessionStorage.setItem(storageKey(props.id, request), 'done');
          setNotice({ message });
        }}
      />
    ) : notice ? (
      <div className="question-note" role="status">
        {notice.message}
      </div>
    ) : null,
  };
}

function QuestionCard({
  id,
  request,
  remaining,
  client,
  operationOptions,
  stale,
  shortcutsActive = true,
  expanded,
  toggle,
  finish,
}: Props & {
  request: PendingQuestion;
  remaining: number;
  expanded: boolean;
  toggle(): void;
  finish(message: string): void;
}) {
  const { key, questions, skip } = request;
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState(() =>
    questions.map(() => ({ selected: [] as string[], text: '' })),
  );
  const card = useRef<HTMLFormElement>(null);
  const question = questions[index];
  const { selected, text } = drafts[index];
  const last = index === questions.length - 1;
  const ready =
    question.required === false
      ? !last || drafts.some((draft) => draft.selected.length || draft.text.trim())
      : !!selected.length || !!text.trim();
  const cache = useQueryClient();
  const keys = usePierKeys();
  const storage = storageKey(id, request);
  // Only the operation ID survives a reload. Never replay an answer after losing its receipt.
  const [checking, setChecking] = useState(() => sessionStorage.getItem(storage));
  const [failure, setFailure] = useState('');
  const recovery = useQuery({
    ...operationOptions(id, checking ?? ''),
    enabled: !!checking && !stale,
    refetchInterval: (q) => (q.state.data?.state === 'submitted' ? 1000 : false),
  });
  function resetAttempt(message = '', code?: string) {
    if (code === 'question_stale') finish(message);
    else {
      sessionStorage.removeItem(storage);
      setChecking(null);
      setFailure(message);
    }
  }
  const recorded = checking && recovery.data?.kind === 'question' ? recovery.data : undefined;
  const canVerify =
    !!checking &&
    !stale &&
    !recovery.isFetching &&
    (recorded?.state === 'unknown' ||
      (recovery.error instanceof PierClientError && recovery.error.code === 'operation_not_found'));
  useEffect(() => {
    if (recorded?.state === 'completed') finish('已提交答复');
    if (recorded?.state === 'failed')
      resetAttempt(recorded.error?.message ?? '提交失败', recorded.error?.code);
  }, [recorded]);
  const send = useMutation({
    mutationFn: ({ response, requestId }: { response: QuestionResponse; requestId: string }) =>
      client.answerQuestion(id, response, requestId),
    onSuccess: (_, { response }) =>
      finish(response.action === 'skip' ? '已跳过问题' : '已发送答复'),
    onError: (error, { requestId }) => {
      if (
        !(error instanceof PierClientError) ||
        error.code === 'delivery_unknown' ||
        error.code === 'http_error'
      )
        setChecking(requestId);
      else resetAttempt(problem(error), error.code);
    },
    onSettled: () => {
      void cache.invalidateQueries({ queryKey: keys.session(id) });
      void cache.invalidateQueries({ queryKey: keys.catalog });
    },
  });
  const locked = stale || send.isPending || !!checking;
  function submit(action: 'submit' | 'skip') {
    if (locked || sessionStorage.getItem(storage)) return;
    if (action === 'skip' && skip === 'local') return finish('已在当前标签页跳过问题');
    if (action === 'submit') {
      if (!ready) return;
      if (!last) return setIndex(index + 1);
    }
    const answers: Record<string, string[]> = Object.create(null);
    drafts.forEach(({ selected, text }, i) => {
      const { id, customId = id } = questions[i];
      if (selected.length) answers[id] = selected;
      if (text.trim()) answers[customId] = [...(answers[customId] ?? []), text.trim()];
    });
    const requestId = crypto.randomUUID();
    sessionStorage.setItem(storage, requestId);
    setFailure('');
    send.mutate({
      requestId,
      response: action === 'skip' ? { key, action } : { key, action, answers },
    });
  }
  function edit(selected: string[], text: string) {
    setDrafts(drafts.map((draft, i) => (i === index ? { selected, text } : draft)));
  }
  function choose(value: string) {
    if (!question.multiple) return edit([value], '');
    edit(
      selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value],
      text,
    );
  }
  useEffect(() => {
    if (!expanded) return;
    function shortcut(e: KeyboardEvent) {
      const form = card.current;
      if (!form || !form.getClientRects().length) return;
      if (
        e.isComposing ||
        e.keyCode === 229 ||
        e.defaultPrevented ||
        e.repeat ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        document.querySelector('dialog[open], [popover]:popover-open, details.head-menu[open]')
      )
        return;
      const openModal = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (openModal && !openModal.contains(form)) return;
      const ownComposer = form.closest('.composer');
      const targetNode = e.target instanceof Node ? e.target : null;
      const targetInsideCard = !!targetNode && form.contains(targetNode);
      const targetInsideOwnComposer = !!targetNode && !!ownComposer?.contains(targetNode);
      if (e.key === 'Escape') {
        if (e.target === document.body) {
          if (!shortcutsActive) return;
        } else if (!targetInsideCard && !targetInsideOwnComposer) {
          return;
        }
        e.preventDefault();
        toggle();
        return;
      }
      if (e.target === document.body) {
        if (!shortcutsActive) return;
      } else if (!targetInsideCard) {
        return;
      }
      if (e.target === document.body && e.key === 'Enter') {
        e.preventDefault();
        submit('submit');
      } else if (!locked && !(e.target instanceof HTMLTextAreaElement) && /^[1-9]$/.test(e.key)) {
        const option = question.options?.[Number(e.key) - 1];
        if (option) choose(option.value);
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  if (!expanded)
    return (
      <button type="button" className="btn question-reopen" onClick={toggle} aria-label="展开问题">
        <Icon name="question" />
        <span>{question.title}</span>
        <Icon name="chevronRight" size={14} />
      </button>
    );
  return (
    <form
      ref={card}
      className="question-card"
      aria-label="问题"
      data-testid="question-card"
      onSubmit={(e) => {
        e.preventDefault();
        submit('submit');
      }}
    >
      <div className="question-header">
        <Icon name="question" />
        问题{questions.length > 1 && ` ${index + 1} / ${questions.length}`}
        {question.multiple && ' · 可多选'}
        {questions.length > 1 && question.required === false && ' · 选填'}
        {remaining > 0 && ` · 另有 ${remaining} 组待答`}
        <button className="icon-button" type="button" aria-label="收起问题" onClick={toggle}>
          <Icon name="close" size={15} />
        </button>
      </div>
      <div className="question-body" key={question.id}>
        <strong aria-live="polite">{question.title}</strong>
        {question.options?.map(({ label, value, description }, i) => (
          <button
            type="button"
            className="question-option"
            key={value}
            aria-pressed={selected.includes(value)}
            aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
            disabled={locked}
            onClick={() => choose(value)}
          >
            <kbd aria-hidden="true">{i + 1}</kbd>
            <span>
              {label}
              {description && <small>{description}</small>}
            </span>
            {selected.includes(value) && <Icon name="check" />}
          </button>
        ))}
      </div>
      {(failure || checking) && (
        <div role="alert" className="problem">
          {checking
            ? recovery.error || recorded?.state === 'unknown'
              ? '未确认答复是否送达，请核对原会话。'
              : '正在核对送达状态…'
            : failure}
          {canVerify && (
            <button type="button" className="text-button" onClick={() => resetAttempt()}>
              已核对未送达，重新编辑
            </button>
          )}
        </div>
      )}
      <div className="question-actions">
        {question.allowCustom && (
          <label>
            <Icon name="pencil" size={15} />
            <textarea
              aria-label="自行撰写回复"
              placeholder={question.options?.length ? '或自行撰写回复' : '撰写回复'}
              disabled={locked}
              value={text}
              rows={1}
              maxLength={64000}
              onChange={(e) => edit(question.multiple ? selected : [], e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229 &&
                  (e.ctrlKey || e.metaKey || matchMedia('(pointer:fine)').matches)
                ) {
                  e.preventDefault();
                  submit('submit');
                }
              }}
            />
          </label>
        )}
        {index > 0 && (
          <button
            className="btn btn-ghost"
            type="button"
            disabled={locked}
            onClick={() => setIndex(index - 1)}
          >
            上一题
          </button>
        )}
        {skip !== 'none' && (
          <button className="btn" type="button" disabled={locked} onClick={() => submit('skip')}>
            {questions.length > 1 ? '跳过全部' : '跳过'}
          </button>
        )}
        <button
          className={last ? 'send-icon' : 'btn btn-primary'}
          type="submit"
          aria-label={last ? (send.isPending ? '提交中…' : '发送答复') : undefined}
          title={last ? '发送答复' : undefined}
          disabled={locked || !ready}
        >
          {last ? <Icon name="up" size={15} /> : '下一题'}
        </button>
      </div>
    </form>
  );
}
