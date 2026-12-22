import { useEffect, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { formatApprovalTitle, type Approval, type Decision, type Session } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { usePierKeys } from './pier-cache.ts';
import { agentName, problem } from './environment.ts';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { SessionEscapeActions } from './SessionEscapeStrip.tsx';
import { useLocale } from './i18n.tsx';

const decisionNamesZh: Record<Decision, string> = {
  accept: '允许这一次',
  always: '始终允许此会话',
  decline: '拒绝',
};
const decisionNamesEn: Record<Decision, string> = {
  accept: 'Allow Once',
  always: 'Always Allow',
  decline: 'Decline',
};

export function Approvals({
  session,
  client,
  disabled = false,
  cards: projectedCards,
  canFork = false,
  onFork,
}: {
  session: Session;
  client: PierClient;
  /** Hub/SSE link is down: decisions would fail with delivery_unknown, so block the buttons. */
  disabled?: boolean;
  /**
   * Live, adapter-projected cards from the session detail. When supplied they are
   * the single source of truth; the manual inspect result is only a fallback for
   * embedders that do not project cards.
   */
  cards?: readonly Approval[];
  canFork?: boolean;
  onFork?: () => void;
}) {
  const { isEn } = useLocale();
  const decisionNames = isEn ? decisionNamesEn : decisionNamesZh;
  const cache = useQueryClient();
  const keys = usePierKeys();
  const mutationKey = ['review', session.id];
  const busy = useIsMutating({ mutationKey }) > 0;
  const [inspectedCards, setInspectedCards] = useState<Approval[]>([]);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const projected = projectedCards !== undefined;
  const cards = projected ? [...projectedCards] : inspectedCards;

  // The projected list is authoritative; drop any stale manual result when it changes.
  useEffect(() => {
    if (projected) setInspectedCards([]);
  }, [projected, projectedCards]);

  function clearFeedback() {
    setFailure('');
    setNotice('');
  }
  function onError(err: unknown) {
    // The native request may already have been cleared by another client.
    setInspectedCards([]);
    setFailure(problem(err));
    void cache.invalidateQueries({ queryKey: keys.session(session.id) });
  }
  const inspect = useMutation({
    mutationKey,
    mutationFn: () => client.approvals(session.id),
    onMutate: () => {
      clearFeedback();
      setInspectedCards([]);
    },
    onSuccess: (list) => {
      setInspectedCards(list);
      if (list.length === 0)
        setNotice(isEn ? 'No pending approval requests.' : '当前没有待确认操作。');
    },
    onError,
  });
  const decide = useMutation({
    mutationKey,
    mutationFn: ({ card, choice }: { card: Approval; choice: Decision }) =>
      client.decide(session.id, card.key, choice),
    onMutate: clearFeedback,
    onSuccess: (_receipt, { card, choice }) => {
      setInspectedCards((items) => items.filter((item) => item.key !== card.key));
      setNotice(
        isEn
          ? `Sent "${decisionNames[choice]}" back to the session. Check the transcript for progress.`
          : '已将“' + decisionNames[choice] + '”的决定发回原会话。执行结果请看后续对话记录。',
      );
      void cache.invalidateQueries({ queryKey: keys.session(session.id) });
    },
    onError,
  });
  return (
    <section
      className="approvals"
      aria-label={isEn ? 'Native permission requests' : '原生权限请求'}
      data-testid="approvals-section"
    >
      <div className="reading">
        <div className="approvals-bar">
          <button
            type="button"
            className="review-trigger"
            data-testid="inspect-approvals"
            disabled={busy || disabled}
            title={
              disabled
                ? isEn
                  ? 'Disconnected; review after reconnecting'
                  : '连接已断开，恢复后可查看待确认操作'
                : undefined
            }
            onClick={() => {
              if (!cache.isMutating({ mutationKey })) inspect.mutate();
            }}
          >
            {isEn ? 'Review Approvals' : '查看待确认操作'}
          </button>
          <span role="status" className="review-note">
            {busy ? (isEn ? 'Contacting session…' : '正在联系原会话…') : notice}
          </span>
          <SessionEscapeActions
            client={client}
            sessionId={session.id}
            canFork={canFork}
            disabled={busy || disabled}
            isEn={isEn}
            reasonText={failure || undefined}
            onFork={onFork}
            testIdPrefix="approvals-bar"
          />
        </div>
        {failure && (
          <div
            role="alert"
            className="problem problem-with-diagnostic"
            data-testid="approvals-error"
          >
            <span>{failure}</span>
            <DiagnosticCopyButton
              client={client}
              sessionId={session.id}
              errorMessage={failure}
              variant="inline"
              showDownload
              testId="approvals-diagnostic-copy"
            />
          </div>
        )}
        {cards.map((card) => (
          <article className="approval-card" data-testid="approval-card" key={card.key}>
            <div className="review-origin">
              {agentName(session.agent, session.agentLabel)} · {session.cwd}
            </div>
            <h3>{formatApprovalTitle(card, isEn ? 'en' : 'zh')}</h3>
            {card.description && <pre>{card.description}</pre>}
            <div className="decision-actions">
              {card.choices.map((choice) => (
                <button
                  type="button"
                  key={choice}
                  data-testid={`approval-decision-${choice}`}
                  disabled={busy || disabled}
                  onClick={() => {
                    if (!cache.isMutating({ mutationKey })) decide.mutate({ card, choice });
                  }}
                >
                  {decisionNames[choice]}
                </button>
              ))}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
