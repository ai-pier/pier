import type { Activity } from '@ai-pier/core';

export const activityNames: Record<Activity['state'], string> = {
  running: '执行中',
  'waiting-input': '等待输入',
  'waiting-approval': '等待审批',
  failed: '执行失败',
  interrupted: '已中断',
  idle: '空闲',
  unknown: '状态未知',
};

export function ActivityBadge({
  activity,
  compact = false,
}: {
  activity?: Activity;
  compact?: boolean;
}) {
  const state = activity?.state ?? 'unknown';
  if (compact && (state === 'idle' || state === 'unknown')) return null;
  return (
    <span
      className={'activity activity-' + state}
      data-activity={state}
      title={activityNames[state]}
    >
      <i aria-hidden="true" />
      {activityNames[state]}
    </span>
  );
}
