import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';
import {
  BUILTIN_RULE_OPTIONS,
  getLiveMatter,
  LIVE_MATTERS,
  resolveStage4OverlayOptions,
  resolveStageSteps,
  STAGE2_UPGRADE_PROMPT,
  type BuiltinRuleOption,
  type MatterKey,
  type OnboardingStage,
  type OverlayStage4Option,
} from './live-workbench-data.ts';
import {
  buildStage2RulePlan,
  createStage1Nodes,
  createStage1ReplyMsg,
  createStage1UserMsg,
  createStage2CompletedMessages,
  createStage2DispatchMsg,
  createStage2DoneMsg,
  createStage2Nodes,
  createStage2UpgradeEvent,
  STAGE2_RELAY_EVENT,
} from './live-workbench-engine.ts';
import {
  buildStage4OverlayPlan,
  createStage3DispatchMsg,
  createStage3DoneMsg,
  createStage3Nodes,
  createStage3UserMsg,
  createStage4CrossDeviceDoneMsg,
  createStage4CrossDeviceUserMsg,
  createStage4Nodes,
} from './live-workbench-engine-multi.ts';
import {
  createMatterAInitial,
  createMatterBInitial,
  ensureStage2DispatchPresent,
  hydrateMatterAForStage2,
  hydrateMatterAForStage4,
  hydrateMatterAForStage5,
  markMessageChipsDone,
  resolvePrefilledPrompt,
  settleStage2MessagesBeforeAck,
  type MatterSimState,
} from './live-workbench-sim-state.ts';
import type { MatterRailSummary } from './LiveWorkbenchRail.tsx';

export type { MatterSimState };

