import { useEffect, useMemo, useState } from 'react';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { type MatterDelegation, type MatterWorkspaceSnapshot } from '../model.ts';
import { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { EscalationCard, type EscalationStatusAction } from './EscalationCard.tsx';
import { cleanSessionTitle } from './escalation-format.ts';
import {
  extractResolveErrorFields,
  findPendingCardEntry,
  loadPendingResolveMap,
  omitPendingForDelegation,
  persistPendingResolveMap,
  resolveDecisionRequest,
  type EscalationDecisionRef,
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
  const [busyDecisionKey, setBusyDecisionKey] = useState('');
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

  async function handleStatusAction(d: MatterDelegation, nextStatus: EscalationStatusAction) {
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

  async function handleDecision(
    d: MatterDelegation,
    target: 'child' | 'supervisor',
    decision: EscalationDecisionRef,
    busyKey: string,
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
      decision,
      explicitRequestId,
    );
    setBusyId(d.id);
    setBusyDecisionKey(busyKey);
    setActionError('');
    try {
      await client.resolveDelegationEscalation(d.id, {
        requestId,
        escalationRevision,
        target,
        ...decision,
      });
      clearPendingForDelegation(d.id);
      await refreshWorkspaceNow();
      host.refreshCatalog();
    } catch (err) {
      const { code: errCode, requestId: errRequestId } = extractResolveErrorFields(err);
      if (errCode === 'delivery_unknown') {
        const trackedRequestId = errRequestId || requestId;
        // Only persist local decision binding when THIS request owns trackedRequestId.
        // When another view/client started the claim (errRequestId !== requestId), rely on server-authoritative
        // `d.pendingEscalationClaim` refreshed below instead of mis-pairing requestId with this click's params.
        if (!errRequestId || errRequestId === requestId) {
          updatePendingResolves((prev) => ({
            ...prev,
            [key]: {
              delegationId: d.id,
              escalationRevision,
              target,
              ...decision,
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
      setBusyDecisionKey('');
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
          const childTitle = cleanSessionTitle(childSession?.title, d.childSessionId.slice(-12));
          const pendingCardEntry = findPendingCardEntry(d, pendingResolves);
          const pendingDecision: EscalationDecisionRef | undefined = pendingCardEntry
            ? pendingCardEntry.customText !== undefined
              ? { customText: pendingCardEntry.customText }
              : { optionIndex: pendingCardEntry.optionIndex }
            : undefined;
          return (
            <EscalationCard
              key={d.id}
              d={d}
              viewRole={viewRole}
              isEn={isEn}
              canReply={canReply}
              serverResolveSupported={serverResolveSupported}
              busy={isBusy}
              busyDecisionKey={busyDecisionKey}
              reasonExpanded={!!expandedReasons[d.id]}
              collapsed={!!collapsedCards[d.id]}
              pendingEntry={pendingCardEntry}
              matterTitle={matter?.title}
              childTitle={childTitle}
              onToggleCollapsed={() =>
                setCollapsedCards((prev) => ({ ...prev, [d.id]: !prev[d.id] }))
              }
              onToggleReason={() =>
                setExpandedReasons((prev) => ({ ...prev, [d.id]: !prev[d.id] }))
              }
              onOpenChild={() => host.selectSession(d.childSessionId)}
              onOpenMatter={() => open(d.matterId)}
              onOptionDecision={(optionIndex) =>
                void handleDecision(d, viewRole, { optionIndex }, `${d.id}:option:${optionIndex}`)
              }
              onCustomDecision={(text) =>
                void handleDecision(d, viewRole, { customText: text }, `${d.id}:custom`)
              }
              onVerify={() => {
                if (!pendingCardEntry || !pendingDecision) return;
                void handleDecision(
                  d,
                  pendingCardEntry.target,
                  pendingDecision,
                  `${d.id}:verify`,
                  pendingCardEntry.requestId,
                );
              }}
              onStatusAction={(next) => void handleStatusAction(d, next)}
            />
          );
        })}
      </div>
    </section>
  );
}
