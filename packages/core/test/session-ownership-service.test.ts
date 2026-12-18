import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  PierError,
  type Adapter,
  type ExternalSessionOwnershipSnapshot,
  type NativeChange,
  type NativeSession,
} from '../src/index.ts';
import { PierService } from '../src/service.ts';
import { MAX_REF_CACHE_PER_ADAPTER, ServiceOwnership } from '../src/session-ownership-service.ts';
import { SqliteSessionOwnershipStore } from '../../../apps/daemon/src/session-ownership-store.ts';

const storage = '/isolated/native';
const ref = { family: 'sample', storage, nativeId: 'native-one' };
const nativeSession: NativeSession = {
  nativeId: ref.nativeId,
  title: 'Native',
  cwd: '/project',
  updatedAt: '2026-12-18T00:00:00.000Z',
};
const id = (agent: string, source: string, nativeId: string) =>
  `${agent}.${createHash('sha256').update(source).digest('hex').slice(0, 24)}.${nativeId}`;
const nativeId = id('sample', storage, ref.nativeId);
const ownerId = id('manager', '/isolated/owner', 'owner-one');
function snapshot(claim = true): ExternalSessionOwnershipSnapshot {
  return {
    revision: 'r1',
    claims: claim ? [{ ref, ownerNativeId: 'owner-one', evidenceVersion: 'v1' }] : [],
    reservations: [],
    coverage: [{ scope: { family: ref.family, storage }, state: 'complete' }],
  };
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'pier-service-ownership-'));
  const store = new SqliteSessionOwnershipStore(directory);
  const calls: string[] = [];
  let inventory: ExternalSessionOwnershipSnapshot | Error = snapshot();
  let listener: ((change: NativeChange) => void) | undefined;
  const native: Adapter = {
    agent: 'sample',
    nativeSessionRef: (nativeId) => ({ ...ref, nativeId }),
    list: async () => [nativeSession],
    locate: async (nativeId) => ({ nativeId, cwd: '/project' }),
    lookup: async () => nativeSession,
    read: async () => {
      calls.push('read');
      return { session: nativeSession, access: { mode: 'reply' }, messages: [] };
    },
    send: async (nativeId) => {
      calls.push('send');
      return { nativeId };
    },
    observe: async (callback) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    interrupt: async () => {
      calls.push('interrupt');
    },
    decideApproval: async () => {
      calls.push('approval');
    },
    answerQuestion: async () => {
      calls.push('question');
    },
    replyModels: async () => {
      calls.push('models');
      return { models: [] };
    },
  };
  const ownerSession = { ...nativeSession, nativeId: 'owner-one' };
  const owner: Adapter = {
    ...native,
    agent: 'manager',
    nativeSessionRef: undefined,
    observe: undefined,
    list: async () => [ownerSession],
    lookup: async () => ownerSession,
    read: async () => ({ session: ownerSession, access: { mode: 'reply' }, messages: [] }),
    externalSessionOwnership: async () => {
      if (inventory instanceof Error) throw inventory;
      return inventory;
    },
  };
  const bindings = [
    { adapter: native, source: storage },
    { adapter: owner, source: '/isolated/owner' },
  ];
  const service = new PierService(bindings, () => true, { ownership: store });
  return {
    directory,
    store,
    service,
    native,
    owner,
    calls,
    bindings,
    setInventory: (next: ExternalSessionOwnershipSnapshot | Error) => {
      inventory = next;
    },
    emit: (change: NativeChange) => listener?.(change),
    close: async () => {
      await service.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('direct-ID-first alias guard covers all read/media/history/model/control entries without invoking native source', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const denied = { code: 'session_owned_elsewhere', status: 409 };
  const operations = [
    () => f.service.authorize(nativeId),
    () => f.service.read(nativeId),
    () => f.service.readObserved(nativeId, { changedTurns: [], rewritten: false }),
    () => f.service.readHistory(nativeId, { turns: 1, before: 'cursor' }),
    () =>
      f.service.readToolBody(nativeId, {
        turnId: 'turn',
        itemId: 'item',
        revision: 'a'.repeat(64),
      }),
    () => f.service.readImage(nativeId, 'a'.repeat(64)),
    () => f.service.readHtml(nativeId, 'a'.repeat(64)),
    () => f.service.readArtifact(nativeId, '/project/file'),
    () => f.service.replyModels(nativeId),
    () => f.service.sessionPermissionModes(nativeId),
    () => f.service.prepareSend(nativeId, 'not delivered'),
    () => f.service.prepareInterrupt(nativeId, 'turn'),
    () => f.service.inspectApprovals(nativeId),
    () => f.service.prepareDecision(nativeId, 'key', 'accept'),
    () =>
      f.service.prepareAnswer(
        nativeId,
        { key: 'question', action: 'submit', answers: {} },
        'request',
      ),
  ];
  for (const operation of operations) await assert.rejects(operation(), denied);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(
    (await f.service.list()).sessions.map(({ id }) => id),
    [ownerId],
  );
  assert.equal(f.service.visibleRecord(nativeId, '/project'), false);
  assert.throws(() => f.service.authorizeRecord(nativeId, '/project'), denied);
});

test('prepare does not pin ownership: every send/control deliver rechecks fresh claim inventory', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.setInventory(snapshot(false));
  const prepared = [
    await f.service.prepareSend(nativeId, 'never resend'),
    await f.service.prepareInterrupt(nativeId, 'turn'),
    await f.service.prepareDecision(nativeId, 'approval', 'accept'),
    await f.service.prepareAnswer(
      nativeId,
      { key: 'question', action: 'submit', answers: {} },
      'request',
    ),
  ];
  f.setInventory(snapshot());
  for (const operation of prepared)
    await assert.rejects(operation.deliver(), { code: 'session_owned_elsewhere' });
  assert.deepEqual(f.calls, []);
});

