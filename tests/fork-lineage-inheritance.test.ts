import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PierPluginServerHost } from '../packages/core/src/plugin.ts';
import type { SessionCreatedInfo } from '../packages/core/src/plugin.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';
import { inheritSessionLineage } from '../plugins/matters/src/lineage.ts';

async function createHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'pier-lineage-'));
  const store = new MattersStore(dir);
  const events: Array<{ type: string; payload: unknown }> = [];
  const workspaceChanges = { count: 0 };
  const flushes: string[] = [];
  const host = {
    emitPluginEvent(event: { type: string; payload?: unknown }) {
      events.push({ type: event.type, payload: event.payload });
    },
    notifyWorkspaceChange() {
      workspaceChanges.count += 1;
    },
  } as unknown as PierPluginServerHost;
  const wake = {
    scheduleFlush(sessionId: string) {
      flushes.push(sessionId);
    },
  };
  return {
    dir,
    store,
    host,
    wake,
    events,
    workspaceChanges,
    flushes,
    async close() {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function createdInfo(overrides: Partial<SessionCreatedInfo> = {}): SessionCreatedInfo {
  return {
    sessionId: randomUUID(),
    agent: 'codex',
    cwd: '/tmp/project',
    requestId: randomUUID(),
    ...overrides,
  };
}

test('lineage: source outside every matter is a zero-side-effect no-op', async () => {
  const h = await createHarness();
  try {
    const result = await inheritSessionLineage(
      { store: h.store, host: h.host, wake: h.wake },
      createdInfo({ sourceSessionId: 'lonely-source', sessionId: 'lonely-fork' }),
    );
    assert.deepEqual(result, {
      inherited: false,
      replayed: false,
      supervisorDelegations: 0,
      childDelegations: 0,
    });
    assert.equal(h.events.length, 0);
    assert.equal(h.workspaceChanges.count, 0);
    assert.deepEqual(h.flushes, []);
  } finally {
    await h.close();
  }
});

test('lineage: missing or equal source/new ids are rejected without touching the store', async () => {
  const h = await createHarness();
  try {
    const missingSource = await inheritSessionLineage(
      { store: h.store, host: h.host },
      createdInfo({ sessionId: 'only-new' }),
    );
    assert.equal(missingSource.inherited, false);
    const sameId = await inheritSessionLineage(
      { store: h.store, host: h.host },
      createdInfo({ sourceSessionId: 'same', sessionId: 'same' }),
    );
    assert.equal(sameId.inherited, false);
    assert.equal(h.workspaceChanges.count, 0);
  } finally {
    await h.close();
  }
});

test('lineage: coordinator fork succeeds it and rebinds every open supervisor delegation', async () => {
  const h = await createHarness();
  try {
    const matter = h.store.createMatter({ title: 'Coordinator Matter' });
    const coordinator = 'coord-source';
    const childA = 'child-a';
    const childB = 'child-b';
    h.store.assignSession(matter.id, { sessionId: coordinator, role: 'coordinator' });
    h.store.assignSession(matter.id, { sessionId: childA, role: 'member' });
    h.store.assignSession(matter.id, { sessionId: childB, role: 'member' });
    const delA = h.store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: coordinator,
      childSessionId: childA,
      goal: 'Ship the migration',
      acceptanceCriteria: 'Tests pass and docs updated',
    });
    const delB = h.store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: coordinator,
      childSessionId: childB,
      goal: 'Harden the API',
    });
    // A completed delegation keeps provenance on the predecessor.
    const delDone = h.store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: coordinator,
      childSessionId: childA,
      goal: 'Already finished',
    });
    h.store.updateDelegation(delDone.id, { status: 'completed' });

    const successor = 'coord-successor';
    const result = await inheritSessionLineage(
      { store: h.store, host: h.host, wake: h.wake },
      createdInfo({
        sessionId: successor,
        sourceSessionId: coordinator,
        lineageKind: 'fork',
      }),
    );

    assert.equal(result.inherited, true);
    assert.equal(result.replayed, false);
    assert.equal(result.role, 'coordinator');
    assert.equal(result.matterId, matter.id);
    assert.equal(result.supervisorDelegations, 2);
    assert.equal(result.childDelegations, 0);

    assert.equal((await h.store.getBinding(successor))?.role, 'coordinator');
    assert.equal((await h.store.getBinding(coordinator))?.role, 'member');
    assert.equal((await h.store.getBinding(coordinator))?.matterId, matter.id);

    const reboundA = await h.store.getDelegation(delA.id);
    assert.ok(reboundA);
    assert.equal(reboundA.supervisorSessionId, successor);
    assert.equal(reboundA.childSessionId, childA);
    assert.equal(reboundA.matterId, matter.id);
    assert.equal(reboundA.goal, 'Ship the migration');
    assert.equal(reboundA.acceptanceCriteria, 'Tests pass and docs updated');
    const reboundB = await h.store.getDelegation(delB.id);
    assert.ok(reboundB);
    assert.equal(reboundB.supervisorSessionId, successor);

    const completed = await h.store.getDelegation(delDone.id);
    assert.ok(completed);
    assert.equal(completed.supervisorSessionId, coordinator, 'closed row keeps provenance');
    assert.equal(completed.status, 'completed');

    assert.ok(h.flushes.includes(successor));
    const event = h.events.find((e) => e.type === 'matter.session_lineage_inherited');
    assert.ok(event, 'emits lineage event');
    assert.equal(h.workspaceChanges.count, 1);
  } finally {
    await h.close();
  }
});

