import {
  isBlockingSessionActivity,
  isTerminalSessionActivity,
  maintenanceLabel,
} from '@ai-pier/core';
import type { Activity, PierMcpAccess, Session } from '@ai-pier/core';
import type { PierLocale } from '../primitives/shared.ts';
import { transientNoticePresentation } from '../flow/transient-notice-presentation.ts';
import { waitingPresentation, waitKindLabel } from '../flow/waiting-presentation.ts';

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

export function activityLabel(state: Activity['state'], locale: PierLocale = 'zh'): string {
  return locale === 'en' ? activityNamesEn[state] : activityNames[state];
}

export function ActivityBadge({
  activity,
  locale,
  compact = false,
  simplifyWaiting = false,
}: {
  activity?: Activity;
  locale: PierLocale;
  compact?: boolean;
  simplifyWaiting?: boolean;
}) {
  const state = activity?.state ?? 'unknown';
  const waiting = activity?.waiting?.length
    ? waitingPresentation(activity.waiting, locale)
    : undefined;
  const isHumanBlocking = isBlockingSessionActivity(activity);
  const isTerminal = isTerminalSessionActivity(activity);
  const transientNotice =
    !isHumanBlocking && !isTerminal ? transientNoticePresentation(activity, locale) : undefined;
  if (transientNotice) {
    const title = waiting
      ? `${transientNotice.tooltip} · ${waiting.headline}`
      : transientNotice.tooltip;
    return (
      <span
        className={`activity activity-transient-notice is-${transientNotice.tone}`}
        data-activity="running"
        data-transient-notice={transientNotice.kind}
        data-notice-attempt={transientNotice.attempt}
        title={title}
      >
        <i aria-hidden="true" />
        {transientNotice.badgeLabel}
      </span>
    );
  }
  if (waiting && !isHumanBlocking && !isTerminal) {
    const primary = waiting.groups[0];
    const noun = waitKindLabel(primary.kind, locale, primary.count);
    const label = simplifyWaiting
      ? locale === 'en'
        ? 'Running'
        : '执行中'
      : compact
        ? locale === 'en'
          ? `Waiting for ${noun}`
          : `等待${noun}`
        : waiting.headline;
    return (
      <span
        className="activity activity-waiting"
        data-activity="waiting"
        data-waiting-count={waiting.total}
        title={waiting.headline + (waiting.description ? ` · ${waiting.description}` : '')}
      >
        <i aria-hidden="true" />
        {label}
      </span>
    );
  }
  if (compact && (state === 'idle' || state === 'unknown')) return null;
  const label = activityLabel(state, locale);
  const title = isHumanBlocking && waiting ? `${label} · ${waiting.headline}` : label;
  return (
    <span className={'activity activity-' + state} data-activity={state} title={title}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

export const centerDeviceName = '中心设备';

export function centerDeviceLabel(locale: PierLocale = 'zh'): string {
  return locale === 'en' ? 'Center Hub' : centerDeviceName;
}

export function DeviceBadge({
  locale,
  device,
}: {
  locale: PierLocale;
  device?: Session['device'];
}) {
  const isEn = locale === 'en';
  const state =
    maintenanceLabel(device?.maintenance, isEn) ||
    (device?.sourceUnavailable
      ? isEn
        ? 'Snapshot'
        : '历史快照'
      : device && !device.online
        ? isEn
          ? 'Offline'
          : '离线'
        : '');
  const label = device?.name ?? centerDeviceLabel(locale);
  return (
    <span
      className="device-badge"
      data-remote={device ? '' : undefined}
      data-maintenance={device?.maintenance?.state}
      data-stale={state ? '' : undefined}
      data-testid="session-device"
      title={
        isEn
          ? `Origin device: ${label}${state ? ` · ${state}` : ''}`
          : `来源设备：${label}${state ? ` · ${state}` : ''}`
      }
    >
      <span className="device-badge-name">{label}</span>
      {state && <span className="device-badge-state">{state}</span>}
    </span>
  );
}

export function CollaborationBadge({
  locale,
  access,
}: {
  locale: PierLocale;
  access?: PierMcpAccess;
}) {
  const isEn = locale === 'en';
  if (!access) return null;
  const canSend = access === 'read-write';
  return (
    <span
      className={'collaboration-badge' + (canSend ? ' is-rw' : ' is-ro')}
      data-testid="session-collaboration"
      title={
        canSend
          ? isEn
            ? 'Can discover devices, search sessions, and message peers via MCP'
            : '可查看工作区设备、检索会话并发送消息'
          : isEn
            ? 'Can inspect workspace devices and sessions (read-only)'
            : '可查看工作区设备和会话'
      }
    >
      {canSend ? (isEn ? 'Collab' : '可协作') : isEn ? 'Read-Only' : '工作区只读'}
    </span>
  );
}
