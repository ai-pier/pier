import {
  PierClient,
  createQuotaOverviewController,
  createSessionHudController,
  deriveLeadRoster,
  type HudEventStreamSource,
  type HudLeadPredicate,
  type HudLocale,
  type HudOnEvent,
  type HudQuotaClient,
  type HudScheduler,
  type HudSessionClient,
  type HudSessionStatus,
  type HudVisibility,
  type LeadRosterSnapshot,
  type MarkSessionsReadOptions,
  type MarkSessionsReadResult,
  type QuotaOverviewController,
  type QuotaOverviewSnapshot,
  type SessionHudController,
  type SessionHudSnapshot,
} from '@ai-pier/sdk';
import {
  computed,
  getCurrentScope,
  onScopeDispose,
  ref,
  shallowRef,
  unref,
  watch,
  type ComputedRef,
  type MaybeRef,
  type Ref,
  type ShallowRef,
} from 'vue';

export interface VuePierConnectionOptions<TClient> {
  client?: TClient;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
}

function resolveClient<TClient>(options: VuePierConnectionOptions<TClient>): TClient {
  if (options.client) return options.client;
  return new PierClient({
    baseUrl: options.hubOrigin ?? '',
    token: options.token,
    fetch: options.fetch,
  }) as unknown as TClient;
}

function registerCleanup(fn: () => void): void {
  if (getCurrentScope()) {
    onScopeDispose(fn);
  }
}

export interface UsePierSessionHudStateOptions extends VuePierConnectionOptions<HudSessionClient> {
  controller?: SessionHudController;
  eventStream?: HudEventStreamSource;
  onEvent?: HudOnEvent;
  quota?: Pick<QuotaOverviewController, 'getSnapshot' | 'subscribe'>;
  localDeviceId?: string;
  pollIntervalMs?: number;
  refreshDebounceMs?: number;
  includeArchived?: boolean;
  visibility?: HudVisibility;
  scheduler?: HudScheduler;
  enabled?: boolean;
  onError?: (error: Error) => void;
}

export interface UsePierSessionHudStateReturn {
  snapshot: ShallowRef<SessionHudSnapshot>;
  entries: ComputedRef<SessionHudSnapshot['entries']>;
  byId: ComputedRef<SessionHudSnapshot['byId']>;
  counts: ComputedRef<SessionHudSnapshot['counts']>;
  unreadIds: ComputedRef<SessionHudSnapshot['unreadIds']>;
  readCursors: ComputedRef<SessionHudSnapshot['readCursors']>;
  topology: ComputedRef<SessionHudSnapshot['topology']>;
  topologyAvailable: ComputedRef<boolean>;
  topologyHasProvider: ComputedRef<boolean>;
  topologyEmptyReason: ComputedRef<SessionHudSnapshot['topologyEmptyReason']>;
  phase: ComputedRef<SessionHudSnapshot['phase']>;
  error: ComputedRef<Error | undefined>;
  paused: ComputedRef<boolean>;
  pendingReadIds: ComputedRef<SessionHudSnapshot['pendingReadIds']>;
  controller: SessionHudController;
  refresh: () => Promise<void>;
  markRead: (
    sessionIds: string | readonly string[],
    options?: MarkSessionsReadOptions,
  ) => Promise<MarkSessionsReadResult>;
  markAllRead: (
    sessionIds?: readonly string[],
    options?: MarkSessionsReadOptions,
  ) => Promise<MarkSessionsReadResult | undefined>;
  dispose: () => void;
}

/**
 * Native Vue 3 composable wrapping `@ai-pier/sdk`'s `SessionHudController` directly
 * (zero React dependency). Automatically cleans up on `onScopeDispose`.
 */
