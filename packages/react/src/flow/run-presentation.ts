import type { Activity, TurnSummary } from '@ai-pier/core';
import { elapsed } from './duration.ts';
import { resolveWaitLocale, type WaitLocale } from './waiting-presentation.ts';

const runningLabels = {
  zh: {
    running: '正在工作…',
    'waiting-approval': '等待审批',
    'waiting-input': '等待输入',
    awaitingReply: '等待 Agent 回复…',
    turnElapsed: '本轮用时',
  },
  en: {
    running: 'Working…',
    'waiting-approval': 'Waiting for approval',
    'waiting-input': 'Waiting for input',
    awaitingReply: 'Waiting for agent reply…',
    turnElapsed: 'Turn elapsed',
  },
};

export function runningBarPresentation(
  activity: Activity,
  turns?: readonly TurnSummary[],
  pendingSince?: number,
  awaitingReply?: { since?: number },
  locale: WaitLocale = resolveWaitLocale(),
) {
  const labels = runningLabels[locale];
  const { state } = activity;
  const focus = state === 'running' ? activity.focus?.text.trim() : undefined;
  if (!focus && awaitingReply && (state === 'running' || state === 'idle' || state === 'unknown'))
    return {
      state: 'awaiting-reply' as const,
      label: labels.awaitingReply,
      start: awaitingReply.since,
    };
  if (state !== 'running' && state !== 'waiting-approval' && state !== 'waiting-input') {
    if ((state === 'unknown' || state === 'idle') && pendingSince !== undefined)
      return { state: 'awaiting-reply' as const, label: labels.awaitingReply, start: pendingSince };
    return undefined;
  }
  const turnStart = turns?.findLast((turn) => turn.status === 'running')?.startedAt;
  const since = (focus ? activity.focus?.since : undefined) ?? turnStart ?? activity.since;
  const start = since ? Date.parse(since) : NaN;
  return {
    state,
    label:
      focus ||
      (state === 'running' && turnStart && Number.isFinite(start)
        ? labels.turnElapsed
        : labels[state]),
    start: Number.isFinite(start) ? start : undefined,
  };
}

export function sectionDuration(duration: number) {
  const locale = resolveWaitLocale();
  return (locale === 'en' ? 'Section time ' : '本段用时 ') + elapsed(duration, false, locale);
}

export function workDisclosureLabel(
  live: boolean,
  duration?: number,
  heading?: string,
  locale: WaitLocale = resolveWaitLocale(),
) {
  if (heading !== undefined) return heading;
  if (live) return runningLabels[locale].running;
  if (duration === undefined) return locale === 'en' ? 'Work Steps' : '工作过程';
  return (locale === 'en' ? 'Worked ' : '已工作 ') + elapsed(duration, false, locale);
}

export const runningSparklePaths = [
  'M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z',
  'M20 3v4M22 5h-4M4 17v2M5 18H3',
];
