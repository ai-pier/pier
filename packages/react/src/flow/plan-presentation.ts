import {
  normalizePlanStepStatus,
  type NormalizedPlanStepStatus,
  type PlanStepItem,
} from '@ai-pier/core/timeline';
import type { PierLocale } from '../primitives/shared.ts';

export type PlanStepState = NormalizedPlanStepStatus | 'unknown';

export interface PlanSummary {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
  skipped: number;
  failed: number;
  cancelled: number;
  completedPercent: number;
  skippedPercent: number;
  failedPercent: number;
  currentStep?: PlanStepItem;
  currentState?: PlanStepState;
  firstFailedStep?: PlanStepItem;
  allDone: boolean;
  settledWithSkips: boolean;
}

export function planStepStatusLabel(
  rawStatus: string,
  state: PlanStepState = normalizePlanStepStatus(rawStatus),
  locale: PierLocale = 'zh',
): string {
  const isEn = locale === 'en';
  switch (state) {
    case 'pending':
      return isEn ? 'Pending' : '待开始';
    case 'in_progress':
      return isEn ? 'In progress' : '进行中';
    case 'completed':
      return isEn ? 'Done' : '已完成';
    case 'skipped':
      return isEn ? 'Skipped' : '已跳过';
    case 'failed':
      return isEn ? 'Failed' : '失败';
    case 'cancelled': {
      const isInterrupted = rawStatus.trim().toLowerCase() === 'interrupted';
      if (isInterrupted) return isEn ? 'Interrupted' : '已中断';
      return isEn ? 'Cancelled' : '已取消';
    }
    default:
      return rawStatus;
  }
}

export function summarizePlanSteps(steps: readonly PlanStepItem[]): PlanSummary {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;
  let cancelled = 0;
  let firstInProgress: PlanStepItem | undefined;
  let firstPending: PlanStepItem | undefined;
  let firstFailed: PlanStepItem | undefined;

  for (const step of steps) {
    const state = normalizePlanStepStatus(step.status);
    switch (state) {
      case 'completed':
        completed++;
        break;
      case 'in_progress':
        inProgress++;
        firstInProgress ??= step;
        break;
      case 'pending':
        pending++;
        firstPending ??= step;
        break;
      case 'skipped':
        skipped++;
        break;
      case 'failed':
        failed++;
        firstFailed ??= step;
        break;
      case 'cancelled':
        cancelled++;
        break;
    }
  }

  const total = steps.length;
  const pct = (n: number) => (total > 0 ? Math.min(100, (n / total) * 100) : 0);
  const currentStep = firstInProgress ?? firstPending;
  const currentState: PlanStepState | undefined = firstInProgress
    ? 'in_progress'
    : firstPending
      ? 'pending'
      : undefined;
  const allDone = total > 0 && completed === total;
  const settledWithSkips =
    total > 0 &&
    !allDone &&
    failed === 0 &&
    cancelled === 0 &&
    inProgress === 0 &&
    pending === 0 &&
    completed + skipped === total;

  return {
    total,
    completed,
    inProgress,
    pending,
    skipped,
    failed,
    cancelled,
    completedPercent: pct(completed),
    skippedPercent: pct(skipped),
    failedPercent: pct(failed),
    currentStep,
    currentState,
    firstFailedStep: firstFailed,
    allDone,
    settledWithSkips,
  };
}

export function planDockHeadline(summary: PlanSummary, locale: PierLocale = 'zh'): string {
  const isEn = locale === 'en';
  if (summary.currentStep) return summary.currentStep.text;
  if (summary.allDone) return isEn ? 'All steps completed' : '全部步骤已完成';
  if (summary.settledWithSkips) {
    if (summary.completed === 0) return isEn ? 'All steps skipped' : '步骤均已跳过';
    return isEn ? `Finished (${summary.skipped} skipped)` : `已完成（${summary.skipped} 项已跳过）`;
  }
  if (summary.firstFailedStep) return summary.firstFailedStep.text;
  return isEn ? 'Steps updated' : '步骤已更新';
}

export function planCompactFocus(
  summary: PlanSummary,
  locale: PierLocale = 'zh',
): string | undefined {
  const isEn = locale === 'en';
  if (summary.currentState === 'in_progress' && summary.currentStep) {
    return (isEn ? 'Current: ' : '当前：') + summary.currentStep.text;
  }
  if (summary.currentState === 'pending' && summary.currentStep) {
    return (isEn ? 'Next: ' : '下一步：') + summary.currentStep.text;
  }
  if (summary.firstFailedStep) {
    return (isEn ? 'Failed: ' : '失败：') + summary.firstFailedStep.text;
  }
  if (summary.allDone) {
    return isEn ? 'All done' : '全部已完成';
  }
  if (summary.settledWithSkips) {
    return isEn ? `${summary.skipped} skipped` : `已跳过 ${summary.skipped} 项`;
  }
  return undefined;
}
