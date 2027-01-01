import type {
  Activity,
  Agent,
  CatalogScan,
  Detail,
  HistoryObservation,
  HistoryObservationRequest,
  LiveConversation,
  NativeLiveText,
  NativeStreamUpdate,
  NativeTransition,
  PierEvent,
  Session,
  SessionList,
} from '@ai-pier/core';
import type { MaybePromise } from './types.ts';
import type { CatalogChangeLogPage, CatalogChangeReadOptions } from './catalog-change-log.ts';
import type { SourceHealthRecord } from './observation/source-health.ts';

export type EventSessionScope = Pick<Session, 'id' | 'agent' | 'cwd'>;

export type DeviceCatalogSync = {
  /** Force per-session `session.updated` invalidation for every session (e.g. replay gap). */
  force?: boolean;
  /**
   * Device-level metadata or connectivity changed (connect, disconnect, maintenance, rename, issues).
   * Always bumps `directory_revision` once and notifies active/working sessions without flooding
   * hundreds of unchanged idle historical sessions with synthetic `session.updated` events.
   */
  directoryChanged?: boolean;
  baseline?: { epoch: string; cursor: number };
  ownerId?: string;
};

export interface CatalogMetaSnapshot {
  revision: number;
  directoryRevision: number;
  completed: number;
  requested: number;
  observedAt?: string;
  reconciledAt?: string;
}

export interface StoredEventRow {
  cwd: string;
  event: PierEvent;
}

export type EventStoreListener = (row: StoredEventRow) => void;

export interface CatalogWorkState {
  requested: number;
  completed: number;
  reconciledAt: number;
}

export interface CatalogScanOptions {
  mode: CatalogScan;
  request: number;
  /** Session IDs explicitly filtered out by visibility or ownership policy during this scan. */
  excludedIds?: ReadonlySet<string>;
  /** Optional predicate distinguishing proven revocation from cold unverified identities during indexed scans. */
  isRevoked?: (id: string, cwd: string) => boolean;
}

export interface PublishedCatalogSnapshot {
  revision: number;
  directoryRevision: number;
  completed: number;
  observedAt?: string;
  reconciledAt?: string;
  list: SessionList;
}

export type PendingObservationReason =
  | 'active'
  | 'explicit_mutation'
  | 'history_backfill'
  | 'unknown';

export type PendingObservationTier = 'active' | 'explicit_mutation' | 'background_history';

export interface PendingSessionEntry {
  id: string;
  agent: Agent;
  tier: PendingObservationTier;
  reason: PendingObservationReason;
  generation: number;
  contentRevision?: string;
  updatedAtMs: number;
}

export interface PendingPageRequest {
  tier: PendingObservationTier;
  afterId?: string;
  agent?: string;
  limit: number;
}

export interface PendingTierSummary {
  total: number;
  active: number;
  explicitMutation: number;
  backgroundHistory: number;
  bySource: Record<string, number>;
}

export type ObservationWork = HistoryObservationRequest & {
  pending: { turnId: string; revision: number }[];
  /** Monotonic `observed.pending_generation` captured before reading native transcript (CAS token). */
  observedGeneration?: number;
  /** Stored `observed.summary` digest captured before reading native transcript. */
  observedContentRevision?: string;
  pendingReason?: PendingObservationReason;
};

export interface PluginEventPublishInput {
  type: string;
  resourceId?: string;
  sessionId?: string;
  ownerId?: string;
  payload?: Record<string, unknown>;
}

export type CoreBusEventType = 'quota.channel_exhausted' | 'quota.channel_recovered';

export interface CoreBusEventPublishInput {
  type: CoreBusEventType;
  agent?: Agent;
  resourceId?: string;
  sessionId?: string;
  ownerId?: string;
  payload?: Record<string, unknown>;
}

export interface EventBounds {
  first: number;
  last: number;
}

export interface EventReplayResult {
  head: number;
  reset?: number;
  rows: StoredEventRow[];
}

export interface CompletedTurnEvent {
  session: string;
  at: string;
}

