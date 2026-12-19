import {
  PierAttentionList as ReactPierAttentionList,
  PierDevicesPanel as ReactPierDevicesPanel,
  PierDirectoryPicker as ReactPierDirectoryPicker,
  PierForkDialog as ReactPierForkDialog,
  PierNewSessionDialog as ReactPierNewSessionDialog,
  PierQuestionCard as ReactPierQuestionCard,
  PierShareDialog as ReactPierShareDialog,
  type PierAttentionListClient,
  type PierAttentionListProps,
  type PierDevicesPanelClient,
  type PierDevicesPanelProps,
  type PierDirectoryPickerProps,
  type PierForkDialogClient,
  type PierForkDialogProps,
  type PierForkMode,
  type PierLocale,
  type PierNewSessionDialogClient,
  type PierNewSessionDialogProps,
  type PierQuestionCardClient,
  type PierQuestionCardProps,
  type PierRecentDirectory,
  type PierShareDialogClient,
  type PierShareDialogProps,
  type PierShareTab,
  type PierTheme,
} from '@ai-pier/react';
import type {
  AttentionItem,
  DevicePairCodeResult,
  IssuedSessionGrant,
  PendingQuestion,
  QuestionResponse,
  Receipt,
  SessionShare,
  SessionVisibility,
} from '@ai-pier/core';
import { defineComponent, getCurrentInstance, h, toRaw, type PropType } from 'vue';
import { wrapReactComponent } from './bridge.ts';

type DeviceSelection = Parameters<NonNullable<PierDevicesPanelProps['onSelectDevice']>>[0];

export type {
  PierAttentionListClient,
  PierAttentionListProps,
  PierDevicesPanelClient,
  PierDevicesPanelProps,
  PierDirectoryPickerProps,
  PierForkDialogClient,
  PierForkDialogProps,
  PierForkMode,
  PierLocale,
  PierNewSessionDialogClient,
  PierNewSessionDialogProps,
  PierQuestionCardClient,
  PierQuestionCardProps,
  PierRecentDirectory,
  PierShareDialogClient,
  PierShareDialogProps,
  PierShareTab,
  PierTheme,
};

const AttentionListView = wrapReactComponent(ReactPierAttentionList);
const DevicesPanelView = wrapReactComponent(ReactPierDevicesPanel);
const DirectoryPickerView = wrapReactComponent(ReactPierDirectoryPicker);
const NewSessionDialogView = wrapReactComponent(ReactPierNewSessionDialog);
const ShareDialogView = wrapReactComponent(ReactPierShareDialog);
const ForkDialogView = wrapReactComponent(ReactPierForkDialog);
const QuestionCardView = wrapReactComponent(ReactPierQuestionCard);

export const PierAttentionList = defineComponent({
  name: 'PierAttentionList',
  props: {
    client: Object as PropType<PierAttentionListProps['client']>,
    eventStream: Object as PropType<PierAttentionListProps['eventStream']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierAttentionListProps['fetch']>,
    theme: String as PropType<PierTheme>,
    sessionIds: Array as PropType<PierAttentionListProps['sessionIds']>,
    items: Array as PropType<PierAttentionListProps['items']>,
    selectedId: String,
    live: { type: Boolean, default: true },
    showHeader: { type: Boolean, default: true },
    showRestoreDismissed: { type: Boolean, default: true },
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
  },
  emits: {
    selectSession: (_sessionId: string, _item: AttentionItem) => true,
    action: (_item: AttentionItem) => true,
    dismiss: (_item: AttentionItem) => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    const instance = getCurrentInstance();
    // Stable forwarding identities for the Veaury/React bridge.
    const handleSelectSession = (sessionId: string, item: AttentionItem) =>
      emit('selectSession', sessionId, item);
    const handleAction = (item: AttentionItem) => emit('action', item);
    const handleDismiss = (item: AttentionItem) => emit('dismiss', item);
    const handleError = (error: Error) => emit('error', error);
    return () => {
      const hasAction = Boolean(instance?.vnode.props?.onAction);
      return h(AttentionListView, {
        client: props.client ? toRaw(props.client) : undefined,
        eventStream: props.eventStream ? toRaw(props.eventStream) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        theme: props.theme,
        sessionIds: props.sessionIds,
        items: props.items,
        selectedId: props.selectedId,
        live: props.live,
        showHeader: props.showHeader,
        showRestoreDismissed: props.showRestoreDismissed,
        locale: props.locale,
        className: props.className,
        onSelectSession: handleSelectSession,
        ...(hasAction && { onAction: handleAction }),
        onDismiss: handleDismiss,
        onError: handleError,
      } satisfies PierAttentionListProps);
    };
  },
});

