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
import type { Receipt, Session } from '@ai-pier/core';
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
        onSelect: (session: Session) => emit('select', session),
        onError: (error: Error) => emit('error', error),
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
    className: String,
  },
  emits: {
    sent: (_receipt: Receipt) => true,
    error: (_error: Error) => true,
    tokenExpired: () => true,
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
        onSent: (receipt: Receipt) => emit('sent', receipt),
        onPreviewSession: props.onPreviewSession,
        onOpenMention: props.onOpenMention,
        onOpenFile: hasOpenFile ? dispatchOpenFile : undefined,
        onError: (error: Error) => emit('error', error),
        onForkSession: props.onForkSession,
        onSwitchRuntime: props.onSwitchRuntime,
        onSessionChange: props.onSessionChange,
        onTokenExpired: props.onTokenExpired
          ? () => props.onTokenExpired?.()
          : () => {
              emit('tokenExpired');
            },
      } satisfies PierSessionEmbedProps);
    };
  },
});
