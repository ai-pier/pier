import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { QuotaDeviceView } from '../quota-model.ts';
import type { UsageLocale, UsageTheme } from './format.ts';
import { countDeviceAttentionViews } from './quota-presentation.ts';

export interface QuotaDeviceSwitcherProps {
  devices: readonly QuotaDeviceView[];
  selectedDeviceId: string;
  locale: UsageLocale;
  theme?: UsageTheme;
  onSelect(deviceId: string): void;
}

const MAX_INLINE_DEVICE_PILLS = 5;

function deviceOptionLabel(entry: QuotaDeviceView, locale: UsageLocale): string {
  const en = locale === 'en';
  const attention = countDeviceAttentionViews(entry);
  const parts = [entry.deviceName];
  if (entry.online === false || entry.status === 'offline') {
    parts.push(en ? 'Offline' : '离线');
  } else if (attention > 0) {
    parts.push(en ? `${attention} pending` : `${attention} 待处理`);
  }
  return parts.join(' · ');
}

export function QuotaDeviceSwitcher({
  devices,
  selectedDeviceId,
  locale,
  theme,
  onSelect,
}: QuotaDeviceSwitcherProps) {
  const en = locale === 'en';
  if (devices.length <= 1) {
    const solo = devices[0];
    if (!solo) return null;
    const offline = solo.online === false || solo.status === 'offline';
    return (
      <div className="pier-qm-device-solo" data-testid="quota-device-switcher">
        <i className={`pier-qm-dot${offline ? ' is-offline' : ' is-online'}`} aria-hidden="true" />
        <span className="pier-qm-device-solo-name" title={solo.deviceName}>
          {solo.deviceName}
        </span>
      </div>
    );
  }

  const usePillsOnDesktop = devices.length <= MAX_INLINE_DEVICE_PILLS;
  const selectOptions = devices.map((entry) => ({
    value: entry.deviceId,
    label: deviceOptionLabel(entry, locale),
  }));

  return (
    <div
      className={`pier-qm-switcher${usePillsOnDesktop ? ' has-pills' : ''}`}
      data-testid="quota-device-switcher"
    >
      {usePillsOnDesktop && (
        <div
          className="pier-qm-device-pills"
          role="tablist"
          aria-label={en ? 'Quota device' : '额度设备'}
        >
          {devices.map((entry) => {
            const active = entry.deviceId === selectedDeviceId;
            const offline = entry.online === false || entry.status === 'offline';
            const attention = countDeviceAttentionViews(entry);
            return (
              <button
                key={entry.deviceId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`pier-qm-device-pill${active ? ' is-active' : ''}`}
                data-quota-device={entry.deviceId}
                title={deviceOptionLabel(entry, locale)}
                onClick={() => onSelect(entry.deviceId)}
              >
                <i
                  className={`pier-qm-dot${offline ? ' is-offline' : ' is-online'}`}
                  aria-hidden="true"
                />
                <span className="pier-qm-device-pill-name">{entry.deviceName}</span>
                {attention > 0 && !offline && (
                  <span
                    className="pier-qm-device-pill-count"
                    aria-label={en ? `${attention} pending` : `${attention} 项待处理`}
                  >
                    {attention}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div className={usePillsOnDesktop ? 'pier-qm-device-select-mobile' : 'pier-qm-device-select'}>
        <PierSelect
          variant="compact"
          locale={en ? 'en' : 'zh'}
          theme={theme === 'dark' || theme === 'light' ? theme : undefined}
          ariaLabel={en ? 'Quota device' : '额度设备'}
          title={en ? 'Select quota device' : '选择额度设备'}
          value={selectedDeviceId}
          onChange={onSelect}
          options={selectOptions}
        />
      </div>
    </div>
  );
}
