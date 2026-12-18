import { useState, useSyncExternalStore } from 'react';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import { formatError, type IntakeRecord, type Route } from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

function ComposerIntakePrompt({
  store,
  context: { session, isEn, isActive },
  intake,
  busy,
  submit,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['composer.top'];
  intake: IntakeRecord;
  busy: boolean;
  submit(action: 'dismiss' | 'apply', input?: Route): void;
}) {
  const { duplicateSessionId, suggestion } = intake;
  const willQueueWakeup = Boolean(suggestion?.initiatedBy === 'agent' && isActive);
  const [selected, setSelected] = useState(suggestion?.matterId);
  const [leadId, setLeadId] = useState(suggestion?.targetSupervisorId);
  const [createNewMode, setCreateNewMode] = useState(false);
  const [editedTitle, setEditedTitle] = useState<string | null>(null);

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

  const defaultTitle = (
    intake.granularity === 'project'
      ? suggestion?.title || intake.projectName || session.title || (isEn ? 'New matter' : '新事项')
      : suggestion?.title || session.title || (isEn ? 'New matter' : '新事项')
  ).slice(0, 120);
  const titleValue = (editedTitle ?? defaultTitle).slice(0, 120);
  const cleanTitle = titleValue.trim();
  const goal = suggestion?.goal || session.title?.slice(0, 1000) || cleanTitle || defaultTitle;
  const projectPaths = suggestion?.projectPaths?.length ? suggestion.projectPaths : undefined;
  const showCreateForm = !matter || createNewMode;

  function submitCreate() {
    if (busy || !cleanTitle) return;
    submit('apply', {
      decision: 'create_matter',
      title: cleanTitle,
      goal,
      ...(projectPaths && { projectPaths }),
    });
  }

  return (
    <div
      className="mn-composer-card mn-intake"
      role="region"
      aria-label={isEn ? 'Matter grouping suggestion' : '事项归组建议'}
      data-testid="mn-intake"
    >
      <div className="mn-intake-head">
        <Icon name={duplicateSessionId ? 'alert' : 'layers'} size={14} />
        <strong>
          {duplicateSessionId
            ? isEn
              ? 'This task may already be in progress'
              : '这项工作似乎已在进行'
            : isEn
              ? 'Confirm matter grouping'
              : '确认事项归组'}
        </strong>
      </div>

      {suggestion?.reason && <p className="mn-intake-reason">{suggestion.reason}</p>}

      <div className="mn-intake-controls">
        {duplicateSessionId ? (
          <>
            <button
              type="button"
              className="mn-btn-sm is-primary"
              onClick={() => store.host.selectSession(duplicateSessionId)}
            >
              {isEn ? 'View existing chat' : '查看已有会话'}
            </button>
            <button
              type="button"
              className="mn-btn-sm"
              disabled={busy}
              onClick={() => submit('dismiss')}
            >
              {isEn ? 'Continue here' : '仍在这里做'}
            </button>
          </>
        ) : showCreateForm ? (
          <>
            <input
              type="text"
              className="mn-intake-title-input"
              data-testid="mn-intake-title"
              aria-label={isEn ? 'Matter name' : '事项名称'}
              placeholder={isEn ? 'Matter name' : '输入事项名称'}
              maxLength={120}
              value={titleValue}
              disabled={busy}
              onChange={(event) => setEditedTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submitCreate();
                }
              }}
            />
            <button
              type="button"
              className="mn-btn-sm is-primary"
              disabled={busy || !cleanTitle}
              onClick={submitCreate}
            >
              {matter
                ? isEn
                  ? 'Confirm create & lead'
                  : '确认新建并担任主控'
                : isEn
                  ? 'Create & lead'
                  : '新建事项并担任主控'}
            </button>
            {matter && (
              <button
                type="button"
                className="mn-btn-sm"
                data-testid="mn-intake-back-candidates"
                disabled={busy}
                onClick={() => setCreateNewMode(false)}
              >
                {isEn ? 'Back to candidates' : '返回候选'}
              </button>
            )}
            <button
              type="button"
              className="mn-btn-sm"
              disabled={busy}
              onClick={() => submit('dismiss')}
            >
              {isEn ? 'Dismiss' : '忽略'}
            </button>
          </>
        ) : (
          <>
            {matters.length > 1 && (
              <select
                className="mn-btn-sm mn-intake-select"
                aria-label={isEn ? 'Suggested matters' : '候选事项'}
                value={matter.id}
                disabled={busy}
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
                submit('apply', {
                  decision: 'join_as_coordinator',
                  matterId: matter.id,
                  goal,
                  ...(projectPaths && { projectPaths }),
                })
              }
            >
              {isEn ? `Join “${matter.title}” as a lead` : `作为新主控加入「${matter.title}」`}
            </button>
            {leads.length > 1 && (
              <select
                className="mn-btn-sm mn-intake-select"
                aria-label={isEn ? 'Supervising lead' : '托管主控'}
                value={lead.sessionId}
                disabled={busy}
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
                    ...(projectPaths && { projectPaths }),
                  })
                }
              >
                {isEn
                  ? `Ask “${name(lead.sessionId)}” to supervise`
                  : `交给「${name(lead.sessionId)}」托管`}
              </button>
            )}
            <button
              type="button"
              className="mn-btn-sm"
              data-testid="mn-intake-create-new"
              disabled={busy}
              onClick={() => setCreateNewMode(true)}
            >
              {isEn ? 'New matter…' : '新建事项…'}
            </button>
            <button
              type="button"
              className="mn-btn-sm"
              disabled={busy}
              onClick={() => submit('dismiss')}
            >
              {isEn ? 'Dismiss' : '忽略'}
            </button>
          </>
        )}
      </div>

      <p className="mn-intake-hint">
        {willQueueWakeup
          ? isEn
            ? 'Reply is still running — confirming now will automatically continue once it finishes, or reply below.'
            : '当前仍在回复中，点选后将在本轮结束时自动继续，也可直接在下方对话回复。'
          : isEn
            ? 'Or reply directly in the chat below to decide.'
            : '也可直接在下方对话回复决定'}
      </p>
    </div>
  );
}