test('offline/list failure and claimant uninstall preserve exact aliases on a fresh service', async (t) => {
  const f = await fixture();
  t.after(f.close);
  await f.service.initializeOwnership();
  f.setInventory(new Error('offline'));
  f.owner.list = async () => {
    throw new PierError('source_offline', 'Offline.', 503);
  };
  assert.equal(
    (await f.service.list()).sessions.some(({ id }) => id === nativeId),
    false,
  );
  await assert.rejects(f.service.prepareSend(nativeId, 'never native'), {
    code: 'session_owned_elsewhere',
  });
  const fresh = new PierService([f.bindings[0]], () => true, { ownership: f.store });
  await assert.rejects(fresh.read(nativeId), { code: 'session_owned_elsewhere' });
  await assert.rejects(fresh.prepareSend(nativeId, 'never native'), {
    code: 'session_owned_elsewhere',
  });
  assert.deepEqual(f.calls, []);
});

test('conflicting claimant sessions and native history remain readable with no write capabilities', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const another = {
    ...f.owner,
    agent: 'manager-two',
    externalSessionOwnership: async () => snapshot(),
  };
  const service = new PierService(
    [...f.bindings, { adapter: another, source: '/isolated/second' }],
    () => true,
    { ownership: f.store },
  );
  const catalog = await service.list();
  assert.equal(catalog.issues.filter(({ code }) => code === 'ownership_conflict').length, 2);
  for (const publicId of [nativeId, ownerId, id('manager-two', '/isolated/second', 'owner-one')]) {
    const detail = await service.read(publicId);
    assert.equal(detail.access.mode, 'read-only');
    assert.equal(detail.canReview, false);
    assert.equal(detail.canConfigureReply, false);
    await assert.rejects(service.prepareSend(publicId, 'blocked'), { code: 'ownership_conflict' });
  }
});

