import { mkdirSync } from 'node:fs';
import { DevicesStore } from '../devices-store.ts';
import { EventStore } from '../event-store.ts';
import { SendJournal } from '../journal.ts';
import { createMemoryHubEventBus } from './event-bus.ts';
import type { EventStorage, EventStoreInput } from './event-types.ts';
import { SqliteSessionSearchIndex } from './session-search-index.ts';
import type { SessionSearchStorage } from './session-search-types.ts';
import { SqliteSessionGroupStorage } from './sqlite-session-groups.ts';
import type { SessionGroupStorage } from './session-groups-types.ts';
import { wrapSqliteUplinks } from './sqlite-uplinks.ts';
import type {
  DevicesStorage,
  DevicesStoreInput,
  JoinedHub,
  JournalStorage,
  JournalStoreInput,
  PierHubStorage,
  SqliteStorageOptions,
} from './types.ts';

const ASYNC_DEVICES_STORAGE = Symbol('ai-pier.async-devices-storage');
const ASYNC_JOURNAL_STORAGE = Symbol('ai-pier.async-journal-storage');
const ASYNC_EVENT_STORAGE = Symbol('ai-pier.async-event-storage');

type TaggedDevicesStorage = DevicesStorage & { readonly [ASYNC_DEVICES_STORAGE]?: true };
type TaggedJournalStorage = JournalStorage & { readonly [ASYNC_JOURNAL_STORAGE]?: true };
type TaggedEventStorage = EventStorage & { readonly [ASYNC_EVENT_STORAGE]?: true };

/**
 * Wrap any synchronous `DevicesStore` (or pass through an existing async `DevicesStorage`)
 * into a strictly-async `DevicesStorage` contract so daemon/hub code never risks unawaited promises.
 */
export function asDevicesStorage(input: DevicesStoreInput): DevicesStorage {
  if ((input as TaggedDevicesStorage)[ASYNC_DEVICES_STORAGE]) {
    return input as DevicesStorage;
  }
  if (!(input instanceof DevicesStore)) {
    return input as DevicesStorage;
  }
  const store = input;
  const wrapped: TaggedDevicesStorage = {
    [ASYNC_DEVICES_STORAGE]: true,
    get id() {
      return store.id;
    },
    get name() {
      return store.name;
    },
    async issueInvitation(ownerId, consoleUrl, endpoint) {
      return store.issueInvitation(ownerId, consoleUrl, endpoint);
    },
    async redeem(code, id, name, token, endpoint) {
      return store.redeem(code, id, name, token, endpoint);
    },
    async enroll(id, name, token, ownerId, endpoint) {
      return store.enroll(id, name, token, ownerId, endpoint);
    },
    async authorized(id, token) {
      return store.authorized(id, token);
    },
    async snapshot(id, sessions, issues) {
      store.snapshot(id, sessions, issues);
    },
    async upsertSession(id, session) {
      return store.upsertSession(id, session);
    },
    async setMaintenance(id, value) {
      store.setMaintenance(id, value);
    },
    async updateMetadata(id, meta) {
      store.updateMetadata(id, meta);
    },
    async setLastVerifiedPin(id, pin, origin) {
      store.setLastVerifiedPin(id, pin, origin);
    },
    async pruneOffline(maxAgeMs, isOnline) {
      return store.pruneOffline(maxAgeMs, isOnline);
    },
    async list(ownerId) {
      return store.list(ownerId);
    },
    async get(id) {
      return store.get(id);
    },
    async hasSessionRecord(deviceId, sessionId, cwd) {
      return store.hasSessionRecord(deviceId, sessionId, cwd);
    },
    async listMeta() {
      return store.listMeta();
    },
    cacheRevision() {
      return store.cacheRevision();
    },
    peekOwner(id) {
      return store.peekOwner(id);
    },
    async rename(id, label) {
      return store.rename(id, label);
    },
    async revoke(id) {
      return store.revoke(id);
    },
    async operationRoute(id) {
      return store.operationRoute(id);
    },
    async registerOperation(id, device, session, kind, payload, options) {
      store.registerOperation(id, device, session, kind, payload, options);
    },
    async settleOperationRoute(id, device, session, outcome) {
      return store.settleOperationRoute(id, device, session, outcome);
    },
    async joined() {
      return store.joined();
    },
    async beginPair(origin, id, code, pin) {
      return store.beginPair(origin, id, code, pin);
    },
    async clearRejectedPair(pending) {
      store.clearRejectedPair(pending);
    },
    async join(hub) {
      store.join(hub);
    },
    async eventCursor(hubId, epoch, initial) {
      return store.eventCursor(hubId, epoch, initial);
    },
    async saveEventCursor(hubId, epoch, cursor) {
      store.saveEventCursor(hubId, epoch, cursor);
    },
    async leave() {
      store.leave();
    },
    ...wrapSqliteUplinks(store),
    ...(store.onJoinChange && {
      onJoinChange: (listener: (joined: JoinedHub | undefined) => void) =>
        store.onJoinChange!(listener),
    }),
    async ping() {
      return store.ping();
    },
    async close() {
      store.close();
    },
  };
  return wrapped;
}