export const PierDevicesPanel = defineComponent({
  name: 'PierDevicesPanel',
  props: {
    client: Object as PropType<PierDevicesPanelProps['client']>,
    eventStream: Object as PropType<PierDevicesPanelProps['eventStream']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierDevicesPanelProps['fetch']>,
    theme: String as PropType<PierTheme>,
    defaultOrigin: String,
    allowPairCode: { type: Boolean, default: true },
    allowRevoke: { type: Boolean, default: true },
    allowRename: { type: Boolean, default: true },
    live: { type: Boolean, default: true },
    showHeader: { type: Boolean, default: true },
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
  },
  emits: {
    pairCodeCreated: (_result: DevicePairCodeResult) => true,
    revoked: (_deviceId: string) => true,
    selectDevice: (_device: DeviceSelection) => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    const handlePairCodeCreated = (result: DevicePairCodeResult) => emit('pairCodeCreated', result);
    const handleRevoked = (deviceId: string) => emit('revoked', deviceId);
    const handleSelectDevice = (device: DeviceSelection) => emit('selectDevice', device);
    const handleError = (error: Error) => emit('error', error);
    return () =>
      h(DevicesPanelView, {
        client: props.client ? toRaw(props.client) : undefined,
        eventStream: props.eventStream ? toRaw(props.eventStream) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        theme: props.theme,
        defaultOrigin: props.defaultOrigin,
        allowPairCode: props.allowPairCode,
        allowRevoke: props.allowRevoke,
        allowRename: props.allowRename,
        live: props.live,
        showHeader: props.showHeader,
        locale: props.locale,
        className: props.className,
        onPairCodeCreated: handlePairCodeCreated,
        onRevoked: handleRevoked,
        onSelectDevice: handleSelectDevice,
        onError: handleError,
      } satisfies PierDevicesPanelProps);
  },
});

export const PierDirectoryPicker = defineComponent({
  name: 'PierDirectoryPicker',
  props: {
    client: {
      type: Object as PropType<PierDirectoryPickerProps['client']>,
      required: true,
    },
    value: { type: String, required: true },
    recent: Array as PropType<PierDirectoryPickerProps['recent']>,
    isRemote: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    ariaLabel: String,
    placeholder: String,
    className: String,
  },
  emits: {
    'update:value': (_nextPath: string) => true,
    change: (_nextPath: string) => true,
  },
  setup(props, { emit }) {
    const handleChange = (nextPath: string) => {
      emit('update:value', nextPath);
      emit('change', nextPath);
    };
    return () =>
      h(DirectoryPickerView, {
        client: toRaw(props.client),
        value: props.value,
        recent: props.recent,
        isRemote: props.isRemote,
        disabled: props.disabled,
        locale: props.locale,
        ariaLabel: props.ariaLabel,
        placeholder: props.placeholder,
        className: props.className,
        onChange: handleChange,
      } satisfies PierDirectoryPickerProps);
  },
});

