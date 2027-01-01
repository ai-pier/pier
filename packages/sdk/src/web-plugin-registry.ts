import type { PierEvent, Session } from '@ai-pier/core';
import type {
  HostSessionMountHandle,
  HostSessionMountOptions,
  MessageActionContext,
  MessageActionItem,
  MessageActionProvider,
  PierCoordinatorAssistRequest,
  PierCoordinatorCandidateFilter,
  PierCoordinatorResolver,
  PierQuickConfigSectionContext,
  PierQuickConfigSectionRegistration,
  PierRegisteredCommand,
  PierSidePaneTabRegistration,
  PierSidePaneVisibilityContext,
  PierWebCommand,
  PierWebMount,
  PierWebPluginHost,
  PierWebSlot,
  PierWebState,
  PierWorkspaceViewRegistration,
  SessionGroupMemberBadge,
  SessionGroupMemberBadgeContext,
  SessionGroupMemberBadgeProvider,
  SessionGroupQuickAddContext,
  SessionGroupQuickAddOption,
  SessionGroupQuickAddProvider,
} from '@ai-pier/core/plugin';
import { createPluginScope, type PluginScope } from './web-plugin-scope.ts';
import { createWebPluginEventHub } from './web-plugin-events.ts';
import {
  createPluginViewVisibilityTracker,
  createScopedHostSessionMount,
} from './web-plugin-visibility.ts';
import {
  collectCoordinatorCandidates,
  collectMessageActions,
  collectSessionMenuItems,
  mergeMentionRanks,
  mergeSidebarPartitions,
  transformBubblePresentation,
} from './web-plugin-registry-helpers.ts';

type HostMethodKey = {
  [K in keyof PierWebPluginHost]-?: NonNullable<PierWebPluginHost[K]> extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof PierWebPluginHost];

type Callback<K extends HostMethodKey> = Parameters<NonNullable<PierWebPluginHost[K]>>[0];
export interface RegisteredWebSlot {
  id: string;
  name: PierWebSlot;
  mount: PierWebMount<unknown>;
}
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
export interface RegisteredQuickConfigSection {
  key: string;
  pluginId: string;
  section: PierQuickConfigSectionRegistration;
  sequence: number;
}
export interface PierWebPluginFailure {
  pluginId: string;
  phase: string;
}

type Bridge = Pick<
  PierWebPluginHost,
  | 'request'
  | 'getState'
  | 'selectSession'
  | 'previewSession'
  | 'openNewSession'
  | 'refreshCatalog'
  | 'appendComposerContext'
  | 'openSidePaneTab'
  | 'openWorkspaceView'
  | 'openPlugins'
  | 'openView'
  | 'openPluginSettings'
  | 'invalidate'
> &
  Required<Pick<PierWebPluginHost, 'configureWithCoordinator'>> & {
    canPreviewSession?: () => boolean;
    canMountHostSession?: () => boolean;
    mountHostSession?: (
      options: HostSessionMountOptions,
      context?: { pluginId: string },
    ) => HostSessionMountHandle;
    initialActiveView?: string;
  };