/**
 * Wrap any synchronous `SendJournal` (or pass through an existing async `JournalStorage`)
 * into a strictly-async `JournalStorage` contract.
 */
export function asJournalStorage(input: JournalStoreInput): JournalStorage {
  if ((input as TaggedJournalStorage)[ASYNC_JOURNAL_STORAGE]) {
    return input as JournalStorage;
  }
  if (!(input instanceof SendJournal)) {
    return input as JournalStorage;
  }
  const journal = input;
  const wrapped: TaggedJournalStorage = {
    [ASYNC_JOURNAL_STORAGE]: true,
    sessionCredentials: journal.sessionCredentials,
    sessionQueue: journal.sessionQueue,
    readCursors: journal.readCursors,
    pluginState: journal.pluginState,
    webSessions: journal.webSessions,
    get token() {
      return journal.token;
    },
    get directory() {
      return journal.directory;
    },
    async readSetting(key) {
      return journal.readSetting(key);
    },
    async updateSetting(key, update) {
      return journal.updateSetting(key, update);
    },
    async generatedPassword() {
      return journal.generatedPassword();
    },
    sessionMcp(source, servers) {
      return journal.sessionMcp(source, servers);
    },
    sessionProviders(source) {
      return journal.sessionProviders(source);
    },
    async runtimeBindings() {
      return journal.runtimeBindings();
    },
    async applyRuntimeBinding(mutation) {
      return journal.applyRuntimeBinding(mutation);
    },
    setActiveOperationProbe(probe) {
      journal.setActiveOperationProbe(probe);
    },
    async savePendingOperationSecurity(requestId, meta) {
      journal.savePendingOperationSecurity(requestId, meta);
    },
    async applyPendingOperationSecurity(requestId, sessionId, options) {
      return journal.applyPendingOperationSecurity(requestId, sessionId, options);
    },
    async clearPendingOperationSecurity(requestId) {
      return journal.clearPendingOperationSecurity?.(requestId) ?? false;
    },
    async reconcileOperation(requestId, outcome, options) {
      return journal.reconcileOperation(requestId, outcome, options);
    },
    async releaseTransientClaim(requestId, claimToken) {
      return journal.releaseTransientClaim(requestId, claimToken);
    },
    async listPendingSessionCreated() {
      return journal.listPendingSessionCreated();
    },
    async clearPendingSessionCreated(requestId) {
      journal.clearPendingSessionCreated(requestId);
    },
    onPendingSessionCreated(listener) {
      return journal.onPendingSessionCreated(listener);
    },
    onOperationReconciled(listener) {
      return journal.onOperationReconciled(listener);
    },
    async rememberSessionPermissionMode(sessionId, mode, options) {
      return journal.rememberSessionPermissionMode(sessionId, mode, options);
    },
    async sessionPermissionMode(sessionId) {
      return journal.sessionPermissionMode(sessionId);
    },
    async sessionPermissionPreference(sessionId) {
      return journal.sessionPermissionPreference(sessionId);
    },
    async lockSessionPermissionMode(sessionId, maxPermissionMode) {
      return journal.lockSessionPermissionMode(sessionId, maxPermissionMode);
    },
    async sessionPermissionLock(sessionId) {
      return journal.sessionPermissionLock(sessionId);
    },
    async allSessionPermissionLocks() {
      return journal.allSessionPermissionLocks();
    },
    async setSessionIsolation(sessionId, meta) {
      return journal.setSessionIsolation(sessionId, meta);
    },
    async sessionIsolation(sessionId) {
      return journal.sessionIsolation(sessionId);
    },
    async allSessionIsolations() {
      return journal.allSessionIsolations();
    },
    async setSessionTitle(sessionId, title) {
      return journal.setSessionTitle(sessionId, title);
    },
    async sessionTitle(sessionId) {
      return journal.sessionTitle(sessionId);
    },
    async allSessionTitles() {
      return journal.allSessionTitles();
    },
    async setSessionArchived(sessionId, archived, scope) {
      return journal.setSessionArchived(sessionId, archived, scope);
    },
    async isSessionArchived(sessionId, scope) {
      return journal.isSessionArchived(sessionId, scope);
    },
    async archivedSessionIds(scope) {
      return journal.archivedSessionIds(scope);
    },
    async issueAccessLink() {
      return journal.issueAccessLink();
    },
    async redeemAccessLink(invite) {
      return journal.redeemAccessLink(invite);
    },
    async issueBrowserGrant() {
      return journal.issueBrowserGrant();
    },
    async hasBrowserGrant(grant) {
      return journal.hasBrowserGrant(grant);
    },
    async consumeBrowserGrant(grant) {
      return journal.consumeBrowserGrant(grant);
    },
    async passwordVerifier() {
      return journal.passwordVerifier();
    },
    async takePasswordAttempt() {
      journal.takePasswordAttempt();
    },
    async issuePasswordSession(verifier) {
      return journal.issuePasswordSession(verifier);
    },
    async hasPasswordSession(token) {
      return journal.hasPasswordSession(token);
    },
    async consumePasswordSession(token) {
      return journal.consumePasswordSession(token);
    },
    async createSessionShare(sessionId, mode, verifier, expiresAtMs) {
      return journal.createSessionShare(sessionId, mode, verifier, expiresAtMs);
    },
    async listSessionShares(sessionId) {
      return journal.listSessionShares(sessionId);
    },
    async getSessionShare(shareId) {
      return journal.getSessionShare(shareId);
    },
    async updateSessionSharePassword(sessionId, shareId, verifier) {
      return journal.updateSessionSharePassword(sessionId, shareId, verifier);
    },
    async revokeSessionShare(sessionId, shareId) {
      return journal.revokeSessionShare(sessionId, shareId);
    },
    async issueShareSession(shareId, expectedVerifier) {
      return journal.issueShareSession(shareId, expectedVerifier);
    },
    async resolveShareSession(token) {
      return journal.resolveShareSession(token);
    },
    async issueSessionGrant(sessionId, mode, options) {
      return journal.issueSessionGrant(sessionId, mode, options);
    },
    async resolveSessionGrant(token) {
      return journal.resolveSessionGrant(token);
    },
    async listSessionGrants(sessionId) {
      return journal.listSessionGrants(sessionId);
    },
    async revokeSessionGrant(sessionId, grantId) {
      return journal.revokeSessionGrant(sessionId, grantId);
    },
    dispatch(session, text, id, send, scope) {
      return journal.dispatch(session, text, id, send, scope);
    },
    async hasActiveSend(session) {
      return journal.hasActiveSend(session);
    },
    async hasOperation(requestId) {
      return journal.hasOperation(requestId);
    },
    async operation(requestId, authorize) {
      return journal.operationAsync(requestId, authorize);
    },
    attentionDismissals: async (scope) => journal.attentionDismissals(scope),
    attentionDismissalState: async (scope) => journal.attentionDismissalState(scope),
    dismissAttention: async (items, scope) => journal.dismissAttention(items, scope),
    dismissAttentionState: async (items, scope) => journal.dismissAttentionState(items, scope),
    restoreAttention: async (sessionIds, scope) => journal.restoreAttention(sessionIds, scope),
    restoreAttentionState: async (sessionIds, scope) =>
      journal.restoreAttentionState(sessionIds, scope),
    ping: async () => journal.ping(),
    close: async () => {
      journal.close();
    },
  };
  return wrapped;
}