test('candidate enumeration precedes fresh inventory; reservation quarantines only unpublished identities', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.setInventory(snapshot(false));
  await f.service.list(); // verify and persist one healthy native session
  const freshSession = { ...nativeSession, nativeId: 'native-new' };
  const order: string[] = [];
  f.native.list = async () => {
    order.push('enumerate');
    return [nativeSession, freshSession];
  };
  f.owner.externalSessionOwnership = async ({ candidates }) => {
    order.push('inventory');
    assert.equal(candidates.length, 2);
    return {
      ...snapshot(false),
      reservations: [
        {
          scope: { family: ref.family, storage },
          cwd: '/project',
          ownerNativeId: 'owner-one',
          evidenceVersion: 'pending',
          reason: 'identity-pending',
        },
      ],
    };
  };
  const catalog = await f.service.list();
  assert.deepEqual(order, ['enumerate', 'inventory']);
  assert.equal(
    catalog.sessions.some(({ id }) => id === nativeId),
    true,
  );
  const pendingId = id('sample', storage, freshSession.nativeId);
  assert.equal(
    catalog.sessions.some(({ id }) => id === pendingId),
    false,
  );
});

test('alias native transitions are filtered before observer publication, with explicit diagnostic', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const observed: string[] = [];
  const errors: unknown[] = [];
  const stop = await f.service.observe(
    (id) => observed.push(id),
    (_agent, error) => errors.push(error),
  );
  t.after(stop);
  f.emit({
    nativeId: ref.nativeId,
    scope: 'messages',
    transition: { type: 'turn.started', turnId: 'turn' },
  });
  // Wait for the queued authorization inventory without time-based ownership inference.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(observed, []);
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as PierError).code, 'session_owned_elsewhere');
});

test('claimant without explicit store fails construction; visibility is checked before alias disclosure', async (t) => {
  const f = await fixture();
  t.after(f.close);
  assert.throws(() => new PierService(f.bindings, () => true), /explicit durable/);
  const privateService = new PierService(f.bindings, () => false, { ownership: f.store });
  await assert.rejects(privateService.read(nativeId), { code: 'session_not_found', status: 404 });
});

test('last synchronous send guard rejects a claim committed while permission validation was awaiting', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.setInventory(snapshot(false));
  const prepared = await f.service.prepareSend(nativeId, 'blocked', undefined, {
    permissionMode: 'manual',
  });
  f.native.permissionModes = async () => {
    f.setInventory(snapshot());
    await f.service.list();
    return [{ id: 'manual', label: 'Manual', description: 'Fixture permission.' }];
  };
  await assert.rejects(prepared.deliver(), { code: 'session_owned_elsewhere' });
  assert.deepEqual(f.calls, []);
});

test('a native reference identity mismatch fails at the producer boundary before history or delivery', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.native.nativeSessionRef = () => ({ ...ref, nativeId: 'incorrect-native' });
  await assert.rejects(f.service.read(nativeId), { code: 'source_identity_mismatch', status: 502 });
  await assert.rejects(f.service.prepareSend(nativeId, 'blocked'), {
    code: 'source_identity_mismatch',
  });
  assert.deepEqual(f.calls, []);
});

test('catalog scans derive each native reference once per adapter and native id', async (t) => {
  const f = await fixture();
  t.after(f.close);
  let refCalls = 0;
  const originalRef = f.native.nativeSessionRef;
  assert.ok(originalRef);
  f.native.nativeSessionRef = (nativeId) => {
    refCalls += 1;
    return originalRef(nativeId);
  };

  await f.service.list();
  assert.equal(refCalls, 1);
  await f.service.list();
  assert.equal(refCalls, 1, 'steady scans must not re-derive an unchanged identity ref');

  const second: NativeSession = { ...nativeSession, nativeId: 'native-two' };
  f.native.list = async () => [nativeSession, second];
  await f.service.list();
  assert.equal(refCalls, 2, 'a newly seen native id derives its ref once');
  await f.service.list();
  assert.equal(refCalls, 2);
});

