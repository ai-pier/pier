import {
  PierHudStrip as ReactPierHudStrip,
  PierLeadQuickDock as ReactPierLeadQuickDock,
  PierQuotaPanel as ReactPierQuotaPanel,
  PierSessionOverlay as ReactPierSessionOverlay,
  type PierHudStripProps,
  type PierHudStripStatusContext,
  type PierLeadQuickDockItemContext,
  type PierLeadQuickDockProps,
  type PierLocale,
  type PierQuotaPanelAccountContext,
  type PierQuotaPanelProps,
  type PierSessionOverlayHeaderContext,
  type PierSessionOverlayProps,
  type PierTheme,
} from '@ai-pier/react';
import type {
  HudSessionEntry,
  HudSessionStatus,
  QuotaOverviewEmptyReason,
  SessionTopologyEmptyReason,
} from '@ai-pier/sdk';
import {
  defineComponent,
  getCurrentInstance,
  h,
  toRaw,
  type CSSProperties,
  type PropType,
} from 'vue';
import { slotNode, wrapReactComponent } from './bridge.ts';

export type {
  PierHudStripProps,
  PierHudStripStatusContext,
  PierLeadQuickDockItemContext,
  PierLeadQuickDockProps,
  PierQuotaPanelAccountContext,
  PierQuotaPanelProps,
  PierSessionOverlayHeaderContext,
  PierSessionOverlayProps,
};

const SessionOverlayView = wrapReactComponent(ReactPierSessionOverlay);
const LeadQuickDockView = wrapReactComponent(ReactPierLeadQuickDock);
const QuotaPanelView = wrapReactComponent(ReactPierQuotaPanel);
const HudStripView = wrapReactComponent(ReactPierHudStrip);

function hasListener(
  vnodeProps: Record<string, unknown> | null | undefined,
  camelName: string,
  kebabName: string,
): boolean {
  if (!vnodeProps) return false;
  return Boolean(vnodeProps[camelName] ?? vnodeProps[kebabName]);
}

export const PierSessionOverlay = defineComponent({
  name: 'PierSessionOverlay',
  props: {
    open: { type: Boolean, required: true },
    sessionId: { type: String, required: true },
    fullscreen: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    defaultFullscreen: { type: Boolean, default: false },
    pushOverlayLayer: Function as PropType<PierSessionOverlayProps['pushOverlayLayer']>,
    closeOnBackdrop: { type: Boolean, default: true },
    title: String,
    subtitle: String,
    embedProps: Object as PropType<PierSessionOverlayProps['embedProps']>,
    client: Object as PropType<PierSessionOverlayProps['client']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierSessionOverlayProps['fetch']>,
    theme: String as PropType<PierTheme>,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
    style: Object as PropType<CSSProperties>,
  },
  emits: {
    close: () => true,
    fullscreenChange: (_fullscreen: boolean) => true,
  },
  setup(props, { emit, slots }) {
    const handleClose = () => emit('close');
    const handleFullscreenChange = (next: boolean) => emit('fullscreenChange', next);
    const renderHeader = (ctx: PierSessionOverlayHeaderContext) =>
      slotNode(() => slots.header?.(ctx));
    const headerActionsNode = slotNode(() => slots.headerActions?.());

    return () =>
      h(SessionOverlayView, {
        open: props.open,
        sessionId: props.sessionId,
        onClose: handleClose,
        fullscreen: props.fullscreen,
        defaultFullscreen: props.defaultFullscreen,
        onFullscreenChange: handleFullscreenChange,
        pushOverlayLayer: props.pushOverlayLayer,
        closeOnBackdrop: props.closeOnBackdrop,
        title: props.title,
        subtitle: props.subtitle,
        headerActions: slots.headerActions ? headerActionsNode : undefined,
        renderHeader: slots.header ? renderHeader : undefined,
        embedProps: props.embedProps ? toRaw(props.embedProps) : undefined,
        client: props.client ? toRaw(props.client) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        theme: props.theme,
        locale: props.locale,
        className: props.className,
        style: props.style,
      });
  },
});

