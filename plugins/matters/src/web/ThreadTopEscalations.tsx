import { useEffect, useMemo, useState } from 'react';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { type MatterDelegation, type MatterWorkspaceSnapshot } from '../model.ts';
import { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import {
  extractResolveErrorFields,
  findPendingCardEntry,
  loadPendingResolveMap,
  omitPendingForDelegation,
  persistPendingResolveMap,
  resolveDecisionRequest,
  type PendingEscalationResolveEntry,
} from './pending-escalation-resolves.ts';
import { model } from './sidebar-model.ts';

export function ThreadTopEscalations({
  workspace,
  host,
  client,
  open,
  refreshWorkspaceNow,
  session,
  isEn,
  canReply,
}: PierWebSlotContexts['thread.top'] & {
  workspace: MatterWorkspaceSnapshot;
  host: PierWebPluginHost;
  client: MattersClient;
  open(id: string): void;
  refreshWorkspaceNow(): Promise<void>;
}) {
  const matterModel = model(workspace);
  const serverResolveSupported = workspace?.capabilities?.serverEscalationResolve !== false;
  const allSessions = host.getState().sessions;
  const sessionsById = useMemo(() => new Map(allSessions.map((s) => [s.id, s])), [allSessions]);
  const [busyId, setBusyId] = useState('');
  const [busyOptionKey, setBusyOptionKey] = useState('');
  const [actionError, setActionError] = useState('');
  const [expandedReasons, setExpandedReasons] = useState<Record<string, boolean>>({});
  const [collapsedCards, setCollapsedCards] = useState<Record<string, boolean>>({});
  const [pendingResolves, setPendingResolves] = useState<
    Record<string, PendingEscalationResolveEntry>
  >(() => loadPendingResolveMap());

  useEffect(() => {
    setActionError('');
    setPendingResolves(loadPendingResolveMap());
  }, [session.id]);

  function updatePendingResolves(
    mutate: (
      current: Record<string, PendingEscalationResolveEntry>,
    ) => Record<string, PendingEscalationResolveEntry>,
  ) {
    // Read latest localStorage snapshot before mutating so side-by-side panes never clobber each other.
    const next = mutate(loadPendingResolveMap());
    persistPendingResolveMap(next);
    setPendingResolves(next);
  }

  function clearPendingForDelegation(delegationId: string) {
    updatePendingResolves((prev) => omitPendingForDelegation(prev, delegationId));
  }

  const entries = useMemo(() => {
    const childItems = (matterModel.needsHumanByChild.get(session.id) ?? []).map((d) => ({
      delegation: d,
      viewRole: 'child' as const,
    }));
    const supItems = (matterModel.needsHumanBySupervisor.get(session.id) ?? [])
      .filter((d) => d.childSessionId !== session.id)
      .map((d) => ({
        delegation: d,
        viewRole: 'supervisor' as const,
      }));
    return [...childItems, ...supItems];
  }, [matterModel, session.id]);

  if (entries.length === 0) return null;

  const optionLetters = ['A', 'B', 'C', 'D', 'E', 'F'];
  const isLongReason = (text: string) =>
    text.length > 140 || (text.match(/\r?\n/g)?.length ?? 0) >= 2;

  async function handleStatusAction(
    d: MatterDelegation,
    nextStatus: 'completed' | 'active' | 'cancelled',
  ) {
    if (busyId) return;
    setBusyId(d.id);
    setActionError('');
    const resolutionLabel =
      nextStatus === 'completed'
        ? isEn
          ? 'Marked completed by human'
          : '人工标为已完成'
        : nextStatus === 'active'
          ? isEn
            ? 'Resumed delegation by human'
            : '人工恢复托管'
          : isEn
            ? 'Cancelled delegation by human'
            : '人工取消托管';
    try {
      await client.updateDelegation(d.id, {
        status: nextStatus,
        ...(nextStatus === 'active' && { resetAutoRounds: true }),
        lastSummary: resolutionLabel,
        ...(d.escalation && {
          escalation: {
            ...d.escalation,
            resolvedAt: new Date().toISOString(),
            resolution: resolutionLabel,
          },
        }),
      });
      clearPendingForDelegation(d.id);
      await refreshWorkspaceNow();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to update delegation status.'
            : '更新托管状态失败，请重试。',
      );
    } finally {
      setBusyId('');
    }
  }

  async function handleOptionDecision(
    d: MatterDelegation,
    target: 'child' | 'supervisor',
    optionIndex: number,
    optionKey?: string,
    explicitRequestId?: string,
  ) {
    if (busyId || !canReply) return;
    if (!serverResolveSupported) {
      setActionError(
        isEn
          ? 'This Pier host version does not support server-side escalation resolution. Please upgrade Pier or use the status buttons below.'
          : '当前 Pier 宿主版本不支持服务端拍板，请升级 Pier 宿主后重试，或直接使用下方状态按钮。',
      );
      return;
    }
    const { escalationRevision, key, requestId } = resolveDecisionRequest(
      d,
      target,
      optionIndex,
      explicitRequestId,
    );
    setBusyId(d.id);
    setBusyOptionKey(optionKey ?? '');
    setActionError('');
    try {
      await client.resolveDelegationEscalation(d.id, {
        requestId,
        escalationRevision,
        optionIndex,
        target,
      });
      clearPendingForDelegation(d.id);
      await refreshWorkspaceNow();
      host.refreshCatalog();
    } catch (err) {
      const { code: errCode, requestId: errRequestId } = extractResolveErrorFields(err);
      if (errCode === 'delivery_unknown') {
        const trackedRequestId = errRequestId || requestId;
        // Only persist local (target, optionIndex) binding when THIS request owns trackedRequestId.
        // When another view/client started the claim (errRequestId !== requestId), rely on server-authoritative
        // `d.pendingEscalationClaim` refreshed below instead of mis-pairing requestId with this click's params.
        if (!errRequestId || errRequestId === requestId) {
          updatePendingResolves((prev) => ({
            ...prev,
            [key]: {
              delegationId: d.id,
              escalationRevision,
              target,
              optionIndex,
              requestId: trackedRequestId,
              updatedAt: Date.now(),
            },
          }));
        }
        await refreshWorkspaceNow().catch(() => {});
        setActionError(
          isEn
            ? `Delivery unconfirmed — awaiting reconciliation for operation ${trackedRequestId.slice(0, 8)}…. Check the target session first, then click "Verify Receipt" to check the original operation without resending.`
            : `待核对原操作（${trackedRequestId.slice(0, 8)}…）：上次拍板投递结果尚未确认，请先查看目标会话，再点击“核对原操作”确认结果，系统不会自动重发。`,
        );
      } else if (errCode === 'host_upgrade_required') {
        setActionError(
          isEn
            ? 'This Pier host version does not support server-side escalation resolution. Please upgrade Pier or use the status buttons below.'
            : '当前 Pier 宿主版本不支持服务端拍板，请升级 Pier 宿主后重试，或直接使用下方状态按钮。',
        );
      } else if (
        errCode === 'escalation_already_resolved' ||
        errCode === 'escalation_revision_mismatch'
      ) {
        clearPendingForDelegation(d.id);
        await refreshWorkspaceNow().catch(() => {});
        setActionError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Escalation state changed; refreshed.'
              : '升级状态已变更，已自动刷新。',
        );
      } else {
        if (errCode !== 'escalation_resolve_in_progress') {
          clearPendingForDelegation(d.id);
          await refreshWorkspaceNow().catch(() => {});
        }
        setActionError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to send decision.'
              : '发送拍板意见失败，请重试或直接点击下方状态按钮。',
        );
      }
    } finally {
      setBusyId('');
      setBusyOptionKey('');
    }
  }

  return (
    <section
      className="matter-escalation-strip"
      data-testid="thread-escalation-strip"
      aria-label={isEn ? 'Escalations awaiting your decision' : '待人工拍板事项'}
    >
      <div className="matter-escalation-stack">
        {actionError && (
          <div className="matter-esc-error" role="alert">
            <span>{actionError}</span>
            <button
              type="button"
              className="matter-esc-error-close"
              aria-label={isEn ? 'Dismiss error' : '关闭提示'}
              onClick={() => setActionError('')}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        )}
        {entries.map(({ delegation: d, viewRole }) => {
          const isBusy = busyId === d.id;
          const matter = matterModel.matterById.get(d.matterId);
          const childSession = sessionsById.get(d.childSessionId);
          const childTitle = childSession?.title || d.childSessionId.slice(-12);
          const reason =
            d.escalation?.reason ||
            d.lastSummary ||
            (isEn
              ? 'This delegated task needs your decision to continue.'
              : '该托管子任务已触发人工升级，请拍板决定下一步。');
          const options = d.escalation?.options ?? [];
          const hasOptions = options.length > 0;
          const longReason = isLongReason(reason);
          const reasonExpanded = !!expandedReasons[d.id];
          const isCollapsed = !!collapsedCards[d.id];
          const pendingCardEntry = findPendingCardEntry(d, pendingResolves);

          if (isCollapsed) {
            return (
              <article
                key={d.id}
                className="matter-escalation-card is-collapsed"
                data-testid="thread-escalation-card"
                data-delegation-id={d.id}
                data-view-role={viewRole}
                data-collapsed="true"
              >
                <div className="matter-esc-collapsed-row">
                  <span className="matter-esc-badge">
                    <Icon name="alert" size={12} />
                    <span>
                      {viewRole === 'supervisor'
                        ? isEn
                          ? 'Child Needs Decision'
                          : '子任务待拍板'
                        : isEn
                          ? 'Needs Decision'
                          : '待人工拍板'}
                    </span>
                  </span>
                  <span className="matter-esc-collapsed-sep" aria-hidden="true">
                    ·
                  </span>
                  <span
                    className="matter-esc-collapsed-summary"
                    title={viewRole === 'supervisor' ? childTitle : d.goal}
                  >
                    {viewRole === 'supervisor' ? childTitle : d.goal}
                  </span>
                  {hasOptions && (
                    <>
                      <span className="matter-esc-collapsed-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="matter-esc-collapsed-count">
                        {isEn
                          ? `${options.length} option${options.length > 1 ? 's' : ''} to choose`
                          : `${options.length} 个方案待选`}
                      </span>
                    </>
                  )}
                  <button
                    type="button"
                    className="matter-esc-collapse-btn"
                    data-testid="escalation-collapse-btn"
                    aria-expanded="false"
                    onClick={() => setCollapsedCards((prev) => ({ ...prev, [d.id]: false }))}
                  >
                    <span>{isEn ? 'Expand' : '展开'}</span>
                    <Icon name="chevronDown" size={12} />
                  </button>
                </div>
              </article>
            );
          }

          return (
            <article
              key={d.id}
              className="matter-escalation-card"
              data-testid="thread-escalation-card"
              data-delegation-id={d.id}
              data-view-role={viewRole}
              data-collapsed="false"
            >
              <div className="matter-esc-head">
                <span className="matter-esc-badge">
                  <Icon name="alert" size={12} />
                  <span>
                    {viewRole === 'supervisor'
                      ? isEn
                        ? 'Child Needs Decision'
                        : '子任务待拍板'
                      : isEn
                        ? 'Needs Decision'
                        : '待人工拍板'}
                  </span>
                </span>
                {viewRole === 'supervisor' && (
                  <button
                    type="button"
                    className="matter-esc-child-link"
                    data-testid="escalation-child-link"
                    title={
                      isEn ? `Open child session: ${childTitle}` : `切换到子会话：${childTitle}`
                    }
                    onClick={() => host.selectSession(d.childSessionId)}
                  >
                    <span>{childTitle}</span>
                    <Icon name="arrowRight" size={11} />
                  </button>
                )}
                {matter && (
                  <button
                    type="button"
                    className="matter-esc-matter-link"
                    title={isEn ? `Open matter: ${matter.title}` : `打开事项：${matter.title}`}
                    onClick={() => open(matter.id)}
                  >
                    <Icon name="folder" size={11} />
                    <span>{matter.title}</span>
                  </button>
                )}
                <span className="matter-esc-head-tail">
                  <span className="matter-esc-rounds">
                    {isEn
                      ? `${d.autoRounds}/${d.maxAutoRounds} rounds`
                      : `自动 ${d.autoRounds}/${d.maxAutoRounds} 轮`}
                  </span>
                  <button
                    type="button"
                    className="matter-esc-collapse-btn"
                    data-testid="escalation-collapse-btn"
                    aria-expanded="true"
                    title={
                      isEn
                        ? 'Collapse to 1-line bar to inspect messages below'
                        : '收起为单行提醒条，方便查看下方对话'
                    }
                    onClick={() => setCollapsedCards((prev) => ({ ...prev, [d.id]: true }))}
                  >
                    <span>{isEn ? 'Collapse' : '收起'}</span>
                  </button>
                </span>
              </div>

              <p className="matter-esc-goal" title={d.goal}>
                <strong>{isEn ? 'Goal' : '任务目标'}</strong>
                <span>{d.goal}</span>
              </p>

              <div className="matter-esc-reason-wrap">
                <p
                  className={
                    'matter-esc-reason' + (longReason && !reasonExpanded ? ' is-clamped' : '')
                  }
                  data-testid="escalation-reason"
                >
                  {reason}
                </p>
                {longReason && (
                  <button
                    type="button"
                    className="matter-esc-reason-toggle"
                    data-testid="escalation-reason-toggle"
                    aria-expanded={reasonExpanded}
                    onClick={() => setExpandedReasons((prev) => ({ ...prev, [d.id]: !prev[d.id] }))}
                  >
                    {reasonExpanded
                      ? isEn
                        ? 'Show less'
                        : '收起'
                      : isEn
                        ? 'Expand full details'
                        : '展开完整说明'}
                  </button>
                )}
              </div>

              {pendingCardEntry && (
                <div
                  className="matter-esc-pending-notice"
                  role="status"
                  data-testid="escalation-pending-verify"
                >
                  <span>
                    {isEn
                      ? `Pending verification for operation ${pendingCardEntry.requestId.slice(0, 8)}… — click to check receipt without resending.`
                      : `待核对原操作（${pendingCardEntry.requestId.slice(0, 8)}…）：上次投递结果未确认，点击可核对回执（不会自动重发）。`}
                  </span>
                  <button
                    type="button"
                    className="matter-esc-btn"
                    data-testid="escalation-verify-btn"
                    disabled={isBusy || !canReply || !serverResolveSupported}
                    onClick={() =>
                      void handleOptionDecision(
                        d,
                        pendingCardEntry.target,
                        pendingCardEntry.optionIndex,
                        `${d.id}:${pendingCardEntry.optionIndex}`,
                        pendingCardEntry.requestId,
                      )
                    }
                  >
                    {isEn ? 'Verify Receipt' : '核对原操作'}
                  </button>
                </div>
              )}

              {!serverResolveSupported && hasOptions && (
                <div
                  className="matter-esc-pending-notice"
                  role="status"
                  data-testid="escalation-host-upgrade-hint"
                >
                  <span>
                    {isEn
                      ? 'Current Pier host version does not support server-side decision actions. Upgrade Pier host or use the status buttons below.'
                      : '当前 Pier 宿主版本不支持快捷拍板，请升级 Pier 宿主或使用下方状态按钮。'}
                  </span>
                </div>
              )}

              {hasOptions && (
                <div
                  className="matter-esc-decision-box"
                  data-testid="escalation-decision-box"
                  role="group"
                  aria-label={isEn ? 'Choose a decision' : '请选择处理方案'}
                >
                  <div className="matter-esc-decision-head">
                    <strong className="matter-esc-decision-title">
                      {isEn ? 'Choose a decision' : '请选择处理方案'}
                    </strong>
                    <span className="matter-esc-decision-sub">
                      {canReply
                        ? isEn
                          ? 'Click an option to reply & resume'
                          : '点击选项直接拍板并恢复托管'
                        : isEn
                          ? 'Session cannot accept replies right now; use actions below'
                          : '当前会话暂不可回复，请使用下方操作'}
                    </span>
                  </div>
                  <div className="matter-esc-options-list">
                    {options.map((opt, idx) => {
                      const optKey = `${d.id}:${idx}`;
                      const isSendingThis = busyOptionKey === optKey;
                      const badge = optionLetters[idx] ?? String(idx + 1);
                      return (
                        <button
                          key={idx}
                          type="button"
                          className={'matter-esc-option-btn' + (isSendingThis ? ' is-sending' : '')}
                          data-testid="escalation-option-btn"
                          disabled={isBusy || !canReply || !serverResolveSupported}
                          title={
                            !serverResolveSupported
                              ? isEn
                                ? 'Upgrade Pier host to enable server-side decision actions, or use status actions below'
                                : '请升级 Pier 宿主以启用快捷拍板，或使用下方状态按钮'
                              : canReply
                                ? isEn
                                  ? `Send "${opt}" and resume delegation`
                                  : `发送拍板意见「${opt}」并恢复托管`
                                : isEn
                                  ? 'Session cannot accept replies right now; use status actions below'
                                  : '当前会话暂不可回复，可直接通过下方按钮更新托管状态'
                          }
                          onClick={() => void handleOptionDecision(d, viewRole, idx, optKey)}
                        >
                          <span className="matter-esc-option-key" aria-hidden="true">
                            {badge}
                          </span>
                          <span className="matter-esc-option-text">{opt}</span>
                          <span className="matter-esc-option-cta" aria-hidden="true">
                            {isSendingThis
                              ? isEn
                                ? 'Sending…'
                                : '发送中…'
                              : isEn
                                ? 'Choose →'
                                : '选择 →'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className={'matter-esc-actions' + (hasOptions ? ' is-secondary-bar' : '')}>
                {hasOptions && (
                  <span className="matter-esc-actions-label">
                    {isEn ? 'Other actions' : '其他操作'}
                  </span>
                )}
                <button
                  type="button"
                  className={'matter-esc-btn' + (hasOptions ? ' is-secondary' : ' is-primary')}
                  data-testid="escalation-complete-btn"
                  disabled={isBusy}
                  onClick={() => void handleStatusAction(d, 'completed')}
                >
                  <Icon name="check" size={12} />
                  <span>{isEn ? 'Mark Completed' : '标为已完成'}</span>
                </button>
                <button
                  type="button"
                  className={'matter-esc-btn' + (hasOptions ? ' is-secondary' : '')}
                  data-testid="escalation-resume-btn"
                  disabled={isBusy}
                  onClick={() => void handleStatusAction(d, 'active')}
                >
                  <span>{isEn ? 'Resume Delegation' : '恢复托管'}</span>
                </button>
                <button
                  type="button"
                  className="matter-esc-btn is-danger"
                  data-testid="escalation-cancel-btn"
                  disabled={isBusy}
                  onClick={() => void handleStatusAction(d, 'cancelled')}
                >
                  <span>{isEn ? 'Cancel Delegation' : '取消托管'}</span>
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
