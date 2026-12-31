import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  type Activity,
  type Adapter,
  type Approval,
  type NativeSession,
  type PendingQuestion,
  type TurnDelivery,
} from '../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '../packages/core/src/plugin.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCronPlugin, CronClient } from '../plugins/cron/src/index.ts';

interface SentRecord {
  nativeId: string;
  text: string;
  delivery?: TurnDelivery;
  requestId?: string;
}

interface MutableSessionState {
  catalogActivity: Activity;
  liveActivity: Activity;
  accessMode: 'reply' | 'read-only';
  accessReason?: string;
  accessReasonCode?: 'session_in_use';
  steerableTurnId?: string;
  interruptibleTurnId?: string;
  approvals: Approval[];
  pendingQuestions: PendingQuestion[];
  nextSendError?: PierError;
}

function createSteerableAdapter(agent: string, nativeId: string, cwd: string) {
  const state: MutableSessionState = {
    catalogActivity: { state: 'idle' },
    liveActivity: { state: 'idle' },
    accessMode: 'reply',
    approvals: [],
    pendingQuestions: [],
  };
  const sent: SentRecord[] = [];
  const interrupted: string[] = [];

  const sessionFor = (activity: Activity): NativeSession => ({
    nativeId,
    title: 'Steerable Cron Target',
    cwd,
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity,
  });

  const adapter: Adapter = {
    agent,
    supportsTurnDelivery: true,
    async list() {
      return [sessionFor(state.catalogActivity)];
    },
    async lookup(id) {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在', 404);
      return sessionFor(state.liveActivity);
    },
    async read(id) {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        session: sessionFor(state.liveActivity),
        messages: [],
        approvals: state.approvals,
        pendingQuestions: state.pendingQuestions,
        ...(state.steerableTurnId ? { steerableTurnId: state.steerableTurnId } : {}),
        ...(state.interruptibleTurnId ? { interruptibleTurnId: state.interruptibleTurnId } : {}),
        access:
          state.accessMode === 'read-only'
            ? {
                mode: 'read-only' as const,
                reason: state.accessReason ?? '会话只读',
                ...(state.accessReasonCode ? { reasonCode: state.accessReasonCode } : {}),
              }
            : { mode: 'reply' as const },
      };
    },
    async permissionModes() {
      return [{ id: 'default', label: 'Default', description: 'Default mode', isDefault: true }];
    },
    async interrupt(_id, turnId) {
      interrupted.push(turnId);
      state.liveActivity = { state: 'idle' };
      state.catalogActivity = { state: 'idle' };
      state.steerableTurnId = undefined;
      state.interruptibleTurnId = undefined;
    },
    async send(id, text, _images, _settings, context) {
      if (state.nextSendError) {
        const err = state.nextSendError;
        state.nextSendError = undefined;
        throw err;
      }
      sent.push({
        nativeId: id,
        text,
        delivery: context?.delivery,
        requestId: context?.requestId,
      });
      return {
        nativeId: id,
        turnId: context?.delivery?.turnId ?? `turn-${sent.length}`,
        clientMessageId: context?.requestId,
      };
    },
  };

  return { adapter, state, sent, interrupted };
}

const sampleApproval: Approval = {
  key: 'ap-1',
  title: 'Approve',
  description: 'Run cmd',
  choices: ['accept', 'decline'],
};

const sampleQuestion = (turnId: string): PendingQuestion => ({
  key: 'pq-1',
  turnId,
  blocking: true,
  skip: 'decline',
  questions: [{ id: 'pick', title: 'Proceed?', allowCustom: true }],
});

function isPierError(status: number, code: string) {
  return (err: unknown): boolean =>
    err instanceof PierError && err.status === status && err.code === code;
}

function createHostProbePlugin(
  id: string,
  onHost: (host: PierPluginServerHost) => void,
): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id,
    name: id,
    version: '1.0.0',
    server: onHost,
  };
}

