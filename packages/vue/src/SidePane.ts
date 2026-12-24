import {
  computed,
  defineComponent,
  h,
  toRaw,
  type PropType,
  type SlotsType,
  type VNodeChild,
} from 'vue';
import {
  PierArtifactPreview as ReactPierArtifactPreview,
  PierSidePane as ReactPierSidePane,
  type ArtifactViewMode,
  type FileLinkRef,
  type PierArtifactLoader,
  type PierArtifactPreviewProps as ReactPierArtifactPreviewProps,
  type PierSidePaneAction,
  type PierSidePaneProps as ReactPierSidePaneProps,
  type PierSidePaneTabIcon,
  type PierSidePaneTabItem as ReactPierSidePaneTabItem,
} from '@ai-pier/react';
import { paneContextProps, useProvidedPluginHost, useProvidedPluginTheme } from './PluginHost.ts';
import { slotNode, wrapReactComponent } from './bridge.ts';

export type { ArtifactViewMode, PierArtifactLoader, PierSidePaneAction, PierSidePaneTabIcon };
export type PierArtifactPreviewProps = ReactPierArtifactPreviewProps;

export interface PierSidePaneTabItem {
  id: string;
  title: string;
  subtitle?: string;
  subtitleMono?: boolean;
  icon?: PierSidePaneTabIcon;
  closable?: boolean;
  keepMounted?: boolean;
  actionButtons?: readonly PierSidePaneAction[];
  /** Optional per-tab Vue render function, or render all tab bodies through the `#tab` slot. */
  render?: (context: { isActive: boolean }) => VNodeChild;
}

export type PierSidePaneProps = Omit<
  ReactPierSidePaneProps,
  'tabs' | 'headerExtras' | 'drawerLauncher' | 'onFocusCapture' | 'onPointerDownCapture'
> & {
  tabs?: readonly PierSidePaneTabItem[];
};

export type PierSidePaneSlots = {
  tab?: (context: { tab: PierSidePaneTabItem; isActive: boolean }) => VNodeChild;
  actions?: (context: { tab: PierSidePaneTabItem }) => VNodeChild;
  headerExtras?: () => VNodeChild;
  drawerLauncher?: () => VNodeChild;
};

const SidePaneView = wrapReactComponent(ReactPierSidePane);
const ArtifactPreviewView = wrapReactComponent(ReactPierArtifactPreview);

