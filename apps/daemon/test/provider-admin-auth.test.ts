import assert from 'node:assert/strict';
import { hostname, tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, NativeSession } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { buildServer } from '../src/server.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import type { DeviceHub } from '../src/device-hub.ts';

const session: NativeSession = {
  nativeId: 'native-one',
  cwd: '/isolated/project',
  title: 'Native',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

const adapter: Adapter = {
  agent: 'sample',
  list: async () => [session],
  lookup: async () => session,
  locate: async (nativeId) => ({ nativeId, cwd: session.cwd }),
  read: async () => ({ session, access: { mode: 'reply' }, messages: [] }),
  send: async (nativeId) => ({ nativeId }),
};

const protectedRoutes: Array<{ method: 'GET'; path: string }> = [
  { method: 'GET', path: '/api/runtimes' },
  { method: 'GET', path: '/api/providers' },
  { method: 'GET', path: '/api/providers/defaults' },
  { method: 'GET', path: '/api/providers/native/models' },
  { method: 'GET', path: '/api/sources/sample/creation-capabilities' },
  { method: 'GET', path: '/api/sources/sample/create-models' },
  { method: 'GET', path: '/api/sources/sample/permission-modes' },
];

async function boot(options: { hub?: DeviceHub; resolveUser?: (token: string) => string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pier-provider-auth-'));
  const events = new EventStore(directory);
  const journal = new SendJournal(directory);
  const service = new PierService([{ adapter, source: '/isolated/sample' }], () => true);
  const app = buildServer({
    service,
    journal,
    events,
    plugins: [],
    ...(options.hub ? { hub: options.hub } : {}),
    policy: {
      resolvePrincipal: async (req) => {
        const header = String(req.headers.authorization ?? '');
        const token = header.startsWith('Bearer ') ? header.slice(7) : '';
        const userId =
          options.resolveUser?.(token) ?? (token === 'user-token' ? 'alice' : undefined);
        return userId ? { id: userId, role: 'user' } : undefined;
      },
    },
  });
  await app.ready();
  return {
    app,
    journal,
    directory,
    async close() {
      await app.close();
      events.close();
      journal.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('B04: role user is rejected 403 on all provider/runtime admin endpoints for local and Hub-local ids', async () => {
  const env = await boot();
  try {
    for (const route of protectedRoutes) {
      for (const query of ['', `?deviceId=${hostname()}`]) {
        const res = await env.app.inject({
          method: route.method,
          url: route.path + query,
          headers: { authorization: 'Bearer user-token' },
        });
        assert.equal(
          res.statusCode,
          403,
          `${route.path}${query} should forbid role user, got ${res.statusCode}: ${res.body}`,
        );
      }
    }
  } finally {
    await env.close();
  }
});

test('B04: admin master token still passes authorization on every provider/runtime endpoint', async () => {
  const env = await boot();
  try {
    for (const route of protectedRoutes) {
      const res = await env.app.inject({
        method: route.method,
        url: route.path,
        headers: { authorization: `Bearer ${env.journal.token}` },
      });
      assert.notEqual(
        res.statusCode,
        403,
        `${route.path} must remain admin-accessible, got ${res.statusCode}: ${res.body}`,
      );
      assert.notEqual(
        res.statusCode,
        401,
        `${route.path} must authenticate admin, got ${res.statusCode}`,
      );
    }
    const runtimes = await env.app.inject({
      method: 'GET',
      url: '/api/runtimes',
      headers: { authorization: `Bearer ${env.journal.token}` },
    });
    assert.equal(runtimes.statusCode, 200);
    const providers = await env.app.inject({
      method: 'GET',
      url: '/api/providers',
      headers: { authorization: `Bearer ${env.journal.token}` },
    });
    assert.equal(providers.statusCode, 200);
    assert.ok(Array.isArray(providers.json()));
  } finally {
    await env.close();
  }
});

test('B04: remote-device branch keeps owner authorization instead of falling through to admin guard', async () => {
  const hub = {
    store: {
      id: 'hub-local-id',
      name: 'Hub',
      joined: async () => undefined,
      get: async (deviceId: string) =>
        deviceId === 'owned-device' ? { id: deviceId, ownerId: 'alice' } : undefined,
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
  const env = await boot({
    hub,
    resolveUser: (token) =>
      token === 'alice-token' ? 'alice' : token === 'bob-token' ? 'bob' : '',
  });
  try {
    // Owner passes assertDeviceOwner; plain PierService is not FederatedService, so the
    // handler then fails with 404 device_not_found rather than 403 from requireAdmin.
    for (const path of [
      '/api/runtimes',
      '/api/providers',
      '/api/providers/defaults',
      '/api/sources/sample/permission-modes',
    ]) {
      const owned = await env.app.inject({
        method: 'GET',
        url: `${path}?deviceId=owned-device`,
        headers: { authorization: 'Bearer alice-token' },
      });
      assert.equal(owned.statusCode, 404, `${path} owner should reach federation lookup`);
      const other = await env.app.inject({
        method: 'GET',
        url: `${path}?deviceId=owned-device`,
        headers: { authorization: 'Bearer bob-token' },
      });
      assert.equal(other.statusCode, 403, `${path} non-owner must be denied`);
    }
  } finally {
    await env.close();
  }
});