test('sendSystemMessage(steerIfBusy): 400 mutual exclusion, read-only/waiting/non-steerable 409, zero silent enqueue on race, and idempotent replay', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-steer-sys-'));
  const nativeId = 'codex-steer-local';
  const mock = createSteerableAdapter('codex', nativeId, dir);
  let capturedHost: PierPluginServerHost | undefined;

  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService([{ adapter: mock.adapter, source: 'codex-src' }], () => true);
  const server = buildServer({
    service,
    journal,
    plugins: [
      createHostProbePlugin('test-steer-probe', (host) => {
        capturedHost = host;
      }),
    ],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const sessionId = (await client.list()).sessions[0]!.id;
  assert.ok(capturedHost);

  const assertQueueEmpty = async (label: string) => {
    assert.equal((await client.sessionQueue(sessionId)).items.length, 0, `${label}: queue=0`);
  };

  const steerOnly = { steerIfBusy: true } as const;
  const steerCron = { steerIfBusy: true, sender: { kind: 'cron' as const, label: 'Daily Sync' } };
  const sendSys = (
    text: string,
    requestId = randomUUID(),
    opts: Parameters<PierPluginServerHost['sendSystemMessage']>[3] = steerOnly,
  ) => capturedHost!.sendSystemMessage(sessionId, text, requestId, opts);

  // 1. Parameter mutual exclusion -> 400 invalid_request
  await assert.rejects(
    sendSys('combo 1', randomUUID(), { steerIfBusy: true, queueIfBusy: true }),
    isPierError(400, 'invalid_request'),
  );
  await assert.rejects(
    sendSys('combo 2', randomUUID(), { steerIfBusy: true, sendNowIfBusy: true }),
    isPierError(400, 'invalid_request'),
  );
  assert.equal(mock.sent.length, 0);
  await assertQueueEmpty('mutual exclusion');

  // Remember a durable permission mode so steer path must omit inherited settings while replay stays idempotent
  journal.rememberSessionPermissionMode(sessionId, 'default');

  // 2. Running + steerable -> direct live steer, 0 queue, 0 interrupts
  mock.state.catalogActivity = { state: 'running' };
  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'turn-live-1';
  mock.state.interruptibleTurnId = 'turn-live-1';
  const replayReqId = randomUUID();
  const firstSteer = await sendSys('定时插入消息', replayReqId, steerCron);
  assert.equal(firstSteer.queued, undefined);
  assert.equal(firstSteer.turnId, 'turn-live-1');
  assert.equal(mock.sent.length, 1);
  assert.deepEqual(mock.sent[0]?.delivery, { mode: 'steer', turnId: 'turn-live-1' });
  assert.equal(mock.interrupted.length, 0);
  await assertQueueEmpty('running steer');

  // 3. Idempotent replay with same requestId after turn ends AND during another running turn -> 0 double-send!
  mock.state.liveActivity = { state: 'idle' };
  mock.state.catalogActivity = { state: 'idle' };
  mock.state.steerableTurnId = undefined;
  mock.state.interruptibleTurnId = undefined;
  assert.equal((await sendSys('定时插入消息', replayReqId, steerCron)).turnId, firstSteer.turnId);
  assert.equal(mock.sent.length, 1, 'idle replay must not re-send');

  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'turn-live-2';
  assert.equal((await sendSys('定时插入消息', replayReqId, steerCron)).turnId, firstSteer.turnId);
  assert.equal(mock.sent.length, 1, 'running replay on new turn must not re-send');

  // Tampering text with same requestId still rejects with 409 request_conflict
  await assert.rejects(
    sendSys('被篡改的定时消息', replayReqId),
    isPierError(409, 'request_conflict'),
  );

  // 4. Running + interruptible-only (no steerableTurnId) -> 409 session_busy, 0 queue, 0 interrupts!
  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = undefined;
  mock.state.interruptibleTurnId = 'turn-int-only';
  await assert.rejects(
    sendSys('不可插入运行中'),
    (err: unknown) =>
      err instanceof PierError &&
      err.status === 409 &&
      err.code === 'session_busy' &&
      /busy/i.test(err.message),
  );
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.interrupted.length, 0);
  await assertQueueEmpty('interruptible-only running');

  // 5. waiting-approval / waiting-input (even with steerableTurnId) -> 409 session_busy, 0 queue, 0 interrupts
  mock.state.steerableTurnId = 'turn-live-3';
  mock.state.liveActivity = { state: 'waiting-approval' };
  mock.state.approvals = [sampleApproval];
  await assert.rejects(sendSys('等待审批时禁止插入'), isPierError(409, 'session_busy'));

  mock.state.approvals = [];
  mock.state.liveActivity = { state: 'waiting-input' };
  mock.state.pendingQuestions = [sampleQuestion('turn-live-3')];
  await assert.rejects(sendSys('等待输入时禁止插入'), isPierError(409, 'session_busy'));

  // 6. read-only / session_in_use -> 409 session_busy, 0 queue
  mock.state.pendingQuestions = [];
  mock.state.liveActivity = { state: 'running' };
  mock.state.accessMode = 'read-only';
  mock.state.accessReasonCode = 'session_in_use';
  await assert.rejects(sendSys('占用中禁止插入'), isPierError(409, 'session_busy'));

  mock.state.liveActivity = { state: 'idle' };
  mock.state.steerableTurnId = undefined;
  mock.state.interruptibleTurnId = undefined;
  mock.state.accessReasonCode = undefined;
  await assert.rejects(sendSys('只读禁止发送'), isPierError(409, 'session_busy'));
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.interrupted.length, 0);
  await assertQueueEmpty('blocked states');

  // 7. Race conflict during local steer (send_in_progress / session_in_use) -> MUST NOT downgrade to queue!
  mock.state.accessMode = 'reply';
  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'turn-race-1';
  for (const raceCode of ['send_in_progress', 'session_in_use'] as const) {
    mock.state.nextSendError = new PierError(raceCode, `race ${raceCode}`, 409);
    await assert.rejects(sendSys(`race ${raceCode}`), isPierError(409, raceCode));
  }
  await assertQueueEmpty('local race conflict');
  assert.equal(mock.interrupted.length, 0);
});

