import type { PierPlugin } from '@ai-pier/core/plugin';
export type * from '@ai-pier/core/plugin';
import { mkdirSync } from 'node:fs';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import {
  type DeviceEnrollInput,
  type DeviceEnrollResult,
  type DevicePairCodeResult,
  type DevicePairRedeemInput,
  type PierEvent,
  type IssueSessionGrantInput,
  type IssuedSessionGrant,
  type SessionGrantSummary,
  type SessionStatusSummary,
  type SessionWaitResult,
  type SessionWaitUntil,
  type ShareMode,
} from '@ai-pier/core';
import { PierService, type Binding } from '@ai-pier/core/service';
import { normalizePublicBasePath } from '../../../apps/daemon/src/config.ts';
import { DeviceHub, parseRemote, remoteSession } from '../../../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../../../apps/daemon/src/device-node.ts';
import {
  enrollWithHub,
  invitationLink,
  joinHub,
  pairWithCode,
} from '../../../apps/daemon/src/device-pairing.ts';
import {
  DevicesStore,
  type JoinedHub,
  type PairedDevice,
} from '../../../apps/daemon/src/devices-store.ts';
import { certificatePin } from '../../../apps/daemon/src/device-tls.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { FederatedService } from '../../../apps/daemon/src/federated-service.ts';
import {
  type HubAuthPolicy,
  type HubEnrollAuthInput,
  type HubEnrollAuthResult,
  type HubEventListener,
  type HubEventMetadata,
  type HubPrincipal,
  type HubResourceAction,
  type HubResourceAuthContext,
  type HubSessionAction,
  type HubSessionAuthContext,
} from '../../../apps/daemon/src/hub-policy.ts';
import {
  createWebhookEventListener,
  createWebhookHubPolicy,
  isForbiddenWebhookForwardHeader,
  normalizeWebhookForwardHeaders,
  type WebhookHubPolicyOptions,
} from '../../../apps/daemon/src/hub-webhook-policy.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { NativeObserver } from '../../../apps/daemon/src/observer.ts';
import { ProviderStore } from '../../../apps/daemon/src/provider-store.ts';
import { buildServer, type ServerDependencies } from '../../../apps/daemon/src/server.ts';
import { SessionDirectory } from '../../../apps/daemon/src/session-directory.ts';
import {
  createHubStorage,
  createMemoryHubEventBus,
  createPostgresHubEventBus,
  createPostgresHubStorage,
  createSqliteHubStorage,
  parseHubEventBusPayload,
  resolvePostgresEventBusChannel,
  validatePostgresSchema,
  type DevicesStorage,
  type DirectListenSqlExecutor,
  type EventStorage,
  type EventStoreInput,
  type HubDatabaseOptions,
  type HubEventBus,
  type HubEventBusEnvelope,
  type HubEventBusListener,
  type HubEventBusMessage,
  type JournalStorage,
  type PgListenClientLike,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgSslMode,
  type PgSslOption,
  type PgTlsOptions,
  type PierHubStorage,
  type PostgresHubEventBusOptions,
  type PostgresStorageOptions,
  type PublishedCatalogSnapshot,
  type RemoteOperationRoute,
  type SessionIsolationMetadata,
  type SessionPermissionLock,
  type SqlExecutor,
  type SqliteStorageOptions,
  type SqlQueryResult,
  type StorageDriver,
} from '../../../apps/daemon/src/storage/index.ts';

export {
  buildServer,
  certificatePin,
  createHubStorage,
  createMemoryHubEventBus,
  createPostgresHubEventBus,
  createPostgresHubStorage,
  createSqliteHubStorage,
  createWebhookEventListener,
  createWebhookHubPolicy,
  isForbiddenWebhookForwardHeader,
  normalizePublicBasePath,
  normalizeWebhookForwardHeaders,
  parseHubEventBusPayload,
  resolvePostgresEventBusChannel,
  validatePostgresSchema,
  DeviceHub,
  DeviceNode,
  DevicesStore,
  PierService,
  enrollWithHub,
  EventStore,
  FederatedService,
  invitationLink,
  joinHub,
  pairWithCode,
  parseRemote,
  ProviderStore,
  remoteSession,
  SendJournal,
};

