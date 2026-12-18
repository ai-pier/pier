import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Adapter } from '../src/adapter.ts';
import { PierError } from '../src/error.ts';
import { SessionOwnershipRegistry } from '../src/session-ownership-registry.ts';
import {
  refKey,
  sameOwner,
  scopeKey,
  type ExternalSessionOwnershipSnapshot,
  type NativeOwnershipCandidate,
  type NativeSessionRef,
  type SessionOwnershipCommit,
  type SessionOwnershipState,
  type SessionOwnershipSnapshot,
  type SessionOwnershipStore,
  type StoredSessionClaim,
} from '../src/session-ownership.ts';

class Ledger implements SessionOwnershipStore {
  claims: StoredSessionClaim[] = [];
  state: SessionOwnershipState = { reservations: [], coverage: [], known: [] };
  generation = 0;
  async load() {
    return structuredClone(this.claims);
  }
  async loadState() {
    return structuredClone(this.state);
  }
  async loadSnapshot(): Promise<SessionOwnershipSnapshot> {
    return structuredClone({ claims: this.claims, state: this.state, generation: this.generation });
  }
  async commit(input: SessionOwnershipCommit) {
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== this.generation)
      throw new PierError('ownership_changed', 'Ownership generation changed.', 409);
    const claims = this.claims.filter(
      (claim) =>
        !input.releases.some(
          (release) => release.key === claim.key && sameOwner(release.owner, claim.owner),
        ),
    );
    for (const entry of input.upserts) {
      const old = claims.find((claim) => claim.key === entry.key);
      if (old && !sameOwner(old.owner, entry.owner))
        throw new PierError('ownership_conflict', 'Competing ledger write.', 409);
      const index = claims.findIndex((claim) => claim.key === entry.key);
      if (index < 0) claims.push(entry);
      else claims[index] = entry;
    }
    this.claims = structuredClone(claims);
    this.state = structuredClone({
      reservations: input.reservations ?? this.state.reservations,
      coverage: input.coverage ?? this.state.coverage,
      known: input.known ?? this.state.known,
      conflicts: input.conflicts ?? this.state.conflicts ?? [],
    });
    this.generation += 1;
  }
  async close() {}
}