export const PierSidePane = defineComponent({
  name: 'PierSidePane',
  props: {
    ...paneContextProps,
    open: { type: Boolean, default: undefined },
    tabs: Array as PropType<readonly PierSidePaneTabItem[]>,
    pluginTabs: Array as PropType<PierSidePaneProps['pluginTabs']>,
    onSelectTab: Function as PropType<PierSidePaneProps['onSelectTab']>,
    onCloseTab: Function as PropType<PierSidePaneProps['onCloseTab']>,
    onClose: Function as PropType<PierSidePaneProps['onClose']>,
    onDrawerOpenChange: Function as PropType<PierSidePaneProps['onDrawerOpenChange']>,
    maximized: { type: Boolean, default: undefined },
    onMaximizedChange: Function as PropType<PierSidePaneProps['onMaximizedChange']>,
    storageKey: {
      type: [String, Boolean] as PropType<string | false | undefined>,
      default: undefined,
    },
    defaultWidth: Number,
    minWidth: Number,
    minMainWidth: Number,
    dockBreakpoint: Number,
    ariaLabel: String,
    className: String,
  },
  slots: Object as SlotsType<PierSidePaneSlots>,
  setup(props, { slots }) {
    const host = useProvidedPluginHost();
    const theme = useProvidedPluginTheme();
    const reactTabs = computed<ReactPierSidePaneTabItem[] | undefined>(() =>
      props.tabs?.map((tab) => {
        const rawTab = toRaw(tab);
        return {
          id: rawTab.id,
          title: rawTab.title,
          subtitle: rawTab.subtitle,
          subtitleMono: rawTab.subtitleMono,
          icon: rawTab.icon,
          closable: rawTab.closable,
          keepMounted: rawTab.keepMounted,
          actionButtons: rawTab.actionButtons,
          actions: slots.actions ? slotNode(() => slots.actions!({ tab: rawTab })) : undefined,
          content: ({ isActive }) => {
            if (rawTab.render) return slotNode(() => rawTab.render!({ isActive }));
            if (slots.tab) return slotNode(() => slots.tab!({ tab: rawTab, isActive }));
            return null;
          },
        };
      }),
    );

    return () =>
      h(SidePaneView, {
        host: toRaw(props.host) ?? host?.value,
        session: props.session,
        sessionId: props.sessionId,
        cwd: props.cwd,
        deviceId: props.deviceId,
        pluginTabs: toRaw(props.pluginTabs),
        openTabIds: props.openTabIds,
        open: props.open,
        tabs: reactTabs.value,
        activeTabId: props.activeTabId,
        onSelectTab: props.onSelectTab,
        onCloseTab: props.onCloseTab,
        onClose: props.onClose,
        locale: props.locale,
        theme: props.theme ?? theme?.value,
        maximized: props.maximized,
        onMaximizedChange: props.onMaximizedChange,
        storageKey: (props.storageKey as unknown) === true ? undefined : props.storageKey,
        defaultWidth: props.defaultWidth,
        minWidth: props.minWidth,
        minMainWidth: props.minMainWidth,
        dockBreakpoint: props.dockBreakpoint,
        ariaLabel: props.ariaLabel,
        className: props.className,
        headerExtras: slots.headerExtras ? slotNode(() => slots.headerExtras!()) : undefined,
        drawerLauncher: slots.drawerLauncher ? slotNode(() => slots.drawerLauncher!()) : undefined,
        onDrawerOpenChange: props.onDrawerOpenChange,
      } satisfies ReactPierSidePaneProps);
  },
});

export const PierArtifactPreview = defineComponent({
  name: 'PierArtifactPreview',
  props: {
    client: { type: Object as PropType<PierArtifactLoader>, required: true },
    sessionId: { type: String, required: true },
    path: { type: String, required: true },
    name: String,
    startLine: Number,
    endLine: Number,
    locale: String as PropType<PierArtifactPreviewProps['locale']>,
    theme: String as PropType<PierArtifactPreviewProps['theme']>,
    refreshKey: Number,
    viewMode: String as PropType<ArtifactViewMode>,
    onViewModeChange: Function as PropType<PierArtifactPreviewProps['onViewModeChange']>,
    onArtifactLoaded: Function as PropType<PierArtifactPreviewProps['onArtifactLoaded']>,
    showToolbar: { type: Boolean, default: true },
    htmlSandboxUrl: String,
    onOpenFile: Function as PropType<(ref: FileLinkRef) => void>,
    onNavigatePath: Function as PropType<PierArtifactPreviewProps['onNavigatePath']>,
    knownRoots: Array as PropType<PierArtifactPreviewProps['knownRoots']>,
    className: String,
  },
  setup(props) {
    return () =>
      h(ArtifactPreviewView, {
        client: toRaw(props.client),
        sessionId: props.sessionId,
        path: props.path,
        name: props.name,
        startLine: props.startLine,
        endLine: props.endLine,
        locale: props.locale,
        theme: props.theme,
        refreshKey: props.refreshKey,
        viewMode: props.viewMode,
        onViewModeChange: props.onViewModeChange,
        onArtifactLoaded: props.onArtifactLoaded,
        showToolbar: props.showToolbar,
        htmlSandboxUrl: props.htmlSandboxUrl,
        onOpenFile: props.onOpenFile,
        onNavigatePath: props.onNavigatePath,
        knownRoots: props.knownRoots,
        className: props.className,
      } satisfies ReactPierArtifactPreviewProps);
  },
});
