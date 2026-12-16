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

export {
  buildServer,
  certificatePin,
  createWebhookEventListener,
  createWebhookHubPolicy,
  isForbiddenWebhookForwardHeader,
  normalizePublicBasePath,
  normalizeWebhookForwardHeaders,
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
  PierEvent,
  HubAuthPolicy,
  HubEnrollAuthInput,
  HubEnrollAuthResult,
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
  PairedDevice,
  ServerDependencies,
  SessionGrantSummary,
  SessionStatusSummary,
  SessionWaitResult,
  SessionWaitUntil,
  ShareMode,
  WebhookHubPolicyOptions,
};

export interface CreatePierHubOptions {
  plugins?: readonly PierPlugin[];
  /** Directory storing SQLite hub state (created automatically if it does not exist). */
  stateDir: string;
  /** Optional display name of this Hub (defaults to machine hostname). */
  name?: string;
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
  /** Real-time in-process listener fired for every committed session/turn/tool/message event. */
  onEvent?: HubEventListener;
  /** Environment variables used for resolving provider credentials (defaults to process.env). */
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
}

export interface PierHubInstance {
  /** Underlying Fastify instance (supports `.listen()`, `.inject()`, custom routes, and `.close()`). */
  readonly app: FastifyInstance;
  readonly hub: DeviceHub;
  readonly service: FederatedService;
  readonly journal: SendJournal;
  readonly providers: ProviderStore;
  /** Hub admin master Bearer token stored in `stateDir`. */
  readonly masterToken: string;
  /** Stable Hub UUID. */
  readonly hubId: string;
  /** Register an additional real-time in-process event listener; returns an unsubscribe callback. */
  onEvent(listener: HubEventListener): () => void;
  /** Issue a short one-time pair code (optionally bound to `ownerId`) for headless device onboarding. */
  issuePairCode(options?: { ownerId?: string; origin?: string }): DevicePairCodeResult;
  /** Issue a passwordless, short-lived, single-session capability grant directly in-process. */
  issueSessionGrant(sessionId: string, options?: IssueSessionGrantInput): IssuedSessionGrant;
  /** List active capability grants for a session. */
  listSessionGrants(sessionId: string): SessionGrantSummary[];
  /** Revoke a capability grant immediately. */
  revokeSessionGrant(sessionId: string, grantId: string): boolean;
  /** List enrolled devices (optionally filtered by ownerId) with live online status. */
  listDevices(ownerId?: string): HubDeviceSummary[];
  /** Remove offline devices whose `lastSeen` is older than `maxAgeMs`; returns removed device IDs. */
  pruneOfflineDevices(maxAgeMs: number): string[];
  /** Start listening and return the bound origin URL. */
  listen(options?: { host?: string; port?: number }): Promise<string>;
  /** Gracefully shut down the Hub server, WebSocket links, and SQLite handles. */
  close(): Promise<void>;
}

/** Create a self-contained, embeddable Pier Hub ready for standalone or multi-user BFF integration. */
export function createPierHub(options: CreatePierHubOptions): PierHubInstance {
  const publicBasePath = normalizePublicBasePath(options.publicBasePath);
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const journal = new SendJournal(options.stateDir);
  const providers = new ProviderStore(options.stateDir, options.env ?? process.env);
  const devices = new DevicesStore(options.stateDir, options.name);
  const publicPin = options.publicCertPem ? certificatePin(options.publicCertPem) : undefined;
  const hub = new DeviceHub(devices, publicPin);
  const service = new FederatedService(
    options.bindings ?? [],
    options.visible ?? (() => true),
    hub,
    journal,
  );
  const listeners = new Set<HubEventListener>();
  if (options.onEvent) listeners.add(options.onEvent);

  const app = buildServer({
    plugins: options.plugins ?? [],
    service,
    journal,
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
        await listener(event, metadata);
      }
    },
  });

  let closing: Promise<void> | undefined;

  return {
    app,
    hub,
    service,
    journal,
    providers,
    masterToken: journal.token,
    hubId: devices.id,
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    issuePairCode(pairOptions = {}) {
      const code = devices.issueInvitation(pairOptions.ownerId);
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
    listDevices(ownerId) {
      return devices.list(ownerId).map((device) => ({
        id: device.id,
        name: device.name,
        ...(device.ownerId && { ownerId: device.ownerId }),
        ...(device.platform && { platform: device.platform }),
        ...(device.nodeVersion && { nodeVersion: device.nodeVersion }),
        ...(device.lastSeen && { lastSeen: device.lastSeen }),
        online: hub.online(device.id),
      }));
    },
    pruneOfflineDevices(maxAgeMs) {
      return devices.pruneOffline(maxAgeMs, (id) => hub.online(id)).map((item) => item.id);
    },
    listen(listenOptions = {}) {
      return app.listen({
        host: listenOptions.host ?? '127.0.0.1',
        port: listenOptions.port ?? 0,
      });
    },
    close() {
      return (closing ??= (async () => {
        listeners.clear();
        await app.close();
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
      node.leaveRevoked(true);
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