const nativeRef: NativeSessionRef = {
  family: 'codex',
  storage: '/profiles/native',
  nativeId: 'native-1',
};
const target = { source: 'codex.source', nativeId: nativeRef.nativeId };
const candidate: NativeOwnershipCandidate = { ref: nativeRef, cwd: '/workspace', known: false };
const owner = { source: 'managed.source', nativeId: 'owner-1' };
function adapter(agent = 'codex'): Adapter {
  return {
    agent,
    list: async () => [],
    lookup: async (nativeId) => ({
      nativeId,
      cwd: '/workspace',
      title: 'Session',
      updatedAt: '2026-12-18T00:00:00.000Z',
    }),
    locate: async (nativeId) => ({ nativeId, cwd: '/workspace' }),
    read: async (nativeId) => ({
      session: {
        nativeId,
        cwd: '/workspace',
        title: 'Session',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
  };
}
function inventory(
  overrides: Partial<ExternalSessionOwnershipSnapshot> = {},
): ExternalSessionOwnershipSnapshot {
  return {
    revision: 'v1',
    claims: [{ ref: nativeRef, ownerNativeId: owner.nativeId, evidenceVersion: 'v1' }],
    reservations: [],
    coverage: [{ scope: nativeRef, state: 'complete' }],
    ...overrides,
  };
}
function setup(store = new Ledger()) {
  let snapshot: ExternalSessionOwnershipSnapshot | Error = inventory();
  const claimant = adapter('managed');
  claimant.externalSessionOwnership = async () => {
    if (snapshot instanceof Error) throw snapshot;
    return snapshot;
  };
  const native = adapter();
  native.nativeSessionRef = (nativeId) => ({ ...nativeRef, nativeId });
  return {
    store,
    claimant,
    native,
    registry: new SessionOwnershipRegistry(
      [
        { source: target.source, adapter: native },
        { source: owner.source, adapter: claimant },
      ],
      store,
    ),
    setSnapshot(value: ExternalSessionOwnershipSnapshot | Error) {
      snapshot = value;
    },
  };
}

test('native ref digest includes family, storage and exact optional account partition', () => {
  assert.equal(
    refKey(nativeRef),
    createHash('sha256')
      .update(JSON.stringify(['codex', '/profiles/native', null, 'native-1']))
      .digest('hex'),
  );
  assert.notEqual(refKey(nativeRef), refKey({ ...nativeRef, family: 'claude' }));
  assert.notEqual(refKey(nativeRef), refKey({ ...nativeRef, storage: '/profiles/other' }));
  assert.notEqual(refKey(nativeRef), refKey({ ...nativeRef, scope: 'account-1' }));
  assert.notEqual(scopeKey(nativeRef), scopeKey({ ...nativeRef, scope: 'account-1' }));
  assert.throws(() => refKey({ ...nativeRef, nativeId: '' }), {
    code: 'invalid_ownership_identity',
  });
});

test('claimant registration requires an explicit store, not an implicit memory ledger', () => {
  const claimant = adapter('managed');
  claimant.externalSessionOwnership = async () => inventory();
  assert.throws(
    () => new SessionOwnershipRegistry([{ source: owner.source, adapter: claimant }]),
    /explicit durable/,
  );
  assert.doesNotThrow(
    () => new SessionOwnershipRegistry([{ source: target.source, adapter: adapter() }]),
  );
});

test('one precise claim excludes the native alias and rejects direct reads/writes', async () => {
  const { registry, store } = setup();
  assert.deepEqual(await registry.refresh([candidate]), []);
  assert.equal(store.claims.length, 1);
  assert.equal(registry.visible(target, candidate), false);
  assert.deepEqual(registry.resolve(target, candidate), {
    state: 'external',
    owner,
    ref: nativeRef,
  });
  assert.throws(() => registry.assert(target, candidate), {
    code: 'session_owned_elsewhere',
    status: 409,
  });
  assert.throws(() => registry.assert(target, candidate, true), {
    code: 'session_owned_elsewhere',
    status: 409,
  });
  assert.deepEqual(registry.resolve(owner), { state: 'local', owner });
  assert.doesNotThrow(() => registry.assert(owner, undefined, true));
});

test('offline inventory and absent records never release a committed claim', async () => {
  const { registry, setSnapshot, store } = setup();
  await registry.refresh([candidate]);
  setSnapshot(new Error('offline'));
  assert.equal((await registry.refresh([candidate]))[0]?.code, 'ownership_unavailable');
  assert.equal(registry.resolve(target, candidate).state, 'external');
  setSnapshot(inventory({ claims: [] }));
  await registry.refresh([candidate]);
  assert.equal(store.claims.length, 1);
  assert.throws(() => registry.assert(target, candidate, true), {
    code: 'session_owned_elsewhere',
  });
});

test('a fresh registry enforces durable claims even with the claimant unregistered', async () => {
  const { registry, store, native } = setup();
  await registry.refresh([candidate]);
  const restarted = new SessionOwnershipRegistry(
    [{ source: target.source, adapter: native }],
    store,
  );
  await restarted.initialize();
  await restarted.refresh([candidate]);
  assert.equal(restarted.visible(target, candidate), false);
  assert.throws(() => restarted.assert(target, candidate, true), {
    code: 'session_owned_elsewhere',
  });
});

test('only an explicit release by the declaring owner can return a native session', async () => {
  const { registry, setSnapshot, store } = setup();
  await registry.refresh([candidate]);
  setSnapshot(
    inventory({
      claims: [],
      releases: [{ ref: nativeRef, ownerNativeId: 'wrong-owner', evidenceVersion: 'release-1' }],
    }),
  );
  await registry.refresh([candidate]);
  assert.equal(registry.resolve(target, candidate).state, 'external');
  setSnapshot(
    inventory({
      claims: [],
      releases: [{ ref: nativeRef, ownerNativeId: owner.nativeId, evidenceVersion: 'release-2' }],
    }),
  );
  await registry.refresh([candidate]);
  assert.equal(store.claims.length, 0);
  assert.equal(registry.resolve(target, candidate).state, 'local');
});

test('competing owners become conflict, independent of load order; both are read-only', async () => {
  const store = new Ledger();
  const a = adapter('managed-a');
  const b = adapter('managed-b');
  a.externalSessionOwnership = async () => inventory();
  b.externalSessionOwnership = async () =>
    inventory({ claims: [{ ref: nativeRef, ownerNativeId: 'owner-2', evidenceVersion: 'v2' }] });
  const ownerB = { source: 'managed-b.source', nativeId: 'owner-2' };
  for (const reverse of [false, true]) {
    const bindings = [
      { source: owner.source, adapter: a },
      { source: ownerB.source, adapter: b },
    ];
    const registry = new SessionOwnershipRegistry(reverse ? bindings.reverse() : bindings, store);
    assert.equal(
      (await registry.refresh([candidate])).filter((issue) => issue.code === 'ownership_conflict')
        .length,
      2,
    );
    assert.equal(registry.resolve(target, candidate).state, 'conflict');
    for (const current of [target, owner, ownerB]) {
      assert.doesNotThrow(() =>
        registry.assert(current, current === target ? candidate : undefined),
      );
      assert.throws(
        () => registry.assert(current, current === target ? candidate : undefined, true),
        { code: 'ownership_conflict' },
      );
    }
  }
  assert.equal(store.claims.length, 0, 'competing ownership cannot be written into the ledger');
});

test('a new conflicting claim does not overwrite the durable owner', async () => {
  const { store, registry, claimant } = setup();
  await registry.refresh([candidate]);
  const another = adapter('managed-b');
  another.externalSessionOwnership = async () =>
    inventory({ claims: [{ ref: nativeRef, ownerNativeId: 'owner-2', evidenceVersion: 'v2' }] });
  const conflict = new SessionOwnershipRegistry(
    [
      { source: owner.source, adapter: claimant },
      { source: 'managed-b.source', adapter: another },
    ],
    store,
  );
  await conflict.refresh([candidate]);
  assert.equal(conflict.resolve(owner).state, 'conflict');
  assert.deepEqual(store.claims[0]?.owner, owner);
  const restarted = new SessionOwnershipRegistry([], store);
  await restarted.initialize();
  assert.equal(restarted.resolve(target, candidate).state, 'conflict');
  assert.throws(() => restarted.assert(owner, undefined, true), { code: 'ownership_conflict' });
});

test('incomplete scope coverage blocks shared-scope writes but leaves history and unrelated scopes alone', async () => {
  const { registry, setSnapshot } = setup();
  setSnapshot(inventory({ claims: [], coverage: [{ scope: nativeRef, state: 'incomplete' }] }));
  await registry.refresh([candidate]);
  assert.equal(registry.visible(target, candidate), true);
  assert.doesNotThrow(() => registry.assert(target, candidate));
  assert.throws(() => registry.assert(target, candidate, true), { code: 'ownership_unavailable' });
  const unrelated = { ...candidate, ref: { ...nativeRef, storage: '/another/profile' } };
  assert.doesNotThrow(() => registry.assert(target, unrelated, true));
  setSnapshot(inventory({ claims: [] }));
  await registry.refresh([candidate]);
  assert.doesNotThrow(() => registry.assert(target, candidate, true));
});

test('first-ref reservations suppress only unpublished same-scope same-directory candidates, durably', async () => {
  const { registry, setSnapshot, store, native } = setup();
  const healthy = { ...candidate, ref: { ...nativeRef, nativeId: 'healthy' } };
  setSnapshot(inventory({ claims: [] }));
  await registry.refresh([healthy]);
  await registry.markPublished([healthy]);
  setSnapshot(
    inventory({
      claims: [],
      reservations: [
        {
          scope: nativeRef,
          cwd: candidate.cwd,
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'pending-1',
          reason: 'identity-pending',
        },
      ],
    }),
  );
  await registry.refresh([candidate, healthy]);
  assert.equal(registry.visible(target, candidate), false);
  assert.throws(() => registry.assert(target, candidate, true), { code: 'identity_pending' });
  assert.equal(registry.resolve({ ...target, nativeId: 'healthy' }, healthy).state, 'local');
  assert.equal(
    registry.resolve(target, { ...candidate, cwd: '/another-workspace' }).state,
    'local',
  );
  const restarted = new SessionOwnershipRegistry(
    [{ source: target.source, adapter: native }],
    store,
  );
  await restarted.initialize();
  assert.equal(restarted.resolve(target, candidate).state, 'pending');
  assert.deepEqual(restarted.resolve({ ...target, nativeId: 'healthy' }, healthy), {
    state: 'pending',
    reasonCode: 'ownership_unavailable',
  });
  assert.equal(restarted.visible({ ...target, nativeId: 'healthy' }, healthy), true);
});

test('claimant must locate the declared owner before a new fact can enter the ledger', async () => {
  const { registry, claimant, store } = setup();
  claimant.locate = async () => ({ nativeId: 'different-id', cwd: '/workspace' });
  assert.equal((await registry.refresh([candidate]))[0]?.code, 'source_identity_mismatch');
  assert.equal(store.claims.length, 0);
  assert.throws(() => registry.assert(target, candidate, true), { code: 'ownership_unavailable' });
});

test('malformed inventories and corrupt persisted identities fail explicitly', async () => {
  const { registry, setSnapshot } = setup();
  setSnapshot(
    inventory({
      claims: [
        {
          ref: { ...nativeRef, storage: '' },
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'v1',
        },
      ],
    }),
  );
  assert.equal((await registry.refresh([candidate]))[0]?.code, 'invalid_ownership_identity');
  assert.throws(() => registry.assert(target, candidate, true), { code: 'ownership_unavailable' });
  const store = new Ledger();
  store.claims = [{ ref: nativeRef, key: 'bad-key', owner, evidenceVersion: 'v1' }];
  await assert.rejects(new SessionOwnershipRegistry([], store).initialize(), {
    code: 'ownership_store_corrupt',
  });
});

test('fresh inventories run after candidate enumeration rather than reusing a previous snapshot', async () => {
  const { registry, claimant } = setup();
  let calls = 0;
  claimant.externalSessionOwnership = async ({ candidates }) => {
    calls++;
    return inventory({ claims: candidates.length ? inventory().claims : [] });
  };
  await registry.refresh([]);
  assert.equal(registry.resolve(target, candidate).state, 'local');
  await registry.refresh([candidate]);
  assert.equal(calls, 2);
  assert.equal(registry.resolve(target, candidate).state, 'external');
});

test('a failed durable commit does not install phantom ownership', async () => {
  const store = new Ledger();
  const { registry } = setup(store);
  store.commit = async () => {
    throw new PierError('ownership_store_unavailable', 'Write failed.', 503);
  };
  await assert.rejects(registry.refresh([candidate]), { code: 'ownership_store_unavailable' });
  assert.equal(registry.resolve(target, candidate).state, 'local');
  assert.equal(store.claims.length, 0);
});

test('incomplete candidates cannot become previously published healthy identities', async () => {
  const { registry, setSnapshot, store } = setup();
  setSnapshot(inventory({ claims: [], coverage: [{ scope: nativeRef, state: 'incomplete' }] }));
  await registry.refresh([candidate]);
  await registry.markPublished([candidate]);
  assert.equal(registry.known(nativeRef), false);
  assert.deepEqual(store.state.known, []);
});

test('incomplete inventories cannot erase a pending reservation by omission', async () => {
  const { registry, setSnapshot, store } = setup();
  setSnapshot(
    inventory({
      claims: [],
      reservations: [
        {
          scope: nativeRef,
          cwd: candidate.cwd,
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'pending-1',
          reason: 'identity-pending',
        },
      ],
    }),
  );
  await registry.refresh([candidate]);
  await registry.refresh([candidate]);
  assert.equal(
    store.state.reservations.length,
    1,
    'repeated inventories replace the same reservation',
  );
  setSnapshot(inventory({ claims: [], coverage: [{ scope: nativeRef, state: 'incomplete' }] }));
  await registry.refresh([candidate]);
  assert.equal(store.state.reservations.length, 1);
  assert.deepEqual(registry.resolve(target, candidate), {
    state: 'pending',
    reasonCode: 'identity_pending',
  });
  setSnapshot(inventory({ claims: [] }));
  await registry.refresh([candidate]);
  assert.equal(store.state.reservations.length, 0);
});

test('a claimant with no available scope facts exposes a cold-start failure', async () => {
  const { registry, setSnapshot } = setup();
  setSnapshot(new Error('Inventory unavailable'));
  await registry.refresh([]);
  assert.equal(registry.hasUnscopedFailure(), true);
  setSnapshot(inventory());
  await registry.refresh([candidate]);
  assert.equal(registry.hasUnscopedFailure(), false);
});

test('contradictory claim and release evidence is rejected at the inventory producer', async () => {
  const { registry, setSnapshot, store } = setup();
  setSnapshot(
    inventory({
      releases: [{ ref: nativeRef, ownerNativeId: owner.nativeId, evidenceVersion: 'release-1' }],
    }),
  );
  assert.equal((await registry.refresh([candidate]))[0]?.code, 'invalid_ownership_inventory');
  assert.equal(store.claims.length, 0);
});

test('claims and reservations require explicit coverage for their exact native scope', async () => {
  for (const missing of [
    inventory({ coverage: [] }),
    inventory({
      claims: [],
      reservations: [
        {
          scope: nativeRef,
          cwd: candidate.cwd,
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'pending',
          reason: 'identity-pending',
        },
      ],
      coverage: [],
    }),
  ]) {
    const { registry, setSnapshot, store } = setup();
    setSnapshot(missing);
    assert.equal((await registry.refresh([candidate]))[0]?.code, 'invalid_ownership_inventory');
    assert.equal(registry.hasUnscopedFailure(), true);
    assert.equal(store.claims.length, 0);
    assert.equal(store.state.reservations.length, 0);
  }
});

test('a ref captured in a different scope cannot release an owner reservation', async () => {
  const { registry, setSnapshot, store } = setup();
  setSnapshot(
    inventory({
      claims: [],
      reservations: [
        {
          scope: nativeRef,
          cwd: candidate.cwd,
          ownerNativeId: owner.nativeId,
          evidenceVersion: 'pending',
          reason: 'identity-pending',
        },
      ],
    }),
  );
  await registry.refresh([candidate]);
  const otherRef = { ...nativeRef, storage: '/another/profile' };
  setSnapshot(
    inventory({
      claims: [{ ref: otherRef, ownerNativeId: owner.nativeId, evidenceVersion: 'captured' }],
      coverage: [
        { scope: nativeRef, state: 'incomplete' },
        { scope: otherRef, state: 'complete' },
      ],
    }),
  );
  await registry.refresh([candidate]);
  assert.equal(store.state.reservations.length, 1);
  assert.deepEqual(registry.resolve(target, candidate), {
    state: 'pending',
    reasonCode: 'identity_pending',
  });
});

test('a competing generation change rejects stale inventory without retry or phantom state', async () => {
  const { registry, claimant, store } = setup();
  let requests = 0;
  claimant.externalSessionOwnership = async () => {
    requests += 1;
    await store.commit({ upserts: [], releases: [] });
    return inventory();
  };
  await assert.rejects(registry.refresh([candidate]), { code: 'ownership_changed', status: 409 });
  assert.equal(requests, 1);
  assert.equal(store.claims.length, 0);
  assert.equal(registry.resolve(target, candidate).state, 'local');
});

test('claimant stores must expose atomic snapshots, rather than separate in-memory state', () => {
  const store = new Ledger();
  const claimant = adapter('managed');
  claimant.externalSessionOwnership = async () => inventory();
  const legacy: SessionOwnershipStore = {
    load: () => store.load(),
    commit: (input) => store.commit(input),
    close: () => store.close(),
  };
  assert.throws(
    () => new SessionOwnershipRegistry([{ source: owner.source, adapter: claimant }], legacy),
    /atomic ownership snapshot/,
  );
});

test('cached publication refresh observes another process commit without requesting claimant inventory', async () => {
  const { registry, claimant, store } = setup();
  let inventories = 0;
  claimant.externalSessionOwnership = async () => {
    inventories += 1;
    return inventory({ claims: [] });
  };
  await registry.refresh([candidate]);
  const before = registry.ledgerGeneration!;
  await store.commit({
    upserts: [
      { key: refKey(nativeRef), ref: nativeRef, owner, evidenceVersion: 'external-commit' },
    ],
    releases: [],
    expectedGeneration: before,
  });
  assert.equal(registry.resolve(target, candidate).state, 'local');
  await registry.refreshLedger();
  assert.equal(inventories, 1);
  assert.equal(registry.ledgerGeneration, before + 1);
  assert.equal(registry.resolve(target, candidate).state, 'external');
});
