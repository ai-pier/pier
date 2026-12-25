import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  createQuotaOverviewController,
  createSessionHudController,
  deriveLeadRoster,
  type DeriveLeadRosterOptions,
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
import { usePierClient, type PierConnectionProps } from './shared.ts';

export interface UsePierSessionHudStateOptions extends PierConnectionProps<HudSessionClient> {
  /** Reuse an externally owned controller instead of creating one per hook instance. */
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
  /** Disable auto-start (e.g. when a component is driven purely by external props). */
  enabled?: boolean;
  onError?: (error: Error) => void;
}

export interface UsePierSessionHudStateResult extends SessionHudSnapshot {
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
}

/**
 * Headless React hook wrapping `@ai-pier/sdk`'s `SessionHudController` via `useSyncExternalStore`.
 */
export function usePierSessionHudState(
  options: UsePierSessionHudStateOptions = {},
): UsePierSessionHudStateResult {
  const {
    controller: externalController,
    client: givenClient,
    hubOrigin,
    token,
    fetch: customFetch,
    eventStream,
    onEvent,
    quota,
    localDeviceId,
    pollIntervalMs,
    refreshDebounceMs,
    includeArchived,
    visibility,
    scheduler,
    enabled = true,
    onError,
  } = options;

  const client = usePierClient<HudSessionClient>(givenClient, hubOrigin, token, customFetch);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const ownedController = useMemo(() => {
    if (externalController) return undefined;
    return createSessionHudController({
      client,
      eventStream,
      onEvent,
      quota,
      localDeviceId,
      pollIntervalMs,
      refreshDebounceMs,
      includeArchived,
      visibility,
      scheduler,
      onError: (error) => onErrorRef.current?.(error),
    });
  }, [
    externalController,
    client,
    eventStream,
    onEvent,
    quota,
    localDeviceId,
    pollIntervalMs,
    refreshDebounceMs,
    includeArchived,
    visibility,
    scheduler,
  ]);

  const controller = externalController ?? ownedController!;

  useEffect(() => {
    if (!ownedController) return;
    if (enabled) ownedController.start();
    else ownedController.stop();
    return () => ownedController.stop();
  }, [ownedController, enabled]);

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const refresh = useCallback(() => controller.refresh(), [controller]);
  const markRead = useCallback(
    (ids: string | readonly string[], opts?: MarkSessionsReadOptions) =>
      controller.markRead(ids, opts),
    [controller],
  );
  const markAllRead = useCallback(
    (ids?: readonly string[], opts?: MarkSessionsReadOptions) => controller.markAllRead(ids, opts),
    [controller],
  );

  return {
    ...snapshot,
    controller,
    refresh,
    markRead,
    markAllRead,
  };
}

export interface UsePierLeadRosterOptions
  extends UsePierSessionHudStateOptions, Omit<DeriveLeadRosterOptions, 'onlyLeads'> {
  /** Controlled `onlyLeads` flag. */
  onlyLeads?: boolean;
  /** Initial uncontrolled `onlyLeads` state (default `false`). */
  defaultOnlyLeads?: boolean;
  onOnlyLeadsChange?: (onlyLeads: boolean) => void;
  isLead?: HudLeadPredicate;
  leadIds?: ReadonlySet<string> | readonly string[];
  statusFilter?: HudSessionStatus | 'all';
}

export interface UsePierLeadRosterResult extends LeadRosterSnapshot {
  phase: SessionHudSnapshot['phase'];
  error?: Error;
  paused: boolean;
  pendingReadIds: ReadonlySet<string>;
  topology: SessionHudSnapshot['topology'];
  topologyAvailable: boolean;
  topologyHasProvider: boolean;
  topologyEmptyReason?: SessionHudSnapshot['topologyEmptyReason'];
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
}

/**
 * Headless React hook deriving the priority-sorted lead roster from `usePierSessionHudState`.
 */