export const PierNewSessionDialog = defineComponent({
  name: 'PierNewSessionDialog',
  props: {
    client: Object as PropType<PierNewSessionDialogProps['client']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierNewSessionDialogProps['fetch']>,
    theme: String as PropType<PierTheme>,
    open: { type: Boolean, default: true },
    inline: { type: Boolean, default: false },
    initialDeviceId: String,
    initialAgent: String as PropType<PierNewSessionDialogProps['initialAgent']>,
    initialCwd: String,
    initialText: String,
    preferredPermissionMode: String,
    sourceSettings: Object as PropType<PierNewSessionDialogProps['sourceSettings']>,
    sourceAgent: String as PropType<PierNewSessionDialogProps['sourceAgent']>,
    sourceDeviceId: String,
    sessions: Array as PropType<PierNewSessionDialogProps['sessions']>,
    pluginData: Object as PropType<PierNewSessionDialogProps['pluginData']>,
    maxPermissionMode: String,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
  },
  emits: {
    created: (_receipt: Receipt) => true,
    close: () => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    const instance = getCurrentInstance();
    const handleCreated = (receipt: Receipt) => emit('created', receipt);
    const handleClose = () => emit('close');
    const handleError = (error: Error) => emit('error', error);
    return () => {
      const hasClose = !props.inline || Boolean(instance?.vnode.props?.onClose);
      return h(NewSessionDialogView, {
        client: props.client ? toRaw(props.client) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        theme: props.theme,
        open: props.open,
        inline: props.inline,
        initialDeviceId: props.initialDeviceId,
        initialAgent: props.initialAgent,
        initialCwd: props.initialCwd,
        initialText: props.initialText,
        preferredPermissionMode: props.preferredPermissionMode,
        sourceSettings: props.sourceSettings,
        sourceAgent: props.sourceAgent,
        sourceDeviceId: props.sourceDeviceId,
        sessions: props.sessions,
        pluginData: props.pluginData,
        maxPermissionMode: props.maxPermissionMode,
        locale: props.locale,
        className: props.className,
        onCreated: handleCreated,
        ...(hasClose && { onClose: handleClose }),
        onError: handleError,
      } satisfies PierNewSessionDialogProps);
    };
  },
});

export const PierShareDialog = defineComponent({
  name: 'PierShareDialog',
  props: {
    client: Object as PropType<PierShareDialogProps['client']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierShareDialogProps['fetch']>,
    theme: String as PropType<PierTheme>,
    sessionId: { type: String, required: true },
    sessionTitle: String,
    open: { type: Boolean, default: true },
    inline: { type: Boolean, default: false },
    defaultTab: { type: String as PropType<PierShareTab>, default: 'shares' },
    shareOrigin: String,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
  },
  emits: {
    shareCreated: (_share: SessionShare) => true,
    shareRevoked: (_shareId: string) => true,
    grantIssued: (_grant: IssuedSessionGrant) => true,
    grantRevoked: (_grantId: string) => true,
    close: () => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    const instance = getCurrentInstance();
    const handleShareCreated = (share: SessionShare) => emit('shareCreated', share);
    const handleShareRevoked = (shareId: string) => emit('shareRevoked', shareId);
    const handleGrantIssued = (grant: IssuedSessionGrant) => emit('grantIssued', grant);
    const handleGrantRevoked = (grantId: string) => emit('grantRevoked', grantId);
    const handleClose = () => emit('close');
    const handleError = (error: Error) => emit('error', error);
    return () => {
      const hasClose = !props.inline || Boolean(instance?.vnode.props?.onClose);
      return h(ShareDialogView, {
        client: props.client ? toRaw(props.client) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        theme: props.theme,
        sessionId: props.sessionId,
        sessionTitle: props.sessionTitle,
        open: props.open,
        inline: props.inline,
        defaultTab: props.defaultTab,
        shareOrigin: props.shareOrigin,
        locale: props.locale,
        className: props.className,
        onShareCreated: handleShareCreated,
        onShareRevoked: handleShareRevoked,
        onGrantIssued: handleGrantIssued,
        onGrantRevoked: handleGrantRevoked,
        ...(hasClose && { onClose: handleClose }),
        onError: handleError,
      } satisfies PierShareDialogProps);
    };
  },
});

