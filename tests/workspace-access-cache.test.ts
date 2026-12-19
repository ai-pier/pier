import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deniedAccessGate,
  legacyAccessGate,
  resolveWorkspaceAccess,
  refreshWorkspaceAccess,
} from '../packages/react/src/primitives/access-gate-cache.ts';

interface FakeClient {
  calls: number;
  access: () => Promise<{ role?: string; isAdmin?: boolean }>;
}

function fakeClient(
  handler: (
    call: number,
  ) => Promise<{ role?: string; isAdmin?: boolean }> | { role?: string; isAdmin?: boolean },
): FakeClient {
  const client: FakeClient = {
    calls: 0,
    access() {
      client.calls += 1;
      return Promise.resolve(handler(client.calls));
    },
  };
  return client;
}

function pierError(status: number): Error & { status: number } {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

test('N3 access cache: successful admin role is cached and probes once across callers', async () => {
  const client = fakeClient(() => ({ role: 'admin', isAdmin: true }));
  const [a, b] = await Promise.all([
    resolveWorkspaceAccess(client),
    resolveWorkspaceAccess(client),
  ]);
  assert.equal(client.calls, 1);
  assert.equal(a.isAdmin, true);
  assert.equal(a.localAdminProbesAllowed, true);
  assert.equal(b, a);

  const again = await resolveWorkspaceAccess(client);
  assert.equal(client.calls, 1, 'deterministic role must be reused');
  assert.equal(again.isAdmin, true);
});

test('N3 access cache: confirmed non-admin role is cached as a deterministic denial', async () => {
  const client = fakeClient(() => ({ role: 'user' }));
  const gate = await resolveWorkspaceAccess(client);
  assert.deepEqual(gate, {
    ready: true,
    isAdmin: false,
    localAdminProbesAllowed: false,
  });
  await resolveWorkspaceAccess(client);
  assert.equal(client.calls, 1);
});

test('N3 access cache: 404 legacy hub is cached as admin-equivalent', async () => {
  const client: FakeClient = {
    calls: 0,
    access() {
      client.calls += 1;
      return Promise.reject(pierError(404));
    },
  };
  const gate = await resolveWorkspaceAccess(client);
  assert.equal(gate, legacyAccessGate);
  await resolveWorkspaceAccess(client);
  assert.equal(client.calls, 1);
});

test('N3 access cache: first 500 failure fails closed but is evicted, then success recovers', async () => {
  const client = fakeClient((call) => {
    if (call === 1) return Promise.reject(pierError(500));
    return { role: 'admin' };
  });
  const first = await resolveWorkspaceAccess(client);
  assert.equal(first, deniedAccessGate, 'transient failure must fail closed');
  assert.equal(first.ready, true);
  assert.equal(first.localAdminProbesAllowed, false);

  // A later probe must NOT reuse the cached denial; it re-runs the request.
  const second = await resolveWorkspaceAccess(client);
  assert.equal(client.calls, 2);
  assert.equal(second.isAdmin, true);
  assert.equal(second.localAdminProbesAllowed, true);

  // The recovered deterministic gate is then cached.
  await resolveWorkspaceAccess(client);
  assert.equal(client.calls, 2);
});

test('N3 access cache: network error (no status) is not permanent and retries', async () => {
  const client = fakeClient((call) => {
    if (call === 1) return Promise.reject(new TypeError('fetch failed'));
    return { role: 'user' };
  });
  const first = await resolveWorkspaceAccess(client);
  assert.equal(first.localAdminProbesAllowed, false);
  const second = await resolveWorkspaceAccess(client);
  assert.equal(second.isAdmin, false);
  assert.equal(second.ready, true);
  assert.equal(client.calls, 2);
});

test('N3 access cache: recoverable 401 is not cached as a permanent denial', async () => {
  const client = fakeClient((call) => {
    if (call === 1) return Promise.reject(pierError(401));
    return { role: 'admin' };
  });
  const first = await resolveWorkspaceAccess(client);
  assert.equal(first.isAdmin, false);
  const second = await resolveWorkspaceAccess(client);
  assert.equal(second.isAdmin, true);
  assert.equal(client.calls, 2);
});

test('N3 access cache: concurrent callers share one in-flight probe after eviction', async () => {
  let release: (value: { role: string }) => void = () => undefined;
  const client: FakeClient = {
    calls: 0,
    access() {
      client.calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const p1 = resolveWorkspaceAccess(client);
  const p2 = resolveWorkspaceAccess(client);
  assert.equal(client.calls, 1, 'concurrent probes dedupe');
  release({ role: 'admin' });
  const [g1, g2] = await Promise.all([p1, p2]);
  assert.equal(g1, g2);
  assert.equal(g1.isAdmin, true);
});

test('N3 access cache: refresh forces a new probe and joins an in-flight one', async () => {
  const client = fakeClient((call) => (call === 1 ? { role: 'user' } : { role: 'admin' }));
  const initial = await resolveWorkspaceAccess(client);
  assert.equal(initial.isAdmin, false);

  const forced = await refreshWorkspaceAccess(client);
  assert.equal(client.calls, 2);
  assert.equal(forced.isAdmin, true);

  // A refresh while a probe is in flight joins it instead of double-calling.
  let release: (value: { role: string }) => void = () => undefined;
  const slow: FakeClient = {
    calls: 0,
    access() {
      slow.calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const p1 = refreshWorkspaceAccess(slow);
  const p2 = refreshWorkspaceAccess(slow);
  assert.equal(slow.calls, 1);
  release({ role: 'admin' });
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a, b);
});

test('N3 access cache: client without access() keeps legacy admin behavior', async () => {
  const gate = await resolveWorkspaceAccess({});
  assert.equal(gate, legacyAccessGate);
});
