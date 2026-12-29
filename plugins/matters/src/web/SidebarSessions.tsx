import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { sessionRecencyAt, type Session } from '@ai-pier/core';
import type {
  PierWebSlotContexts,
  SidebarSessionAction,
  SidebarSessionMenuItem,
  SidebarSessionPill,
  SidebarSessionRowHandle,
} from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterSessionRole,
} from '../model.ts';
import {
  delegationShortLabel,
  delegationPillTone,
  getDelegationForBinding,
  getNeedsHumanForBinding,
  isSessionBusy,
  isFocusVisibleSession,
  summarizeSupervisedDelegations,
  type MatterModel,
} from './sidebar-model.ts';
import type { SessionActions } from './session-actions.ts';
import { cleanSessionTitle, stripMarkdownInline } from './escalation-format.ts';
type SidebarContext = PierWebSlotContexts['sidebar.top'];
function serializeMenuItems(items?: readonly SidebarSessionMenuItem[]): string {
  if (!items?.length) return '';
  return items
    .map(
      (item) =>
        `${item.id}:${item.label}:${item.description ?? ''}:${item.indent ?? 0}:${item.disabled ? 1 : 0}:${item.tone ?? ''}:${item.emphasis ?? ''}:(${serializeMenuItems(item.children)})`,
    )
    .join('|');
}

function HostSessionRow({
  session,
  pinnable,
  pills,
  indent,
  muted,
  unread,
  onRowClick,
  subtitle,
  subtitleTitle,
  action,
  quickAction,
  menuItems,
  mountSessionRow,
}: {
  session: Session;
  pinnable?: boolean;
  pills?: readonly SidebarSessionPill[];
  indent?: number;
  muted?: boolean;
  unread?: boolean;
  onRowClick?: () => void;
  subtitle?: string;
  subtitleTitle?: string;
  action?: SidebarSessionAction;
  quickAction?: SidebarSessionAction;
  menuItems?: readonly SidebarSessionMenuItem[];
  mountSessionRow: PierWebSlotContexts['sidebar.top']['mountSessionRow'];
}) {
  const ref = useRef<HTMLLIElement>(null);
  const handleRef = useRef<SidebarSessionRowHandle | undefined>(undefined);
  const actionRef = useRef<SidebarSessionAction | undefined>(action);
  actionRef.current = action;
  const quickActionRef = useRef<SidebarSessionAction | undefined>(quickAction);
  quickActionRef.current = quickAction;
  const stableAction = useMemo<SidebarSessionAction | undefined>(
    () =>
      action
        ? {
            label: action.label,
            title: action.title,
            icon: action.icon,
            testId: action.testId,
            onClick: () => actionRef.current?.onClick(),
          }
        : undefined,
    [action?.label, action?.title, action?.icon, action?.testId, Boolean(action)],
  );
  const stableQuickAction = useMemo<SidebarSessionAction | undefined>(
    () =>
      quickAction
        ? {
            label: quickAction.label,
            title: quickAction.title,
            icon: quickAction.icon,
            testId: quickAction.testId,
            onClick: () => quickActionRef.current?.onClick(),
          }
        : undefined,
    [
      quickAction?.label,
      quickAction?.title,
      quickAction?.icon,
      quickAction?.testId,
      Boolean(quickAction),
    ],
  );
  const pillSig = pills?.map((p) => `${p.label}:${p.tone ?? ''}:${p.title ?? ''}`).join('|') ?? '';
  const actionSig = stableAction
    ? `${stableAction.label}:${stableAction.title ?? ''}:${stableAction.icon ?? ''}:${stableAction.testId ?? ''}`
    : '';
  const quickSig = stableQuickAction
    ? `${stableQuickAction.label}:${stableQuickAction.title ?? ''}:${stableQuickAction.icon ?? ''}:${stableQuickAction.testId ?? ''}`
    : '';
  const menuSig = serializeMenuItems(menuItems);
  const sig = `${indent ?? 0}#${muted ? 1 : 0}#${pinnable ? 1 : 0}#${pillSig}#${subtitle ?? ''}#${subtitleTitle ?? ''}#${actionSig}#${quickSig}#${menuSig}`;
  const lastSigRef = useRef<string>('');
  const lastSessionRef = useRef<Session | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = mountSessionRow(el, {
      session,
      pinnable,
      pills,
      indent,
      muted,
      subtitle,
      subtitleTitle,
      action: stableAction,
      quickAction: stableQuickAction,
      menuItems,
    });
    handleRef.current = handle;
    lastSessionRef.current = session;
    lastSigRef.current = sig;
    return () => {
      handle.dispose();
      handleRef.current = undefined;
    };
  }, [mountSessionRow]);
  useLayoutEffect(() => {
    if (lastSessionRef.current === session && lastSigRef.current === sig) return;
    lastSessionRef.current = session;
    lastSigRef.current = sig;
    handleRef.current?.update({
      session,
      pinnable,
      pills,
      indent,
      muted,
      subtitle,
      subtitleTitle,
      action: stableAction,
      quickAction: stableQuickAction,
      menuItems,
    });
  }, [
    session,
    sig,
    pinnable,
    pills,
    indent,
    muted,
    subtitle,
    subtitleTitle,
    stableAction,
    stableQuickAction,
    menuItems,
  ]);
  return (
    <li
      ref={ref}
      className="session-item"
      data-coord-unread={unread ? 'true' : undefined}
      onClick={
        onRowClick
          ? (event) => {
              if ((event.target as HTMLElement | null)?.closest('.session-row')) {
                onRowClick();
              }
            }
          : undefined
      }
    />
  );
}