export function usePierLeadRoster(options: UsePierLeadRosterOptions = {}): UsePierLeadRosterResult {
  const {
    onlyLeads: controlledOnlyLeads,
    defaultOnlyLeads = false,
    onOnlyLeadsChange,
    isLead,
    leadIds,
    statusFilter,
    ...hudOptions
  } = options;

  const [uncontrolledOnlyLeads, setUncontrolledOnlyLeads] = useState(defaultOnlyLeads);
  const onlyLeads = controlledOnlyLeads ?? uncontrolledOnlyLeads;

  const setOnlyLeads = useCallback(
    (next: boolean) => {
      if (controlledOnlyLeads === undefined) setUncontrolledOnlyLeads(next);
      onOnlyLeadsChange?.(next);
    },
    [controlledOnlyLeads, onOnlyLeadsChange],
  );

  const toggleOnlyLeads = useCallback(() => {
    setOnlyLeads(!onlyLeads);
  }, [onlyLeads, setOnlyLeads]);

  const hud = usePierSessionHudState(hudOptions);

  const roster = useMemo(
    () =>
      deriveLeadRoster(hud.entries, {
        isLead,
        leadIds,
        onlyLeads,
        statusFilter,
      }),
    [hud.entries, isLead, leadIds, onlyLeads, statusFilter],
  );

  const markVisibleAllRead = useCallback(
    (ids?: readonly string[], opts?: MarkSessionsReadOptions) =>
      hud.markAllRead(ids ?? roster.unreadIds, opts),
    [hud.markAllRead, roster.unreadIds],
  );

  return {
    ...roster,
    phase: hud.phase,
    error: hud.error,
    paused: hud.paused,
    pendingReadIds: hud.pendingReadIds,
    topology: hud.topology,
    topologyAvailable: hud.topologyAvailable,
    topologyHasProvider: hud.topologyHasProvider,
    ...(hud.topologyEmptyReason !== undefined && {
      topologyEmptyReason: hud.topologyEmptyReason,
    }),
    controller: hud.controller,
    setOnlyLeads,
    toggleOnlyLeads,
    refresh: hud.refresh,
    markRead: hud.markRead,
    markAllRead: markVisibleAllRead,
  };
}

export interface UsePierQuotaOverviewOptions extends PierConnectionProps<HudQuotaClient> {
  controller?: QuotaOverviewController;
  deviceId?: string;
  pollIntervalMs?: number;
  tickMs?: number;
  slowTickMs?: number;
  locale?: HudLocale;
  visibility?: HudVisibility;
  scheduler?: HudScheduler;
  enabled?: boolean;
  onError?: (error: Error) => void;
}

export interface UsePierQuotaOverviewResult extends QuotaOverviewSnapshot {
  controller: QuotaOverviewController;
  refresh: () => Promise<void>;
  setLocale: (locale: HudLocale) => void;
}

/**
 * Headless React hook wrapping `@ai-pier/sdk`'s `QuotaOverviewController` via `useSyncExternalStore`.
 */
export function usePierQuotaOverview(
  options: UsePierQuotaOverviewOptions = {},
): UsePierQuotaOverviewResult {
  const {
    controller: externalController,
    client: givenClient,
    hubOrigin,
    token,
    fetch: customFetch,
    deviceId,
    pollIntervalMs,
    tickMs,
    slowTickMs,
    locale = 'zh',
    visibility,
    scheduler,
    enabled = true,
    onError,
  } = options;

  const client = usePierClient<HudQuotaClient>(givenClient, hubOrigin, token, customFetch);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const ownedController = useMemo(() => {
    if (externalController) return undefined;
    return createQuotaOverviewController({
      client,
      deviceId,
      pollIntervalMs,
      tickMs,
      slowTickMs,
      locale,
      visibility,
      scheduler,
      onError: (error) => onErrorRef.current?.(error),
    });
  }, [
    externalController,
    client,
    deviceId,
    pollIntervalMs,
    tickMs,
    slowTickMs,
    visibility,
    scheduler,
  ]);

  const controller = externalController ?? ownedController!;

  useEffect(() => {
    controller.setLocale(locale);
  }, [controller, locale]);

  useEffect(() => {
    if (!ownedController) return;
    if (enabled) ownedController.start();
    else ownedController.stop();
    return () => ownedController.stop();
  }, [ownedController, enabled]);

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const refresh = useCallback(() => controller.refresh(), [controller]);
  const setLocale = useCallback((next: HudLocale) => controller.setLocale(next), [controller]);

  return {
    ...snapshot,
    controller,
    refresh,
    setLocale,
  };
}
