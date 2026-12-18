import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { refKey } from '@ai-pier/core/session-ownership';
import { type Adapter, type NativeSession, type StoredSessionClaim } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { SqliteSessionOwnershipStore } from '../src/session-ownership-store.ts';
import { EventStore } from '../src/event-store.ts';
import { SessionDirectory } from '../src/session-directory.ts';

const ref = { family: 'sample', storage: '/native/profile', nativeId: 'native-one' };
const scope = { family: ref.family, storage: ref.storage };
const owner = { source: 'owner.' + 'a'.repeat(24), nativeId: 'owned-one' };
const claim: StoredSessionClaim = { key: refKey(ref), ref, owner, evidenceVersion: 'v1' };

function nativeAdapter(onSend = () => {}): Adapter {
  const session: NativeSession = {
    nativeId: ref.nativeId,
    cwd: '/project',
    title: 'Native',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    agent: 'sample',
    async nativeSessionRef(nativeId) {
      return { ...ref, nativeId };
    },
    async list() {
      return [session];
    },
    async locate(nativeId) {
      return { nativeId, cwd: session.cwd };
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send(nativeId) {
      onSend();
      return { nativeId };
    },
  };
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ownership-'));
  const store = new SqliteSessionOwnershipStore(dir);
  return {
    dir,
    store,
    async close() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('claims, reservations, coverage, conflicts and published identities survive a fresh store', async () => {
  const f = await fixture();
  try {
    const conflict = { ...claim, owner: { ...owner, nativeId: 'other-owner' } };
    const state = {
      reservations: [
        {
          source: owner.source,
          scope,
          cwd: '/project',
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'v1',
          reason: 'identity-pending' as const,
        },
      ],
      coverage: [{ source: owner.source, scope, state: 'incomplete' as const }],
      known: [claim.key],
      conflicts: [claim, conflict],
    };
    await f.store.commit({ upserts: [claim], releases: [], ...state });
    await f.store.close();
    const fresh = new SqliteSessionOwnershipStore(f.dir);
    try {
      assert.deepEqual(await fresh.load(), [claim]);
      assert.deepEqual(await fresh.loadState(), state);
      await fresh.commit({ upserts: [], releases: [] });
      assert.deepEqual(
        await fresh.loadState(),
        state,
        'omitted state arrays preserve durable facts',
      );
    } finally {
      await fresh.close();
    }
  } finally {
    await f.close();
  }
});

test('explicit release removes only a persisted conflict owner, never the canonical claim', async () => {
  const f = await fixture();
  try {
    const competitor = { ...claim, owner: { ...owner, nativeId: 'other-owner' } };
    await f.store.commit({ upserts: [claim], releases: [], conflicts: [claim, competitor] });
    await f.store.commit({ upserts: [], releases: [{ key: claim.key, owner: competitor.owner }] });
    assert.deepEqual(await f.store.load(), [claim]);
    assert.deepEqual((await f.store.loadState()).conflicts, [claim]);
    await f.store.commit({ upserts: [], releases: [{ key: claim.key, owner }] });
    assert.deepEqual(await f.store.load(), []);
    assert.deepEqual((await f.store.loadState()).conflicts, []);
  } finally {
    await f.close();
  }
});

test('one transaction rejects competing owners without partially applying an unrelated claim or release', async () => {
  const f = await fixture();
  try {
    await f.store.commit({ upserts: [claim], releases: [] });
    const anotherRef = { ...ref, nativeId: 'native-two' };
    const another = { ...claim, key: refKey(anotherRef), ref: anotherRef };
    const conflict = { ...claim, owner: { ...owner, nativeId: 'competitor' } };
    await assert.rejects(f.store.commit({ upserts: [another, conflict], releases: [] }), {
      code: 'ownership_conflict',
    });
    assert.deepEqual(await f.store.load(), [claim]);
    await assert.rejects(
      f.store.commit({ upserts: [], releases: [{ key: claim.key, owner: conflict.owner }] }),
      { code: 'ownership_conflict' },
    );
    assert.deepEqual(await f.store.load(), [claim]);
    await f.store.commit({ upserts: [], releases: [{ key: claim.key, owner }] });
    assert.deepEqual(await f.store.load(), []);
  } finally {
    await f.close();
  }
});

test('independent SQLite writers cannot replace the owner and malformed records fail visibly', async () => {
  const f = await fixture();
  const second = new SqliteSessionOwnershipStore(f.dir);
  try {
    await f.store.commit({ upserts: [claim], releases: [] });
    await assert.rejects(
      second.commit({
        upserts: [{ ...claim, owner: { ...owner, nativeId: 'competitor' } }],
        releases: [],
      }),
      { code: 'ownership_conflict' },
    );
    await assert.rejects(
      second.commit({ upserts: [{ ...claim, key: '0'.repeat(64) }], releases: [] }),
      { code: 'ownership_store_corrupt' },
    );
    const db = new DatabaseSync(join(f.dir, 'events.sqlite'));
    try {
      db.prepare('UPDATE session_ownership_claims SET payload=?').run('{"invalid":true}');
    } finally {
      db.close();
    }
    await assert.rejects(second.load());
  } finally {
    await second.close();
    await f.close();
  }
});

test('fresh daemon blocks old native IDs before listing even with claimant unregistered', async () => {
  const f = await fixture();
  try {
    await f.store.commit({ upserts: [claim], releases: [] });
    await f.store.close();
    let writes = 0;
    const fresh = new SqliteSessionOwnershipStore(f.dir);
    const service = new PierService(
      [
        {
          adapter: nativeAdapter(() => {
            writes += 1;
          }),
          source: '/native/profile',
        },
      ],
      () => true,
      { ownership: fresh },
    );
    const id = service.runtimeRoots()[0].sourcePrefix + '.' + ref.nativeId;
    await assert.rejects(service.read(id), { code: 'session_owned_elsewhere', status: 409 });
    await assert.rejects(service.prepareSend(id, 'not delivered'), {
      code: 'session_owned_elsewhere',
      status: 409,
    });
    assert.equal(writes, 0);
    assert.deepEqual((await service.localList()).sessions, []);
    await service.close();
    await fresh.close();
  } finally {
    await f.close();
  }
});

test('the ownership barrier removes unhealthy-source cached aliases and blocks queued native transitions', async () => {
  const f = await fixture();
  const events = new EventStore(f.dir);
  try {
    const adapter = nativeAdapter();
    const service = new PierService([{ adapter, source: '/native/profile' }], () => true, {
      ownership: f.store,
    });
    const id = service.runtimeRoots()[0].sourcePrefix + '.' + ref.nativeId;
    const initial = await service.localList();
    events.catalog(initial, () => true, service.agents, { mode: 'reconcile', request: 0 });
    events.queueNative(id, { type: 'turn.started', turnId: 'turn-one' });
    await f.store.commit({ upserts: [claim], releases: [] });
    const canonical = await service.localList();
    events.configureSessionPublicationPolicy((sessionId, cwd) =>
      service.visibleRecord(sessionId, cwd),
    );
    const before = events.bounds().last;
    events.publishNative();
    assert.equal(
      events.page(before).length,
      0,
      'queued alias cannot escape after the ledger commit',
    );
    events.catalog(
      {
        ...canonical,
        issues: [{ agent: adapter.agent, code: 'source_unavailable', message: 'offline' }],
      },
      (sessionId, cwd) => service.visibleRecord(sessionId, cwd),
      service.agents,
      { mode: 'reconcile', request: 0 },
    );
    assert.equal(events.known(id), false);
    assert.deepEqual(events.catalogAfter(0)?.list.sessions, []);
    const directory = new SessionDirectory(events, service, new AbortController().signal);
    assert.deepEqual((await directory.local()).list.sessions, []);
    await service.close();
  } finally {
    events.close();
    await f.close();
  }
});

test('a persisted reservation delays a new alias after restart without hiding an already published native session', async () => {
  const f = await fixture();
  try {
    await f.store.commit({
      upserts: [],
      releases: [],
      reservations: [
        {
          source: owner.source,
          scope,
          cwd: '/project',
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'pending-v1',
          reason: 'identity-pending',
        },
      ],
      coverage: [{ source: owner.source, scope, state: 'complete' }],
      known: [refKey(ref)],
    });
    await f.store.close();
    const fresh = new SqliteSessionOwnershipStore(f.dir);
    try {
      const adapter = nativeAdapter();
      const existing = await adapter.lookup(ref.nativeId);
      adapter.list = async () => [existing, { ...existing, nativeId: 'new-native' }];
      const service = new PierService([{ adapter, source: '/native/profile' }], () => true, {
        ownership: fresh,
      });
      const source = service.runtimeRoots()[0].sourcePrefix;
      const list = await service.localList();
      assert.deepEqual(
        list.sessions.map(({ nativeId }) => nativeId),
        [ref.nativeId],
      );
      await assert.rejects(service.prepareSend(source + '.new-native', 'not delivered'), {
        code: 'identity_pending',
      });
      const detail = await service.read(source + '.' + ref.nativeId);
      assert.equal(detail.access.mode, 'read-only');
      await assert.rejects(service.prepareSend(source + '.' + ref.nativeId, 'healthy native'), {
        code: 'ownership_unavailable',
      });
      await service.close();
    } finally {
      await fresh.close();
    }
  } finally {
    await f.close();
  }
});

test('an inventory based on a stale generation cannot erase another process reservation or conflict', async () => {
  const f = await fixture();
  const second = new SqliteSessionOwnershipStore(f.dir);
  try {
    const firstSnapshot = await f.store.loadSnapshot();
    const secondSnapshot = await second.loadSnapshot();
    assert.equal(firstSnapshot.generation, secondSnapshot.generation);
    const competitor = { ...claim, owner: { ...owner, nativeId: 'competitor' } };
    const reservations = [
      {
        source: owner.source,
        scope,
        cwd: '/project',
        ownerNativeId: owner.nativeId,
        evidenceVersion: 'pending-v1',
        reason: 'identity-pending' as const,
      },
    ];
    await second.commit({
      upserts: [claim],
      releases: [],
      reservations,
      conflicts: [claim, competitor],
      expectedGeneration: secondSnapshot.generation,
    });
    await assert.rejects(
      f.store.commit({
        upserts: [],
        releases: [],
        reservations: [],
        conflicts: [],
        expectedGeneration: firstSnapshot.generation,
      }),
      { code: 'ownership_changed', status: 409 },
    );
    const fresh = await f.store.loadSnapshot();
    assert.equal(fresh.generation, firstSnapshot.generation + 1);
    assert.deepEqual(fresh.claims, [claim]);
    assert.deepEqual(fresh.state.reservations, reservations);
    assert.deepEqual(fresh.state.conflicts, [claim, competitor]);
    await f.store.commit({
      upserts: [],
      releases: [],
      known: [claim.key],
      expectedGeneration: fresh.generation,
    });
    assert.equal((await second.loadSnapshot()).generation, fresh.generation + 1);
  } finally {
    await second.close();
    await f.close();
  }
});

test('catalog publication cannot reinsert an alias after the visibility gate changes', async () => {
  const f = await fixture();
  const events = new EventStore(f.dir);
  try {
    const adapter = nativeAdapter();
    const service = new PierService([{ adapter, source: '/native/profile' }], () => true, {
      ownership: f.store,
    });
    const initial = await service.localList();
    const id = initial.sessions[0].id;
    events.catalog(initial, () => true, service.agents);
    await f.store.commit({ upserts: [claim], releases: [] });
    await service.localList();
    events.configureSessionPublicationPolicy((sessionId, cwd) =>
      service.visibleRecord(sessionId, cwd),
    );
    events.catalog(
      initial,
      (sessionId, cwd) => service.visibleRecord(sessionId, cwd),
      service.agents,
    );
    assert.equal(events.known(id), false);
    assert.deepEqual(events.catalogAfter(0)?.list.sessions, []);
    await service.close();
  } finally {
    events.close();
    await f.close();
  }
});

test('another daemon claim between inventory and publication closes every native publication entry', async () => {
  const f = await fixture();
  const second = new SqliteSessionOwnershipStore(f.dir);
  const events = new EventStore(f.dir);
  try {
    const adapter = nativeAdapter();
    const service = new PierService([{ adapter, source: '/native/profile' }], () => true, {
      ownership: f.store,
    });
    await service.initializeOwnership();
    const initial = await service.localList();
    const id = initial.sessions[0].id;
    events.configureSessionPublicationPolicy(
      (sessionId, cwd) => service.visibleRecord(sessionId, cwd),
      () => service.ownershipGeneration,
    );
    events.catalog(
      initial,
      (sessionId, cwd) => service.visibleRecord(sessionId, cwd),
      service.agents,
    );
    events.queueNative(id, { type: 'turn.started', turnId: 'late-turn' });
    const before = events.bounds().last;
    await second.commit({ upserts: [claim], releases: [] });
    assert.throws(
      () =>
        events.catalog(
          initial,
          (sessionId, cwd) => service.visibleRecord(sessionId, cwd),
          service.agents,
        ),
      { code: 'ownership_changed', status: 409 },
    );
    assert.throws(() => events.publishNative(), { code: 'ownership_changed' });
    assert.throws(() => events.publishHints(new Map([[id, 'messages']])), {
      code: 'ownership_changed',
    });
    assert.throws(
      () =>
        events.nativeText(
          { id, agent: adapter.agent, cwd: '/project' },
          {
            turnId: 'late-turn',
            itemId: 'item-one',
            observerId: 'native-connection',
            fromStart: true,
            text: 'not published',
          },
        ),
      { code: 'ownership_changed' },
    );
    assert.equal(events.page(before).length, 0);
    const afterClaim = await second.loadSnapshot();
    const directory = new SessionDirectory(events, service, new AbortController().signal);
    assert.deepEqual(
      (await directory.local()).list.sessions,
      [],
      'a cache read reloads the ledger without another inventory',
    );
    assert.equal(
      (await second.loadSnapshot()).generation,
      afterClaim.generation,
      'ledger refresh does not mutate the generation',
    );
    assert.equal(service.ownershipGeneration, afterClaim.generation);
    await service.close();
  } finally {
    events.close();
    await second.close();
    await f.close();
  }
});