export function createSessionRows(
  matterModel: MatterModel,
  filteredById: ReadonlyMap<string, Session>,
  allById: ReadonlyMap<string, Session>,
  { isEn, dismissals, dismiss, dismissible, mountSessionRow }: SidebarContext,
  actions: SessionActions,
  nowMs = Date.now(),
) {
  const {
    resolveNeedsHumanInSidebar,
    setSessionWorkState,
    settleAndSetWorkState,
    buildSessionMenuItems,
  } = actions;
  function renderSessionItem(
    s: Session,
    extra?: {
      role?: MatterSessionRole;
      delegation?: MatterDelegation;
      indent?: number;
      muted?: boolean;
      matterTag?: string;
      replyPreview?: string;
      unread?: boolean;
      onRowClick?: () => void;
    },
  ) {
    const binding = matterModel.bindingBySession.get(s.id);
    const del = extra?.delegation ?? getDelegationForBinding(matterModel, binding, s.id);
    const delLabel = del ? delegationShortLabel[del.status][isEn ? 'en' : 'zh'] : undefined;
    const escalatedList = getNeedsHumanForBinding(matterModel, binding, s.id);
    const primaryEsc = escalatedList[0];
    const escReason =
      cleanSessionTitle(
        primaryEsc?.escalation?.reason,
        stripMarkdownInline(primaryEsc?.lastSummary ?? primaryEsc?.goal ?? ''),
      ) || undefined;
    const pills: SidebarSessionPill[] = [];
    if (extra?.matterTag) {
      pills.push({ label: extra.matterTag, tone: 'muted' });
    }
    if (extra?.role === 'coordinator' || (!extra?.role && matterModel.coordinatorIds.has(s.id))) {
      pills.push({ label: isEn ? 'Lead' : '主控', tone: 'neutral' });
    }
    // Deduplicate: when already displaying live green "执行中" (running or non-blocking waiting[]),
    // omit redundant "托管中" and contradictory "待验收" pills on the child row.
    const selfBlocking =
      s.activity.state === 'waiting-approval' || s.activity.state === 'waiting-input';
    const childShowsLiveRunning = isSessionBusy(s) && !selfBlocking;
    const redundantActivePill =
      (del?.status === 'active' || del?.status === 'reviewing') && childShowsLiveRunning;
    if (
      del &&
      del.status !== 'completed' &&
      del.status !== 'cancelled' &&
      delLabel &&
      !redundantActivePill
    ) {
      const pillTitle =
        del.status === 'needs-human'
          ? isEn
            ? `Decision needed: ${escReason || del.goal}`
            : `待拍板：${escReason || del.goal}`
          : undefined;
      pills.push({
        label: delLabel,
        tone: delegationPillTone(del.status),
        ...(pillTitle && { title: pillTitle }),
      });
    }
    if (!isSessionBusy(s) && !selfBlocking) {
      const supSummary = summarizeSupervisedDelegations(matterModel, s.id, allById);
      const formatTitles = (items: typeof supSummary.runningItems) =>
        items.map((item) =>
          cleanSessionTitle(
            item.session?.title,
            item.delegation.goal || item.delegation.childSessionId.slice(-12),
          ),
        );
      if (supSummary.waitingApproval > 0) {
        const titles = formatTitles(supSummary.waitingApprovalItems);
        pills.push({
          label: isEn
            ? `${supSummary.waitingApproval} approval`
            : `${supSummary.waitingApproval} 待审批`,
          tone: 'warning',
          title: isEn
            ? `Subtasks awaiting approval: ${titles.join(', ')}`
            : `待审批子任务：${titles.join('、')}`,
        });
      } else if (supSummary.waitingInput > 0) {
        const titles = formatTitles(supSummary.waitingInputItems);
        pills.push({
          label: isEn ? `${supSummary.waitingInput} input` : `${supSummary.waitingInput} 待输入`,
          tone: 'warning',
          title: isEn
            ? `Subtasks awaiting input: ${titles.join(', ')}`
            : `待输入子任务：${titles.join('、')}`,
        });
      } else if (supSummary.running > 0) {
        const titles = formatTitles(supSummary.runningItems);
        pills.push({
          label: isEn
            ? supSummary.running === 1
              ? '1 subtask running'
              : `${supSummary.running} subtasks running`
            : `${supSummary.running} 子任务运行中`,
          tone: 'active',
          title: isEn
            ? `Running subtasks: ${titles.join(', ')}`
            : `运行中子任务：${titles.join('、')}`,
        });
      } else if (supSummary.reviewing > 0) {
        const titles = formatTitles(supSummary.reviewingItems);
        pills.push({
          label: isEn ? `${supSummary.reviewing} to review` : `${supSummary.reviewing} 待验收`,
          tone: 'warning',
          title: isEn
            ? `Subtasks to review: ${titles.join(', ')}`
            : `待验收子任务：${titles.join('、')}`,
        });
      }
    }
    const subtitle = primaryEsc ? escReason : extra?.replyPreview || undefined;
    const subtitleTitle = primaryEsc
      ? isEn
        ? `Decision needed: ${escReason}`
        : `待人工拍板：${escReason}`
      : extra?.replyPreview || undefined;
    const action: SidebarSessionAction | undefined = primaryEsc
      ? {
          label: isEn ? 'Clear decision alert' : '解除待拍板告警',
          title: isEn
            ? 'Acknowledge and clear from Attention (pauses delegation)'
            : '一键解除待拍板告警（转为人工接管并移出待介入）',
          icon: 'close',
          onClick: () => {
            void resolveNeedsHumanInSidebar(
              s,
              dismissible.has(s.id) ? dismiss : undefined,
              binding?.matterId ?? primaryEsc.matterId,
            );
          },
        }
      : undefined;
    const isStandalone = !binding;
    const isMuted = Boolean(extra?.muted);
    const isBlockingDelegation = del?.status === 'active' || del?.status === 'waiting-approval';
    const quickAction: SidebarSessionAction | undefined =
      !isStandalone && !action && (isMuted || !isBlockingDelegation)
        ? isMuted
          ? {
              label: isEn ? 'Restore to active' : '恢复活跃',
              title: isEn ? 'Restore back to active list' : '一键恢复到活跃列表',
              icon: 'restore',
              testId: 'session-quick-restore-btn',
              onClick: () => void setSessionWorkState(s.id, 'active'),
            }
          : del?.status === 'reviewing'
            ? {
                label: isEn ? 'Accept & Archive' : '验收通过并归档',
                title: isEn
                  ? 'Complete review and archive to Completed & History'
                  : '验收通过并归档到「已完成与历史」',
                icon: 'archive',
                testId: 'session-quick-archive-btn',
                onClick: () => void setSessionWorkState(s.id, 'archived'),
              }
            : del?.status === 'paused-by-human'
              ? {
                  label: isEn ? 'Archive' : '归档',
                  title: isEn ? 'Archive to Completed & History' : '一键归档到「已完成与历史」',
                  icon: 'archive',
                  testId: 'session-quick-archive-btn',
                  onClick: () =>
                    void settleAndSetWorkState(s.id, 'archived', 'cancel', binding.matterId),
                }
              : {
                  label: isEn ? 'Archive' : '归档',
                  title: isEn ? 'Archive to Completed & History' : '一键归档到「已完成与历史」',
                  icon: 'archive',
                  testId: 'session-quick-archive-btn',
                  onClick: () => void setSessionWorkState(s.id, 'archived'),
                }
        : undefined;
    const menuItems = buildSessionMenuItems(matterModel, s, { isEn, isMuted });
    return (
      <HostSessionRow
        key={s.id}
        session={s}
        pinnable={isStandalone}
        pills={pills.length ? pills : undefined}
        indent={extra?.indent}
        muted={extra?.muted}
        unread={extra?.unread}
        onRowClick={extra?.onRowClick}
        subtitle={subtitle}
        subtitleTitle={subtitleTitle}
        action={action}
        quickAction={quickAction}
        menuItems={menuItems}
        mountSessionRow={mountSessionRow}
      />
    );
  }

  function buildMatterSessionLists(matterId: string) {
    const bindings = matterModel.bindingsByMatter.get(matterId) ?? [];
    const visibleBindings = bindings.filter((b) => filteredById.has(b.sessionId));
    const visibleIds = new Set(visibleBindings.map((b) => b.sessionId));
    const bindingMap = new Map(visibleBindings.map((b) => [b.sessionId, b]));

    const activeBindings: MatterSessionBinding[] = [];
    const historyBindings: MatterSessionBinding[] = [];
    for (const b of visibleBindings) {
      const s = filteredById.get(b.sessionId);
      if (!s) continue;
      const del = getDelegationForBinding(matterModel, b);
      if (
        isFocusVisibleSession(s, b, del, matterModel.needsHumanMatterChildKeys, dismissals, nowMs)
      ) {
        activeBindings.push(b);
      } else {
        historyBindings.push(b);
      }
    }

    const renderOrderedGroup = (group: MatterSessionBinding[], muted: boolean): ReactNode[] => {
      const groupIds = new Set(group.map((b) => b.sessionId));
      const delegatedChildInGroup = new Set<string>();
      const childrenBySup = new Map<
        string,
        Array<{ session: Session; delegation: MatterDelegation }>
      >();
      for (const b of group) {
        const children = matterModel.delegationsBySupervisor.get(b.sessionId) ?? [];
        for (const d of children) {
          if (groupIds.has(d.childSessionId) && d.childSessionId !== b.sessionId) {
            delegatedChildInGroup.add(d.childSessionId);
            const list = childrenBySup.get(b.sessionId) ?? [];
            const childSession = filteredById.get(d.childSessionId);
            if (childSession && !list.some((x) => x.session.id === childSession.id)) {
              list.push({ session: childSession, delegation: d });
              childrenBySup.set(b.sessionId, list);
            }
          }
        }
      }

      const topBindings = group
        .filter((b) => !delegatedChildInGroup.has(b.sessionId))
        .sort((a, b) => {
          if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1;
          const sa = filteredById.get(a.sessionId);
          const sb = filteredById.get(b.sessionId);
          return (
            compareMatterTimestamps(
              sb ? sessionRecencyAt(sb) : '',
              sa ? sessionRecencyAt(sa) : '',
            ) || a.sessionId.localeCompare(b.sessionId)
          );
        });

      const rendered = new Set<string>();
      const renderBranch = (
        sessionId: string,
        indent: number,
        delegation?: MatterDelegation,
      ): ReactNode[] => {
        if (rendered.has(sessionId)) return [];
        const s = filteredById.get(sessionId);
        if (!s) return [];
        rendered.add(sessionId);
        const b = bindingMap.get(sessionId);
        const out: ReactNode[] = [
          renderSessionItem(s, { role: b?.role, delegation, indent, muted }),
        ];
        for (const child of childrenBySup.get(sessionId) ?? []) {
          out.push(...renderBranch(child.session.id, indent + 1, child.delegation));
        }
        return out;
      };

      const nodes: ReactNode[] = [];
      for (const b of topBindings) {
        nodes.push(...renderBranch(b.sessionId, 0));
      }
      for (const b of group) {
        if (!rendered.has(b.sessionId)) {
          nodes.push(...renderBranch(b.sessionId, 0));
        }
      }
      return nodes;
    };

    // Also check if history items were delegated under a visible active supervisor (for clean indent)
    return {
      totalCount: visibleIds.size,
      activeNodes: renderOrderedGroup(activeBindings, false),
      historyNodes: renderOrderedGroup(historyBindings, true),
      historyCount: historyBindings.length,
    };
  }

  return { renderSessionItem, buildMatterSessionLists };
}
