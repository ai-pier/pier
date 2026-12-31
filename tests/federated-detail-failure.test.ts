import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { remoteSession } from '../apps/daemon/src/device-hub.ts';
import { eventBatchSchema, sessionSchema } from '../apps/daemon/src/device-wire.ts';
import type { Adapter, NativeSession, SessionTurnFailure } from '../packages/core/src/index.ts';
import { runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { startFederatedDevice } from './fixtures/federated-device.ts';
import { until } from './fixtures/wait.ts';

test('remote Detail.lastFailure follows the session and event wire contract', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-detail-failure-'));
  const session: NativeSession = {
    nativeId: randomUUID(),
    title: 'Remote detail',
    cwd: root,
    updatedAt: '2026-12-30T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codexlike',
    async list() {
      return [session];
    },
    async lookup(id) {
      assert.equal(id, session.nativeId);
      return session;
    },
    async read() {
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send() {
      throw new Error('Unexpected send');
    },
  };
  const hub = await startFederatedDevice(adapter, join(root, 'hub'), 'Hub', 'local');
  const node = await startFederatedDevice(adapter, join(root, 'node'), 'Node', 'remote');
  t.after(async () => {
    await node.server.close();
    await hub.server.close();
    await rm(root, { recursive: true, force: true });
  });
  const localId = runtimeSourcePrefix(adapter.agent, 'remote') + '.' + session.nativeId;
  const id = remoteSession(node.store.id, localId);
  const invitation = await hub.client.deviceInvitation(hub.url);
  await node.client.joinDevice(invitation.link);
  await until(() => hub.hub.online(node.store.id), 'device connection');

  // Inject after local normalization so only the top-level RPC field carries the raw value.
  let failure: SessionTurnFailure | undefined;
  const read = node.service.read.bind(node.service);
  node.service.read = async (sessionId, options) => {
    const detail = await read(sessionId, options);
    return failure ? { ...detail, lastFailure: failure } : detail;
  };

  await t.test('older nodes can omit the field', async () => {
    const detail = await hub.client.read(id);
    assert.equal(detail.session.id, id);
    assert.equal(Object.hasOwn(detail, 'lastFailure'), false);
  });

  const raw: SessionTurnFailure = {
    kind: 'auth_required',
    detail: '  Verify\n  account   Bearer example123456  ',
    links: [{ url: 'https://auth.example.test/go?ok=1&code=example123', label: '  Verify  ' }],
    retryable: false,
  };
  await t.test('normalizes text and links across the Node, Hub and SDK round trip', async () => {
    failure = raw;
    const detail = await hub.client.read(id);
    assert.equal(detail.session.lastFailure, undefined);
    assert.deepEqual(detail.lastFailure, {
      kind: 'auth_required',
      detail: 'Verify account Bearer [REDACTED]',
      links: [{ url: 'https://auth.example.test/go?ok=1', label: 'Verify' }],
      retryable: false,
    });
    const summary = sessionSchema.parse({
      ...session,
      id: localId,
      agent: adapter.agent,
      lastFailure: raw,
    });
    const event = {
      cursor: 1,
      sessionId: localId,
      agent: adapter.agent,
      observedAt: session.updatedAt,
      type: 'session.activity',
      source: 'snapshot',
      lastFailure: raw,
      payload: { lastFailure: raw },
    };
    const batch = eventBatchSchema.parse({ epoch: randomUUID(), rows: [{ cwd: root, event }] });
    assert.deepEqual(detail.lastFailure, summary.lastFailure);
    assert.deepEqual(detail.lastFailure, batch.rows[0].event.lastFailure);
    assert.deepEqual(detail.lastFailure, batch.rows[0].event.payload?.lastFailure);
  });

  await t.test('rejects invalid top-level values even with a valid session', async () => {
    for (const [value, path] of [
      [{ ...raw, links: [{ url: 'file:///tmp/example' }] }, ['links', 0, 'url']],
      [{ ...raw, detail: 'x'.repeat(513) }, ['detail']],
    ] satisfies [SessionTurnFailure, (string | number)[]][]) {
      failure = value;
      await assert.rejects(hub.service.read(id), (error: unknown) => {
        assert.ok(error instanceof Error && 'issues' in error);
        assert.equal(error.name, 'ZodError');
        assert.partialDeepStrictEqual(error.issues, [{ path: ['lastFailure', ...path] }]);
        return true;
      });
    }
  });
});