test('per-adapter nativeSessionRef cache evicts the oldest entry once capped', async () => {
  let refCalls = 0;
  const adapter: Adapter = {
    agent: 'sample',
    nativeSessionRef: (id) => {
      refCalls += 1;
      return { family: 'sample', storage, nativeId: id };
    },
    list: async () => [],
    lookup: async () => nativeSession,
    read: async () => ({ session: nativeSession, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
  };
  const source = 'sample.cap';
  const ownership = new ServiceOwnership(new Map([[source, adapter]]));

  for (let i = 0; i < MAX_REF_CACHE_PER_ADAPTER; i += 1) {
    await ownership.candidate({ source, nativeId: `native-${i}` }, adapter, { cwd: '/project' });
  }
  assert.equal(refCalls, MAX_REF_CACHE_PER_ADAPTER);

  // Entry 0 is still cached before overflow.
  await ownership.candidate({ source, nativeId: 'native-0' }, adapter, { cwd: '/project' });
  assert.equal(refCalls, MAX_REF_CACHE_PER_ADAPTER);

  // Inserting one more entry exceeds the cap and evicts the oldest key ('native-0').
  await ownership.candidate({ source, nativeId: `native-${MAX_REF_CACHE_PER_ADAPTER}` }, adapter, {
    cwd: '/project',
  });
  assert.equal(refCalls, MAX_REF_CACHE_PER_ADAPTER + 1);

  // Entry 1 remains cached, while entry 0 must be re-derived.
  await ownership.candidate({ source, nativeId: 'native-1' }, adapter, { cwd: '/project' });
  assert.equal(refCalls, MAX_REF_CACHE_PER_ADAPTER + 1);
  await ownership.candidate({ source, nativeId: 'native-0' }, adapter, { cwd: '/project' });
  assert.equal(refCalls, MAX_REF_CACHE_PER_ADAPTER + 2);
});

test('cold claimant inventory with no scope facts fails before catalog or observation is exposed and recovers on retry', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const scans: string[] = [];
  const originalList = f.native.list;
  f.native.list = async (reportIssue, scan) => {
    scans.push(scan ?? 'default');
    return originalList(reportIssue, scan);
  };
  f.setInventory(new Error('unavailable'));
  await assert.rejects(f.service.initializeOwnership(), {
    code: 'ownership_unavailable',
    status: 503,
  });
  assert.deepEqual(scans, ['indexed']);
  assert.deepEqual(f.calls, []);
  f.setInventory(snapshot());
  await f.service.initializeOwnership();
  assert.deepEqual(scans, ['indexed', 'indexed']);
  assert.deepEqual(
    (await f.service.list()).sessions.map(({ id }) => id),
    [ownerId],
  );
});

test('observe bypasses per-event ownership authorization for adapters without nativeSessionRef', async (t) => {
  const f = await fixture();
  t.after(f.close);
  let independentListener: ((change: NativeChange) => void) | undefined;
  let lookupCalls = 0;
  let inventoryCalls = 0;
  const independentSession: NativeSession = {
    nativeId: 'ind-1',
    title: 'Independent',
    cwd: '/project',
    updatedAt: '2026-12-18T00:00:00.000Z',
  };
  const independent: Adapter = {
    agent: 'independent',
    list: async () => [independentSession],
    locate: async () => {
      lookupCalls += 1;
      throw new PierError('session_not_found', 'missing', 404);
    },
    lookup: async () => {
      lookupCalls += 1;
      throw new PierError('session_not_found', 'missing', 404);
    },
    read: async () => ({ session: independentSession, access: { mode: 'reply' }, messages: [] }),
    send: async (nativeId) => ({ nativeId }),
    observe: async (callback) => {
      independentListener = callback;
      return () => {
        independentListener = undefined;
      };
    },
  };
  const service = new PierService(
    [
      { adapter: independent, source: '/isolated/independent' },
      {
        adapter: {
          ...f.owner,
          externalSessionOwnership: async () => {
            inventoryCalls += 1;
            return snapshot(false);
          },
        },
        source: '/isolated/owner',
      },
    ],
    () => true,
    { ownership: f.store },
  );
  const observed: string[] = [];
  const errors: unknown[] = [];
  const stop = await service.observe(
    (sessionId) => observed.push(sessionId),
    (_agent, error) => errors.push(error),
  );
  t.after(stop);
  independentListener?.({ nativeId: 'ind-1', scope: 'messages' });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(observed.length, 1);
  assert.equal(errors.length, 0);
  assert.equal(lookupCalls, 0);
  assert.equal(inventoryCalls, 0);
});
