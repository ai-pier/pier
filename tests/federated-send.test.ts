import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Adapter,
  NativeSession,
  ReplySettings,
  TurnDelivery,
} from '../packages/core/src/index.ts';
import { runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { eventBatchSchema, sessionSchema } from '../apps/daemon/src/device-wire.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createSolidPng } from './fixtures/wave8-send/images.ts';

const source = 'remote-profile';
const nativeId = '00000000-0000-4000-8000-000000000001';
const localId = runtimeSourcePrefix('codexlike', source) + '.' + nativeId;
const activeTurn = 'active-turn';
const locked = { code: 'permission_locked', status: 403 };
const conflict = { code: 'request_conflict', status: 409 };
const explicit = { settings: { permissionMode: 'default' } };

async function pair(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'federated-send-'));
  const calls: {
    requestId: string;
    settings?: ReplySettings;
    delivery?: TurnDelivery;
    applied: string;
  }[] = [];
  const state = {
    running: false,
    endAtSend: false,
    duringSend: undefined as (() => void) | undefined,
    visible: true,
    modelReads: 0,
    modelRefresh: false,
    extraReceiptFields: undefined as
      | Partial<import('../packages/core/src/index.ts').Receipt>
      | undefined,
    receivedAssetCount: 0,
  };
  const session = (): NativeSession => ({
    nativeId,
    title: 'Remote session',
    cwd: root,
    updatedAt: '2026-01-01T00:00:00.000Z',
    activity: { state: state.running ? 'running' : 'idle' },
  });
  // Only the native boundary is synthetic. A new turn without a permission
  // envelope uses the runtime's wider default, observable in applied.
  const adapter: Adapter = {
    agent: 'codexlike',
    supportsTurnDelivery: true,
    supportsImageInput: true,
    async list() {
      return [session()];
    },
    async lookup(id) {
      assert.equal(id, nativeId);
      return session();
    },
    async read() {
      return {
        session: session(),
        messages: [],
        access: { mode: 'reply' },
        replySelection: { permissionMode: 'default' },
        ...(state.running ? { steerableTurnId: activeTurn } : { canConfigureReply: true }),
      };
    },
    async replyModels(_id, options) {
      state.modelReads++;
      state.modelRefresh = options?.refresh === true;
      return { models: [], current: { model: 'native-' + state.modelReads } };
    },
    async create() {
      return { nativeId };
    },
    async createModels(_cwd, options) {
      state.modelReads++;
      state.modelRefresh = options?.refresh === true;
      return { models: [{ id: 'available', name: 'Available', efforts: [] }] };
    },
    async permissionModes() {
      return ['default', 'plan', 'full-access'].map((id) => ({ id, label: id, description: '' }));
    },
    async send(id, _text, _images, settings, context) {
      assert.equal(id, nativeId);
      assert.ok(context);
      if (state.endAtSend) state.running = false;
      calls.push({
        requestId: context.requestId,
        settings,
        delivery: context.delivery,
        applied: state.running ? 'default' : (settings?.permissionMode ?? 'default'),
      });
      state.receivedAssetCount = context.assets?.length ?? 0;
      state.duringSend?.();
      return {
        nativeId,
        turnId: state.running ? activeTurn : 'new-turn-' + calls.length,
        ...(state.extraReceiptFields ?? {}),
      };
    },
  };

  async function start(role: 'hub' | 'node', port = 0) {
    const directory = join(root, role);
    const journal = new SendJournal(directory);
    const store = new DevicesStore(directory, role);
    const hub = new DeviceHub(store);
    const service = new FederatedService(
      role === 'node' ? [{ adapter, source }] : [],
      () => role === 'hub' || state.visible,
      hub,
      journal,
    );
    const node = new DeviceNode(store, service, journal);
    const server = buildServer({ service, journal, hub, node });
    const url = await server.listen({ host: '127.0.0.1', port });
    await node.start();
    const client = new PierClient({ baseUrl: url, token: journal.token });
    return { journal, store, hub, server, client, url };
  }

  let center = await start('hub');
  let remote = await start('node');
  t.after(async () => {
    await remote.server.close();
    await center.server.close();
    await rm(root, { recursive: true, force: true });
  });
  const id = remoteSession(remote.store.id, localId);
  const connected = async () => {
    const deadline = Date.now() + 10000;
    while (!center.hub.online(remote.store.id)) {
      assert.ok(Date.now() < deadline, 'paired node did not connect');
      await delay(25);
    }
    assert.equal(remoteSession(remote.store.id, localId), id);
  };
  const invitation = await center.client.deviceInvitation(center.url);
  await remote.client.joinDevice(invitation.link);
  await connected();

  const preferences = () => ({
    hub: center.journal.sessionPermissionPreference(id),
    node: remote.journal.sessionPermissionPreference(localId),
  });
  const remember = (mode: string, side: 'hub' | 'node' | 'both' = 'both') => {
    if (side !== 'node') assert.equal(center.journal.rememberSessionPermissionMode(id, mode), true);
    if (side !== 'hub')
      assert.equal(remote.journal.rememberSessionPermissionMode(localId, mode), true);
  };
  const send = (requestId: string, options?: Parameters<PierClient['send']>[3], text = 'message') =>
    center.client.send(id, text, requestId, options);
  return {
    calls,
    state,
    id,
    preferences,
    remember,
    send,
    get center() {
      return center;
    },
    get remote() {
      return remote;
    },
    async reopen() {
      const port = Number(new URL(center.url).port);
      await remote.server.close();
      await center.server.close();
      center = await start('hub', port);
      remote = await start('node');
      await connected();
    },
  };
}

