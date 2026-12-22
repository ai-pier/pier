import type { UiLocale } from '../i18n.tsx';
import type {
  DocsOverlayManifest,
  OverlaySimulatorScenarioOverride,
  QuickStartTab,
} from './catalog.ts';
import { SIMULATOR_SCENARIOS } from './matter-simulator-scenarios.ts';

export type SimulatorScenarioId = 'general_matter' | 'mobile_parallel_dev' | 'ai_native_observe';

export interface SimulatorMetricDelta {
  /** 传统手动多开切窗口/贴背景次数 */
  manualSwitches: number;
  /** AI Pier 切窗口/贴背景次数（固定 0） */
  pierSwitches: number;
  /** 人工介入拍板次数 */
  humanDecisions: number;
  /** 阻断子任务隐式继承 xhigh 次数 */
  blockedXhighInherits: number;
}

export interface SimulatorActiveNode {
  id: string;
  title: { zh: string; en: string };
  badge: { zh: string; en: string };
  status: 'idle' | 'running' | 'needs_decision' | 'done' | 'blocked_guard';
}

export interface SimulatorStepCta {
  kind: 'approve_decision' | 'preview_artifact' | 'open_mention' | 'trigger_handover' | 'next';
  label: { zh: string; en: string };
  feedback: { zh: string; en: string };
}

export interface SimulatorStep {
  id: string;
  label: { zh: string; en: string };
  /** 主控气泡或事件卡文案 */
  headline: { zh: string; en: string };
  detail: { zh: string; en: string };
  /** 左侧事项树高亮节点状态 */
  activeNodes: ReadonlyArray<SimulatorActiveNode>;
  /** 可交互动作按钮（非空时提示用户亲手点击推进） */
  cta?: SimulatorStepCta;
  metrics: SimulatorMetricDelta;
}

export interface SimulatorScenario {
  id: SimulatorScenarioId;
  tabLabel: { zh: string; en: string };
  title: { zh: string; en: string };
  subtitle: { zh: string; en: string };
  badge: { zh: string; en: string };
  defaultViewport: 'desktop' | 'mobile';
  nonGitHiddenNote?: { zh: string; en: string };
  assistPrompt?: { zh: string; en: string };
  observeNote?: { zh: string; en: string };
  steps: readonly SimulatorStep[];
}

export { SIMULATOR_SCENARIOS };

export function resolveSimulatorScenarios(
  overlay: DocsOverlayManifest | null,
): readonly SimulatorScenario[] {
  const overrides = overlay?.simulatorOverrides;
  if (!overrides) return SIMULATOR_SCENARIOS;
  return SIMULATOR_SCENARIOS.map((scenario) => {
    const patch: OverlaySimulatorScenarioOverride | undefined = overrides[scenario.id];
    if (!patch) return scenario;
    const stepPatches = new Map(patch.steps?.map((s) => [s.id, s]) ?? []);
    return {
      ...scenario,
      title: patch.title ?? scenario.title,
      subtitle: patch.subtitle ?? scenario.subtitle,
      badge: patch.badge ?? scenario.badge,
      assistPrompt: patch.assistPrompt ?? scenario.assistPrompt,
      observeNote: patch.observeNote ?? scenario.observeNote,
      steps: scenario.steps.map((step) => {
        const sp = stepPatches.get(step.id);
        if (!sp) return step;
        return {
          ...step,
          label: sp.label ?? step.label,
          headline: sp.headline ?? step.headline,
          detail: sp.detail ?? step.detail,
          activeNodes: sp.activeNodes ?? step.activeNodes,
          cta: sp.cta ?? step.cta,
        };
      }),
    };
  });
}

export interface VerifiedBenchmark {
  id: string;
  value: string;
  label: { zh: string; en: string };
  evidence: { zh: string; en: string };
}

