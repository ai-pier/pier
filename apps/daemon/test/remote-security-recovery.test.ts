import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import type { Adapter, NativeSession, Operation, Receipt } from '@ai-pier/core';
import { PierError } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { buildServer } from '../src/server.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { FederatedService } from '../src/federated-service.ts';
import {
  registerDeviceSessionHandlers,
  type DeviceRequestHandler,
} from '../src/device-node-requests.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';
import type { PendingOperationSecurity } from '../src/storage/types.ts';
import type { DeviceHub } from '../src/device-hub.ts';

const nativeSession: NativeSession = {
  nativeId: 'native-one',
  cwd: '/isolated/project',
  title: 'Native',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

const adapter: Adapter = {
  agent: 'sample',
  list: async () => [nativeSession],
  lookup: async () => nativeSession,
  locate: async (nativeId) => ({ nativeId, cwd: nativeSession.cwd }),
  read: async () => ({ session: nativeSession, access: { mode: 'reply' }, messages: [] }),
  send: async (nativeId) => ({ nativeId }),
};

function fakeHub(): DeviceHub {
  return {
    store: {
      id: 'hub-local-id',
      name: 'Hub',
      joined: async () => undefined,
      get: async () => undefined,
      list: async () => [],
      listUplinks: async () => [],
      getUplink: async () => undefined,
      upsertUplink: async () => {
        throw new Error('upsertUplink not implemented in test stub');
      },
      updateUplink: async () => {
        throw new Error('updateUplink not implemented in test stub');
      },
      deleteUplink: async () => false,
      uplinkEventCursor: async (_id: string, _epoch: string, initial: number) => initial,
      saveUplinkEventCursor: async () => {},
      close: async () => {},
    },
    bindEvents() {},
    cachedSession: async () => undefined,
    onDeviceStatusChange() {
      return () => {};
    },
    onDeviceDisconnect() {
      return () => {};
    },
    close: async () => {},
  } as unknown as DeviceHub;
}

async function bootFederated() {
  const directory = await mkdtemp(join(tmpdir(), 'pier-b05-recovery-'));
  const events = new EventStore(directory);
  const journal = new SendJournal(directory);
  const hub = fakeHub();
  const service = new FederatedService(
    [{ adapter, source: '/isolated/sample' }],
    () => true,
    hub,
    journal,
  );
  const app = buildServer({ service, journal, events, plugins: [], hub });
  await app.ready();
  return {
    app,
    journal,
    service,
    directory,
    async close() {
      await app.close();
      events.close();
      journal.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('B05: remote fork persists security intent before RPC and reconciles lock/isolation on poll after delivery_unknown', async () => {
  const env = await bootFederated();
  const deviceId = randomUUID();
  const sourceLocalId = `sample.${'a'.repeat(24)}.source-native`;
  const forkedLocalId = `sample.${'b'.repeat(24)}.forked-real-1`;
  const sourceId = `device.${deviceId}.${sourceLocalId}`;
  const realForkedId = `device.${deviceId}.${forkedLocalId}`;
  const requestId = randomUUID();
  const order: string[] = [];
  const originalSave = env.journal.savePendingOperationSecurity.bind(env.journal);
  env.journal.savePendingOperationSecurity = ((rid: string, meta: PendingOperationSecurity) => {
    order.push('save');
    return originalSave(rid, meta);
  }) as typeof env.journal.savePendingOperationSecurity;
  Object.defineProperty(env.service, 'sessionPermissionModes', {
    configurable: true,
    value: async () => [{ id: 'read-only', label: 'Read-only', description: 'Read-only' }],
  });
  Object.defineProperty(env.service, 'remoteFork', {
    configurable: true,
    value: async () => {
      order.push('rpc');
      throw new PierError('delivery_unknown', '远程节点响应超时', 502);
    },
  });
  Object.defineProperty(env.service, 'remoteOperation', {
    configurable: true,
    value: async () =>
      ({
        state: 'completed',
        sessionId: `device.${deviceId}.sample.${'a'.repeat(24)}.${requestId}`,
        receipt: { sessionId: realForkedId },
      }) as unknown as Operation,
  });

  try {
    const forkRes = await env.app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sourceId)}/fork`,
      headers: {
        authorization: `Bearer ${env.journal.token}`,
        'content-type': 'application/json',
      },
      payload: {
        requestId,
        maxPermissionMode: 'read-only',
        visibility: 'hidden',
        ephemeral: true,
        delegatedOwnerId: 'alice',
      },
    });
    assert.ok(
      forkRes.statusCode >= 400,
      `fork RPC failure must surface, got ${forkRes.statusCode}: ${forkRes.body}`,
    );
    assert.deepEqual(order, ['save', 'rpc'], 'security intent must be durable before the RPC');
    assert.equal(
      env.journal.sessionPermissionLock(realForkedId),
      undefined,
      'lock must not be applied before the remote settlement is confirmed',
    );

    const opRes = await env.app.inject({
      method: 'GET',
      url: `/api/operations/${requestId}`,
      headers: { authorization: `Bearer ${env.journal.token}` },
    });
    assert.equal(opRes.statusCode, 200, opRes.body);
    assert.equal(
      env.journal.sessionPermissionLock(realForkedId)?.maxPermissionMode,
      'read-only',
      'poll reconciliation must restore the read-only ceiling lock',
    );
    assert.equal(
      env.journal.sessionPermissionMode(realForkedId),
      'read-only',
      'poll reconciliation must restore the remembered permission mode',
    );
    const isolation = env.journal.sessionIsolation(realForkedId);
    assert.equal(isolation?.visibility, 'hidden');
    assert.equal(isolation?.ephemeral, true);
    assert.equal(isolation?.delegatedOwnerId, 'alice');
    assert.equal(
      env.journal.applyPendingOperationSecurity(requestId, realForkedId),
      false,
      'security meta is consumed by reconciliation and must not reapply',
    );
  } finally {
    await env.close();
  }
});

test('B05: remote workspace create passes the ceiling to the node and reconciles it after timeout', async () => {
  const env = await bootFederated();
  const deviceId = randomUUID();
  const createdLocalId = `sample.${'d'.repeat(24)}.created-1`;
  const realSessionId = `device.${deviceId}.${createdLocalId}`;
  const requestId = randomUUID();
  let capturedPayload: Record<string, unknown> | undefined;
  Object.defineProperty(env.service, 'createRemoteSession', {
    configurable: true,
    value: async (
      _device: string,
      input: Record<string, unknown>,
      options?: { beforeDispatch?: () => void | Promise<void> },
    ) => {
      capturedPayload = input;
      await options?.beforeDispatch?.();
      throw new PierError('delivery_unknown', '远程节点响应超时', 502);
    },
  });
  Object.defineProperty(env.service, 'remoteOperation', {
    configurable: true,
    value: async () =>
      ({ state: 'completed', receipt: { sessionId: realSessionId } }) as unknown as Operation,
  });

  try {
    const createRes = await env.app.inject({
      method: 'POST',
      url: '/api/workspace/sessions',
      headers: {
        authorization: `Bearer ${env.journal.token}`,
        'content-type': 'application/json',
      },
      payload: {
        deviceId,
        agent: 'sample',
        cwd: '/isolated/project',
        text: 'create read-only child',
        requestId,
        pierMcp: 'read-write',
        maxPermissionMode: 'read-only',
      },
    });
    assert.ok(
      createRes.statusCode >= 400,
      `create RPC failure must surface, got ${createRes.statusCode}: ${createRes.body}`,
    );
    assert.equal(capturedPayload?.maxPermissionMode, 'read-only');
    assert.deepEqual(capturedPayload?.isolation, undefined);

    const opRes = await env.app.inject({
      method: 'GET',
      url: `/api/operations/${requestId}`,
      headers: { authorization: `Bearer ${env.journal.token}` },
    });
    assert.equal(opRes.statusCode, 200, opRes.body);
    assert.equal(env.journal.sessionPermissionLock(realSessionId)?.maxPermissionMode, 'read-only');
    assert.equal(env.journal.sessionPermissionMode(realSessionId), 'read-only');
  } finally {
    await env.close();
  }
});

interface CapturedHandler {
  schema: z.ZodType<unknown>;
  handler: (args: unknown) => Promise<unknown>;
}

function captureServe() {
  const handlers = new Map<string, CapturedHandler>();
  const serve = <T>(name: string, schema: z.ZodType<T>, handler: (args: T) => Promise<unknown>) => {
    handlers.set(name, {
      schema: schema as z.ZodType<unknown>,
      handler: handler as (args: unknown) => Promise<unknown>,
    });
  };
  return { serve, handlers };
}

test('B05: node fork wire enforces the passed child ceiling and persists the effective lock', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pier-b05-node-wire-'));
  const journal = new SendJournal(directory);
  const events = new EventStore(directory);
  t.after(async () => {
    events.close();
    journal.close();
    await rm(directory, { recursive: true, force: true });
  });
  const sourceLocalId = `sample.${'c'.repeat(24)}.source-native`;
  journal.lockSessionPermissionMode(sourceLocalId, 'read-only');
  const { serve, handlers } = captureServe();
  const mockService = {
    sessionPermissionModes: async () => [
      { id: 'read-only', label: 'Read Only', description: 'Read-only access' },
      { id: 'full-access', label: 'Full Access', description: 'Full access' },
    ],
    prepareFork: async () => ({
      session: 'sample.placeholder',
      cwd: '/isolated/project',
      agent: 'sample',
      deliver: async (onUpdate?: (id: string, update: unknown) => void) => {
        onUpdate?.('forked-real-1', { type: 'delta', messageId: 'orphan', text: 'late' });
        return {
          sessionId: 'forked-real-1',
          nativeId: 'forked-native-1',
        } satisfies Receipt;
      },
    }),
  } as unknown as PierService;
  registerDeviceSessionHandlers(serve as unknown as DeviceRequestHandler, {
    service: mockService,
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
  });
  const fork = handlers.get('fork');
  assert.ok(fork, 'fork handler must be registered');

  const escalated = fork.schema.parse({
    id: sourceLocalId,
    requestId: randomUUID(),
    maxPermissionMode: 'full-access',
  });
  await assert.rejects(
    () => fork.handler(escalated),
    (error: unknown) =>
      error instanceof PierError && error.code === 'permission_locked' && error.status === 403,
  );
  assert.equal(journal.sessionPermissionLock('forked-real-1'), undefined);

  const requestId = randomUUID();
  const accepted = fork.schema.parse({
    id: sourceLocalId,
    requestId,
    maxPermissionMode: 'read-only',
  });
  const receipt = (await fork.handler(accepted)) as Receipt;
  assert.equal(receipt.sessionId, 'forked-real-1');
  assert.deepEqual(
    events
      .replay(0)
      .rows.map(({ event }) => [event.sessionId, event.requestId, event.messageId, event.type]),
    [['forked-real-1', requestId, 'orphan', 'message.failed']],
  );
  assert.equal(
    journal.sessionPermissionLock('forked-real-1')?.maxPermissionMode,
    'read-only',
    'node must lock the real child session with the passed ceiling',
  );
});