const both = (mode: string, revision: number) => ({
  hub: { mode, revision },
  node: { mode, revision },
});

test('implicit remote send keeps durable plan when the wider running turn ends at dispatch', async (t) => {
  const p = await pair(t);
  p.state.running = true;
  const live = await p.center.client.read(p.id);
  assert.equal(live.steerableTurnId, activeTurn);
  assert.equal(live.replySelection?.permissionMode, 'default');
  p.remember('plan', 'hub');
  p.state.endAtSend = true;
  const requestId = randomUUID();
  assert.deepEqual(await p.send(requestId), { nativeId, turnId: 'new-turn-1' });
  assert.deepEqual(p.calls, [
    {
      requestId,
      settings: { permissionMode: 'plan' },
      delivery: undefined,
      applied: 'plan',
    },
  ]);
  assert.deepEqual(p.preferences(), {
    hub: { mode: 'plan', revision: 2 },
    node: { mode: 'plan', revision: 1 },
  });
});

test('Hub ceiling stops dispatch and explicit steer carries no inherited settings', async (t) => {
  const p = await pair(t);
  p.state.running = true;
  p.remember('plan');
  p.center.journal.lockSessionPermissionMode(p.id, 'plan');
  p.remote.journal.lockSessionPermissionMode(localId, 'plan');
  const denied = randomUUID();
  await assert.rejects(p.send(denied, explicit), locked);
  assert.equal(p.center.store.operationRoute(denied), undefined);
  assert.equal(p.remote.journal.hasOperation(denied), false);
  assert.equal(p.calls.length, 0);
  const requestId = randomUUID();
  const delivery = { mode: 'steer' as const, turnId: activeTurn };
  assert.deepEqual(await p.send(requestId, { delivery }), { nativeId, turnId: activeTurn });
  assert.deepEqual(p.calls, [{ requestId, delivery, settings: undefined, applied: 'default' }]);
  assert.deepEqual(p.preferences(), both('plan', 1));
});

test('Node ceiling rejects a wider explicit mode before journal claim or adapter dispatch', async (t) => {
  const p = await pair(t);
  p.remember('plan');
  p.remote.journal.lockSessionPermissionMode(localId, 'plan');
  const requestId = randomUUID();
  await assert.rejects(p.send(requestId, explicit), locked);
  assert.equal(p.center.store.operationRoute(requestId)?.session, localId);
  assert.equal(p.remote.journal.hasOperation(requestId), false);
  assert.equal(p.calls.length, 0);
  assert.deepEqual(p.preferences(), both('plan', 1));
});

