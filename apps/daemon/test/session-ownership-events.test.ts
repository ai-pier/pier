import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter, NativeSession } from '@ai-pier/core';
import type { PluginEventBatch } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { refKey } from '@ai-pier/core/session-ownership';
import { canonicalEventRows } from '../src/event-session-ownership.ts';
import { EventStore } from '../src/event-store.ts';
import { SqliteSessionOwnershipStore } from '../src/session-ownership-store.ts';
import { createMemoryHubEventBus } from '../src/storage/event-bus.ts';
import { asEventStorage } from '../src/storage/sqlite.ts';
import { createPluginSubscriptions } from '../src/server/plugin-subscriptions.ts';
import type { HookContext } from '../src/server.ts';

function adapter(agent: string, nativeId: string, storage: string, nativeRef: boolean): Adapter {
  const session: NativeSession = {
    nativeId,
    title: 'Session',
    cwd: '/project',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    agent,
    ...(nativeRef && {
      async nativeSessionRef(id: string) {
        return { family: agent, storage, nativeId: id };
      },
    }),
    async list() {
      return [session];
    },
    async locate(id) {
      return { nativeId: id, cwd: session.cwd };
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send(id) {
      return { nativeId: id };
    },
  };
}

test('immutable alias replay is filtered consistently while plugin and remote events remain and raw cursors advance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pier-ownership-events-'));
  const store = new SqliteSessionOwnershipStore(directory);
  const second = new SqliteSessionOwnershipStore(directory);
  const events = new EventStore(directory);
  const eventBus = createMemoryHubEventBus();
  let stop: (() => void) | undefined;
  try {
    const service = new PierService(
      [
        {
          adapter: adapter('sample', 'native-one', '/native/profile', true),
          source: '/native/profile',
        },
        {
          adapter: adapter('owner', 'owned-one', '/owner/profile', false),
          source: '/owner/profile',
        },
      ],
      () => true,
      { ownership: store },
    );
    await service.initializeOwnership();
    const initial = await service.localList();
    const alias = initial.sessions.find(({ agent }) => agent === 'sample')!;
    const canonical = initial.sessions.find(({ agent }) => agent === 'owner')!;
    events.catalog(initial, () => true, service.agents);
    events.publishPluginEvent('extension', { type: 'resource.updated' });
    events.appendDeviceEvents('remote-device', 'remote-epoch', [
      {
        cwd: '/remote',
        event: {
          cursor: 1,
          sessionId: 'remote-native',
          agent: 'sample',
          observedAt: '2026-01-01T00:00:00.000Z',
          source: 'snapshot',
          type: 'session.updated',
        },
      },
    ]);
    events.queueNative(alias.id, { type: 'turn.started', turnId: 'old-turn' });
    events.publishNative();
    const raw = events.page(0);
    const rawCursor = raw.at(-1)!.event.cursor;
    assert.equal(raw.at(-1)!.event.sessionId, alias.id, 'the raw page ends in a now-hidden alias');
    const ref = { family: 'sample', storage: '/native/profile', nativeId: 'native-one' };
    await second.commit({
      upserts: [
        {
          key: refKey(ref),
          ref,
          owner: {
            source: canonical.id.slice(0, canonical.id.lastIndexOf('.')),
            nativeId: 'owned-one',
          },
          evidenceVersion: 'v1',
        },
      ],
      releases: [],
    });
    const filtered = await canonicalEventRows(service, raw);
    assert.ok(filtered.some(({ event }) => event.sessionId === canonical.id));
    assert.ok(filtered.some(({ event }) => event.source === 'plugin'));
    assert.ok(filtered.some(({ event }) => event.sessionId.startsWith('device.')));
    assert.ok(filtered.every(({ event }) => event.sessionId !== alias.id));
    assert.deepEqual(
      events.page(0),
      raw,
      'the ownership consumer must not rewrite historical facts',
    );
    assert.ok(filtered.at(-1)!.event.cursor < rawCursor);

    const subscriptions = createPluginSubscriptions({
      service,
      events: asEventStorage(events),
      eventBus,
      localDeviceId: 'local-device',
      registry: { sessionGroupingPluginId: () => undefined },
      app: {
        log: {
          warn() {
            assert.fail('subscription failed');
          },
        },
      },
    } as unknown as HookContext);
    const batch = await new Promise<PluginEventBatch>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('watchEvents did not deliver replay')),
        2000,
      );
      stop = subscriptions.methods.watchEvents(
        { types: ['*'], after: { epoch: events.epoch, cursor: 0 } },
        (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
      );
    });
    assert.equal(batch.cursor, rawCursor, 'filtered replay advances using the complete raw page');
    assert.deepEqual(
      batch.events,
      filtered.map(({ event }) => event),
    );
    stop?.();
    stop = undefined;
    subscriptions.closePluginSubscriptions();
    await service.close();
  } finally {
    stop?.();
    await eventBus.close();
    events.close();
    await second.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