test('lineage: member/child runtime switch joins as member and rebinds the callback chain', async () => {
  const h = await createHarness();
  try {
    const matter = h.store.createMatter({ title: 'Delegated Matter' });
    const supervisor = 'supervisor-src';
    const child = 'child-src';
    h.store.assignSession(matter.id, { sessionId: supervisor, role: 'coordinator' });
    h.store.assignSession(matter.id, { sessionId: child, role: 'member' });
    const delegation = h.store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supervisor,
      childSessionId: child,
      goal: 'Fix quota exhaustion',
      acceptanceCriteria: 'Recovery switch works end to end',
    });

    const successor = 'child-successor';
    const result = await inheritSessionLineage(
      { store: h.store, host: h.host, wake: h.wake },
      createdInfo({
        sessionId: successor,
        sourceSessionId: child,
        lineageKind: 'switch-runtime',
        agent: 'claude',
      }),
    );

    assert.equal(result.role, 'member');
    assert.equal(result.childDelegations, 1);
    assert.equal(result.supervisorDelegations, 0);
    assert.equal((await h.store.getBinding(successor))?.role, 'member');
    // Source membership is preserved for history; only coordinator fork demotes.
    assert.equal((await h.store.getBinding(child))?.role, 'member');

    const rebound = await h.store.getDelegation(delegation.id);
    assert.ok(rebound);
    assert.equal(rebound.childSessionId, successor);
    assert.equal(rebound.supervisorSessionId, supervisor, 'supervisor chain is preserved');
    assert.equal(rebound.matterId, matter.id);
    assert.equal(rebound.goal, 'Fix quota exhaustion');
    assert.equal(rebound.acceptanceCriteria, 'Recovery switch works end to end');
    assert.equal(rebound.status, 'active');

    // The successor is woken and its open supervisor is nudged to resume callbacks.
    assert.deepEqual(h.flushes.sort(), [successor, supervisor].sort());
    const event = h.events.find((e) => e.type === 'matter.session_lineage_inherited');
    assert.ok(event);
    assert.equal((event?.payload as { lineageKind?: string }).lineageKind, 'switch-runtime');
  } finally {
    await h.close();
  }
});

test('lineage: sync notification plus durable replay is idempotent and never downgrades roles', async () => {
  const h = await createHarness();
  try {
    const matter = h.store.createMatter({ title: 'Replay Matter' });
    const coordinator = 'coord-src';
    const child = 'child-src';
    h.store.assignSession(matter.id, { sessionId: coordinator, role: 'coordinator' });
    h.store.assignSession(matter.id, { sessionId: child, role: 'member' });
    h.store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: coordinator,
      childSessionId: child,
      goal: 'One delegation',
    });
    const info = createdInfo({
      sessionId: 'coord-successor',
      sourceSessionId: coordinator,
      lineageKind: 'fork',
    });

    const first = await inheritSessionLineage({ store: h.store, host: h.host, wake: h.wake }, info);
    assert.equal(first.replayed, false);
    assert.equal(first.supervisorDelegations, 1);
    const eventsAfterFirst = h.events.length;

    // Replay (durable journal reconciliation) runs the same listener again.
    const second = await inheritSessionLineage(
      { store: h.store, host: h.host, wake: h.wake },
      info,
    );
    assert.equal(second.inherited, true);
    assert.equal(second.replayed, true);
    assert.equal(second.supervisorDelegations, 0, 'conditional rebind finds nothing open');
    assert.equal((await h.store.getBinding('coord-successor'))?.role, 'coordinator');
    assert.equal((await h.store.getBinding(coordinator))?.role, 'member');
    // The replay branch must not emit a second lineage event.
    assert.equal(h.events.length, eventsAfterFirst);
  } finally {
    await h.close();
  }
});

test('lineage: an explicit pluginData binding wins and replay only rebinds delegations', async () => {
  const h = await createHarness();
  try {
    const matter = h.store.createMatter({ title: 'Explicit Binding Matter' });
    const coordinator = 'coord-src';
    h.store.assignSession(matter.id, { sessionId: coordinator, role: 'coordinator' });
    h.store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: coordinator,
      childSessionId: 'child-1',
      goal: 'Keep me moving',
    });
    // PluginData listener bound the successor as a member first.
    h.store.assignSession(matter.id, { sessionId: 'successor', role: 'member' });

    const result = await inheritSessionLineage(
      { store: h.store, host: h.host },
      createdInfo({ sessionId: 'successor', sourceSessionId: coordinator }),
    );
    assert.equal(result.replayed, true);
    assert.equal(result.role, 'member', 'existing role is returned and never rewritten');
    assert.equal((await h.store.getBinding('successor'))?.role, 'member');
    const delegations = await h.store.listDelegations({ supervisorSessionId: 'successor' });
    assert.equal(delegations.length, 1);
    assert.equal(h.events.length, 0, 'replay branch emits no duplicate event');
  } finally {
    await h.close();
  }
});