export const VERIFIED_BENCHMARKS: readonly VerifiedBenchmark[] = [
  {
    id: 'mobile-js',
    value: '-54.5%',
    label: { zh: '移动端首屏同步 JS', en: 'Mobile Sync JS' },
    evidence: {
      zh: '生产构建实测：1,278.3 KB → 581.9 KB，配 2 KB 亮暗零闪白骨架。',
      en: 'Production build: 1,278.3 KB → 581.9 KB plus 2 KB zero-flash light/dark shell.',
    },
  },
  {
    id: 'cache-hit',
    value: '95.1%–96.7%',
    label: { zh: '零入侵 Prompt 缓存命中', en: 'Native Cache Hit' },
    evidence: {
      zh: '基于 182,196 条本机调用实证，独立会话 0 提示词注入不破坏原生缓存。',
      en: 'Measured across 182,196 local calls — zero hidden prompt injection preserves native caches.',
    },
  },
  {
    id: 'idle-cpu',
    value: '0 丢事件',
    label: { zh: '空载 CPU 个位数 · 稳态', en: 'Single-Digit Idle CPU' },
    evidence: {
      zh: '采集节点空载稳态：Broker CPU 从 ~90–100% 降至个位数，Hub 丢事件 0。',
      en: 'Node broker idle CPU cut from ~90–100% to single digits with 0 dropped Hub events.',
    },
  },
  {
    id: 'shared-quota',
    value: '≤20% 护盘',
    label: { zh: '同账号共享额度合并', en: 'Shared Quota Guard' },
    evidence: {
      zh: '同账号多端额度自动合并归因，66,364 条实测阻断子任务隐式继承 xhigh（2.83× 耗时 / 6.4× 推理量）。',
      en: 'Merges shared same-account pools; 66,364 Codex runs show xhigh takes 2.83× duration & 6.4× reasoning tokens.',
    },
  },
];

export type RoleChoice = 'dev' | 'research' | 'ops' | 'all';
export type MachineChoice = 'single' | 'multi';
export type PainChoice = 'context' | 'quota' | 'mobile';

export interface RecommendationResult {
  modules: { zh: string[]; en: string[] };
  summary: { zh: string; en: string };
  command: string;
  isOverlayCommand: boolean;
}

export function buildSetupRecommendation(
  role: RoleChoice,
  machines: MachineChoice,
  pain: PainChoice,
  quickStartTabs: readonly QuickStartTab[],
  overlay: DocsOverlayManifest | null,
  locale: UiLocale,
): RecommendationResult {
  const zhMods = ['Matters 事项底座'];
  const enMods = ['Matters Core'];

  if (role === 'dev' || role === 'all') {
    zhMods.push('跨机 Files / Git / Terminal');
    enMods.push('Cross-Device Files / Git / Terminal');
  }
  if (role === 'research' || role === 'all') {
    zhMods.push('共享记忆 + .pdf 产物预览');
    enMods.push('Shared Memory + .pdf Preview');
  }
  if (role === 'ops' || role === 'all') {
    zhMods.push(overlay ? '静默监听 + 组织回执闭环' : '静默聚合 + Cron 定时巡检');
    enMods.push(overlay ? 'Silent Observe + Org Ack Loop' : 'Silent Observe + Cron');
  }
  if (machines === 'multi') {
    zhMods.push('Pinned WSS 多机联邦');
    enMods.push('Pinned WSS Multi-Device');
  }
  if (pain === 'quota') {
    zhMods.push('智能路由 + 共享额度护盘');
    enMods.push('Smart Routing + Quota Guard');
  } else if (pain === 'mobile') {
    zhMods.push('手机秒开工作台 + 主动通知');
    enMods.push('Fast Mobile Web + Notify');
  } else {
    zhMods.push('@session 上下文直供');
    enMods.push('@session Context Handoff');
  }

  const cliTab =
    quickStartTabs.find((t) => t.id.endsWith('-cli')) ??
    quickStartTabs.find((t) => t.id === 'single') ??
    quickStartTabs[0];

  const isOverlayCommand = Boolean(overlay && cliTab && !['agent', 'single'].includes(cliTab.id));
  const rawCmd = cliTab ? cliTab.code[locale].trim() : 'npx -y @ai-pier/setup';
  const singleLineCmd =
    rawCmd
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#')) ?? 'npx -y @ai-pier/setup';

  return {
    modules: { zh: zhMods, en: enMods },
    summary: {
      zh: `已按你的组合精选 ${zhMods.length} 项零侵入能力，1 行开箱不改原生目录：`,
      en: `Matched ${enMods.length} zero-hijack capabilities for your workflow — 1 line to start:`,
    },
    command: singleLineCmd,
    isOverlayCommand,
  };
}
