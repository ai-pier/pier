import type { Session } from '@ai-pier/core';
import type { SidebarSessionMenuItem } from '@ai-pier/core/plugin';
import {
  type DelegationStatus,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterSessionWorkState,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { MattersClient } from '../client.ts';
import { getDelegationForBinding, type MatterModel } from './sidebar-model.ts';
import type { MatterErrorTitle } from './web-errors.ts';

export type SessionActions = ReturnType<typeof createSessionActions>;
export function createSessionActions({
  client,
  getWorkspace,
  refreshWorkspaceNow,
  clearActionError,
  showActionError,
  openPromoteModal,
  quickPromote,
  isQuickPromoting,
  onStateChange,
}: {
  client: MattersClient;
  getWorkspace(): MatterWorkspaceSnapshot | undefined;
  refreshWorkspaceNow(): Promise<void>;
  clearActionError(): void;
  showActionError(error: unknown, title: MatterErrorTitle): void;
  openPromoteModal(session: Session): void;
  quickPromote(session: Session, isEn: boolean): Promise<void>;
  isQuickPromoting(sessionId: string): boolean;
  onStateChange?(): void;
}) {
  const pendingRoleSessionIds = new Set<string>();
  function isRoleUpdating(sessionId: string): boolean {
    return pendingRoleSessionIds.has(sessionId);
  }
  async function resolveNeedsHumanInSidebar(
    session: Session,
    dismissCore?: (s: Session) => void,
    matterId?: string,
  ) {
    const workspace = getWorkspace();
    const targetMatterId =
      matterId ??
      workspace?.bindings.find((b) => b.sessionId === session.id && b.focused !== false)?.matterId;
    const targets = (workspace?.delegations ?? []).filter(
      (d) =>
        d.status === 'needs-human' &&
        d.childSessionId === session.id &&
        (!targetMatterId || d.matterId === targetMatterId),
    );
    const now = new Date().toISOString();
    try {
      if (targets.length > 0) {
        await Promise.all(
          targets.map((d) =>
            client.updateDelegation(d.id, {
              status: 'paused-by-human',
              lastSummary: '用户已在侧边栏一键解除待拍板告警。',
              ...(d.escalation && {
                escalation: {
                  ...d.escalation,
                  resolvedAt: d.escalation.resolvedAt ?? now,
                  resolution: d.escalation.resolution ?? '侧边栏一键解除待拍板',
                },
              }),
            }),
          ),
        );
      }
      dismissCore?.(session);
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '解除待拍板告警失败',
        en: 'Failed to clear decision alert',
      });
    }
  }
  async function assign(sessionId: string, matterId: string | null) {
    try {
      if (matterId)
        await client.assignSessionMatter(matterId, {
          sessionId,
          role: 'member',
          contextMode: 'organize',
        });
      else await client.unassignSessionMatter(sessionId);
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(
        err,
        matterId
          ? { zh: '归入事项失败', en: 'Failed to assign to matter' }
          : { zh: '移出事项失败', en: 'Failed to remove from matter' },
      );
    }
  }
  async function setSessionWorkState(
    sessionId: string,
    workState: MatterSessionWorkState,
    matterId?: string,
  ) {
    try {
      await client.updateMatterSessionIndex(sessionId, {
        workState,
        ...(matterId && { matterId }),
      });
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '更新会话状态失败',
        en: 'Failed to update session state',
      });
    }
  }
  async function settleAndSetWorkState(
    sessionId: string,
    workState: MatterSessionWorkState,
    delegationAction: 'complete' | 'cancel',
    matterId?: string,
  ) {
    try {
      const workspace = getWorkspace();
      const targetMatterId =
        matterId ??
        workspace?.bindings.find((b) => b.sessionId === sessionId && b.focused !== false)?.matterId;
      const openForChild = (workspace?.delegations ?? []).filter(
        (d) =>
          d.childSessionId === sessionId &&
          (!targetMatterId || d.matterId === targetMatterId) &&
          d.status !== 'completed' &&
          d.status !== 'cancelled',
      );
      if (openForChild.length > 0) {
        const now = new Date().toISOString();
        const targetStatus: DelegationStatus =
          delegationAction === 'complete' ? 'completed' : 'cancelled';
        await Promise.all(
          openForChild.map((d) =>
            client.updateDelegation(d.id, {
              status: targetStatus,
              ...(d.status === 'needs-human' &&
                d.escalation && {
                  escalation: {
                    ...d.escalation,
                    resolvedAt: d.escalation.resolvedAt ?? now,
                    resolution:
                      d.escalation.resolution ??
                      (delegationAction === 'complete'
                        ? '用户已验收通过并收口'
                        : '用户已取消托管并归档'),
                  },
                }),
            }),
          ),
        );
      }
      await client.updateMatterSessionIndex(sessionId, {
        workState,
        ...(targetMatterId && { matterId: targetMatterId }),
      });
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '收口托管状态失败',
        en: 'Failed to settle delegation',
      });
    }
  }
  async function setSessionRole(matterId: string, sessionId: string, role: MatterSessionRole) {
    if (pendingRoleSessionIds.has(sessionId)) return;
    pendingRoleSessionIds.add(sessionId);
    onStateChange?.();
    try {
      await client.assignSessionMatter(matterId, {
        sessionId,
        role,
        contextMode: role === 'coordinator' ? 'collaborate' : 'organize',
      });
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '更新事项角色失败',
        en: 'Failed to update matter role',
      });
    } finally {
      pendingRoleSessionIds.delete(sessionId);
      onStateChange?.();
    }
  }

  function buildMatterTargetMenuItems(
    m: MatterModel,
    excludeMatterId: string | undefined,
    onPickMatter: (matterId: string) => void,
  ): SidebarSessionMenuItem[] {
    const out: SidebarSessionMenuItem[] = [];
    const walk = (parentId: string, depth: number) => {
      for (const item of m.childrenByParent.get(parentId) ?? []) {
        if (item.id !== excludeMatterId) {
          out.push({
            id: `matter-${item.id}`,
            label: item.title,
            icon: 'folder',
            ...(depth > 0 && { indent: depth }),
            onSelect: () => onPickMatter(item.id),
          });
        }
        walk(item.id, depth + 1);
      }
    };
    walk('__root__', 0);
    return out;
  }

  function buildSessionMenuItems(
    m: MatterModel,
    s: Session,
    opts: { isEn: boolean; isMuted?: boolean; binding?: MatterSessionBinding },
  ): SidebarSessionMenuItem[] {
    const { isEn, isMuted = false } = opts;
    const binding = opts.binding ?? m.bindingBySession.get(s.id);
    if (!binding && m.coordinatorIds.has(s.id)) {
      const targets = buildMatterTargetMenuItems(m, undefined, (id) => {
        void setSessionRole(id, s.id, 'coordinator');
      });
      return [
        {
          id: 'assign-matter',
          label: isEn ? 'Link to Matter' : '关联事项',
          icon: 'folder',
          emphasis: 'primary',
          disabled: isRoleUpdating(s.id),
          children: [
            {
              id: 'start-matter-coordinator',
              label: isEn ? 'Create and Link a Matter…' : '新建事项并关联…',
              icon: 'folder',
              onSelect: () => openPromoteModal(s),
            },
            ...targets,
          ],
        },
      ];
    }
    if (!binding) {
      const promoting = isQuickPromoting(s.id);
      const items: SidebarSessionMenuItem[] = [
        {
          id: 'quick-promote-matter',
          label: isEn ? 'Promote to Matter Lead' : '一键升格为事项主控',
          description: isEn ? 'Instant upgrade · no form' : '零表单原地升格',
          icon: 'star',
          emphasis: 'primary',
          disabled: promoting,
          onSelect: () => void quickPromote(s, isEn),
        },
        {
          id: 'start-matter-coordinator',
          label: isEn ? 'Promote with Related Sessions…' : '带关联会话与托管创建…',
          icon: 'folder',
          disabled: promoting,
          onSelect: () => openPromoteModal(s),
        },
      ];
      if (m.activeMatters.length > 0) {
        const targets = buildMatterTargetMenuItems(m, undefined, (targetId) => {
          void assign(s.id, targetId);
        });
        if (targets.length > 0) {
          items.push({
            id: 'assign-matter',
            label: isEn ? 'Assign to Matter…' : '归入事项…',
            icon: 'folder',
            dividerBefore: true,
            children: targets,
          });
        }
      }
      return items;
    }

    const del = getDelegationForBinding(m, binding);
    const isReviewing = del?.status === 'reviewing';
    const isActiveOrApproval = del?.status === 'active' || del?.status === 'waiting-approval';
    const isNeedsHuman = del?.status === 'needs-human';
    const isPaused = del?.status === 'paused-by-human';
    const moveTargets = buildMatterTargetMenuItems(m, binding.matterId, (targetId) => {
      void assign(s.id, targetId);
    });
    const items: SidebarSessionMenuItem[] = [];
    if (isMuted) {
      items.push({
        id: 'restore',
        label: isEn ? 'Restore to Active' : '恢复活跃',
        icon: 'restore',
        onSelect: () => void setSessionWorkState(s.id, 'active', binding.matterId),
      });
    } else {
      const isCoordinator = binding.role === 'coordinator';
      if (isReviewing) {
        items.push({
          id: 'archive',
          label: isEn ? 'Accept & Archive' : '验收通过并归档',
          icon: 'archive',
          onSelect: () => void setSessionWorkState(s.id, 'archived', binding.matterId),
        });
        if (!isCoordinator) {
          items.push({
            id: 'mark-done',
            label: isEn ? 'Accept & Mark Done' : '验收通过并标为已完成',
            icon: 'check',
            onSelect: () => void setSessionWorkState(s.id, 'done', binding.matterId),
          });
        }
      } else if (isActiveOrApproval || isNeedsHuman) {
        items.push({
          id: 'archive',
          label: isEn ? 'Cancel Delegation & Archive' : '取消托管并归档',
          icon: 'archive',
          onSelect: () => void settleAndSetWorkState(s.id, 'archived', 'cancel', binding.matterId),
        });
        if (!isCoordinator && del?.status !== 'waiting-approval') {
          items.push({
            id: 'mark-done',
            label: isEn ? 'Accept & Mark Done' : '验收通过并标为已完成',
            icon: 'check',
            onSelect: () => void settleAndSetWorkState(s.id, 'done', 'complete', binding.matterId),
          });
        }
      } else if (isPaused) {
        items.push({
          id: 'archive',
          label: isEn ? 'Archive' : '归档',
          icon: 'archive',
          onSelect: () => void settleAndSetWorkState(s.id, 'archived', 'cancel', binding.matterId),
        });
        if (!isCoordinator) {
          items.push({
            id: 'mark-done',
            label: isEn ? 'Mark as Done' : '标为已完成',
            icon: 'check',
            onSelect: () => void settleAndSetWorkState(s.id, 'done', 'complete', binding.matterId),
          });
        }
      } else {
        items.push({
          id: 'archive',
          label: isEn ? 'Archive' : '归档',
          icon: 'archive',
          onSelect: () => void setSessionWorkState(s.id, 'archived', binding.matterId),
        });
        if (!isCoordinator) {
          items.push({
            id: 'mark-done',
            label: isEn ? 'Mark as Done' : '标为已完成',
            icon: 'check',
            onSelect: () => void setSessionWorkState(s.id, 'done', binding.matterId),
          });
        }
      }
      const hasExistingLead = (m.bindingsByMatter.get(binding.matterId) ?? []).some(
        (b) => b.role === 'coordinator' && b.workState !== 'archived' && b.sessionId !== s.id,
      );
      items.push({
        id: 'toggle-role',
        label:
          binding.role === 'coordinator'
            ? isEn
              ? 'Demote from Lead'
              : '取消主控'
            : hasExistingLead
              ? isEn
                ? 'Set as Co-Lead'
                : '设为并列主控'
              : isEn
                ? 'Set as Lead'
                : '设为主控',
        ...(binding.role !== 'coordinator' &&
          hasExistingLead && {
            description: isEn ? 'Work alongside current lead' : '可与现有主控并行协同',
          }),
        icon: 'star',
        dividerBefore: true,
        disabled: pendingRoleSessionIds.has(s.id),
        onSelect: () =>
          void setSessionRole(
            binding.matterId,
            s.id,
            binding.role === 'coordinator' ? 'member' : 'coordinator',
          ),
      });
    }
    if (moveTargets.length > 0) {
      items.push({
        id: 'move-matter',
        label: isEn ? 'Move to Matter…' : '移动到其他事项…',
        icon: 'folder',
        dividerBefore: isMuted,
        children: moveTargets,
      });
    }
    items.push({
      id: 'unassign',
      label: isEn ? 'Remove from Matter' : '移出事项（回到独立）',
      icon: 'logout',
      tone: 'danger',
      dividerBefore: true,
      onSelect: () => void assign(s.id, null),
    });
    return items;
  }

  async function archiveMatter(matterId: string): Promise<boolean> {
    try {
      await client.updateMatter(matterId, { status: 'archived' });
      clearActionError();
      await refreshWorkspaceNow();
      return true;
    } catch (err) {
      showActionError(err, {
        zh: '归档事项失败',
        en: 'Failed to archive matter',
      });
      return false;
    }
  }

  return {
    assign,
    archiveMatter,
    buildSessionMenuItems,
    resolveNeedsHumanInSidebar,
    setSessionRole,
    isRoleUpdating,
    setSessionWorkState,
    settleAndSetWorkState,
  };
}
