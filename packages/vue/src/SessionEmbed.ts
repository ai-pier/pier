import {
  PierSessionEmbed as ReactPierSessionEmbed,
  PierSessionPicker as ReactPierSessionPicker,
  type FileLinkRef,
  type PierLocale,
  type PierSessionEmbedClient,
  type PierSessionEmbedProps as ReactPierSessionEmbedProps,
  type PierSessionPickerClient,
  type PierSessionPickerProps as ReactPierSessionPickerProps,
  type PierTheme,
} from '@ai-pier/react';
import type { Detail, Receipt, Session } from '@ai-pier/core';
import { defineComponent, getCurrentInstance, h, toRaw, type PropType } from 'vue';
import { useProvidedPluginHost } from './PluginHost.ts';
import { wrapReactEmbedComponent, wrapReactComponent } from './bridge.ts';

export type { PierSessionPickerClient, PierSessionEmbedClient };
export type PierSessionPickerProps = ReactPierSessionPickerProps;
export type PierSessionEmbedProps = Omit<ReactPierSessionEmbedProps, 'renderers'>;

const PickerView = wrapReactComponent(ReactPierSessionPicker);
const EmbedView = wrapReactEmbedComponent(ReactPierSessionEmbed);

export const PierSessionPicker = defineComponent({
  name: 'PierSessionPicker',
  props: {
    client: Object as PropType<PierSessionPickerProps['client']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierSessionPickerProps['fetch']>,
    selectedSessionId: String,
    connectCommand: String,
    emptyHint: String,
    allowRemoveOfflineDevice: { type: Boolean, default: true },
    live: { type: Boolean, default: true },
    theme: String as PropType<PierTheme>,
    className: String,
  },
  emits: {
    select: (_session: Session) => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    // Stable identities for the lifetime of the wrapper: Veaury forwards these
    // into React, and a fresh closure per Vue render would churn React props.
    const handleSelect = (session: Session) => emit('select', session);
    const handleError = (error: Error) => emit('error', error);
    return () =>
      h(PickerView, {
        client: props.client ? toRaw(props.client) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        selectedSessionId: props.selectedSessionId,
        connectCommand: props.connectCommand,
        emptyHint: props.emptyHint,
        allowRemoveOfflineDevice: props.allowRemoveOfflineDevice,
        live: props.live,
        theme: props.theme,
        className: props.className,
        onSelect: handleSelect,
        onError: handleError,
      } satisfies PierSessionPickerProps);
  },
});

