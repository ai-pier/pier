import { useQueryClient, QueryObserver, type QueryClient } from '@tanstack/react-query';
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { PierClient } from '@ai-pier/sdk';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWebMount,
  PierWebSlot,
  PierWebSlotContexts,
  PierSidePaneCleanup,
  PierSidePaneClient,
  PierSidePaneContext,
  PierSidePaneTabRegistration,
  PierSidePaneVisibilityContext,
  PierWorkspaceViewCleanup,
  PierWorkspaceViewContext,
  PierWorkspaceViewRegistration,
  BubblePresentation,
  MentionRank,
  SidebarSessionMenuItem,
} from '@ai-pier/core/plugin';
import { BubbleTransformer } from '@ai-pier/react';

type Callback<K extends keyof PierWebPluginHost> = Parameters<PierWebPluginHost[K]>[0];
type Actions = Pick<
  PierWebPluginHost,
  'selectSession' | 'openNewSession' | 'refreshCatalog' | 'openSidePaneTab' | 'openWorkspaceView'
>;
type Slot = { id: string; name: PierWebSlot; mount: PierWebMount<never> };
export interface RegisteredSidePaneTab {
  key: string;
  pluginId: string;
  tab: PierSidePaneTabRegistration;
  sequence: number;
}
export interface RegisteredWorkspaceView {
  key: string;
  pluginId: string;
  view: PierWorkspaceViewRegistration;
  sequence: number;
}
function report(id: string) {
  console.error('Pier web plugin failed', id);
}
function safely<T>(id: string, fn: () => T) {
  try {
    return fn();
  } catch {
    report(id);
  }
}
function runtime(initialApi?: PierClient) {
  let version = 0;
  let sidePaneSequence = 0;
  let workspaceViewSequence = 0;
  const views = new Set<() => void>();
  const listeners = new Set<() => void>();
  const slots = new Set<Slot>();
  const sidePaneTabs = new Set<RegisteredSidePaneTab>();
  const workspaceViews = new Set<RegisteredWorkspaceView>();
  const transformers = new Set<Callback<'registerBubbleTransformer'>>();
  const rankers = new Set<Callback<'registerMentionRanker'>>();
  const partitioners = new Set<Callback<'registerSidebarPartitioner'>>();
  const sessionMenuProviders = new Set<Callback<'registerSidebarSessionMenuProvider'>>();
  let state: PierWebState = { sessions: [], devices: [], runtimes: [] };
  let actions: Actions;
  let sidePaneClient: PierSidePaneClient = initialApi
    ? {
        request: initialApi.requestJson.bind(initialApi),
        readArtifact: initialApi.readArtifact.bind(initialApi),
      }
    : {
        request: () => Promise.reject(new Error('Workspace API unavailable')),
      };
  function invalidate() {
    version++;
    views.forEach((fn) => fn());
  }
  function start(api: PierClient, cache: QueryClient) {
    sidePaneClient = {
      request: api.requestJson.bind(api),
      readArtifact: api.readArtifact.bind(api),
    };
    const controller = new AbortController();
    const { signal } = controller;
    const stops = new Set<() => void>();
    async function discover() {
      const plugins = await api.plugins({ signal });
      if (signal.aborted || !plugins.some((p) => p.web)) return;
      for (const { id, web } of plugins) {
        if (!web || signal.aborted) continue;
        const cleanup = new Set<() => void>();
        const stop = () => {
          cleanup.forEach((fn) => safely(id, fn));
          cleanup.clear();
          stops.delete(stop);
          invalidate();
        };
        stops.add(stop);
        function add<T>(set: Set<T>, fn: T) {
          if (signal.aborted) throw new Error('Workspace closed');
          set.add(fn);
          const remove = () => {
            set.delete(fn);
            cleanup.delete(remove);
            invalidate();
          };
          cleanup.add(remove);
          invalidate();
          return remove;
        }
        try {
          const { cssUrl, entryUrl } = web;
          if (cssUrl) {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = cssUrl;
            link.onerror = () => report(id);
            document.head.append(link);
            cleanup.add(() => link.remove());
          }
          const module = await import(/* @vite-ignore */ entryUrl);
          if (signal.aborted) return;
          const host: PierWebPluginHost = {
            request: api.requestJson.bind(api),
            getState: () => state,
            subscribe(fn) {
              const cb = () => safely(id, fn);
              listeners.add(cb);
              const off = () => {
                listeners.delete(cb);
                cleanup.delete(off);
              };
              cleanup.add(off);
              return off;
            },
            selectSession: (id) => actions.selectSession(id),
            openNewSession: (opts) => actions.openNewSession(opts),
            refreshCatalog: () => actions.refreshCatalog(),
            invalidate,
            registerSlot(name, mount) {
              if ([...slots].some((s) => s.id === id && s.name === name))
                throw new Error('Duplicate plugin slot');
              return add(slots, { id, name, mount: mount as PierWebMount<never> });
            },
            registerSidePaneTab(tab) {
              const tabId = tab?.id?.trim();
              if (!tabId) throw new Error('Side pane tab id is required');
              const key = `${id}:${tabId}`;
              if ([...sidePaneTabs].some((entry) => entry.key === key)) {
                throw new Error('Duplicate plugin side pane tab');
              }
              return add(sidePaneTabs, {
                key,
                pluginId: id,
                tab: { ...tab, id: tabId },
                sequence: ++sidePaneSequence,
              });
            },
            openSidePaneTab(tabId) {
              const direct = [...sidePaneTabs].find(
                (entry) => entry.key === tabId || (entry.pluginId === id && entry.tab.id === tabId),
              );
              actions.openSidePaneTab(direct?.key ?? `${id}:${tabId}`);
            },
            registerWorkspaceView(view) {
              const viewId = view?.id?.trim();
              if (!viewId) throw new Error('Workspace view id is required');
              const key = `${id}:${viewId}`;
              if ([...workspaceViews].some((entry) => entry.key === key)) {
                throw new Error('Duplicate plugin workspace view');
              }
              return add(workspaceViews, {
                key,
                pluginId: id,
                view: { ...view, id: viewId },
                sequence: ++workspaceViewSequence,
              });
            },
            openWorkspaceView(viewId) {
              const direct = [...workspaceViews].find(
                (entry) =>
                  entry.key === viewId || (entry.pluginId === id && entry.view.id === viewId),
              );
              actions.openWorkspaceView(direct?.key ?? viewId);
            },
            registerBubbleTransformer: (fn) =>
              add(transformers, (text) => safely(id, () => fn(text)) ?? { text }),
            registerSidebarPartitioner: (fn) =>
              add(
                partitioners,
                (sessions, context) =>
                  safely(id, () => fn(sessions, context)) ?? { hiddenSessionIds: [] },
              ),
            registerSidebarSessionMenuProvider: (fn) =>
              add(
                sessionMenuProviders,
                (session, context) => safely(id, () => fn(session, context)) ?? [],
              ),
            registerMentionRanker: (fn) =>
              add(rankers, (opts) => safely(id, () => fn(opts)) ?? new Map()),
          };
          const dispose = await module.register(host);
          if (typeof dispose === 'function') {
            if (signal.aborted) dispose();
            else cleanup.add(dispose);
          }
        } catch {
          stop();
          if (!signal.aborted) report(id);
        }
      }
      if (signal.aborted) return;
      function observe<T>(
        key: string[],
        load: (signal: AbortSignal) => Promise<T>,
        adapt: (data: T) => Partial<PierWebState>,
      ) {
        const observer = new QueryObserver(cache, {
          queryKey: key,
          queryFn: ({ signal }) => load(signal),
          retry: false,
        });
        function publish() {
          const result = observer.getCurrentResult();
          if (result.isError) report(key[0]);
          if (!result.data) return;
          state = { ...state, ...adapt(result.data) };
          listeners.forEach((fn) => fn());
        }
        stops.add(observer.subscribe(publish));
        publish();
      }
      observe(
        ['devices'],
        (signal) => api.devices({ signal }),
        (data) => ({ devices: data.devices }),
      );
      observe(
        ['runtimes', ''],
        (signal) => api.runtimes({ signal }),
        (runtimes) => ({ runtimes }),
      );
    }
    void discover().catch(() => {
      if (!signal.aborted) report('discovery');
    });
    return () => {
      controller.abort();
      stops.forEach((stop) => stop());
    };
  }
  return {
    start,
    slots,
    sidePaneTabs,
    workspaceViews,
    getSidePaneClient: () => sidePaneClient,
    listWorkspaceViews(): RegisteredWorkspaceView[] {
      return [...workspaceViews].sort(
        (a, b) => (a.view.order ?? 100) - (b.view.order ?? 100) || a.sequence - b.sequence,
      );
    },
    getWorkspaceView(key: string): RegisteredWorkspaceView | undefined {
      return [...workspaceViews].find((entry) => entry.key === key || entry.view.id === key);
    },
    visibleSidePaneTabs(ctx: PierSidePaneVisibilityContext): RegisteredSidePaneTab[] {
      return [...sidePaneTabs]
        .filter((entry) => {
          if (!entry.tab.isVisible) return true;
          return safely(entry.pluginId, () => entry.tab.isVisible!(ctx)) === true;
        })
        .sort((a, b) => (a.tab.order ?? 100) - (b.tab.order ?? 100) || a.sequence - b.sequence);
    },
    getSidePaneTab(key: string): RegisteredSidePaneTab | undefined {
      return [...sidePaneTabs].find((entry) => entry.key === key || entry.tab.id === key);
    },
    subscribe: (fn: () => void) => {
      views.add(fn);
      return () => {
        views.delete(fn);
      };
    },
    snapshot: () => version,
    update(
      next: Pick<PierWebState, 'sessions' | 'selectedSessionId' | 'catalogRevision' | 'dismissals'>,
      commands: Actions,
    ) {
      actions = commands;
      if (
        next.sessions === state.sessions &&
        next.selectedSessionId === state.selectedSessionId &&
        next.catalogRevision === state.catalogRevision &&
        next.dismissals === state.dismissals
      )
        return;
      state = { ...state, ...next };
      listeners.forEach((fn) => fn());
    },
    transform(raw: string): BubblePresentation {
      let text = raw;
      const pills: NonNullable<BubblePresentation['pills']> = [];
      for (const fn of transformers) {
        const result = fn(text);
        text = result.text;
        if (result.pills) pills.push(...result.pills);
      }
      return { text, pills };
    },
    ranks(context: Parameters<Callback<'registerMentionRanker'>>[0]) {
      const ranks = new Map<string, MentionRank>();
      for (const fn of rankers)
        for (const [id, item] of fn(context))
          ranks.set(id, { ...item, score: item.score + (ranks.get(id)?.score ?? 0) });
      return ranks;
    },
    partition(sessions: PierWebState['sessions'], context?: { hasActiveFilter: boolean }) {
      const hidden = new Set<string>(),
        attention = new Set<string>(),
        labels = new Map<string, string>();
      let groups = false;
      let suppressStandalone = false;
      for (const fn of partitioners) {
        const result = fn(sessions, context);
        for (const id of result.hiddenSessionIds) hidden.add(id);
        for (const id of result.attentionSessionIds ?? []) attention.add(id);
        for (const [id, label] of result.searchLabels ?? []) labels.set(id, label);
        groups ||= !!result.hasGroups;
        suppressStandalone ||= !!result.suppressStandalone;
      }
      return {
        hidden,
        attention,
        labels,
        groups: groups || !!hidden.size,
        suppressStandalone,
      };
    },
    sessionMenuItems(
      session: PierWebState['sessions'][number],
      context: { isEn: boolean },
    ): SidebarSessionMenuItem[] {
      const items: SidebarSessionMenuItem[] = [];
      for (const fn of sessionMenuProviders) {
        const contributed = fn(session, context);
        if (contributed?.length) items.push(...contributed);
      }
      return items;
    },
  };
}
const Context = createContext(runtime());
export function PluginProvider({
  api,
  state,
  actions,
  children,
}: {
  api?: PierClient;
  state: Pick<PierWebState, 'sessions' | 'selectedSessionId' | 'catalogRevision' | 'dismissals'>;
  actions: Actions;
  children: React.ReactNode;
}) {
  const cache = useQueryClient();
  const host = useMemo(() => runtime(api), [api]);
  useLayoutEffect(() => host.update(state, actions));
  useEffect(() => api && host.start(api, cache), [api, host, cache]);
  const version = useSyncExternalStore(host.subscribe, host.snapshot);
  const transform = useMemo(() => host.transform.bind(host), [version, host]);
  return createElement(
    Context.Provider,
    { value: host },
    createElement(BubbleTransformer.Provider, { value: transform }, children),
  );
}
export function usePlugins() {
  const host = useContext(Context);
  const version = useSyncExternalStore(host.subscribe, host.snapshot);
  return useMemo(() => ({ ...host, version }), [host, version]);
}
function Mount({ slot, context }: { slot: Slot; context: unknown }) {
  const node = useRef<HTMLDivElement>(null);
  const handle = useRef<ReturnType<Slot['mount']>>(undefined);
  useLayoutEffect(() => {
    handle.current = safely(slot.id, () => slot.mount(node.current!, context as never));
    return () => {
      safely(slot.id, () => handle.current?.dispose?.());
      handle.current = undefined;
    };
  }, [slot]);
  useLayoutEffect(() => {
    safely(slot.id, () => handle.current?.update?.(context as never));
  });
  return createElement('div', {
    ref: node,
    style: { display: 'contents' },
    'data-plugin': slot.id,
  });
}
export function PluginSidePaneTabMount({
  entry,
  context,
}: {
  entry: RegisteredSidePaneTab;
  context: PierSidePaneContext;
}) {
  const node = useRef<HTMLDivElement>(null);
  const handle = useRef<PierSidePaneCleanup>(undefined);
  useLayoutEffect(() => {
    if (!node.current) return;
    handle.current = safely(entry.pluginId, () => entry.tab.mount(node.current!, context));
    return () => {
      const current = handle.current;
      handle.current = undefined;
      if (typeof current === 'function') {
        safely(entry.pluginId, current);
      } else if (current && typeof current === 'object') {
        safely(entry.pluginId, () => current.dispose?.());
      }
    };
  }, [entry]);
  useLayoutEffect(() => {
    const current = handle.current;
    if (current && typeof current === 'object') {
      safely(entry.pluginId, () => current.update?.(context));
    }
  });
  return createElement('div', {
    ref: node,
    className: 'pier-plugin-sidepane-host',
    'data-plugin': entry.pluginId,
    'data-sidepane-tab': entry.tab.id,
  });
}
export function PluginWorkspaceViewMount({
  entry,
  context,
}: {
  entry: RegisteredWorkspaceView;
  context: PierWorkspaceViewContext;
}) {
  const node = useRef<HTMLDivElement>(null);
  const handle = useRef<PierWorkspaceViewCleanup>(undefined);
  useLayoutEffect(() => {
    if (!node.current) return;
    handle.current = safely(entry.pluginId, () => entry.view.mount(node.current!, context));
    return () => {
      const current = handle.current;
      handle.current = undefined;
      if (typeof current === 'function') {
        safely(entry.pluginId, current);
      } else if (current && typeof current === 'object') {
        safely(entry.pluginId, () => current.dispose?.());
      }
    };
  }, [entry]);
  useLayoutEffect(() => {
    const current = handle.current;
    if (current && typeof current === 'object') {
      safely(entry.pluginId, () => current.update?.(context));
    }
  });
  return createElement('div', {
    ref: node,
    className: 'pier-plugin-workspace-view',
    'data-plugin': entry.pluginId,
    'data-workspace-view': entry.view.id,
  });
}
export function PluginSlot<K extends PierWebSlot>({
  name,
  context,
}: {
  name: K;
  context: K extends 'new-session.fields'
    ? Omit<PierWebSlotContexts['new-session.fields'], 'setPluginData'> & {
        setPluginData(id: string, value: unknown): void;
      }
    : PierWebSlotContexts[K];
}) {
  const { slots } = usePlugins();
  return [...slots]
    .filter((slot) => slot.name === name)
    .map((slot) =>
      createElement(Mount, {
        slot,
        key: slot.id,
        context:
          'setPluginData' in context
            ? {
                ...context,
                setPluginData: (value: unknown) => context.setPluginData(slot.id, value),
              }
            : context,
      }),
    );
}
