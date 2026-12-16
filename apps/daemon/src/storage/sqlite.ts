import { mkdirSync } from 'node:fs';
import { DevicesStore } from '../devices-store.ts';
import { SendJournal } from '../journal.ts';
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

type TaggedDevicesStorage = DevicesStorage & { readonly [ASYNC_DEVICES_STORAGE]?: true };
type TaggedJournalStorage = JournalStorage & { readonly [ASYNC_JOURNAL_STORAGE]?: true };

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
    async issueInvitation(ownerId) {
      return store.issueInvitation(ownerId);
    },
    async redeem(code, id, name, token) {
      return store.redeem(code, id, name, token);
    },
    async enroll(id, name, token, ownerId) {
      return store.enroll(id, name, token, ownerId);
    },
    async authorized(id, token) {
      return store.authorized(id, token);
    },
    async snapshot(id, sessions, issues) {
      store.snapshot(id, sessions, issues);
    },
    async updateMetadata(id, meta) {
      store.updateMetadata(id, meta);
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
    async rename(id, label) {
      return store.rename(id, label);
    },
    async revoke(id) {
      return store.revoke(id);
    },
    async operationRoute(id) {
      return store.operationRoute(id);
    },
    async registerOperation(id, device, session, kind, payload) {
      store.registerOperation(id, device, session, kind, payload);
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
    get token() {
      return journal.token;
    },
    get directory() {
      return journal.directory;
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
    async rememberSessionPermissionMode(sessionId, mode) {
      journal.rememberSessionPermissionMode(sessionId, mode);
    },
    async sessionPermissionMode(sessionId) {
      return journal.sessionPermissionMode(sessionId);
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
    async hasOperation(requestId) {
      return journal.hasOperation(requestId);
    },
    async operation(requestId, authorize) {
      return journal.operationAsync(requestId, authorize);
    },
    async attentionDismissals(scope) {
      return journal.attentionDismissals(scope);
    },
    async dismissAttention(items, scope) {
      return journal.dismissAttention(items, scope);
    },
    async restoreAttention(sessionIds, scope) {
      return journal.restoreAttention(sessionIds, scope);
    },
    async ping() {
      return journal.ping();
    },
    async close() {
      journal.close();
    },
  };
  return wrapped;
}

/**
 * Create the default zero-config local SQLite Hub storage backend (`devices.sqlite` + `journal.sqlite`),
 * keeping 100% file layout, schema, WAL checkpointing, and upgrade compatibility.
 */
export function createSqliteHubStorage(options: SqliteStorageOptions): PierHubStorage {
  let rawDevices: DevicesStore | undefined;
  let rawJournal: SendJournal | undefined;
  let devicesAdapter: DevicesStorage | undefined;
  let journalAdapter: JournalStorage | undefined;
  let closed = false;

  const requireDevices = (): DevicesStorage => {
    if (!devicesAdapter) {
      throw new Error('SqliteHubStorage has not been initialized; call await storage.init()');
    }
    return devicesAdapter;
  };
  const requireJournal = (): JournalStorage => {
    if (!journalAdapter) {
      throw new Error('SqliteHubStorage has not been initialized; call await storage.init()');
    }
    return journalAdapter;
  };

  const devicesProxy = new Proxy({} as DevicesStorage, {
    get(_target, prop) {
      const target = requireDevices();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const journalProxy = new Proxy({} as JournalStorage, {
    get(_target, prop) {
      const target = requireJournal();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return {
    driver: 'sqlite',
    devices: devicesProxy,
    journal: journalProxy,
    async init() {
      if (closed) {
        throw new Error('Cannot initialize SqliteHubStorage after close()');
      }
      if (rawDevices && rawJournal) return;
      mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
      const journal = new SendJournal(options.stateDir);
      try {
        const devices = new DevicesStore(options.stateDir, options.name);
        rawJournal = journal;
        rawDevices = devices;
        journalAdapter = asJournalStorage(journal);
        devicesAdapter = asDevicesStorage(devices);
      } catch (error) {
        journal.close();
        throw error;
      }
    },
    async ping() {
      if (closed || !rawDevices || !rawJournal) return false;
      return rawDevices.ping() && rawJournal.ping();
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        rawJournal?.close();
      } finally {
        rawDevices?.close();
      }
    },
  };
}
