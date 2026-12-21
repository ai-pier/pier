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
  selectedParentPath?: string;
  selectedSessionTitle?: string;
  onAssist: PierWebPluginHost['configureWithCoordinator'];
  onClose(): void;
}

export function MatterQuickCreateAssist({
  isEn,
  selectedParentPath,
  selectedSessionTitle,
  onAssist,
  onClose,
}: MatterQuickCreateAssistProps) {
  const stateParts: string[] = [];
  if (selectedParentPath) {
    stateParts.push(
      isEn ? `Parent matter: ${selectedParentPath}` : `上级事项：${selectedParentPath}`,
    );
  }
  if (selectedSessionTitle) {
    stateParts.push(
      isEn ? `Current session: ${selectedSessionTitle}` : `当前会话：${selectedSessionTitle}`,
    );
  }
  const stateSummary = stateParts.join(' · ');

  const statusSummary = selectedParentPath
    ? isEn
      ? `Under “${selectedParentPath}” — describe your goal and let your coordinator create and link the sub-matter.`
      : `将在「${selectedParentPath}」下由主控帮你拆解子事项并自动挂接会话`
    : isEn
      ? 'Say what you want to accomplish — your coordinator creates the matter, breaks down milestones, and links sessions.'
      : '说一句想推进的事，主控帮你建好事项、拆解目标并挂接当前会话';

  const presets: readonly PierAssistPreset[] = [
    {
      id: 'create-and-attach',
      label: isEn ? 'Create & attach current session' : '建事项并挂上当前会话',
      icon: 'sparkles',
      delivery: 'draft',
      intent: isEn
        ? 'Create a new matter for this work, break down the key goals, and attach my current session.'
        : '帮我新建一个事项推进当前工作，拆解关键目标并把当前会话挂入该事项',
    },
    {
      id: 'plan-and-bootstrap',
      label: isEn ? 'Break down project plan' : '拆解专项计划并建主控',
      icon: 'compass',
      delivery: 'draft',
      intent: isEn
        ? 'Create a focused matter, run a read-only discovery pass, break down milestones, and save shared memory.'
        : '帮我新建一个专项事项，先做只读摸底、拆解阶段目标并沉淀事项共享记忆',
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
      skillHint="ai-pier"
      locale={isEn ? 'en' : 'zh'}
      title={isEn ? 'One-line create with coordinator' : '一句话交给主控拆解建事项'}
      statusSummary={statusSummary}
      stateSummary={stateSummary || statusSummary}
      presets={presets}
      placeholder={
        isEn
          ? 'e.g. Drive Q1 performance tuning, break down goals, and attach this session…'
          : '例如：帮我推进 Q1 性能优化，拆解目标并挂上当前会话…'
      }
      submitLabel={isEn ? 'Ask Coordinator' : '交给主控来建'}
      inputDelivery="send-if-ready"
      onAssist={handleAssist}
    />
  );
}
