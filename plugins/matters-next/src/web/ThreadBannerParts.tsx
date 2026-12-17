import { useState } from 'react';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import type { Delegation, IntakeRecord, ReviewFinding, Route } from './api.ts';
import type { MattersWebStore } from './store.ts';

export function FindingsList({
  findings,
  isEn,
  testId,
}: {
  findings: readonly ReviewFinding[];
  isEn: boolean;
  testId: string;
}) {
  if (!findings.length) return null;
  return (
    <ul className="mn-findings-list" data-testid={testId}>
      {findings.map((item, index) => (
        <li key={`${item.title}-${index}`} className="mn-finding-item">
          <div className="mn-finding-head">
            <strong>{item.title}</strong>
            {item.location && <code className="mn-mono">{item.location}</code>}
          </div>
          {item.triggerPath && (
            <p className="mn-finding-meta">
              <span>{isEn ? 'Trigger: ' : '触发场景：'}</span>
              {item.triggerPath}
            </p>
          )}
          {item.fix && (
            <p className="mn-finding-meta">
              <span>{isEn ? 'Fix: ' : '改法：'}</span>
              {item.fix}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

export function dispatchModeLabel(mode: Delegation['dispatchMode'], isEn: boolean): string | null {
  if (mode === 'review') return isEn ? 'Read-only review' : '只读审查';
  if (mode === 'plan') return isEn ? 'Independent plan' : '盲出方案';
  return null;
}

export function IntakePrompt({
  store,
  context: { session, isEn },
  intake,
  busy,
  submit,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['thread.top'];
  intake: IntakeRecord;
  busy: boolean;
  submit(action: 'dismiss' | 'apply', input?: Route): void;
}) {
  const { duplicateSessionId, suggestion } = intake;
  const [selected, setSelected] = useState(suggestion?.matterId);
  const [leadId, setLeadId] = useState(suggestion?.targetSupervisorId);
  const ids = new Set([suggestion?.matterId, ...(suggestion?.matterIds ?? [])]);
  const matters = [...ids].flatMap((id) => {
    const m = id && store.getMatter(id);
    return m && m.status === 'active' ? [m] : [];
  });
  const matter = matters.find((m) => m.id === selected) ?? matters[0];
  const leads = matter ? store.getActiveCoordinators(matter.id) : [];
  const lead = leads.find((b) => b.sessionId === leadId) ?? leads[0];
  const sessions = store.host.getState().sessions;
  const name = (id: string) =>
    sessions.find((s) => s.id === id)?.title || store.getBinding(id)?.summary || id.slice(0, 8);
  const title = (suggestion?.title || session.title || (isEn ? 'New matter' : '新事项')).slice(
    0,
    120,
  );
  const goal = suggestion?.goal || session.title?.slice(0, 1000) || title;

  return (
    <div className="mn-thread-wrap">
      <div className="mn-thread-banner is-quiet mn-intake" data-testid="mn-intake">
        {duplicateSessionId ? (
          <>
            <span>{isEn ? 'This task may already be in progress' : '这项工作似乎已在进行'}</span>
            <button
              type="button"
              className="mn-link-chip"
              onClick={() => store.host.selectSession(duplicateSessionId)}
            >
              {isEn ? 'View existing chat' : '查看已有会话'}
            </button>
          </>
        ) : (
          <>
            {suggestion?.reason && <span className="mn-muted">{suggestion.reason}</span>}
            {matters.length > 1 && (
              <select
                className="mn-btn-sm"
                aria-label={isEn ? 'Suggested matters' : '候选事项'}
                value={matter.id}
                onChange={(event) => setSelected(event.target.value)}
              >
                {matters.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="mn-btn-sm is-primary"
              disabled={busy}
              onClick={() =>
                submit(
                  'apply',
                  matter
                    ? { decision: 'join_as_coordinator', matterId: matter.id, goal }
                    : { decision: 'create_matter', title, goal },
                )
              }
            >
              {matter
                ? isEn
                  ? `Join “${matter.title}” as a lead`
                  : `作为新主控加入「${matter.title}」`
                : isEn
                  ? `Create “${title}” as a lead`
                  : `新建事项「${title}」并担任主控`}
            </button>
            {leads.length > 1 && (
              <select
                className="mn-btn-sm"
                aria-label={isEn ? 'Supervising lead' : '托管主控'}
                value={lead.sessionId}
                onChange={(event) => setLeadId(event.target.value)}
              >
                {leads.map(({ sessionId }) => (
                  <option key={sessionId} value={sessionId}>
                    {name(sessionId)}
                  </option>
                ))}
              </select>
            )}
            {lead && (
              <button
                type="button"
                className="mn-btn-sm"
                disabled={busy}
                onClick={() =>
                  submit('apply', {
                    decision: 'delegate_to_coordinator',
                    matterId: matter.id,
                    targetSupervisorId: lead.sessionId,
                    goal,
                  })
                }
              >
                {isEn
                  ? `Ask “${name(lead.sessionId)}” to supervise`
                  : `交给「${name(lead.sessionId)}」托管`}
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="mn-btn-sm"
          disabled={busy}
          onClick={() => submit('dismiss')}
        >
          {duplicateSessionId ? (isEn ? 'Continue here' : '仍在这里做') : isEn ? 'Dismiss' : '忽略'}
        </button>
      </div>
    </div>
  );
}
