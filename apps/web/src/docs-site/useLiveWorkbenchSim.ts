import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';
import {
  getLiveMatter,
  LIVE_MATTERS,
  resolveLiveRuleOptions,
  type LiveMemoryItem,
  type LiveRuleOption,
  type LiveSimMessage,
  type LiveSimStage,
  type LiveTreeNode,
  type MatterKey,
} from './live-workbench-data.ts';
import {
  buildRound2Plan,
  createInitialNodes,
  createRound1DispatchMsg,
  createRound1DoneMessages,
  createRound1DoneMsg,
  createRound1DoneNodes,
  createRound1RunningNodes,
  ROUND_1_RELAY_MSG,
} from './live-workbench-engine.ts';
import type { MatterRailSummary } from './LiveWorkbenchRail.tsx';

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

function createMatterInitialState(
  matterId: MatterKey,
  overlay: DocsOverlayManifest | null,
): MatterSimState {
  const matter = getLiveMatter(matterId);
  const rules = resolveLiveRuleOptions(overlay, matterId);
  return {
    stage: 'ready_round_1',
    nodes: createInitialNodes(matterId),
    memories: [...matter.initialMemories],
    memoryFlash: false,
    memoryUnread: false,
    messages: [],
    selectedRuleId: rules[0].id,
    draftText: '',
    pdfPreviewOpen: false,
  };
}

function createInitialMatterStates(
  overlay: DocsOverlayManifest | null,
): Record<MatterKey, MatterSimState> {
  return {
    matter_a: createMatterInitialState('matter_a', overlay),
    matter_b: createMatterInitialState('matter_b', overlay),
  };
}