export type {
  Binding,
  DeviceEnrollInput,
  DeviceEnrollResult,
  DevicePairCodeResult,
  DevicePairRedeemInput,
  DevicesStorage,
  DirectListenSqlExecutor,
  EventStorage,
  EventStoreInput,
  PierEvent,
  HubAuthPolicy,
  HubDatabaseOptions,
  HubEnrollAuthInput,
  HubEnrollAuthResult,
  HubEventBus,
  HubEventBusEnvelope,
  HubEventBusListener,
  HubEventBusMessage,
  HubEventListener,
  HubEventMetadata,
  HubPrincipal,
  HubResourceAction,
  HubResourceAuthContext,
  HubSessionAction,
  HubSessionAuthContext,
  IssuedSessionGrant,
  IssueSessionGrantInput,
  JoinedHub,
  JournalStorage,
  PairedDevice,
  PgListenClientLike,
  PgPoolClientLike,
  PgPoolLike,
  PgSslMode,
  PgSslOption,
  PgTlsOptions,
  PierHubStorage,
  PostgresHubEventBusOptions,
  PostgresStorageOptions,
  PublishedCatalogSnapshot,
  RemoteOperationRoute,
  ServerDependencies,
  SessionGrantSummary,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SessionStatusSummary,
  SessionWaitResult,
  SessionWaitUntil,
  ShareMode,
  SqlExecutor,
  SqliteStorageOptions,
  SqlQueryResult,
  StorageDriver,
  WebhookHubPolicyOptions,
};

export interface CreatePierHubOptions {
  plugins?: readonly PierPlugin[];
  /** Directory storing local hub state (created automatically if it does not exist). */
  stateDir: string;
  /** Optional display name of this Hub (defaults to machine hostname). */
  name?: string;
  /** Optional pluggable Hub storage adapter (defaults to local SQLite unless `databaseUrl` / `database` / `PIER_DATABASE_URL` is configured). */
  storage?: PierHubStorage;
  /** Optional PostgreSQL connection string (`postgres://...`); fails fast on connection/migration error without falling back to SQLite. */
  databaseUrl?: string;
  /** Optional structured PostgreSQL options (SSL, schema, dynamic `password: () => Promise<string>`, or externally managed `pool` / `executor`). */
  database?: HubDatabaseOptions;
  /** Optional custom `HubEventBus` override (defaults to in-memory for SQLite or PG LISTEN/NOTIFY for PostgreSQL). */
  eventBus?: HubEventBus;
  /** Optional local runtime adapters exposed directly by the Hub host (defaults to none). */
  bindings?: Binding[];
  /** Optional project visibility predicate for local bindings (defaults to allow all). */
  visible?: (session: { cwd: string }) => boolean;
  /** Optional public TLS certificate PEM used to compute certificate pins for pairing links. */
  publicCertPem?: Buffer | string;
  /** Optional TLS credentials for terminating HTTPS directly on the embedded Fastify instance. */
  tls?: { key: Buffer; cert: Buffer };
  /** Optional Fastify log level (e.g. 'info', 'warn'); omit to disable structured request logs. */
  logLevel?: string;
  /** Optional path to built Pier Web assets if serving the standalone UI from the same server. */
  webRoot?: string;
  /** Multi-user authentication, per-session authorization, enrollment, CORS, and service token policy. */
  policy?: HubAuthPolicy;
  /**
   * Real-time in-process listener for committed session/turn/tool/message events.
   * Dispatched asynchronously through a bounded FIFO worker pool (default concurrency 8,
   * buffered queue 4096); under sustained backpressure when the queue is full, the oldest
   * unstarted queued event is evicted and logged as a rate-limited overflow warning.
   */
  onEvent?: HubEventListener;
  /** Environment variables used for resolving provider credentials and `PIER_DATABASE_*` (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Optional public base path prefix when deployed behind a subpath reverse proxy (e.g. `'/pier-hub'`). */
  publicBasePath?: string;
  /** Whether to trust `X-Forwarded-Prefix` and `X-Forwarded-Proto` from a reverse proxy (default `false`). */
  trustForwardedPrefix?: boolean;
}

