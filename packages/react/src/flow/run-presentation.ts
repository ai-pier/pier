import type { Activity, TurnSummary } from '@ai-pier/core';
import { elapsed } from './duration.ts';

const runningLabels = {
  running: '正在工作…',
  'waiting-approval': '等待审批',
  'waiting-input': '等待输入',
};

export function runningBarPresentation(
  activity: Activity,
  turns?: readonly TurnSummary[],
  pendingSince?: number,
  awaitingReply?: { since?: number },
) {
  const { state } = activity;
  const focus = state === 'running' ? activity.focus?.text.trim() : undefined;
  if (!focus && awaitingReply && (state === 'running' || state === 'idle' || state === 'unknown'))
    return {
      state: 'awaiting-reply' as const,
      label: '等待 Agent 回复…',
      start: awaitingReply.since,
    };
  if (state !== 'running' && state !== 'waiting-approval' && state !== 'waiting-input') {
    if ((state === 'unknown' || state === 'idle') && pendingSince !== undefined)
      return { state: 'awaiting-reply' as const, label: '等待 Agent 回复…', start: pendingSince };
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
        ? isEnglishDocument()
          ? 'Turn elapsed'
          : '本轮用时'
        : runningLabels[state]),
    start: Number.isFinite(start) ? start : undefined,
  };
}

function isEnglishDocument() {
  return (
    typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')
  );
}

export function sectionDuration(duration: number) {
  return (isEnglishDocument() ? 'Section time ' : '本段用时 ') + elapsed(duration);
}

export function workDisclosureLabel(live: boolean, duration?: number, heading?: string) {
  if (heading !== undefined) return heading;
  if (isEnglishDocument()) {
    if (live) return 'Working…';
    return duration === undefined ? 'Work Steps' : 'Worked ' + elapsed(duration);
  }
  if (live) return '正在工作…';
  return duration === undefined ? '工作过程' : '已工作 ' + elapsed(duration);
}

export const runningSparklePaths = [
  'M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z',
  'M20 3v4M22 5h-4M4 17v2M5 18H3',
];
