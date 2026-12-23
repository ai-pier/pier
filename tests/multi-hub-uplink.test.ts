import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type AutoUpdateStatus,
  type NativeSession,
  type PermissionMode,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import type { AutoUpdateScheduler } from '../apps/daemon/src/auto-update-scheduler.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PostgresDevicesStorage } from '../apps/daemon/src/storage/postgres-devices.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import {
  canonicalizeWorkspacePath,
  isWorkspaceAllowedByPolicy,
} from '../apps/daemon/src/uplink-policy.ts';

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(35);
  }
  throw new Error('Timeout waiting for: ' + label);
}

class UplinkMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly sentLog: Array<{ nativeId: string; text: string }> = [];
  readonly forkedLog: Array<{ source: string; target: string; settings?: ReplySettings }> = [];
  readonly modes: PermissionMode[] = [
    { id: 'read-only', label: 'Read Only', description: 'Inspect only' },
    { id: 'ask', label: 'Ask', description: 'Prompt before writes', isDefault: true },
    { id: 'auto', label: 'Auto', description: 'Auto-approve safe edits' },
    { id: 'full-access', label: 'Full Access', description: 'Unrestricted' },
  ];

  seed(nativeId: string, cwd: string, title: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  }

  async list() {
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string) {
    const session = this.sessions.get(nativeId);
    if (!session) throw new PierError('session_not_found', '会话不存在。', 404);
    return session;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    const now = session.updatedAt;
    return {
      session,
      messages: [
        { id: 'u1', turnId: 't1', role: 'user' as const, text: session.title, at: now },
        {
          id: 'a1',
          turnId: 't1',
          role: 'assistant' as const,
          text: `Reply for ${nativeId}`,
          at: now,
        },
      ],
      turns: [{ id: 't1', status: 'completed' as const }],
      access: { mode: 'reply' as const },
      interruptibleTurnId: 'turn-live-1',
    };
  }

  async permissionModes() {
    return this.modes;
  }

  async setPermissionMode(_nativeId: string, mode: string) {
    return { permissionMode: mode };
  }

  async create(cwd: string, text: string) {
    const nativeId = `created-${randomUUID().slice(0, 8)}`;
    this.seed(nativeId, cwd, text || 'Created');
    return { nativeId, turnId: 't-create' };
  }

  async send(nativeId: string, text: string) {
    await this.lookup(nativeId);
    this.sentLog.push({ nativeId, text });
    return { nativeId, turnId: 't-send' };
  }

  async fork(nativeId: string, options?: { text?: string; settings?: ReplySettings }) {
    const source = await this.lookup(nativeId);
    const target = `fork-${randomUUID().slice(0, 8)}`;
    this.seed(target, source.cwd, `Fork of ${source.title}`);
    this.forkedLog.push({ source: nativeId, target, settings: options?.settings });
    return { nativeId: target, turnId: 't-fork' };
  }

  async interrupt() {}
  async inspectApprovals() {
    return [];
  }
  async decideApproval() {}
}

function makeFakeAutoUpdateScheduler(): AutoUpdateScheduler {
  const status: AutoUpdateStatus = {
    enabled: false,
    mode: 'countdown',
    checkIntervalMin: 60,
    idleGraceSec: 120,
    countdownSec: 60,
    includeExtensions: false,
    lastCheckedAt: null,
    lastKnownLatest: '9.9.9',
    pendingExtensions: [],
    phase: 'update_available',
    scheduledApplyAt: null,
    snoozedUntil: null,
    lastAttemptAt: null,
    lastUpgradedAt: null,
    lastUpgradedVersion: null,
    lastConsumedUpgradeKey: null,
    lastError: null,
    pausedUntil: null,
    skippedVersions: [],
    currentVersion: '0.16.15',
    eligible: true,
    ineligibleReason: null,
    ineligibleMessage: null,
    canSelfRestart: true,
    hasUpdate: true,
    expectedReturnSec: 15,
  };
  return {
    start() {},
    stop() {},
    close() {},
    notifyActivity() {},
    notifyMaintenancePhase() {},
    getStatus: async () => status,
    checkNow: async () => status,
    deferUpdate: async () => status,
    prepareApply: async () => ({
      applied: false,
      reason: 'up_to_date',
      status,
    }),
    isUpdatingForRestart: () => false,
    isRestartFreezeActive: () => false,
  } as unknown as AutoUpdateScheduler;
}