export function ComposerIntakeDock({
  store,
  context,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['composer.top'];
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { session, isEn, canReply } = context;
  const [busyAction, setBusyAction] = useState('');

  if (!canReply) return null;

  const intake = snap.intakes.find((record) => record.sessionId === session.id);
  if (!intake) return null;

  const binding = snap.bindings.find((b) => b.sessionId === session.id);
  const matter = binding ? snap.matters.find((m) => m.id === binding.matterId) : undefined;

  async function runIntake(action: 'undo' | 'dismiss' | 'apply', input?: Route) {
    if (busyAction) return;
    setBusyAction(action);
    store.clearError();
    try {
      await store.api.intake(session.id, action, input);
      await store.refreshWorkspace();
    } catch (err) {
      store.setError(formatError(err, isEn));
    } finally {
      setBusyAction('');
    }
  }

  if (
    !binding &&
    !intake.suggestionDismissedAt &&
    (intake.duplicateSessionId || intake.suggestion)
  ) {
    const awaitingChatResolution = Boolean(
      context.isActive &&
      intake.suggestion?.initiatedBy === 'agent' &&
      (intake.inputRev > (intake.suggestion.suggestedInputRev ?? 0) ||
        Boolean(intake.suggestion.queuedClientMessageIds?.length)),
    );
    if (awaitingChatResolution) {
      return (
        <div
          className="mn-composer-card mn-intake-undo"
          role="status"
          data-testid="mn-intake-pending-reply"
        >
          <span className="mn-intake-undo-copy">
            <Icon name="layers" size={13} />
            <span>
              {isEn ? 'Updating matter grouping based on your reply…' : '正在按你的回复处理归组…'}
            </span>
          </span>
        </div>
      );
    }
    return (
      <ComposerIntakePrompt
        key={session.id}
        store={store}
        context={context}
        intake={intake}
        busy={Boolean(busyAction)}
        submit={(action, input) => void runIntake(action, input)}
      />
    );
  }

  const grouped = Boolean(matter && binding && intake.targetMatterId === matter.id);
  const wakeupFailed = intake.pendingWakeup?.failed;
  if (wakeupFailed) {
    return (
      <div
        className="mn-composer-card mn-intake-undo"
        role="alert"
        data-testid="mn-intake-wakeup-failed"
      >
        <span className="mn-intake-undo-copy">
          <Icon name="alert" size={13} />
          <span>{wakeupFailed.reason}</span>
        </span>
        <span className="mn-intake-undo-actions">
          {grouped && intake.canUndo === true && (
            <button
              type="button"
              className="mn-btn-sm"
              data-testid="mn-intake-undo-btn"
              disabled={Boolean(busyAction)}
              onClick={() => void runIntake('undo')}
            >
              {isEn ? 'Undo grouping' : '撤销归组'}
            </button>
          )}
          <button
            type="button"
            className="mn-icon-btn mn-intake-dismiss-btn"
            data-testid="mn-intake-wakeup-dismiss"
            aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
            title={isEn ? 'Dismiss notice' : '关闭提示'}
            disabled={Boolean(busyAction)}
            onClick={() => void runIntake('dismiss')}
          >
            <Icon name="close" size={13} />
          </button>
        </span>
      </div>
    );
  }

  if (grouped && intake.canUndo === true && matter) {
    return (
      <div className="mn-composer-card mn-intake-undo" role="status" data-testid="mn-intake-undo">
        <span className="mn-intake-undo-copy">
          <Icon name="folder" size={13} />
          <span>
            {intake.createdMatterId
              ? isEn
                ? `Created “${matter.title}”`
                : `已新建事项「${matter.title}」`
              : isEn
                ? `Joined “${matter.title}”`
                : `已归入「${matter.title}」`}
          </span>
        </span>
        <span className="mn-intake-undo-actions">
          <button
            type="button"
            className="mn-btn-sm"
            data-testid="mn-intake-undo-btn"
            disabled={Boolean(busyAction)}
            onClick={() => void runIntake('undo')}
          >
            {isEn ? 'Undo grouping' : '撤销归组'}
          </button>
          <button
            type="button"
            className="mn-icon-btn mn-intake-dismiss-btn"
            data-testid="mn-intake-undo-dismiss"
            aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
            title={isEn ? 'Dismiss notice' : '关闭提示'}
            disabled={Boolean(busyAction)}
            onClick={() => void runIntake('dismiss')}
          >
            <Icon name="close" size={13} />
          </button>
        </span>
      </div>
    );
  }

  return null;
}