export function usePierSessionHudState(
  options: UsePierSessionHudStateOptions = {},
): UsePierSessionHudStateReturn {
  const owned = !options.controller;
  const controller =
    options.controller ??
    createSessionHudController({
      client: resolveClient(options),
      eventStream: options.eventStream,
      onEvent: options.onEvent,
      quota: options.quota,
      localDeviceId: options.localDeviceId,
      pollIntervalMs: options.pollIntervalMs,
      refreshDebounceMs: options.refreshDebounceMs,
      includeArchived: options.includeArchived,
      visibility: options.visibility,
      scheduler: options.scheduler,
      onError: options.onError,
    });

  const snapshot = shallowRef<SessionHudSnapshot>(controller.getSnapshot());
  const unsubscribe = controller.subscribe(() => {
    snapshot.value = controller.getSnapshot();
  });

  if (owned && (options.enabled ?? true)) {
    controller.start();
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    if (owned) controller.dispose();
  };
  registerCleanup(dispose);

  return {
    snapshot,
    entries: computed(() => snapshot.value.entries),
    byId: computed(() => snapshot.value.byId),
    counts: computed(() => snapshot.value.counts),
    unreadIds: computed(() => snapshot.value.unreadIds),
    readCursors: computed(() => snapshot.value.readCursors),
    topology: computed(() => snapshot.value.topology),
    topologyAvailable: computed(() => snapshot.value.topologyAvailable),
    topologyHasProvider: computed(() => snapshot.value.topologyHasProvider),
    topologyEmptyReason: computed(() => snapshot.value.topologyEmptyReason),
    phase: computed(() => snapshot.value.phase),
    error: computed(() => snapshot.value.error),
    paused: computed(() => snapshot.value.paused),
    pendingReadIds: computed(() => snapshot.value.pendingReadIds),
    controller,
    refresh: () => controller.refresh(),
    markRead: (ids, opts) => controller.markRead(ids, opts),
    markAllRead: (ids, opts) => controller.markAllRead(ids, opts),
    dispose,
  };
}

export interface UsePierLeadRosterOptions extends UsePierSessionHudStateOptions {
  isLead?: HudLeadPredicate;
  leadIds?: MaybeRef<ReadonlySet<string> | readonly string[] | undefined>;
  onlyLeads?: MaybeRef<boolean>;
  statusFilter?: MaybeRef<HudSessionStatus | 'all'>;
}

export interface UsePierLeadRosterReturn {
  roster: ComputedRef<LeadRosterSnapshot>;
  entries: ComputedRef<LeadRosterSnapshot['entries']>;
  leadEntries: ComputedRef<LeadRosterSnapshot['leadEntries']>;
  allEntries: ComputedRef<LeadRosterSnapshot['allEntries']>;
  counts: ComputedRef<LeadRosterSnapshot['counts']>;
  leadCounts: ComputedRef<LeadRosterSnapshot['leadCounts']>;
  allCounts: ComputedRef<LeadRosterSnapshot['allCounts']>;
  unreadIds: ComputedRef<LeadRosterSnapshot['unreadIds']>;
  onlyLeads: Ref<boolean>;
  topology: ComputedRef<SessionHudSnapshot['topology']>;
  topologyAvailable: ComputedRef<boolean>;
  topologyHasProvider: ComputedRef<boolean>;
  topologyEmptyReason: ComputedRef<SessionHudSnapshot['topologyEmptyReason']>;
  phase: ComputedRef<SessionHudSnapshot['phase']>;
  error: ComputedRef<Error | undefined>;
  paused: ComputedRef<boolean>;
  pendingReadIds: ComputedRef<SessionHudSnapshot['pendingReadIds']>;
  controller: SessionHudController;
  setOnlyLeads: (next: boolean) => void;
  toggleOnlyLeads: () => void;
  refresh: () => Promise<void>;
  markRead: (
    sessionIds: string | readonly string[],
    options?: MarkSessionsReadOptions,
  ) => Promise<MarkSessionsReadResult>;
  markAllRead: (
    sessionIds?: readonly string[],
    options?: MarkSessionsReadOptions,
  ) => Promise<MarkSessionsReadResult | undefined>;
  dispose: () => void;
}

/**
 * Native Vue 3 composable deriving the priority-sorted lead roster from `usePierSessionHudState`.
 */
export function usePierLeadRoster(options: UsePierLeadRosterOptions = {}): UsePierLeadRosterReturn {
  const hud = usePierSessionHudState(options);
  const onlyLeads = ref<boolean>(Boolean(unref(options.onlyLeads)));

  if (options.onlyLeads !== undefined && typeof options.onlyLeads === 'object') {
    watch(options.onlyLeads, (value) => {
      onlyLeads.value = Boolean(value);
    });
  }

  const roster = computed<LeadRosterSnapshot>(() =>
    deriveLeadRoster(hud.entries.value, {
      isLead: options.isLead,
      leadIds: unref(options.leadIds),
      onlyLeads: onlyLeads.value,
      statusFilter: unref(options.statusFilter) ?? 'all',
    }),
  );

  const setOnlyLeads = (next: boolean) => {
    onlyLeads.value = next;
  };
  const toggleOnlyLeads = () => {
    onlyLeads.value = !onlyLeads.value;
  };

  return {
    roster,
    entries: computed(() => roster.value.entries),
    leadEntries: computed(() => roster.value.leadEntries),
    allEntries: computed(() => roster.value.allEntries),
    counts: computed(() => roster.value.counts),
    leadCounts: computed(() => roster.value.leadCounts),
    allCounts: computed(() => roster.value.allCounts),
    unreadIds: computed(() => roster.value.unreadIds),
    onlyLeads,
    topology: hud.topology,
    topologyAvailable: hud.topologyAvailable,
    topologyHasProvider: hud.topologyHasProvider,
    topologyEmptyReason: hud.topologyEmptyReason,
    phase: hud.phase,
    error: hud.error,
    paused: hud.paused,
    pendingReadIds: hud.pendingReadIds,
    controller: hud.controller,
    setOnlyLeads,
    toggleOnlyLeads,
    refresh: hud.refresh,
    markRead: hud.markRead,
    markAllRead: (ids, opts) => hud.markAllRead(ids ?? roster.value.unreadIds, opts),
    dispose: hud.dispose,
  };
}