test('Real Hub + Cron plugin (local session): idle direct, running steer, stale catalog recovery, interruptible-only & waiting-* rejection with 0 queue and 0 interrupts', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-cron-steer-hub-'));
  const stateDir = join(root, 'state');
  const mock = createSteerableAdapter('codex', 'local-cron-sess', root);

  const hub = await createPierHub({
    stateDir,
    bindings: [{ adapter: mock.adapter, source: root, label: 'Codex' }],
    plugins: [createCronPlugin()],
  });
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const baseUrl = await hub.listen();
  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const cron = new CronClient(api);
  const sessionId = (await api.list()).sessions[0]!.id;

  const { job } = await cron.create({
    name: 'Steer Delivery Probe',
    kind: 'cron',
    cron: '0 9 * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId,
    prompt: 'Check deployment progress',
  });

  // 1. Idle session -> direct send (no delivery), queue = 0
  const idleRun = await cron.run(job.id);
  assert.equal(idleRun.run.status, 'succeeded');
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0]?.delivery, undefined);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  // 2. Running + steerable session -> directly steered without queueing or interrupting!
  Object.assign(mock.state, {
    catalogActivity: { state: 'running' },
    liveActivity: { state: 'running' },
    steerableTurnId: 'turn-local-steer-1',
    interruptibleTurnId: 'turn-local-steer-1',
  });
  await api.refreshCatalog();
  const steerRun = await cron.run(job.id);
  assert.equal(steerRun.run.status, 'succeeded');
  assert.equal(mock.sent.length, 2);
  assert.deepEqual(mock.sent[1]?.delivery, { mode: 'steer', turnId: 'turn-local-steer-1' });
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  // 3. Stale catalog (catalog says running, live read is idle) -> succeeds via direct normal send!
  Object.assign(mock.state, {
    catalogActivity: { state: 'running' },
    liveActivity: { state: 'idle' },
    steerableTurnId: undefined,
    interruptibleTurnId: undefined,
  });
  await api.refreshCatalog();
  const staleRecoveredRun = await cron.run(job.id);
  assert.equal(staleRecoveredRun.run.status, 'succeeded');
  assert.equal(mock.sent.length, 3);
  assert.equal(mock.sent[2]?.delivery, undefined);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  // 4. Running + interruptible-only (no steer) -> fails cleanly, queue = 0, interrupts = 0!
  Object.assign(mock.state, {
    catalogActivity: { state: 'running' },
    liveActivity: { state: 'running' },
    steerableTurnId: undefined,
    interruptibleTurnId: 'turn-local-int-only',
  });
  await api.refreshCatalog();
  const nonSteerableRun = await cron.run(job.id);
  assert.equal(nonSteerableRun.run.status, 'failed');
  assert.match(nonSteerableRun.run.error ?? '', /busy/i);
  assert.equal(mock.sent.length, 3);
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  // 5. waiting-approval & waiting-input -> fails cleanly, queue = 0, interrupts = 0
  mock.state.steerableTurnId = 'turn-local-waiting';
  mock.state.liveActivity = { state: 'waiting-approval' };
  mock.state.approvals = [sampleApproval];
  const approvalRun = await cron.run(job.id);
  assert.equal(approvalRun.run.status, 'failed');
  assert.equal(mock.sent.length, 3);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  mock.state.approvals = [];
  mock.state.liveActivity = { state: 'waiting-input' };
  mock.state.pendingQuestions = [sampleQuestion('turn-local-waiting')];
  const inputRun = await cron.run(job.id);
  assert.equal(inputRun.run.status, 'failed');
  assert.equal(mock.sent.length, 3);
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);
});