export function createPluginRegistry(
  bridge: Bridge,
  report: (pluginId: string, phase: string) => void,
  removeTab: (key: string) => void,
) {
  const { invalidate } = bridge;
  const scopes = new Map<string, PluginScope>();
  const listeners = new Set<() => void>();
  const watchers = new Set<{
    watch(entry: RegisteredSidePaneTab): void;
    unwatch(entry: RegisteredSidePaneTab): void;
  }>();
  const slots = new Set<RegisteredWebSlot>();
  const sidePaneTabs = new Set<RegisteredSidePaneTab>();
  const workspaceViews = new Set<RegisteredWorkspaceView>();
  const quickConfigSections = new Set<RegisteredQuickConfigSection>();
  const commands = new Set<PierRegisteredCommand>();
  const transformers = new Set<Callback<'registerBubbleTransformer'>>();
  const rankers = new Set<Callback<'registerMentionRanker'>>();
  const partitioners = new Set<Callback<'registerSidebarPartitioner'>>();
  const sessionMenuProviders = new Set<Callback<'registerSidebarSessionMenuProvider'>>();
  const messageActionProviders = new Set<MessageActionProvider>();
  const sessionGroupBadgeProviders = new Set<SessionGroupMemberBadgeProvider>();
  const sessionGroupQuickAddProviders = new Set<SessionGroupQuickAddProvider>();
  const coordinatorResolvers = new Set<PierCoordinatorResolver>();
  const coordinatorCandidateFilters = new Set<PierCoordinatorCandidateFilter>();
  const eventHub = createWebPluginEventHub();
  const visibility = createPluginViewVisibilityTracker(
    (viewKey) =>
      [...workspaceViews].find((entry) => entry.key === viewKey || entry.view.id === viewKey)
        ?.pluginId,
    bridge.initialActiveView,
  );
  let sequence = 0;

  const transform = (raw: string) => transformBubblePresentation(transformers, raw);

  function registerPluginCommand(pluginId: string, command: PierWebCommand) {
    const scope = scopes.get(pluginId);
    if (!scope) throw new Error('Plugin scope closed');
    scope.assertActive();
    const id = command?.id?.trim();
    const title = command?.title?.trim();
    if (!id || !title || typeof command.run !== 'function') {
      throw new Error('Command requires id, title, and run()');
    }
    const key = `${pluginId}:${id}`;
    if ([...commands].some((entry) => entry.key === key))
      throw new Error('Duplicate plugin command');
    const registered: PierRegisteredCommand = {
      ...command,
      id,
      title,
      pluginId,
      key,
      ...(command.when && { when: () => scope.guard('when', command.when!) === true }),
      run: () =>
        scope.guard('command', () =>
          Promise.resolve(command.run()).catch(() => scope.fail('command')),
        ),
    };
    commands.add(registered);
    const off = scope.own(() => {
      commands.delete(registered);
      invalidate();
    });
    invalidate();
    return off;
  }

  function getRegisteredCommands(options?: { includeUnavailable?: boolean }) {
    return [...commands].filter(
      (command) =>
        (options?.includeUnavailable || !command.when || command.when()) && commands.has(command),
    );
  }

  function watchVisibility(ctx: PierSidePaneVisibilityContext) {
    const disposers = new Map<RegisteredSidePaneTab, () => void>();
    const watch = (entry: RegisteredSidePaneTab) => {
      const dispose = entry.tab.watchVisibility?.(ctx, invalidate);
      if (dispose) disposers.set(entry, dispose);
    };
    const unwatch = (entry: RegisteredSidePaneTab) => {
      disposers.get(entry)?.();
      disposers.delete(entry);
    };
    const watcher = { watch, unwatch };
    watchers.add(watcher);
    sidePaneTabs.forEach(watch);
    return () => {
      watchers.delete(watcher);
      disposers.forEach((dispose) => dispose());
      disposers.clear();
    };
  }

  function create(id: string) {
    if (scopes.has(id)) throw new Error('Duplicate web plugin');
    const scope = createPluginScope((phase) => report(id, phase));
    scopes.set(id, scope);
    scope.own(() => {
      scopes.delete(id);
      visibility.clearPlugin(id);
    });
    function add<T>(set: Set<T>, item: T, onRemove?: () => void) {
      scope.assertActive();
      set.add(item);
      const off = scope.own(() => {
        set.delete(item);
        onRemove?.();
        invalidate();
      });
      invalidate();
      return off;
    }

    const host: PierWebPluginHost = {
      get viewVisible() {
        return visibility.isPluginVisible(id);
      },
      onViewVisibilityChange(listener) {
        scope.assertActive();
        const off = visibility.subscribe(id, (visible) => {
          scope.guard('onViewVisibilityChange', () => listener(visible));
        });
        return scope.own(off);
      },
      get mountHostSession() {
        const available = bridge.canMountHostSession
          ? bridge.canMountHostSession()
          : typeof bridge.mountHostSession === 'function';
        if (!available || !bridge.mountHostSession) return undefined;
        return createScopedHostSessionMount(scope, id, bridge.mountHostSession);
      },
      getState: bridge.getState,
      async request<T>(path: string, init?: RequestInit) {
        scope.assertActive();
        return bridge.request<T>(path, { ...init, signal: scope.signal(init?.signal) });
      },
      async appendComposerContext(payload) {
        scope.assertActive();
        await bridge.appendComposerContext(payload);
      },
      async configureWithCoordinator(request) {
        scope.assertActive();
        const enriched: PierCoordinatorAssistRequest =
          request.pluginId !== undefined ? request : { ...request, pluginId: id };
        return bridge.configureWithCoordinator(enriched);
      },
      registerCoordinatorResolver: (fn) => {
        if (typeof fn !== 'function') throw new Error('Invalid coordinator resolver');
        return add(coordinatorResolvers, (context) =>
          scope.guard('coordinatorResolver', () => {
            const value = fn(context);
            if (value === undefined) return undefined;
            if (typeof value !== 'string') throw new Error('Invalid coordinator session id');
            const trimmed = value.trim();
            return trimmed || undefined;
          }),
        );
      },
      registerCoordinatorCandidateFilter: (fn) => {
        if (typeof fn !== 'function') throw new Error('Invalid coordinator candidate filter');
        return add(
          coordinatorCandidateFilters,
          (session) =>
            scope.guard('coordinatorCandidateFilter', () => fn(session) === true) === true,
        );
      },
      selectSession(sessionId, options) {
        scope.assertActive();
        bridge.selectSession(sessionId, options);
      },
      get previewSession() {
        const available = bridge.canPreviewSession
          ? bridge.canPreviewSession()
          : typeof bridge.previewSession === 'function';
        if (!available) return undefined;
        return (sessionId: string) => {
          scope.assertActive();
          bridge.previewSession?.(sessionId);
        };
      },
      openNewSession(opts) {
        scope.assertActive();
        bridge.openNewSession(opts);
      },
      refreshCatalog() {
        scope.assertActive();
        bridge.refreshCatalog();
      },
      invalidate: () => scope.guard('invalidate', invalidate),
      invalidateSidePaneTabs: () => scope.guard('invalidate', invalidate),
      subscribe(fn) {
        scope.assertActive();
        const cb = () => {
          scope.guard('subscribe', fn);
        };
        listeners.add(cb);
        return scope.own(() => listeners.delete(cb));
      },
      onEvent(listener) {
        scope.assertActive();
        const off = eventHub.onEvent((event: PierEvent) => {
          if (!scope.active()) return;
          listener(event);
        });
        return scope.own(off);
      },
      onPluginEvent(pluginIdOrType, listener) {
        scope.assertActive();
        const off = eventHub.onPluginEvent(pluginIdOrType, (event: PierEvent) => {
          if (!scope.active()) return;
          listener(event);
        });
        return scope.own(off);
      },
      registerSlot(name, mount) {
        if ([...slots].some((slot) => slot.id === id && slot.name === name))
          throw new Error('Duplicate plugin slot');
        return add(slots, { id, name, mount: scope.mount(mount as PierWebMount<unknown>) });
      },
      registerSidePaneTab(tab) {
        const tabId = tab?.id?.trim();
        if (!tabId || typeof tab.mount !== 'function') throw new Error('Invalid side pane tab');
        const key = `${id}:${tabId}`;
        if ([...sidePaneTabs].some((entry) => entry.key === key))
          throw new Error('Duplicate plugin side pane tab');
        const entry: RegisteredSidePaneTab = {
          key,
          pluginId: id,
          sequence: ++sequence,
          tab: {
            ...tab,
            id: tabId,
            mount: scope.mount(tab.mount),
            isVisible: (ctx) =>
              !tab.isVisible || scope.guard('isVisible', () => tab.isVisible!(ctx)) === true,
            watchVisibility(ctx, notify) {
              if (!tab.watchVisibility) return;
              let listening = true;
              const dispose = scope.guard('watchVisibility', () =>
                tab.watchVisibility!(ctx, () => {
                  if (listening && scope.active()) notify();
                }),
              );
              return scope.own(() => {
                listening = false;
                dispose?.();
              });
            },
          },
        };
        const off = add(sidePaneTabs, entry, () => {
          watchers.forEach(({ unwatch }) => unwatch(entry));
          removeTab(key);
        });
        watchers.forEach(({ watch }) => watch(entry));
        return off;
      },
      openSidePaneTab(tabId) {
        scope.assertActive();
        const direct = [...sidePaneTabs].find(
          (entry) => entry.key === tabId || (entry.pluginId === id && entry.tab.id === tabId),
        );
        bridge.openSidePaneTab(direct?.key ?? `${id}:${tabId}`);
      },
      registerWorkspaceView(view) {
        const viewId = view?.id?.trim();
        if (!viewId || typeof view.mount !== 'function') throw new Error('Invalid workspace view');
        const key = `${id}:${viewId}`;
        if ([...workspaceViews].some((entry) => entry.key === key))
          throw new Error('Duplicate plugin workspace view');
        const off = add(
          workspaceViews,
          {
            key,
            pluginId: id,
            sequence: ++sequence,
            view: { ...view, id: viewId, mount: scope.mount(view.mount) },
          },
          () => visibility.reconcile(),
        );
        visibility.reconcile();
        return off;
      },
      openWorkspaceView(viewId) {
        scope.assertActive();
        const direct = [...workspaceViews].find(
          (entry) => entry.key === viewId || (entry.pluginId === id && entry.view.id === viewId),
        );
        bridge.openWorkspaceView(direct?.key ?? viewId);
      },
      registerQuickConfigSection(section) {
        const sectionId = section?.id?.trim();
        if (!sectionId || typeof section.mount !== 'function')
          throw new Error('Invalid quick config section');
        const key = `${id}:${sectionId}`;
        if ([...quickConfigSections].some((entry) => entry.key === key))
          throw new Error('Duplicate plugin quick config section');
        const wrappedMount = scope.mount(
          (node, ctx: PierQuickConfigSectionContext) => section.mount(node, ctx) as never,
        );
        return add(quickConfigSections, {
          key,
          pluginId: id,
          sequence: ++sequence,
          section: {
            ...section,
            id: sectionId,
            mount: wrappedMount,
            ...(section.isVisible && {
              isVisible: () => scope.guard('isVisible', () => section.isVisible!()) === true,
            }),
            ...(section.onOpenFullSettings && {
              onOpenFullSettings: (ctx) => {
                scope.guard('onOpenFullSettings', () => section.onOpenFullSettings!(ctx));
              },
            }),
          },
        });
      },
      openPlugins() {
        scope.assertActive();
        bridge.openPlugins?.();
      },
      openView(view) {
        scope.assertActive();
        bridge.openView?.(view);
      },
      openPluginSettings(pluginId) {
        scope.assertActive();
        const normalized = pluginId?.trim();
        if (!normalized) return;
        bridge.openPluginSettings?.(normalized);
      },
      registerCommand(command) {
        scope.assertActive();
        return registerPluginCommand(id, command);
      },
      getRegisteredCommands,
      registerBubbleTransformer: (fn) =>
        add(transformers, (text) => scope.guard('transform', () => fn(text)) ?? { text }),
      transformBubble: transform,
      registerSidebarPartitioner: (fn) =>
        add(
          partitioners,
          (sessions, context) =>
            scope.guard('partition', () => fn(sessions, context)) ?? { hiddenSessionIds: [] },
        ),
      registerSidebarSessionMenuProvider: (fn) =>
        add(
          sessionMenuProviders,
          (session, context) => scope.guard('sessionMenu', () => fn(session, context)) ?? [],
        ),
      registerMessageActionProvider: (fn) => {
        if (typeof fn !== 'function') throw new Error('Invalid message action provider');
        return add(
          messageActionProviders,
          (context) =>
            scope.guard('messageAction', () => {
              const contributed = fn(context);
              if (!contributed?.length) return [];
              return contributed.filter(
                (item): item is MessageActionItem =>
                  Boolean(item) &&
                  typeof item.id === 'string' &&
                  item.id.trim().length > 0 &&
                  typeof item.label === 'string' &&
                  item.label.trim().length > 0 &&
                  typeof item.onSelect === 'function',
              );
            }) ?? [],
        );
      },
      registerSessionGroupMemberBadgeProvider(provider) {
        if (typeof provider !== 'function') {
          throw new Error('Invalid session group member badge provider');
        }
        return add(sessionGroupBadgeProviders, (ctx) =>
          scope.guard('sessionGroupBadge', () => {
            const badge = provider(ctx);
            if (!badge || typeof badge.label !== 'string' || !badge.label.trim()) return undefined;
            return {
              label: badge.label.trim(),
              ...(badge.tone ? { tone: badge.tone } : {}),
            };
          }),
        );
      },
      registerSessionGroupQuickAddProvider(provider) {
        if (typeof provider !== 'function') {
          throw new Error('Invalid session group quick-add provider');
        }
        return add(
          sessionGroupQuickAddProviders,
          (ctx) =>
            scope.guard('sessionGroupQuickAdd', () => {
              const items = provider(ctx);
              if (!items?.length) return [];
              return items.filter(
                (item): item is SessionGroupQuickAddOption =>
                  Boolean(item) &&
                  typeof item.id === 'string' &&
                  item.id.trim().length > 0 &&
                  typeof item.label === 'string' &&
                  item.label.trim().length > 0 &&
                  typeof item.agent === 'string' &&
                  item.agent.trim().length > 0,
              );
            }) ?? [],
        );
      },
      registerMentionRanker: (fn) =>
        add(
          rankers,
          (opts) =>
            scope.guard('rank', () => {
              const ranks = fn(opts);
              for (const { group } of ranks.values()) {
                if (group === undefined) continue;
                if (
                  typeof group.id !== 'string' ||
                  !group.id.trim() ||
                  typeof group.label !== 'string' ||
                  !group.label.trim() ||
                  (group.order !== undefined && !Number.isFinite(group.order)) ||
                  (group.badge !== undefined && typeof group.badge !== 'string')
                ) {
                  throw new Error('Invalid mention group');
                }
              }
              return ranks;
            }) ?? new Map(),
        ),
    };
    return { scope, host };
  }

  return {
    create,
    publish: () => listeners.forEach((fn) => fn()),
    emitEvent: eventHub.emitEvent,
    emitPluginEvent: eventHub.emitPluginEvent,
    stop() {
      scopes.forEach((scope) => scope.stop());
      watchers.clear();
      coordinatorResolvers.clear();
      coordinatorCandidateFilters.clear();
      eventHub.clear();
      visibility.clear();
    },
    pluginIds: () => [...scopes.keys()],
    slots,
    sidePaneTabs,
    workspaceViews,
    quickConfigSections,
    commands,
    methods: {
      onEvent: eventHub.onEvent,
      onPluginEvent: eventHub.onPluginEvent,
      setActiveView: visibility.setActiveView,
      getActiveView: visibility.getActiveView,
      isPluginViewVisible: visibility.isPluginVisible,
      watchVisibility,
      registerPluginCommand,
      getRegisteredCommands,
      hasSlot(name: PierWebSlot, pluginId: string) {
        return [...slots].some((slot) => slot.name === name && slot.id === pluginId);
      },
      listWorkspaceViews() {
        return [...workspaceViews].sort(
          (a, b) => (a.view.order ?? 100) - (b.view.order ?? 100) || a.sequence - b.sequence,
        );
      },
      getWorkspaceView(key: string) {
        return [...workspaceViews].find((entry) => entry.key === key || entry.view.id === key);
      },
      listQuickConfigSections() {
        return [...quickConfigSections].sort(
          (a, b) => (a.section.order ?? 300) - (b.section.order ?? 300) || a.sequence - b.sequence,
        );
      },
      visibleSidePaneTabs(ctx: PierSidePaneVisibilityContext) {
        return [...sidePaneTabs]
          .filter((entry) => entry.tab.isVisible?.(ctx) && sidePaneTabs.has(entry))
          .sort((a, b) => (a.tab.order ?? 100) - (b.tab.order ?? 100) || a.sequence - b.sequence);
      },
      getSidePaneTab(key: string) {
        return [...sidePaneTabs].find((entry) => entry.key === key || entry.tab.id === key);
      },
      transform,
      ranks: (context: Parameters<Callback<'registerMentionRanker'>>[0]) =>
        mergeMentionRanks(rankers, context),
      partition: (
        sessions: PierWebState['sessions'],
        context?: { hasActiveFilter: boolean; isEn?: boolean },
      ) => mergeSidebarPartitions(partitioners, sessions, context),
      sessionMenuItems: (session: PierWebState['sessions'][number], context: { isEn: boolean }) =>
        collectSessionMenuItems(sessionMenuProviders, session, context),
      messageActions: (context: MessageActionContext) =>
        collectMessageActions(messageActionProviders, context),
      sessionGroupMemberBadge(
        context: SessionGroupMemberBadgeContext,
      ): SessionGroupMemberBadge | undefined {
        for (const fn of sessionGroupBadgeProviders) {
          const badge = fn(context);
          if (badge) return badge;
        }
        return undefined;
      },
      sessionGroupQuickAddOptions(
        context: SessionGroupQuickAddContext,
      ): readonly SessionGroupQuickAddOption[] {
        const seen = new Set<string>();
        const out: SessionGroupQuickAddOption[] = [];
        for (const fn of sessionGroupQuickAddProviders) {
          const items = fn(context);
          if (!items?.length) continue;
          for (const item of items) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            out.push(item);
          }
        }
        return out;
      },
      registerCoordinatorResolver(resolver: PierCoordinatorResolver) {
        if (typeof resolver !== 'function') throw new Error('Invalid coordinator resolver');
        coordinatorResolvers.add(resolver);
        invalidate();
        return () => {
          if (coordinatorResolvers.delete(resolver)) invalidate();
        };
      },
      registerCoordinatorCandidateFilter(filter: PierCoordinatorCandidateFilter) {
        if (typeof filter !== 'function') throw new Error('Invalid coordinator candidate filter');
        coordinatorCandidateFilters.add(filter);
        invalidate();
        return () => {
          if (coordinatorCandidateFilters.delete(filter)) invalidate();
        };
      },
      resolveCoordinatorCandidates: (request: PierCoordinatorAssistRequest) =>
        collectCoordinatorCandidates(coordinatorResolvers, request),
      filterCoordinatorCandidate(session: Session): boolean {
        for (const fn of coordinatorCandidateFilters) {
          try {
            if (!fn(session)) return false;
          } catch {
            return false;
          }
        }
        return true;
      },
    },
  };
}
