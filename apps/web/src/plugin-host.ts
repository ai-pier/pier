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
  PierComposerContextPayload,
  PierRegisteredCommand,
  PierWebCommand,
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
import { appendComposerDraft } from './composer-draft.ts';

export interface BuiltinWebPlugin {
  id: string;
  register(host: PierWebPluginHost): (() => void) | void;
}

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
function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
}
function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
  const parts = shortcut
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return false;
  let needMod = false;
  let needCtrl = false;
  let needMeta = false;
  let needAlt = false;
  let needShift = false;
  let keyToken = '';
  for (const raw of parts) {
    const lower = raw.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl') needMod = true;
    else if (lower === 'ctrl' || lower === 'control') needCtrl = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') needMeta = true;
    else if (lower === 'alt' || lower === 'option') needAlt = true;
    else if (lower === 'shift') needShift = true;
    else keyToken = lower;
  }
  if (!keyToken) return false;
  const isMac = isMacPlatform();
  const expectMeta = needMeta || (needMod && isMac);
  const expectCtrl = needCtrl || (needMod && !isMac);
  if (
    event.metaKey !== expectMeta ||
    event.ctrlKey !== expectCtrl ||
    event.altKey !== needAlt ||
    event.shiftKey !== needShift
  ) {
    return false;
  }
  const eventKey = event.key.toLowerCase();
  if (eventKey === keyToken) return true;
  if (keyToken.length === 1 && event.code.toLowerCase() === `key${keyToken}`) return true;
  return false;
}
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
function runtime(initialApi?: PierClient) {
  let version = 0;
  let sidePaneRegistrationVersion = 0;
  let sidePaneSequence = 0;
  let workspaceViewSequence = 0;
  const views = new Set<() => void>();
  const listeners = new Set<() => void>();
  const slots = new Set<Slot>();
  const sidePaneTabs = new Set<RegisteredSidePaneTab>();
  const workspaceViews = new Set<RegisteredWorkspaceView>();
  const commands = new Set<PierRegisteredCommand>();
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
  function registerCommandEntry(
    pluginId: string,
    command: PierWebCommand,
    cleanup?: Set<() => void>,
  ): () => void {
    const commandId = command?.id?.trim();
    const title = command?.title?.trim();
    if (!commandId || !title || typeof command.run !== 'function') {
      throw new Error('Command requires id, title, and run()');
    }
    const key = `${pluginId}:${commandId}`;
    if ([...commands].some((entry) => entry.key === key)) {
      throw new Error('Duplicate plugin command');
    }
    const registered: PierRegisteredCommand = {
      ...command,
      id: commandId,
      title,
      key,
      pluginId,
      ...(command.when && { when: () => safely(pluginId, command.when!) === true }),
      run: () => {
        try {
          const result = command.run();
          if (result && typeof (result as Promise<void>).catch === 'function') {
            return (result as Promise<void>).catch(() => {
              report(pluginId);
            });
          }
          return result;
        } catch {
          report(pluginId);
        }
      },
    };
    commands.add(registered);
    const remove = () => {
      commands.delete(registered);
      cleanup?.delete(remove);
      invalidate();
    };
    cleanup?.add(remove);
    invalidate();
    return remove;
  }
  function getRegisteredCommands(options?: {
    includeUnavailable?: boolean;
  }): readonly PierRegisteredCommand[] {
    const all = [...commands];
    if (options?.includeUnavailable) return all;
    return all.filter((cmd) => !cmd.when || cmd.when());
  }
  function appendComposerContext(
    payload: PierComposerContextPayload,
    fallbackSessionId?: string,
  ): Promise<void> {
    const targetSessionId =
      payload?.sessionId?.trim() ||
      fallbackSessionId?.trim() ||
      state.selectedSessionId?.trim() ||
      '';
    return appendComposerDraft(targetSessionId, payload);
  }
  function start(
    api: PierClient,
    cache: QueryClient,
    builtinPlugins?: readonly BuiltinWebPlugin[],
  ) {
    sidePaneClient = {
      request: api.requestJson.bind(api),
      readArtifact: api.readArtifact.bind(api),
    };
    const controller = new AbortController();
    const { signal } = controller;
    const stops = new Set<() => void>();

    function createPluginContext(id: string) {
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
        selectSession: (sid) => actions.selectSession(sid),
        openNewSession: (opts) => actions.openNewSession(opts),
        refreshCatalog: () => actions.refreshCatalog(),
        invalidate,
        invalidateSidePaneTabs: invalidate,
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
          if (signal.aborted) throw new Error('Workspace closed');
          const entry: RegisteredSidePaneTab = {
            key,
            pluginId: id,
            tab: { ...tab, id: tabId },
            sequence: ++sidePaneSequence,
          };
          sidePaneTabs.add(entry);
          sidePaneRegistrationVersion++;
          const remove = () => {
            if (!sidePaneTabs.delete(entry)) return;
            sidePaneRegistrationVersion++;
            cleanup.delete(remove);
            invalidate();
          };
          cleanup.add(remove);
          invalidate();
          return remove;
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
            (entry) => entry.key === viewId || (entry.pluginId === id && entry.view.id === viewId),
          );
          actions.openWorkspaceView(direct?.key ?? viewId);
        },
        appendComposerContext: (payload) => appendComposerContext(payload),
        registerCommand(command) {
          if (signal.aborted) throw new Error('Workspace closed');
          return registerCommandEntry(id, command, cleanup);
        },
        getRegisteredCommands,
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
      return { host, cleanup, stop };
    }

    if (builtinPlugins?.length) {
      for (const plugin of builtinPlugins) {
        if (signal.aborted) break;
        const { host, cleanup, stop } = createPluginContext(plugin.id);
        try {
          const dispose = plugin.register(host);
          if (typeof dispose === 'function') cleanup.add(dispose);
        } catch {
          stop();
          report(plugin.id);
        }
      }
    }

    async function discover() {
      const plugins = await api.plugins({ signal });
      if (signal.aborted || (!plugins.some((p) => p.web) && !builtinPlugins?.length)) return;
      for (const { id, web } of plugins) {
        if (!web || signal.aborted) continue;
        const { host, cleanup, stop } = createPluginContext(id);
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
    api: initialApi,
    start,
    slots,
    hasSlot(name: PierWebSlot, pluginId: string) {
      return [...slots].some((slot) => slot.name === name && slot.id === pluginId);
    },
    sidePaneTabs,
    workspaceViews,
    commands,
    getSidePaneClient: () => sidePaneClient,
    appendComposerContext,
    registerPluginCommand: (pluginId: string, command: PierWebCommand) =>
      registerCommandEntry(pluginId, command),
    getRegisteredCommands,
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
    getSidePaneRegistrationVersion: () => sidePaneRegistrationVersion,
    invalidateSidePaneTabs: invalidate,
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
  builtinPlugins,
  state,
  actions,
  children,
}: {
  api?: PierClient;
  builtinPlugins?: readonly BuiltinWebPlugin[];
  state: Pick<PierWebState, 'sessions' | 'selectedSessionId' | 'catalogRevision' | 'dismissals'>;
  actions: Actions;
  children: React.ReactNode;
}) {
  const cache = useQueryClient();
  const host = useMemo(() => runtime(api), [api]);
  useLayoutEffect(() => host.update(state, actions));
  useEffect(
    () => api && host.start(api, cache, builtinPlugins),
    [api, host, cache, builtinPlugins],
  );
  const version = useSyncExternalStore(host.subscribe, host.snapshot);
  const transform = useMemo(() => host.transform.bind(host), [version, host]);
  const hasShortcutCommands = useMemo(
    () => [...host.commands].some((cmd) => Boolean(cmd.shortcut?.trim())),
    [version, host],
  );
  useEffect(() => {
    if (!hasShortcutCommands) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const editable = isEditableTarget(event.target);
      for (const cmd of host.getRegisteredCommands()) {
        if (!cmd.shortcut?.trim()) continue;
        if (editable && !event.altKey && !event.ctrlKey && !event.metaKey) continue;
        if (matchesShortcut(event, cmd.shortcut)) {
          event.preventDefault();
          void cmd.run();
          return;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasShortcutCommands, host]);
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
export function useVisibleSidePaneTabs(
  ctx: PierSidePaneVisibilityContext,
): RegisteredSidePaneTab[] {
  const host = useContext(Context);
  const version = useSyncExternalStore(host.subscribe, host.snapshot);
  const registrationVersion = host.getSidePaneRegistrationVersion();
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  useEffect(() => {
    const cleanups: Array<() => void> = [];
    const currentCtx = ctxRef.current;
    for (const entry of host.sidePaneTabs) {
      const watch = entry.tab.watchVisibility;
      if (!watch) continue;
      const dispose = safely(entry.pluginId, () => watch(currentCtx, host.invalidateSidePaneTabs));
      if (typeof dispose === 'function') {
        cleanups.push(() => safely(entry.pluginId, dispose));
      }
    }
    return () => {
      for (const dispose of cleanups) dispose();
    };
  }, [host, registrationVersion, ctx.sessionId, ctx.deviceId, ctx.cwd]);

  return useMemo(
    () => host.visibleSidePaneTabs(ctx),
    [host, version, ctx.sessionId, ctx.deviceId, ctx.cwd, ctx.locale, ctx.theme],
  );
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
  context: Omit<PierSidePaneContext, 'registerCommand'>;
}) {
  const plugins = usePlugins();
  const node = useRef<HTMLDivElement>(null);
  const handle = useRef<PierSidePaneCleanup>(undefined);
  const commandDisposers = useRef<Set<() => void>>(new Set());
  const registerCommand = useMemo(
    () => (command: PierWebCommand) => {
      const dispose = plugins.registerPluginCommand(entry.pluginId, command);
      const wrapped = () => {
        commandDisposers.current.delete(wrapped);
        dispose();
      };
      commandDisposers.current.add(wrapped);
      return wrapped;
    },
    [plugins, entry.pluginId],
  );
  const fullContext: PierSidePaneContext = {
    ...context,
    registerCommand,
  };
  useLayoutEffect(() => {
    if (!node.current) return;
    handle.current = safely(entry.pluginId, () => entry.tab.mount(node.current!, fullContext));
    return () => {
      const current = handle.current;
      handle.current = undefined;
      if (typeof current === 'function') {
        safely(entry.pluginId, current);
      } else if (current && typeof current === 'object') {
        safely(entry.pluginId, () => current.dispose?.());
      }
      for (const dispose of [...commandDisposers.current]) {
        safely(entry.pluginId, dispose);
      }
      commandDisposers.current.clear();
    };
  }, [entry]);
  useLayoutEffect(() => {
    const current = handle.current;
    if (current && typeof current === 'object') {
      safely(entry.pluginId, () => current.update?.(fullContext));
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
  pluginId,
}: {
  name: K;
  pluginId?: string;
  context: K extends 'new-session.fields' | 'home.context-pills'
    ? Omit<PierWebSlotContexts[K], 'setPluginData'> & {
        setPluginData(id: string, value: unknown): void;
      }
    : PierWebSlotContexts[K];
}) {
  const { slots } = usePlugins();
  return [...slots]
    .filter((slot) => slot.name === name && (pluginId === undefined || slot.id === pluginId))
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