export function useLiveWorkbenchSim(locale: UiLocale, overlay: DocsOverlayManifest | null) {
  const [activeMatterId, setActiveMatterId] = useState<MatterKey>('matter_a');
  const [matterStates, setMatterStates] = useState<Record<MatterKey, MatterSimState>>(() =>
    createInitialMatterStates(overlay),
  );
  const [rulePending, setRulePending] = useState(false);

  const timersRef = useRef<Record<MatterKey, number[]>>({ matter_a: [], matter_b: [] });
  const rulePendingRef = useRef(false);

  const activeMatter = useMemo(() => getLiveMatter(activeMatterId), [activeMatterId]);
  const ruleOptions = useMemo(
    () => resolveLiveRuleOptions(overlay, activeMatterId),
    [overlay, activeMatterId],
  );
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

  const activeRule: LiveRuleOption =
    ruleOptions.find((r) => r.id === current.selectedRuleId) ?? ruleOptions[0];

  const prefilledPrompt = useMemo(() => {
    if (current.stage === 'ready_round_1') return activeMatter.round1Prompt[locale];
    if (current.stage === 'done_round_1') return activeRule.userPrompt[locale];
    if (current.stage === 'memory_saved') return activeRule.round2Prompt[locale];
    return '';
  }, [current.stage, activeMatter.round1Prompt, locale, activeRule]);

  const resetAll = useCallback(() => {
    clearTimers();
    rulePendingRef.current = false;
    setRulePending(false);
    setMatterStates(createInitialMatterStates(overlay));
  }, [clearTimers, overlay]);

  const retryAnotherRule = useCallback(() => {
    const mId = activeMatterId;
    const matter = getLiveMatter(mId);
    clearTimers(mId);
    rulePendingRef.current = false;
    setRulePending(false);
    const nextIdx = (ruleOptions.findIndex((r) => r.id === activeRule.id) + 1) % ruleOptions.length;
    updateMatter(mId, () => ({
      stage: 'done_round_1',
      nodes: createRound1DoneNodes(mId),
      memories: [...matter.initialMemories],
      memoryFlash: false,
      memoryUnread: false,
      messages: createRound1DoneMessages(mId),
      selectedRuleId: ruleOptions[nextIdx].id,
      draftText: '',
      pdfPreviewOpen: false,
    }));
  }, [activeMatterId, activeRule.id, clearTimers, ruleOptions, updateMatter]);

  const runRound1 = useCallback(() => {
    const mId = activeMatterId;
    const matter = getLiveMatter(mId);
    clearTimers(mId);
    rulePendingRef.current = false;
    setRulePending(false);
    updateMatter(mId, (prev) => ({
      ...prev,
      stage: 'running_round_1',
      draftText: '',
      pdfPreviewOpen: false,
      messages: [{ id: 'r1-user', role: 'user', text: matter.round1Prompt }],
      nodes: createRound1RunningNodes('start', mId),
    }));

    scheduleFor(
      mId,
      () => {
        updateMatter(mId, (prev) => ({
          ...prev,
          nodes: createRound1RunningNodes('dispatch', mId),
          messages: [...prev.messages, createRound1DispatchMsg(mId)],
        }));
      },
      260,
    );

    scheduleFor(
      mId,
      () => {
        updateMatter(mId, (prev) => ({
          ...prev,
          nodes: createRound1RunningNodes('partial', mId),
          messages: prev.messages.map((m) =>
            m.id === 'r1-dispatch' && m.dispatchChips
              ? {
                  ...m,
                  dispatchChips: m.dispatchChips.map((c) =>
                    c.id === 'r1-core' || c.id === 'r1-metrics' ? { ...c, status: 'done' } : c,
                  ),
                }
              : m,
          ),
        }));
      },
      950,
    );

    scheduleFor(
      mId,
      () => {
        updateMatter(mId, (prev) => ({
          ...prev,
          nodes: createRound1RunningNodes('relay', mId),
          messages: [
            ...prev.messages.map((m) =>
              m.id === 'r1-dispatch' && m.dispatchChips
                ? {
                    ...m,
                    dispatchChips: m.dispatchChips.map((c) => ({ ...c, status: 'done' as const })),
                  }
                : m,
            ),
            ROUND_1_RELAY_MSG,
          ],
        }));
      },
      1650,
    );

    scheduleFor(
      mId,
      () => {
        updateMatter(mId, (prev) => ({
          ...prev,
          nodes: createRound1DoneNodes(mId),
          messages: [...prev.messages, createRound1DoneMsg(mId)],
          stage: 'done_round_1',
        }));
      },
      2350,
    );
  }, [activeMatterId, clearTimers, scheduleFor, updateMatter]);

  const applyRuleSteer = useCallback(
    (rule: LiveRuleOption, midRun: boolean) => {
      if (rulePendingRef.current) return;
      const mId = activeMatterId;
      const matter = getLiveMatter(mId);
      rulePendingRef.current = true;
      setRulePending(true);
      clearTimers(mId);
      updateMatter(mId, (prev) => ({
        ...prev,
        selectedRuleId: rule.id,
        draftText: '',
        messages: [
          ...prev.messages,
          {
            id: `r2-rule-${rule.id}`,
            role: 'user',
            text: rule.userPrompt,
            ...(midRun
              ? { badges: [{ zh: '运行中随时插话', en: 'Mid-run steer', tone: 'info' as const }] }
              : {}),
          },
        ],
      }));

      scheduleFor(
        mId,
        () => {
          rulePendingRef.current = false;
          setRulePending(false);
          updateMatter(mId, (prev) => ({
            ...prev,
            nodes: createRound1DoneNodes(mId),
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
              ...prev.messages,
              {
                id: `r2-ack-${rule.id}`,
                role: 'coordinator',
                text: rule.coordinatorAck,
                badges: [
                  { zh: '已写入本事项专属记忆', en: 'Saved to Matter memory', tone: 'good' },
                ],
              },
            ],
            stage: 'memory_saved',
          }));
          scheduleFor(
            mId,
            () => updateMatter(mId, (prev) => ({ ...prev, memoryFlash: false })),
            1200,
          );
        },
        240,
      );
    },
    [activeMatterId, clearTimers, scheduleFor, updateMatter],
  );

  const runRound2 = useCallback(
    (rule: LiveRuleOption) => {
      const mId = activeMatterId;
      clearTimers(mId);
      const plan = buildRound2Plan(rule, mId);
      updateMatter(mId, (prev) => ({
        ...prev,
        memoryFlash: false,
        stage: 'running_round_2',
        draftText: '',
        messages: [
          ...prev.messages,
          { id: `r3-user-${rule.id}`, role: 'user', text: rule.round2Prompt },
        ],
      }));

      scheduleFor(
        mId,
        () => {
          updateMatter(mId, (prev) => ({
            ...prev,
            nodes: plan.dispatchNodes,
            messages: [...prev.messages, plan.dispatchMsg],
          }));
        },
        260,
      );

      scheduleFor(
        mId,
        () => {
          updateMatter(mId, (prev) => ({
            ...prev,
            nodes: plan.doneNodes,
            messages: [
              ...prev.messages.map((m) => {
                if (plan.patchInboundAckRevoked && m.id === plan.patchInboundAckRevoked.msgId) {
                  return {
                    ...m,
                    inboundAckState: 'revoked' as const,
                    inboundAckText: plan.patchInboundAckRevoked.ackText,
                  };
                }
                if (m.id === plan.dispatchMsg.id && m.dispatchChips) {
                  return {
                    ...m,
                    dispatchChips: m.dispatchChips.map((c) => ({ ...c, status: 'done' as const })),
                  };
                }
                return m;
              }),
              plan.doneMsg,
            ],
            stage: 'done_round_2',
          }));
        },
        1450,
      );
    },
    [activeMatterId, clearTimers, scheduleFor, updateMatter],
  );

  const handleSend = useCallback(() => {
    if (current.stage === 'ready_round_1') runRound1();
    else if (current.stage === 'done_round_1') applyRuleSteer(activeRule, false);
    else if (current.stage === 'memory_saved') runRound2(activeRule);
  }, [current.stage, runRound1, applyRuleSteer, activeRule, runRound2]);

  const matterSummaries: readonly MatterRailSummary[] = useMemo(
    () =>
      LIVE_MATTERS.map((m) => {
        const st = matterStates[m.id];
        return {
          id: m.id,
          memoryCount: st.memories.length,
          hasNewMemory: st.memories.some((item) => item.isNew),
          running: st.stage === 'running_round_1' || st.stage === 'running_round_2',
        };
      }),
    [matterStates],
  );

  return {
    activeMatterId,
    setActiveMatterId,
    activeMatter,
    current,
    ruleOptions,
    activeRule,
    prefilledPrompt,
    rulePending,
    matterSummaries,
    updateMatter,
    resetAll,
    retryAnotherRule,
    applyRuleSteer,
    handleSend,
  };
}