for (const kind of ['implicit', 'explicit'] as const) {
  test(
    kind + ' late remote receipt cannot overwrite a stricter in-flight choice on either side',
    async (t) => {
      const p = await pair(t);
      if (kind === 'implicit') p.remember('default');
      const requestId = randomUUID();
      const expected = both('plan', kind === 'implicit' ? 2 : 1);
      p.state.duringSend = () => {
        p.remember('plan');
        assert.deepEqual(p.preferences(), expected);
      };
      const receipt = await p.send(requestId, kind === 'explicit' ? explicit : undefined);
      assert.deepEqual(receipt, { nativeId, turnId: 'new-turn-1' });
      assert.equal(p.calls.length, 1);
      assert.equal(p.calls[0].applied, 'default');
      assert.deepEqual(p.preferences(), expected);
    },
  );
}

for (const kind of ['implicit', 'explicit', 'node-only'] as const) {
  test(
    kind +
      ' replay after preference drift and reopen returns the original receipt without writeback',
    async (t) => {
      const p = await pair(t);
      const requestId = randomUUID();
      const options = kind === 'explicit' ? explicit : undefined;
      if (kind === 'implicit') p.remember('default');
      if (kind === 'node-only') p.remember('default', 'node');
      const receipt = await p.send(requestId, options);
      assert.deepEqual(receipt, { nativeId, turnId: 'new-turn-1' });
      assert.equal(p.calls[0].applied, 'default');
      assert.deepEqual(
        p.preferences(),
        kind === 'node-only'
          ? { hub: { revision: 0 }, node: { mode: 'default', revision: 2 } }
          : kind === 'explicit'
            ? { hub: { revision: 0 }, node: { revision: 0 } }
            : both('default', 2),
      );
      p.remember('plan', kind === 'node-only' ? 'node' : 'both');
      const strict = p.preferences();
      assert.deepEqual(
        strict,
        kind === 'node-only'
          ? { hub: { revision: 0 }, node: { mode: 'plan', revision: 3 } }
          : kind === 'explicit'
            ? both('plan', 1)
            : both('plan', 3),
      );
      await p.reopen();
      assert.deepEqual(p.preferences(), strict);
      try {
        assert.deepEqual(await p.send(requestId, options), receipt);
      } finally {
        t.diagnostic(JSON.stringify({ calls: p.calls.length, ...p.preferences() }));
      }
      assert.equal(p.calls.length, 1);
      assert.deepEqual(p.preferences(), strict);
      const hubOp = await p.center.client.operation(requestId);
      const nodeOp = await p.remote.client.operation(requestId);
      assert.equal(hubOp.sessionId, p.id);
      assert.equal(nodeOp.sessionId, localId);
      for (const op of [hubOp, nodeOp]) {
        assert.equal(op.state, 'completed');
        assert.deepEqual(op.receipt, receipt);
      }
    },
  );
}

test('identical replay before drift leaves both revisions unchanged', async (t) => {
  const p = await pair(t);
  const id = randomUUID();
  const receipt = await p.send(id, explicit);
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { revision: 0 } });
  assert.deepEqual(await p.send(id, explicit), receipt);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { revision: 0 } });
});

test('implicit replay keeps client settings distinct when permission was first set after delivery', async (t) => {
  const p = await pair(t);
  const id = randomUUID();
  const options = { settings: { model: 'original' } };
  const receipt = await p.send(id, options);
  assert.deepEqual(receipt, { nativeId, turnId: 'new-turn-1' });
  assert.deepEqual(p.calls[0].settings, options.settings);
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { revision: 0 } });
  assert.deepEqual(await p.send(id, options), receipt);
  p.remember('plan');
  assert.deepEqual(await p.send(id, options), receipt);
  await assert.rejects(p.send(id, { settings: { model: 'changed' } }), conflict);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.preferences(), both('plan', 1));
});

test('a Node-only durable plan is applied if the running turn ends before delivery', async (t) => {
  const p = await pair(t);
  p.state.running = true;
  p.state.endAtSend = true;
  p.remember('plan', 'node');
  const id = randomUUID();
  const live = await p.center.client.read(p.id);
  assert.equal(live.steerableTurnId, activeTurn);
  assert.equal(live.replySelection?.permissionMode, 'default');
  assert.deepEqual(await p.send(id), { nativeId, turnId: 'new-turn-1' });
  assert.deepEqual(p.calls, [
    { requestId: id, settings: { permissionMode: 'plan' }, delivery: undefined, applied: 'plan' },
  ]);
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { mode: 'plan', revision: 2 } });
});

