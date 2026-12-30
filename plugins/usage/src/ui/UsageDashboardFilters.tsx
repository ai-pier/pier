import { useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { UsageChannelsResponse, UsageDeviceStatus, UsageRangePreset } from '../model.ts';
import {
  formatDeviceSyncStatus,
  formatRangeLabel,
  formatRelativeSyncTime,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';
import {
  UsageObservabilityWeeksSelect,
  type UsageObservabilityWeeks,
} from './UsageObservabilityPanel.tsx';

const DASHBOARD_RANGES: readonly UsageRangePreset[] = ['today', '7d', '30d', '90d', '365d'];

function deviceStatusTone(status?: string): 'good' | 'warn' | 'err' | 'muted' {
  if (status === 'local' || status === 'synced') return 'good';
  if (status === 'offline_cached' || status === 'syncing' || status === 'pending') return 'warn';
  return status === 'error' ? 'err' : 'muted';
}

export interface UsageDashboardFiltersProps {
  viewTab: 'overview' | 'observability';
  range: UsageRangePreset;
  onRangeChange(preset: UsageRangePreset): void;
  obsWeeks: UsageObservabilityWeeks;
  onObsWeeksChange(weeks: UsageObservabilityWeeks): void;
  isMultiDevice: boolean;
  devices: readonly UsageDeviceStatus[];
  device: string;
  onDeviceChange(value: string): void;
  channel: string;
  onChannelChange(value: string): void;
  channelsRes: UsageChannelsResponse | null;
  runtime: string;
  onRuntimeChange(value: string): void;
  runtimesList: readonly string[];
  model: string;
  onModelChange(value: string): void;
  modelOptions: readonly string[];
  includeSubagents: boolean;
  onIncludeSubagentsChange(value: boolean): void;
  locale: UsageLocale;
  theme: UsageTheme;
}

export function UsageDashboardFilters({
  viewTab,
  range,
  onRangeChange,
  obsWeeks,
  onObsWeeksChange,
  isMultiDevice,
  devices,
  device,
  onDeviceChange,
  channel,
  onChannelChange,
  channelsRes,
  runtime,
  onRuntimeChange,
  runtimesList,
  model,
  onModelChange,
  modelOptions,
  includeSubagents,
  onIncludeSubagentsChange,
  locale,
  theme,
}: UsageDashboardFiltersProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const isEn = locale === 'en';
  const activeFilterCount =
    (channel ? 1 : 0) + (runtime ? 1 : 0) + (model ? 1 : 0) + (!includeSubagents ? 1 : 0);

  return (
    <section className="pier-usage-filter-shell" aria-label={isEn ? 'Usage filters' : '用量筛选'}>
      <div className="pier-usage-controls">
        <div className="pier-usage-controls-left">
          <h2 className="pier-usage-section-title">{isEn ? 'Usage' : '用量'}</h2>
          {viewTab === 'observability' ? (
            <UsageObservabilityWeeksSelect
              weeks={obsWeeks}
              locale={locale}
              theme={theme}
              onChange={onObsWeeksChange}
            />
          ) : (
            <div
              className="pier-usage-seg"
              role="group"
              aria-label={isEn ? 'Time range' : '时间窗口'}
              data-testid="usage-range-switcher"
            >
              {DASHBOARD_RANGES.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={range === preset ? 'is-active' : undefined}
                  aria-pressed={range === preset}
                  data-range={preset}
                  onClick={() => onRangeChange(preset)}
                >
                  {formatRangeLabel(preset, locale)}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="pier-usage-controls-right">
          {isMultiDevice && (
            <PierSelect
              className="pier-usage-select"
              variant="compact"
              locale={locale}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={isEn ? 'Filter by device' : '按设备筛选'}
              title={isEn ? 'Filter by device' : '按设备筛选'}
              value={device}
              onChange={onDeviceChange}
              testId="usage-filter-device"
              options={[
                {
                  value: '',
                  label: isEn ? `All Devices (${devices.length})` : `全部设备 (${devices.length})`,
                },
                ...devices.map((d) => ({
                  value: d.deviceId,
                  label: `${d.name} · ${formatDeviceSyncStatus(d.syncStatus, locale)}`,
                })),
              ]}
            />
          )}

          <button
            type="button"
            className={`pier-usage-btn pier-usage-filter-toggle${advancedOpen || activeFilterCount > 0 ? ' is-active' : ''}`}
            aria-expanded={advancedOpen}
            aria-controls="pier-usage-advanced-panel"
            data-testid="usage-advanced-filters"
            onClick={() => setAdvancedOpen((open) => !open)}
          >
            <span>{isEn ? 'Filters' : '筛选'}</span>
            {activeFilterCount > 0 && (
              <span className="pier-usage-filter-count">{activeFilterCount}</span>
            )}
          </button>
        </div>
      </div>

      {advancedOpen && (
        <div id="pier-usage-advanced-panel" className="pier-usage-advanced-panel">
          <PierSelect
            className="pier-usage-select"
            variant="compact"
            locale={locale}
            theme={theme === 'dark' || theme === 'light' ? theme : undefined}
            ariaLabel={isEn ? 'Filter by channel' : '按通道筛选'}
            title={isEn ? 'Filter by channel' : '按通道筛选'}
            value={channel}
            onChange={onChannelChange}
            testId="usage-filter-channel"
            options={[
              { value: '', label: isEn ? 'All Channels' : '全部通道' },
              ...(channelsRes?.channels ?? []).map((ch) => ({
                value: ch.channelId,
                label: ch.label,
              })),
            ]}
          />

          <PierSelect
            className="pier-usage-select"
            variant="compact"
            locale={locale}
            theme={theme === 'dark' || theme === 'light' ? theme : undefined}
            ariaLabel={isEn ? 'Filter by runtime' : '按运行时筛选'}
            title={isEn ? 'Filter by runtime' : '按运行时筛选'}
            value={runtime}
            onChange={onRuntimeChange}
            testId="usage-filter-runtime"
            options={[
              { value: '', label: isEn ? 'All Runtimes' : '全部运行时' },
              ...runtimesList.map((rt) => ({
                value: rt,
                label: rt,
              })),
            ]}
          />

          <PierSelect
            className="pier-usage-select"
            variant="compact"
            locale={locale}
            theme={theme === 'dark' || theme === 'light' ? theme : undefined}
            ariaLabel={isEn ? 'Filter by model' : '按模型筛选'}
            title={isEn ? 'Filter by model' : '按模型筛选'}
            value={model}
            onChange={onModelChange}
            testId="usage-filter-model"
            options={[
              { value: '', label: isEn ? 'All Models' : '全部模型' },
              ...modelOptions.map((m) => ({
                value: m,
                label: m,
              })),
            ]}
          />

          <label className="pier-usage-checkbox">
            <input
              type="checkbox"
              checked={includeSubagents}
              onChange={(e) => onIncludeSubagentsChange(e.target.checked)}
            />
            <span>{isEn ? 'Subagents' : '含子会话'}</span>
          </label>
        </div>
      )}

      {isMultiDevice && devices.length > 1 && (
        <div
          className="pier-usage-device-strip"
          aria-label={isEn ? 'Usage device scope' : '用量设备范围'}
          data-testid="usage-device-strip"
        >
          <button
            type="button"
            className={`pier-usage-device-chip${device === '' ? ' is-active' : ''}`}
            onClick={() => onDeviceChange('')}
            data-device-chip="all"
          >
            <span className="pier-usage-device-chip-name">{isEn ? 'All Devices' : '全部设备'}</span>
            <span className="pier-usage-device-chip-meta">{devices.length}</span>
          </button>
          {devices.map((d) => {
            const tone = deviceStatusTone(d.syncStatus);
            const active = device === d.deviceId;
            const statusText = formatDeviceSyncStatus(d.syncStatus, locale);
            const syncRel = d.lastSyncedAt ? formatRelativeSyncTime(d.lastSyncedAt, locale) : '';
            const tooltip = [
              `${d.name} (${d.deviceId})`,
              statusText,
              d.lastSyncedAt
                ? `${isEn ? 'Last synced' : '最近同步'}: ${d.lastSyncedAt}`
                : isEn
                  ? 'Not synced yet'
                  : '尚未同步',
              d.error ? `${isEn ? 'Error' : '错误'}: ${d.error}` : '',
            ]
              .filter(Boolean)
              .join('\n');
            return (
              <button
                key={d.deviceId}
                type="button"
                className={`pier-usage-device-chip${active ? ' is-active' : ''}`}
                title={tooltip}
                onClick={() => onDeviceChange(device === d.deviceId ? '' : d.deviceId)}
                data-device-chip={d.deviceId}
                data-device-status={d.syncStatus}
              >
                <i className={`pier-usage-status-dot is-${tone}`} aria-hidden="true" />
                <span className="pier-usage-device-chip-name">{d.name}</span>
                {!d.local && syncRel && (
                  <span className="pier-usage-device-chip-meta">{syncRel}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
