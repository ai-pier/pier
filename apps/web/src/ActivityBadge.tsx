import type { Activity } from '@ai-pier/core';
import { useLocale, type UiLocale } from './i18n.tsx';

export const activityNames: Record<Activity['state'], string> = {
  running: '执行中',
  'waiting-input': '等待输入',
  'waiting-approval': '等待审批',
  failed: '执行失败',
  interrupted: '已中断',
  idle: '空闲',
  unknown: '状态未知',
};

export const activityNamesEn: Record<Activity['state'], string> = {
  running: 'Running',
  'waiting-input': 'Needs Input',
  'waiting-approval': 'Needs Approval',
  failed: 'Failed',
  interrupted: 'Interrupted',
  idle: 'Idle',
  unknown: 'Unknown',
};

export function activityLabel(state: Activity['state'], locale: UiLocale = 'zh'): string {
  return locale === 'en' ? activityNamesEn[state] : activityNames[state];
}

export function ActivityBadge({
  activity,
  compact = false,
}: {
  activity?: Activity;
  compact?: boolean;
}) {
  const { locale } = useLocale();
  const state = activity?.state ?? 'unknown';
  if (compact && (state === 'idle' || state === 'unknown')) return null;
  const label = activityLabel(state, locale);
  return (
    <span className={'activity activity-' + state} data-activity={state} title={label}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}