test('changing text or making an inherited mode explicit conflicts even at the same effective value', async (t) => {
  const p = await pair(t);
  p.remember('default');
  const id = randomUUID();
  assert.deepEqual(await p.send(id), { nativeId, turnId: 'new-turn-1' });
  await assert.rejects(p.send(id, undefined, 'other text'), conflict);
  await assert.rejects(p.send(id, explicit), conflict);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.preferences(), both('default', 2));
});

test('a tighter node ceiling blocks an explicit replay without erasing the retained receipt', async (t) => {
  const p = await pair(t);
  const id = randomUUID();
  const receipt = await p.send(id, explicit);
  p.remember('plan');
  p.remote.journal.lockSessionPermissionMode(localId, 'plan');
  await assert.rejects(p.send(id, explicit), locked);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.preferences(), both('plan', 1));
  assert.deepEqual((await p.center.client.operation(id)).receipt, receipt);
});

test('a Hub route alone never proves delivery and a retained receipt still requires authorization', async (t) => {
  const p = await pair(t);
  const id = randomUUID();
  p.state.visible = false;
  const unauthorized = { code: 'session_not_found', status: 404 };
  await assert.rejects(p.send(id, explicit), unauthorized);
  assert.equal(p.center.store.operationRoute(id)?.session, localId);
  assert.equal(p.remote.journal.hasOperation(id), false);
  assert.equal(p.calls.length, 0);
  p.state.visible = true;
  await p.reopen();
  assert.deepEqual(await p.send(id, explicit), { nativeId, turnId: 'new-turn-1' });
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { revision: 0 } });
  p.state.visible = false;
  await assert.rejects(p.send(id, explicit), unauthorized);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { revision: 0 } });
});

for (const side of ['node', 'hub'] as const) {
  test(
    'a stricter ' + side + ' choice in flight governs the next implicit turn in both journals',
    async (t) => {
      const p = await pair(t);
      p.remember('default');
      p.state.duringSend = () => p.remember('plan', side);
      const first = randomUUID();
      assert.deepEqual(await p.send(first), { nativeId, turnId: 'new-turn-1' });
      assert.equal(p.calls[0].applied, 'default');
      const split = {
        hub: { mode: side === 'hub' ? 'plan' : 'default', revision: 2 },
        node: { mode: side === 'node' ? 'plan' : 'default', revision: 2 },
      };
      assert.deepEqual(p.preferences(), split);
      p.state.duringSend = undefined;
      await p.reopen();
      assert.deepEqual(p.preferences(), split);
      p.state.running = true;
      p.state.endAtSend = true;
      const live = await p.center.client.read(p.id);
      assert.equal(live.steerableTurnId, activeTurn);
      const next = randomUUID();
      const receipt = await p.send(next);
      assert.deepEqual(receipt, { nativeId, turnId: 'new-turn-2' });
      t.diagnostic(JSON.stringify({ applied: p.calls[1].applied, ...p.preferences() }));
      assert.deepEqual(p.calls[1], {
        requestId: next,
        settings: { permissionMode: 'plan' },
        delivery: undefined,
        applied: 'plan',
      });
      assert.deepEqual(p.preferences(), both('plan', 3));
      assert.deepEqual(await p.send(next), receipt);
      assert.equal(p.calls.length, 2);
      assert.deepEqual(p.preferences(), both('plan', 3));
      assert.deepEqual(await p.send(randomUUID(), explicit), { nativeId, turnId: 'new-turn-3' });
      assert.equal(p.calls[2].applied, 'default');
      // Single-turn explicit permissionMode must never overwrite durable session preferences.
      assert.deepEqual(p.preferences(), both('plan', 3));
    },
  );
}