export interface HubDeviceSummary {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastSeen?: string;
  online: boolean;
  maintenance?: import('@ai-pier/core').DeviceMaintenance;
}

export interface PierHubInstance {
  /** Underlying Fastify instance (supports `.listen()`, `.inject()`, custom routes, and `.close()`). */
  readonly app: FastifyInstance;
  readonly hub: DeviceHub;
  readonly service: FederatedService;
  readonly journal: JournalStorage;
  readonly events: EventStorage;
  readonly eventBus: HubEventBus;
  readonly storage: PierHubStorage;
  readonly providers: ProviderStore;
  /** Hub admin master Bearer token persisted in configured storage. */
  readonly masterToken: string;
  /** Stable Hub UUID persisted in configured storage. */
  readonly hubId: string;
  /**
   * Register an additional real-time in-process event listener; returns an unsubscribe callback.
   * Shares the Hub's bounded asynchronous event dispatcher (default concurrency 8, buffered queue
   * 4096; oldest unstarted queued event is evicted under sustained backpressure).
   */
  onEvent(listener: HubEventListener): () => void;
  /** Issue a short one-time pair code (optionally bound to `ownerId`) for headless device onboarding. */
  issuePairCode(options?: { ownerId?: string; origin?: string }): Promise<DevicePairCodeResult>;
  /** Issue a passwordless, short-lived, single-session capability grant directly in-process. */
  issueSessionGrant(
    sessionId: string,
    options?: IssueSessionGrantInput,
  ): Promise<IssuedSessionGrant>;
  /** List active capability grants for a session. */
  listSessionGrants(sessionId: string): Promise<SessionGrantSummary[]>;
  /** Revoke a capability grant immediately. */
  revokeSessionGrant(sessionId: string, grantId: string): Promise<boolean>;
  /** List enrolled devices (optionally filtered by ownerId) with live online status. */
  listDevices(ownerId?: string): Promise<HubDeviceSummary[]>;
  /** Remove offline devices whose `lastSeen` is older than `maxAgeMs`; returns removed device IDs. */
  pruneOfflineDevices(maxAgeMs: number): Promise<string[]>;
  /** Start listening and return the bound origin URL. */
  listen(options?: { host?: string; port?: number }): Promise<string>;
  /** Gracefully shut down the Hub server, WebSocket links, and storage handles. */
  close(): Promise<void>;
}

