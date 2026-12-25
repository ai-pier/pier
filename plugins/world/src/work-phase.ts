import { classifyWorkPhase as sdkClassifyWorkPhase, type PierWorkPhase } from '@ai-pier/sdk';
import type { WorldSkin } from './model.ts';

export const worldWorkPhases = ['research', 'build', 'verify'] as const;
export type WorldWorkPhase = PierWorkPhase;

/**
 * Delegates directly to `@ai-pier/sdk`'s zero-token single-source-of-truth classifier.
 */
export function classifyWorkPhase(toolName?: string, focusText?: string): WorldWorkPhase {
  return sdkClassifyWorkPhase(toolName, focusText);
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
