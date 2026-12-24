export { PierSessionQuotaBadge } from './quota.ts';
export type { PierSessionQuotaBadgeProps } from '../ui/PierSessionQuotaBadge.tsx';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  toRaw,
  watchEffect,
  type PropType,
} from 'vue';
import {
  PierUsageBadge as ReactPierUsageBadge,
  PierUsageDashboard as ReactPierUsageDashboard,
  type PierUsageBadgeProps,
  type PierUsageDashboardProps,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from '../ui/index.ts';
import type { UsageGroupBy, UsageRangePreset, UsageSplitBy } from '../model.ts';

export type {
  PierUsageBadgeProps,
  PierUsageDashboardProps,
  UsageClientLike,
  UsageLocale,
  UsageTheme,
};
export { UsageClient, type UsageJsonClient } from '../client.ts';
export type {
  SessionHealthActiveContextDimension,
  SessionHealthCompactionDimension,
  SessionHealthDimensionKey,
  SessionHealthDiskDimension,
  SessionHealthLevel,
  SessionHealthLifecycleDimension,
  SessionHealthReason,
  SessionHealthStorageKind,
  SessionHealthSummary,
  UsageAccuracy,
  UsageBreakdownResponse,
  UsageChannelInfo,
  UsageChannelKind,
  UsageChannelsResponse,
  UsageDeviceStatus,
  UsageDeviceSyncStatus,
  UsageDevicesResponse,
  UsageGroupBy,
  UsageHeatmapDay,
  UsageRangePreset,
  UsageSessionResponse,
  UsageSessionsResponse,
  UsageSplitBy,
  UsageSummaryResponse,
  UsageTimeseriesResponse,
  UsageTokenMetrics,
} from '../model.ts';

export const PierUsageDashboard = defineComponent({
  name: 'PierUsageDashboard',
  props: {
    client: Object as PropType<UsageClientLike>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<typeof fetch>,
    locale: { type: String as PropType<UsageLocale>, default: 'zh' },
    theme: { type: String as PropType<UsageTheme>, default: 'light' },
    defaultRange: { type: String as PropType<UsageRangePreset>, default: '30d' },
    defaultGroupBy: { type: String as PropType<UsageGroupBy>, default: 'channel' },
    defaultSplitBy: { type: String as PropType<UsageSplitBy>, default: 'channel' },
    defaultDevice: String,
    tz: String,
    className: String,
  },
  emits: {
    selectSession: (_sessionId: string) => true,
  },
  setup(props, { emit }) {
    const container = ref<HTMLDivElement | null>(null);
    let root: Root | null = null;

    onMounted(() => {
      if (!container.value) return;
      root = createRoot(container.value);
      watchEffect(() => {
        if (!root) return;
        root.render(
          createElement(ReactPierUsageDashboard, {
            client: props.client ? toRaw(props.client) : undefined,
            hubOrigin: props.hubOrigin,
            token: props.token,
            fetch: props.fetch,
            locale: props.locale,
            theme: props.theme,
            defaultRange: props.defaultRange,
            defaultGroupBy: props.defaultGroupBy,
            defaultSplitBy: props.defaultSplitBy,
            defaultDevice: props.defaultDevice,
            tz: props.tz,
            className: props.className,
            onSelectSession: (sessionId: string) => emit('selectSession', sessionId),
          } satisfies PierUsageDashboardProps),
        );
      });
    });

    onBeforeUnmount(() => {
      const current = root;
      root = null;
      if (current) queueMicrotask(() => current.unmount());
    });

    return () => h('div', { ref: container, style: { display: 'contents' } });
  },
});

export const PierUsageBadge = defineComponent({
  name: 'PierUsageBadge',
  props: {
    client: Object as PropType<UsageClientLike>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<typeof fetch>,
    sessionId: { type: String, required: true },
    locale: { type: String as PropType<UsageLocale>, default: 'zh' },
    theme: String as PropType<UsageTheme>,
    refreshKey: [Number, String] as PropType<number | string>,
    className: String,
  },
  emits: {
    click: () => true,
  },
  setup(props, { emit }) {
    const container = ref<HTMLDivElement | null>(null);
    let root: Root | null = null;

    onMounted(() => {
      if (!container.value) return;
      root = createRoot(container.value);
      watchEffect(() => {
        if (!root) return;
        root.render(
          createElement(ReactPierUsageBadge, {
            client: props.client ? toRaw(props.client) : undefined,
            hubOrigin: props.hubOrigin,
            token: props.token,
            fetch: props.fetch,
            sessionId: props.sessionId,
            locale: props.locale,
            theme: props.theme,
            refreshKey: props.refreshKey,
            className: props.className,
            onClick: () => emit('click'),
          } satisfies PierUsageBadgeProps),
        );
      });
    });

    onBeforeUnmount(() => {
      const current = root;
      root = null;
      if (current) queueMicrotask(() => current.unmount());
    });

    return () => h('div', { ref: container, style: { display: 'contents' } });
  },
});
