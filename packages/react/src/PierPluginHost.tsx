import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  createPierWebPluginHost,
  type PierWebPluginClient,
  type PierWebPluginHostOptions,
  type PierWebPluginRuntime,
  type RegisteredWebSlot,
  type RegisteredWorkspaceView,
} from '@ai-pier/sdk';
import type {
  PierWebSlot,
  PierWebSlotContexts,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import { BubbleTransformer } from './flow/bubble-context.ts';

type PluginTheme = 'light' | 'dark';

export type PierPluginHostProps = Omit<PierWebPluginHostOptions, 'autoStart'> & {
  host?: PierWebPluginRuntime;
  client?: PierWebPluginClient;
  theme?: PluginTheme;
  'data-pier-theme'?: PluginTheme;
  children?: ReactNode;
};

const Context = createContext<PierWebPluginRuntime | undefined>(undefined);
const ThemeContext = createContext<PluginTheme | undefined>(undefined);

export function usePluginTheme(theme?: PluginTheme) {
  const inherited = useContext(ThemeContext);
  return theme ?? inherited;
}

const empty = () => undefined;
const idle = () => empty;

function usePluginRuntimeSnapshot(override?: PierWebPluginRuntime) {
  const provided = useContext(Context);
  const host = override ?? provided;
  const getSnapshot = host?.getSnapshot ?? empty;
  const snapshot = useSyncExternalStore(host?.subscribe ?? idle, getSnapshot, getSnapshot);
  return { host, version: snapshot?.version };
}

export function usePluginRuntime(override?: PierWebPluginRuntime) {
  return usePluginRuntimeSnapshot(override).host;
}

export function usePierPluginHost(optional: true): PierWebPluginRuntime | undefined;
export function usePierPluginHost(): PierWebPluginRuntime;
export function usePierPluginHost(optional = false) {
  const host = usePluginRuntime();
  if (!optional && !host) throw new Error('Missing PierPluginHost');
  return host;
}

export function PierPluginHost({
  host: external,
  client,
  baseUrl,
  allowPlugins,
  denyPlugins,
  eventStream,
  builtinPlugins,
  initialView,
  actions,
  theme,
  'data-pier-theme': dataTheme,
  children,
}: PierPluginHostProps) {
  const host = useMemo(() => {
    if (external) return external;
    if (!client) throw new Error('PierPluginHost requires client or host');
    return createPierWebPluginHost(client, {
      autoStart: false,
      actions,
      baseUrl,
      allowPlugins,
      denyPlugins,
      eventStream,
      builtinPlugins,
      initialView,
    });
  }, [
    external,
    client,
    baseUrl,
    JSON.stringify(allowPlugins),
    JSON.stringify(denyPlugins),
    eventStream,
    builtinPlugins,
  ]);
  useLayoutEffect(() => {
    if (!external) host.setActions(actions ?? {});
  }, [host, external, actions]);
  useEffect(() => {
    if (external) return;
    void host.start();
    return host.dispose;
  }, [host, external]);
  const snapshot = useSyncExternalStore(host.subscribe, host.getSnapshot, host.getSnapshot);
  const transform = useMemo(() => host.transform.bind(host), [host, snapshot.version]);
  return (
    <Context.Provider value={host}>
      <ThemeContext.Provider value={theme ?? dataTheme}>
        <BubbleTransformer.Provider value={transform}>{children}</BubbleTransformer.Provider>
      </ThemeContext.Provider>
    </Context.Provider>
  );
}

type Handle<C> = void | (() => void) | { update?(next: C): void; dispose?(): void };

export function usePluginMount<C>(
  mount: (node: HTMLElement, context: C) => Handle<C>,
  context: C,
  version?: number,
) {
  const ref = useRef<HTMLDivElement>(null);
  const handle = useRef<Handle<C>>(undefined);
  useLayoutEffect(() => {
    handle.current = mount(ref.current!, context);
    return () => {
      const current = handle.current;
      handle.current = undefined;
      if (typeof current === 'function') current();
      else current?.dispose?.();
    };
  }, [mount]);
  useLayoutEffect(() => {
    const current = handle.current;
    if (typeof current !== 'function') current?.update?.(context);
  }, [context, version]);
  return ref;
}

function SlotMount({
  slot,
  context,
  theme,
  version,
}: {
  slot: RegisteredWebSlot;
  context: unknown;
  theme?: PluginTheme;
  version?: number;
}) {
  const ref = usePluginMount(slot.mount, context, version);
  return (
    <div
      ref={ref}
      style={{ display: 'contents' }}
      data-pier-theme={theme}
      data-pier-ui={theme && slot.name === 'session.header.actions' ? '' : undefined}
      data-plugin={slot.id}
      data-pier-slot={slot.name}
    />
  );
}

export type PierPluginSlotProps<K extends PierWebSlot = PierWebSlot> = {
  host?: PierWebPluginRuntime;
  name: K;
  theme?: PluginTheme;
  pluginId?: string;
  context?: K extends 'new-session.fields' | 'home.context-pills'
    ? Omit<PierWebSlotContexts[K], 'setPluginData'> & {
        setPluginData(id: string, value: unknown): void;
      }
    : PierWebSlotContexts[K];
};

export function PierPluginSlot<K extends PierWebSlot>({
  host: override,
  name,
  theme,
  pluginId,
  context,
}: PierPluginSlotProps<K>) {
  const { host, version } = usePluginRuntimeSnapshot(override);
  const slotTheme = usePluginTheme(theme);
  return (
    host?.slots
      .filter((slot) => slot.name === name && (pluginId === undefined || slot.id === pluginId))
      .map((slot) => (
        <SlotMount
          key={slot.id}
          slot={slot}
          theme={slotTheme}
          version={version}
          context={
            context && 'setPluginData' in context && typeof context.setPluginData === 'function'
              ? {
                  ...context,
                  setPluginData: (value: unknown) => context.setPluginData(slot.id, value),
                }
              : (context ?? {})
          }
        />
      )) ?? null
  );
}

export function PierPluginWorkspaceView({
  entry,
  context,
}: {
  entry: RegisteredWorkspaceView;
  context: PierWorkspaceViewContext;
}) {
  const ref = usePluginMount(entry.view.mount, context);
  return (
    <div
      ref={ref}
      className="pier-plugin-workspace-view"
      data-plugin={entry.pluginId}
      data-workspace-view={entry.view.id}
    />
  );
}
