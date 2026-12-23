import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type DeviceAutoUpdateApplyResponse,
  type DeviceAutoUpdateResponse,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  createAutoUpdateScheduler,
  type AutoUpdateApplyPlan,
  type AutoUpdateScheduler,
} from '../apps/daemon/src/auto-update-scheduler.ts';
import { patchAutoUpdateConfig } from '../apps/daemon/src/auto-update-config.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { until } from './fixtures/wait.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
type DaemonWebSocket = Parameters<typeof connection>[0];
const { WebSocket } = daemonRequire('ws') as {
  WebSocket: new (url: string, opts?: { headers?: Record<string, string> }) => DaemonWebSocket;
};

function createMockAdapter(cwd: string, initialState: 'idle' | 'running' = 'idle') {
  let state: 'idle' | 'running' = initialState;
  const session: NativeSession = {
    nativeId: 'native-au-1',
    title: 'AutoUpdate Test Session',
    cwd,
    updatedAt: '2026-12-23T00:00:00.000Z',
    activity: { state },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [{ ...session, activity: { state } }];
    },
    async lookup(id) {
      if (id !== session.nativeId) throw new PierError('not_found', '会话不存在。', 404);
      return { ...session, activity: { state } };
    },
    async read(id) {
      const found = await this.lookup(id);
      return {
        session: found,
        messages: [],
        access: { mode: 'reply' as const },
        canConfigureReply: true,
      };
    },
    async create() {
      return { nativeId: session.nativeId };
    },
    async send(id) {
      return { nativeId: id };
    },
  };
  return {
    adapter,
    setState(next: 'idle' | 'running') {
      state = next;
    },
  };
}

function createPrivateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(path, 0o700);
  return path;
}

function createFakeNpmEntry(dir: string): string {
  const entry = join(dir, 'global', 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'cli.js');
  mkdirSync(join(dir, 'global', 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon'), {
    recursive: true,
  });
  writeFileSync(entry, '// fake managed cli entry\n');
  return entry;
}

function createControlledScheduler(options: {
  stateDir: string;
  currentVersion: string;
  latestVersion: string | null;
  pendingExtensions?: AutoUpdateApplyPlan['pendingExtensions'];
  entryScript: string;
  canSelfRestart: boolean;
  isBusy: () => boolean;
  onTrigger: (plan: AutoUpdateApplyPlan) => void;
}): AutoUpdateScheduler {
  return createAutoUpdateScheduler({
    stateDir: options.stateDir,
    currentVersion: options.currentVersion,
    env: {},
    entryScript: options.entryScript,
    getSelfRestart: () => ({
      canSelfRestart: options.canSelfRestart,
      entryScript: options.entryScript,
    }),
    isControlLockHeld: async () => false,
    listLocalSessions: async (): Promise<readonly Session[]> => [
      {
        id: 'codex.000000000000000000000001.s1',
        nativeId: 's1',
        agent: 'codex',
        title: 'Task',
        cwd: options.stateDir,
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: options.isBusy() ? 'running' : 'idle' },
      },
    ],
    checkUpdatesImpl: async () => {
      const pending = [...(options.pendingExtensions ?? [])];
      const cliAvailable =
        Boolean(options.latestVersion) && options.latestVersion !== options.currentVersion;
      return {
        checkedAt: new Date().toISOString(),
        cliLatest: cliAvailable ? options.latestVersion : null,
        cliUpdateAvailable: cliAvailable,
        pendingExtensions: pending,
        hasUpdate: cliAvailable || pending.length > 0,
        errors: [],
      };
    },
    triggerUpgrade: async (plan) => {
      options.onTrigger(plan);
    },
  });
}

