import { defineComponent, h, toRaw, type PropType, type SlotsType, type VNodeChild } from 'vue';
import {
  PierSessionSidebar as ReactSidebar,
  type PierSessionSidebarProps as ReactProps,
  type PierSessionSidebarClient,
} from '@ai-pier/react';
import type { Session } from '@ai-pier/core';
import { useProvidedPluginHost } from './PluginHost.ts';
import { slotNode, wrapReactComponent } from './bridge.ts';

export type { PierSessionSidebarClient };
export type PierSessionSidebarProps = Omit<
  ReactProps,
  'headerExtra' | 'footerExtra' | 'renderSessionExtra' | 'beforeScroll' | 'scrollContainerRef'
>;
export type PierSessionSidebarSlots = {
  'session-extra'?: (context: { session: Session }) => VNodeChild;
  'header-extra'?: () => VNodeChild;
  'footer-extra'?: () => VNodeChild;
};

const SidebarView = wrapReactComponent(ReactSidebar);
const optionalFlag = { type: Boolean, default: undefined };
export const PierSessionSidebar = defineComponent({
  name: 'PierSessionSidebar',
  props: {
    client: { type: Object as PropType<PierSessionSidebarClient>, required: true },
    host: Object as PropType<ReactProps['host']>,
    eventStream: Object as PropType<ReactProps['eventStream']>,
    sessions: Array as PropType<ReactProps['sessions']>,
    devices: Array as PropType<ReactProps['devices']>,
    selectedSessionId: String,
    locale: String as PropType<ReactProps['locale']>,
    theme: String as PropType<ReactProps['theme']>,
    onSelectSession: { type: Function as PropType<ReactProps['onSelectSession']>, required: true },
    onNewSession: Function as PropType<ReactProps['onNewSession']>,
    onRenameSession: Function as PropType<ReactProps['onRenameSession']>,
    onArchiveSession: Function as PropType<ReactProps['onArchiveSession']>,
    sessionMenuItems: Function as PropType<ReactProps['sessionMenuItems']>,
    searchCommands: Array as PropType<ReactProps['searchCommands']>,
    onOpenCommandBar: Function as PropType<ReactProps['onOpenCommandBar']>,
    handleSearchShortcut: optionalFlag,
    showShortcut: optionalFlag,
    showPluginOverlays: optionalFlag,
    allowRename: optionalFlag,
    allowArchive: optionalFlag,
    className: String,
    heading: String,
    providerLabels: Object as PropType<ReactProps['providerLabels']>,
    forcedTriage: String as PropType<ReactProps['forcedTriage']>,
    onClearForcedTriage: Function as PropType<ReactProps['onClearForcedTriage']>,
    onCloseMobile: Function as PropType<ReactProps['onCloseMobile']>,
    issues: Array as PropType<ReactProps['issues']>,
    loading: optionalFlag,
    refreshing: optionalFlag,
    failure: String,
    onRefresh: Function as PropType<ReactProps['onRefresh']>,
    onOpenSourceGuidance: Function as PropType<ReactProps['onOpenSourceGuidance']>,
    dismissals: Object as PropType<ReactProps['dismissals']>,
    attentionError: String,
    onDismissAttention: Function as PropType<ReactProps['onDismissAttention']>,
    onRestoreAttention: Function as PropType<ReactProps['onRestoreAttention']>,
  },
  slots: Object as SlotsType<PierSessionSidebarSlots>,
  setup(props, { slots }) {
    const host = useProvidedPluginHost();
    return () =>
      h(SidebarView, {
        ...props,
        client: toRaw(props.client),
        host: toRaw(props.host) ?? host?.value,
        eventStream: toRaw(props.eventStream),
        headerExtra: slots['header-extra'] && slotNode(() => slots['header-extra']?.()),
        footerExtra: slots['footer-extra'] && slotNode(() => slots['footer-extra']?.()),
        renderSessionExtra: slots['session-extra']
          ? (session) => slotNode(() => slots['session-extra']?.({ session }))
          : undefined,
      } satisfies ReactProps);
  },
});