export const PierLeadQuickDock = defineComponent({
  name: 'PierLeadQuickDock',
  props: {
    entries: Array as PropType<PierLeadQuickDockProps['entries']>,
    counts: Object as PropType<PierLeadQuickDockProps['counts']>,
    controller: Object as PropType<PierLeadQuickDockProps['controller']>,
    client: Object as PropType<PierLeadQuickDockProps['client']>,
    eventStream: Object as PropType<PierLeadQuickDockProps['eventStream']>,
    onEvent: Function as PropType<PierLeadQuickDockProps['onEvent']>,
    quota: Object as PropType<PierLeadQuickDockProps['quota']>,
    localDeviceId: String,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierLeadQuickDockProps['fetch']>,
    selectedSessionId: String,
    isLead: Function as PropType<PierLeadQuickDockProps['isLead']>,
    leadIds: [Array, Object] as PropType<PierLeadQuickDockProps['leadIds']>,
    onlyLeads: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    defaultOnlyLeads: { type: Boolean, default: false },
    collapsible: { type: Boolean, default: false },
    defaultCollapsed: { type: Boolean, default: false },
    collapsed: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    topologyHasProvider: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    topologyEmptyReason: String as PropType<SessionTopologyEmptyReason | undefined>,
    theme: String as PropType<PierTheme>,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
    style: Object as PropType<CSSProperties>,
  },
  emits: {
    onlyLeadsChange: (_onlyLeads: boolean) => true,
    collapsedChange: (_collapsed: boolean) => true,
    selectSession: (_sessionId: string, _entry: HudSessionEntry) => true,
    markRead: (_sessionId: string, _entry: HudSessionEntry) => true,
    markAllRead: (_unreadIds: readonly string[]) => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit, slots }) {
    const instance = getCurrentInstance();
    const handleOnlyLeadsChange = (next: boolean) => emit('onlyLeadsChange', next);
    const handleCollapsedChange = (next: boolean) => emit('collapsedChange', next);
    const handleSelectSession = (sessionId: string, entry: HudSessionEntry) =>
      emit('selectSession', sessionId, entry);
    const handleMarkRead = (sessionId: string, entry: HudSessionEntry) =>
      emit('markRead', sessionId, entry);
    const handleMarkAllRead = (unreadIds: readonly string[]) => emit('markAllRead', unreadIds);
    const handleError = (error: Error) => emit('error', error);
    const renderItem = (ctx: PierLeadQuickDockItemContext) => slotNode(() => slots.item?.(ctx));
    const renderEmpty = (reason: SessionTopologyEmptyReason) =>
      slotNode(() => slots.empty?.({ reason }));

    return () => {
      const vnodeProps = instance?.vnode.props;
      return h(LeadQuickDockView, {
        entries: props.entries,
        counts: props.counts,
        controller: props.controller ? toRaw(props.controller) : undefined,
        client: props.client ? toRaw(props.client) : undefined,
        eventStream: props.eventStream ? toRaw(props.eventStream) : undefined,
        onEvent: props.onEvent,
        quota: props.quota ? toRaw(props.quota) : undefined,
        localDeviceId: props.localDeviceId,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        selectedSessionId: props.selectedSessionId,
        isLead: props.isLead,
        leadIds: props.leadIds,
        onlyLeads: props.onlyLeads,
        defaultOnlyLeads: props.defaultOnlyLeads,
        onOnlyLeadsChange: handleOnlyLeadsChange,
        collapsible: props.collapsible,
        defaultCollapsed: props.defaultCollapsed,
        collapsed: props.collapsed,
        onCollapsedChange: handleCollapsedChange,
        topologyHasProvider: props.topologyHasProvider,
        topologyEmptyReason: props.topologyEmptyReason,
        onSelectSession: handleSelectSession,
        onMarkRead: hasListener(vnodeProps, 'onMarkRead', 'onMark-read')
          ? handleMarkRead
          : undefined,
        onMarkAllRead: hasListener(vnodeProps, 'onMarkAllRead', 'onMark-all-read')
          ? handleMarkAllRead
          : undefined,
        onError: hasListener(vnodeProps, 'onError', 'onError') ? handleError : undefined,
        renderItem: slots.item ? renderItem : undefined,
        renderEmpty: slots.empty ? renderEmpty : undefined,
        theme: props.theme,
        locale: props.locale,
        className: props.className,
        style: props.style,
      });
    };
  },
});