export const PierForkDialog = defineComponent({
  name: 'PierForkDialog',
  props: {
    client: Object as PropType<PierForkDialogProps['client']>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<PierForkDialogProps['fetch']>,
    theme: String as PropType<PierTheme>,
    sessionId: { type: String, required: true },
    detail: Object as PropType<PierForkDialogProps['detail']>,
    open: { type: Boolean, default: true },
    inline: { type: Boolean, default: false },
    initialProviderId: String,
    initialModel: String,
    initialPermissionMode: String,
    initialText: String,
    defaultForkMode: { type: String as PropType<PierForkMode>, default: 'normal' },
    allowReadOnlyFork: { type: Boolean, default: true },
    readOnlyOnly: { type: Boolean, default: false },
    visibility: String as PropType<SessionVisibility>,
    ephemeral: { type: Boolean, default: undefined },
    delegatedOwnerId: String,
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    className: String,
  },
  emits: {
    forked: (_receipt: Receipt) => true,
    close: () => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    const instance = getCurrentInstance();
    const handleForked = (receipt: Receipt) => emit('forked', receipt);
    const handleClose = () => emit('close');
    const handleError = (error: Error) => emit('error', error);
    return () => {
      const hasClose = !props.inline || Boolean(instance?.vnode.props?.onClose);
      return h(ForkDialogView, {
        client: props.client ? toRaw(props.client) : undefined,
        hubOrigin: props.hubOrigin,
        token: props.token,
        fetch: props.fetch,
        theme: props.theme,
        sessionId: props.sessionId,
        detail: props.detail,
        open: props.open,
        inline: props.inline,
        initialProviderId: props.initialProviderId,
        initialModel: props.initialModel,
        initialPermissionMode: props.initialPermissionMode,
        initialText: props.initialText,
        defaultForkMode: props.defaultForkMode,
        allowReadOnlyFork: props.allowReadOnlyFork,
        readOnlyOnly: props.readOnlyOnly,
        visibility: props.visibility,
        ephemeral: props.ephemeral,
        delegatedOwnerId: props.delegatedOwnerId,
        locale: props.locale,
        className: props.className,
        onForked: handleForked,
        ...(hasClose && { onClose: handleClose }),
        onError: handleError,
      } satisfies PierForkDialogProps);
    };
  },
});

export const PierQuestionCard = defineComponent({
  name: 'PierQuestionCard',
  props: {
    request: Object as PropType<PierQuestionCardProps['request']>,
    requests: Array as PropType<PierQuestionCardProps['requests']>,
    sessionId: String,
    client: Object as PropType<PierQuestionCardProps['client']>,
    onSubmit: Function as PropType<PierQuestionCardProps['onSubmit']>,
    disabled: { type: Boolean, default: false },
    collapsible: { type: Boolean, default: true },
    defaultExpanded: { type: Boolean, default: true },
    locale: { type: String as PropType<PierLocale>, default: 'zh' },
    embedded: { type: Boolean, default: false },
    className: String,
  },
  emits: {
    answered: (_response: QuestionResponse, _request: PendingQuestion) => true,
    localSkip: (_request: PendingQuestion) => true,
    error: (_error: Error) => true,
  },
  setup(props, { emit }) {
    const handleAnswered = (response: QuestionResponse, request: PendingQuestion) =>
      emit('answered', response, request);
    const handleLocalSkip = (request: PendingQuestion) => emit('localSkip', request);
    const handleError = (error: Error) => emit('error', error);
    return () =>
      h(QuestionCardView, {
        request: props.request ? toRaw(props.request) : undefined,
        requests: props.requests ? toRaw(props.requests) : undefined,
        sessionId: props.sessionId,
        client: props.client ? toRaw(props.client) : undefined,
        onSubmit: props.onSubmit,
        disabled: props.disabled,
        collapsible: props.collapsible,
        defaultExpanded: props.defaultExpanded,
        locale: props.locale,
        embedded: props.embedded,
        className: props.className,
        onAnswered: handleAnswered,
        onLocalSkip: handleLocalSkip,
        onError: handleError,
      } satisfies PierQuestionCardProps);
  },
});