export const PierSessionEmbed = defineComponent({
  name: 'PierSessionEmbed',
  props: {
    client: Object as PropType<PierSessionEmbedProps['client']>,
    host: Object as PropType<PierSessionEmbedProps['host']>,
    mentionRanks: Object as PropType<PierSessionEmbedProps['mentionRanks']>,
    eventStream: Object as PropType<PierSessionEmbedProps['eventStream']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierSessionEmbedProps['fetch']>,
    sessionId: { type: String, required: true },
    mode: {
      type: String as PropType<PierSessionEmbedProps['mode']>,
      default: 'auto',
    },
    recentTurns: { type: Number, default: 10 },
    htmlRuntimeAssets: String,
    showHeader: { type: Boolean, default: true },
    enableMentions: { type: Boolean, default: false },
    enableImages: { type: Boolean, default: false },
    enableReplyControls: { type: Boolean, default: false },
    enableDeliveryControls: { type: Boolean, default: false },
    enableQuestions: { type: Boolean, default: false },
    locale: {
      type: String as PropType<PierLocale>,
      default: 'zh',
    },
    theme: String as PropType<PierTheme>,
    /** Optional async callback returning a refreshed token when HTTP 401/403 occurs. */
    onTokenExpired: Function as PropType<PierSessionEmbedProps['onTokenExpired']>,
    /** Invoked when the user clicks an inline or trailing @session mention chip. */
    onPreviewSession: Function as PropType<PierSessionEmbedProps['onPreviewSession']>,
    onOpenMention: Function as PropType<PierSessionEmbedProps['onOpenMention']>,
    /** Invoked when the user clicks a `file://` inline artifact chip. */
    onOpenFile: [Function, Array] as PropType<PierSessionEmbedProps['onOpenFile']>,
    /** Host override for the read-only Switch channel (Fork) action. */
    onForkSession: Function as PropType<PierSessionEmbedProps['onForkSession']>,
    /** Host override for the read-only Switch Runtime action. */
    onSwitchRuntime: Function as PropType<PierSessionEmbedProps['onSwitchRuntime']>,
    /** Fired when built-in recovery navigates the embed to another session. */
    onSessionChange: Function as PropType<PierSessionEmbedProps['onSessionChange']>,
    /** Fired whenever the loaded detail changes (including null on reset). */
    onDetailChange: Function as PropType<PierSessionEmbedProps['onDetailChange']>,
    className: String,
  },
  emits: {
    sent: (_receipt: Receipt) => true,
    error: (_error: Error) => true,
    tokenExpired: () => true,
    detailChange: (_detail: Detail | null) => true,
    'open-file': (_ref: FileLinkRef) => true,
  },
  setup(props, { emit }) {
    const providedHost = useProvidedPluginHost();
    const instance = getCurrentInstance();
    const hasOpenFileEventListener = () => {
      const vnodeProps = instance?.vnode.props;
      return Boolean(
        vnodeProps?.onOpenFile ||
        vnodeProps?.['onOpen-file'] ||
        vnodeProps?.onOpenFileOnce ||
        vnodeProps?.['onOpen-fileOnce'],
      );
    };
    const dispatchOpenFile = (ref: FileLinkRef) => {
      const hasListener = hasOpenFileEventListener();
      if (hasListener) emit('open-file', ref);
      const rawKebabProp = instance?.vnode.props?.['on-open-file'];
      if (typeof rawKebabProp === 'function') {
        (rawKebabProp as (file: FileLinkRef) => void)(ref);
      } else if (!hasListener && typeof props.onOpenFile === 'function') {
        props.onOpenFile(ref);
      }
    };
    // Created once: keep a referentially stable callback for the Veaury/React
    // bridge so unrelated parent re-renders do not rebuild these props.
    const handleSent = (receipt: Receipt) => emit('sent', receipt);
    const handleError = (error: Error) => emit('error', error);
    const handleTokenExpired = () => {
      if (typeof props.onTokenExpired === 'function') return props.onTokenExpired();
      emit('tokenExpired');
      return undefined;
    };
    // Stable for the wrapper lifetime; the React side reads the latest host
    // callback through a ref, so detail notifications never trigger a refetch.
    // Prefer the explicit `onDetailChange` prop (the `:on-detail-change` binding
    // is normalized as a plain prop and is NOT reached by `emit` lookup), and
    // only fall back to the `detailChange` event for `@detail-change` listeners.
    // The branch is exclusive so the two binding styles never fire twice.
    const handleDetailChange = (detail: Detail | null) => {
      if (typeof props.onDetailChange === 'function') return props.onDetailChange(detail);
      emit('detailChange', detail);
      return undefined;
    };

    return () => {
      const hasOpenFile = Boolean(
        props.onOpenFile ||
        hasOpenFileEventListener() ||
        typeof instance?.vnode.props?.['on-open-file'] === 'function',
      );
      return h(EmbedView, {
        client: props.client ? toRaw(props.client) : undefined,
        host: props.host ? toRaw(props.host) : providedHost?.value,
        mentionRanks: props.mentionRanks ? toRaw(props.mentionRanks) : undefined,
        eventStream: props.eventStream ? toRaw(props.eventStream) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        sessionId: props.sessionId,
        mode: props.mode,
        recentTurns: props.recentTurns,
        htmlRuntimeAssets: props.htmlRuntimeAssets,
        showHeader: props.showHeader,
        enableMentions: props.enableMentions,
        enableImages: props.enableImages,
        enableReplyControls: props.enableReplyControls,
        enableDeliveryControls: props.enableDeliveryControls,
        enableQuestions: props.enableQuestions,
        locale: props.locale,
        theme: props.theme,
        className: props.className,
        onSent: handleSent,
        onPreviewSession: props.onPreviewSession,
        onOpenMention: props.onOpenMention,
        onOpenFile: hasOpenFile ? dispatchOpenFile : undefined,
        onError: handleError,
        onForkSession: props.onForkSession,
        onSwitchRuntime: props.onSwitchRuntime,
        onSessionChange: props.onSessionChange,
        onDetailChange: handleDetailChange,
        onTokenExpired: handleTokenExpired,
      } satisfies PierSessionEmbedProps);
    };
  },
});
