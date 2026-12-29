import type { Session } from '@ai-pier/core';
import type { SidebarSessionAction } from '@ai-pier/core/plugin';
import type { MatterDelegation, MatterSessionBinding } from '../model.ts';
import type { SessionActions } from './session-actions.ts';
import {
  getDelegationForBinding,
  getNeedsHumanForBinding,
  type MatterModel,
} from './sidebar-model.ts';

export interface ResolvedSessionRowControls {
  binding: MatterSessionBinding | undefined;
  delegation: MatterDelegation | undefined;
  escalatedList: readonly MatterDelegation[];
  action: SidebarSessionAction | undefined;
  quickAction: SidebarSessionAction | undefined;
}

/**
 * Pure, framework-agnostic resolver for a sidebar session row's binding-scoped delegation,
 * escalation list, clear-alert action, and hover quick action.
 * Always honors the row's explicit `binding` over the global focused binding (`bindingBySession`)
 * so acting on an unfocused matter's row never mutates a different focused matter.
 */
export function resolveSessionRowControls(params: {
  matterModel: MatterModel;
  session: Session;
  binding?: MatterSessionBinding;
  delegation?: MatterDelegation;
  muted?: boolean;
  isEn: boolean;
  dismissible: ReadonlySet<string>;
  dismiss?: (s: Session) => void;
  actions: Pick<
    SessionActions,
    'resolveNeedsHumanInSidebar' | 'setSessionWorkState' | 'settleAndSetWorkState'
  >;
}): ResolvedSessionRowControls {
  const {
    matterModel,
    session: s,
    isEn,
    dismissible,
    dismiss,
    actions: { resolveNeedsHumanInSidebar, setSessionWorkState, settleAndSetWorkState },
  } = params;
  const binding = params.binding ?? matterModel.bindingBySession.get(s.id);
  const del = params.delegation ?? getDelegationForBinding(matterModel, binding, s.id);
  const escalatedList = getNeedsHumanForBinding(matterModel, binding, s.id);
  const primaryEsc = escalatedList[0];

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
  const isMuted = Boolean(params.muted);
  const isBlockingDelegation = del?.status === 'active' || del?.status === 'waiting-approval';
  const quickAction: SidebarSessionAction | undefined =
    !isStandalone && !action && (isMuted || !isBlockingDelegation)
      ? isMuted
        ? {
            label: isEn ? 'Restore to active' : '恢复活跃',
            title: isEn ? 'Restore back to active list' : '一键恢复到活跃列表',
            icon: 'restore',
            testId: 'session-quick-restore-btn',
            onClick: () => void setSessionWorkState(s.id, 'active', binding.matterId),
          }
        : del?.status === 'reviewing'
          ? {
              label: isEn ? 'Accept & Archive' : '验收通过并归档',
              title: isEn
                ? 'Complete review and archive to Completed & History'
                : '验收通过并归档到「已完成与历史」',
              icon: 'archive',
              testId: 'session-quick-archive-btn',
              onClick: () => void setSessionWorkState(s.id, 'archived', binding.matterId),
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
                onClick: () => void setSessionWorkState(s.id, 'archived', binding.matterId),
              }
      : undefined;

  return { binding, delegation: del, escalatedList, action, quickAction };
}
