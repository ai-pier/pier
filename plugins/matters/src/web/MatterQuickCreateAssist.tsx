import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import {
  PierAssistBar,
  type PierAssistPreset,
} from '../../../../packages/react/src/primitives/PierAssistBar.tsx';

export interface MatterQuickCreateAssistProps {
  isEn: boolean;
  selectedParentId?: string;
  selectedParentPath?: string;
  selectedSessionId?: string;
  selectedSessionTitle?: string;
  onAssist: NonNullable<PierWebPluginHost['configureWithCoordinator']>;
  onClose(): void;
}

export function MatterQuickCreateAssist({
  isEn,
  selectedParentId,
  selectedParentPath,
  selectedSessionId,
  selectedSessionTitle,
  onAssist,
  onClose,
}: MatterQuickCreateAssistProps) {
  const stateParts: string[] = [];
  if (selectedParentPath || selectedParentId) {
    const label = selectedParentPath
      ? `${selectedParentPath}${selectedParentId ? ` (parentMatterId=${selectedParentId})` : ''}`
      : `parentMatterId=${selectedParentId}`;
    stateParts.push(isEn ? `Parent matter: ${label}` : `上级事项：${label}`);
  }
  if (selectedSessionId) {
    const label = selectedSessionTitle
      ? `${selectedSessionTitle} (sessionId=${selectedSessionId})`
      : `sessionId=${selectedSessionId}`;
    stateParts.push(isEn ? `Selected session: ${label}` : `当前选中会话：${label}`);
  }
  const stateSummary = stateParts.join(' · ');

  const statusSummary = selectedParentPath
    ? isEn
      ? `Under “${selectedParentPath}” — describe your goal to open a new Agent session that creates and links the sub-matter.`
      : `将在「${selectedParentPath}」下打开独立会话，让 Agent 帮你拆解子事项并自动挂接会话`
    : isEn
      ? 'Say what you want to accomplish — a new Agent session will create the matter, break down milestones, and link sessions.'
      : '说一句想推进的事，打开独立会话让 Agent 帮你建好事项、拆解目标并挂接当前会话';

  const parentClauseZh = selectedParentId
    ? `（挂在父事项 parentMatterId=${selectedParentId} 下）`
    : '';
  const parentClauseEn = selectedParentId ? ` under parentMatterId=${selectedParentId}` : '';

  const presets: readonly PierAssistPreset[] = [
    ...(selectedSessionId
      ? [
          {
            id: 'create-and-attach',
            label: isEn ? 'Create & attach current session' : '建事项并挂上当前会话',
            icon: 'sparkles' as const,
            delivery: 'draft' as const,
            intent: isEn
              ? `Create a new matter${parentClauseEn}, break down the key goals, and attach sessionId=${selectedSessionId}.`
              : `帮我新建一个事项${parentClauseZh}，拆解关键目标并把会话 sessionId=${selectedSessionId} 挂入该事项`,
          },
        ]
      : [
          {
            id: 'create-and-attach',
            label: isEn ? 'Create matter & pick sessions' : '建事项并关联相关会话',
            icon: 'sparkles' as const,
            delivery: 'draft' as const,
            intent: isEn
              ? `Create a new matter${parentClauseEn}, break down the key goals, and list candidate sessions to attach with me before linking.`
              : `帮我新建一个事项${parentClauseZh}，拆解关键目标并列出候选会话和我确认后再挂入该事项`,
          },
        ]),
    {
      id: 'create-from-template',
      label: isEn ? 'Create from starter template' : '按场景模板一键建事项',
      icon: 'sparkles',
      delivery: 'draft',
      intent: isEn
        ? `First call matter_templates to inspect available starter templates (including any workspace overlays), match the best templateId for my goal${parentClauseEn}, and then run matter_bootstrap with that templateId in one step.`
        : `先调用 matter_templates 查看当前可用事项起手模板（含扩展覆写），根据我的目标挑选最合适的 templateId${parentClauseZh}，再用 matter_bootstrap 一步建好事项、写入记忆骨架并启动主控`,
    },
    {
      id: 'plan-and-bootstrap',
      label: isEn ? 'Break down project plan' : '拆解专项计划并建主控',
      icon: 'compass',
      delivery: 'draft',
      intent: isEn
        ? `Create a focused matter${parentClauseEn}, run a read-only discovery pass, break down milestones, and save shared memory.`
        : `帮我新建一个专项事项${parentClauseZh}，先做只读摸底、拆解阶段目标并沉淀事项共享记忆`,
    },
  ];

  const handleAssist = async (
    request: PierCoordinatorAssistRequest,
  ): Promise<PierCoordinatorAssistResult> => {
    const result = await onAssist(request);
    if (result.outcome !== 'cancelled') {
      onClose();
    }
    return result;
  };

  return (
    <PierAssistBar
      variant="compact"
      testId="matter-quick-assist"
      capability="matters.create"
      pluginId="matters"
      targetScope="any-online"
      skillHint="pier-matters"
      locale={isEn ? 'en' : 'zh'}
      title={isEn ? 'One-line create with a new Agent session' : '一句话让 Agent 帮我拆解建事项'}
      statusSummary={statusSummary}
      stateSummary={stateSummary || statusSummary}
      presets={presets}
      placeholder={
        isEn
          ? 'e.g. Drive Q1 performance tuning and break down milestones'
          : '例：推进 Q1 性能优化，拆解目标并挂上当前会话'
      }
      submitLabel={isEn ? 'Ask Agent' : '让 Agent 帮我建'}
      inputDelivery="send-if-ready"
      onAssist={handleAssist}
    />
  );
}