export interface UsePierQuotaOverviewOptions extends VuePierConnectionOptions<HudQuotaClient> {
  controller?: QuotaOverviewController;
  deviceId?: string;
  pollIntervalMs?: number;
  tickMs?: number;
  slowTickMs?: number;
  locale?: MaybeRef<HudLocale>;
  visibility?: HudVisibility;
  scheduler?: HudScheduler;
  enabled?: boolean;
  onError?: (error: Error) => void;
}

export interface UsePierQuotaOverviewReturn {
  snapshot: ShallowRef<QuotaOverviewSnapshot>;
  accounts: ComputedRef<QuotaOverviewSnapshot['accounts']>;
  items: ComputedRef<QuotaOverviewSnapshot['items']>;
  exhaustedCount: ComputedRef<number>;
  minRemainingPercent: ComputedRef<number | undefined>;
  nextResetAt: ComputedRef<string | undefined>;
  nextResetInMs: ComputedRef<number | undefined>;
  quotaAvailable: ComputedRef<boolean>;
  quotaHasProvider: ComputedRef<boolean>;
  supportedChannelCount: ComputedRef<number>;
  emptyReason: ComputedRef<QuotaOverviewSnapshot['emptyReason']>;
  phase: ComputedRef<QuotaOverviewSnapshot['phase']>;
  error: ComputedRef<Error | undefined>;
  paused: ComputedRef<boolean>;
  controller: QuotaOverviewController;
  refresh: () => Promise<void>;
  setLocale: (locale: HudLocale) => void;
  dispose: () => void;
}

/**
 * Native Vue 3 composable wrapping `@ai-pier/sdk`'s `QuotaOverviewController` directly
 * (zero React dependency). Automatically cleans up on `onScopeDispose`.
 */
export function usePierQuotaOverview(
  options: UsePierQuotaOverviewOptions = {},
): UsePierQuotaOverviewReturn {
  const owned = !options.controller;
  const initialLocale = unref(options.locale) ?? 'zh';
  const controller =
    options.controller ??
    createQuotaOverviewController({
      client: resolveClient(options),
      deviceId: options.deviceId,
      pollIntervalMs: options.pollIntervalMs,
      tickMs: options.tickMs,
      slowTickMs: options.slowTickMs,
      locale: initialLocale,
      visibility: options.visibility,
      scheduler: options.scheduler,
      onError: options.onError,
    });

  const snapshot = shallowRef<QuotaOverviewSnapshot>(controller.getSnapshot());
  const unsubscribe = controller.subscribe(() => {
    snapshot.value = controller.getSnapshot();
  });

  if (options.locale !== undefined && typeof options.locale === 'object') {
    watch(options.locale, (next) => {
      controller.setLocale(next);
    });
  }

  if (owned && (options.enabled ?? true)) {
    controller.start();
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    if (owned) controller.dispose();
  };
  registerCleanup(dispose);

  return {
    snapshot,
    accounts: computed(() => snapshot.value.accounts),
    items: computed(() => snapshot.value.items),
    exhaustedCount: computed(() => snapshot.value.exhaustedCount),
    minRemainingPercent: computed(() => snapshot.value.minRemainingPercent),
    nextResetAt: computed(() => snapshot.value.nextResetAt),
    nextResetInMs: computed(() => snapshot.value.nextResetInMs),
    quotaAvailable: computed(() => snapshot.value.quotaAvailable),
    quotaHasProvider: computed(() => snapshot.value.quotaHasProvider),
    supportedChannelCount: computed(() => snapshot.value.supportedChannelCount),
    emptyReason: computed(() => snapshot.value.emptyReason),
    phase: computed(() => snapshot.value.phase),
    error: computed(() => snapshot.value.error),
    paused: computed(() => snapshot.value.paused),
    controller,
    refresh: () => controller.refresh(),
    setLocale: (next) => controller.setLocale(next),
    dispose,
  };
}