/**
 * Wrap any synchronous `EventStore` (or pass through an existing async `EventStorage`)
 * into a strictly-async `EventStorage` contract.
 */
export function asEventStorage(input: EventStoreInput): EventStorage {
  if ((input as TaggedEventStorage)[ASYNC_EVENT_STORAGE]) {
    return input as EventStorage;
  }
  if (!(input instanceof EventStore)) {
    return input as EventStorage;
  }
  const store = input;
  const wrapped: TaggedEventStorage = {
    [ASYNC_EVENT_STORAGE]: true,
    get epoch() {
      return store.epoch;
    },
    subscribe(listener) {
      return store.subscribe(listener);
    },
    subscribeDirectoryChanges(listener) {
      return store.subscribeDirectoryChanges(listener);
    },
    async appendDeviceEvents(device, epoch, rows, ownerId) {
      return store.appendDeviceEvents(device, epoch, rows, ownerId);
    },
    stopStreams() {
      store.stopStreams();
    },
    async stream(session, request, update) {
      store.stream(session, request, update);
    },
    async brokerCursor(epoch) {
      return store.brokerCursor(epoch);
    },
    async advanceBrokerCursor(epoch, seq) {
      return store.advanceBrokerCursor(epoch, seq);
    },
    async applyBrokerStream(epoch, seq, session, request, update) {
      return store.applyBrokerStream(epoch, seq, session, request, update);
    },
    async trackedScope(id) {
      return store.trackedScope(id);
    },
    async observedActivityState(id) {
      return store.observedActivityState(id);
    },
    async notifySessionCapabilities(session) {
      store.notifySessionCapabilities(session);
    },
    requestCatalog: async () => store.requestCatalog(),
    catalogWork: async () => store.catalogWork(),
    catalogNeedsScan: async () => store.catalogNeedsScan(),
    directoryRevision: async () => store.directoryRevision(),
    catalogMeta: async () => store.catalogMeta(),
    catalogAfter: async (revision) => store.catalogAfter(revision),
    catalogChangesSince: async (sinceRevision, limit, options) =>
      store.catalogChangesSince(sinceRevision, limit, options),
    sourceHealth: async () => store.sourceHealth(),
    clearTransientRestartIssues: async () => store.clearTransientRestartIssues(),
    pendingPage: async (request) => store.pendingPage(request),
    pendingSummary: async () => store.pendingSummary(),
    pendingBackgroundSources: async () => store.pendingBackgroundSources(),
    notifyDirectoryChange: async () => store.notifyDirectoryChange(),
    nativeText: async (session, sample) => {
      store.nativeText(session, sample);
    },
    readLive: async (id) => store.readLive(id),
    read: (id, load) => store.read(id, load),
    overlay: async (detail) => store.overlay(detail),
    alignSourceAgents: async (sources) => store.alignSourceAgents(sources),
    publishPluginEvent: async (pluginId, body) => store.publishPluginEvent(pluginId, body),
    publishCoreEvent: async (body) => store.publishCoreEvent(body),
    queueNative: async (id, fact) => {
      store.queueNative(id, fact);
    },
    queueHistory: async (id, turnId) => {
      store.queueHistory(id, turnId);
    },
    historyWork: async (id) => store.historyWork(id),
    publishHints: async (hints) => {
      store.publishHints(hints);
    },
    deviceCatalog: async (deviceId, previous, current, sync) => {
      store.deviceCatalog(deviceId, previous, current, sync);
    },
    removeDevice: async (deviceId, sessions, ownerId) => {
      store.removeDevice(deviceId, sessions, ownerId);
    },
    configureSessionPublicationPolicy(visible, expectedGeneration) {
      store.configureSessionPublicationPolicy?.(visible, expectedGeneration);
    },
    publishNative: async () => {
      store.publishNative();
    },
    catalog: async (list, visible, agents, scan) => {
      store.catalog(list, visible, agents, scan);
    },
    upsertCatalogSession: async (session) => {
      store.upsertCatalogSession(session);
    },
    known: async (id) => store.known(id),
    pending: async () => store.pending(),
    detail: async (detail, history, work) => {
      store.detail(detail, history, work);
    },
    bounds: async () => store.bounds(),
    replay: async (after, sessionId) => store.replay(after, sessionId),
    page: async (after, sessionId) => store.page(after, sessionId),
    lastCompletedTimestamps: async () => store.lastCompletedTimestamps(),
    completedTurnsSince: async (sinceIso) => store.completedTurnsSince(sinceIso),
    withCollectorLock: (fn) => store.withCollectorLock(fn),
    ping: async () => store.ping(),
    close: async () => {
      store.close();
    },
  };
  return wrapped;
}