export interface EventStorage {
  configureSessionPublicationPolicy?(
    visible: (id: string, cwd: string) => boolean,
    expectedGeneration?: () => number | undefined,
  ): void;
  stopStreams?(): void;
  readonly epoch: string;
  subscribe(listener: EventStoreListener): () => void;
  subscribeDirectoryChanges?(listener: (revision: number) => void): () => void;
  appendDeviceEvents(
    device: string,
    epoch: string,
    rows: { cwd: string; event: PierEvent }[],
    ownerId?: string,
  ): Promise<number>;
  stream(session: EventSessionScope, request: string, update: NativeStreamUpdate): Promise<void>;
  brokerCursor(epoch: string): Promise<number>;
  advanceBrokerCursor(epoch: string, seq: number): Promise<boolean>;
  applyBrokerStream(
    epoch: string,
    seq: number,
    session: EventSessionScope,
    request: string,
    update: NativeStreamUpdate,
  ): Promise<boolean>;
  trackedScope(id: string): Promise<EventSessionScope | undefined>;
  observedActivityState?(id: string): Promise<Activity['state'] | undefined>;
  notifySessionCapabilities?(session: EventSessionScope): Promise<void>;
  requestCatalog(): Promise<number>;
  catalogWork(): Promise<CatalogWorkState>;
  catalogNeedsScan(): Promise<boolean>;
  directoryRevision(): Promise<number>;
  catalogMeta?(): Promise<CatalogMetaSnapshot | undefined>;
  catalogAfter(revision: number): Promise<PublishedCatalogSnapshot | undefined>;
  catalogChangesSince?(
    sinceRevision: number,
    limit?: number,
    options?: CatalogChangeReadOptions,
  ): Promise<CatalogChangeLogPage>;
  sourceHealth?(): Promise<SourceHealthRecord[]>;
  /** Converge persisted transient daemon-restart / broker-disconnect source issues back to healthy. */
  clearTransientRestartIssues?(): Promise<number>;
  pendingPage?(request: PendingPageRequest): Promise<PendingSessionEntry[]>;
  pendingSummary?(): Promise<PendingTierSummary>;
  pendingBackgroundSources?(): Promise<string[]>;
  notifyDirectoryChange(): Promise<number>;
  nativeText(session: EventSessionScope, sample: NativeLiveText): Promise<void>;
  readLive(id: string): Promise<LiveConversation>;
  read(id: string, load: () => Promise<Detail>): Promise<Detail>;
  overlay(detail: Detail): Promise<Detail>;
  alignSourceAgents(sources: ReadonlyArray<{ prefix: string; agent: Agent }>): Promise<number>;
  publishPluginEvent(pluginId: string, input: PluginEventPublishInput): Promise<PierEvent>;
  publishCoreEvent?(input: CoreBusEventPublishInput): Promise<PierEvent>;
  queueNative(id: string, fact: NativeTransition): Promise<void>;
  queueHistory(id: string, turnId: string): Promise<void>;
  historyWork(id: string): Promise<ObservationWork>;
  publishHints(hints: ReadonlyMap<string, 'session' | 'messages'>): Promise<void>;
  deviceCatalog(
    deviceId: string,
    previous: Session[],
    current: Session[],
    sync?: DeviceCatalogSync,
  ): Promise<void>;
  removeDevice(deviceId: string, sessions: Session[], ownerId?: string): Promise<void>;
  publishNative(): Promise<void>;
  catalog(
    list: SessionList,
    visible: (id: string, cwd: string) => boolean,
    agents: Agent[],
    scan?: CatalogScanOptions,
  ): Promise<void>;
  /** Atomically upsert a single local catalog session and advance catalog/directory revisions without full reconcile. */
  upsertCatalogSession(session: Session): Promise<void>;
  known(id: string): Promise<boolean>;
  pending(): Promise<string[]>;
  detail(detail: Detail, history?: HistoryObservation, work?: ObservationWork): Promise<void>;
  bounds(): Promise<EventBounds>;
  replay(after: number, sessionId?: string): Promise<EventReplayResult>;
  page(after: number, sessionId?: string): Promise<StoredEventRow[]>;
  /** Recover the latest `turn.completed` timestamp per session from stored events. */
  lastCompletedTimestamps?(): Promise<Map<string, string>>;
  /** Query persisted `turn.completed` events recorded at or after `sinceIso`. */
  completedTurnsSince?(sinceIso: string): Promise<CompletedTurnEvent[]>;
  withCollectorLock<T>(
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/** Any synchronous `EventStore` or async `EventStorage` accepted at daemon boundaries. */
export type EventStoreInput =
  | EventStorage
  | {
      configureSessionPublicationPolicy?(
        visible: (id: string, cwd: string) => boolean,
        expectedGeneration?: () => number | undefined,
      ): void;
      readonly epoch: string;
      subscribe(listener: EventStoreListener): () => void;
      subscribeDirectoryChanges?(listener: (revision: number) => void): () => void;
      appendDeviceEvents(
        device: string,
        epoch: string,
        rows: { cwd: string; event: PierEvent }[],
        ownerId?: string,
      ): MaybePromise<number>;
      stream(
        session: EventSessionScope,
        request: string,
        update: NativeStreamUpdate,
      ): MaybePromise<void>;
      brokerCursor(epoch: string): MaybePromise<number>;
      advanceBrokerCursor(epoch: string, seq: number): MaybePromise<boolean>;
      applyBrokerStream(
        epoch: string,
        seq: number,
        session: EventSessionScope,
        request: string,
        update: NativeStreamUpdate,
      ): MaybePromise<boolean>;
      trackedScope(id: string): MaybePromise<EventSessionScope | undefined>;
      observedActivityState?(id: string): MaybePromise<Activity['state'] | undefined>;
      notifySessionCapabilities?(session: EventSessionScope): MaybePromise<void>;
      requestCatalog(): MaybePromise<number>;
      catalogWork(): MaybePromise<CatalogWorkState>;
      catalogNeedsScan(): MaybePromise<boolean>;
      directoryRevision(): MaybePromise<number>;
      catalogMeta?(): MaybePromise<CatalogMetaSnapshot | undefined>;
      catalogAfter(revision: number): MaybePromise<PublishedCatalogSnapshot | undefined>;
      catalogChangesSince?(
        sinceRevision: number,
        limit?: number,
        options?: CatalogChangeReadOptions,
      ): MaybePromise<CatalogChangeLogPage>;
      sourceHealth?(): MaybePromise<SourceHealthRecord[]>;
      clearTransientRestartIssues?(): MaybePromise<number>;
      pendingPage?(request: PendingPageRequest): MaybePromise<PendingSessionEntry[]>;
      pendingSummary?(): MaybePromise<PendingTierSummary>;
      pendingBackgroundSources?(): MaybePromise<string[]>;
      notifyDirectoryChange(): MaybePromise<number | void>;
      nativeText(session: EventSessionScope, sample: NativeLiveText): MaybePromise<void>;
      readLive(id: string): MaybePromise<LiveConversation>;
      read(id: string, load: () => Promise<Detail>): Promise<Detail>;
      overlay(detail: Detail): MaybePromise<Detail>;
      alignSourceAgents(
        sources: ReadonlyArray<{ prefix: string; agent: Agent }>,
      ): MaybePromise<number>;
      publishPluginEvent(pluginId: string, input: PluginEventPublishInput): MaybePromise<PierEvent>;
      publishCoreEvent?(input: CoreBusEventPublishInput): MaybePromise<PierEvent>;
      queueNative(id: string, fact: NativeTransition): MaybePromise<void>;
      queueHistory(id: string, turnId: string): MaybePromise<void>;
      historyWork(id: string): MaybePromise<ObservationWork>;
      publishHints(hints: ReadonlyMap<string, 'session' | 'messages'>): MaybePromise<void>;
      deviceCatalog(
        deviceId: string,
        previous: Session[],
        current: Session[],
        sync?: DeviceCatalogSync,
      ): MaybePromise<void>;
      removeDevice(deviceId: string, sessions: Session[], ownerId?: string): MaybePromise<void>;
      publishNative(): MaybePromise<void>;
      catalog(
        list: SessionList,
        visible: (id: string, cwd: string) => boolean,
        agents: Agent[],
        scan?: CatalogScanOptions,
      ): MaybePromise<void>;
      upsertCatalogSession(session: Session): MaybePromise<void>;
      known(id: string): MaybePromise<boolean>;
      pending(): MaybePromise<string[]>;
      detail(
        detail: Detail,
        history?: HistoryObservation,
        work?: ObservationWork,
      ): MaybePromise<void>;
      bounds(): MaybePromise<EventBounds>;
      replay(after: number, sessionId?: string): MaybePromise<EventReplayResult>;
      page(after: number, sessionId?: string): MaybePromise<StoredEventRow[]>;
      completedTurnsSince?(sinceIso: string): MaybePromise<CompletedTurnEvent[]>;
      withCollectorLock<T>(
        fn: () => Promise<T>,
      ): Promise<{ acquired: true; value: T } | { acquired: false }>;
      ping(): MaybePromise<boolean>;
      close(): MaybePromise<void>;
    };
