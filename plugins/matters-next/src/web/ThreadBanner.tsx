import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import { formatError, isOpenDelegation, type ReviewFinding, type Route } from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';
import { dispatchModeLabel, FindingsList, IntakePrompt } from './ThreadBannerParts.tsx';

export function ThreadTopSlot({
  store,
  context,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['thread.top'];
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { session, isEn } = context;

  const binding = useMemo(
    () => snap.bindings.find((b) => b.sessionId === session.id),
    [snap.bindings, session.id],
  );
  const openDelegation = useMemo(
    () => store.getOpenDelegationForChild(session.id, binding?.matterId),
    [store, session.id, binding?.matterId, snap.delegations],
  );
  const latestDelegation = useMemo(
    () => store.getDelegationForChild(session.id, binding?.matterId),
    [store, session.id, binding?.matterId, snap.delegations],
  );
  const latestAnyMatterDelegation = useMemo(
    () => store.getDelegationForChild(session.id),
    [store, session.id, snap.delegations],
  );
  const isCurrentLeadWithoutOpenDelegation =
    binding?.role === 'coordinator' && !openDelegation && Boolean(binding.matterId);
  const delegation = isCurrentLeadWithoutOpenDelegation ? undefined : latestDelegation;
  const historicalWorktreeDelegation =
    !delegation?.worktreeManaged && latestAnyMatterDelegation?.worktreeManaged
      ? latestAnyMatterDelegation
      : undefined;
  const trackedDelegation = delegation ?? historicalWorktreeDelegation;
  const childDelegations = useMemo(
    () =>
      snap.delegations.filter((d) => d.supervisorSessionId === session.id && isOpenDelegation(d)),
    [snap.delegations, session.id],
  );

  const matterId = binding?.matterId ?? delegation?.matterId;
  const matter = matterId ? snap.matters.find((m) => m.id === matterId) : undefined;
  const sessionsById = useMemo(
    () => new Map(store.host.getState().sessions.map((s) => [s.id, s])),
    [store, snap.revision],
  );

  const [busyAction, setBusyAction] = useState('');
  const [actionError, setActionError] = useState('');
  const [worktreeError, setWorktreeError] = useState('');
  const [worktreeCleaned, setWorktreeCleaned] = useState(false);
  const [blockingOpen, setBlockingOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);

  // Reset UI toggles when switching sessions or delegations.
  useEffect(() => {
    setActionError('');
    setWorktreeError('');
    setWorktreeCleaned(false);
    setBlockingOpen(delegation?.status === 'needs-human');
    setSuggestionsOpen(false);
  }, [session.id, delegation?.id, delegation?.status]);

  // Fetch structured review history on demand for the active or latest delegation.
  useEffect(() => {
    if (!trackedDelegation) return;
    void store.loadDelegationReviews(trackedDelegation);
  }, [
    store,
    trackedDelegation?.id,
    trackedDelegation?.updatedAt,
    trackedDelegation?.reviewRev,
    trackedDelegation?.autoRounds,
    trackedDelegation?.status,
  ]);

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

  const intake = snap.intakes.find((record) => record.sessionId === session.id);
  if (!binding && !delegation) {
    if (!intake || (!intake.duplicateSessionId && !intake.suggestion)) return null;
    return (
      <IntakePrompt
        key={session.id}
        store={store}
        context={context}
        intake={intake}
        busy={Boolean(busyAction)}
        submit={runIntake}
      />
    );
  }

  const grouped = matter && intake && binding && intake.targetMatterId === matter.id;
  const groupingLabel = grouped && (
    <span className="mn-chip">
      {intake.createdMatterId
        ? isEn
          ? `Created “${matter.title}”`
          : `已新建事项「${matter.title}」`
        : isEn
          ? `Joined “${matter.title}”`
          : `已归入「${matter.title}」`}
    </span>
  );
  const undo = grouped && (
    <button
      type="button"
      className="mn-btn-sm"
      disabled={Boolean(busyAction)}
      onClick={() => void runIntake('undo')}
    >
      {isEn ? 'Undo' : '撤销'}
    </button>
  );

  const detailRecord = delegation ? snap.delegationDetails.get(delegation.id) : undefined;
  const reviews = detailRecord?.reviews ?? [];
  const latestReview = reviews.at(-1);
  const latestRevise = [...reviews].reverse().find((r) => r.decision === 'revise');
  const blockingFindings: readonly ReviewFinding[] =
    delegation?.status === 'needs-human'
      ? delegation.escalation?.remainingBlocking?.length
        ? delegation.escalation.remainingBlocking
        : (latestReview?.findings?.filter((f) => f.level === 'blocking') ?? [])
      : (latestRevise?.findings?.filter((f) => f.level === 'blocking') ?? []);
  const suggestions: readonly ReviewFinding[] =
    delegation?.status === 'completed'
      ? (latestReview?.findings?.filter((f) => f.level === 'suggestion') ?? [])
      : [];

  async function runAction(kind: 'takeover' | 'resume' | 'cancel') {
    if (!delegation || busyAction) return;
    setBusyAction(kind);
    setActionError('');
    try {
      await store.api[kind](delegation.id);
      await store.refreshWorkspace();
    } catch (err) {
      setActionError(formatError(err, isEn));
    } finally {
      setBusyAction('');
    }
  }

  async function runCleanupWorktree(target = delegation ?? historicalWorktreeDelegation) {
    if (!target || busyAction) return;
    setBusyAction('cleanup');
    setWorktreeError('');
    try {
      await store.api.cleanupWorktree(target.id);
      setWorktreeCleaned(true);
      await store.refreshWorkspace();
    } catch (err) {
      setWorktreeError(formatError(err, isEn));
    } finally {
      setBusyAction('');
    }
  }

  // Non-delegated matter session (Lead or Filed-only)
  if (!delegation && binding && matter) {
    const isLead = binding.role === 'coordinator';
    return (
      <div className="mn-thread-wrap">
        <div className="mn-thread-banner is-quiet" data-testid="mn-thread-banner">
          <div className="mn-thread-main">
            {groupingLabel || (
              <span className="mn-chip">
                <Icon name="folder" size={12} />
                <span>{matter.title}</span>
              </span>
            )}
            <span className={'mn-status-pill' + (isLead ? ' is-lead' : ' is-muted')}>
              {isLead ? (isEn ? 'Lead' : '主控') : isEn ? 'Filed only' : '仅归类'}
            </span>
            {undo}
            {isLead && childDelegations.length > 0 && (
              <span className="mn-muted">
                {isEn
                  ? `${childDelegations.length} delegated task${childDelegations.length > 1 ? 's' : ''}`
                  : `正在托管 ${childDelegations.length} 个干活对话`}
              </span>
            )}
            {historicalWorktreeDelegation?.worktreeBranch && (
              <span className="mn-worktree-badge" data-testid="mn-worktree-badge">
                <Icon name="gitBranch" size={12} />
                <code className="mn-mono">{historicalWorktreeDelegation.worktreeBranch}</code>
              </span>
            )}
          </div>
          <div className="mn-thread-actions">
            {historicalWorktreeDelegation && (
              <button
                type="button"
                className="mn-btn-sm"
                data-testid="mn-btn-cleanup-worktree"
                disabled={Boolean(busyAction)}
                onClick={() => void runCleanupWorktree(historicalWorktreeDelegation)}
              >
                <Icon name="trash" size={12} />
                <span>{isEn ? 'Clean up worktree' : '清理工作副本'}</span>
              </button>
            )}
            {isLead && (
              <button
                type="button"
                className="mn-btn-sm"
                onClick={() =>
                  store.openMatterDetail(matter.id, 'new-session', session.id, session.id)
                }
              >
                <Icon name="plus" size={12} />
                <span>{isEn ? 'New chat' : '新建干活对话'}</span>
              </button>
            )}
            <button
              type="button"
              className="mn-btn-sm"
              onClick={() =>
                store.openMatterDetail(
                  matter.id,
                  'memory',
                  isLead ? session.id : undefined,
                  session.id,
                )
              }
            >
              {isEn ? 'Matter' : '事项详情'}
            </button>
          </div>
        </div>
        {worktreeError && (
          <p className="mn-alert" role="alert" data-testid="mn-worktree-error">
            {worktreeError}
          </p>
        )}
      </div>
    );
  }

  if (!delegation) return null;

  const supervisor = sessionsById.get(delegation.supervisorSessionId);
  const supervisorName =
    supervisor?.title ||
    snap.bindings.find((b) => b.sessionId === delegation.supervisorSessionId)?.summary ||
    delegation.supervisorSessionId.slice(0, 8);
  const modeTag = dispatchModeLabel(delegation.dispatchMode, isEn);
  const isRevising = delegation.status === 'active' && delegation.autoRounds > 0;
  const roundText =
    delegation.autoRounds > 0
      ? isEn
        ? `Round ${delegation.autoRounds}/${delegation.maxAutoRounds}`
        : `第 ${delegation.autoRounds}/${delegation.maxAutoRounds} 轮`
      : '';

  let toneClass = 'is-info';
  let statusText = '';
  if (delegation.status === 'active') {
    toneClass = isRevising ? 'is-attn' : 'is-run';
    statusText = isRevising
      ? isEn
        ? `Revising · ${roundText}`
        : `修订中 · ${roundText}`
      : isEn
        ? 'In progress'
        : '执行中';
  } else if (delegation.status === 'waiting-approval') {
    toneClass = 'is-attn';
    statusText = isEn ? 'Waiting for approval' : '等待审批';
  } else if (delegation.status === 'reviewing') {
    toneClass = 'is-info';
    statusText = roundText
      ? isEn
        ? `In lead review · ${roundText}`
        : `待主控验收 · ${roundText}`
      : isEn
        ? 'In lead review'
        : '待主控验收';
  } else if (delegation.status === 'paused-by-human') {
    toneClass = 'is-muted';
    statusText = isEn ? 'Taken over by you' : '已人工接管';
  } else if (delegation.status === 'needs-human') {
    toneClass = 'is-danger';
    statusText = roundText
      ? isEn
        ? `Needs your input · ${roundText}`
        : `待介入 · ${roundText}`
      : isEn
        ? 'Needs your input'
        : '待介入';
  } else if (delegation.status === 'completed') {
    toneClass = 'is-run';
    statusText = isEn ? 'Accepted' : '已验收';
  } else {
    toneClass = 'is-muted';
    statusText = isEn ? 'Delegation cancelled' : '已取消托管';
  }

  const canCleanupWorktree =
    delegation.worktreeManaged &&
    (delegation.status === 'completed' || delegation.status === 'cancelled');

  return (
    <div className="mn-thread-wrap">
      <div
        className={`mn-thread-banner ${toneClass}`}
        data-testid="mn-thread-banner"
        data-status={delegation.status}
      >
        <div className="mn-thread-row">
          <div className="mn-thread-main">
            <span className={`mn-status-pill ${toneClass}`} data-testid="mn-delegation-status">
              {statusText}
            </span>

            {groupingLabel}
            <button
              type="button"
              className="mn-link-chip"
              title={isEn ? 'Jump to lead conversation' : '跳转到主控对话'}
              onClick={() => store.host.selectSession(delegation.supervisorSessionId)}
            >
              {isEn ? `Supervised by "${supervisorName}"` : `由「${supervisorName}」托管`}
            </button>
            {undo}

            {modeTag && <span className="mn-chip">{modeTag}</span>}

            {delegation.worktreeBranch && (
              <span
                className="mn-worktree-badge"
                data-testid="mn-worktree-badge"
                title={delegation.worktreePath}
              >
                <Icon name="gitBranch" size={12} />
                <code className="mn-mono">{delegation.worktreeBranch}</code>
              </span>
            )}
          </div>

          <div className="mn-thread-actions">
            {(delegation.status === 'active' ||
              delegation.status === 'waiting-approval' ||
              delegation.status === 'reviewing') && (
              <>
                <button
                  type="button"
                  className="mn-btn-sm"
                  data-testid="mn-btn-takeover"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('takeover')}
                >
                  {busyAction === 'takeover'
                    ? isEn
                      ? 'Taking over…'
                      : '接管中…'
                    : isEn
                      ? 'Take over'
                      : '我来接管'}
                </button>
                <button
                  type="button"
                  className="mn-btn-sm"
                  data-testid="mn-btn-cancel"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('cancel')}
                >
                  {isEn ? 'Cancel delegation' : '取消托管'}
                </button>
              </>
            )}

            {delegation.status === 'paused-by-human' && (
              <>
                <button
                  type="button"
                  className="mn-btn-sm is-primary"
                  data-testid="mn-btn-resume"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('resume')}
                >
                  {busyAction === 'resume'
                    ? isEn
                      ? 'Resuming…'
                      : '恢复中…'
                    : isEn
                      ? 'Resume delegation'
                      : '恢复托管'}
                </button>
                <button
                  type="button"
                  className="mn-btn-sm"
                  data-testid="mn-btn-cancel"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('cancel')}
                >
                  {isEn ? 'Cancel delegation' : '取消托管'}
                </button>
              </>
            )}

            {delegation.status === 'needs-human' && (
              <>
                <button
                  type="button"
                  className="mn-btn-sm is-primary"
                  data-testid="mn-btn-resume"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('resume')}
                >
                  {isEn ? 'Resume delegation' : '恢复托管'}
                </button>
                <button
                  type="button"
                  className="mn-btn-sm"
                  data-testid="mn-btn-takeover"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('takeover')}
                >
                  {isEn ? 'Take over' : '我来接管'}
                </button>
                <button
                  type="button"
                  className="mn-btn-sm"
                  data-testid="mn-btn-cancel"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('cancel')}
                >
                  {isEn ? 'Cancel delegation' : '取消托管'}
                </button>
              </>
            )}

            {canCleanupWorktree && (
              <button
                type="button"
                className="mn-btn-sm"
                data-testid="mn-btn-cleanup-worktree"
                disabled={Boolean(busyAction)}
                onClick={() => void runCleanupWorktree()}
              >
                <Icon name="trash" size={12} />
                <span>
                  {busyAction === 'cleanup'
                    ? isEn
                      ? 'Cleaning…'
                      : '清理中…'
                    : isEn
                      ? 'Clean up worktree'
                      : '清理工作副本'}
                </span>
              </button>
            )}

            {worktreeCleaned && !delegation.worktreeManaged && (
              <span className="mn-chip is-muted" data-testid="mn-worktree-cleaned">
                {isEn ? 'Worktree cleaned' : '工作副本已清理'}
              </span>
            )}
          </div>
        </div>

        {delegation.status === 'needs-human' && delegation.escalation?.reason && (
          <p className="mn-banner-copy" data-testid="mn-escalation-reason">
            {delegation.escalation.reason}
          </p>
        )}

        {delegation.status === 'needs-human' &&
          delegation.escalation?.options &&
          delegation.escalation.options.length > 0 && (
            <div className="mn-escalation-options">
              {delegation.escalation.options.map((opt, idx) => (
                <span key={idx} className="mn-option-chip">
                  {opt}
                </span>
              ))}
            </div>
          )}

        {delegation.status === 'completed' && latestReview?.summary && (
          <p className="mn-banner-copy">{latestReview.summary}</p>
        )}

        {(isRevising || delegation.status === 'reviewing' || delegation.status === 'needs-human') &&
          blockingFindings.length > 0 && (
            <div className="mn-disclosure">
              <button
                type="button"
                className="mn-disclosure-toggle"
                data-testid="mn-blocking-toggle"
                aria-expanded={blockingOpen}
                onClick={() => setBlockingOpen((prev) => !prev)}
              >
                <Icon name={blockingOpen ? 'chevronDown' : 'chevronRight'} size={13} />
                <span>
                  {delegation.status === 'needs-human'
                    ? isEn
                      ? `Remaining required fixes (${blockingFindings.length})`
                      : `遗留必改项（${blockingFindings.length} 条）`
                    : isEn
                      ? `Required fixes for this round (${blockingFindings.length})`
                      : `本轮必改项清单（${blockingFindings.length} 条）`}
                </span>
              </button>
              {blockingOpen && (
                <FindingsList findings={blockingFindings} isEn={isEn} testId="mn-blocking-list" />
              )}
            </div>
          )}

        {delegation.status === 'completed' && suggestions.length > 0 && (
          <div className="mn-disclosure">
            <button
              type="button"
              className="mn-disclosure-toggle"
              data-testid="mn-suggestions-toggle"
              aria-expanded={suggestionsOpen}
              onClick={() => setSuggestionsOpen((prev) => !prev)}
            >
              <Icon name={suggestionsOpen ? 'chevronDown' : 'chevronRight'} size={13} />
              <span>
                {isEn
                  ? `View ${suggestions.length} optional suggestion${suggestions.length > 1 ? 's' : ''}`
                  : `查看 ${suggestions.length} 条可选优化建议`}
              </span>
            </button>
            {suggestionsOpen && (
              <FindingsList findings={suggestions} isEn={isEn} testId="mn-suggestions-list" />
            )}
          </div>
        )}

        {actionError && (
          <p className="mn-alert" role="alert">
            {actionError}
          </p>
        )}
        {worktreeError && (
          <p className="mn-alert" role="alert" data-testid="mn-worktree-error">
            {worktreeError}
          </p>
        )}
      </div>
    </div>
  );
}