export function useLiveWorkbenchSim(locale: UiLocale, overlay: DocsOverlayManifest | null) {
  const [onboardingStage, setOnboardingStage] = useState<OnboardingStage>(1);
  const [hasMatterA, setHasMatterA] = useState(false);
  const [hasMatterB, setHasMatterB] = useState(false);
  const [devicesOnline, setDevicesOnline] = useState<1 | 2>(1);
  const [activeMatterId, setActiveMatterId] = useState<MatterKey>('matter_a');
  const [matterStates, setMatterStates] = useState<Record<MatterKey, MatterSimState>>(() => ({
    matter_a: createMatterAInitial(),
    matter_b: createMatterBInitial(),
  }));
  const [actionPending, setActionPending] = useState(false);

  const timersRef = useRef<Record<MatterKey, number[]>>({ matter_a: [], matter_b: [] });
  const pendingRef = useRef(false);

  const stageSteps = useMemo(() => resolveStageSteps(overlay), [overlay]);
  const stage4OverlayOptions = useMemo(() => resolveStage4OverlayOptions(overlay), [overlay]);
  const activeMatter = useMemo(() => getLiveMatter(activeMatterId), [activeMatterId]);
  const current = matterStates[activeMatterId];

  const updateMatter = useCallback(
    (matterId: MatterKey, updater: (prev: MatterSimState) => MatterSimState) => {
      setMatterStates((all) => ({ ...all, [matterId]: updater(all[matterId]) }));
    },
    [],
  );

  const clearTimers = useCallback((matterId?: MatterKey) => {
    const targets: MatterKey[] = matterId ? [matterId] : ['matter_a', 'matter_b'];
    for (const key of targets) {
      for (const id of timersRef.current[key]) window.clearTimeout(id);
      timersRef.current[key] = [];
    }
  }, []);

  const scheduleFor = useCallback((matterId: MatterKey, fn: () => void, delayMs: number) => {
    const id = window.setTimeout(() => {
      timersRef.current[matterId] = timersRef.current[matterId].filter((t) => t !== id);
      fn();
    }, delayMs);
    timersRef.current[matterId].push(id);
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  const activeRule: BuiltinRuleOption =
    BUILTIN_RULE_OPTIONS.find((r) => r.id === current.selectedRuleId) ?? BUILTIN_RULE_OPTIONS[0];

  const prefilledPrompt = useMemo(
    () =>
      resolvePrefilledPrompt(onboardingStage, activeMatterId, current.stage, locale, activeRule),
    [onboardingStage, activeMatterId, current.stage, locale, activeRule],
  );

  const resetAll = useCallback(() => {
    clearTimers();
    pendingRef.current = false;
    setActionPending(false);
    setOnboardingStage(1);
    setHasMatterA(false);
    setHasMatterB(false);
    setDevicesOnline(1);
    setActiveMatterId('matter_a');
    setMatterStates({ matter_a: createMatterAInitial(), matter_b: createMatterBInitial() });
  }, [clearTimers]);

  const jumpToStage = useCallback(
    (target: OnboardingStage) => {
      clearTimers();
      pendingRef.current = false;
      setActionPending(false);
      if (target === 1) {
        resetAll();
        return;
      }
      if (target === 2) {
        setOnboardingStage(2);
        setHasMatterA(true);
        setHasMatterB(false);
        setDevicesOnline(1);
        setActiveMatterId('matter_a');
        updateMatter('matter_a', hydrateMatterAForStage2);
        return;
      }
      if (target === 3) {
        setOnboardingStage(3);
        setHasMatterA(true);
        setHasMatterB(true);
        setDevicesOnline(1);
        setActiveMatterId('matter_b');
        updateMatter('matter_a', (prev) =>
          prev.stage.startsWith('s1_') ||
          prev.stage.startsWith('s4_') ||
          prev.stage.startsWith('s5_')
            ? hydrateMatterAForStage2(prev)
            : prev,
        );
        updateMatter('matter_b', (prev) =>
          prev.stage.startsWith('s4_') ? createMatterBInitial() : prev,
        );
        return;
      }
      if (target === 4) {
        setOnboardingStage(4);
        setHasMatterA(true);
        setHasMatterB(true);
        setDevicesOnline(2);
        setActiveMatterId('matter_a');
        updateMatter('matter_a', (prev) =>
          hydrateMatterAForStage4(prev, stage4OverlayOptions.length > 0),
        );
        return;
      }
      setOnboardingStage(target);
      setHasMatterA(true);
      setHasMatterB(true);
      setDevicesOnline(2);
      setActiveMatterId('matter_a');
      updateMatter('matter_a', (prev) => hydrateMatterAForStage5(prev, false));
    },
    [clearTimers, resetAll, stage4OverlayOptions.length, updateMatter],
  );

  const runStage1 = useCallback(() => {
    clearTimers('matter_a');
    updateMatter('matter_a', (prev) => ({
      ...prev,
      stage: 's1_running',
      draftText: '',
      nodes: createStage1Nodes('running'),
      messages: [createStage1UserMsg()],
    }));
    scheduleFor(
      'matter_a',
      () =>
        updateMatter('matter_a', (prev) => ({
          ...prev,
          stage: 's1_done',
          nodes: createStage1Nodes('done'),
          messages: [...prev.messages, createStage1ReplyMsg()],
        })),
      720,
    );
  }, [clearTimers, scheduleFor, updateMatter]);

  const runStage2Upgrade = useCallback(() => {
    clearTimers('matter_a');
    setOnboardingStage(2);
    setHasMatterA(true);
    setActiveMatterId('matter_a');
    updateMatter('matter_a', (prev) => ({
      ...prev,
      stage: 's2_running',
      draftText: '',
      nodes: createStage2Nodes('start'),
      messages: [
        ...prev.messages,
        { id: 's2-user', role: 'user', text: STAGE2_UPGRADE_PROMPT },
        createStage2UpgradeEvent(),
      ],
    }));

    scheduleFor(
      'matter_a',
      () =>
        updateMatter('matter_a', (prev) => ({
          ...prev,
          nodes: createStage2Nodes('dispatch'),
          messages: [...prev.messages, createStage2DispatchMsg(false)],
        })),
      240,
    );
    scheduleFor(
      'matter_a',
      () =>
        updateMatter('matter_a', (prev) => ({
          ...prev,
          nodes: createStage2Nodes('partial'),
          messages: markMessageChipsDone(prev.messages, 's2-dispatch', ['s2-fix', 's2-bench']),
        })),
      780,
    );
    scheduleFor(
      'matter_a',
      () =>
        updateMatter('matter_a', (prev) => ({
          ...prev,
          nodes: createStage2Nodes('relay'),
          messages: [...markMessageChipsDone(prev.messages, 's2-dispatch'), STAGE2_RELAY_EVENT],
        })),
      1300,
    );
    scheduleFor(
      'matter_a',
      () =>
        updateMatter('matter_a', (prev) => ({
          ...prev,
          nodes: createStage2Nodes('done'),
          messages: [...prev.messages, createStage2DoneMsg()],
          stage: 's2_done',
        })),
      1780,
    );
  }, [clearTimers, scheduleFor, updateMatter]);

  const applyRuleSteer = useCallback(
    (rule: BuiltinRuleOption, midRun: boolean) => {
      if (pendingRef.current) return;
      pendingRef.current = true;
      setActionPending(true);
      clearTimers('matter_a');
      const matter = getLiveMatter('matter_a');
      updateMatter('matter_a', (prev) => ({
        ...prev,
        selectedRuleId: rule.id,
        draftText: '',
        messages: [
          ...(midRun ? ensureStage2DispatchPresent(prev.messages) : prev.messages),
          {
            id: `s2-rule-${rule.id}`,
            role: 'user',
            text: rule.userPrompt,
            ...(midRun
              ? { badges: [{ zh: '中途插话写记忆', en: 'Mid-run steer', tone: 'info' as const }] }
              : {}),
          },
        ],
      }));
      scheduleFor(
        'matter_a',
        () => {
          pendingRef.current = false;
          setActionPending(false);
          updateMatter('matter_a', (prev) => ({
            ...prev,
            nodes: createStage2Nodes('done'),
            memories: [
              ...matter.initialMemories,
              {
                id: `mem-rule-${rule.id}`,
                tag: { zh: 'NEW', en: 'NEW' },
                title: rule.memoryTitle,
                detail: rule.memoryDetail,
                isNew: true,
              },
            ],
            memoryFlash: true,
            memoryUnread: true,
            messages: [
              ...settleStage2MessagesBeforeAck(prev.messages),
              {
                id: `s2-ack-${rule.id}`,
                role: 'coordinator',
                text: rule.coordinatorAck,
                badges: [
                  { zh: '已写入本事项专属记忆', en: 'Saved to Matter memory', tone: 'good' },
                ],
              },
            ],
            stage: 's2_memory_saved',
          }));
          scheduleFor(
            'matter_a',
            () => updateMatter('matter_a', (prev) => ({ ...prev, memoryFlash: false })),
            1200,
          );
        },
        220,
      );
    },
    [clearTimers, scheduleFor, updateMatter],
  );

  const runStage2RuleFollowup = useCallback(
    (rule: BuiltinRuleOption) => {
      clearTimers('matter_a');
      const plan = buildStage2RulePlan(rule);
      updateMatter('matter_a', (prev) => ({
        ...prev,
        memoryFlash: false,
        stage: 's2_rule_running',
        draftText: '',
        messages: [
          ...prev.messages,
          { id: `s2r-user-${rule.id}`, role: 'user', text: rule.round2Prompt },
        ],
      }));
      scheduleFor(
        'matter_a',
        () =>
          updateMatter('matter_a', (prev) => ({
            ...prev,
            nodes: plan.dispatchNodes,
            messages: [...prev.messages, plan.dispatchMsg],
          })),
        240,
      );
      scheduleFor(
        'matter_a',
        () =>
          updateMatter('matter_a', (prev) => ({
            ...prev,
            nodes: plan.doneNodes,
            messages: [...markMessageChipsDone(prev.messages, plan.dispatchMsg.id), plan.doneMsg],
            stage: 's2_rule_done',
          })),
        1150,
      );
    },
    [clearTimers, scheduleFor, updateMatter],
  );

  const retryAnotherRule = useCallback(() => {
    clearTimers('matter_a');
    pendingRef.current = false;
    setActionPending(false);
    const matter = getLiveMatter('matter_a');
    const nextIdx =
      (BUILTIN_RULE_OPTIONS.findIndex((r) => r.id === activeRule.id) + 1) %
      BUILTIN_RULE_OPTIONS.length;
    updateMatter('matter_a', () => ({
      stage: 's2_done',
      nodes: createStage2Nodes('done'),
      memories: [...matter.initialMemories],
      memoryFlash: false,
      memoryUnread: false,
      messages: createStage2CompletedMessages(),
      selectedRuleId: BUILTIN_RULE_OPTIONS[nextIdx].id,
      draftText: '',
      pdfPreviewOpen: false,
    }));
  }, [activeRule.id, clearTimers, updateMatter]);

  const runStage3Research = useCallback(() => {
    clearTimers('matter_b');
    updateMatter('matter_b', (prev) => ({
      ...prev,
      stage: 's3_running',
      draftText: '',
      pdfPreviewOpen: false,
      nodes: createStage3Nodes('running'),
      messages: [createStage3UserMsg(), createStage3DispatchMsg(false)],
    }));
    scheduleFor(
      'matter_b',
      () =>
        updateMatter('matter_b', (prev) => ({
          ...prev,
          stage: 's3_done',
          nodes: createStage3Nodes('done'),
          messages: [...markMessageChipsDone(prev.messages, 's3-dispatch'), createStage3DoneMsg()],
        })),
      950,
    );
  }, [clearTimers, scheduleFor, updateMatter]);

  const runStage4CrossDevice = useCallback(() => {
    clearTimers('matter_a');
    setDevicesOnline(2);
    updateMatter('matter_a', (prev) => ({
      ...prev,
      stage: 's4_running',
      draftText: '',
      nodes: createStage4Nodes('running'),
      messages: [...prev.messages, createStage4CrossDeviceUserMsg()],
    }));
    scheduleFor(
      'matter_a',
      () =>
        updateMatter('matter_a', (prev) => ({
          ...prev,
          stage: 's4_done',
          nodes: createStage4Nodes('done'),
          messages: [...prev.messages, createStage4CrossDeviceDoneMsg()],
        })),
      750,
    );
  }, [clearTimers, scheduleFor, updateMatter]);

  const runStage4Overlay = useCallback(
    (option: OverlayStage4Option) => {
      if (pendingRef.current) return;
      pendingRef.current = true;
      setActionPending(true);
      const plan = buildStage4OverlayPlan(option);
      const targetId = plan.targetMatterId;
      clearTimers(targetId);
      setOnboardingStage(4);
      setHasMatterA(true);
      setHasMatterB(true);
      setDevicesOnline(2);
      setActiveMatterId(targetId);

      updateMatter(targetId, (prev) => ({
        ...prev,
        stage: 's4_running',
        draftText: '',
        nodes: plan.runningNodes,
        messages: [
          ...prev.messages.filter((m) => m.id !== plan.inboundMsg.id && m.id !== plan.doneMsg.id),
          plan.inboundMsg,
        ],
      }));
      scheduleFor(
        targetId,
        () => {
          pendingRef.current = false;
          setActionPending(false);
          updateMatter(targetId, (prev) => ({
            ...prev,
            stage: 's4_done',
            nodes: plan.doneNodes,
            messages: [
              ...prev.messages.map((m) =>
                m.id === plan.inboundMsg.id
                  ? {
                      ...m,
                      inboundAckState: 'revoked' as const,
                      inboundAckText: plan.revokedAckText,
                    }
                  : m,
              ),
              plan.doneMsg,
            ],
          }));
        },
        850,
      );
    },
    [clearTimers, scheduleFor, updateMatter],
  );

  const handleSend = useCallback(() => {
    if (onboardingStage === 1) {
      if (current.stage === 's1_ready') runStage1();
      else if (current.stage === 's1_done') runStage2Upgrade();
      return;
    }
    if (activeMatterId === 'matter_a') {
      if (current.stage === 's2_done') applyRuleSteer(activeRule, false);
      else if (current.stage === 's2_memory_saved') runStage2RuleFollowup(activeRule);
      else if (current.stage === 's4_ready') runStage4CrossDevice();
      return;
    }
    if (current.stage === 's3_ready') runStage3Research();
  }, [
    onboardingStage,
    activeMatterId,
    current.stage,
    runStage1,
    runStage2Upgrade,
    applyRuleSteer,
    activeRule,
    runStage2RuleFollowup,
    runStage4CrossDevice,
    runStage3Research,
  ]);

  const visibleMatters = useMemo(
    () =>
      LIVE_MATTERS.filter(
        (m) => (m.id === 'matter_a' && hasMatterA) || (m.id === 'matter_b' && hasMatterB),
      ),
    [hasMatterA, hasMatterB],
  );

  const matterSummaries: readonly MatterRailSummary[] = useMemo(
    () =>
      visibleMatters.map((m) => {
        const st = matterStates[m.id];
        return {
          id: m.id,
          memoryCount: st.memories.length,
          hasNewMemory: st.memories.some((item) => item.isNew),
          running:
            st.stage === 's2_running' ||
            st.stage === 's2_rule_running' ||
            st.stage === 's3_running' ||
            st.stage === 's4_running',
        };
      }),
    [visibleMatters, matterStates],
  );

  return {
    onboardingStage,
    stageSteps,
    hasMatterA,
    hasMatterB,
    devicesOnline,
    activeMatterId,
    setActiveMatterId,
    activeMatter,
    visibleMatters,
    current,
    activeRule,
    stage4OverlayOptions,
    prefilledPrompt,
    actionPending,
    matterSummaries,
    updateMatter,
    resetAll,
    jumpToStage,
    retryAnotherRule,
    applyRuleSteer,
    runStage4Overlay,
    handleSend,
  };
}