/**
 * Create the default zero-config local SQLite Hub storage backend (`devices.sqlite` + `pier.sqlite` + `events.sqlite`),
 * keeping 100% file layout, schema, WAL checkpointing, and upgrade compatibility.
 */
export function createSqliteHubStorage(options: SqliteStorageOptions): PierHubStorage {
  let rawDevices: DevicesStore | undefined;
  let rawJournal: SendJournal | undefined;
  let rawEvents: EventStore | undefined;
  let rawSessionSearch: SqliteSessionSearchIndex | undefined;
  let rawSessionGroups: SqliteSessionGroupStorage | undefined;
  let devicesAdapter: DevicesStorage | undefined;
  let journalAdapter: JournalStorage | undefined;
  let eventsAdapter: EventStorage | undefined;
  const eventBus = createMemoryHubEventBus();
  let closed = false;

  const lazyProxy = <T extends object>(getter: () => T | undefined): T =>
    new Proxy({} as T, {
      get(_target, prop) {
        const target = getter();
        if (!target) {
          throw new Error('SqliteHubStorage has not been initialized; call await storage.init()');
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  const devicesProxy = lazyProxy(() => devicesAdapter);
  const journalProxy = lazyProxy(() => journalAdapter);
  const eventsProxy = lazyProxy(() => eventsAdapter);
  const sessionSearchProxy = lazyProxy<SessionSearchStorage>(() => rawSessionSearch);
  const sessionGroupsProxy = lazyProxy<SessionGroupStorage>(() => rawSessionGroups);

  return {
    driver: 'sqlite',
    devices: devicesProxy,
    journal: journalProxy,
    events: eventsProxy,
    eventBus,
    sessionSearch: sessionSearchProxy,
    sessionGroups: sessionGroupsProxy,
    async init() {
      if (closed) {
        throw new Error('Cannot initialize SqliteHubStorage after close()');
      }
      if (rawDevices && rawJournal && rawEvents) return;
      mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
      const journal = new SendJournal(options.stateDir);
      let devices: DevicesStore | undefined;
      let events: EventStore | undefined;
      let sessionSearch: SqliteSessionSearchIndex | undefined;
      let sessionGroups: SqliteSessionGroupStorage | undefined;
      try {
        devices = new DevicesStore(options.stateDir, options.name);
        events = new EventStore(options.stateDir);
        sessionSearch = new SqliteSessionSearchIndex(options.stateDir);
        sessionGroups = new SqliteSessionGroupStorage(options.stateDir);
        await sessionGroups.init();
        await eventBus.init();
        rawJournal = journal;
        rawDevices = devices;
        rawEvents = events;
        rawSessionSearch = sessionSearch;
        rawSessionGroups = sessionGroups;
        journalAdapter = asJournalStorage(journal);
        devicesAdapter = asDevicesStorage(devices);
        eventsAdapter = asEventStorage(events);
      } catch (error) {
        await sessionGroups?.close();
        await sessionSearch?.close();
        events?.close();
        devices?.close();
        journal.close();
        throw error;
      }
    },
    async ping() {
      if (closed || !rawDevices || !rawJournal || !rawEvents) return false;
      return (
        rawDevices.ping() &&
        rawJournal.ping() &&
        rawEvents.ping() &&
        (await eventBus.ping()) &&
        (rawSessionGroups ? await rawSessionGroups.ping() : true)
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      const errors: unknown[] = [];
      for (const step of [
        () => eventBus.close(),
        () => rawSessionGroups?.close(),
        () => rawSessionSearch?.close(),
        () => rawEvents?.close(),
        () => rawJournal?.close(),
        () => rawDevices?.close(),
      ]) {
        try {
          await step();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw errors[0];
    },
  };
}