async function pairAndStartNode(options: {
  hubUrl: string;
  hubStore: DevicesStore;
  hub: DeviceHub;
  nodeDir: string;
  nodeName: string;
  ownerId?: string;
  currentVersion: string;
  latestVersion: string | null;
  pendingExtensions?: AutoUpdateApplyPlan['pendingExtensions'];
  canSelfRestart?: boolean;
  isBusy?: () => boolean;
  onTrigger?: (plan: AutoUpdateApplyPlan) => void;
}) {
  const entryScript = createFakeNpmEntry(options.nodeDir);
  const journal = new SendJournal(options.nodeDir);
  const store = new DevicesStore(options.nodeDir, options.nodeName);
  const nodeHub = new DeviceHub(store);
  const mock = createMockAdapter(options.nodeDir);
  const service = new FederatedService(
    [{ adapter: mock.adapter, source: join(options.nodeDir, 'src') }],
    () => true,
    nodeHub,
    journal,
  );
  const node = new DeviceNode(store, service, journal);
  const scheduler = createControlledScheduler({
    stateDir: options.nodeDir,
    currentVersion: options.currentVersion,
    latestVersion: options.latestVersion,
    pendingExtensions: options.pendingExtensions,
    entryScript,
    canSelfRestart: options.canSelfRestart ?? true,
    isBusy: options.isBusy ?? (() => false),
    onTrigger: options.onTrigger ?? (() => {}),
  });
  const server = buildServer({
    service,
    journal,
    hub: nodeHub,
    node,
    version: options.currentVersion,
    canSelfRestart: options.canSelfRestart ?? true,
    triggerRestart: async () => {},
    autoUpdateScheduler: scheduler,
  });
  await server.listen({ host: '127.0.0.1', port: 0 });

  const code = await options.hubStore.issueInvitation(options.ownerId);
  const token = randomUUID();
  await options.hubStore.redeem(code, store.id, options.nodeName, token);
  store.join({
    id: options.hubStore.id,
    origin: options.hubUrl,
    token,
  });
  await node.start();
  await until(() => options.hub.online(store.id), `node ${options.nodeName} online`);

  return {
    deviceId: store.id,
    deviceName: options.nodeName,
    node,
    server,
    scheduler,
    close: async () => {
      await node.close();
      await server.close();
    },
  };
}