/** Create and initialize a self-contained, embeddable Pier Hub ready for standalone or multi-user BFF integration. */
export async function createPierHub(options: CreatePierHubOptions): Promise<PierHubInstance> {
  const publicBasePath = normalizePublicBasePath(options.publicBasePath);
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const storage = createHubStorage({
    stateDir: options.stateDir,
    name: options.name,
    storage: options.storage,
    databaseUrl: options.databaseUrl,
    database: options.database,
    env: options.env ?? process.env,
  });
  await storage.init();

  let app: FastifyInstance;
  let hub: DeviceHub;
  let service: FederatedService;
  let providers: ProviderStore;
  const journal = storage.journal;
  const devices = storage.devices;
  const publicPin = options.publicCertPem ? certificatePin(options.publicCertPem) : undefined;
  const listeners = new Set<HubEventListener>();
  if (options.onEvent) listeners.add(options.onEvent);
  let closed = false;

  try {
    providers = new ProviderStore(options.stateDir, options.env ?? process.env);
    hub = new DeviceHub(devices, publicPin);
    service = new FederatedService(
      options.bindings ?? [],
      options.visible ?? (() => true),
      hub,
      journal,
    );
    app = buildServer({
      plugins: options.plugins ?? [],
      service,
      journal,
      storage,
      ...(options.eventBus && { eventBus: options.eventBus }),
      providers,
      hub,
      tls: options.tls,
      logLevel: options.logLevel,
      webRoot: options.webRoot,
      policy: options.policy,
      publicBasePath,
      trustForwardedPrefix: options.trustForwardedPrefix,
      onEvent: async (event, metadata) => {
        for (const listener of [...listeners]) {
          if (closed) break;
          if (!listeners.has(listener)) continue;
          await listener(event, metadata);
        }
      },
    });
  } catch (error) {
    try {
      await storage.close();
    } catch (closeError) {
      console.warn(
        '[pier-hub] failed to close storage after init error:',
        closeError instanceof Error ? closeError.message : String(closeError),
      );
    }
    throw error;
  }

  let closing: Promise<void> | undefined;

  const eventBus = options.eventBus ?? storage.eventBus;
  return {
    app,
    hub,
    service,
    journal,
    events: storage.events,
    eventBus,
    storage,
    providers,
    masterToken: journal.token,
    hubId: devices.id,
    onEvent(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async issuePairCode(pairOptions = {}) {
      const code = await devices.issueInvitation(pairOptions.ownerId);
      const origin = pairOptions.origin?.trim().replace(/\/+$/, '');
      const pinFlag = origin?.startsWith('https:') && publicPin ? ` --pin ${publicPin}` : '';
      return {
        code,
        hubId: devices.id,
        expiresIn: 600,
        ...(origin && {
          command: `pier connect --hub ${origin} --pair ${code}${pinFlag}`,
        }),
      };
    },
    issueSessionGrant(sessionId, grantOptions = {}) {
      return journal.issueSessionGrant(sessionId, grantOptions.mode ?? 'read-only', {
        ttlSeconds: grantOptions.ttlSeconds,
        subject: grantOptions.subject,
      });
    },
    listSessionGrants(sessionId) {
      return journal.listSessionGrants(sessionId);
    },
    revokeSessionGrant(sessionId, grantId) {
      return journal.revokeSessionGrant(sessionId, grantId);
    },
    async listDevices(ownerId) {
      return (await devices.list(ownerId)).map((device) => ({
        id: device.id,
        name: device.name,
        ...(device.ownerId && { ownerId: device.ownerId }),
        ...(device.platform && { platform: device.platform }),
        ...(device.nodeVersion && { nodeVersion: device.nodeVersion }),
        ...(device.lastSeen && { lastSeen: device.lastSeen }),
        online: hub.online(device.id),
        ...(device.maintenance && { maintenance: device.maintenance }),
      }));
    },
    async pruneOfflineDevices(maxAgeMs) {
      return (await devices.pruneOffline(maxAgeMs, (id) => hub.online(id))).map((item) => item.id);
    },
    listen(listenOptions = {}) {
      return app.listen({
        host: listenOptions.host ?? '127.0.0.1',
        port: listenOptions.port ?? 0,
      });
    },
    close() {
      closed = true;
      listeners.clear();
      return (closing ??= (async () => {
        try {
          await app.close();
        } finally {
          await storage.close();
        }
      })());
    },
  };
}

export type PierNodeConnectionState = 'disconnected' | 'connecting' | 'connected' | 'revoked';

const noopLogger: FastifyBaseLogger = {
  level: 'silent',
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
  silent() {},
  child() {
    return noopLogger;
  },
};

export interface CreatePierNodeOptions {
  /** Directory storing SQLite node state (created automatically with 0700 if missing). */
  stateDir: string;
  /** Optional display name of this device (defaults to hostname). */
  name?: string;
  /** Local runtime adapters exposed by this device node. */
  bindings: Binding[];
  /** Optional plugins providing `node()` RPC methods or stream handlers on this device node. */
  plugins?: readonly PierPlugin[];
  /** Optional per-plugin configuration objects keyed by plugin ID for `node()` hooks. */
  pluginConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Optional project visibility predicate (defaults to allow all). */
  visible?: (session: { cwd: string }) => boolean;
  /** Optional environment variables for provider credential lookup. */
  env?: NodeJS.ProcessEnv;
  /** Optional Fastify-compatible logger for observer diagnostics. */
  logger?: FastifyBaseLogger;
}

export interface PierNodeInstance {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly node: DeviceNode;
  readonly service: PierService;
  readonly store: DevicesStore;
  readonly journal: SendJournal;
  readonly providers: ProviderStore;
  /** Current outbound Hub WSS connection state. */
  status(): PierNodeConnectionState;
  /** Subscribe to outbound Hub connection state changes; returns an unsubscribe callback. */
  onStatusChange(listener: (state: PierNodeConnectionState) => void): () => void;
  /** Start observing local sessions and connect if already paired/enrolled. */
  start(): Promise<void>;
  /** Enroll directly with a managed Hub using a host auth token (e.g. desktop app SSO token) and connect. */
  enroll(input: DeviceEnrollInput): Promise<DeviceEnrollResult>;
  /** Pair with a Hub using a short one-time pair code and connect. */
  pairWithCode(input: DevicePairRedeemInput): Promise<{ hubId: string; origin: string }>;
  /** Pair with a Hub using a full `pier://pair?...` invitation link and connect. */
  join(invitation: string): Promise<{ hubId: string; origin: string }>;
  /** Disconnect from the currently paired Hub and clear persisted hub binding. */
  disconnect(): void;
  /** Gracefully close outbound WSS, local observers, adapters, and SQLite handles. */
  close(): Promise<void>;
}

/**
 * Create an embeddable collector node for desktop apps (Electron/Tauri/IDE extensions) to publish local
 * agent sessions to a Pier Hub in-process without spawning or discovering external CLI binaries.
 */
export function createPierNode(options: CreatePierNodeOptions): PierNodeInstance {
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const journal = new SendJournal(options.stateDir);
  const providers = new ProviderStore(options.stateDir, options.env ?? process.env);
  const store = new DevicesStore(options.stateDir, options.name);
  const service = new PierService(options.bindings, options.visible ?? (() => true));
  const events = new EventStore(options.stateDir);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const observer = new NativeObserver(events, service, options.logger ?? noopLogger);
  const node = new DeviceNode(store, service, journal, providers, {
    ...(options.plugins && { plugins: options.plugins }),
    ...(options.pluginConfigs && { pluginConfigs: options.pluginConfigs }),
  });
  node.bindEvents(events, directory);

  let observing = false;
  let closing: Promise<void> | undefined;
  const ensureObserving = () => {
    if (!observing) {
      observing = true;
      observer.start();
    }
  };

  return {
    deviceId: store.id,
    deviceName: store.name,
    node,
    service,
    store,
    journal,
    providers,
    status: () => node.status(),
    onStatusChange: (listener) => node.onStatusChange(listener),
    async start() {
      ensureObserving();
      await node.start();
    },
    async enroll(input) {
      ensureObserving();
      const enrolled = await enrollWithHub(store, input);
      await node.reconnect();
      return enrolled;
    },
    async pairWithCode(input) {
      ensureObserving();
      const paired = await pairWithCode(store, input);
      await node.reconnect();
      return paired;
    },
    async join(invitation) {
      ensureObserving();
      const joined = await joinHub(store, invitation);
      await node.reconnect();
      return joined;
    },
    disconnect() {
      void node.leaveRevoked(true);
    },
    close() {
      return (closing ??= (async () => {
        shutdown.abort();
        try {
          await node.close();
          await observer.close();
          await service.close();
          await providers.close();
        } finally {
          events.close();
          journal.close();
          store.close();
        }
      })());
    },
  };
}