export const PierQuotaPanel = defineComponent({
  name: 'PierQuotaPanel',
  props: {
    snapshot: Object as PropType<PierQuotaPanelProps['snapshot']>,
    controller: Object as PropType<PierQuotaPanelProps['controller']>,
    client: Object as PropType<PierQuotaPanelProps['client']>,
    deviceId: String,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierQuotaPanelProps['fetch']>,
    sessions: Array as PropType<PierQuotaPanelProps['sessions']>,
    localDeviceId: String,
    compact: { type: Boolean, default: false },
    theme: String as PropType<PierTheme>,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
    style: Object as PropType<CSSProperties>,
  },
  emits: {
    selectSession: (_sessionId: string, _entry: HudSessionEntry) => true,
    refresh: () => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit, slots }) {
    const instance = getCurrentInstance();
    const handleSelectSession = (sessionId: string, entry: HudSessionEntry) =>
      emit('selectSession', sessionId, entry);
    const handleRefresh = () => emit('refresh');
    const handleError = (error: Error) => emit('error', error);
    const renderAccount = (ctx: PierQuotaPanelAccountContext) =>
      slotNode(() => slots.account?.(ctx));
    const renderEmpty = (reason: QuotaOverviewEmptyReason) =>
      slotNode(() => slots.empty?.({ reason }));

    return () => {
      const vnodeProps = instance?.vnode.props;
      return h(QuotaPanelView, {
        snapshot: props.snapshot,
        controller: props.controller ? toRaw(props.controller) : undefined,
        client: props.client ? toRaw(props.client) : undefined,
        deviceId: props.deviceId,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        sessions: props.sessions,
        localDeviceId: props.localDeviceId,
        compact: props.compact,
        onSelectSession: handleSelectSession,
        onRefresh: hasListener(vnodeProps, 'onRefresh', 'onRefresh') ? handleRefresh : undefined,
        onError: hasListener(vnodeProps, 'onError', 'onError') ? handleError : undefined,
        renderAccount: slots.account ? renderAccount : undefined,
        renderEmpty: slots.empty ? renderEmpty : undefined,
        theme: props.theme,
        locale: props.locale,
        className: props.className,
        style: props.style,
      });
    };
  },
});

export const PierHudStrip = defineComponent({
  name: 'PierHudStrip',
  props: {
    counts: { type: Object as PropType<PierHudStripProps['counts']>, required: true },
    entries: Array as PropType<PierHudStripProps['entries']>,
    quota: Object as PropType<PierHudStripProps['quota']>,
    activeFilter: {
      type: String as PropType<HudSessionStatus | 'all'>,
      default: 'all',
    },
    theme: String as PropType<PierTheme>,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
    style: Object as PropType<CSSProperties>,
  },
  emits: {
    filterChange: (_next: HudSessionStatus | 'all') => true,
    selectNextAttention: (_sessionId: string, _entry: HudSessionEntry) => true,
  },
  setup(props, { emit, slots }) {
    const instance = getCurrentInstance();
    const handleFilterChange = (next: HudSessionStatus | 'all') => emit('filterChange', next);
    const handleSelectNext = (sessionId: string, entry: HudSessionEntry) =>
      emit('selectNextAttention', sessionId, entry);
    const renderStatus = (ctx: PierHudStripStatusContext) => slotNode(() => slots.status?.(ctx));
    const leftSlotNode = slotNode(() => slots.left?.());
    const centerSlotNode = slotNode(() => slots.center?.());
    const rightSlotNode = slotNode(() => slots.right?.());

    return () => {
      const vnodeProps = instance?.vnode.props;
      return h(HudStripView, {
        counts: props.counts,
        entries: props.entries,
        quota: props.quota,
        leftSlot: slots.left ? leftSlotNode : undefined,
        centerSlot: slots.center ? centerSlotNode : undefined,
        rightSlot: slots.right ? rightSlotNode : undefined,
        activeFilter: props.activeFilter,
        onFilterChange: handleFilterChange,
        onSelectNextAttention: hasListener(
          vnodeProps,
          'onSelectNextAttention',
          'onSelect-next-attention',
        )
          ? handleSelectNext
          : undefined,
        renderStatus: slots.status ? renderStatus : undefined,
        theme: props.theme,
        locale: props.locale,
        className: props.className,
        style: props.style,
      });
    };
  },
});