test('federated Hub <-> Node auto-update status, check, apply (idle gate + force + ineligible), and local Hub self', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fed-au-'));
  const hubDir = createPrivateDir(join(root, 'hub'));
  const nodeADir = createPrivateDir(join(root, 'node-a'));
  const nodeBDir = createPrivateDir(join(root, 'node-b'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubEntry = createFakeNpmEntry(hubDir);
  const hubTriggered: AutoUpdateApplyPlan[] = [];
  const hubScheduler = createControlledScheduler({
    stateDir: hubDir,
    currentVersion: '0.16.14',
    latestVersion: '0.16.15',
    entryScript: hubEntry,
    canSelfRestart: true,
    isBusy: () => false,
    onTrigger: (plan) => hubTriggered.push(plan),
  });

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer user-a-token') {
        return { id: 'user-a', role: 'user' };
      }
      if (req.headers.authorization === 'Bearer user-b-token') {
        return { id: 'user-b', role: 'user' };
      }
      return undefined;
    },
  };

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Central Hub');
  const hub = new DeviceHub(hubStore);
  const hubAdapter = createMockAdapter(hubDir);
  const hubService = new FederatedService(
    [{ adapter: hubAdapter.adapter, source: join(hubDir, 'src') }],
    () => true,
    hub,
    hubJournal,
  );
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    hub,
    policy,
    version: '0.16.14',
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: hubScheduler,
  });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => hubServer.close());

  // Configure nodeA to idle mode to verify remote idle-gated 409 daemon_busy + force override
  patchAutoUpdateConfig(nodeADir, { mode: 'idle' });
  let nodeABusy = true;
  const nodeATriggered: AutoUpdateApplyPlan[] = [];
  const nodeA = await pairAndStartNode({
    hubUrl,
    hubStore,
    hub,
    nodeDir: nodeADir,
    nodeName: 'MacBook Pro',
    ownerId: 'user-a',
    currentVersion: '0.16.14',
    latestVersion: '0.16.15',
    canSelfRestart: true,
    isBusy: () => nodeABusy,
    onTrigger: (plan) => nodeATriggered.push(plan),
  });
  t.after(() => nodeA.close());

  const nodeB = await pairAndStartNode({
    hubUrl,
    hubStore,
    hub,
    nodeDir: nodeBDir,
    nodeName: 'Foreground Workstation',
    currentVersion: '0.16.14',
    latestVersion: '0.16.15',
    canSelfRestart: false,
  });
  t.after(() => nodeB.close());

  const adminClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
  const userAClient = new PierClient({ baseUrl: hubUrl, token: 'user-a-token' });
  const userBClient = new PierClient({ baseUrl: hubUrl, token: 'user-b-token' });

  // 1. Remote status via Hub HTTP
  const initialStatus: DeviceAutoUpdateResponse = await adminClient.deviceAutoUpdateStatus(
    nodeA.deviceId,
  );
  assert.equal(initialStatus.deviceId, nodeA.deviceId);
  assert.equal(initialStatus.deviceName, 'MacBook Pro');
  assert.equal(initialStatus.version, '0.16.14');
  assert.equal(initialStatus.currentVersion, '0.16.14');
  assert.equal(initialStatus.eligible, true);
  assert.equal(initialStatus.canSelfRestart, true);
  assert.equal(initialStatus.hasUpdate, false);
  assert.equal('entryScript' in (initialStatus as unknown as Record<string, unknown>), false);

  // 2. Remote check via Hub HTTP
  const checkedStatus = await adminClient.checkDeviceAutoUpdate(nodeA.deviceId);
  assert.equal(checkedStatus.deviceId, nodeA.deviceId);
  assert.equal(checkedStatus.deviceName, 'MacBook Pro');
  assert.equal(checkedStatus.hasUpdate, true);
  assert.equal(checkedStatus.lastKnownLatest, '0.16.15');
  assert.equal(checkedStatus.phase, 'update_available');

  // 3. Strict request body validation rejects unknown fields
  const badApplyRes = await fetch(
    `${hubUrl}/api/devices/${encodeURIComponent(nodeA.deviceId)}/auto-update/apply`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hubJournal.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ force: false, extraField: true }),
    },
  );
  assert.equal(badApplyRes.status, 400);

  // 4. Remote apply with force=false respects remote busy session gate -> 409 daemon_busy
  await assert.rejects(
    () => adminClient.applyDeviceAutoUpdate(nodeA.deviceId, { force: false }),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'daemon_busy');
      return true;
    },
  );
  assert.equal(nodeATriggered.length, 0);

  // 5. Remote apply with force=true overrides busy gate and schedules upgrade (HTTP 202)
  const applyRawRes = await fetch(
    `${hubUrl}/api/devices/${encodeURIComponent(nodeA.deviceId)}/auto-update/apply`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hubJournal.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ force: true }),
    },
  );
  assert.equal(applyRawRes.status, 202);
  const applyBody = (await applyRawRes.json()) as DeviceAutoUpdateApplyResponse;
  assert.equal(applyBody.deviceId, nodeA.deviceId);
  assert.equal(applyBody.deviceName, 'MacBook Pro');
  assert.equal(applyBody.version, '0.16.14');
  assert.equal(applyBody.updating, true);
  if (applyBody.updating) {
    assert.equal(applyBody.targetVersion, '0.16.15');
  }
  await until(() => nodeATriggered.length === 1, 'nodeA upgrade triggered');
  assert.equal(nodeATriggered[0]!.targetVersion, '0.16.15');

  // 6. Remote ineligible node refuses even force=true -> 409 not_managed_daemon
  await assert.rejects(
    () => adminClient.applyDeviceAutoUpdate(nodeB.deviceId, { force: true }),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'not_managed_daemon');
      return true;
    },
  );

  // 7. Local Hub self via localDeviceId: non-admin user strictly 403, admin succeeds on status & check
  for (const call of [
    () => userAClient.deviceAutoUpdateStatus(hubStore.id),
    () => userAClient.checkDeviceAutoUpdate(hubStore.id),
    () => userAClient.applyDeviceAutoUpdate(hubStore.id, { force: false }),
  ]) {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'forbidden');
      return true;
    });
  }

  const hubSelfStatus = await adminClient.deviceAutoUpdateStatus(hubStore.id);
  assert.equal(hubSelfStatus.deviceId, hubStore.id);
  assert.equal(hubSelfStatus.deviceName, 'Central Hub');
  assert.equal(hubSelfStatus.version, '0.16.14');
  const hubSelfChecked = await adminClient.checkDeviceAutoUpdate(hubStore.id);
  assert.equal(hubSelfChecked.hasUpdate, true);
  assert.equal(hubSelfChecked.lastKnownLatest, '0.16.15');

  // 8. Multi-tenant ACL: owner user-a allowed (status + check + idle apply on own node),
  //    other tenant user-b strictly 403, unknown 404
  const ownerNodeDir = createPrivateDir(join(root, 'node-owner'));
  const ownerTriggered: AutoUpdateApplyPlan[] = [];
  const ownerNode = await pairAndStartNode({
    hubUrl,
    hubStore,
    hub,
    nodeDir: ownerNodeDir,
    nodeName: 'User A Laptop',
    ownerId: 'user-a',
    currentVersion: '0.16.14',
    latestVersion: '0.16.15',
    canSelfRestart: true,
    isBusy: () => false,
    onTrigger: (plan) => ownerTriggered.push(plan),
  });
  t.after(() => ownerNode.close());

  const ownerStatus = await userAClient.deviceAutoUpdateStatus(ownerNode.deviceId);
  assert.equal(ownerStatus.deviceId, ownerNode.deviceId);
  assert.equal(ownerStatus.deviceName, 'User A Laptop');
  const ownerCheck = await userAClient.checkDeviceAutoUpdate(ownerNode.deviceId);
  assert.equal(ownerCheck.deviceId, ownerNode.deviceId);
  assert.equal(ownerCheck.hasUpdate, true);
  const ownerApply = await userAClient.applyDeviceAutoUpdate(ownerNode.deviceId, { force: false });
  assert.equal(ownerApply.deviceId, ownerNode.deviceId);
  assert.equal(ownerApply.updating, true);
  await until(() => ownerTriggered.length === 1, 'owner node upgrade triggered');

  for (const call of [
    () => userBClient.deviceAutoUpdateStatus(nodeA.deviceId),
    () => userBClient.checkDeviceAutoUpdate(nodeA.deviceId),
    () => userBClient.applyDeviceAutoUpdate(nodeA.deviceId, { force: false }),
  ]) {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'device_access_denied');
      return true;
    });
  }

  const unknownId = randomUUID();
  await assert.rejects(
    () => adminClient.deviceAutoUpdateStatus(unknownId),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 404);
      assert.equal(error.code, 'device_not_found');
      return true;
    },
  );
  await assert.rejects(
    () => userAClient.deviceAutoUpdateStatus(unknownId),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 404);
      assert.equal(error.code, 'device_not_found');
      return true;
    },
  );

  // Unauthenticated request -> 401
  const unauthRes = await fetch(
    `${hubUrl}/api/devices/${encodeURIComponent(nodeA.deviceId)}/auto-update`,
  );
  assert.equal(unauthRes.status, 401);

  // External share grant -> 403 share_scope_denied
  const sessions = await adminClient.list();
  const hubSessionId = sessions.sessions[0]!.id;
  const grant = await adminClient.issueSessionGrant(hubSessionId, { mode: 'read-only' });
  const shareRes = await fetch(
    `${hubUrl}/api/devices/${encodeURIComponent(nodeA.deviceId)}/auto-update`,
    { headers: { Authorization: `Bearer ${grant.token}` } },
  );
  assert.equal(shareRes.status, 403);
  const shareBody = (await shareRes.json()) as { error?: { code?: string } };
  assert.equal(shareBody.error?.code, 'share_scope_denied');

  // 9. Admin triggers local Hub self apply last (puts Hub into updating-for-restart handoff window)
  const hubSelfApplied = await adminClient.applyDeviceAutoUpdate(hubStore.id, { force: false });
  assert.equal(hubSelfApplied.deviceId, hubStore.id);
  assert.equal(hubSelfApplied.updating, true);
  await until(() => hubTriggered.length === 1, 'hub self upgrade triggered');
});