test('local preference revisions do not order a split across devices', async (t) => {
  const p = await pair(t);
  p.remember('plan', 'node');
  p.remember('default', 'hub');
  p.remember('default', 'hub');
  const id = randomUUID();
  assert.deepEqual(await p.send(id), { nativeId, turnId: 'new-turn-1' });
  t.diagnostic(JSON.stringify({ applied: p.calls[0].applied, ...p.preferences() }));
  assert.equal(p.calls[0].applied, 'plan');
  assert.deepEqual(p.preferences(), {
    hub: { mode: 'plan', revision: 3 },
    node: { mode: 'plan', revision: 2 },
  });
  p.remote.journal.lockSessionPermissionMode(localId, 'plan');
  await assert.rejects(p.send(randomUUID(), explicit), locked);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.preferences(), {
    hub: { mode: 'plan', revision: 3 },
    node: { mode: 'plan', revision: 2 },
  });
});

test('incomparable inherited modes fail closed until the caller makes an explicit choice', async (t) => {
  const p = await pair(t);
  p.remember('default', 'hub');
  p.remember('custom', 'node');
  const id = randomUUID();
  await assert.rejects(p.send(id), { code: 'permission_mode_unavailable', status: 409 });
  assert.equal(p.remote.journal.hasOperation(id), false);
  assert.equal(p.calls.length, 0);
  assert.deepEqual(p.preferences(), {
    hub: { mode: 'default', revision: 1 },
    node: { mode: 'custom', revision: 1 },
  });
  assert.deepEqual(await p.send(randomUUID(), explicit), { nativeId, turnId: 'new-turn-1' });
  assert.equal(p.calls[0].applied, 'default');
  assert.deepEqual(p.preferences(), {
    hub: { mode: 'default', revision: 1 },
    node: { mode: 'custom', revision: 1 },
  });
});

test('an equivalent implicit request cannot reuse an explicit ID, even after reopening', async (t) => {
  const p = await pair(t);
  const id = randomUUID();
  const receipt = await p.send(id, explicit);
  await p.reopen();
  await assert.rejects(p.send(id), { ...conflict, message: /核对原会话.*查询操作回执/ });
  assert.deepEqual(await p.send(id, explicit), receipt);
  assert.deepEqual(p.preferences(), { hub: { revision: 0 }, node: { revision: 0 } });
  assert.equal(p.calls.length, 1);
});

test('a legacy permission route alone cannot authorize either interpretation of that request', async (t) => {
  const p = await pair(t);
  const id = randomUUID();
  p.remember('default');
  // The old Hub registered exactly this payload for both an inherited and
  // an explicit default, even if the Node rejected it before claiming it.
  p.center.store.registerOperation(id, p.remote.store.id, localId, 'message', {
    text: 'message',
    settings: explicit.settings,
  });
  await p.reopen();
  const route = p.center.store.operationRoute(id);
  assert.ok(route);
  await assert.rejects(p.send(id), conflict);
  await assert.rejects(p.send(id, explicit), conflict);
  assert.deepEqual(p.center.store.operationRoute(id), route);
  assert.equal(p.remote.journal.hasOperation(id), false);
  assert.equal(p.calls.length, 0);
  assert.deepEqual(p.preferences(), both('default', 1));
  await assert.rejects(p.center.client.operation(id), { code: 'delivery_unknown', status: 409 });
});

test('federated model requests cache on the owning node and authorize every reply catalog read', async (t) => {
  const p = await pair(t);
  assert.equal((await p.center.client.replyModels(p.id)).current?.model, 'native-1');
  assert.equal((await p.center.client.replyModels(p.id)).current?.model, 'native-1');
  assert.equal(
    (await p.center.client.replyModels(p.id, { refresh: true })).current?.model,
    'native-2',
  );
  assert.equal(p.state.modelRefresh, true);

  const deviceId = p.remote.store.id;
  const listing = await p.center.client.createModels('codexlike', undefined, { deviceId });
  assert.equal(listing.models[0].id, 'available');
  await p.center.client.createModels('codexlike', undefined, { deviceId });
  assert.equal(p.state.modelReads, 3);
  await p.center.client.createModels('codexlike', undefined, { deviceId, refresh: true });
  assert.equal(p.state.modelReads, 4);
  assert.equal(p.state.modelRefresh, true);

  p.state.visible = false;
  await assert.rejects(p.center.client.replyModels(p.id), { code: 'session_not_found' });
});

