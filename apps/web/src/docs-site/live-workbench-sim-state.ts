import type { UiLocale } from '../i18n.tsx';
import {
  BUILTIN_RULE_OPTIONS,
  getLiveMatter,
  STAGE1_PROMPT,
  STAGE2_UPGRADE_PROMPT,
  STAGE3_RESEARCH_PROMPT,
  STAGE4_CROSS_DEVICE_PROMPT,
  type BuiltinRuleOption,
  type LiveMemoryItem,
  type LiveSimMessage,
  type LiveSimStage,
  type LiveTreeNode,
  type MatterKey,
  type OnboardingStage,
} from './live-workbench-data.ts';
import {
  createStage1Nodes,
  createStage2CompletedMessages,
  createStage2DispatchMsg,
  createStage2DoneMsg,
  createStage2Nodes,
  STAGE2_RELAY_EVENT,
} from './live-workbench-engine.ts';
import { createStage3Nodes, createStage4Nodes } from './live-workbench-engine-multi.ts';
import { createStage5Messages, createStage5Nodes } from './showcase/retro-wall-source.ts';

export interface MatterSimState {
  readonly stage: LiveSimStage;
  readonly nodes: LiveTreeNode[];
  readonly memories: LiveMemoryItem[];
  readonly memoryFlash: boolean;
  readonly memoryUnread: boolean;
  readonly messages: LiveSimMessage[];
  readonly selectedRuleId: string;
  readonly draftText: string;
  readonly pdfPreviewOpen: boolean;
}

export function createMatterAInitial(): MatterSimState {
  const matter = getLiveMatter('matter_a');
  return {
    stage: 's1_ready',
    nodes: createStage1Nodes('idle'),
    memories: [...matter.initialMemories],
    memoryFlash: false,
    memoryUnread: false,
    messages: [],
    selectedRuleId: BUILTIN_RULE_OPTIONS[0].id,
    draftText: '',
    pdfPreviewOpen: false,
  };
}

export function createMatterBInitial(): MatterSimState {
  const matter = getLiveMatter('matter_b');
  return {
    stage: 's3_ready',
    nodes: createStage3Nodes('ready'),
    memories: [...matter.initialMemories],
    memoryFlash: false,
    memoryUnread: false,
    messages: [],
    selectedRuleId: BUILTIN_RULE_OPTIONS[0].id,
    draftText: '',
    pdfPreviewOpen: false,
  };
}

export function createStage4IntroEvent(hasOverlay: boolean): LiveSimMessage {
  return {
    id: 's4-devices-ready',
    role: 'event',
    text: hasOverlay
      ? {
          zh: 'Linux 压测机已上线（2 台设备联合）· 可直接发跨机 @session 或点下方模拟通道联动',
          en: 'Linux Bench is online (2 devices federated) · send a cross-device @session or try a channel simulation below',
        }
      : {
          zh: 'Linux 压测机已上线（2 台设备联合）· 点发送体验跨机 @session 零粘贴合流',
          en: 'Linux Bench is online (2 devices federated) · click Send for zero-copy cross-device @session handoff',
        },
  };
}

export function resolvePrefilledPrompt(
  onboardingStage: OnboardingStage,
  activeMatterId: MatterKey,
  stage: LiveSimStage,
  locale: UiLocale,
  activeRule: BuiltinRuleOption,
): string {
  if (onboardingStage === 1) {
    if (stage === 's1_ready') return STAGE1_PROMPT[locale];
    if (stage === 's1_done') return STAGE2_UPGRADE_PROMPT[locale];
    return '';
  }
  if (activeMatterId === 'matter_a') {
    if (stage === 's2_done') return activeRule.userPrompt[locale];
    if (stage === 's2_memory_saved') return activeRule.round2Prompt[locale];
    if (stage === 's4_ready') return STAGE4_CROSS_DEVICE_PROMPT[locale];
    return '';
  }
  if (stage === 's3_ready') return STAGE3_RESEARCH_PROMPT[locale];
  return '';
}

export function canSubmitCurrentStage(
  actionPending: boolean,
  activeMatterId: MatterKey,
  stage: LiveSimStage,
): boolean {
  if (actionPending) return false;
  if (stage === 's1_ready' || stage === 's1_done') return true;
  if (activeMatterId === 'matter_a') {
    return stage === 's2_done' || stage === 's2_memory_saved' || stage === 's4_ready';
  }
  return stage === 's3_ready';
}

export function markMessageChipsDone(
  messages: readonly LiveSimMessage[],
  targetMsgId: string,
  onlyIds?: readonly string[],
): LiveSimMessage[] {
  return messages.map((m) =>
    m.id === targetMsgId && m.dispatchChips
      ? {
          ...m,
          dispatchChips: m.dispatchChips.map((c) =>
            !onlyIds || onlyIds.includes(c.id) ? { ...c, status: 'done' as const } : c,
          ),
        }
      : m,
  );
}

export function ensureStage2DispatchPresent(messages: readonly LiveSimMessage[]): LiveSimMessage[] {
  if (messages.some((m) => m.id === 's2-dispatch')) return [...messages];
  return [...messages, createStage2DispatchMsg(false)];
}

export function settleStage2MessagesBeforeAck(
  messages: readonly LiveSimMessage[],
): LiveSimMessage[] {
  const withDispatch = messages.some((m) => m.id === 's2-dispatch')
    ? markMessageChipsDone(messages, 's2-dispatch')
    : [...messages, createStage2DispatchMsg(true)];
  const out = [...withDispatch];
  if (!out.some((m) => m.id === STAGE2_RELAY_EVENT.id)) {
    out.push(STAGE2_RELAY_EVENT);
  }
  if (!out.some((m) => m.id === 's2-done')) {
    out.push(createStage2DoneMsg());
  }
  return out;
}

export function hydrateMatterAForStage2(prev: MatterSimState): MatterSimState {
  if (
    prev.stage === 's2_done' ||
    prev.stage === 's2_memory_saved' ||
    prev.stage === 's2_rule_done'
  ) {
    return prev;
  }
  return {
    ...prev,
    stage: 's2_done',
    nodes: createStage2Nodes('done'),
    messages: createStage2CompletedMessages(),
    draftText: '',
    pdfPreviewOpen: false,
  };
}

export function hydrateMatterAForStage4(prev: MatterSimState, hasOverlay: boolean): MatterSimState {
  return {
    ...prev,
    stage: 's4_ready',
    nodes: createStage4Nodes('ready'),
    messages: [createStage4IntroEvent(hasOverlay)],
    draftText: '',
    pdfPreviewOpen: false,
  };
}

export function hydrateMatterAForStage5(
  prev: MatterSimState,
  pluginEnabled: boolean,
): MatterSimState {
  return {
    ...prev,
    stage: 's5_ready',
    nodes: createStage5Nodes(pluginEnabled),
    messages: createStage5Messages(),
    draftText: '',
    pdfPreviewOpen: false,
  };
}