const dummyNodePlugin: PierPlugin = {
  protocolVersion: 1,
  id: 'echo-probe',
  name: 'Echo Probe',
  version: '1.0.0',
  node(host) {
    host.registerMethod('ping', async () => ({ pong: true }));
  },
};

test(
  'Multi-Hub Uplink E2E: preserves local Hub + child nodes, prevents cascade, enforces all policies/workspaces/switches, and covers CLI',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-multi-hub-uplink-'));
    const appDir = join(root, 'app');
    const app2Dir = join(root, 'app2');
    const secretDir = join(root, 'secret');
    const childDir = join(root, 'child-ws');
    for (const dir of [appDir, app2Dir, secretDir, childDir]) mkdirSync(dir, { recursive: true });
    // Real symlinks for P1-3 escape/bypass regression tests:
    // (a) symlink planted inside allowed workspace pointing to secretDir
    const escapeLinkDir = join(appDir, 'escape-link');
    symlinkSync(secretDir, escapeLinkDir, 'dir');
    // (b) external symlink pointing into excluded secretDir
    const aliasToSecretDir = join(root, 'alias-to-secret');
    symlinkSync(secretDir, aliasToSecretDir, 'dir');
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1. Central Hub (upstream reporting target)
    const centralDir = join(root, 'central');
    const centralJournal = new SendJournal(centralDir);
    const centralDevices = new DevicesStore(centralDir, 'Central Hub');
    const centralHub = new DeviceHub(centralDevices);
    const centralService = new FederatedService([], () => true, centralHub, centralJournal);
    const centralServer = buildServer({
      service: centralService,
      journal: centralJournal,
      hub: centralHub,
      providers: new ProviderStore(centralDir, {}),
    });
    const centralUrl = await centralServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => centralServer.close());
    const centralClient = new PierClient({ baseUrl: centralUrl, token: centralJournal.token });

    // 2. Local personal Hub (keeps role:'hub', owns a personal child node, and connects uplink to Central Hub)
    const localDir = join(root, 'local');
    const localJournal = new SendJournal(localDir);
    const localDevices = new DevicesStore(localDir, 'Personal Laptop Hub');
    const localHub = new DeviceHub(localDevices);
    const localAdapter = new UplinkMockAdapter();
    localAdapter.seed('sess-app', appDir, 'App Session');
    localAdapter.seed('sess-app2', app2Dir, 'App2 Sibling Session');
    localAdapter.seed('sess-secret', secretDir, 'Secret Session');
    localAdapter.seed('sess-sym-escape', escapeLinkDir, 'Symlink Escape Session');
    localAdapter.seed('sess-sym-secret', aliasToSecretDir, 'Symlink Alias Secret Session');
    const localService = new FederatedService(
      [{ adapter: localAdapter, source: 'local-src' }],
      () => true,
      localHub,
      localJournal,
    );
    const localNode = new DeviceNode(localDevices, localService, localJournal);
    const localServer = buildServer({
      service: localService,
      journal: localJournal,
      hub: localHub,
      node: localNode,
      providers: new ProviderStore(localDir, {}),
      plugins: [dummyNodePlugin],
      autoUpdateScheduler: makeFakeAutoUpdateScheduler(),
    });
    const localUrl = await localServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => localServer.close());
    const localClient = new PierClient({ baseUrl: localUrl, token: localJournal.token });

    // 3. Personal child node attached to Local Hub (must NEVER cascade to Central Hub)
    const childStateDir = join(root, 'child');
    const childJournal = new SendJournal(childStateDir);
    const childDevices = new DevicesStore(childStateDir, 'Personal Child Node');
    const childHub = new DeviceHub(childDevices);
    const childAdapter = new UplinkMockAdapter();
    childAdapter.seed('sess-child', childDir, 'Child Private Session');
    const childService = new FederatedService(
      [{ adapter: childAdapter, source: 'child-src' }],
      () => true,
      childHub,
      childJournal,
    );
    const childNode = new DeviceNode(childDevices, childService, childJournal);
    const childServer = buildServer({
      service: childService,
      journal: childJournal,
      hub: childHub,
      node: childNode,
      providers: new ProviderStore(childStateDir, {}),
    });
    const childUrl = await childServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => childServer.close());
    const childClient = new PierClient({ baseUrl: childUrl, token: childJournal.token });

    // Pair childNode -> localHub
    const localPair = await localClient.createDevicePairCode({ origin: localUrl });
    await childClient.pairDeviceWithCode({ origin: localUrl, code: localPair.code });
    await until(() => localHub.online(childDevices.id), 'child node online on local hub');

    // Confirm localHub sees both its own sessions and child's session
    await until(async () => {
      const list = await localClient.list();
      return (
        list.sessions.some((s) => s.nativeId === 'sess-app') &&
        list.sessions.some((s) => s.nativeId === 'sess-child')
      );
    }, 'local hub lists local + child sessions');

    // Pair localHub -> centralHub as an Uplink (default read_only_fork, with consoleUrl)
    const centralPair = await centralClient.createDevicePairCode({
      origin: centralUrl,
      consoleUrl: 'https://console.example.test/workspace',
    });
    assert.equal(centralPair.consoleUrl, 'https://console.example.test/workspace');

    const uplink = await localClient.pairUplink({
      origin: centralUrl,
      code: centralPair.code,
      name: 'Team Central',
    });
    assert.equal(uplink.hubId, centralDevices.id);
    assert.equal(uplink.deviceId, localDevices.id);
    assert.equal(uplink.consoleUrl, 'https://console.example.test/workspace');
    assert.equal(uplink.policy.access, 'read_only_fork');
    assert.equal(uplink.policy.allowPlugins, false);
    assert.equal(uplink.policy.allowAutoUpdate, false);
    assert.equal('token' in (uplink as unknown as Record<string, unknown>), false);

    await until(() => centralHub.online(localDevices.id), 'uplink online on central hub');
    await until(async () => {
      const list = await localClient.listUplinks();
      return list[0]?.connection === 'connected';
    }, 'uplink connection reported connected');

    // Verify localHub keeps role:'hub', childNode stays online, and daemon/status exposes uplinks safely
    const localStatus = await localClient.daemonStatus();
    assert.equal(localStatus.role, 'hub');
    assert.equal(localStatus.paired, false);
    assert.equal(localStatus.onlineDeviceCount, 1);
    assert.equal(localStatus.uplinks?.length, 1);
    assert.equal(localStatus.uplinks?.[0]?.id, uplink.id);
    assert.equal(localStatus.uplinks?.[0]?.connection, 'connected');
    assert.equal(JSON.stringify(localStatus).includes('"token"'), false);

    const localDevicesInfo = await localClient.devices();
    assert.equal(localDevicesInfo.role, 'hub');
    assert.equal(localDevicesInfo.devices.length, 1);
    assert.equal(localDevicesInfo.uplinks?.length, 1);
    assert.equal(JSON.stringify(localDevicesInfo).includes('"token"'), false);

    // Verify centralHub receives ONLY localHub's local sessions, NEVER childNode's sessions
    let centralSessions = (await centralClient.list()).sessions;
    await until(async () => {
      centralSessions = (await centralClient.list()).sessions;
      return centralSessions.some((s) => s.nativeId === 'sess-app');
    }, 'central hub synced local sessions');
    assert.equal(
      centralSessions.some((s) => s.nativeId === 'sess-child'),
      false,
      'child node sessions must never cascade through uplink',
    );

    const appSession = centralSessions.find((s) => s.nativeId === 'sess-app')!;
    const app2Session = centralSessions.find((s) => s.nativeId === 'sess-app2')!;
    const secretSession = centralSessions.find((s) => s.nativeId === 'sess-secret')!;
    const symEscapeSession = centralSessions.find((s) => s.nativeId === 'sess-sym-escape')!;
    const symSecretSession = centralSessions.find((s) => s.nativeId === 'sess-sym-secret')!;
    assert.ok(appSession && app2Session && secretSession && symEscapeSession && symSecretSession);

    // --- Test `read_only_fork` policy enforcement ---
    // 1. Read allowed
    const readRes = await centralClient.read(appSession.id);
    assert.equal(readRes.session.nativeId, 'sess-app');

    // 2. Read-only fork allowed & forces read-only permission lock
    const roFork = await centralClient.fork(appSession.id, randomUUID(), {
      text: 'Summarize safely',
    });
    assert.ok(roFork.sessionId);
    const lastFork = localAdapter.forkedLog.at(-1)!;
    assert.equal(lastFork.settings?.permissionMode, 'read-only');

    // 3. Non-read-only fork rejected (403 uplink_policy_denied)
    await assert.rejects(
      () =>
        centralClient.fork(appSession.id, randomUUID(), {
          text: 'Try escalate',
          settings: { permissionMode: 'auto' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () =>
        centralClient.fork(appSession.id, randomUUID(), {
          text: 'Try max escalate',
          maxPermissionMode: 'full-access',
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );

    // 4. Write RPCs rejected (send / create / interrupt / decision / setPermissionMode)
    await assert.rejects(
      () => centralClient.send(appSession.id, 'blocked send', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () =>
        centralClient.createWorkspaceSession({
          deviceId: localDevices.id,
          agent: 'codex',
          cwd: appDir,
          text: 'blocked create',
          requestId: randomUUID(),
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.interrupt(appSession.id, 'turn-live-1', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.decide(appSession.id, 'appr-1', 'accept', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.setSessionPermissionMode(appSession.id, 'auto'),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );

    // 5. Auto-update disabled by default: capability is NOT advertised AND status/check/apply all 403
    assert.equal(centralHub.supportsAutoUpdateRpc(localDevices.id), false);
    await assert.rejects(
      () => centralHub.call(localDevices.id, 'autoUpdate.status', {}),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralHub.call(localDevices.id, 'autoUpdate.check', {}),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralHub.call(localDevices.id, 'autoUpdate.apply', { force: false }),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'uplink_policy_denied',
    );

    // Enabling allowAutoUpdate on a non-catalog_only uplink advertises capability & allows status
    await localClient.updateUplink(uplink.id, { policy: { allowAutoUpdate: true } });
    await until(
      async () =>
        centralHub.online(localDevices.id) &&
        centralHub.supportsAutoUpdateRpc(localDevices.id) &&
        (await localClient.listUplinks())[0]?.connection === 'connected',
      'uplink reconnected with allowAutoUpdate=true',
    );
    const auStatus = await centralClient.deviceAutoUpdateStatus(localDevices.id);
    assert.equal(auStatus.currentVersion, '0.16.15');

    // Revert allowAutoUpdate=false before continuing
    await localClient.updateUplink(uplink.id, { policy: { allowAutoUpdate: false } });
    await until(
      async () =>
        centralHub.online(localDevices.id) &&
        !centralHub.supportsAutoUpdateRpc(localDevices.id) &&
        (await localClient.listUplinks())[0]?.connection === 'connected',
      'uplink reconnected with allowAutoUpdate=false',
    );

    // 6. Plugins not advertised and raw plugin.call RPC rejected with 403 uplink_policy_denied
    assert.deepEqual(centralHub.devicePlugins(localDevices.id), []);
    await assert.rejects(
      () =>
        centralHub.call(localDevices.id, 'plugin.call', {
          pluginId: 'echo-probe',
          callerPluginId: 'echo-probe',
          method: 'ping',
        }),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'uplink_policy_denied',
    );

    // --- Test `catalog_only` policy (even with allowAutoUpdate: true, catalog_only blocks autoUpdate) ---
    await localClient.updateUplink(uplink.id, {
      policy: { access: 'catalog_only', allowAutoUpdate: true },
    });
    await until(
      async () =>
        centralHub.online(localDevices.id) &&
        (await localClient.listUplinks())[0]?.connection === 'connected',
      'uplink reconnected in catalog_only',
    );
    assert.equal(centralHub.supportsAutoUpdateRpc(localDevices.id), false);
    await assert.rejects(
      () => centralHub.call(localDevices.id, 'autoUpdate.status', {}),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.read(appSession.id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.fork(appSession.id, randomUUID(), { text: 'blocked' }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.send(appSession.id, 'blocked', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );

    // --- Test `allowedWorkspaces` (/app must NOT match /app2, AND symlink escape inside /app must be blocked) ---
    await localClient.updateUplink(uplink.id, {
      policy: { access: 'full', allowedWorkspaces: [appDir], allowAutoUpdate: false },
    });
    await until(async () => {
      const list = (await centralClient.list()).sessions;
      return (
        list.some((s) => s.nativeId === 'sess-app') &&
        !list.some((s) => s.nativeId === 'sess-app2') &&
        !list.some((s) => s.nativeId === 'sess-secret') &&
        !list.some((s) => s.nativeId === 'sess-sym-escape') &&
        !list.some((s) => s.nativeId === 'sess-sym-secret')
      );
    }, 'central catalog filtered to allowedWorkspaces=[appDir] without /app2 or symlink escape');

    // Direct RPC to app2, secret, and symlink-escape inside appDir must fail with 403 uplink_policy_denied
    const localApp2Id = app2Session.id.slice(`device.${localDevices.id}.`.length);
    const directApp2Id = remoteSession(localDevices.id, localApp2Id);
    await assert.rejects(
      () => centralClient.read(directApp2Id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.send(directApp2Id, 'sneak', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.read(secretSession.id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.read(symEscapeSession.id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    // Allowed workspace send succeeds in `full` mode
    const sentReceipt = await centralClient.send(appSession.id, 'allowed in full', randomUUID());
    assert.equal(sentReceipt.turnId, 't-send');
    assert.ok(localAdapter.sentLog.some((item) => item.nativeId === 'sess-app'));

    // --- Test `excludedWorkspaces` (both direct secretDir and external symlink aliasToSecretDir blocked) ---
    await localClient.updateUplink(uplink.id, {
      policy: { access: 'read_only_fork', allowedWorkspaces: [], excludedWorkspaces: [secretDir] },
    });
    await until(async () => {
      const list = (await centralClient.list()).sessions;
      return (
        list.some((s) => s.nativeId === 'sess-app') &&
        list.some((s) => s.nativeId === 'sess-app2') &&
        !list.some((s) => s.nativeId === 'sess-secret') &&
        !list.some((s) => s.nativeId === 'sess-sym-escape') &&
        !list.some((s) => s.nativeId === 'sess-sym-secret')
      );
    }, 'central catalog honors excludedWorkspaces including symlinks');
    await assert.rejects(
      () => centralClient.read(secretSession.id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );
    await assert.rejects(
      () => centralClient.read(symSecretSession.id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'uplink_policy_denied',
    );

    // Non-existent nested path beneath symlink still canonicalizes through nearest existing ancestor
    const futureNestedEscape = join(escapeLinkDir, 'future-sub', 'deep');
    assert.equal(
      canonicalizeWorkspacePath(futureNestedEscape),
      join(canonicalizeWorkspacePath(secretDir), 'future-sub', 'deep'),
    );
    assert.equal(
      isWorkspaceAllowedByPolicy(futureNestedEscape, {
        access: 'full',
        allowedWorkspaces: [appDir],
      }),
      false,
    );
    assert.equal(
      isWorkspaceAllowedByPolicy(join(aliasToSecretDir, 'not-created-yet'), {
        access: 'full',
        excludedWorkspaces: [secretDir],
      }),
      false,
    );

    // --- Test re-pair keeps stable deviceId (no ghost device) ---
    const centralPair2 = await centralClient.createDevicePairCode({ origin: centralUrl });
    const rePaired = await localClient.pairUplink({
      origin: centralUrl,
      code: centralPair2.code,
    });
    assert.equal(rePaired.id, uplink.id);
    assert.equal(rePaired.deviceId, localDevices.id);
    assert.equal((await centralDevices.list()).length, 1);

    // --- Test pause / resume / delete ---
    await localClient.updateUplink(uplink.id, { enabled: false });
    await until(() => !centralHub.online(localDevices.id), 'paused uplink disconnects immediately');
    const pausedList = await localClient.listUplinks();
    assert.equal(pausedList[0]?.enabled, false);
    assert.equal(pausedList[0]?.connection, 'disconnected');

    await localClient.updateUplink(uplink.id, { enabled: true });
    await until(() => centralHub.online(localDevices.id), 'resumed uplink reconnects');

    await localClient.deleteUplink(uplink.id);
    await until(() => !centralHub.online(localDevices.id), 'deleted uplink disconnects');
    assert.equal((await localClient.listUplinks()).length, 0);

    // --- Test CLI `pier uplink add / list / update / remove` ---
    const cliOutputs: unknown[] = [];
    const runCli = async (argv: string[]) => {
      cliOutputs.length = 0;
      const program = createCoreCliProgram({
        config: configuration({ PIER_STATE_DIR: localDir }),
        client: () => localClient,
        output: (val) => cliOutputs.push(val),
        exitOverride: true,
      });
      await program.parseAsync(['node', 'pier', ...argv]);
      return cliOutputs.at(-1);
    };

    const centralPairCli = await centralClient.createDevicePairCode({ origin: centralUrl });
    const cliAdded = (await runCli([
      'uplink',
      'add',
      '--hub',
      centralUrl,
      '--pair',
      centralPairCli.code,
      '--name',
      'CLI Uplink',
      '--access',
      'read_only_fork',
      '--exclude-workspace',
      secretDir,
    ])) as { id: string; name?: string; policy: { access: string; excludedWorkspaces?: string[] } };
    assert.ok(cliAdded.id);
    assert.equal(cliAdded.name, 'CLI Uplink');
    assert.equal(cliAdded.policy.access, 'read_only_fork');
    assert.deepEqual(cliAdded.policy.excludedWorkspaces, [secretDir]);

    const cliListed = (await runCli(['uplink', 'list'])) as Array<{ id: string }>;
    assert.equal(cliListed.length, 1);
    assert.equal(cliListed[0]?.id, cliAdded.id);

    const cliUpdated = (await runCli([
      'uplink',
      'update',
      cliAdded.id,
      '--access',
      'catalog_only',
      '--clear-workspaces',
      '--allow-auto-update',
      'true',
      '--allow-plugins',
      'false',
      '--disable',
    ])) as {
      enabled: boolean;
      policy: { access: string; allowAutoUpdate?: boolean; excludedWorkspaces?: string[] };
    };
    assert.equal(cliUpdated.enabled, false);
    assert.equal(cliUpdated.policy.access, 'catalog_only');
    assert.equal(cliUpdated.policy.allowAutoUpdate, true);
    assert.equal(cliUpdated.policy.excludedWorkspaces, undefined);

    const cliRemoved = (await runCli(['uplink', 'remove', cliAdded.id])) as { ok: boolean };
    assert.equal(cliRemoved.ok, true);
    assert.equal((await localClient.listUplinks()).length, 0);

    // Verify `pier connect --keep-local-hub` option is registered on the live CLI tree
    const connectProgram = createCoreCliProgram({
      config: configuration({ PIER_STATE_DIR: localDir }),
      client: () => localClient,
      output: () => {},
      exitOverride: true,
    });
    const connectCmd = connectProgram.commands.find((c) => c.name() === 'connect');
    assert.ok(connectCmd);
    assert.ok(connectCmd.options.some((o) => o.long === '--keep-local-hub'));
    assert.ok(connectCmd.options.some((o) => o.long === '--access'));
  },
);

test('PostgreSQL storage symmetry: migration v12 creates hub_uplinks and supports full CRUD + cursor persistence', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());

  const executor: SqlExecutor = {
    async query(sql, params) {
      const res = await db.query(sql, params ? [...params] : undefined);
      return {
        rows: res.rows as never[],
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
  };
  const runner: PgRunner = {
    query: executor.query,
    async transaction(fn) {
      await db.exec('BEGIN');
      try {
        const result = await fn(executor);
        await db.exec('COMMIT');
        return result;
      } catch (error) {
        await db.exec('ROLLBACK');
        throw error;
      }
    },
    async withAdvisoryLock(_key, fn) {
      return { acquired: true, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {},
  };

  const applied = await runPostgresMigrations(
    (fn) => runner.transaction(fn),
    'public',
    POSTGRES_MIGRATIONS,
  );
  assert.ok(applied.includes(12), 'migration 12 (hub_uplinks) should be applied');

  const tables = postgresTables('public');
  const storage = new PostgresDevicesStorage(runner, tables, 'PG Host');
  await storage.init();

  const hubId = randomUUID();
  const created = await storage.upsertUplink({
    hubId,
    origin: 'https://central-pg.example.test',
    token: 'secret-device-token',
    name: 'PG Central',
    consoleUrl: 'https://console-pg.example.test/dashboard',
    policy: { access: 'read_only_fork', allowedWorkspaces: ['/srv/project'] },
  });
  assert.equal(created.deviceId, storage.id);
  assert.equal(created.consoleUrl, 'https://console-pg.example.test/dashboard');
  assert.equal(created.policy.access, 'read_only_fork');

  // Re-upsert preserves stable id and deviceId
  const refreshed = await storage.upsertUplink({
    hubId,
    origin: 'https://central-pg.example.test',
    token: 'rotated-token',
    policy: { access: 'full' },
  });
  assert.equal(refreshed.id, created.id);
  assert.equal(refreshed.deviceId, created.deviceId);
  assert.equal(refreshed.token, 'rotated-token');
  assert.equal(refreshed.policy.access, 'full');

  // Cursor persistence
  assert.equal(await storage.uplinkEventCursor(created.id, 'epoch-1', 10), 10);
  await storage.saveUplinkEventCursor(created.id, 'epoch-1', 42);
  assert.equal(await storage.uplinkEventCursor(created.id, 'epoch-1', 10), 42);

  // Update & delete
  const updated = await storage.updateUplink(created.id, { enabled: false, name: 'Paused PG' });
  assert.equal(updated.enabled, false);
  assert.equal(updated.name, 'Paused PG');
  assert.equal((await storage.listUplinks()).length, 1);

  assert.equal(await storage.deleteUplink(created.id), true);
  assert.equal((await storage.listUplinks()).length, 0);
  assert.equal(await storage.joined(), undefined);
});