test('remote sendNowIfBusy synthesized steer replays idempotently after turn ends while preserving remote auth and lock checks', async (t) => {
  const p = await pair(t);
  assert.equal(
    p.center.hub.deviceCapabilities(p.remote.store.id).sendDeliveryIdentity,
    true,
    'paired node must advertise sendDeliveryIdentity through Hub handshake',
  );
  p.state.running = true;
  const id = randomUUID();

  // Attempt 1: running remote session with sendNowIfBusy: true synthesizes steer delivery
  const first = await p.center.client.send(p.id, 'remote snib steer', id, { sendNowIfBusy: true });
  assert.deepEqual(first, { nativeId, turnId: activeTurn });
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.calls[0].delivery, { mode: 'steer', turnId: activeTurn });

  // Attempt 2: turn finishes (session becomes idle) -> replay same requestId converges idempotently without 409!
  p.state.running = false;
  const replayed = await p.center.client.send(p.id, 'remote snib steer', id, {
    sendNowIfBusy: true,
  });
  assert.deepEqual(replayed, first);
  assert.equal(p.calls.length, 1);

  // Attempt 3: plain replay WITHOUT sendNowIfBusy (legacy fallback disabled) proves remote node
  // natively persisted identityDelivery: null and converged in a single send RPC!
  const plainReplay = await p.center.client.send(p.id, 'remote snib steer', id);
  assert.deepEqual(plainReplay, first);
  assert.equal(p.calls.length, 1);

  // Remote visibility / authorization check is NEVER bypassed on replay
  p.state.visible = false;
  await assert.rejects(
    p.center.client.send(p.id, 'remote snib steer', id, { sendNowIfBusy: true }),
    { code: 'session_not_found', status: 404 },
  );
  p.state.visible = true;

  // Tampered text under the same requestId still rejects with 409 request_conflict
  await assert.rejects(
    p.center.client.send(p.id, 'tampered snib text', id, { sendNowIfBusy: true }),
    conflict,
  );
  assert.equal(p.calls.length, 1);
});

test('P1-11: federated send accepts extended Receipt fields and commits controlled assets & InputBinding on remote Node (zero-404 cross-device image)', async (t) => {
  const p = await pair(t);
  p.remember('default');
  p.state.extraReceiptFields = {
    clientMessageId: 'client-msg-remote-1',
    nativeGroupId: 'ng-remote-1',
    inputProofKind: 'native-echo',
    redirectedFromSessionId: 'codexlike.old.session',
    redirectedToSessionId: localId,
  };
  const png = createSolidPng('remote-shot.png', 24, 24, [40, 120, 220]);
  const reqId = randomUUID();

  // Policy-bearing send with image must NOT fail with 502 delivery_unknown!
  const receipt = await p.send(
    reqId,
    { images: [{ mediaType: png.mimeType, data: png.buffer.toString('base64') }] },
    'Inspect remote screenshot',
  );
  assert.equal(receipt.nativeId, nativeId);
  assert.equal(receipt.nativeGroupId, 'ng-remote-1');
  assert.equal(receipt.inputProofKind, 'native-echo');
  assert.equal(receipt.clientMessageId, 'client-msg-remote-1');
  assert.equal(receipt.redirectedFromSessionId, 'codexlike.old.session');
  assert.equal(receipt.redirectedToSessionId, localId);
  assert.equal(receipt.assetIds?.length, 1, 'remote node must commit & return durable assetIds');
  assert.equal(p.state.receivedAssetCount, 1, 'remote adapter must receive controlledAssets');
  const assetId = receipt.assetIds![0]!;
  assert.match(assetId, /^[a-f0-9]{64}$/);

  // Remote node InputBinding was staged & bound on receipt reconciliation.
  const nodeBinding = p.remote.journal.inputBindings.getByOperation(reqId);
  assert.ok(nodeBinding);
  assert.equal(nodeBinding.state, 'bound');
  assert.equal(nodeBinding.nativeGroupId, 'ng-remote-1');
  assert.equal(nodeBinding.assets?.length, 1);
  assert.equal(nodeBinding.assets?.[0]?.assetId, assetId);

  // Hub GET /api/sessions/<remoteId>/images/<assetId> succeeds 200 directly from remote controlled asset store!
  const imgRes = await fetch(
    `${p.center.url}/api/sessions/${encodeURIComponent(p.id)}/images/${assetId}`,
    { headers: { Authorization: `Bearer ${p.center.journal.token}` } },
  );
  assert.equal(imgRes.status, 200, 'cross-device controlled asset read must succeed without 404');
  assert.equal(imgRes.headers.get('content-type'), 'image/webp');
  const imgBytes = new Uint8Array(await imgRes.arrayBuffer());
  assert.ok(imgBytes.byteLength > 0);
  // RIFF....WEBP magic header confirms normalized controlled raster image bytes were served intact.
  assert.equal(Buffer.from(imgBytes.slice(0, 4)).toString('ascii'), 'RIFF');
  assert.equal(Buffer.from(imgBytes.slice(8, 12)).toString('ascii'), 'WEBP');

  // Remote operation lookup also returns binding summary.
  const op = await p.center.client.operation(reqId);
  assert.equal(op.state, 'completed');
  assert.equal(op.binding?.state, 'bound');
  assert.deepEqual(op.binding?.assetIds, [assetId]);
});

