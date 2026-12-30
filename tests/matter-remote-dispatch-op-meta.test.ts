import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeDetail,
  type Operation,
  type Receipt,
} from '../packages/core/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

const REMOTE_SOURCE = 'claude.' + 'a'.repeat(24);

interface RemoteCallBehavior {
  online?: boolean;
  onCreate?: (params: Record<string, unknown>) => Promise<Receipt>;
  onOperation?: (requestId: string) => Promise<Operation>;
}

function makeLocalLeadAdapter(sessions: Map<string, NativeDetail>): Adapter {
  return {
    agent: 'claude',
    supportsPierMcp: true,
    async permissionModes() {
      return [
        { id: 'bypassPermissions', label: 'Full', description: 'full' },
        { id: 'plan', label: 'Plan', description: 'plan' },
      ];
    },
    async list() {
      return [...sessions.values()].map((d) => d.session);
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found.session;
    },
    async read(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return structuredClone(found);
    },
    async create(cwd, text, _images, settings) {
      const nativeId = randomUUID();
      sessions.set(nativeId, {
        session: {
          nativeId,
          cwd,
          title: 'Lead',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        messages: [{ id: randomUUID(), role: 'user', text }],
        replySelection: settings,
      });
      return { nativeId, turnId: randomUUID() };
    },
    async send(nativeId) {
      return { nativeId, turnId: randomUUID() };
    },
  };
}

async function bootRemoteHarness(
  stateDir: string,
  remoteDeviceId: string,
  remoteToken: string,
  sessions: Map<string, NativeDetail>,
  behavior: RemoteCallBehavior,
) {
  const journal = new SendJournal(stateDir);
  const devices = new DevicesStore(stateDir, 'hub');
  const hub = new DeviceHub(devices);
  const service = new FederatedService(
    [{ adapter: makeLocalLeadAdapter(sessions), source: stateDir }],
    () => true,
    hub,
    journal,
  );
  if (!devices.get(remoteDeviceId)) {
    devices.enroll(remoteDeviceId, 'Remote Box', remoteToken);
  }
  hub.online = (id) => id === remoteDeviceId && behavior.online !== false;
  hub.supportsCreationControls = (id) => id === remoteDeviceId;
  hub.pierCreationSources = (id) =>
    id === remoteDeviceId ? [{ agent: 'claude', source: REMOTE_SOURCE }] : [];
  hub.call = (async (
    deviceId: string,
    method: string,
    params: Record<string, unknown>,
    registerOperation?: () => void | Promise<void>,
  ) => {
    assert.equal(deviceId, remoteDeviceId);
    if (behavior.online === false) {
      throw new PierError('device_offline', '设备未连接。', 503);
    }
    await registerOperation?.();
    if (method === 'create') {
      if (!behavior.onCreate) throw new Error('unexpected remote create');
      return behavior.onCreate(params);
    }
    if (method === 'operation') {
      if (!behavior.onOperation) throw new Error('unexpected remote operation');
      return behavior.onOperation(String(params.requestId));
    }
    if (method === 'permissionModes') {
      return [
        { id: 'bypassPermissions', label: 'Full', description: 'full' },
        { id: 'plan', label: 'Plan', description: 'plan' },
      ];
    }
    if (method === 'providers') return [];
    if (method === 'providerDefaults') return {};
    throw new Error(`unexpected remote method: ${method}`);
  }) as typeof hub.call;

  const observedCreated: Array<{ sessionId: string; pierMcp?: string }> = [];
  const app = buildServer({
    service,
    journal,
    hub,
    plugins: [
      createMattersPlugin(),
      {
        protocolVersion: 1,
        id: 'probe-created',
        name: 'Probe Created',
        server(host) {
          host.onSessionCreated(async (event) => {
            observedCreated.push({ sessionId: event.sessionId, pierMcp: event.pierMcp });
          });
        },
      },
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, journal, devices, baseUrl, observedCreated };
}

test('remote dispatch consumes op-meta on sync success, blocks conflicting requestId overwrites, clears definite failures, and reconciles delegate:true across restart', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pier-remote-opmeta-')));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const remoteDeviceId = randomUUID();
  const remoteToken = randomBytes(32).toString('base64url');
  const localSessions = new Map<string, NativeDetail>();

  const behavior: RemoteCallBehavior = { online: true };
  let inst = await bootRemoteHarness(
    stateDir,
    remoteDeviceId,
    remoteToken,
    localSessions,
    behavior,
  );
  t.after(async () => {
    await inst.app.close();
    inst.devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  const api = new PierClient({ baseUrl: inst.baseUrl, token: inst.journal.token });
  const matters = new MattersClient(api);
  const matterA = await matters.createMatter({ title: 'Matter A' });
  const matterB = await matters.createMatter({ title: 'Matter B' });
  const lead = await api.create('claude', dir, 'Lead', randomUUID(), {
    settings: { permissionMode: 'bypassPermissions' },
    pluginData: { matters: { matterId: matterA.id, role: 'coordinator' } },
  });

  // 1. Synchronous remote dispatch consumes op-meta:<requestId> and notifies pierMcp='read-write'.
  const syncReqId = randomUUID();
  const syncNativeId = 'sync-native-1';
  const syncLocalSessionId = `${REMOTE_SOURCE}.${syncNativeId}`;
  const syncRemoteSessionId = `device.${remoteDeviceId}.${syncLocalSessionId}`;
  behavior.onCreate = async () => ({ nativeId: syncNativeId, sessionId: syncLocalSessionId });
  behavior.onOperation = async (rid) => ({
    requestId: rid,
    kind: 'message',
    state: 'completed',
    sessionId: `${REMOTE_SOURCE}.${rid}`,
    cwd: '/remote/repo-a',
    recordedAt: new Date().toISOString(),
    receipt: { nativeId: syncNativeId, sessionId: syncLocalSessionId },
  });

  const syncRes = await matters.dispatchMatterSession({
    matterId: matterA.id,
    supervisorSessionId: lead.sessionId,
    deviceId: remoteDeviceId,
    agent: 'claude',
    cwd: '/remote/repo-a',
    goal: 'Sync remote task',
    text: 'Do sync remote work',
    settings: { permissionMode: 'bypassPermissions' },
    requestId: syncReqId,
  });
  assert.equal(syncRes.receipt.sessionId, syncRemoteSessionId);
  assert.equal(
    inst.observedCreated.find((e) => e.sessionId === syncRemoteSessionId)?.pierMcp,
    'read-write',
    'notifySessionCreated must receive effective remotePierMcp',
  );
  assert.equal(
    inst.journal.readSetting('op-meta:' + syncReqId),
    undefined,
    'op-meta:<requestId> must be deleted on synchronous remote completion',
  );
  // Changing permission & unassigning session, then polling GET /api/operations/:id must NOT replay old meta.
  inst.journal.rememberSessionPermissionMode(syncRemoteSessionId, 'plan');
  await matters.unassignSessionMatter(syncRemoteSessionId);
  const syncOp = await api.operation(syncReqId);
  assert.equal(syncOp.state, 'completed');
  assert.equal(inst.journal.sessionPermissionMode(syncRemoteSessionId), 'plan');
  assert.equal(
    (await matters.getMatter(matterA.id)).members.some((m) => m.sessionId === syncRemoteSessionId),
    false,
  );

  // 2. Definite remote create failure clears op-meta:<requestId> cleanly.
  const failReqId = randomUUID();
  behavior.onCreate = async () => {
    throw new PierError('create_failed', 'remote runtime failed', 500);
  };
  await assert.rejects(
    matters.dispatchMatterSession({
      matterId: matterA.id,
      supervisorSessionId: lead.sessionId,
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/repo-a',
      goal: 'Definite failure',
      text: 'Fail remotely',
      settings: { permissionMode: 'bypassPermissions' },
      requestId: failReqId,
    }),
    { code: 'create_failed', status: 500 },
  );
  assert.equal(inst.journal.readSetting('op-meta:' + failReqId), undefined);

  // 3. Timeout retains op-meta, conflicting requestId replay gets 409 WITHOUT overwriting op-meta,
  //    and restart + GET /api/operations/:id reconciles delegate:true to Matter A!
  const timeoutReqId = randomUUID();
  behavior.onCreate = async () => {
    throw new PierError('delivery_unknown', 'remote timeout', 502);
  };
  await assert.rejects(
    matters.dispatchMatterSession({
      matterId: matterA.id,
      supervisorSessionId: lead.sessionId,
      delegate: true,
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/repo-a',
      goal: 'Original remote goal',
      text: 'Run original remote work',
      settings: { permissionMode: 'bypassPermissions' },
      requestId: timeoutReqId,
    }),
    { code: 'delivery_unknown', status: 502 },
  );
  const originalOpMeta = inst.journal.readSetting('op-meta:' + timeoutReqId);
  assert.ok(originalOpMeta, 'timeout must keep op-meta:<requestId> for reconciliation');

  // Replay with SAME requestId but DIFFERENT matter/cwd/permission must fail 409 before touching op-meta.
  await assert.rejects(
    matters.dispatchMatterSession({
      matterId: matterB.id,
      supervisorSessionId: lead.sessionId,
      delegate: true,
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/repo-b',
      goal: 'Hijacked goal',
      text: 'Conflicting replay',
      settings: { permissionMode: 'plan' },
      requestId: timeoutReqId,
    }),
    { code: 'request_conflict', status: 409 },
  );
  assert.equal(
    inst.journal.readSetting('op-meta:' + timeoutReqId),
    originalOpMeta,
    '409 request_conflict must never overwrite existing op-meta:<requestId>',
  );

  // Full daemon restart -> GET /api/operations/:requestId reconciles Matter A binding + active delegation!
  const recoveredNativeId = 'recovered-native-1';
  const recoveredLocalId = `${REMOTE_SOURCE}.${recoveredNativeId}`;
  const recoveredRemoteId = `device.${remoteDeviceId}.${recoveredLocalId}`;
  await inst.app.close();
  inst.devices.close();
  behavior.onOperation = async (rid) => ({
    requestId: rid,
    kind: 'message',
    state: 'completed',
    sessionId: `${REMOTE_SOURCE}.${rid}`,
    cwd: '/remote/repo-a',
    recordedAt: new Date().toISOString(),
    receipt: { nativeId: recoveredNativeId, sessionId: recoveredLocalId },
  });
  inst = await bootRemoteHarness(stateDir, remoteDeviceId, remoteToken, localSessions, behavior);

  const freshApi = new PierClient({ baseUrl: inst.baseUrl, token: inst.journal.token });
  const freshMatters = new MattersClient(freshApi);
  const polled = await freshApi.operation(timeoutReqId);
  assert.equal(polled.state, 'completed');
  assert.equal(polled.receipt?.sessionId, recoveredRemoteId);
  for (let i = 0; i < 40; i += 1) {
    if (inst.journal.listPendingSessionCreated().length === 0) break;
    await delay(25);
  }
  assert.equal(inst.journal.readSetting('op-meta:' + timeoutReqId), undefined);
  assert.equal(inst.journal.sessionPermissionMode(recoveredRemoteId), 'bypassPermissions');
  assert.equal(
    (await freshMatters.getMatter(matterA.id)).members.some(
      (m) => m.sessionId === recoveredRemoteId,
    ),
    true,
    'reconciled remote session must belong to original Matter A',
  );
  assert.equal(
    (await freshMatters.getMatter(matterB.id)).members.some(
      (m) => m.sessionId === recoveredRemoteId,
    ),
    false,
    'rejected conflicting Matter B must not capture reconciled session',
  );
  const delegations = await freshMatters.listDelegations({
    matterId: matterA.id,
    childSessionId: recoveredRemoteId,
  });
  assert.equal(delegations.length, 1);
  assert.equal(delegations[0]!.goal, 'Original remote goal');
  assert.equal(delegations[0]!.supervisorSessionId, lead.sessionId);
});

test('POST /api/workspace/sessions shares remote op-meta lifecycle: 409 does not clobber, definite failure clears, lineage carries deviceId', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pier-ws-remote-opmeta-')));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const remoteDeviceId = randomUUID();
  const remoteToken = randomBytes(32).toString('base64url');
  const localSessions = new Map<string, NativeDetail>();

  const behavior: RemoteCallBehavior = { online: true };
  const inst = await bootRemoteHarness(
    stateDir,
    remoteDeviceId,
    remoteToken,
    localSessions,
    behavior,
  );
  t.after(async () => {
    await inst.app.close();
    inst.devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  const api = new PierClient({ baseUrl: inst.baseUrl, token: inst.journal.token });
  const sourceSession = await api.create('claude', dir, 'Source', randomUUID());

  // 1. Timeout persists compact op-meta with ceiling, isolation, and lineage deviceId.
  const timeoutReqId = randomUUID();
  behavior.onCreate = async () => {
    throw new PierError('delivery_unknown', 'remote timeout', 502);
  };
  const timeoutRes = await inst.app.inject({
    method: 'POST',
    url: '/api/workspace/sessions',
    headers: { authorization: `Bearer ${inst.journal.token}`, 'content-type': 'application/json' },
    payload: {
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/ws-a',
      text: 'continue remotely',
      requestId: timeoutReqId,
      pierMcp: 'read-write',
      sourceSessionId: sourceSession.sessionId,
      maxPermissionMode: 'plan',
      visibility: 'hidden',
      ephemeral: true,
    },
  });
  assert.equal(timeoutRes.statusCode, 502);
  const savedRaw = inst.journal.readSetting('op-meta:' + timeoutReqId);
  assert.ok(savedRaw);
  const savedMeta = JSON.parse(savedRaw) as {
    maxPermissionMode?: string;
    isolation?: { visibility?: string; ephemeral?: boolean };
    sessionCreated?: { deviceId?: string; sourceSessionId?: string };
  };
  assert.equal(savedMeta.maxPermissionMode, 'plan');
  assert.equal(savedMeta.isolation?.visibility, 'hidden');
  assert.equal(savedMeta.sessionCreated?.deviceId, remoteDeviceId);
  assert.equal(savedMeta.sessionCreated?.sourceSessionId, sourceSession.sessionId);

  // 2. Conflicting replay with omitted maxPermissionMode/isolation gets 409 and never clobbers op-meta.
  const conflictRes = await inst.app.inject({
    method: 'POST',
    url: '/api/workspace/sessions',
    headers: { authorization: `Bearer ${inst.journal.token}`, 'content-type': 'application/json' },
    payload: {
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/ws-conflict',
      text: 'hijack',
      requestId: timeoutReqId,
      pierMcp: 'read-write',
      settings: { permissionMode: 'bypassPermissions' },
    },
  });
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(inst.journal.readSetting('op-meta:' + timeoutReqId), savedRaw);

  // 3. Definite remote rejection clears op-meta:<requestId> cleanly.
  const failReqId = randomUUID();
  behavior.onCreate = async () => {
    throw new PierError('create_failed', 'remote failed', 500);
  };
  const failRes = await inst.app.inject({
    method: 'POST',
    url: '/api/workspace/sessions',
    headers: { authorization: `Bearer ${inst.journal.token}`, 'content-type': 'application/json' },
    payload: {
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/ws-a',
      text: 'will fail',
      requestId: failReqId,
      pierMcp: 'read-write',
      maxPermissionMode: 'plan',
    },
  });
  assert.equal(failRes.statusCode, 500);
  assert.equal(inst.journal.readSetting('op-meta:' + failReqId), undefined);

  // 4. Synchronous success applies lock/permission and consumes op-meta:<requestId>.
  const okReqId = randomUUID();
  const okNativeId = 'ws-ok-1';
  const okLocalId = `${REMOTE_SOURCE}.${okNativeId}`;
  const okRemoteId = `device.${remoteDeviceId}.${okLocalId}`;
  behavior.onCreate = async () => ({ nativeId: okNativeId, sessionId: okLocalId });
  const okRes = await inst.app.inject({
    method: 'POST',
    url: '/api/workspace/sessions',
    headers: { authorization: `Bearer ${inst.journal.token}`, 'content-type': 'application/json' },
    payload: {
      deviceId: remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/ws-a',
      text: 'succeeds',
      requestId: okReqId,
      pierMcp: 'read-write',
      maxPermissionMode: 'plan',
      visibility: 'hidden',
    },
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(inst.journal.readSetting('op-meta:' + okReqId), undefined);
  assert.equal(inst.journal.sessionPermissionLock(okRemoteId)?.maxPermissionMode, 'plan');
  assert.equal(inst.journal.sessionIsolation(okRemoteId)?.visibility, 'hidden');
});

test('PostgresJournal supports applyPendingOperationSecurity({ queueSessionCreated: false }) and clearPendingOperationSecurity', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pier-pg-opmeta-')));
  const db = new PGlite();
  await db.waitReady;
  const storage = createPostgresHubStorage({ stateDir: dir, executor: db });
  await storage.init();
  t.after(async () => {
    await storage.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const reqSync = randomUUID();
  const sessionId = `device.${randomUUID()}.${REMOTE_SOURCE}.pg-1`;
  await storage.journal.savePendingOperationSecurity(reqSync, {
    permissionMode: 'plan',
    persistPermission: true,
    maxPermissionMode: 'plan',
    isolation: { visibility: 'hidden', ephemeral: true },
    sessionCreated: {
      agent: 'claude',
      cwd: '/remote/pg',
      deviceId: randomUUID(),
      requestId: reqSync,
      pierMcp: 'read-write',
      pluginData: { matters: { matterId: randomUUID() } },
    },
  });

  assert.equal(
    await storage.journal.applyPendingOperationSecurity(reqSync, sessionId, {
      queueSessionCreated: false,
    }),
    true,
  );
  assert.equal(await storage.journal.applyPendingOperationSecurity(reqSync, sessionId), false);
  assert.equal((await storage.journal.sessionPermissionLock(sessionId))?.maxPermissionMode, 'plan');
  assert.equal(await storage.journal.sessionPermissionMode(sessionId), 'plan');
  assert.equal((await storage.journal.sessionIsolation(sessionId))?.visibility, 'hidden');
  assert.deepEqual(await storage.journal.listPendingSessionCreated?.(), []);

  const reqClear = randomUUID();
  await storage.journal.savePendingOperationSecurity(reqClear, { permissionMode: 'plan' });
  assert.equal(await storage.journal.clearPendingOperationSecurity(reqClear), true);
  assert.equal(await storage.journal.clearPendingOperationSecurity(reqClear), false);
  assert.equal(await storage.journal.applyPendingOperationSecurity(reqClear, sessionId), false);
});