test('Real Hub + Paired Remote DeviceNode + Cron plugin: remote steer delivery, non-steerable/waiting rejection, zero race-enqueue, and idempotent replay', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-cron-steer-remote-'));
  const source = 'remote-codex';
  const nativeId = '00000000-0000-4000-8000-000000000095';
  const localId = `${runtimeSourcePrefix('codex', source)}.${nativeId}`;
  const mock = createSteerableAdapter('codex', nativeId, root);
  let capturedHubHost: PierPluginServerHost | undefined;

  const probePlugin = createHostProbePlugin('test-remote-steer-probe', (host) => {
    capturedHubHost = host;
  });

  async function startDaemon(role: 'hub' | 'node') {
    const dir = join(root, role);
    const journal = new SendJournal(dir);
    const store = new DevicesStore(dir, role);
    const hub = new DeviceHub(store);
    const service = new FederatedService(
      role === 'node' ? [{ adapter: mock.adapter, source }] : [],
      () => true,
      hub,
      journal,
    );
    const node = new DeviceNode(store, service, journal);
    const server = buildServer({
      service,
      journal,
      hub,
      node,
      plugins: role === 'hub' ? [createCronPlugin(), probePlugin] : [],
    });
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    await node.start();
    const client = new PierClient({ baseUrl: url, token: journal.token });
    return { journal, store, hub, server, client, url };
  }

  const center = await startDaemon('hub');
  const remote = await startDaemon('node');
  t.after(async () => {
    await remote.server.close();
    await center.server.close();
    await rm(root, { recursive: true, force: true });
  });

  const invitation = await center.client.deviceInvitation(center.url);
  await remote.client.joinDevice(invitation.link);
  const deadline = Date.now() + 10_000;
  while (!center.hub.online(remote.store.id)) {
    assert.ok(Date.now() < deadline, 'paired remote node did not connect');
    await delay(25);
  }

  const remoteId = remoteSession(remote.store.id, localId);
  const cron = new CronClient(center.client);
  assert.ok(capturedHubHost);

  const { job } = await cron.create({
    name: 'Remote Steer Watch',
    kind: 'cron',
    cron: '0 9 * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: remoteId,
    prompt: 'Remote cron steer payload',
  });

  // 1. Remote running + steerable -> Cron steers remote session directly, queue = 0, interrupts = 0!
  mock.state.catalogActivity = { state: 'running' };
  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'remote-turn-steer-1';
  mock.state.interruptibleTurnId = 'remote-turn-steer-1';
  await center.client.refreshCatalog();

  const remoteSteerRun = await cron.run(job.id);
  assert.equal(remoteSteerRun.run.status, 'succeeded');
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0]?.text, 'Remote cron steer payload');
  assert.deepEqual(mock.sent[0]?.delivery, { mode: 'steer', turnId: 'remote-turn-steer-1' });
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await center.client.sessionQueue(remoteId)).items.length, 0);

  // 2. Remote running + interruptible-only (no steer) -> fails cleanly, queue = 0, interrupts = 0
  mock.state.steerableTurnId = undefined;
  mock.state.interruptibleTurnId = 'remote-turn-int-only';
  const remoteNoSteerRun = await cron.run(job.id);
  assert.equal(remoteNoSteerRun.run.status, 'failed');
  assert.match(remoteNoSteerRun.run.error ?? '', /busy/i);
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await center.client.sessionQueue(remoteId)).items.length, 0);

  // 3. Remote waiting-approval -> fails cleanly, queue = 0, interrupts = 0
  mock.state.steerableTurnId = 'remote-turn-waiting';
  mock.state.liveActivity = { state: 'waiting-approval' };
  mock.state.approvals = [sampleApproval];
  const remoteApprovalRun = await cron.run(job.id);
  assert.equal(remoteApprovalRun.run.status, 'failed');
  assert.equal(mock.sent.length, 1);
  assert.equal((await center.client.sessionQueue(remoteId)).items.length, 0);

  // 4. Remote race conflict (send_in_progress / session_in_use) MUST NOT silently downgrade to queue!
  const remoteSteerOpts = {
    steerIfBusy: true,
    sender: { kind: 'cron' as const, label: 'Remote Steer Watch' },
  };
  mock.state.approvals = [];
  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'remote-turn-race';
  mock.state.nextSendError = new PierError('session_in_use', 'remote session busy', 409);
  await assert.rejects(
    capturedHubHost.sendSystemMessage(remoteId, 'remote race test', randomUUID(), remoteSteerOpts),
    isPierError(409, 'session_in_use'),
  );
  assert.equal((await center.client.sessionQueue(remoteId)).items.length, 0);

  // 5. Remote sendSystemMessage({ steerIfBusy: true }) idempotent replay across running -> idle -> new turn!
  center.journal.rememberSessionPermissionMode(remoteId, 'default');
  remote.journal.rememberSessionPermissionMode(localId, 'default');
  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'remote-turn-idem-1';
  const remoteReqId = randomUUID();
  const remoteFirst = await capturedHubHost.sendSystemMessage(
    remoteId,
    '远程定时幂等插入',
    remoteReqId,
    remoteSteerOpts,
  );
  assert.equal(remoteFirst.turnId, 'remote-turn-idem-1');
  assert.equal(mock.sent.length, 2);

  mock.state.liveActivity = { state: 'idle' };
  mock.state.steerableTurnId = undefined;
  const remoteReplayIdle = await capturedHubHost.sendSystemMessage(
    remoteId,
    '远程定时幂等插入',
    remoteReqId,
    remoteSteerOpts,
  );
  assert.equal(remoteReplayIdle.turnId, remoteFirst.turnId);
  assert.equal(mock.sent.length, 2, 'remote idle replay must not re-send');

  mock.state.liveActivity = { state: 'running' };
  mock.state.steerableTurnId = 'remote-turn-idem-2';
  const remoteReplayNewTurn = await capturedHubHost.sendSystemMessage(
    remoteId,
    '远程定时幂等插入',
    remoteReqId,
    remoteSteerOpts,
  );
  assert.equal(remoteReplayNewTurn.turnId, remoteFirst.turnId);
  assert.equal(mock.sent.length, 2, 'remote new-turn replay must not re-send');

  await assert.rejects(
    capturedHubHost.sendSystemMessage(remoteId, '篡改远程定时正文', remoteReqId, {
      steerIfBusy: true,
    }),
    isPierError(409, 'request_conflict'),
  );
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await center.client.sessionQueue(remoteId)).items.length, 0);
});