test('P0-3: device-wire eventBatchSchema and sessionSchema reject unsafe lastFailure links and sanitize valid URLs/detail', () => {
  const epoch = randomUUID();
  const baseEvent = {
    cursor: 1,
    sessionId: localId,
    agent: 'codexlike',
    observedAt: '2026-12-30T00:00:00.000Z',
    type: 'session.activity' as const,
    source: 'snapshot' as const,
  };

  // Reject javascript: link in event.lastFailure
  const badDirect = eventBatchSchema.safeParse({
    epoch,
    rows: [
      {
        cwd: '/tmp/work',
        event: {
          ...baseEvent,
          lastFailure: {
            kind: 'auth_required',
            detail: 'Verify account',
            links: [{ url: 'javascript:alert(1)', label: 'XSS' }],
            retryable: false,
          },
        },
      },
    ],
  });
  assert.equal(badDirect.success, false, 'eventBatchSchema must reject javascript: links');

  // Reject javascript: link smuggled in event.payload.lastFailure
  const badPayload = eventBatchSchema.safeParse({
    epoch,
    rows: [
      {
        cwd: '/tmp/work',
        event: {
          ...baseEvent,
          payload: {
            lastFailure: {
              kind: 'auth_required',
              detail: 'Verify account',
              links: [{ url: 'javascript:alert(1)' }],
              retryable: false,
            },
          },
        },
      },
    ],
  });
  assert.equal(badPayload.success, false, 'eventBatchSchema must reject payload.lastFailure XSS');

  // Reject data: link in sessionSchema.lastFailure
  const badSession = sessionSchema.safeParse({
    id: localId,
    nativeId,
    agent: 'codexlike',
    title: 'Bad Session',
    cwd: '/tmp/work',
    updatedAt: '2026-12-30T00:00:00.000Z',
    activity: { state: 'failed' },
    lastFailure: {
      kind: 'auth_required',
      detail: 'Login needed',
      links: [{ url: 'data:text/html,<script>alert(1)</script>' }],
      retryable: false,
    },
  });
  assert.equal(badSession.success, false, 'sessionSchema must reject data: links');

  // Accept valid https link while stripping credentials from URL & detail
  const goodBatch = eventBatchSchema.safeParse({
    epoch,
    rows: [
      {
        cwd: '/tmp/work',
        event: {
          ...baseEvent,
          lastFailure: {
            kind: 'auth_required',
            detail:
              'Visit https://user:secret@auth.example.com/go?code=oauth999#sk-proj-1234567890abcdef',
            links: [
              {
                url: 'https://user:secret@auth.example.com/go?ok=1&X-Amz-Signature=sig123#access_token%3Dtok999',
                label: 'Verify',
              },
            ],
            retryable: false,
          },
        },
      },
    ],
  });
  assert.equal(goodBatch.success, true);
  const sanitizedFailure = goodBatch.data.rows[0]!.event.lastFailure!;
  assert.ok(!sanitizedFailure.detail.includes('secret'));
  assert.ok(!sanitizedFailure.detail.includes('oauth999'));
  assert.ok(!sanitizedFailure.detail.includes('sk-proj-1234567890abcdef'));
  assert.deepEqual(sanitizedFailure.links, [
    { url: 'https://auth.example.com/go?ok=1', label: 'Verify' },
    { url: 'https://auth.example.com/go' },
  ]);
});
