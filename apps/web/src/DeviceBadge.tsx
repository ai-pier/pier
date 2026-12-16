import type { Session } from '@ai-pier/core';
import { useLocale, type UiLocale } from './i18n.tsx';

export const centerDeviceName = '中心设备';

export function centerDeviceLabel(locale: UiLocale = 'zh'): string {
  return locale === 'en' ? 'Center Hub' : centerDeviceName;
}

export function DeviceBadge({ device }: { device?: Session['device'] }) {
  const { locale, isEn } = useLocale();
  const state = device?.sourceUnavailable
    ? isEn
      ? 'Snapshot'
      : '历史快照'
    : device && !device.online
      ? isEn
        ? 'Offline'
        : '离线'
      : '';
  const label = device?.name ?? centerDeviceLabel(locale);
  return (
    <span
      className="device-badge"
      data-remote={device ? '' : undefined}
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