test('Real Hub + Cron plugin: one-shot job keeps enabled on non-steerable session_busy, delivers automatically once idle, and fails fast on session_not_found', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-cron-once-busy-hub-'));
  const stateDir = join(root, 'state');
  const mock = createSteerableAdapter('codex', 'once-busy-target', root);

  const hub = await createPierHub({
    stateDir,
    bindings: [{ adapter: mock.adapter, source: root, label: 'Codex' }],
    plugins: [
      createCronPlugin({
        onceBusyRetryBaseDelayMs: 120,
        onceBusyRetryMaxDelayMs: 250,
        onceBusyRetryMaxAttempts: 8,
        onceBusyRetryWindowMs: 10_000,
      }),
    ],
  });
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const baseUrl = await hub.listen();
  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const cron = new CronClient(api);
  const sessionId = (await api.list()).sessions[0]!.id;

  // Target session is running without steer support -> authoritative 409 session_busy
  Object.assign(mock.state, {
    catalogActivity: { state: 'running' },
    liveActivity: { state: 'running' },
    steerableTurnId: undefined,
    interruptibleTurnId: 'turn-non-steerable-1',
  });
  await api.refreshCatalog();

  const { job: onceJob } = await cron.create({
    name: 'One-shot Busy Retry E2E',
    kind: 'once',
    runAt: new Date(Date.now() + 120).toISOString(),
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId,
    prompt: 'Deliver once target finishes current turn',
  });

  // Wait until the first scheduled attempt hits session_busy and schedules retry
  const retryDeadline = Date.now() + 5_000;
  let retrying = (await cron.get(onceJob.id)).job;
  while (retrying.retryCount < 1 && Date.now() < retryDeadline) {
    await delay(30);
    retrying = (await cron.get(onceJob.id)).job;
  }
  assert.equal(retrying.enabled, true, 'one-shot job must stay enabled on session_busy');
  assert.ok(retrying.retryCount >= 1, 'retryCount must be incremented persistently');
  assert.ok(retrying.nextRunAt, 'nextRunAt must be scheduled for backoff retry');
  assert.equal(mock.sent.length, 0);
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  // Release target session to idle -> scheduled backoff retry delivers automatically
  Object.assign(mock.state, {
    catalogActivity: { state: 'idle' },
    liveActivity: { state: 'idle' },
    steerableTurnId: undefined,
    interruptibleTurnId: undefined,
  });

  const deliverDeadline = Date.now() + 5_000;
  let settled = (await cron.get(onceJob.id)).job;
  while (settled.lastStatus !== 'succeeded' && Date.now() < deliverDeadline) {
    await delay(30);
    settled = (await cron.get(onceJob.id)).job;
  }
  assert.equal(settled.lastStatus, 'succeeded');
  assert.equal(settled.enabled, false);
  assert.equal(settled.nextRunAt, null);
  assert.equal(settled.retryCount, 0);
  assert.equal(settled.runCount, 1);
  assert.equal(mock.sent.length, 1);
  assert.equal(mock.sent[0]?.text, 'Deliver once target finishes current turn');
  assert.equal(mock.interrupted.length, 0);
  assert.equal((await api.sessionQueue(sessionId)).items.length, 0);

  // Permanent error (session_not_found) must fail-fast and disable immediately without retrying
  const missingSessionId = sessionId.replace('once-busy-target', 'missing-session');
  const { job: missingJob } = await cron.create({
    name: 'One-shot Permanent Missing E2E',
    kind: 'once',
    runAt: new Date(Date.now() + 120).toISOString(),
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: missingSessionId,
    prompt: 'Should fail fast',
  });

  const failDeadline = Date.now() + 5_000;
  let failedJob = (await cron.get(missingJob.id)).job;
  while (failedJob.lastStatus !== 'failed' && Date.now() < failDeadline) {
    await delay(30);
    failedJob = (await cron.get(missingJob.id)).job;
  }
  assert.equal(failedJob.enabled, false, 'permanent session_not_found must fail-fast');
  assert.equal(failedJob.nextRunAt, null);
  assert.equal(failedJob.retryCount, 0);
  assert.equal(failedJob.runCount, 1);
});
