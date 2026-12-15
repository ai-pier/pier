import type { Session } from '@ai-pier/core';

export const centerDeviceName = '中心设备';

export function DeviceBadge({ device }: { device?: Session['device'] }) {
  const state = device?.sourceUnavailable ? '历史快照' : device && !device.online ? '离线' : '';
  const label = device?.name ?? centerDeviceName;
  return (
    <span
      className="device-badge"
      data-remote={device ? '' : undefined}
      data-stale={state ? '' : undefined}
      data-testid="session-device"
      title={`来源设备：${label}${state ? ` · ${state}` : ''}`}
    >
      <span className="device-badge-name">{label}</span>
      {state && <span className="device-badge-state">{state}</span>}
    </span>
  );
}
