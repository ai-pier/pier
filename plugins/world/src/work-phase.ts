import type { WorldSkin } from './model.ts';

export const worldWorkPhases = ['research', 'build', 'verify'] as const;
export type WorldWorkPhase = (typeof worldWorkPhases)[number];

const VERIFY_TOOL_RE =
  /(test|vitest|jest|playwright|pytest|mocha|typecheck|tsc|lint|eslint|prettier|format|verify|check|build|compile|run_command|bash|shell|terminal|exec|benchmark)/i;
const BUILD_TOOL_RE =
  /(edit|write|create|patch|replace|apply|insert|delete|remove|mkdir|move|rename|generate|refactor|implement|scaffold|format_code)/i;
const RESEARCH_TOOL_RE =
  /(read|grep|search|find|glob|list|view|inspect|fetch|web|doc|wiki|browse|query|status|diff|log|tree|context|memory|catalog)/i;

const VERIFY_TEXT_RE =
  /(test|verify|check|typecheck|lint|build|e2e|playwright|vitest|jest|benchmark|测试|验证|验收|构建|门禁|巡检|回归|自检)/i;
const BUILD_TEXT_RE =
  /(write|edit|implement|refactor|create|patch|polish|weld|brew|bake|filter|salvage|编写|开发|修改|实现|重构|新增|制作|焊|拉花|烘焙|打捞|升级)/i;
const RESEARCH_TEXT_RE =
  /(read|research|search|inspect|analyze|audit|explore|plan|design|review|调研|分析|阅读|排查|查看|梳理|方案|规划|评审)/i;

/**
 * Classifies a running worker's live micro-action phase from native tool & focus signals
 * with zero extra LLM calls.
 */
export function classifyWorkPhase(toolName?: string, focusText?: string): WorldWorkPhase {
  const tool = (toolName ?? '').trim();
  const focus = (focusText ?? '').trim();

  // Check explicit build/verify/research tool names first (most accurate native signal)
  if (tool) {
    if (BUILD_TOOL_RE.test(tool)) return 'build';
    if (RESEARCH_TOOL_RE.test(tool) && !VERIFY_TOOL_RE.test(tool)) return 'research';
    if (VERIFY_TOOL_RE.test(tool)) {
      // Shell commands doing grep/read vs tests: inspect focus text if available
      if (focus && BUILD_TEXT_RE.test(focus) && !VERIFY_TEXT_RE.test(focus)) return 'build';
      if (focus && RESEARCH_TEXT_RE.test(focus) && !VERIFY_TEXT_RE.test(focus)) return 'research';
      return 'verify';
    }
  }

  if (focus) {
    if (VERIFY_TEXT_RE.test(focus)) return 'verify';
    if (BUILD_TEXT_RE.test(focus)) return 'build';
    if (RESEARCH_TEXT_RE.test(focus)) return 'research';
  }

  return 'build';
}

export interface WorkPhaseVisualInfo {
  phase: WorldWorkPhase;
  shortTagZh: string;
  shortTagEn: string;
  actionZh: string;
  actionEn: string;
  accentColor: string;
}

export function getWorkPhaseVisual(phase: WorldWorkPhase, skin: WorldSkin): WorkPhaseVisualInfo {
  if (phase === 'research') {
    return {
      phase,
      shortTagZh: '研·调研',
      shortTagEn: 'READ',
      actionZh: skin === 'cyber' ? '翻蓝图调研' : skin === 'farm' ? '查配方备料' : '望远镜侦察',
      actionEn:
        skin === 'cyber'
          ? 'Scanning Blueprints'
          : skin === 'farm'
            ? 'Checking Recipes'
            : 'Scouting Horizon',
      accentColor: '#38bdf8',
    };
  }
  if (phase === 'verify') {
    return {
      phase,
      shortTagZh: '测·验证',
      shortTagEn: 'TEST',
      actionZh: skin === 'cyber' ? '仪表盘跑测' : skin === 'farm' ? '品鉴校对单' : '水质仪表检',
      actionEn:
        skin === 'cyber'
          ? 'Running Checks'
          : skin === 'farm'
            ? 'Tasting & Checking'
            : 'Testing Water Purity',
      accentColor: '#34d399',
    };
  }
  return {
    phase: 'build',
    shortTagZh: '产·编写',
    shortTagEn: 'BUILD',
    actionZh: skin === 'cyber' ? '焊火花编写' : skin === 'farm' ? '拉花烘焙中' : '拧滤阀打捞',
    actionEn:
      skin === 'cyber'
        ? 'Coding & Welding'
        : skin === 'farm'
          ? 'Brewing & Baking'
          : 'Filtering & Salvaging',
    accentColor: '#fbbf24',
  };
}
