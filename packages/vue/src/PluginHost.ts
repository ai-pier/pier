import {
  computed,
  defineComponent,
  h,
  inject,
  onMounted,
  provide,
  shallowRef,
  toRaw,
  triggerRef,
  watch,
  type ComputedRef,
  type InjectionKey,
  type PropType,
  type ShallowRef,
} from 'vue';
import { createPierWebPluginHost, type PierWebPluginRuntime } from '@ai-pier/sdk';
import {
  PierPluginSlot as ReactSlot,
  PierPluginSidePaneTab as ReactTab,
  PierPluginWorkspaceView as ReactWorkspaceView,
  PierToolsMenu as ReactMenu,
  type PierPluginHostProps as ReactHostProps,
  type PierPluginSlotProps,
  type PierToolsMenuProps,
} from '@ai-pier/react';
import { wrapReactComponent } from './bridge.ts';

export type { PierPluginSlotProps, PierToolsMenuProps };
export type PierPluginHostProps = Omit<ReactHostProps, 'children'>;
const key: InjectionKey<ComputedRef<PierWebPluginRuntime>> = Symbol('PierPluginHost');
type PluginTheme = PierPluginHostProps['theme'];
const themeKey: InjectionKey<ComputedRef<PluginTheme>> = Symbol('PierPluginTheme');
const themeProp = String as PropType<PluginTheme>;

export function useProvidedPluginTheme() {
  return inject(themeKey, undefined);
}

const hostProp = Object as PropType<PierWebPluginRuntime>;
const idsProp = Array as PropType<readonly string[]>;

export const PierPluginHost = defineComponent({
  name: 'PierPluginHost',
  props: {
    host: hostProp,
    theme: themeProp,
    dataPierTheme: themeProp,
    client: Object as PropType<PierPluginHostProps['client']>,
    eventStream: Object as PropType<PierPluginHostProps['eventStream']>,
    baseUrl: String,
    allowPlugins: idsProp,
    denyPlugins: idsProp,
    builtinPlugins: Array as PropType<PierPluginHostProps['builtinPlugins']>,
    actions: Object as PropType<PierPluginHostProps['actions']>,
  },
  setup(props, { slots }) {
    provide(
      themeKey,
      computed(() => props.theme ?? props.dataPierTheme),
    );
    const filters = computed(() => JSON.stringify([props.allowPlugins, props.denyPlugins]));
    const binding = computed(() => {
      if (props.host) return { host: toRaw(props.host), owned: false };
      if (!props.client) throw new Error('PierPluginHost requires client or host');
      const [allowPlugins, denyPlugins] = JSON.parse(filters.value) as (string[] | null)[];
      const host = createPierWebPluginHost(toRaw(props.client), {
        autoStart: false,
        baseUrl: props.baseUrl,
        eventStream: toRaw(props.eventStream),
        allowPlugins: allowPlugins ?? undefined,
        denyPlugins: denyPlugins ?? undefined,
        builtinPlugins: props.builtinPlugins,
      });
      return { host, owned: true };
    });
    provide(
      key,
      computed(() => binding.value.host),
    );
    onMounted(() => {
      watch(
        binding,
        ({ host, owned }, _, cleanup) => {
          if (!owned) return;
          host.setActions(props.actions ?? {});
          void host.start();
          cleanup(host.dispose);
        },
        { immediate: true },
      );
      watch(
        () => props.actions,
        (actions) => {
          if (binding.value.owned) binding.value.host.setActions(actions ?? {});
        },
      );
    });
    return () => slots.default?.();
  },
});

export function useProvidedPluginHost() {
  return inject(key, undefined);
}

export function usePierPluginHost(): ShallowRef<PierWebPluginRuntime> {
  const host = useProvidedPluginHost();
  if (!host) throw new Error('Missing PierPluginHost');
  const result = shallowRef(host.value);
  watch(
    host,
    (next, _, cleanup) => {
      result.value = next;
      cleanup(next.subscribe(() => triggerRef(result)));
    },
    { immediate: true },
  );
  return result;
}

const SlotView = wrapReactComponent<PierPluginSlotProps>(ReactSlot);
export const PierPluginSlot = defineComponent({
  name: 'PierPluginSlot',
  props: {
    host: hostProp,
    name: { type: String as PropType<PierPluginSlotProps['name']>, required: true },
    pluginId: String,
    theme: themeProp,
    context: Object as PropType<PierPluginSlotProps['context']>,
  },
  setup(props) {
    const host = useProvidedPluginHost();
    const theme = useProvidedPluginTheme();
    return () =>
      h(SlotView, {
        ...props,
        theme: props.theme ?? theme?.value,
        host: toRaw(props.host) ?? host?.value,
      } satisfies PierPluginSlotProps);
  },
});

export const paneContextProps = {
  host: hostProp,
  sessionId: String,
  session: Object as PropType<PierToolsMenuProps['session']>,
  cwd: String,
  deviceId: String,
  activeTabId: String,
  openTabIds: idsProp,
  locale: String as PropType<PierToolsMenuProps['locale']>,
  theme: themeProp,
};

const ToolsView = wrapReactComponent(ReactMenu);
export const PierToolsMenu = defineComponent({
  name: 'PierToolsMenu',
  props: {
    ...paneContextProps,
    onOpenTab: Function as PropType<PierToolsMenuProps['onOpenTab']>,
    onToggleTab: Function as PropType<PierToolsMenuProps['onToggleTab']>,
    showHeaderActions: Boolean,
    presentation: String as PropType<PierToolsMenuProps['presentation']>,
  },
  setup(props) {
    const host = useProvidedPluginHost();
    const theme = useProvidedPluginTheme();
    return () =>
      h(ToolsView, {
        ...props,
        theme: props.theme ?? theme?.value,
        host: toRaw(props.host) ?? host?.value,
      } satisfies PierToolsMenuProps);
  },
});

type TabProps = Parameters<typeof ReactTab>[0];
const TabView = wrapReactComponent(ReactTab);
export const PierPluginSidePaneTab = defineComponent({
  name: 'PierPluginSidePaneTab',
  props: {
    host: hostProp,
    entry: { type: Object as PropType<TabProps['entry']>, required: true },
    context: { type: Object as PropType<TabProps['context']>, required: true },
  },
  setup(props) {
    const host = useProvidedPluginHost();
    return () =>
      h(TabView, {
        host: toRaw(props.host) ?? host?.value,
        entry: toRaw(props.entry),
        context: props.context,
      } satisfies TabProps);
  },
});

type WorkspaceProps = Parameters<typeof ReactWorkspaceView>[0];
const WorkspaceView = wrapReactComponent(ReactWorkspaceView);
export const PierPluginWorkspaceView = defineComponent({
  name: 'PierPluginWorkspaceView',
  props: {
    entry: { type: Object as PropType<WorkspaceProps['entry']>, required: true },
    context: { type: Object as PropType<WorkspaceProps['context']>, required: true },
  },
  setup(props) {
    return () =>
      h(WorkspaceView, {
        entry: toRaw(props.entry),
        context: props.context,
      } satisfies WorkspaceProps);
  },
});