test('offline device (409), legacy node without autoUpdateRpc (409), node without scheduler (409), and malformed payload (502)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fed-au-compat-'));
  const hubDir = createPrivateDir(join(root, 'hub'));
  const nodeDir = createPrivateDir(join(root, 'node-online'));
  const rawNodeDir = createPrivateDir(join(root, 'node-no-sched'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Compat Hub');
  const hub = new DeviceHub(hubStore);
  const hubAdapter = createMockAdapter(hubDir);
  const hubService = new FederatedService(
    [{ adapter: hubAdapter.adapter, source: join(hubDir, 'src') }],
    () => true,
    hub,
    hubJournal,
  );
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    hub,
    version: '0.16.15',
  });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => hubServer.close());

  const adminClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

  // 1. Online node disconnects -> 409 device_offline
  const pairableNode = await pairAndStartNode({
    hubUrl,
    hubStore,
    hub,
    nodeDir,
    nodeName: 'Transient Node',
    currentVersion: '0.16.14',
    latestVersion: '0.16.15',
  });
  await pairableNode.close();
  await until(() => !hub.online(pairableNode.deviceId), 'transient node offline');

  for (const call of [
    () => adminClient.deviceAutoUpdateStatus(pairableNode.deviceId),
    () => adminClient.checkDeviceAutoUpdate(pairableNode.deviceId),
    () => adminClient.applyDeviceAutoUpdate(pairableNode.deviceId),
  ]) {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'device_offline');
      return true;
    });
  }

  // 2. Legacy node without autoUpdateRpc capability (e.g. <= 0.16.14) -> 409 device_auto_update_unsupported
  const legacyDeviceId = randomUUID();
  const legacyToken = randomUUID();
  const legacyCode = await hubStore.issueInvitation();
  await hubStore.redeem(legacyCode, legacyDeviceId, 'Legacy 0.16.14 Node', legacyToken);
  const wsUrl = hubUrl.replace(/^http:/, 'ws:') + '/api/device-link';
  const legacySocket = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${legacyToken}`, 'X-Pier-Device': legacyDeviceId },
  });
  t.after(() => legacySocket.close());
  await new Promise<void>((resolve, reject) => {
    legacySocket.once('error', reject);
    legacySocket.once('open', () => {
      const legacyRpc = connection(legacySocket);
      legacyRpc.onRequest('identity', async () => ({
        deviceId: legacyDeviceId,
        hubId: hubStore.id,
        version: 1,
        capabilities: { sendPermissionPolicy: true },
      }));
      legacyRpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
      legacyRpc.listen();
      resolve();
    });
  });
  await until(() => hub.online(legacyDeviceId), 'legacy node online');

  await assert.rejects(
    () => adminClient.deviceAutoUpdateStatus(legacyDeviceId),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'device_auto_update_unsupported');
      return true;
    },
  );

  // 3. Real DeviceNode created WITHOUT autoUpdateScheduler: handshake omits autoUpdateRpc,
  //    AND direct RPC autoUpdate.status returns 409 auto_update_unsupported
  const noSchedStore = new DevicesStore(rawNodeDir, 'NoScheduler Node');
  const noSchedJournal = new SendJournal(rawNodeDir);
  const noSchedEvents = new EventStore(rawNodeDir);
  noSchedEvents.catalog({ sessions: [], issues: [] }, () => true, ['codex'], {
    mode: 'indexed',
    request: 1,
  });
  const noSchedAdapter = createMockAdapter(rawNodeDir);
  const noSchedService = new PierService(
    [{ adapter: noSchedAdapter.adapter, source: join(rawNodeDir, 'src') }],
    () => true,
  );
  const noSchedDir = new SessionDirectory(
    noSchedEvents,
    noSchedService,
    new AbortController().signal,
  );
  const noSchedNode = new DeviceNode(noSchedStore, noSchedService, noSchedJournal);
  noSchedNode.bindEvents(noSchedEvents, noSchedDir);
  const noSchedCode = await hubStore.issueInvitation();
  const noSchedToken = randomUUID();
  await hubStore.redeem(noSchedCode, noSchedStore.id, 'NoScheduler Node', noSchedToken);
  noSchedStore.join({ id: hubStore.id, origin: hubUrl, token: noSchedToken });
  await noSchedNode.start();
  t.after(async () => {
    await noSchedNode.close();
    noSchedEvents.close();
  });
  await until(() => hub.online(noSchedStore.id), 'no-scheduler node online');
  assert.equal(hub.supportsAutoUpdateRpc(noSchedStore.id), false);
  await assert.rejects(
    () => hub.call(noSchedStore.id, 'autoUpdate.status', {}),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'auto_update_unsupported');
      return true;
    },
  );

  // 4. Malformed / leaking payload from a misbehaving node is rejected strictly with 502 invalid_device_response
  const badDeviceId = randomUUID();
  const badToken = randomUUID();
  const badCode = await hubStore.issueInvitation();
  await hubStore.redeem(badCode, badDeviceId, 'Malformed Node', badToken);
  const badSocket = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${badToken}`, 'X-Pier-Device': badDeviceId },
  });
  t.after(() => badSocket.close());
  await new Promise<void>((resolve, reject) => {
    badSocket.once('error', reject);
    badSocket.once('open', () => {
      const badRpc = connection(badSocket);
      badRpc.onRequest('identity', async () => ({
        deviceId: badDeviceId,
        hubId: hubStore.id,
        version: 1,
        capabilities: { autoUpdateRpc: true },
      }));
      badRpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
      badRpc.onRequest('autoUpdate.status', async () => ({
        currentVersion: '0.16.14',
        secretToken: 'should-never-pass',
      }));
      badRpc.listen();
      resolve();
    });
  });
  await until(() => hub.online(badDeviceId), 'malformed node online');

  await assert.rejects(
    () => adminClient.deviceAutoUpdateStatus(badDeviceId),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 502);
      assert.equal(error.code, 'invalid_device_response');
      return true;
    },
  );

  // 5. Legacy 0.16.15 node response omitting mode/countdownSec/scheduledApplyAt/snoozedUntil
  //    decodes cleanly with safe backward-compatible defaults (while strictObject still blocks extras)
  const compatDeviceId = randomUUID();
  const compatToken = randomUUID();
  const compatCode = await hubStore.issueInvitation();
  await hubStore.redeem(compatCode, compatDeviceId, 'Legacy 0.16.15 Node', compatToken);
  const compatSocket = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${compatToken}`, 'X-Pier-Device': compatDeviceId },
  });
  t.after(() => compatSocket.close());
  await new Promise<void>((resolve, reject) => {
    compatSocket.once('error', reject);
    compatSocket.once('open', () => {
      const compatRpc = connection(compatSocket);
      compatRpc.onRequest('identity', async () => ({
        deviceId: compatDeviceId,
        hubId: hubStore.id,
        version: 1,
        capabilities: { autoUpdateRpc: true },
      }));
      compatRpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
      compatRpc.onRequest('autoUpdate.status', async () => ({
        enabled: true,
        checkIntervalMin: 30,
        idleGraceSec: 120,
        includeExtensions: true,
        lastCheckedAt: null,
        lastKnownLatest: '0.16.16',
        pendingExtensions: [],
        phase: 'update_available',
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
        expectedReturnSec: 180,
      }));
      compatRpc.listen();
      resolve();
    });
  });
  await until(() => hub.online(compatDeviceId), 'legacy 0.16.15 node online');

  const compatStatus = await adminClient.deviceAutoUpdateStatus(compatDeviceId);
  assert.equal(compatStatus.currentVersion, '0.16.15');
  assert.equal(compatStatus.mode, 'idle');
  assert.equal(compatStatus.countdownSec, 60);
  assert.equal(compatStatus.scheduledApplyAt, null);
  assert.equal(compatStatus.snoozedUntil, null);
});

test('CLI E2E: createCoreCliProgram drives pier auto-update status|check|apply --device <nodeId>', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fed-au-cli-'));
  const hubDir = createPrivateDir(join(root, 'hub'));
  const nodeDir = createPrivateDir(join(root, 'node'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'CLI Hub');
  const hub = new DeviceHub(hubStore);
  const hubAdapter = createMockAdapter(hubDir);
  const hubService = new FederatedService(
    [{ adapter: hubAdapter.adapter, source: join(hubDir, 'src') }],
    () => true,
    hub,
    hubJournal,
  );
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    hub,
    version: '0.16.14',
  });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => hubServer.close());

  const triggered: AutoUpdateApplyPlan[] = [];
  const remoteNode = await pairAndStartNode({
    hubUrl,
    hubStore,
    hub,
    nodeDir,
    nodeName: 'Remote Dev Box',
    currentVersion: '0.16.14',
    latestVersion: '0.16.15',
    pendingExtensions: [
      {
        kind: 'provider-extension',
        id: 'example-gw',
        packageName: '@example/provider-gateway',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        registry: 'https://registry.example.test/',
      },
    ],
    canSelfRestart: true,
    isBusy: () => false,
    onTrigger: (plan) => triggered.push(plan),
  });
  t.after(() => remoteNode.close());

  const sdkClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
  const outputs: unknown[] = [];
  const runCli = async (...args: string[]) => {
    outputs.length = 0;
    const program = createCoreCliProgram({
      config: configuration({ PIER_PORT: '4477', PIER_STATE_DIR: hubDir }),
      base: hubUrl,
      client: () => sdkClient,
      output: (value) => outputs.push(value),
      exitOverride: true,
    });
    await program.parseAsync(['node', 'pier', ...args]);
    return outputs[0];
  };

  const statusOut = (await runCli(
    'auto-update',
    'status',
    '--device',
    remoteNode.deviceId,
  )) as DeviceAutoUpdateResponse;
  assert.equal(statusOut.deviceId, remoteNode.deviceId);
  assert.equal(statusOut.deviceName, 'Remote Dev Box');
  assert.equal(statusOut.version, '0.16.14');
  assert.equal(statusOut.hasUpdate, false);

  const checkOut = (await runCli(
    'auto-update',
    'check',
    '--device',
    remoteNode.deviceId,
  )) as DeviceAutoUpdateResponse;
  assert.equal(checkOut.deviceId, remoteNode.deviceId);
  assert.equal(checkOut.hasUpdate, true);
  assert.equal(checkOut.lastKnownLatest, '0.16.15');
  assert.equal(checkOut.pendingExtensions.length, 1);
  assert.equal(checkOut.pendingExtensions[0].kind, 'provider-extension');
  assert.equal(checkOut.pendingExtensions[0].packageName, '@example/provider-gateway');

  const applyOut = (await runCli(
    'auto-update',
    'apply',
    '--device',
    remoteNode.deviceId,
  )) as DeviceAutoUpdateApplyResponse;
  assert.equal(applyOut.deviceId, remoteNode.deviceId);
  assert.equal(applyOut.deviceName, 'Remote Dev Box');
  assert.equal(applyOut.version, '0.16.14');
  assert.equal(applyOut.updating, true);
  if (applyOut.updating) {
    assert.equal(applyOut.targetVersion, '0.16.15');
    assert.equal(applyOut.pendingExtensions.length, 1);
    assert.equal(applyOut.pendingExtensions[0].kind, 'provider-extension');
  }
  await until(() => triggered.length === 1, 'cli remote apply triggered');
  assert.equal(triggered[0]!.targetVersion, '0.16.15');
  assert.equal(triggered[0]!.pendingExtensions[0]?.kind, 'provider-extension');
});

test('standalone non-hub mode allows admin on localDeviceId, blocks user with 403, and returns 404 for remote IDs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fed-au-standalone-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const mock = createMockAdapter(dir);
  const service = new PierService(
    [{ adapter: mock.adapter, source: join(dir, 'src') }],
    () => true,
  );
  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer user-token') {
        return { id: 'solo-user', role: 'user' };
      }
      return undefined;
    },
  };
  const server = buildServer({
    service,
    journal,
    policy,
    version: '0.16.14',
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());

  const adminClient = new PierClient({ baseUrl, token: journal.token });
  const userClient = new PierClient({ baseUrl, token: 'user-token' });
  const localId = hostname();

  const localStatus = await adminClient.deviceAutoUpdateStatus(localId);
  assert.equal(localStatus.deviceId, localId);
  assert.equal(localStatus.version, '0.16.14');

  await assert.rejects(
    () => userClient.deviceAutoUpdateStatus(localId),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'forbidden');
      return true;
    },
  );

  await assert.rejects(
    () => adminClient.deviceAutoUpdateStatus(randomUUID()),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.status, 404);
      assert.equal(error.code, 'device_not_found');
      return true;
    },
  );
});
